// One disposal per owner, however many callers ask for it.
//
// An engine or a live Session is closed from several directions at once: an
// idle timer, a `close()` from the adapter, a port teardown, a new Session
// taking the slot. Each of those must not start a second shutdown, and each
// must be able to wait for the one already running. The state machine is
// idle -> evicting -> disposed; a failed disposal returns to idle so a later
// attempt can retry, while a successful one is final and idempotent.
export const EVICTION_IDLE = 'idle'
export const EVICTION_EVICTING = 'evicting'
export const EVICTION_DISPOSED = 'disposed'

export function createEviction(dispose) {
  let state = EVICTION_IDLE
  let running
  return {
    get state() { return state },
    get evicting() { return state === EVICTION_EVICTING },
    get disposed() { return state === EVICTION_DISPOSED },
    evict() {
      if (state === EVICTION_DISPOSED) return Promise.resolve(true)
      if (state === EVICTION_EVICTING) return running
      state = EVICTION_EVICTING
      running = Promise.resolve()
        .then(dispose)
        .then(
          () => { state = EVICTION_DISPOSED; return true },
          error => { state = EVICTION_IDLE; throw error },
        )
      return running
    },
  }
}
