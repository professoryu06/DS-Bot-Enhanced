# dsbot-proc-guard

A Windows-only helper program that owns a process **tree**. DS Bot starts it
instead of the agent CLI, and everything the CLI starts belongs to an anonymous
Job Object that dies with the guard.

Nothing about the target changes: its stdin, stdout and stderr are the ones the
Host handed to the guard, passed through untouched. The guard never reads stdin
and never writes stdout or stderr, so binary data, JSON-RPC and UTF-8 arrive
byte for byte.

```
   Host (Node)                       dsbot-proc-guard.exe            target + descendants
   ───────────                       ────────────────────            ────────────────────
   listens on \\.\pipe\dsbot-pg-…  ←── connects (client)
   token ──► env DSBOT_GUARD_TOKEN
                                     {"type":"hello","token":…}
                                     ◄── {"type":"launch",…}
                                     CreateProcessW(CREATE_SUSPENDED)
                                     AssignProcessToJobObject
                                     ResumeThread
                                     deletes the token from env ──► inherits no job, no pipe
                                     ──── std handles ───────────► stdin/stdout/stderr
                                     ◄── {"type":"started","pid":…}
```

## Why it exists

`child.kill()` on Windows terminates one process. An agent CLI is a tree: a Node
script with a shim, helper processes, MCP servers, browser drivers. Killing the
top of the tree leaves the rest running with no owner, and `taskkill /T /F`
identifies its victims by PID after the fact, which is racy enough that DS Bot
must never use it for its own children.

The Job Object has `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` and **no** breakaway
flag. When the last handle to the job closes, the kernel terminates everything
in it — so the tree dies when the Host dies (the control pipe breaks and the
guard terminates the tree itself), when the guard is killed (the kernel closes
the handle), and when a descendant asks to leave (the job refuses).

## Protocol

Newline-delimited JSON over the named pipe. The guard is the client; the Host
is the server and closes the listener after the first authenticated connection.

| Direction | Frame |
| --- | --- |
| guard → Host | `{"type":"hello","token":"<DSBOT_GUARD_TOKEN>"}` |
| Host → guard | `{"type":"launch","file":"…","args":["…"],"cwd":"…","verbatim":false}` |
| guard → Host | `{"type":"started","pid":1234}` |
| guard → Host | `{"type":"error","stage":"create_process","win32Error":2}` |
| Host → guard | `{"type":"stop","graceMs":5000}` |
| Host → guard | `{"type":"kill"}` |
| guard → Host | `{"type":"exited","exitCode":0,"reason":"normal"\|"graceful"\|"killed"}` |

`error.stage` is one of `create_job`, `job_limits`, `handle_list`,
`create_process`, `assign_job`, `resume_thread`.

`verbatim: true` passes the command line through as the launcher built it
(`cmd.exe /d /s /c "…"`); the default escapes `file` and every argument the way
`CommandLineToArgvW` un-escapes them, so spaces, quotes, tabs, newlines, empty
arguments and trailing backslashes survive.

A frame may be at most 2 MB; a longer one, malformed JSON, a bad token or a
closed pipe ends the guard and its tree.

## Security boundary

- The token travels in the guard's **environment** only, never on a command
  line, and the guard calls `SetEnvironmentVariableW(…, NULL)` before
  `CreateProcessW`, so the target's environment has no trace of it.
- The pipe name is random per child and the guard is a client: it cannot be
  connected to by another process. The Host compares the token with
  `timingSafeEqual` and stops listening after the first connection.
- The job is anonymous (`CreateJobObjectW(NULL, NULL)`), so it cannot be opened
  by name, and both the job handle and the control pipe are marked
  non-inheritable. Children inherit only the three standard handles, listed
  explicitly through `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`.
- Failure is closed: if `CreateProcessW`, `AssignProcessToJobObject` or
  `ResumeThread` fails, the guard terminates what it started, reports the stage
  and the Win32 error, and exits nonzero. A target that cannot be bound to the
  job is never resumed.

## Build

```sh
node native/proc-guard/build.mjs --zig <path-to-zig.exe>
```

`ZIG_EXE` is used when `--zig` is absent. The build is one `zig cc` invocation:
`-target x86_64-windows-gnu -std=c11 -O2 -Wall -Wextra -Werror -municode`,
linking `kernel32` only. The result imports `KERNEL32.dll` and the Universal CRT
API sets that ship with Windows 10 — no MinGW, Zig or other compiler runtime has
to be found on `PATH`. The script prints the size and the SHA-256 of the binary.

`dsbot-proc-guard.exe` is committed so a release build needs no compiler. It is
unpacked from the asar (`app/electron-builder.yml`) because Electron cannot
start a program from inside the archive.

## Tests

`ds-bot/test/bot-runtime-proc-guard.test.js` runs the guard for real: stdio
passthrough and exit codes, stopping a three-level tree, the Host and the guard
being killed with no survivor, a detached descendant and an explicit
`CREATE_BREAKAWAY_FROM_JOB` attempt, a Chinese working directory with a 32 KB
argument, and a minimal `PATH` to prove there is no hidden DLL dependency.
