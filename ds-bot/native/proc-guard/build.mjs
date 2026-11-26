#!/usr/bin/env node
// Reproducible build of dsbot-proc-guard.exe.
//
//   node native/proc-guard/build.mjs [--zig <path to zig.exe>]
//
// The compiler is a portable Zig, looked up in this order: --zig, $ZIG_EXE, then
// the copy unpacked beside the repository. Nothing is installed, and neither
// PATH nor the registry is touched. The target is Windows 10 x64, C11, with the
// mingw-w64 CRT and compiler-rt linked in statically, so the program needs only
// kernel32.dll and the system CRT it already finds without PATH.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ZIG = resolve(here, '..', '..', '..', '..', 'tools', 'zig', 'zig.exe')
const OUTPUT = join(here, 'dsbot-proc-guard.exe')

const ARGS = [
  'cc',
  '-target', 'x86_64-windows-gnu',
  '-std=c11',
  '-O2',
  '-Wall', '-Wextra', '-Werror',
  '-municode',
  '-DUNICODE', '-D_UNICODE',
  '-s',
  'main.c',
  '-lkernel32',
  '-o', 'dsbot-proc-guard.exe',
]

function zigFrom(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--zig' && argv[i + 1] !== undefined) return argv[i + 1]
    if (argv[i].startsWith('--zig=')) return argv[i].slice('--zig='.length)
  }
  return process.env.ZIG_EXE ?? DEFAULT_ZIG
}

const zig = zigFrom(process.argv.slice(2))
if (!existsSync(zig)) {
  console.error(`build: no Zig compiler at ${zig}; pass --zig <path> or set ZIG_EXE`)
  process.exit(2)
}

const version = execFileSync(zig, ['version'], { encoding: 'utf8' }).trim()
execFileSync(zig, ARGS, { cwd: here, stdio: 'inherit' })

const bytes = readFileSync(OUTPUT)
const digest = createHash('sha256').update(bytes).digest('hex')
const size = statSync(OUTPUT).size
console.log(`zig ${version}`)
console.log(`${OUTPUT}`)
console.log(`size ${size} bytes (${(size / 1024).toFixed(1)} KiB)`)
console.log(`sha256 ${digest}`)
