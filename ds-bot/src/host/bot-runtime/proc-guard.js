// Step 6 of the isolation plan: own a Windows process *tree*, not just the
// process this Host happened to start.
//
// `native/proc-guard/dsbot-proc-guard.exe` starts the target inside an
// anonymous Job Object that kills everything in it when the job handle closes,
// and it exits with the target's own exit code. The tree therefore dies with
// the Host even when the Host is killed outright, which no amount of
// `child.kill()` can promise on Windows.
//
// The guard is controlled over a named pipe the Host listens on, with
// newline-delimited JSON. The pipe path is random per child, the first frame
// carries a random token, and the token reaches the guard through its
// environment only: never its command line, and the guard removes it from the
// environment before the target starts, so the target cannot see it.
//
// `spawnGuarded()` returns a ChildProcess synchronously, exactly like
// `spawn()`: the same stdio descriptors, the same `exit`/`error` events, the
// same `pid` (the guard's). stdin, stdout and stderr are passed straight
// through, byte for byte, because the guard never reads or writes them.
import { spawn } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { fileURLToPath } from 'node:url'

const HANDSHAKE_TIMEOUT_MS = 10_000
const MAX_FRAME_BYTES = 2 * 1024 * 1024

// Internal handle on the control channel, kept out of the ChildProcess API.
const CONTROL = Symbol('dsbot.procGuard.control')

// The CreateProcessW failure a caller can act on. Everything else keeps the
// guard's stage and Win32 error so the log says what really happened.
const WIN32_CODES = new Map([
  [2, 'ENOENT'],
  [3, 'ENOENT'],
  [5, 'EACCES'],
  [206, 'ENAMETOOLONG'],
  [267, 'ENOENT'],
])

function protocolError(message) {
  return Object.assign(new Error(message), { code: 'PROC_GUARD_PROTOCOL_ERROR' })
}

// Electron would give a path inside app.asar; the guard is a program, so it is
// unpacked beside it (app/electron-builder.yml's asarUnpack) and must run from
// there.
function unpackedPath(path) {
  return path.replace(/(\.asar)([\\/])/u, '.asar.unpacked$2')
}

export function resolveProcGuardPath({ guardPath } = {}) {
  const raw = guardPath ?? fileURLToPath(new URL('../../../native/proc-guard/dsbot-proc-guard.exe', import.meta.url))
  const unpacked = unpackedPath(raw)
  if (unpacked !== raw) {
    if (existsSync(unpacked)) return unpacked
    // Outside Electron, a directory whose name happens to end in `.asar` is an
    // ordinary folder rather than an Electron archive.
    if (process.versions.electron === undefined && existsSync(raw)) return raw
    throw Object.assign(new Error(`dsbot-proc-guard.exe is missing at ${unpacked}; DS Bot cannot own a process tree there`), {
      code: 'PROC_GUARD_MISSING',
    })
  }
  if (!existsSync(raw)) {
    throw Object.assign(new Error(`dsbot-proc-guard.exe is missing at ${raw}; DS Bot cannot own a process tree there`), {
      code: 'PROC_GUARD_MISSING',
    })
  }
  return raw
}

// The control channel of a guarded child, or undefined for a plain child.
export function guardOf(child) {
  return child === null || child === undefined ? undefined : child[CONTROL]
}

function tokenMatches(given, expected) {
  const left = Buffer.from(given, 'utf8')
  const right = Buffer.from(expected, 'utf8')
  return left.length === right.length && timingSafeEqual(left, right)
}

// What the guard reports when CreateProcessW, AssignProcessToJobObject or
// ResumeThread failed. The tree never started, so there is nothing to clean up.
// The message reads like spawn()'s, because that is what a caller expects to
// see when the program or the folder it was given does not exist.
function launchFailure(message, file) {
  const stage = typeof message.stage === 'string' ? message.stage : 'launch'
  const win32Error = Number.isSafeInteger(message.win32Error) ? message.win32Error : undefined
  const code = WIN32_CODES.get(win32Error) ?? (stage === 'create_process' ? 'ESPAWN' : 'PROC_GUARD_FAILED')
  const detail = `dsbot-proc-guard could not start ${file} (${stage}, Win32 error ${win32Error ?? 'unknown'})`
  return Object.assign(new Error(`${code}: ${detail}`), { code, stage, win32Error, path: file })
}

function normalizeGraceMs(graceMs) {
  if (!Number.isFinite(graceMs)) return 0
  return Math.max(0, Math.ceil(graceMs))
}

function guardEnv(sourceEnv, token) {
  const env = {}
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (/^dsbot_guard_token$/iu.test(key)) continue
    if (value !== undefined) env[key] = value
  }
  env.DSBOT_GUARD_TOKEN = token
  return env
}

// spawn() with the whole tree owned. `verbatim` mirrors
// `windowsVerbatimArguments`: the command line is passed through as the
// launcher built it, which is what `cmd.exe /d /s /c "..."` needs.
export function spawnGuarded(file, args = [], options = {}) {
  if (process.platform !== 'win32') return spawn(file, args, options)
  const {
    guardPath,
    cwd,
    windowsVerbatimArguments = false,
    verbatim = windowsVerbatimArguments === true,
    shell,
    ...spawnOptions
  } = options
  const resolvedCwd = cwd instanceof URL ? fileURLToPath(cwd) : cwd
  const guard = resolveProcGuardPath({ guardPath })
  const token = randomBytes(32).toString('hex')
  const pipeName = `\\\\.\\pipe\\dsbot-pg-${process.pid}-${randomBytes(12).toString('hex')}`

  const server = net.createServer()
  let guardChild
  let originalKill
  let socket
  let authenticated = false
  let finished = false
  let listening = false
  let killRequested = false
  let pendingStopGrace
  let buffer = ''
  let watchdog

  const stopListening = () => {
    if (!listening) return
    listening = false
    try { server.close() } catch {}
  }
  const dropSocket = () => {
    if (socket === undefined) return
    const open = socket
    socket = undefined
    open.destroy()
  }
  const send = (message) => {
    if (!authenticated || socket === undefined || socket.destroyed || !socket.writable) return false
    try {
      socket.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
  }

  const settle = (error, { terminate = true } = {}) => {
    if (finished) return
    finished = true
    clearTimeout(watchdog)
    stopListening()
    dropSocket()
    if (error === undefined) return
    // A launch failure is terminal for the guard: it has already refused to
    // start anything and exits by itself, so its own exit code survives.
    if (terminate) {
      try { originalKill?.('SIGKILL') } catch {}
    }
    // After the caller's own `spawnGuarded()` line has run, so a listener it
    // attaches right away is the one that hears about the failure.
    setImmediate(() => guardChild?.emit('error', error))
  }

  const handleFrame = (line) => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      settle(protocolError('dsbot-proc-guard sent a frame that is not JSON'))
      return
    }
    if (message === null || typeof message !== 'object') {
      settle(protocolError('dsbot-proc-guard sent a frame that is not an object'))
      return
    }
    if (!authenticated) {
      if (message.type !== 'hello' || typeof message.token !== 'string') {
        settle(protocolError('dsbot-proc-guard did not authenticate itself'))
        return
      }
      if (!tokenMatches(message.token, token)) {
        settle(protocolError('dsbot-proc-guard presented a different token'))
        return
      }
      authenticated = true
      clearTimeout(watchdog)
      // One connection is all the guard ever needs; a second one is an intruder.
      stopListening()
      if (killRequested || finished) {
        // The caller already asked to terminate before handshake finished:
        // never launch the target; tell the guard to exit cleanly instead.
        send({ type: 'kill' })
        settle(undefined)
        try { originalKill?.('SIGKILL') } catch {}
        return
      }
      send({ type: 'launch', file, args, cwd: resolvedCwd, verbatim })
      if (pendingStopGrace !== undefined) {
        const grace = pendingStopGrace
        pendingStopGrace = undefined
        send({ type: 'stop', graceMs: grace })
      }
      return
    }
    if (message.type === 'error') settle(launchFailure(message, file), { terminate: false })
  }

  server.once('error', (error) => { if (!listening) settle(error) })
  server.on('connection', (connection) => {
    if (socket !== undefined || authenticated || finished) {
      connection.destroy()
      return
    }
    socket = connection
    connection.setEncoding('utf8')
    connection.on('error', () => {})
    connection.on('close', () => {
      // Before the handshake this is the guard giving up; after it, the guard
      // has exited and the child's own `exit` event says the rest.
      if (!authenticated && !killRequested) {
        settle(protocolError('dsbot-proc-guard closed the control pipe before authenticating'))
      }
    })
    connection.on('data', (chunk) => {
      buffer += chunk
      if (buffer.length > MAX_FRAME_BYTES) {
        settle(protocolError('dsbot-proc-guard sent a frame larger than 2 MB'))
        return
      }
      for (let index = buffer.indexOf('\n'); index !== -1; index = buffer.indexOf('\n')) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        handleFrame(line)
        if (finished) return
      }
    })
  })

  server.on('listening', () => {
    listening = true
    // The guard can already have failed while the pipe was being created.
    if (finished) stopListening()
  })
  // Start listening BEFORE spawning the guard so the pipe server is queued first.
  server.listen(pipeName)
  server.unref()

  // The guard's own environment is the target's environment plus the token,
  // which the guard deletes before CreateProcessW.
  guardChild = spawn(guard, ['--pipe', pipeName], {
    ...spawnOptions,
    windowsHide: true,
    env: guardEnv(spawnOptions.env ?? process.env, token),
  })
  originalKill = guardChild.kill.bind(guardChild)
  // Callers that inspect the ChildProcess expect the program they asked for, not
  // the guard that starts it: `spawnargs` is how claude.js reports its own
  // command line back to a test or a diagnostic.
  guardChild.spawnfile = file
  guardChild.spawnargs = [file, ...args]

  const control = {
    get ready() {
      return authenticated && socket !== undefined && !socket.destroyed
    },
    // Graceful in the sense that the target gets the time; the tree still dies
    // if it does not use it. `killed` mirrors what kill('SIGTERM') records on a
    // plain child: this process has been asked to go.
    stopTree(graceMs) {
      guardChild.killed = true
      const grace = normalizeGraceMs(graceMs)
      if (!authenticated) {
        if (finished || killRequested) return false
        pendingStopGrace = pendingStopGrace === undefined ? grace : Math.min(pendingStopGrace, grace)
        return true
      }
      return send({ type: 'stop', graceMs: grace })
    },
    // TerminateJobObject: the target and every descendant at once.
    killTree() {
      guardChild.killed = true
      killRequested = true
      clearTimeout(watchdog)
      if (send({ type: 'kill' })) return true
      try { originalKill('SIGKILL') } catch {}
      return false
    },
    // The last resort, when the guard has stopped answering: killing it closes
    // the job handle, and the kernel ends the tree from there.
    forceKill() {
      guardChild.killed = true
      killRequested = true
      clearTimeout(watchdog)
      try { originalKill('SIGKILL') } catch {}
    },
  }
  guardChild[CONTROL] = control

  // Every kill of the child means the tree: the command channel while it is up,
  // otherwise the kernel, which closes the job handle with the process.
  guardChild.kill = () => {
    control.killTree()
    return true
  }

  watchdog = setTimeout(() => {
    if (killRequested) return
    settle(Object.assign(new Error(`dsbot-proc-guard did not authenticate within ${HANDSHAKE_TIMEOUT_MS}ms`), {
      code: 'PROC_GUARD_HANDSHAKE_TIMEOUT',
    }))
  }, HANDSHAKE_TIMEOUT_MS)
  watchdog.unref?.()

  guardChild.once('exit', () => {
    clearTimeout(watchdog)
    stopListening()
    dropSocket()
    finished = true
  })
  // A spawn failure (a missing guard) must not leave the pipe listening.
  guardChild.once('error', () => {
    clearTimeout(watchdog)
    stopListening()
    dropSocket()
  })

  return guardChild
}
