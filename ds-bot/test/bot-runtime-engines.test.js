// Step 3: every local CLI engine takes a slot from the one ProcessPool, and
// engines state honestly how many Sessions one process serves.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { stopChild } from '../src/host/local-agents/discover.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ClaudeEngine, ClaudeSession } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { ENGINES, engineOf, ISOLATION_MODES, isolationModeOf } from '../src/host/local-agents/engines.js'
import { ProcessPool } from '../src/host/bot-runtime/pool.js'

const FIXTURE = name => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url))
const specOf = (kind, fixture) => ({ name: `Fake ${kind}`, kind, command: process.execPath, args: [FIXTURE(fixture)] })

test('each engine states whether one process serves a Bot or a single Session', () => {
  assert.equal(ISOLATION_MODES.acp, 'per-bot-multi-session')
  assert.equal(ISOLATION_MODES.codex, 'per-bot-multi-session')
  assert.equal(ISOLATION_MODES.claude, 'per-session-process')
  for (const spec of Object.values(ENGINES)) assert.equal(spec.isolationMode, isolationModeOf(spec))
  assert.equal(engineOf('local-codex-cli').isolationMode, 'per-bot-multi-session')
  assert.equal(engineOf('local-claude-code').isolationMode, 'per-session-process')
  assert.equal(engineOf('local-acp-any', [{ id: 'any', name: 'Any', command: 'x' }]).isolationMode, 'per-bot-multi-session')
})

test('a Codex process waits for a pool slot instead of starting over the limit', async t => {
  const pool = new ProcessPool(1)
  const engine = new CodexEngine('local-codex-fake', specOf('codex', 'fake-codex.mjs'), { findExecutable: path => path, processPool: pool })
  t.after(() => engine.close())
  const held = await pool.acquire()
  let opened = false
  const opening = engine.open('s1', { cwd: tmpdir(), model: 'default' }).then(session => { opened = true; return session })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(opened, false)
  assert.equal(engine.child, undefined)
  held()
  await opening
  assert.equal(opened, true)
  assert.ok(Number.isSafeInteger(engine.child?.pid))
})

test('a Claude process waits for a pool slot and releases it when the process exits', async t => {
  const pool = new ProcessPool(1)
  const engine = new ClaudeEngine('local-claude-fake', specOf('claude', 'fake-claude.mjs'), { findExecutable: path => path, processPool: pool })
  t.after(() => engine.close())
  const held = await pool.acquire()
  let opened = false
  const opening = engine.open('s1', { cwd: tmpdir(), model: 'default' }).then(session => { opened = true; return session })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(opened, false)
  held()
  await opening
  assert.equal(opened, true)
  assert.equal(pool.active, 1)
  engine.forget('s1')
  for (let attempt = 0; attempt < 200 && pool.active > 0; attempt += 1) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(pool.active, 0)
})

test('closing an engine while its start is queued cancels the wait and starts nothing', async t => {
  const pool = new ProcessPool(1)
  const engine = new ClaudeEngine('local-claude-fake', specOf('claude', 'fake-claude.mjs'), { findExecutable: path => path, processPool: pool })
  t.after(() => engine.close())
  const held = await pool.acquire()
  const opening = engine.open('s1', { cwd: tmpdir(), model: 'default' })
  const rejected = assert.rejects(opening, /closed while waiting/)
  await new Promise(resolve => setTimeout(resolve, 30))
  await engine.close()
  await rejected
  held()
  assert.equal(pool.active, 0)
  assert.equal(engine.sessions.get('s1')?.child, undefined)
})

test('a background engine gives up its slot when a business turn needs one', async () => {
  const pool = new ProcessPool(1, { backgroundLimit: 1 })
  const background = await pool.acquire(undefined, { tier: 'background' })
  const controller = new AbortController()
  let started = false
  const business = pool.acquire(controller.signal, { tier: 'business' }).then(release => { started = true; return release })
  await new Promise(setImmediate)
  assert.equal(started, false)
  background()
  const release = await business
  assert.equal(started, true)
  release()
  assert.equal(pool.active, 0)
})

// ---------------------------------------------------------------- P1-0

test('a Codex process starts in the Bot workspace, not in the Host folder', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-codex-cwd-'))
  const pool = new ProcessPool(1)
  const engine = new CodexEngine('local-codex-fake', { ...specOf('codex', 'fake-codex.mjs'), spawnCwd: dir },
    { findExecutable: path => path, processPool: pool })
  // One hook, in order: a Windows folder cannot go while a CLI still sits in it.
  t.after(async () => {
    await engine.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  const thread = await engine.open('s1', { cwd: tmpdir(), model: 'default' })
  await engine.prompt(thread, [{ type: 'text', text: 'show-cwd' }], {})
  let answer = ''
  for (;;) {
    const event = await thread.next()
    if (event.type === 'text') answer += event.text
    else if (event.type === 'done') break
    else if (event.type === 'error') throw event.error
  }
  // Windows may report the 8.3 form of the same folder; the real path is the check.
  const reported = answer.trim().replace(/^process cwd: /u, '')
  assert.equal(realpathSync.native(reported), realpathSync.native(dir))
  assert.equal(pool.active, 1)
})

// ---------------------------------------------------------------- P1-1

test('closing a Claude engine cancels every queued Session, not just the last one', async () => {
  const pool = new ProcessPool(1)
  const engine = new ClaudeEngine('local-claude-fake', specOf('claude', 'fake-claude.mjs'), { findExecutable: path => path, processPool: pool })
  const held = await pool.acquire()
  const starts = ['s1', 's2', 's3'].map(id => engine.open(id, { cwd: tmpdir(), model: 'default' }))
  const rejected = starts.map(start => assert.rejects(start, /closed while waiting|aborted/i))
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(engine.waiting.size, 3)
  await engine.close()
  await Promise.all(rejected)
  held()
  assert.equal(engine.children.size, 0)
  assert.equal(pool.active, 0)
})

// ---------------------------------------------------------------- P1-2

test('stopChild escalates to SIGKILL for a process that ignores SIGTERM', async t => {
  const script = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"
  const child = (await import('node:child_process')).spawn(process.execPath, ['-e', script], { stdio: 'ignore', windowsHide: true })
  t.after(() => { try { child.kill('SIGKILL') } catch {} })
  await new Promise(resolve => child.once('spawn', resolve))
  const started = Date.now()
  assert.equal(await stopChild(child, { graceMs: 100, killMs: 2_000, name: 'stubborn' }), 'exited')
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  assert.ok(Date.now() - started < 5_000)
})

test('stopChild reports a clear error instead of waiting forever', async () => {
  const fake = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, signalCode: null,
    kill: () => true,
  })
  await assert.rejects(stopChild(fake, { graceMs: 30, killMs: 30, name: 'ghost' }), error => {
    assert.equal(error.code, 'PROCESS_EXIT_TIMEOUT')
    assert.match(error.message, /ghost did not exit/)
    return true
  })
})

test('every engine close leaves no live child behind and returns its slot', async t => {
  const pool = new ProcessPool(2)
  const acp = new AcpEngine('local-acp-fake', specOf('acp', 'fake-acp.mjs'), { findExecutable: path => path, processPool: pool })
  const codex = new CodexEngine('local-codex-fake', specOf('codex', 'fake-codex.mjs'), { findExecutable: path => path, processPool: pool })
  t.after(async () => { await acp.close(); await codex.close() })
  await acp.open('s1', { cwd: tmpdir(), model: 'default' })
  const acpChild = acp.child
  await codex.open('s1', { cwd: tmpdir(), model: 'default' })
  const codexChild = codex.child
  assert.equal(pool.active, 2)
  await acp.close()
  await codex.close()
  for (const child of [acpChild, codexChild]) assert.ok(child.exitCode !== null || child.signalCode !== null)
  assert.equal(pool.active, 0)
})

test('a Claude kill targets the process it captured, never the one that replaced it', async () => {
  const engine = new ClaudeEngine('local-claude-fake', specOf('claude', 'fake-claude.mjs'), { findExecutable: path => path })
  const target = new ClaudeSession(engine, 's1')
  target.killGraceMs = 30
  const killed = []
  const oldChild = { pid: 11, exitCode: null, signalCode: null, once: () => {}, kill: signal => killed.push(['old', signal]) }
  target.child = oldChild
  target.kill()
  assert.deepEqual(killed, [['old', 'SIGTERM']])
  const newChild = { pid: 22, exitCode: null, signalCode: null, once: () => {}, kill: signal => killed.push(['new', signal]) }
  target.child = newChild
  await new Promise(resolve => setTimeout(resolve, 120))
  // The delayed SIGKILL reached the old process and only the old process.
  assert.deepEqual(killed, [['old', 'SIGTERM'], ['old', 'SIGKILL']])
  assert.equal(target.child, newChild)
})
