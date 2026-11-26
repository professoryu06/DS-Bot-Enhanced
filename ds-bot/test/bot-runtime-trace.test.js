import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'node:test'
import { TraceLog } from '../src/host/bot-runtime/trace-log.js'

const exec = promisify(execFile)
const TRACE = pathToFileURL(fileURLToPath(new URL('../src/host/bot-runtime/trace-log.js', import.meta.url))).href

test('diagnostics record only allowlisted lifecycle fields, never prompt bodies or secrets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsb-trace-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const log = new TraceLog(dir, () => new Date('2026-11-23T02:00:00Z'))
  await log.record({ event: 'prompt_sent', pid: 123, prompt: 'SECRET_TEST_PROMPT', token: 'SECRET_TEST_TOKEN' })
  const raw = await readFile(join(dir, 'acp-2026-11-23.ndjson'), 'utf8')
  assert.equal(raw.includes('SECRET_TEST'), false)
  assert.deepEqual(JSON.parse(raw), { timestamp: '2026-11-23T02:00:00.000Z', event: 'prompt_sent', pid: 123 })
})

test('unknown event types and string-valued identity fields are rejected', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsb-trace-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const log = new TraceLog(dir)
  await assert.rejects(log.record({ event: 'password', pid: 1 }))
  await assert.rejects(log.record({ event: 'prompt_sent', pid: 'SECRET_TEST_TOKEN' }))
})

test('Bot and Session hashes use a per-directory random salt, never a bare digest', async t => {
  const one = await mkdtemp(join(tmpdir(), 'dsb-trace-salt-'))
  const two = await mkdtemp(join(tmpdir(), 'dsb-trace-salt-'))
  t.after(() => rm(one, { recursive: true, force: true }))
  t.after(() => rm(two, { recursive: true, force: true }))
  const clock = () => new Date('2026-11-23T02:00:00Z')
  await new TraceLog(one, clock).record({ event: 'prompt_sent', botId: 'bot-a', sessionId: 's1' })
  await new TraceLog(one, clock).record({ event: 'prompt_sent', botId: 'bot-a', sessionId: 's1' })
  await new TraceLog(two, clock).record({ event: 'prompt_sent', botId: 'bot-a', sessionId: 's1' })
  const first = (await readFile(join(one, 'acp-2026-11-23.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const other = JSON.parse((await readFile(join(two, 'acp-2026-11-23.ndjson'), 'utf8')).trim())
  // A restart keeps the salt, so the same Bot stays correlatable.
  assert.equal(first[0].botIdHash, first[1].botIdHash)
  // A bare SHA-256 would be reversible by guessing ids; the salt must change it.
  const bare = createHash('sha256').update('bot-a').digest('hex').slice(0, 16)
  assert.notEqual(first[0].botIdHash, bare)
  assert.notEqual(first[0].botIdHash, other.botIdHash)
  assert.notEqual(first[0].sessionIdHash, other.sessionIdHash)
})

test('free text never reaches the log: unknown reasons and non-identifier errors are constant-folded', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsb-trace-whitelist-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const clock = () => new Date('2026-11-23T02:00:00Z')
  const log = new TraceLog(dir, clock)
  await log.record({ event: 'close_live', reason: 'token=SUPERSECRETVALUE the user said something private' })
  await log.record({ event: 'stop_reason_received', reason: 'end_turn' })
  await log.record({
    event: 'interrupted_needs_review',
    error: Object.assign(new Error('PRIVATE_TEST_ERROR with a prompt inside'), { name: 'a sentence, not an identifier', code: 'bad code with spaces' }),
  })
  await log.record({ event: 'process_exit', error: Object.assign(new Error('x'), { name: 'LlmError', code: 'LOCAL_AGENT_EXIT' }) })
  // P1-4: a value can look exactly like an identifier and still be a secret.
  await log.record({ event: 'process_exit', error: Object.assign(new Error('x'), { name: 'Abc123SecretTokenValue', code: 'skLiveABCDEFGH12345678' }) })
  const lines = (await readFile(join(dir, 'acp-2026-11-23.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(lines[0].reason, 'other')
  assert.equal(lines[1].reason, 'end_turn')
  assert.equal(lines[2].errorName, 'Error')
  assert.equal(lines[2].errorCode, 'UNKNOWN')
  assert.equal(lines[3].errorName, 'LlmError')
  assert.equal(lines[3].errorCode, 'LOCAL_AGENT_EXIT')
  assert.equal(lines[4].errorName, 'Error')
  assert.equal(lines[4].errorCode, 'UNKNOWN')
  const raw = JSON.stringify(lines)
  for (const leaked of ['SUPERSECRETVALUE', 'PRIVATE_TEST_ERROR', 'sentence', 'bad code', 'Abc123SecretTokenValue', 'skLiveABCDEFGH12345678']) {
    assert.equal(raw.includes(leaked), false)
  }
})

test('a log that cannot be written degrades silently instead of failing the Bot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsb-trace-broken-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const blocked = join(root, 'not-a-directory')
  await writeFile(blocked, 'x')
  const log = new TraceLog(blocked)
  await log.record({ event: 'prompt_sent', pid: 1 })
  assert.equal(await log.flush(), undefined)
})

test('old daily files are pruned and recent ones kept', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsb-trace-retain-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const clock = () => new Date('2026-11-23T02:00:00Z')
  await writeFile(join(dir, 'acp-2026-11-01.ndjson'), '{}\n')
  await writeFile(join(dir, 'acp-2026-11-20.ndjson'), '{}\n')
  await writeFile(join(dir, 'notes.txt'), 'keep\n')
  const log = new TraceLog(dir, clock, { retentionDays: 7 })
  await log.record({ event: 'prompt_sent' })
  await assert.rejects(readFile(join(dir, 'acp-2026-11-01.ndjson')))
  assert.equal(typeof (await readFile(join(dir, 'acp-2026-11-20.ndjson'), 'utf8')), 'string')
  assert.equal(await readFile(join(dir, 'notes.txt'), 'utf8'), 'keep\n')
  assert.equal(typeof (await readFile(join(dir, 'acp-2026-11-23.ndjson'), 'utf8')), 'string')
})

test('processes starting at once on an empty log directory agree on one salt', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsb-trace-race-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const script = `import { TraceLog } from ${JSON.stringify(TRACE)}
const log = new TraceLog(process.argv[1])
await log.record({ event: 'prompt_sent', botId: 'bot-a', sessionId: 's1' })`
  await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, ['--input-type=module', '-e', script, dir])))
  const day = new Date().toISOString().slice(0, 10)
  const lines = (await readFile(join(dir, `acp-${day}.ndjson`), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  const hashes = new Set(lines.map(line => line.botIdHash))
  assert.equal(hashes.size, 1, 'every process must hash the same Bot with the same salt')
  assert.equal(lines.length, 6)
  assert.equal(lines.some(line => JSON.stringify(line).includes('bot-a')), false)
  const salt = (await readFile(join(dir, 'salt'), 'utf8')).trim()
  assert.match(salt, /^[0-9a-f]{64}$/u)
})

test('many instances starting at once agree on one salt, and never split it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'dsb-trace-same-process-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // 30 instances in one process, released together: the publish must be a single
  // winner that everyone reads, not 30 private salts.
  const logs = Array.from({ length: 30 }, () => new TraceLog(dir, () => new Date('2026-11-23T02:00:00Z')))
  const salts = await Promise.all(logs.map(log => log.loadSalt()))
  assert.equal(new Set(salts).size, 1)
  const onDisk = (await readFile(join(dir, 'salt'), 'utf8')).trim()
  assert.equal(salts[0], onDisk)
  await Promise.all(logs.map(log => log.record({ event: 'prompt_sent', botId: 'bot-a', sessionId: 's1' })))
  const lines = (await readFile(join(dir, 'acp-2026-11-23.ndjson'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  assert.equal(new Set(lines.map(line => line.botIdHash)).size, 1)
  assert.equal(lines.length, 30)
  assert.equal(lines.some(line => JSON.stringify(line).includes('bot-a')), false)
})

test('an empty or corrupt salt disables diagnostics instead of splitting hashes', async t => {
  for (const content of ['', 'not-a-salt', 'a'.repeat(63)]) {
    const dir = await mkdtemp(join(tmpdir(), 'dsb-trace-badsalt-'))
    t.after(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'salt'), content, 'utf8')
    const warnings = []
    const log = new TraceLog(dir, () => new Date('2026-11-23T02:00:00Z'), { onUnavailable: message => warnings.push(message) })
    await assert.rejects(log.loadSalt(), error => error.code === 'SALT_UNAVAILABLE')
    // The record call itself must not reject: diagnostics never break a turn.
    await log.record({ event: 'prompt_sent', botId: 'bot-a' })
    await assert.rejects(readFile(join(dir, 'acp-2026-11-23.ndjson'), 'utf8'))
    assert.equal(warnings.length, 1)
    assert.equal(warnings[0].includes('bot-a'), false)
    assert.equal((await readFile(join(dir, 'salt'), 'utf8')), content, 'a bad salt is never replaced')
  }
})
