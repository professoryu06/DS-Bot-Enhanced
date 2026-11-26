// Step 6 of the isolation plan: a native `dsbot-proc-guard.exe` (Job Object with
// KILL_ON_JOB_CLOSE, CREATE_SUSPENDED + AssignProcessToJobObject + ResumeThread,
// a Named Pipe control channel, stop(graceMs)) is the only approved way to own a
// process tree on Windows.
//
// STATUS: NOT BUILT — this machine has no Rust or C/C++ toolchain (no rustc,
// cargo, cl, gcc, clang or zig; no Visual Studio or Windows SDK). Compiling a
// helper was therefore not attempted and must not be attempted before the
// authorization the plan requires. Nothing in src/ imports this module: the Host
// launches and stops single processes only.
//
// The fallback below is EXPERIMENTAL and test-only. `taskkill /T /F` validates a
// PID that may already belong to another process by the time it runs, so it must
// never be wired into the Host's launcher. When the helper is built it is packed
// through electron-builder's `asarUnpack` (app/electron-builder.yml) as
// `node_modules/ds-bot/native/proc-guard/**`, and this module delegates to it.
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const owned = new WeakSet()
const exec = promisify(execFile)

export function registerOwnedProcess(child) {
  if (!child || typeof child.kill !== 'function' || !Number.isSafeInteger(child.pid) || child.pid <= 0) throw new TypeError('expected a spawned child process')
  owned.add(child)
  return child
}

export async function terminateOwnedProcessTree(child) {
  if (!owned.has(child)) throw new Error('process is not owned')
  if (child.exitCode !== null || child.signalCode !== null) return
  if (process.platform !== 'win32') throw new Error('tree cleanup unsupported on this platform')
  const executable = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
  await exec(executable, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true })
}
