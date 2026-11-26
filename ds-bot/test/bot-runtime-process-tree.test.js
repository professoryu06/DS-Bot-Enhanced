import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { registerOwnedProcess, terminateOwnedProcessTree } from '../src/host/bot-runtime/process-tree.js'

test('rejects processes that were not registered as owned', async () => {
  await assert.rejects(terminateOwnedProcessTree({ pid: process.pid, exitCode: null, signalCode: null }), /not owned/i)
})

test('on Windows an owned test parent and its grandchild both exit', { skip: process.platform !== 'win32' }, async t => {
  const script = "const {spawn}=require('child_process'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); console.log(c.pid); setInterval(()=>{},1000)"
  const parent = registerOwnedProcess(spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }))
  const [data] = await once(parent.stdout, 'data')
  const grandchild = Number(String(data).trim())
  assert.ok(Number.isSafeInteger(grandchild) && grandchild > 0)
  let cleaned = false
  t.after(() => {
    if (cleaned) return
    try { parent.kill('SIGKILL') } catch {}
    try { process.kill(grandchild, 'SIGKILL') } catch {}
  })
  const exited = once(parent, 'exit')
  await terminateOwnedProcessTree(parent)
  await exited
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.throws(() => process.kill(grandchild, 0))
  cleaned = true
})

test('no Host module imports the taskkill fallback: it stays unwired until the native helper exists', async () => {
  const { readdirSync, readFileSync } = await import('node:fs')
  const root = fileURLToPath(new URL('../src', import.meta.url))
  const files = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js'))
    .map(entry => join(entry.parentPath ?? entry.path, entry.name))
  const offenders = files.filter(file => /process-tree/u.test(readFileSync(file, 'utf8')))
  assert.deepEqual(offenders, [])
})
