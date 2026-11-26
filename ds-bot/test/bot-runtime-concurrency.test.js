// P1-1 / P1-2: the two single-flight invariants of the adapter.
//   one operation per route+owner, so a workspace switch never builds two engines;
//   one creation per Session, so two callers never hold two live objects.
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'

const tick = () => new Promise(resolve => setTimeout(resolve, 20))

function adapterWith(spawn, { dir, agents, traceLog } = {}) {
  const root = dir ?? mkdtempSync(join(tmpdir(), 'dsb-conc-'))
  const adapter = new LocalAgentAdapter({
    rt: { warn: () => {} },
    customAgents: () => agents ?? [{ id: 'fake', name: 'Fake', command: 'x', args: [] }],
    findExecutable: path => path,
    spawnEngine: spawn,
    record: () => undefined,
    saveRecord: () => {},
    presetFor: () => 'workspace-write',
    botForSession: sessionId => (sessionId === undefined ? undefined : 'bot-a'),
    cwdFor: async () => root,
    probeCwd: () => root,
    toolsFor: () => [],
    ...(traceLog === undefined ? {} : { traceLog }),
  })
  return { adapter, root }
}

const TWO_AGENTS = [
  { id: 'fake', name: 'Fake', command: 'x', args: [] },
  { id: 'fake2', name: 'Fake Two', command: 'y', args: [] },
]

test('P1-1. concurrent workspace switches share one close and one new engine', async t => {
  const one = mkdtempSync(join(tmpdir(), 'dsb-ws-a-'))
  const two = mkdtempSync(join(tmpdir(), 'dsb-ws-b-'))
  t.after(() => { rmSync(one, { force: true, recursive: true }); rmSync(two, { force: true, recursive: true }) })
  const created = []
  let closes = 0
  const gate = Promise.withResolvers()
  const { adapter } = adapterWith(() => {
    const engine = {
      route: 'local-acp-fake',
      dsBotWorkspace: undefined,
      closed: false,
      close: async () => {
        closes += 1
        await gate.promise
        engine.closed = true
      },
    }
    created.push(engine)
    return engine
  })
  t.after(() => adapter.dispose())
  const first = await adapter.engine('local-acp-fake', 'bot-a', one)
  assert.equal(created.length, 1)

  const a = adapter.engine('local-acp-fake', 'bot-a', two)
  const b = adapter.engine('local-acp-fake', 'bot-a', two)
  await tick()
  assert.equal(created.length, 1, 'no new engine while the old one is still closing')
  assert.equal(closes, 1, 'the old engine is closed once, not once per caller')
  assert.equal(first.closed, false)
  gate.resolve()
  const [engineA, engineB] = await Promise.all([a, b])
  assert.equal(engineA, engineB)
  assert.equal(created.length, 2, 'exactly one replacement engine')
  assert.equal(adapter.engines.size, 1)
  assert.equal([...adapter.engines.values()][0], engineA)
  assert.equal(engineA.dsBotWorkspace, two)
})

test('P1-1. a failed close stops the switch and starts nothing', async t => {
  const one = mkdtempSync(join(tmpdir(), 'dsb-ws-c-'))
  const two = mkdtempSync(join(tmpdir(), 'dsb-ws-d-'))
  t.after(() => { rmSync(one, { force: true, recursive: true }); rmSync(two, { force: true, recursive: true }) })
  const created = []
  const { adapter } = adapterWith(() => {
    const engine = {
      route: 'local-acp-fake',
      dsBotWorkspace: undefined,
      close: async () => { throw new Error('process still running') },
    }
    created.push(engine)
    return engine
  })
  t.after(() => adapter.dispose())
  const first = await adapter.engine('local-acp-fake', 'bot-a', one)
  await assert.rejects(adapter.engine('local-acp-fake', 'bot-a', two), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    assert.match(error.message, /could not be closed/)
    return true
  })
  assert.equal(created.length, 1, 'no replacement engine after a failed close')
  assert.equal(adapter.engines.size, 1, 'the old engine stays cached for a retry')
  assert.equal([...adapter.engines.values()][0], first)
})

test('P1-1. a switch in one Bot never blocks another Bot', async t => {
  const one = mkdtempSync(join(tmpdir(), 'dsb-ws-e-'))
  const two = mkdtempSync(join(tmpdir(), 'dsb-ws-f-'))
  t.after(() => { rmSync(one, { force: true, recursive: true }); rmSync(two, { force: true, recursive: true }) })
  const created = []
  const gate = Promise.withResolvers()
  const { adapter } = adapterWith(() => {
    const engine = {
      route: 'local-acp-fake',
      dsBotWorkspace: undefined,
      close: async () => { await gate.promise },
    }
    created.push(engine)
    return engine
  })
  t.after(() => adapter.dispose())
  await adapter.engine('local-acp-fake', 'bot-a', one)
  const switching = adapter.engine('local-acp-fake', 'bot-a', two)
  await tick()
  const other = await adapter.engine('local-acp-fake', 'bot-b', two)
  assert.equal(other.dsBotWorkspace, two)
  assert.equal(created.length, 2)
  gate.resolve()
  await switching
})

test('P1-2. two callers of one new Session share one live object and both claim it', async t => {
  const { adapter } = adapterWith(() => ({ route: 'local-acp-fake', dsBotWorkspace: undefined, close: async () => {} }))
  t.after(() => adapter.dispose())
  const gate = Promise.withResolvers()
  const cwdFor = adapter.deps.cwdFor
  let calls = 0
  adapter.deps.cwdFor = async sessionId => { calls += 1; await gate.promise; return cwdFor(sessionId) }
  const options = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const first = adapter.liveFor(options, 'read-only', { claim: true })
  const second = adapter.liveFor(options, 'read-only', { claim: true })
  gate.resolve()
  const [a, b] = await Promise.all([first, second])
  assert.equal(a, b, 'both callers must hold the same live object')
  assert.equal(adapter.live.get('s1'), a)
  assert.equal(a.claims, 2, 'each caller holds its own claim')
  assert.equal(calls >= 1, true)
  adapter.releaseClaim(a)
  adapter.releaseClaim(b)
  assert.equal(a.claims, 0)
})

test('P1-2. different Sessions still create concurrently', async t => {
  const { adapter } = adapterWith(() => ({ route: 'local-acp-fake', dsBotWorkspace: undefined, close: async () => {} }))
  t.after(() => adapter.dispose())
  const gate = Promise.withResolvers()
  const cwdFor = adapter.deps.cwdFor
  adapter.deps.cwdFor = async sessionId => { await gate.promise; return cwdFor(sessionId) }
  const one = adapter.liveFor({ sessionId: 's1', provider: 'local-acp-fake', model: 'default' }, 'read-only')
  const two = adapter.liveFor({ sessionId: 's2', provider: 'local-acp-fake', model: 'default' }, 'read-only')
  gate.resolve()
  const [a, b] = await Promise.all([one, two])
  assert.notEqual(a, b)
  assert.equal(adapter.live.get('s1'), a)
  assert.equal(adapter.live.get('s2'), b)
})

test('P1-2. a failed creation leaves nothing behind and can be retried', async t => {
  const { adapter } = adapterWith(() => ({ route: 'local-acp-fake', dsBotWorkspace: undefined, close: async () => {} }))
  t.after(() => adapter.dispose())
  const options = { sessionId: 's3', provider: 'local-acp-fake', model: 'default' }
  let broken = true
  const cwdFor = adapter.deps.cwdFor
  adapter.deps.cwdFor = async sessionId => {
    if (broken) throw new Error('folder is gone')
    return cwdFor(sessionId)
  }
  const first = adapter.liveFor(options, 'read-only')
  const second = adapter.liveFor(options, 'read-only')
  await assert.rejects(first, /folder is gone/)
  await assert.rejects(second, /folder is gone/)
  assert.equal(adapter.live.has('s3'), false)
  broken = false
  const live = await adapter.liveFor(options, 'read-only')
  assert.equal(adapter.live.get('s3'), live)
})

// ---------------------------------------------------------------- P0-1

test('P0-1. a claimed Session is never torn down by a workspace change', async t => {
  const one = mkdtempSync(join(tmpdir(), 'dsb-claim-a-'))
  const two = mkdtempSync(join(tmpdir(), 'dsb-claim-b-'))
  t.after(() => { rmSync(one, { force: true, recursive: true }); rmSync(two, { force: true, recursive: true }) })
  const created = []
  const { adapter } = adapterWith(() => {
    const engine = { route: 'local-acp-fake', dsBotWorkspace: undefined, closed: 0, close: async () => { engine.closed += 1 } }
    created.push(engine)
    return engine
  })
  t.after(() => adapter.dispose())
  const root = { dir: one }
  adapter.deps.cwdFor = async () => root.dir
  const options = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(options, 'read-only', { claim: true })
  assert.equal(live.claims, 1)
  assert.equal(live.state, 'idle', 'the dangerous window: claimed but not streaming yet')

  root.dir = two
  await assert.rejects(adapter.liveFor(options, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_BUSY')
    return true
  })
  assert.equal(live.dead, false, 'the claimed Session must stay alive')
  assert.equal(live.claims, 1, 'the other caller still holds its claim')
  assert.equal(created[0].closed, 0)
  assert.equal(adapter.engines.size, 1)

  // The original caller finishes: exactly one release, then the switch may proceed.
  adapter.releaseClaim(live)
  assert.equal(live.claims, 0)
  const moved = await adapter.liveFor(options, 'read-only', { claim: true })
  assert.notEqual(moved, live)
  assert.equal(moved.cwd, realpathSync.native(two))
  assert.equal(adapter.engines.size, 1)
  adapter.releaseClaim(moved)
})

test('P0-1. a model or permission change while claimed is refused, not forced', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claim-model-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const { adapter } = adapterWith(() => ({ route: 'local-acp-fake', dsBotWorkspace: undefined, close: async () => {} }))
  t.after(() => adapter.dispose())
  adapter.deps.cwdFor = async () => dir
  const options = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(options, 'read-only', { claim: true })
  await assert.rejects(adapter.liveFor({ ...options, model: 'other' }, 'read-only'), error => error.code === 'LOCAL_AGENT_BUSY')
  await assert.rejects(adapter.liveFor(options, 'workspace-write'), error => error.code === 'LOCAL_AGENT_BUSY')
  await assert.rejects(adapter.liveFor({ ...options, provider: 'local-codex-cli' }, 'read-only'), error => error.code === 'LOCAL_AGENT_BUSY')
  assert.equal(live.dead, false)
  assert.equal(live.claims, 1)
  adapter.releaseClaim(live)
})

test('P0-1. a running turn keeps its Session when the model changes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-claim-run-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const { adapter } = adapterWith(() => ({ route: 'local-acp-fake', dsBotWorkspace: undefined, close: async () => { throw new Error('must not close') } }))
  t.after(() => adapter.dispose())
  adapter.deps.cwdFor = async () => dir
  const options = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(options, 'read-only', { claim: true })
  live.state = 'running'
  live.phase = 'streaming'
  const same = await adapter.liveFor({ ...options, model: 'other' }, 'read-only')
  assert.equal(same, live, 'a running turn is not interrupted by a model change')
  adapter.releaseClaim(live)
})

// ---------------------------------------------------------------- P1-1

test('P1-1. a close failure on the liveFor path starts no replacement engine', async t => {
  const one = mkdtempSync(join(tmpdir(), 'dsb-closefail-a-'))
  const two = mkdtempSync(join(tmpdir(), 'dsb-closefail-b-'))
  t.after(() => { rmSync(one, { force: true, recursive: true }); rmSync(two, { force: true, recursive: true }) })
  const created = []
  let failClose = true
  const { adapter } = adapterWith(() => {
    const engine = {
      route: 'local-acp-fake',
      dsBotWorkspace: undefined,
      close: async () => { if (failClose) throw new Error('still running') },
    }
    created.push(engine)
    return engine
  })
  t.after(() => adapter.dispose())
  const root = { dir: one }
  adapter.deps.cwdFor = async () => root.dir
  const options = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(options, 'read-only', { claim: true })
  adapter.releaseClaim(live)

  root.dir = two
  await assert.rejects(adapter.liveFor(options, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    assert.match(error.message, /could not be closed/)
    return true
  })
  assert.equal(created.length, 1, 'no replacement engine after a failed close')
  assert.equal(adapter.engines.size, 1, 'the old engine stays cached, so a retry can close it')

  // The retry still fails while the close fails, and creates nothing.
  await assert.rejects(adapter.liveFor(options, 'read-only', { claim: true }), /could not be closed/)
  assert.equal(created.length, 1)

  failClose = false
  const moved = await adapter.liveFor(options, 'read-only', { claim: true })
  assert.equal(created.length, 2)
  assert.equal(moved.cwd, realpathSync.native(two))
  assert.equal(adapter.engines.size, 1)
  adapter.releaseClaim(moved)
})

test('P1-1. two callers switching at once share the same close failure', async t => {
  const one = mkdtempSync(join(tmpdir(), 'dsb-closefail-c-'))
  const two = mkdtempSync(join(tmpdir(), 'dsb-closefail-d-'))
  t.after(() => { rmSync(one, { force: true, recursive: true }); rmSync(two, { force: true, recursive: true }) })
  const created = []
  const { adapter } = adapterWith(() => {
    const engine = { route: 'local-acp-fake', dsBotWorkspace: undefined, close: async () => { throw new Error('still running') } }
    created.push(engine)
    return engine
  })
  t.after(() => adapter.dispose())
  const root = { dir: one }
  adapter.deps.cwdFor = async () => root.dir
  const options = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(options, 'read-only', { claim: true })
  adapter.releaseClaim(live)
  root.dir = two
  const results = await Promise.allSettled([
    adapter.liveFor(options, 'read-only', { claim: true }),
    adapter.liveFor(options, 'read-only', { claim: true }),
  ])
  assert.deepEqual(results.map(entry => entry.status), ['rejected', 'rejected'])
  for (const entry of results) assert.equal(entry.reason.code, 'LOCAL_AGENT_CLOSE_FAILED')
  assert.equal(created.length, 1)
})

// ---------------------------------------------------------------- P0-1 (round 4)

test('P0-1. a failed close on a route change blocks every later engine for that Bot', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-routefail-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const created = []
  let failClose = true
  const { adapter } = adapterWith((kind, route) => {
    const engine = {
      route,
      dsBotWorkspace: undefined,
      forget: () => {},
      close: async () => { if (failClose) throw new Error('still running') },
    }
    created.push(engine)
    return engine
  }, { agents: TWO_AGENTS })
  t.after(() => adapter.dispose())
  adapter.deps.cwdFor = async () => dir
  const base = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(base, 'read-only', { claim: true })
  adapter.releaseClaim(live)

  // route A -> route B: the old engine will not close, so B never starts.
  await assert.rejects(adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    return true
  })
  assert.equal(created.length, 1, 'no second engine after a failed close')
  assert.equal(adapter.engines.size, 1, 'the failed engine stays cached for the retry')

  // Retrying route B retries the close, and still creates nothing.
  await assert.rejects(adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    return true
  })
  assert.equal(created.length, 1)
  assert.equal(adapter.engines.size, 1)

  // Another Session of the same Bot cannot go around the barrier either.
  await assert.rejects(adapter.liveFor({ ...base, sessionId: 's2', provider: 'local-acp-fake2' }, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    return true
  })
  assert.equal(created.length, 1, 'another Session of the Bot must not start a second engine')
  assert.equal(adapter.engines.size, 1)

  // Once the old engine closes, exactly one replacement appears.
  failClose = false
  const moved = await adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  assert.equal(created.length, 2)
  assert.equal(adapter.engines.size, 1)
  assert.equal([...adapter.engines.values()][0], moved.engine)
  adapter.releaseClaim(moved)
})

test('P0-1. a failed close on a model or preset change leaks no claim and reuses nothing', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-reopenfail-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const created = []
  let failClose = true
  const { adapter } = adapterWith(() => {
    const engine = {
      route: 'local-acp-fake',
      dsBotWorkspace: undefined,
      forget: () => {},
      close: async () => { if (failClose) throw new Error('still running') },
    }
    created.push(engine)
    return engine
  })
  t.after(() => adapter.dispose())
  adapter.deps.cwdFor = async () => dir
  const base = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(base, 'read-only', { claim: true })
  adapter.releaseClaim(live)

  await assert.rejects(adapter.liveFor({ ...base, model: 'other' }, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    return true
  })
  assert.equal(live.claims, 0, 'a failed close must not keep the claim of the caller that asked')
  assert.equal(live.dead, true)
  assert.equal(created.length, 1)

  // The retry reopens nothing: the dead bridge is not reused and no engine starts.
  await assert.rejects(adapter.liveFor({ ...base, model: 'other' }, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    return true
  })
  assert.equal(live.dead, true, 'the failed live stays for the close retry')
  assert.equal(created.length, 1, 'the failed engine is neither reused nor replaced')

  failClose = false
  const reopened = await adapter.liveFor({ ...base, model: 'other' }, 'read-only', { claim: true })
  assert.equal(created.length, 2, 'exactly one replacement engine')
  assert.equal(adapter.engines.size, 1)
  assert.equal(reopened.model, 'other')
  adapter.releaseClaim(reopened)
})

test('P0-1. disposeLive retries are idempotent: one close_live trace and one forget', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-disposeidem-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const created = []
  const traces = []
  let forgets = 0
  let failClose = true
  const { adapter } = adapterWith(() => {
    const engine = {
      route: 'local-acp-fake',
      dsBotWorkspace: undefined,
      forget: () => { forgets += 1 },
      close: async () => { if (failClose) throw new Error('still running') },
    }
    created.push(engine)
    return engine
  }, { traceLog: { record: async entry => { traces.push(entry) }, flush: async () => {} } })
  t.after(() => adapter.dispose())
  adapter.deps.cwdFor = async () => dir
  const base = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(base, 'read-only', { claim: true })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await assert.rejects(adapter.closeLive(live, { idle: true }), error => {
      assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
      return true
    })
    assert.equal(adapter.live.get('s1'), live, 'the failed live stays for the retry')
    assert.equal(adapter.engines.size, 1)
  }
  assert.equal(created.length, 1)

  failClose = false
  await adapter.closeLive(live, { idle: true })
  assert.equal(traces.filter(entry => entry.event === 'close_live').length, 1, 'the session teardown runs once')
  assert.equal(forgets, 1, 'forget is called once')
  assert.equal(adapter.live.has('s1'), false)
  assert.equal(adapter.engines.size, 0)
})

// ---------------------------------------------------------------- P0-2 (round 5)

test('P0-2. a close still in flight blocks another Session of the Bot from starting an engine', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-closing-gate-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const created = []
  let gate = Promise.withResolvers()
  const { adapter } = adapterWith((kind, route) => {
    const engine = {
      route,
      dsBotWorkspace: undefined,
      forget: () => {},
      close: async () => { await gate.promise },
    }
    created.push(engine)
    return engine
  }, { agents: TWO_AGENTS })
  t.after(() => { gate.resolve(); return adapter.dispose() })
  adapter.deps.cwdFor = async () => dir
  const base = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(base, 'read-only', { claim: true })
  adapter.releaseClaim(live)

  // s1 switches route A -> route B; the old engine's close has not returned.
  const s1 = adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  await tick()
  assert.equal(created.length, 1)
  assert.equal(live.dead, true, 'the old bridge is gone while its engine is still closing')

  // s2, another Session of the same Bot, asks for route B while the close hangs.
  let s2Settled = false
  const s2 = adapter.liveFor({ ...base, sessionId: 's2', provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  s2.then(() => { s2Settled = true }, () => { s2Settled = true })
  await tick()
  assert.equal(created.length, 1, 'no engine starts while the old one is still closing')
  assert.equal(s2Settled, false, 's2 waits on the close instead of starting an engine')

  gate.reject(new Error('still running'))
  const failed = await Promise.allSettled([s1, s2])
  assert.deepEqual(failed.map(entry => entry.status), ['rejected', 'rejected'])
  for (const entry of failed) assert.equal(entry.reason.code, 'LOCAL_AGENT_CLOSE_FAILED')
  assert.equal(created.length, 1, 'a failed close starts no engine at all')
  assert.equal(adapter.engines.size, 1, 'the old engine stays cached for the retry')

  // Once the close succeeds, exactly one replacement appears.
  gate = Promise.withResolvers()
  const moved = adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  await tick()
  gate.resolve()
  const result = await moved
  assert.equal(created.length, 2, 'exactly one replacement engine')
  assert.equal(adapter.engines.size, 1)
  assert.equal([...adapter.engines.values()][0], result.engine)
  adapter.releaseClaim(result)
})

// ---------------------------------------------------------------- P1-3 (round 5)

test('P1-3. one engine is never asked to close twice at once', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-single-close-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const created = []
  let activeCloses = 0
  let maxActiveCloses = 0
  let totalCloses = 0
  let closeMode = 'fail'
  let gate = Promise.withResolvers()
  const { adapter } = adapterWith((kind, route) => {
    const engine = {
      route,
      dsBotWorkspace: undefined,
      forget: () => {},
      close: async () => {
        totalCloses += 1
        activeCloses += 1
        maxActiveCloses = Math.max(maxActiveCloses, activeCloses)
        try {
          if (closeMode === 'gate') await gate.promise
          else throw new Error('still running')
        } finally {
          activeCloses -= 1
        }
      },
    }
    created.push(engine)
    return engine
  }, { agents: TWO_AGENTS })
  t.after(() => { gate.resolve(); return adapter.dispose() })
  adapter.deps.cwdFor = async () => dir
  const base = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(base, 'read-only', { claim: true })
  adapter.releaseClaim(live)

  // One close failure first: the engine stays cached, marked for the retry.
  await assert.rejects(adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    return true
  })
  assert.equal(totalCloses, 1)
  assert.equal(adapter.engines.size, 1)

  // s1 and s2 retry at once; the retried close hangs until the gate opens.
  closeMode = 'gate'
  const s1 = adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  const s2 = adapter.liveFor({ ...base, sessionId: 's2', provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  await tick()
  assert.equal(maxActiveCloses, 1, 'never two closes of one engine at the same time')
  assert.equal(totalCloses, 2, 'the failed close plus one shared retry')
  assert.equal(created.length, 1, 'no engine starts while the close hangs')

  gate.resolve()
  const [one, two] = await Promise.all([s1, s2])
  assert.equal(maxActiveCloses, 1)
  assert.equal(totalCloses, 2, 'the shared retry is the last close')
  assert.equal(created.length, 2, 'exactly one replacement engine')
  assert.equal(adapter.engines.size, 1)
  assert.equal(one.engine, two.engine, 'both Sessions run on the one replacement')
  adapter.releaseClaim(one)
  adapter.releaseClaim(two)
})

// ---------------------------------------------------------------- P1-4 / P1-5 (round 6)

test('P1-4. a dead live never re-closes an engine that another Session already closed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-dead-closed-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const created = []
  let calls = 0
  let closedOnce = false
  const { adapter } = adapterWith((kind, route) => {
    const engine = {
      route,
      dsBotWorkspace: undefined,
      forget: () => {},
      close: async () => {
        if (engine !== created[0]) return
        calls += 1
        if (calls === 1) throw new Error('still running')
        if (closedOnce) throw new Error('already closed')
        closedOnce = true
      },
    }
    created.push(engine)
    return engine
  }, { agents: TWO_AGENTS })
  t.after(() => adapter.dispose())
  adapter.deps.cwdFor = async () => dir
  const base = { sessionId: 's1', provider: 'local-acp-fake', model: 'default' }
  const live = await adapter.liveFor(base, 'read-only', { claim: true })
  adapter.releaseClaim(live)

  // s1 fails closing engine 1, leaving live dead in the map.
  await assert.rejects(adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true }), error => {
    assert.equal(error.code, 'LOCAL_AGENT_CLOSE_FAILED')
    return true
  })
  assert.equal(calls, 1)

  // s2 retries later, closes engine 1 cleanly, and starts engine 2.
  const two = await adapter.liveFor({ ...base, sessionId: 's2', provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  assert.equal(calls, 2)
  assert.equal(created.length, 2)
  assert.equal(adapter.engines.size, 1)

  // s1 arrives afterwards: its dead live must not call close() a third time on engine 1.
  const one = await adapter.liveFor({ ...base, provider: 'local-acp-fake2' }, 'read-only', { claim: true })
  assert.equal(calls, 2, 'already-closed engine is never closed again')
  assert.equal(created.length, 2)
  assert.equal(adapter.engines.size, 1)
  assert.equal(one.engine, two.engine)
  adapter.releaseClaim(one)
  adapter.releaseClaim(two)
})

test('P1-5. synchronous reentry into closeEngine shares the single in-flight close', async t => {
  const { adapter } = adapterWith(() => ({ route: 'local-acp-fake', dsBotWorkspace: undefined, close: async () => {} }))
  t.after(() => adapter.dispose())
  let calls = 0
  let reentrant
  const driver = {
    route: 'local-acp-fake',
    close() {
      calls += 1
      if (calls === 1) reentrant = adapter.closeEngine(driver, 'reentrant close')
      return Promise.resolve()
    },
  }
  adapter.engines.set('local-acp-fake\u0000bot-a', driver)
  const first = adapter.closeEngine(driver, 'initial close')
  await Promise.all([first, reentrant])
  assert.equal(calls, 1, 'synchronous reentry sees dsBotClosing and never calls close() twice')
  assert.equal(reentrant, first)
  assert.equal(adapter.engines.size, 0)
})
