// The lifecycle trace of local agent processes: one NDJSON line per event,
// one file per day, built for post-mortems ("why did that Bot stop?"), never
// for prompt content. Only allowlisted fields are written; Bot and Session ids
// are hashed with a random per-install salt so two lines can be correlated
// without the log naming a Bot or a person. Writes must never disturb the Bot:
// a full disk or a locked file degrades to no diagnostics, not a failed turn.
//
// P1-5: this log never stores free text. `reason` is an enum, `errorName` and
// `errorCode` must match a short identifier pattern, and anything else is
// mapped to a constant. Redacting arbitrary text was not enough: a CLI message
// can carry a prompt, a path or a customer's words that no pattern anticipates.
import { createHash, randomBytes } from 'node:crypto'
import { appendFile, link, mkdir, open, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const EVENTS = new Set(['prompt_sent', 'tool_activity', 'stop_reason_received', 'close_live', 'process_exit', 'interrupted_needs_review', 'stale_process_exit'])
const REASONS = new Set(['stop', 'end_turn', 'max_tokens', 'cancelled', 'idle', 'error', 'exit', 'disposed', 'timeout', 'unknown'])
const SALT_FILE = 'salt'
const DEFAULT_RETENTION_DAYS = 7
const FILE_PATTERN = /^acp-(\d{4}-\d{2}-\d{2})\.ndjson$/u
// P1-4: an explicit allowlist, not a shape. A credential or a customer id can
// look exactly like an identifier, so only names and codes this Host itself
// raises are ever written. A new diagnostic error must be added here, with a test.
const ERROR_NAMES = new Set(['Error', 'LlmError', 'TypeError', 'RangeError', 'AbortError', 'DOMException'])
const ERROR_CODES = new Set([
  'ABORTED', 'EMPTY_RESPONSE', 'SERVER', 'INVALID_REQUEST', 'NO_ADAPTER', 'PROCESS_EXIT_TIMEOUT',
  'LOCAL_AGENT_MISSING', 'LOCAL_AGENT_EXIT', 'LOCAL_AGENT_ERROR', 'LOCAL_AGENT_MODEL',
  'LOCAL_AGENT_BUSY', 'LOCAL_AGENT_CLOSE_FAILED', 'LOCAL_AGENT_QUOTA', 'LOCAL_AGENT_SIGNIN',
])

export class TraceLog {
  constructor(directory, clock = () => new Date(), { retentionDays = DEFAULT_RETENTION_DAYS, salt, onUnavailable } = {}) {
    this.directory = directory
    this.clock = clock
    this.retentionDays = retentionDays
    this.salt = salt
    this.onUnavailable = onUnavailable
    this.warned = false
    this.saltValue = undefined
    this.swept = undefined
    this.writing = Promise.resolve()
  }

  // Invalid input is a programming error and rejects; an unwritable log is an
  // operational fact and resolves, so the caller's turn is never broken by it.
  record(input) {
    let draft
    try {
      draft = this.draft(input)
    } catch (error) {
      return Promise.reject(error)
    }
    const written = this.writing.then(() => this.write(draft)).catch(() => {})
    this.writing = written
    return written
  }

  flush() { return this.writing }

  draft(input) {
    if (input === null || typeof input !== 'object') throw new TypeError('lifecycle event must be an object')
    if (!EVENTS.has(input.event)) throw new TypeError('unrecognized lifecycle event')
    const entry = { event: input.event }
    for (const key of ['pid', 'exitCode', 'durationMs', 'waitMs']) {
      if (input[key] === undefined || input[key] === null) continue
      if (!Number.isSafeInteger(input[key])) throw new TypeError(`invalid ${key}`)
      entry[key] = input[key]
    }
    for (const key of ['botId', 'sessionId']) {
      if (input[key] === undefined) continue
      if (typeof input[key] !== 'string') throw new TypeError(`invalid ${key}`)
      entry[key] = input[key]
    }
    if (input.reason !== undefined) {
      if (typeof input.reason !== 'string') throw new TypeError('invalid reason')
      // A known reason is written as is; anything else becomes one constant, so
      // a message that happens to be passed here never reaches the file.
      entry.reason = REASONS.has(input.reason) ? input.reason : 'other'
    }
    if (input.error !== undefined && input.error !== null) {
      const candidate = typeof input.error === 'object' ? input.error : {}
      entry.errorName = ERROR_NAMES.has(candidate.name) ? candidate.name : 'Error'
      if (candidate.code !== undefined) {
        const code = String(candidate.code)
        entry.errorCode = ERROR_CODES.has(code) ? code : 'UNKNOWN'
      }
    }
    return entry
  }

  async write(entry) {
    const salt = await this.saltOnce()
    const timestamp = this.clock().toISOString()
    const line = { timestamp, ...entry }
    for (const key of ['botId', 'sessionId']) {
      if (line[key] === undefined) continue
      line[`${key}Hash`] = this.hash(salt, line[key])
      delete line[key]
    }
    const day = timestamp.slice(0, 10)
    await mkdir(this.directory, { recursive: true })
    // Several Host processes may append to one day file at the same moment;
    // Windows can refuse a concurrent open with a sharing violation. A short
    // retry keeps a line instead of dropping it, and the whole write still
    // degrades silently if it keeps failing.
    await this.append(join(this.directory, `acp-${day}.ndjson`), `${JSON.stringify(line)}\n`)
    await this.sweep(day)
  }

  async append(file, text) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        await appendFile(file, text, 'utf8')
        return
      } catch (error) {
        const retryable = ['EBUSY', 'EPERM', 'EACCES', 'EMFILE'].includes(error.code)
        if (!retryable || attempt >= 3) throw error
        await new Promise(resolve => setTimeout(resolve, 5 * (attempt + 1)))
      }
    }
  }

  hash(salt, value) {
    return createHash('sha256').update(salt).update('\u0000').update(value).digest('hex').slice(0, 16)
  }

  // One random salt per log directory, written the first time and reused after,
  // so a hash stays comparable across restarts without being reversible.
  async saltOnce() {
    if (this.salt !== undefined) return this.salt
    if (this.saltValue !== undefined) return this.saltValue
    try {
      this.saltValue = await this.loadSalt()
      return this.saltValue
    } catch (error) {
      // Diagnostics are optional; the Bot is not. Say so once, without naming a
      // Bot, a Session, a path or a salt.
      if (!this.warned) {
        this.warned = true
        this.onUnavailable?.('lifecycle trace disabled: its salt file is present but unusable')
      }
      throw error
    }
  }

  // P2-2: a writer publishes its salt with link(2), which fails when the final
  // name exists and therefore never replaces a salt another writer published.
  // A rename would silently overwrite the winner on Windows, which is how two
  // processes ended up with two different salts for the same directory.
  // Readers retry briefly: the fallback path (filesystems without hard links)
  // creates the final name before its content is flushed.
  async loadSalt() {
    await mkdir(this.directory, { recursive: true })
    const file = join(this.directory, SALT_FILE)
    const existing = await this.readSalt(file, 3)
    if (existing !== undefined) return existing
    const created = randomBytes(32).toString('hex')
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      try {
        await writeFile(temporary, created, { flag: 'wx', mode: 0o600 })
        try {
          await link(temporary, file)
          return created
        } catch (error) {
          if (error.code === 'EEXIST') {
            const winner = await this.readSalt(file, 10)
            if (winner !== undefined) return winner
            continue
          }
          if (!['EPERM', 'ENOSYS', 'EXDEV', 'EACCES'].includes(error.code)) throw error
          // No hard links on this filesystem: exclusive create, then flush.
          try {
            const handle = await open(file, 'wx', 0o600)
            try {
              await handle.writeFile(created)
              await handle.sync()
            } finally {
              await handle.close()
            }
            return created
          } catch (again) {
            if (again.code !== 'EEXIST') throw again
            const winner = await this.readSalt(file, 10)
            if (winner !== undefined) return winner
            continue
          }
        }
      } finally {
        await unlink(temporary).catch(() => {})
      }
    }
    // A salt exists but cannot be read as a salt — a truncated file from a crash.
    // Never publish a second one (that would split one Bot's hashes in two);
    // diagnostics stop until an operator repairs the file.
    throw Object.assign(new Error('lifecycle trace salt could not be initialised'), { code: 'SALT_UNAVAILABLE' })
  }

  async readSalt(file, attempts = 1) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const value = (await readFile(file, 'utf8')).trim()
        if (/^[0-9a-f]{64}$/u.test(value)) return value
      } catch (error) {
        if (error.code === 'ENOENT') return undefined
      }
      if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 5))
    }
    return undefined
  }

  // Retention runs once per log day, not once per line, and only ever deletes
  // files this log wrote, so a directory shared with other files is safe.
  async sweep(day) {
    if (this.swept === day) return
    this.swept = day
    if (!(this.retentionDays > 0)) return
    const cutoff = new Date(`${day}T00:00:00.000Z`)
    cutoff.setUTCDate(cutoff.getUTCDate() - this.retentionDays)
    const oldest = cutoff.toISOString().slice(0, 10)
    let names
    try { names = await readdir(this.directory) } catch { return }
    for (const name of names) {
      const match = FILE_PATTERN.exec(name)
      if (match === null || match[1] >= oldest) continue
      try { await unlink(join(this.directory, name)) } catch {}
    }
  }
}
