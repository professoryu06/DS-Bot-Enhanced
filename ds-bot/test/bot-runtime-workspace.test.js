import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { test } from 'node:test'
import { missingWorkspace, validateWorkspace, workspaceKey } from '../src/host/bot-runtime/workspace.js'

test('accepts an existing absolute directory with spaces and Chinese characters', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsb-workspace-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, '工作 空间')
  await mkdir(dir)
  assert.equal(await validateWorkspace(dir), await realpath(dir))
})

test('rejects relative, traversal, nonexistent, and non-directory workspaces', async () => {
  for (const path of ['relative', `${tmpdir()}${sep}..${sep}test`, join(tmpdir(), 'missing-dsb-dir-1234567'), process.execPath]) {
    await assert.rejects(validateWorkspace(path))
  }
})

test('the same folder spelled in another case is one workspace on Windows', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsb-case-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const dir = join(root, 'Project')
  await mkdir(dir)
  const lower = await validateWorkspace(dir)
  const upper = await validateWorkspace(dir.toUpperCase())
  assert.equal(upper, lower)
  assert.equal(workspaceKey(upper), workspaceKey(lower))
  assert.equal(workspaceKey(`${lower}${sep}`), workspaceKey(lower))
})

test('a junction resolves to the directory it points at', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsb-junction-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const target = join(root, 'real')
  const link = join(root, 'link')
  await mkdir(target)
  symlinkSync(target, link, 'junction')
  assert.equal(await validateWorkspace(link), await validateWorkspace(target))
})

test('network shares are refused rather than resolved', async () => {
  await assert.rejects(validateWorkspace('\\\\server\\share\\project'), error => error.code === 'WORKSPACE_UNC')
})

test('a Bot without a working directory fails with a migration hint, never a fallback', async () => {
  for (const value of [undefined, null, '']) {
    await assert.rejects(validateWorkspace(value, { botId: 'b1' }), error => {
      assert.equal(error.code, 'WORKSPACE_REQUIRED')
      assert.match(error.message, /no working directory configured/)
      assert.match(error.message, /not migrated automatically/)
      assert.match(error.message, /no fallback directory/)
      return true
    })
  }
  assert.equal(missingWorkspace('b1').code, 'WORKSPACE_REQUIRED')
})

test('validating a workspace leaves no probe file behind', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsb-probe-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  await validateWorkspace(root)
  assert.deepEqual(await readdir(root), [])
})
