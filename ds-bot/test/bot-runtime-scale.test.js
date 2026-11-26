// Scale & scheduling tests for 20-25 local-CLI Bots sharing a 10-slot pool:
// configurable bounds, post-finish claim release wakeup, true LRU eviction,
// and high-concurrency rotation across independent + collaborating Bots.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { JsonRpcPeer } from '../src/host/local-agents/jsonrpc.js'
import {
  DEFAULT_BACKGROUND_LIMIT,
  DEFAULT_IDLE_CLOSE_MS,
  DEFAULT_PROCESS_LIMIT,
  ProcessPool,
  resolvePoolOptions,
} from '../src/host/bot-runtime/pool.js'

const FIXTURE = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })

function makeScaleHarness(t, { pool, botCount, idleCloseMs = 60_000 } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'dsb-scale-'))
  const dirs = new Map()
  const owners = {}
  const records = {}
  for (let i = 1; i <= botCount; i += 1) {
    const botId = `bot-${String(i).padStart(2, '0')}`
    const dir = mkdtempSync(join(base, `${botId}-`))
    dirs.set(botId, dir)
    owners[`${botId}-dm`] = botId
    owners[`${botId}-group`] = botId
  }
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    processPool: pool,
    idleCloseMs,
    customAgents: () => [{ id: 'fake', name: 'Fake ACP', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: (kind, route, spec) => new AcpEngine(
      route,
      { ...spec, command: process.execPath, args: [FIXTURE] },
      { findExecutable: path => path, processPool: pool },
    ),
    record: sessionId => records[sessionId],
    saveRecord: (sessionId, record) => { records[sessionId] = record },
    presetFor: () => 'workspace-write',
    botForSession: sessionId => owners[sessionId],
    cwdFor: async sessionId => dirs.get(owners[sessionId]),
    probeCwd: () => base,
    toolsFor: () => [],
  })
  t.after(async () => {
    await adapter.dispose()
    rmSync(base, { recursive: true, force: true, maxRetries: 5 })
  })
  return { adapter, dirs, records }
}

async function runTurn(adapter, sessionId, text, { afterFinishDelayMs = 0, timeoutMs = 30_000 } = {}) {
  let out = ''
  for await (const chunk of adapter.stream({
    provider: 'local-acp-fake',
    model: 'default',
    sessionId,
    messages: [user(`m-${sessionId}-${Date.now()}`, text)],
    tools: [],
    signal: AbortSignal.timeout(timeoutMs),
  })) {
    if (chunk.type === 'text-delta') out += chunk.text
    if (chunk.type === 'finish' && afterFinishDelayMs > 0) {
      // Simulates Host I/O (persisting message / sending IM reply) before the
      // consumer exits the stream and triggers releaseClaim().
      await new Promise(resolve => setTimeout(resolve, afterFinishDelayMs))
    }
  }
  return out
}

test('resolvePoolOptions defaults to 10 slots / 2 background / 10 min idle and validates env overrides', () => {
  assert.deepEqual(resolvePoolOptions({}), {
    limit: DEFAULT_PROCESS_LIMIT,
    backgroundLimit: DEFAULT_BACKGROUND_LIMIT,
    idleCloseMs: DEFAULT_IDLE_CLOSE_MS,
  })
  assert.equal(DEFAULT_PROCESS_LIMIT, 10)
  assert.equal(DEFAULT_BACKGROUND_LIMIT, 2)
  assert.equal(DEFAULT_IDLE_CLOSE_MS, 10 * 60_000)

  assert.deepEqual(resolvePoolOptions({
    DSBOT_PROCESS_LIMIT: '12',
    DSBOT_BG_PROCESS_LIMIT: '3',
    DSBOT_IDLE_CLOSE_MS: '300000',
  }), { limit: 12, backgroundLimit: 3, idleCloseMs: 300_000 })

  // Invalid or out-of-range values fall back safely, and backgroundLimit never exceeds limit.
  assert.deepEqual(resolvePoolOptions({
    DSBOT_PROCESS_LIMIT: '1',
    DSBOT_BG_PROCESS_LIMIT: '99',
    DSBOT_IDLE_CLOSE_MS: '100',
  }), { limit: 1, backgroundLimit: 1, idleCloseMs: DEFAULT_IDLE_CLOSE_MS })

  assert.deepEqual(resolvePoolOptions({
    DSBOT_PROCESS_LIMIT: '999',
    DSBOT_BG_PROCESS_LIMIT: '-1',
    DSBOT_IDLE_CLOSE_MS: 'abc',
  }), { limit: DEFAULT_PROCESS_LIMIT, backgroundLimit: DEFAULT_BACKGROUND_LIMIT, idleCloseMs: DEFAULT_IDLE_CLOSE_MS })
})

test('post-finish consumer delay releases claim and still wakes a queued Bot immediately', async t => {
  const pool = new ProcessPool(1)
  const { adapter } = makeScaleHarness(t, { pool, botCount: 2, idleCloseMs: 60_000 })
  // Bot 1 takes the only slot and its stream consumer delays 60ms AFTER the
  // finish chunk (past setPhase(IDLE)'s 0ms timer) before releasing its claim.
  const first = runTurn(adapter, 'bot-01-dm', 'hello-1', { afterFinishDelayMs: 60 })
  await new Promise(resolve => setTimeout(resolve, 15))
  const tQueued = Date.now()
  const second = runTurn(adapter, 'bot-02-dm', 'hello-2')
  const [r1, r2] = await Promise.all([first, second])
  const waitMs = Date.now() - tQueued
  assert.match(r1, /hello-1/)
  assert.match(r2, /hello-2/)
  // Must wake immediately on releaseClaim, never wait 60s for idleCloseMs.
  assert.ok(waitMs < 10_000, `queued Bot waited ${waitMs}ms instead of waking on releaseClaim`)
  assert.equal(pool.active, 1)
})

test('eviction picks the least-recently-active Bot (LRU), keeping hot Bots warm', async t => {
  const pool = new ProcessPool(3)
  const { adapter } = makeScaleHarness(t, { pool, botCount: 4 })

  // Start Bot 1, Bot 2, Bot 3 in order.
  await runTurn(adapter, 'bot-01-dm', 'turn-1')
  await runTurn(adapter, 'bot-02-dm', 'turn-2')
  await runTurn(adapter, 'bot-03-dm', 'turn-3')
  // Touch Bot 1 again so Bot 2 becomes the least-recently-used Bot.
  await runTurn(adapter, 'bot-01-dm', 'turn-1b')

  const engine1 = adapter.live.get('bot-01-dm')?.engine
  const engine2 = adapter.live.get('bot-02-dm')?.engine
  const engine3 = adapter.live.get('bot-03-dm')?.engine
  assert.ok(engine1 && engine2 && engine3)

  // Bot 4 arrives: pool is full (3/3), so Bot 2 (coldest) must be evicted,
  // while hot Bot 1 and Bot 3 keep their warm CLI processes.
  const r4 = await runTurn(adapter, 'bot-04-dm', 'turn-4')
  assert.match(r4, /turn-4/)
  assert.equal(adapter.live.get('bot-02-dm'), undefined, 'coldest Bot 2 was evicted')
  assert.equal(adapter.live.get('bot-01-dm')?.engine, engine1, 'hot Bot 1 stayed warm')
  assert.equal(adapter.live.get('bot-03-dm')?.engine, engine3, 'warm Bot 3 stayed warm')
  assert.equal(pool.active, 3)
})

test('25 Bots rotate cleanly across a 10-slot pool with 15 simultaneous turns and multi-session collaboration', async t => {
  const pool = new ProcessPool(10, { backgroundLimit: 2 })
  let peakActive = 0
  const originalGrant = pool.grant.bind(pool)
  pool.grant = (waiter) => {
    originalGrant(waiter)
    if (pool.active > peakActive) peakActive = pool.active
  }
  const { adapter } = makeScaleHarness(t, { pool, botCount: 25 })

  // Wave 1: 15 distinct Bots fire at once, plus Bots 1 & 2 also answer group
  // sessions concurrently on their same CLI processes (17 concurrent turns total).
  const wave1 = [
    ...Array.from({ length: 15 }, (_, idx) => {
      const id = `bot-${String(idx + 1).padStart(2, '0')}`
      return runTurn(adapter, `${id}-dm`, `wave1-${id}`, { afterFinishDelayMs: 20 })
    }),
    runTurn(adapter, 'bot-01-group', 'collab-01'),
    runTurn(adapter, 'bot-02-group', 'collab-02'),
  ]
  const res1 = await Promise.all(wave1)
  assert.equal(res1.length, 17)
  assert.ok(peakActive <= 10, `pool peakActive (${peakActive}) never exceeded limit 10`)
  assert.ok(peakActive >= 8, `pool actually utilized high concurrency (peakActive=${peakActive})`)
  assert.ok(pool.active <= 10)

  // Wave 2: Remaining 10 Bots (bot-16 .. bot-25) fire simultaneously, evicting
  // idle Wave 1 processes cleanly and completing without deadlock or hang.
  const wave2 = Array.from({ length: 10 }, (_, idx) => {
    const id = `bot-${String(idx + 16).padStart(2, '0')}`
    return runTurn(adapter, `${id}-dm`, `wave2-${id}`)
  })
  const res2 = await Promise.all(wave2)
  assert.equal(res2.length, 10)
  for (let i = 0; i < 10; i += 1) {
    assert.match(res2[i], new RegExp(`wave2-bot-${String(i + 16).padStart(2, '0')}`))
  }
  assert.ok(peakActive <= 10)
  assert.equal(pool.active, 10)
  assert.equal(pool.waiting, 0)
})

test('full global pool + full background sub-quota never evicts an idle business engine', async t => {
  const pool = new ProcessPool(2, { backgroundLimit: 1 })
  const { adapter } = makeScaleHarness(t, { pool, botCount: 2 })

  // 1) Business Bot 1 warms up and becomes idle (active=1/2, bg=0/1).
  await runTurn(adapter, 'bot-01-dm', 'business-ready')
  const businessLive = adapter.live.get('bot-01-dm')
  const businessEngine = businessLive?.engine
  const businessChild = businessEngine?.child
  assert.ok(businessLive && businessEngine && businessChild)

  // 2) First background request occupies the remaining global slot AND the full
  //    background sub-quota (active=2/2, bg=1/1).
  const firstAbort = new AbortController()
  const firstBg = adapter.ask('bot-01-dm', { system: 'Decide.', prompt: 'hang', signal: firstAbort.signal })
  firstBg.catch(() => {})
  for (let i = 0; i < 100 && pool.backgroundActive < 1; i += 1) await new Promise(r => setTimeout(r, 10))
  assert.equal(pool.active, 2)
  assert.equal(pool.backgroundActive, 1)

  // 3) Second background request hits BOTH active===limit AND bg===backgroundLimit:
  //    neither makeRoomFor() nor evictIdleFor('background') may evict Bot 1.
  let secondDone = false
  const secondBg = adapter.ask('bot-01-dm', { system: 'Decide.', prompt: 'answer' }).then(reply => {
    secondDone = true
    return reply
  })
  secondBg.catch(() => {})
  await new Promise(r => setTimeout(r, 100))
  assert.equal(secondDone, false)
  await adapter.evictIdleFor('background')
  assert.equal(businessLive.dead, false, 'idle business live must survive when bg sub-quota is full')
  assert.equal(adapter.live.get('bot-01-dm')?.engine, businessEngine, 'business engine must stay cached')
  assert.equal(businessChild.exitCode === null && businessChild.signalCode === null, true, 'business process must stay alive')

  // 4) Releasing the first background request lets the second background request run cleanly.
  firstAbort.abort(new Error('done'))
  await firstBg.catch(() => {})
  assert.match(await secondBg, /ok: /)
  assert.equal(businessLive.dead, false)
})

test('closing an ACP engine mid-open before setOption never respawns a second CLI process', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-acp-abort-open-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const pool = new ProcessPool(2)
  const engine = new AcpEngine(
    'local-acp-fake',
    { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURE] },
    { findExecutable: path => path, processPool: pool },
  )
  t.after(() => engine.close().catch(() => {}))

  let ensureCalls = 0
  const originalEnsure = engine.ensure.bind(engine)
  engine.ensure = async () => {
    ensureCalls += 1
    return originalEnsure()
  }
  const originalNewSession = engine.newSession.bind(engine)
  engine.newSession = async (peer, args) => {
    const reply = await originalNewSession(peer, args)
    // Simulate abortOpening calling engine.close() right after session/new
    // resolves and right before open() calls setOption('mode').
    await engine.close()
    return reply
  }

  await assert.rejects(
    engine.open('s-abort', { cwd: dir, preset: 'read-only', model: 'default' }),
    error => error.code === 'LOCAL_AGENT_EXIT',
  )
  assert.equal(ensureCalls, 1, 'setOption must never respawn a second CLI after close()')
  assert.equal(engine.peer, undefined)
  assert.equal(pool.active, 0)
})

test('prompt() rejects LOCAL_AGENT_EXIT instead of sending session/prompt when peer closes during setOption', async () => {
  const engine = new AcpEngine(
    'local-acp-fake',
    { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURE] },
    { findExecutable: path => path },
  )
  const sent = []
  const fakePeer = {
    request: async (method) => {
      sent.push(method)
      if (method === 'session/set_config_option') {
        // Simulate engine.close() / process exit clearing peer while setOption is in flight.
        engine.peer = undefined
        throw new Error('pipe closed')
      }
      return {}
    },
  }
  engine.peer = fakePeer
  const session = {
    acpSessionId: 'acp-1',
    dead: false,
    defaultEffort: 'medium',
    effort: undefined,
    configOptions: [{ id: 'thought_level', category: 'thought_level', currentValue: 'medium' }],
    push: () => {},
  }
  await assert.rejects(
    engine.prompt(session, [{ type: 'text', text: 'hi' }], { effort: 'high' }),
    error => error.code === 'LOCAL_AGENT_EXIT',
  )
  assert.deepEqual(sent, ['session/set_config_option'], 'session/prompt must never be sent after peer closed')
})

test('closed JsonRpcPeer rejects later requests immediately and loadSession never falls back to session/new after close', async () => {
  const writes = []
  const peer = new JsonRpcPeer((msg) => {
    writes.push(msg.method)
    if (msg.method === 'session/load') {
      // Simulate process exit / peer close while session/load is in flight.
      queueMicrotask(() => peer.close(new Error('CLI exited')))
    }
  })
  const engine = new AcpEngine(
    'local-acp-fake',
    { name: 'Fake ACP', kind: 'acp', command: process.execPath, args: [FIXTURE] },
    { findExecutable: path => path },
  )
  engine.peer = peer

  await assert.rejects(
    engine.loadSession(peer, { cwd: process.cwd(), mcp: undefined, resumeId: 'old-session' }),
    /CLI exited/,
  )
  assert.deepEqual(writes, ['session/load'], 'must never fall back to session/new after peer closed')
  assert.equal(peer.pending.size, 0)

  // Any direct later request on a closed peer also rejects immediately with zero pending calls.
  await assert.rejects(peer.request('session/prompt', {}, { timeout: 0 }), /CLI exited/)
  assert.equal(peer.pending.size, 0)
  assert.deepEqual(writes, ['session/load'])
})

test('closed JsonRpcPeer drops late inbound messages and suppresses post-close async replies', async () => {
  const writes = []
  const received = []
  let finishAsync
  const peer = new JsonRpcPeer((msg) => writes.push(msg))
  peer.notificationHandler = (method, params) => received.push({ method, params })
  peer.requestHandler = () => new Promise((resolve) => { finishAsync = resolve })

  // Inbound request starts before close; its async reply resolves AFTER close.
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { sessionId: 'acp-shared' } }))
  peer.close(new Error('old process exited'))

  // Late stdout notification from the dead process referencing a reused sessionId
  // must be dropped and never reach notificationHandler.
  peer.handleLine(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-shared', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stale output' } } } }))
  assert.equal(received.length, 0, 'late inbound notice on closed peer must be ignored')

  // Resolving the earlier async request after close must not write to the closed pipe.
  finishAsync({ ok: true })
  await new Promise(r => setTimeout(r, 10))
  assert.equal(writes.length, 0, 'post-close async reply must not write to closed peer')
})
