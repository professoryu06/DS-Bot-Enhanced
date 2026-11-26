import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { ProcessPool } from '../src/host/bot-runtime/pool.js'

test('ACP starts queue at the global process limit until a child exits', async t => {
  const pool = new ProcessPool(1)
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
  const spec = { name: 'fake', command: process.execPath, args: [fixture] }
  const options = { findExecutable: path => path, processPool: pool }
  const first = new AcpEngine('one', spec, options)
  const second = new AcpEngine('two', spec, options)
  t.after(async () => { await first.close(); await second.close() })
  await first.open('s1', { cwd: tmpdir(), model: 'default' })
  const firstPid = first.child.pid
  let opened = false
  const opening = second.open('s2', { cwd: tmpdir(), model: 'default' }).then(session => { opened = true; return session })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(opened, false)
  assert.equal(second.child, undefined)
  await first.close()
  await opening
  assert.notEqual(second.child.pid, firstPid)
})

test('closing a queued ACP engine cancels its wait without starting it later', async t => {
  const pool = new ProcessPool(1)
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
  const spec = { name: 'fake', command: process.execPath, args: [fixture] }
  const options = { findExecutable: path => path, processPool: pool }
  const first = new AcpEngine('one', spec, options)
  const second = new AcpEngine('two', spec, options)
  t.after(async () => { await first.close(); await second.close() })
  await first.open('s1', { cwd: tmpdir(), model: 'default' })
  const opening = second.open('s2', { cwd: tmpdir(), model: 'default' })
  const rejected = assert.rejects(opening, /closed while waiting/)
  await new Promise(resolve => setTimeout(resolve, 30))
  await second.close()
  await rejected
  await first.close()
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(second.child, undefined)
})

test('ACP refuses to fall back when its configured spawn directory is missing', async t => {
  const fixture = fileURLToPath(new URL('./fixtures/fake-acp.mjs', import.meta.url))
  const spec = { name: 'fake', command: process.execPath, args: [fixture], spawnCwd: join(tmpdir(), 'missing-dsb-workspace-1234567') }
  const engine = new AcpEngine('one', spec, { findExecutable: path => path })
  t.after(() => engine.close())
  await assert.rejects(engine.open('s1', { cwd: tmpdir(), model: 'default' }), /workspace|ENOENT/i)
})
