// One budget for every local CLI process the Host starts.
//
// Each engine (ACP, Codex, Claude) takes a lease before it spawns and releases
// it when the process is gone, so the Host cannot be talked into starting an
// unbounded number of CLIs by a busy team. Two tiers share the budget:
//
//   business    a Bot's own turn. It may use the whole pool.
//   background  memory refresh, one-off decisions, probes. At most
//               `backgroundLimit` at once, and never ahead of a business waiter,
//               so a background task cannot starve the Bot it belongs to.
//
// Cancelling while queued removes the waiter and consumes nothing; the lease's
// release function is idempotent, so a late `exit` after a failed start cannot
// drive the count below zero.
export const TIERS = ['business', 'background']
export const DEFAULT_PROCESS_LIMIT = 10
export const DEFAULT_BACKGROUND_LIMIT = 2
export const MAX_PROCESS_LIMIT = 32
export const DEFAULT_IDLE_CLOSE_MS = 10 * 60_000
const MIN_IDLE_CLOSE_MS = 10_000
const MAX_IDLE_CLOSE_MS = 24 * 60 * 60_000

function parseBoundedInt(raw, fallback, min, max) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const parsed = Number(String(raw).trim())
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return fallback
  return parsed
}

// Runtime overrides for deployments scaling up/down (e.g. 20-25 local-CLI Bots
// with 10 concurrent slots on 32 GB RAM, or a tighter cap on 16 GB RAM).
// Invalid or out-of-range values fall back safely rather than breaking startup.
export function resolvePoolOptions(env = process.env) {
  const limit = parseBoundedInt(env?.DSBOT_PROCESS_LIMIT, DEFAULT_PROCESS_LIMIT, 1, MAX_PROCESS_LIMIT)
  const backgroundLimit = parseBoundedInt(env?.DSBOT_BG_PROCESS_LIMIT, Math.min(DEFAULT_BACKGROUND_LIMIT, limit), 0, limit)
  const idleCloseMs = parseBoundedInt(env?.DSBOT_IDLE_CLOSE_MS, DEFAULT_IDLE_CLOSE_MS, MIN_IDLE_CLOSE_MS, MAX_IDLE_CLOSE_MS)
  return { limit, backgroundLimit, idleCloseMs }
}

export class ProcessPool {
  constructor(limit = DEFAULT_PROCESS_LIMIT, { backgroundLimit = DEFAULT_BACKGROUND_LIMIT } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('process limit must be a positive integer')
    if (!Number.isSafeInteger(backgroundLimit) || backgroundLimit < 0) throw new RangeError('background limit must be a non-negative integer')
    this.limit = limit
    this.backgroundLimit = Math.min(backgroundLimit, limit)
    this.active = 0
    this.backgroundActive = 0
    this.waiters = { business: [], background: [] }
    // Called when a start is actually queued, so its owner can retire an idle
    // process of its own instead of waiting for a lease that may never end.
    this.onWait = undefined
    // Recent wait times per tier, for observability: a background request that
    // waited 8 s is a different signal from one that started at once.
    this.waits = []
  }

  get waiting() { return this.waiters.business.length + this.waiters.background.length }
  get idleSlots() { return Math.max(0, this.limit - this.active) }

  acquire(signal, { tier = 'business' } = {}) {
    const queue = TIERS.includes(tier) ? tier : 'business'
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('process slot wait was cancelled'))
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal, tier: queue, queuedAt: Date.now() }
      waiter.abort = () => {
        const index = this.waiters[queue].indexOf(waiter)
        if (index >= 0) this.waiters[queue].splice(index, 1)
        reject(signal.reason ?? new Error('process slot wait was cancelled'))
      }
      signal?.addEventListener('abort', waiter.abort, { once: true })
      this.waiters[queue].push(waiter)
      this.drain()
      if (!waiter.granted) this.onWait?.(queue)
    })
  }

  // A tier may start when the pool has a free slot and, for background work,
  // when its own share is not exhausted.
  admits(tier) {
    if (this.active >= this.limit) return false
    if (tier === 'background' && this.backgroundActive >= this.backgroundLimit) return false
    return true
  }

  drain() {
    // Business first, always: with a background waiter at the head and a
    // business waiter behind it, the business one takes the slot.
    for (const tier of TIERS) {
      while (this.waiters[tier].length > 0) {
        if (tier === 'background' && this.waiters.business.length > 0) break
        if (!this.admits(tier)) break
        const waiter = this.waiters[tier].shift()
        waiter.signal?.removeEventListener('abort', waiter.abort)
        if (waiter.signal?.aborted) { waiter.reject(waiter.signal.reason ?? new Error('cancelled')); continue }
        this.grant(waiter)
      }
    }
  }

  grant(waiter) {
    waiter.granted = true
    waiter.waitedMs = Math.max(0, Date.now() - waiter.queuedAt)
    this.waits.push({ tier: waiter.tier, waitMs: waiter.waitedMs, at: Date.now() })
    if (this.waits.length > 50) this.waits.shift()
    this.active++
    if (waiter.tier === 'background') this.backgroundActive++
    let released = false
    const release = () => {
      // Releasing twice must not free a slot someone else now holds.
      if (released) return
      released = true
      this.active = Math.max(0, this.active - 1)
      if (waiter.tier === 'background') this.backgroundActive = Math.max(0, this.backgroundActive - 1)
      this.drain()
      // Still queued after the slot came back (a tier that is full, or another
      // lease took it): wake the owner with the highest-priority waiting tier.
      if (this.waiting > 0) this.onWait?.(this.waiters.business.length > 0 ? 'business' : 'background')
    }
    release.waitMs = waiter.waitedMs
    waiter.resolve(release)
  }

  // The last N grants with their wait, newest last. Read-only diagnostics.
  waitStats() { return this.waits.slice() }
}

// Drop every waiter and call the leases' releases. Used when the Host shuts
// down: a queued start must fail rather than run after its owner is gone.
export function closePool(pool, reason = new Error('process pool closed')) {
  for (const tier of TIERS) {
    for (const waiter of pool.waiters[tier].splice(0)) {
      waiter.signal?.removeEventListener('abort', waiter.abort)
      waiter.reject(reason)
    }
  }
}
