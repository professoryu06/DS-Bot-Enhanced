// The working directory a Bot's local agent may read and write.
//
// A workspace is resolved once, at the door: the path is checked to be an
// absolute local directory, junctions and symlinks are resolved to the real
// directory, and the process must be able to read and write it. Everything
// downstream compares the canonical form, so two spellings of one folder on
// Windows (case, short names, a junction) are one workspace.
import { randomBytes } from 'node:crypto'
import { accessSync, closeSync, constants, openSync, realpathSync, statSync, unlinkSync } from 'node:fs'
import { isAbsolute, normalize, sep } from 'node:path'

export const WORKSPACE_REQUIRED = 'WORKSPACE_REQUIRED'
export const WORKSPACE_INVALID = 'WORKSPACE_INVALID'
export const WORKSPACE_UNC = 'WORKSPACE_UNC'
export const WORKSPACE_UNREADABLE = 'WORKSPACE_UNREADABLE'
export const WORKSPACE_READONLY = 'WORKSPACE_READONLY'

// \\server\share and \\?\C:\ both start with two separators; neither is a
// local directory this Host can hold a lease on, so both are refused.
const UNC = /^[\\/]{2}/u
const TRAVERSAL = /(^|[\\/])\.\.([\\/]|$)/u
// A folder verified once per process needs no second probe file.
const verified = new Set()

const fail = (message, code) => Object.assign(new Error(message), { code })

// Two paths name one workspace when their keys match. Windows compares without
// case and without a trailing separator; POSIX keeps both.
export function workspaceKey(path) {
  const normalized = normalize(path)
  const trimmed = normalized.length > 1 && normalized.endsWith(sep) ? normalized.slice(0, -1) : normalized
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed
}

// The migration path for a Bot saved before working directories were required:
// it fails loudly here instead of quietly running in the Host's own folder (or
// the temp directory, as the old fallback did).
export function missingWorkspace(botId) {
  const who = typeof botId === 'string' && botId !== '' ? `Bot ${botId}` : 'this Bot'
  return fail(
    `${who} has no working directory configured. Set an explicit working directory in the Bot's settings before starting a local agent; `
    + 'old Bots are not migrated automatically, and no fallback directory is used.',
    WORKSPACE_REQUIRED,
  )
}

export async function validateWorkspace(path, { botId, probe = true } = {}) {
  if (path === undefined || path === null || path === '') throw missingWorkspace(botId)
  if (typeof path !== 'string') throw fail('workspace must be a string path', WORKSPACE_INVALID)
  if (path.includes('\0')) throw fail('workspace path contains a NUL byte', WORKSPACE_INVALID)
  if (UNC.test(path)) throw fail('network (UNC) workspaces are not supported; use a local directory', WORKSPACE_UNC)
  if (!isAbsolute(path)) throw fail('workspace must be an absolute path', WORKSPACE_INVALID)
  if (TRAVERSAL.test(path)) throw fail('workspace must not contain parent traversal', WORKSPACE_INVALID)

  let canonical
  try {
    // .native resolves junctions and 8.3 short names and reports the directory's
    // real case, which is the only form two callers can compare reliably.
    canonical = realpathSync.native(path)
  } catch (error) {
    throw fail(`workspace does not exist or cannot be resolved (${error.code ?? 'unknown error'})`, WORKSPACE_INVALID)
  }
  let stats
  try {
    stats = statSync(canonical)
  } catch (error) {
    throw fail(`workspace cannot be inspected (${error.code ?? 'unknown error'})`, WORKSPACE_INVALID)
  }
  if (!stats.isDirectory()) throw fail('workspace is not a directory', WORKSPACE_INVALID)

  try {
    accessSync(canonical, constants.R_OK | constants.W_OK)
  } catch {
    throw fail('workspace is not readable and writable by this user', WORKSPACE_UNREADABLE)
  }
  if (probe && !verified.has(workspaceKey(canonical))) probeWritable(canonical)
  return canonical
}

// access(W_OK) on Windows only looks at the read-only attribute, not the ACL,
// so a folder the account cannot write to still passes it. A create-and-unlink
// of a uniquely named file is the check that actually fails closed; the file is
// removed on every path, including the failure one.
function probeWritable(canonical) {
  const probe = `${canonical}${canonical.endsWith(sep) ? '' : sep}.dsbot-write-probe-${randomBytes(6).toString('hex')}`
  let handle
  try {
    handle = openSync(probe, 'wx')
  } catch (error) {
    throw fail(`workspace is not writable (${error.code ?? 'unknown error'})`, WORKSPACE_READONLY)
  } finally {
    if (handle !== undefined) {
      try { closeSync(handle) } catch {}
      try { unlinkSync(probe) } catch {}
    }
  }
  verified.add(workspaceKey(canonical))
}
