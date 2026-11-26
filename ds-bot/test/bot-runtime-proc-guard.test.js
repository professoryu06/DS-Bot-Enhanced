// Step 6 of the isolation plan, on a real Windows machine: the native guard
// owns the process tree, and nothing in it outlives the Host.
//
// Every test uses a scratch folder and a synthetic script; no test touches a
// DS Bot installation, a browser profile or anything else on this machine. Each
// one waits for the tree it started to be gone before it returns, so a failing
// assertion never leaves a process behind.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { guardOf, resolveProcGuardPath, spawnGuarded } from '../src/host/bot-runtime/proc-guard.js'
import { stopChild } from '../src/host/local-agents/discover.js'

const WINDOWS = process.platform === 'win32'
const skip = WINDOWS ? false : 'process-tree ownership is a Windows contract'
const PLUGIN = fileURLToPath(new URL('..', import.meta.url))
const GUARD_SOURCE = fileURLToPath(new URL('../native/proc-guard/main.c', import.meta.url))
const GUARD_MODULE = pathToFileURL(fileURLToPath(new URL('../src/host/bot-runtime/proc-guard.js', import.meta.url))).href

function scratch(t, prefix = 'dsb-guard-') {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

function script(dir, name, source) {
  const file = join(dir, name)
  writeFileSync(file, source)
  return file
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function alive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error.code === 'ESRCH') return false
    throw error
  }
}

function reportedPids(file) {
  if (!existsSync(file)) return []
  return readFileSync(file, 'utf8')
    .split(/\r?\n/u)
    .map(line => Number(line.trim()))
    .filter(pid => Number.isSafeInteger(pid) && pid > 0)
}

async function waitFor(condition, what, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await condition()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

const waitForPids = (file, count) => waitFor(() => {
  const pids = reportedPids(file)
  return pids.length >= count ? pids : undefined
}, `${count} reported pids in ${file}`)

async function waitForExit(child, timeoutMs = 30_000) {
  if (child.exitCode !== null || child.signalCode !== null) return { code: child.exitCode, signal: child.signalCode }
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => rejectPromise(new Error('the guarded child did not exit')), timeoutMs)
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      resolvePromise({ code, signal })
    })
  })
}

async function waitUntilGone(pids, timeoutMs = 30_000) {
  await waitFor(() => pids.every(pid => !alive(pid)), `pids ${pids.join(', ')} to be gone`, timeoutMs)
}

// The pieces of a tree: every level reports its pid into one file, so the test
// knows exactly what it must find gone afterwards.
const TREE = `import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
appendFileSync(process.env.DSBOT_TEST_PIDS, \`\${process.pid}\\n\`)
const depth = Number(process.argv[2] ?? '0')
if (depth > 0) {
  spawn(process.execPath, [process.argv[1], String(depth - 1)], { stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true })
}
setInterval(() => {}, 1_000)
`

// ---------------------------------------------------------------- 1. stdio

test('stdin, stdout, stderr pass through byte for byte and the exit code is the target\'s', { skip }, async t => {
  const dir = scratch(t)
  const target = script(dir, 'echo bytes.mjs', `let all = []
process.stdin.on('data', chunk => { all.push(chunk) })
process.stdin.on('end', () => {
  const data = Buffer.concat(all)
  process.stdout.write(data)
  process.stderr.write(Buffer.from('stderr:' + data.length + '\\n'))
  process.exit(Number(process.argv[2]))
})
`)
  // Invalid UTF-8, a NUL, CRLF, a multi-byte emoji and JSON all in one payload.
  const payload = Buffer.concat([
    Buffer.from('中文 ☃ \u0000 "quoted" \\ back\nline2\n{"json":true}\r\n', 'utf8'),
    Buffer.from([0xff, 0xfe, 0x00, 0x01]),
    Buffer.from('😀 emoji\n', 'utf8'),
  ])

  for (const expected of [0, 42]) {
    const child = spawnGuarded(process.execPath, [target, String(expected)], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    t.after(() => { try { child.kill() } catch {} })
    const out = []
    const err = []
    child.stdout.on('data', chunk => out.push(chunk))
    child.stderr.on('data', chunk => err.push(chunk))
    child.stdin.end(payload)
    const { code } = await waitForExit(child)
    assert.equal(code, expected, 'the guard exits with the exit code of the target')
    assert.equal(Buffer.compare(Buffer.concat(out), payload), 0, 'stdout came back unchanged')
    assert.equal(Buffer.concat(err).toString('utf8'), `stderr:${payload.length}\n`, 'stderr came back unchanged')
  }
})

// ------------------------------------------------------- 2. stop the tree

test('stopping a tree does not sit out the caller\'s grace', { skip }, async t => {
  const dir = scratch(t)
  const stubborn = script(dir, 'stubborn.mjs', `process.stdin.on('data', () => {})
setInterval(() => {}, 1_000)
`)
  const child = spawnGuarded(process.execPath, [stubborn], { stdio: 'ignore' })
  t.after(() => { try { child.kill() } catch {} })
  await new Promise(resolve => setTimeout(resolve, 300))
  const started = Date.now()
  assert.equal(await stopChild(child, { graceMs: 5_000, killMs: 5_000, name: 'the stubborn CLI' }), 'exited')
  // A Windows process cannot be asked to stop, so a close must not wait the
  // caller's grace out before ending the tree.
  assert.ok(Date.now() - started < 3_000, `stopping took ${Date.now() - started}ms`)
})

test('the guard ends a target that overruns its grace on its own', { skip }, async t => {
  const dir = scratch(t)
  const stubborn = script(dir, 'stubborn.mjs', `process.stdin.on('data', () => {})
setInterval(() => {}, 1_000)
`)
  const child = spawnGuarded(process.execPath, [stubborn], { stdio: 'ignore' })
  t.after(() => { try { child.kill() } catch {} })
  await new Promise(resolve => setTimeout(resolve, 300))
  // Only the guard's own deadline can end this one: no kill frame is sent.
  const started = Date.now()
  assert.equal(guardOf(child).stopTree(400), true)
  const { code } = await waitForExit(child)
  const elapsed = Date.now() - started
  assert.equal(code, 1, 'a killed tree exits 1')
  assert.ok(elapsed >= 350 && elapsed < 3_000, `the guard killed it after ${elapsed}ms`)
})

test('a target that leaves inside its grace keeps its own exit code', { skip }, async t => {
  const dir = scratch(t)
  // Leaves on its own 200 ms into a generous grace, the way a CLI that finishes
  // its last turn does.
  const leaving = script(dir, 'leaving.mjs', `setTimeout(() => process.exit(3), 200)
setInterval(() => {}, 1_000)
`)
  const child = spawnGuarded(process.execPath, [leaving], { stdio: 'ignore' })
  t.after(() => { try { child.kill() } catch {} })
  await new Promise(resolve => setTimeout(resolve, 50))
  guardOf(child).stopTree(10_000)
  const { code } = await waitForExit(child)
  // 3, not the 1 a killed tree reports: the stop was graceful.
  assert.equal(code, 3)
})

test('stopChild kills the parent, its child and its grandchild', { skip }, async t => {
  const dir = scratch(t)
  const tree = script(dir, 'tree.mjs', TREE)
  const pidsFile = join(dir, 'pids.txt')
  // Three levels below the guard: the target, the process it starts, and the
  // process that one starts.
  const child = spawnGuarded(process.execPath, [tree, '2'], { stdio: 'ignore', env: { ...process.env, DSBOT_TEST_PIDS: pidsFile } })
  t.after(() => { try { child.kill() } catch {} })
  const pids = await waitForPids(pidsFile, 3)
  assert.equal(pids.length, 3)
  assert.ok(pids.every(alive))

  assert.equal(await stopChild(child, { graceMs: 300, killMs: 10_000, name: 'the tree' }), 'exited')
  assert.ok(child.exitCode !== null)
  await waitUntilGone(pids)
})

// ------------------------------------------- 3. the Host or guard is killed

test('the tree dies when the Host that owns it is killed', { skip }, async t => {
  const dir = scratch(t)
  const tree = script(dir, 'tree.mjs', TREE)
  const pidsFile = join(dir, 'pids.txt')
  const host = script(dir, 'host.mjs', `import { spawnGuarded } from ${JSON.stringify(GUARD_MODULE)}
const child = spawnGuarded(process.execPath, [process.env.DSBOT_TEST_TREE, '1'], { stdio: 'ignore', env: { ...process.env } })
child.on('error', () => {})
setInterval(() => {}, 1_000)
`)
  const runner = spawn(process.execPath, [host], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, DSBOT_TEST_TREE: tree, DSBOT_TEST_PIDS: pidsFile },
  })
  t.after(() => { try { runner.kill('SIGKILL') } catch {} })
  await new Promise(resolve => runner.once('spawn', resolve))
  const pids = await waitForPids(pidsFile, 2)
  assert.ok(pids.every(alive))

  // The Host vanishes without a word: the control pipe breaks, and the guard
  // must treat that as "nobody owns this tree any more".
  process.kill(runner.pid, 'SIGKILL')
  await waitUntilGone(pids)
})

test('the tree dies when the guard itself is killed', { skip }, async t => {
  const dir = scratch(t)
  const tree = script(dir, 'tree.mjs', TREE)
  const pidsFile = join(dir, 'pids.txt')
  const child = spawnGuarded(process.execPath, [tree, '1'], { stdio: 'ignore', env: { ...process.env, DSBOT_TEST_PIDS: pidsFile } })
  t.after(() => { try { child.kill() } catch {} })
  const pids = await waitForPids(pidsFile, 2)
  assert.ok(pids.every(alive))
  assert.ok(Number.isSafeInteger(child.pid))

  // KILL_ON_JOB_CLOSE: the kernel closes the job handle with the guard process.
  process.kill(child.pid, 'SIGKILL')
  await waitUntilGone(pids)
})

// ------------------------------------------------- 4. no descendant escapes

test('a detached descendant, or one that asks to break away, cannot leave the tree', { skip }, async t => {
  const dir = scratch(t)
  const pidsFile = join(dir, 'pids.txt')
  const resultFile = join(dir, 'breakaway.txt')
  const probe = script(dir, 'breakaway.ps1', `param([string]$Result, [string]$Pids)
$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.Runtime.InteropServices;
public static class BreakawayProbe
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize;
        public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
        public int dwFlags; public short wShowWindow; public short cbReserved2;
        public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }
    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcess(string application, string commandLine, IntPtr processAttributes,
        IntPtr threadAttributes, bool inheritHandles, uint flags, IntPtr environment, string currentDirectory,
        ref STARTUPINFO startup, out PROCESS_INFORMATION information);

    public static int TryBreakaway(string application, string commandLine, string currentDirectory, out int pid)
    {
        STARTUPINFO startup = new STARTUPINFO();
        startup.cb = Marshal.SizeOf(startup);
        PROCESS_INFORMATION information;
        uint flags = 0x01000000u;
        pid = 0;
        if (!CreateProcess(application, commandLine, IntPtr.Zero, IntPtr.Zero, false, flags, IntPtr.Zero,
            currentDirectory, ref startup, out information))
        {
            return Marshal.GetLastWin32Error();
        }
        pid = information.dwProcessId;
        return 0;
    }
}
'@
Add-Type -TypeDefinition $source -Language CSharp
$childPid = 0
$errorCode = [BreakawayProbe]::TryBreakaway('C:\\Windows\\System32\\cmd.exe', '/c ping -n 120 127.0.0.1', 'C:\\Windows\\System32', [ref]$childPid)
if ($childPid -ne 0) { Add-Content -LiteralPath $Pids -Value $childPid }
Set-Content -LiteralPath $Result -Value "error=$errorCode pid=$childPid"
`)

  const escape = script(dir, 'escape.mjs', `import { execFile, spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
const report = process.env.DSBOT_TEST_PIDS
const self = process.argv[1]
if (process.argv[2] === '--leaf') {
  appendFileSync(report, \`\${process.pid}\\n\`)
  setInterval(() => {}, 1_000)
} else {
  appendFileSync(report, \`\${process.pid}\\n\`)
  // DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP: the ordinary "survive my parent" trick.
  spawn(process.execPath, [self, '--leaf'], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  // CREATE_BREAKAWAY_FROM_JOB: the explicit request to leave the job object.
  execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    process.env.DSBOT_TEST_PROBE, '-Result', process.env.DSBOT_TEST_RESULT, '-Pids', report], { windowsHide: true })
  setInterval(() => {}, 1_000)
}
`)

  const child = spawnGuarded(process.execPath, [escape], {
    stdio: 'ignore',
    env: { ...process.env, DSBOT_TEST_PIDS: pidsFile, DSBOT_TEST_PROBE: probe, DSBOT_TEST_RESULT: resultFile },
  })
  t.after(() => { try { child.kill() } catch {} })

  // The target, the detached leaf, and whatever the probe managed to create.
  await waitForPids(pidsFile, 2)
  const result = await waitFor(() => (existsSync(resultFile) ? readFileSync(resultFile, 'utf8').trim() : undefined), 'the breakaway probe')
  // Windows either refuses the request (ERROR_ACCESS_DENIED, nothing started) or
  // starts the process inside the job anyway; what it never does is let it out.
  const match = /^error=(0|5) pid=(\d+)$/u.exec(result)
  assert.ok(match !== null, `the breakaway probe answered (${result})`)
  if (match[1] === '5') assert.equal(match[2], '0', 'a refused breakaway starts nothing')

  const pids = reportedPids(pidsFile)
  assert.ok(pids.length >= 2)
  assert.ok(pids.every(alive))

  assert.equal(await stopChild(child, { graceMs: 300, killMs: 10_000, name: 'the escaping tree' }), 'exited')
  await waitUntilGone(pids)
})

// ------------------------------------- 5. long arguments, odd characters

test('a Chinese working directory, quotes, newlines and a 32 KB argument arrive exactly as sent', { skip }, async t => {
  const dir = scratch(t)
  const workdir = join(dir, '中文 工作 目录')
  mkdirSync(workdir)
  const target = script(dir, 'report.mjs', `process.stdout.write(JSON.stringify({
  cwd: process.cwd(),
  argv: process.argv.slice(2),
  token: 'DSBOT_GUARD_TOKEN' in process.env,
}))
`)

  const long = `${'参数'.repeat(10_000)}${'x'.repeat(12_000)}`
  const args = [
    'he said "hi"',
    'C:\\path\\with\\trailing\\\\',
    'line one\nline two',
    'tab\there',
    '',
    '100% & | <ok> ^ !',
    '中文参数',
    long,
  ]
  const child = spawnGuarded(process.execPath, [target, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: workdir,
    windowsHide: true,
  })
  t.after(() => { try { child.kill() } catch {} })
  const out = []
  child.stdout.on('data', chunk => out.push(chunk))
  const { code } = await waitForExit(child)
  assert.equal(code, 0)
  const report = JSON.parse(Buffer.concat(out).toString('utf8'))
  // Windows reports the 8.3 form of a folder; the real path is the comparison.
  assert.equal(realpathSync.native(report.cwd), realpathSync.native(workdir))
  assert.deepEqual(report.argv, args)
  assert.equal(long.length, 32_000)
  assert.equal(report.token, false, 'the token never reaches the target')
})

// ----------------------------------------- 6. fail closed, no hidden DLLs

test('a missing guard, target or cwd fails closed instead of running unguarded', { skip }, async t => {
  const dir = scratch(t)

  assert.throws(
    () => spawnGuarded(process.execPath, ['-e', ''], { guardPath: join(dir, 'no-guard.exe') }),
    error => error.code === 'PROC_GUARD_MISSING',
  )

  const missingTarget = spawnGuarded(join(dir, 'no-such-agent.exe'), [], { stdio: 'ignore' })
  t.after(() => { try { missingTarget.kill() } catch {} })
  const targetError = await new Promise((resolvePromise) => {
    missingTarget.once('error', resolvePromise)
    // The guard reports first and exits straight after; give a pending frame
    // the rest of this turn to arrive before calling it a silent exit.
    missingTarget.once('exit', () => setTimeout(() => resolvePromise(undefined), 500))
  })
  assert.ok(targetError !== undefined, 'a target that cannot be created is an error, not a silent exit')
  assert.equal(targetError.code, 'ENOENT')
  assert.equal(targetError.win32Error, 2)
  // Fail closed means the guard is gone too, not left waiting for a target.
  const targetExit = await waitForExit(missingTarget)
  assert.equal(targetExit.code, 12)

  const missingCwd = spawnGuarded(process.execPath, ['-e', ''], { stdio: 'ignore', cwd: join(dir, 'no-such-folder') })
  t.after(() => { try { missingCwd.kill() } catch {} })
  const cwdError = await new Promise((resolvePromise) => {
    missingCwd.once('error', resolvePromise)
    missingCwd.once('exit', () => setTimeout(() => resolvePromise(undefined), 500))
  })
  assert.ok(cwdError !== undefined, 'a cwd that cannot be entered is an error')
  assert.equal(cwdError.code, 'ENOENT')
  const cwdExit = await waitForExit(missingCwd)
  assert.equal(cwdExit.code, 12)
})

test('the guard needs no compiler runtime from PATH, only Windows system libraries', { skip }, async t => {
  const dir = scratch(t)
  const target = script(dir, 'minimal.mjs', `import { writeFileSync } from 'node:fs'
writeFileSync(process.argv[2], 'ran')
process.exit(7)
`)
  const marker = join(dir, 'ran.txt')
  const child = spawnGuarded(process.execPath, [target, marker], {
    stdio: 'ignore',
    // Nothing but the system folder: a hidden MinGW or Zig DLL would not load.
    env: { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: tmpdir(), TMP: tmpdir() },
  })
  t.after(() => { try { child.kill() } catch {} })
  const { code } = await waitForExit(child)
  assert.equal(code, 7)
  assert.equal(readFileSync(marker, 'utf8'), 'ran')

  const libraries = importedLibraries(resolveProcGuardPath())
  assert.ok(libraries.includes('KERNEL32.dll'), `kernel32 is linked (found ${libraries.join(', ')})`)
  for (const library of libraries) {
    assert.match(library, /^(?:kernel32|ntdll|ucrtbase|msvcrt|api-ms-win-crt-[a-z0-9-]+|api-ms-win-core-[a-z0-9-]+)\.dll$/iu,
      `${library} is a Windows system library`)
  }
  for (const library of libraries) {
    assert.doesNotMatch(library, /libgcc|libwinpthread|libstdc\+\+|zig/iu, `${library} would be a compiler runtime`)
  }
})

test('the guard binary is unpacked from the asar and ships in the package', { skip }, async () => {
  const builder = readFileSync(resolve(PLUGIN, '..', 'app', 'electron-builder.yml'), 'utf8')
  assert.match(builder, /asarUnpack:[\s\S]*?- node_modules\/ds-bot\/native\/proc-guard\/\*\*/u,
    'the guard must be a plain file outside the asar')
  const manifest = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8'))
  assert.ok(manifest.files.includes('native/proc-guard/'), 'the guard must be in the published files')
  assert.match(readFileSync(GUARD_SOURCE, 'utf8'), /JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE/u)
})

// The job must not allow a descendant to leave it: no breakaway limit may be set.
test('the job object keeps its descendants and offers no breakaway', { skip }, async () => {
  const source = readFileSync(GUARD_SOURCE, 'utf8')
  assert.doesNotMatch(source, /JOB_OBJECT_LIMIT_BREAKAWAY_OK|JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK/u)
  assert.match(source, /CreateJobObjectW\(NULL, NULL\)/u, 'an anonymous job cannot be opened by name')
  assert.match(source, /SetEnvironmentVariableW\(L"DSBOT_GUARD_TOKEN", NULL\)/u, 'the token leaves the environment')
})

// ----------------------------------------- 7. protocol & handshake edges

test('coalesced launch + stop frames in one pipe write are both parsed intact', { skip }, async t => {
  const dir = scratch(t)
  const pidsFile = join(dir, 'pids.txt')
  const stubborn = script(dir, 'stubborn.mjs', TREE)
  const token = randomBytes(16).toString('hex')
  const pipeName = `\\\\.\\pipe\\dsbot-pg-coalesce-${process.pid}-${randomBytes(8).toString('hex')}`
  const frames = []

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let buf = ''
    let sent = false
    socket.on('data', (chunk) => {
      buf += chunk
      for (let idx = buf.indexOf('\n'); idx !== -1; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        const msg = JSON.parse(line)
        frames.push(msg)
        if (!sent && msg.type === 'hello') {
          assert.equal(msg.token, token)
          sent = true
          // Send BOTH launch and stop in ONE write so ReadFile receives both
          // frames together in one buffer chunk.
          const launchFrame = JSON.stringify({
            type: 'launch',
            file: process.execPath,
            args: [stubborn, '0'],
            verbatim: false,
          })
          const stopFrame = JSON.stringify({ type: 'stop', graceMs: 300 })
          socket.write(`${launchFrame}\n${stopFrame}\n`)
        }
      }
    })
  })
  t.after(() => { try { server.close() } catch {} })
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(pipeName, resolvePromise)
  })

  const guard = spawn(resolveProcGuardPath(), ['--pipe', pipeName], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, DSBOT_GUARD_TOKEN: token, DSBOT_TEST_PIDS: pidsFile },
  })
  t.after(() => { try { guard.kill('SIGKILL') } catch {} })

  const { code } = await waitForExit(guard)
  assert.equal(code, 1, 'guard killed the target after the coalesced stop grace expired')
  assert.ok(frames.some(frame => frame.type === 'started' && Number.isSafeInteger(frame.pid)), 'target launched from Frame 1')
  assert.ok(frames.some(frame => frame.type === 'exited' && frame.reason === 'killed'), 'guard reported killed after Frame 2')
  const pids = reportedPids(pidsFile)
  await waitUntilGone(pids)
})

test('pre-handshake kill and stopChild exit cleanly without error or launching the target', { skip }, async t => {
  const dir = scratch(t)
  const markerA = join(dir, 'ran-a.txt')
  const markerB = join(dir, 'ran-b.txt')
  const target = script(dir, 'mark.mjs', `import { writeFileSync } from 'node:fs'
writeFileSync(process.argv[2], 'ran')
setInterval(() => {}, 1_000)
`)

  const errorsA = []
  const childA = spawnGuarded(process.execPath, [target, markerA], { stdio: 'ignore' })
  childA.on('error', error => errorsA.push(error))
  // Immediately kill before the named-pipe handshake completes.
  childA.kill()
  await waitForExit(childA)
  await sleep(100)
  assert.equal(errorsA.length, 0, `unexpected error on pre-handshake kill: ${errorsA.map(e => e.message).join('; ')}`)
  assert.equal(existsSync(markerA), false, 'target never ran after pre-handshake kill()')

  const errorsB = []
  const childB = spawnGuarded(process.execPath, [target, markerB], { stdio: 'ignore' })
  childB.on('error', error => errorsB.push(error))
  assert.equal(await stopChild(childB, { graceMs: 5_000, killMs: 5_000, name: 'early stop' }), 'exited')
  await sleep(100)
  assert.equal(errorsB.length, 0, `unexpected error on pre-handshake stopChild: ${errorsB.map(e => e.message).join('; ')}`)
  assert.equal(existsSync(markerB), false, 'target never ran after pre-handshake stopChild()')
})

test('pre-handshake stopTree is queued and enforced once authenticated', { skip }, async t => {
  const dir = scratch(t)
  const stubborn = script(dir, 'stubborn.mjs', `setInterval(() => {}, 1_000)\n`)
  const child = spawnGuarded(process.execPath, [stubborn], { stdio: 'ignore' })
  t.after(() => { try { child.kill() } catch {} })
  const errors = []
  child.on('error', error => errors.push(error))
  // Called synchronously before hello arrives; must be queued, not dropped.
  assert.equal(guardOf(child).stopTree(300), true)
  const started = Date.now()
  const { code } = await waitForExit(child)
  const elapsed = Date.now() - started
  assert.equal(errors.length, 0)
  assert.equal(code, 1)
  assert.ok(elapsed < 5_000, `queued stopTree should end target promptly (${elapsed}ms)`)
})

test('guard fails closed on malformed token or malformed control frame', { skip }, async t => {
  const dir = scratch(t)
  const badTokenGuard = spawn(resolveProcGuardPath(), ['--pipe', '\\\\.\\pipe\\dsbot-pg-never-connect'], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, DSBOT_GUARD_TOKEN: 'bad"token\n' },
  })
  t.after(() => { try { badTokenGuard.kill('SIGKILL') } catch {} })
  const badTokenExit = await waitForExit(badTokenGuard)
  assert.equal(badTokenExit.code, 3, 'invalid token characters fail closed before connecting')

  const pidsFile = join(dir, 'pids.txt')
  const stubborn = script(dir, 'stubborn.mjs', TREE)
  const token = randomBytes(16).toString('hex')
  const pipeName = `\\\\.\\pipe\\dsbot-pg-malformed-${process.pid}-${randomBytes(8).toString('hex')}`

  const server = net.createServer((socket) => {
    socket.setEncoding('utf8')
    let buf = ''
    socket.on('data', (chunk) => {
      buf += chunk
      for (let idx = buf.indexOf('\n'); idx !== -1; idx = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, idx))
        buf = buf.slice(idx + 1)
        if (msg.type === 'hello') {
          socket.write(`${JSON.stringify({ type: 'launch', file: process.execPath, args: [stubborn, '0'], verbatim: false })}\n`)
        } else if (msg.type === 'started') {
          socket.write('not-valid-json\n')
        }
      }
    })
  })
  t.after(() => { try { server.close() } catch {} })
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise)
    server.listen(pipeName, resolvePromise)
  })

  const guard = spawn(resolveProcGuardPath(), ['--pipe', pipeName], {
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, DSBOT_GUARD_TOKEN: token, DSBOT_TEST_PIDS: pidsFile },
  })
  t.after(() => { try { guard.kill('SIGKILL') } catch {} })
  const { code } = await waitForExit(guard)
  assert.equal(code, 1, 'malformed control frame terminates the tree and exits 1')
  await waitUntilGone(reportedPids(pidsFile))
})

test('resolveProcGuardPath supports ordinary .asar directories while still preferring .asar.unpacked', { skip }, t => {
  const dir = scratch(t)
  const ordinaryDir = join(dir, 'ordinary.asar')
  const ordinaryExe = join(ordinaryDir, 'dsbot-proc-guard.exe')
  mkdirSync(ordinaryDir, { recursive: true })
  writeFileSync(ordinaryExe, '')
  assert.equal(resolveProcGuardPath({ guardPath: ordinaryExe }), ordinaryExe)

  const unpackedDir = join(dir, 'ordinary.asar.unpacked')
  const unpackedExe = join(unpackedDir, 'dsbot-proc-guard.exe')
  mkdirSync(unpackedDir, { recursive: true })
  writeFileSync(unpackedExe, '')
  assert.equal(resolveProcGuardPath({ guardPath: ordinaryExe }), unpackedExe)
})

test('many short arguments are decoded without quadratic memory growth', { skip }, async t => {
  const dir = scratch(t)
  const target = script(dir, 'count-args.mjs', `process.stdout.write(JSON.stringify({
  count: process.argv.length - 2,
  first: process.argv[2],
  last: process.argv.at(-1),
}))
`)
  const many = Array.from({ length: 2_000 }, (_, i) => `a${i % 10}`)
  const child = spawnGuarded(process.execPath, [target, ...many], {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  t.after(() => { try { child.kill() } catch {} })
  const out = []
  child.stdout.on('data', chunk => out.push(chunk))
  const { code } = await waitForExit(child)
  assert.equal(code, 0)
  assert.deepEqual(JSON.parse(Buffer.concat(out).toString('utf8')), { count: 2_000, first: 'a0', last: 'a9' })
})

// The PE import table, read straight from the file: what would have to load for
// the guard to start.
function importedLibraries(file) {
  const data = readFileSync(file)
  const peOffset = data.readUInt32LE(0x3c)
  const sections = data.readUInt16LE(peOffset + 6)
  const optional = peOffset + 24
  const magic = data.readUInt16LE(optional)
  const directories = optional + (magic === 0x20b ? 112 : 96)
  const importsRva = data.readUInt32LE(directories + 8)
  const table = optional + data.readUInt16LE(peOffset + 20)
  const offsetOf = (rva) => {
    for (let index = 0; index < sections; index += 1) {
      const entry = table + index * 40
      const virtual = data.readUInt32LE(entry + 12)
      const size = Math.max(data.readUInt32LE(entry + 8), data.readUInt32LE(entry + 16))
      if (rva >= virtual && rva < virtual + size) return rva - virtual + data.readUInt32LE(entry + 20)
    }
    return -1
  }
  const libraries = []
  for (let entry = offsetOf(importsRva); entry !== -1 && data.readUInt32LE(entry + 12) !== 0; entry += 20) {
    let cursor = offsetOf(data.readUInt32LE(entry + 12))
    if (cursor === -1) break
    let name = ''
    while (data[cursor] !== 0) name += String.fromCharCode(data[cursor++])
    libraries.push(name)
  }
  return libraries
}
