// Step 5 — the lifecycle matrix. Each test names the scenario it covers; the
// scenarios already covered elsewhere are listed here so the set is auditable:
//
//   2  same Bot, several ACP sessions            bot-runtime-acp-pool / here
//   4  route or cwd change with a live turn      local-agent-context
//   5  pool full, every process busy: queue      bot-runtime-acp-pool
//   6  pool full, an idle process is reclaimed   local-agent-context
//   7  cancel while queued / starting            bot-runtime-acp-pool, local-agent-context
//   8  background concurrency starves nothing    local-agent-context
//   12 a long silent tool keeps the process      local-agent-context
//   13 approval waits past the idle grace        local-agent-context
//   15 an explicit stop never fakes completion   local-agent-context
//
// Covered here: 1 (private + group of one Bot at once), 3 (two Bots, one route
// and folder, with the conflict warning), 9 (the CLI dies during startup),
// 10 (two callers evict one idle engine once), 11 (text then stop reason),
// 14 (a late exit from a process that was already replaced).
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ProcessPool } from '../src/host/bot-runtime/pool.js'
import { TraceLog } from '../src/host/bot-runtime/trace-log.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const day = () => new Date().toISOString().slice(0, 10)

function makeAdapter({ pool, dir, owners = {}, rt = { warn: () => {} }, records = {}, traceLog, cwdFor } = {}) {
  return new LocalAgentAdapter({
    rt,
    traceLog,
    processPool: pool,
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => new AcpEngine(route, { ...spec, command: process.execPath, args: [FIXTURE] }, { findExecutable: path => path, processPool: pool }),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    botForSession: sessionId => owners[sessionId],
    cwdFor: cwdFor ?? (async () => dir),
    probeCwd: () => dir,
    toolsFor: () => [],
  })
}

// One hook owns both the process teardown and the folder, in that order: a
// Windows folder cannot be removed while a CLI still sits in it.
function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-matrix-'))
  const extra = options.dirs ?? []
  const adapter = makeAdapter({ ...options, dir })
  // One hook, in this order: every CLI must be gone before a Windows folder can
  // be removed. Hooks run in the order they were added, so callers pass extra
  // folders here rather than registering their own removal earlier.
  t.after(async () => {
    await adapter.dispose()
    for (const folder of [dir, ...extra]) rmSync(folder, { recursive: true, force: true, maxRetries: 5 })
  })
  return { adapter, dir }
}

async function turn(adapter, sessionId, messages, signal) {
  let text = ''
  let finish
  for await (const chunk of adapter.stream({ provider: 'local-acp-fake', model: 'default', sessionId, messages, tools: [], signal: signal ?? AbortSignal.timeout(30_000) })) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'finish') finish = chunk.reason
  }
  return { text, finish }
}

const traceEvents = (dir) => readFileSync(join(dir, `acp-${day()}.ndjson`), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line)).map(entry => entry.event)

test('1. one Bot answers its private chat and its group at the same time on one process', async t => {
  const { adapter } = setup(t, { owners: { chat: 'bot-a', group: 'bot-a' } })
  const [one, two] = await Promise.all([
    turn(adapter, 'chat', [user('m1', 'hello')]),
    turn(adapter, 'group', [user('m2', 'hello')]),
  ])
  assert.match(one.text, /^ok: /)
  assert.match(one.text, /hello/)
  assert.match(two.text, /^ok: /)
  assert.match(two.text, /hello/)
  // One Bot, one route, one folder: one CLI process served both conversations.
  assert.equal(adapter.engines.size, 1)
  assert.equal(adapter.live.size, 2)
})

test('2. two ACP sessions of one Bot are logical sessions of the same process', async t => {
  const { adapter } = setup(t, { owners: { chat: 'bot-a', group: 'bot-a' } })
  await turn(adapter, 'chat', [user('m1', 'hello')])
  const group = await turn(adapter, 'group', [user('m2', 'count-sessions')])
  assert.equal(group.text, 'sessions: 2')
  assert.equal(adapter.engines.size, 1)
})

test('3. two Bots on one route in one folder get their own processes and a conflict warning', async t => {
  const warnings = []
  const { adapter } = setup(t, { owners: { s1: 'bot-a', s2: 'bot-b' }, rt: { warn: (...args) => warnings.push(args.join(' ')) } })
  await turn(adapter, 's1', [user('m1', 'hello')])
  await turn(adapter, 's2', [user('m2', 'hello')])
  assert.equal(adapter.engines.size, 2)
  const children = [...adapter.engines.values()].map(engine => engine.child)
  assert.notEqual(children[0].pid, children[1].pid)
  assert.equal(warnings.filter(line => line.includes('same working directory')).length, 1)
})

test('9. a CLI that dies during startup fails the turn and gives its slot back', async t => {
  const { adapter } = setup(t, { pool: new ProcessPool(1) })
  adapter.deps.spawnEngine = (kind, route) => new AcpEngine(route, { name: 'crash', kind: 'acp', command: process.execPath, args: ['-e', 'process.exit(3)'] }, { findExecutable: path => path, processPool: adapter.deps.processPool })
  await assert.rejects(turn(adapter, 's1', [user('m1', 'hello')]), /exited|closed/i)
  for (let attempt = 0; attempt < 200 && adapter.deps.processPool.active > 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(adapter.deps.processPool.active, 0)
})

test('10. two callers reclaiming the same idle engine dispose it once', async t => {
  const { adapter } = setup(t, { pool: new ProcessPool(1), owners: { s1: 'bot-a' } })
  await turn(adapter, 's1', [user('m1', 'hello')])
  let disposals = 0
  const disposeLive = adapter.disposeLive.bind(adapter)
  adapter.disposeLive = (live) => { disposals += 1; return disposeLive(live) }
  const live = adapter.live.get('s1')
  await Promise.all([
    adapter.closeLive(live, { idle: true }),
    adapter.closeLive(live, { idle: true }),
    adapter.closeLive(live, { idle: true }),
  ])
  assert.equal(disposals, 1)
  assert.equal(live.disposal.state, 'disposed')
})

test('11. a turn that writes text first and reports its stop reason after ends as one clean turn', async t => {
  const log = new TraceLog(mkdtempSync(join(tmpdir(), 'dsb-matrix-trace-')))
  const { adapter } = setup(t, { pool: new ProcessPool(2), owners: { s1: 'bot-a' }, traceLog: log })
  t.after(() => rmSync(log.directory, { recursive: true, force: true, maxRetries: 3 }))
  const { text, finish } = await turn(adapter, 's1', [user('m1', 'hello')])
  assert.match(text, /^ok: /)
  assert.match(text, /hello/)
  assert.deepEqual(finish, { kind: 'stop' })
  assert.equal(adapter.live.get('s1').phase, 'idle')
  await log.flush()
  const events = readFileSync(join(log.directory, `acp-${day()}.ndjson`), 'utf8').trim().split('\n').map(line => JSON.parse(line).event)
  assert.deepEqual(events.filter(event => event === 'prompt_sent' || event === 'stop_reason_received'), ['prompt_sent', 'stop_reason_received'])
})

test('14. a late exit from a replaced process is recorded and changes nothing', async t => {
  const log = new TraceLog(mkdtempSync(join(tmpdir(), 'dsb-matrix-stale-')))
  const { adapter } = setup(t, { pool: new ProcessPool(2), owners: { s1: 'bot-a' }, traceLog: log })
  t.after(() => rmSync(log.directory, { recursive: true, force: true, maxRetries: 3 }))
  await turn(adapter, 's1', [user('m1', 'hello')])
  const engine = adapter.live.get('s1').engine
  const oldChild = engine.child
  // Closing the engine (not the Session) leaves the same object in place and
  // replaces its process on the next open: exactly the generation the guard is for.
  await engine.close()
  assert.equal(oldChild.exitCode !== null || oldChild.signalCode !== null, true)
  assert.equal(adapter.deps.processPool.active, 0)
  const history = [user('m1', 'hello'), user('m2', 'hello again')]
  await turn(adapter, 's1', history)
  const newChild = engine.child
  assert.notEqual(newChild, oldChild)
  // The replaced process reports its exit after the new one is serving.
  oldChild.emit('exit', 0, null)
  assert.equal(engine.child, newChild)
  assert.equal(adapter.live.get('s1').dead, false)
  assert.equal(adapter.deps.processPool.active, 1)
  await log.flush()
  assert.ok(traceEvents(log.directory).includes('stale_process_exit'))
  assert.match((await turn(adapter, 's1', [...history, user('m3', 'still alive')])).text, /still alive/)
})

test('15. a phase that says a tool is running never reports a finished turn when closed', async t => {
  const { adapter } = setup(t, { owners: { s1: 'bot-a' } })
  const live = await adapter.liveFor({ sessionId: 's1', provider: 'local-acp-fake', model: 'default' }, 'read-only')
  live.phase = 'tool_running'
  live.state = 'idle'
  const pending = live.next()
  await adapter.closeLive(live)
  const event = await pending
  assert.equal(event.type, 'error')
  assert.match(event.error.message, /interrupt/i)
  assert.equal(live.phase, 'interrupted')
})

// ---------------------------------------------------------------- P1-3

test('P1-3. a Session claimed by a new turn is never evicted in the gap before its prompt', async t => {
  const { adapter } = setup(t, { pool: new ProcessPool(1), owners: { s1: 'bot-a' } })
  await turn(adapter, 's1', [user('m1', 'hello')])
  const live = adapter.live.get('s1')
  const child = live.engine.child
  // Hold the next turn between liveFor() and startTurn(): phase is still idle and
  // the process is not opening, so only the claim can protect it.
  const gate = Promise.withResolvers()
  const reach = Promise.withResolvers()
  const ensureMcp = adapter.ensureMcp.bind(adapter)
  adapter.ensureMcp = async (...args) => { reach.resolve(); await gate.promise; return ensureMcp(...args) }
  const pending = turn(adapter, 's1', [user('m1', 'hello'), user('m2', 'grow:1')])
  await reach.promise
  assert.equal(live.claims, 1)
  assert.equal(live.state, 'idle')
  assert.equal(live.opening, false)
  await adapter.evictIdleFor('business')
  assert.equal(live.dead, false)
  assert.equal(child.exitCode === null && child.signalCode === null, true)
  gate.resolve()
  assert.match((await pending).text, /grow|ok: /)
  for (let attempt = 0; attempt < 100 && live.claims > 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(live.claims, 0)
  await adapter.evictIdleFor('business')
  assert.equal(live.dead, true)
})

// ---------------------------------------------------------------- P1-4

test('P1-4. an idle Bot moves to a new folder: old engine closed, new process really starts there', async t => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-ws-one-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-ws-two-'))
  const current = { dir: first }
  const { adapter } = setup(t, { pool: new ProcessPool(2), owners: { s1: 'bot-a' }, cwdFor: async () => current.dir, dirs: [first, second] })
  await turn(adapter, 's1', [user('m1', 'hello')])
  const oldEngine = adapter.live.get('s1').engine
  const oldChild = oldEngine.child
  current.dir = second
  const result = await turn(adapter, 's1', [user('m1', 'hello'), user('m2', 'show-cwds')])
  const expected = await realpath(second)
  const reported = /^process cwd: (.*?)(?:;|$)/u.exec(result.text)?.[1]
  assert.equal(await realpath(reported), expected)
  assert.equal(adapter.live.get('s1').cwd, expected)
  assert.notEqual(adapter.live.get('s1').engine, oldEngine)
  for (let attempt = 0; attempt < 100 && oldChild.exitCode === null && oldChild.signalCode === null; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.ok(oldChild.exitCode !== null || oldChild.signalCode !== null)
})

test('P1-4. changing the folder while another Session of the Bot runs is refused, and nothing is interrupted', async t => {
  const first = mkdtempSync(join(tmpdir(), 'dsb-ws-busy-'))
  const second = mkdtempSync(join(tmpdir(), 'dsb-ws-busy2-'))
  const current = { dir: first }
  const { adapter } = setup(t, {
    pool: new ProcessPool(3), owners: { s1: 'bot-a', s2: 'bot-a' }, cwdFor: async () => current.dir, dirs: [first, second],
  })
  const running = turn(adapter, 's1', [user('m1', 'hang')], AbortSignal.timeout(5_000))
  running.catch(() => {})
  while (adapter.live.get('s1')?.state !== 'running') await new Promise(resolve => setTimeout(resolve, 10))
  const busyLive = adapter.live.get('s1')
  current.dir = second
  await assert.rejects(turn(adapter, 's2', [user('m9', 'hello')]), error => {
    assert.equal(error.code, 'LOCAL_AGENT_BUSY')
    assert.match(error.message, /stop the running sessions|stop this conversation/)
    return true
  })
  assert.equal(busyLive.dead, false)
  await adapter.closeSession('s1')
  await running.catch(() => {})
})

test('P1-4. two Bots in one folder are warned about once, whatever the spelling of the path', async t => {
  const warnings = []
  const dir = mkdtempSync(join(tmpdir(), 'dsb-ws-case-'))
  const variants = { s1: dir, s2: dir.toUpperCase() }
  const { adapter } = setup(t, {
    owners: { s1: 'bot-a', s2: 'bot-b' },
    rt: { warn: (...args) => warnings.push(args.join(' ')) },
    cwdFor: async sessionId => variants[sessionId],
    dirs: [dir],
  })
  await turn(adapter, 's1', [user('m1', 'hello')])
  await turn(adapter, 's2', [user('m2', 'hello')])
  assert.equal(warnings.filter(line => line.includes('same working directory')).length, 1)
})

// ---------------------------------------------------------------- P2-1

test('P2-1. a full background sub-quota never evicts an idle business engine', async t => {
  const pool = new ProcessPool(5, { backgroundLimit: 1 })
  const { adapter } = setup(t, { pool, owners: { s1: 'bot-a' }, records: { s1: { route: 'local-acp-fake', model: 'default' } } })
  await turn(adapter, 's1', [user('m1', 'hello')])
  const business = adapter.live.get('s1')
  const child = business.engine.child
  const first = new AbortController()
  const hanging = adapter.ask('s1', { system: 'Decide.', prompt: 'hang', signal: first.signal })
  hanging.catch(() => {})
  for (let attempt = 0; attempt < 100 && pool.backgroundActive < 1; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(pool.backgroundActive, 1)
  let secondDone = false
  const second = adapter.ask('s1', { system: 'Decide.', prompt: 'answer' }).then(reply => { secondDone = true; return reply })
  second.catch(() => {})
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(secondDone, false)
  // What the pool's onWait would ask for: only a background process may give way.
  await adapter.evictIdleFor('background')
  assert.equal(business.dead, false)
  assert.equal(child.exitCode === null && child.signalCode === null, true)
  first.abort(new Error('test done'))
  await hanging.catch(() => {})
  assert.match(await second, /ok: /)
  assert.equal(pool.waitStats().some(entry => entry.tier === 'background' && Number.isSafeInteger(entry.waitMs)), true)
})
