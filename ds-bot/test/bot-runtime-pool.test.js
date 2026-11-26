import assert from 'node:assert/strict'
import { test } from 'node:test'
import { closePool, ProcessPool } from '../src/host/bot-runtime/pool.js'

test('a third process waits for a slot and resumes when a lease is released', async () => {
  const pool = new ProcessPool(2)
  const releaseA = await pool.acquire()
  const releaseB = await pool.acquire()
  let started = false
  const waiting = pool.acquire().then(release => { started = true; return release })
  await new Promise(setImmediate)
  assert.equal(started, false)
  releaseA()
  const releaseC = await waiting
  assert.equal(started, true)
  releaseB()
  releaseC()
})

test('cancelled waiters do not consume a later slot', async () => {
  const pool = new ProcessPool(1)
  const release = await pool.acquire()
  const controller = new AbortController()
  const cancelled = pool.acquire(controller.signal)
  controller.abort(new Error('cancelled'))
  await assert.rejects(cancelled, /cancelled/)
  const next = pool.acquire()
  release()
  const releaseNext = await next
  releaseNext()
})

test('a lease can be released only once', async () => {
  const pool = new ProcessPool(1)
  const release = await pool.acquire()
  release()
  release()
  const releaseNext = await pool.acquire()
  let started = false
  const waiting = pool.acquire().then(release => { started = true; return release })
  await new Promise(setImmediate)
  assert.equal(started, false)
  releaseNext()
  ;(await waiting)()
})

test('background work holds at most its sub-quota while business may fill the pool', async () => {
  const pool = new ProcessPool(5, { backgroundLimit: 1 })
  const background = await pool.acquire(undefined, { tier: 'background' })
  let secondBackground = false
  const waiting = pool.acquire(undefined, { tier: 'background' }).then(release => { secondBackground = true; return release })
  await new Promise(setImmediate)
  assert.equal(secondBackground, false)
  // Business still has the other four slots: a background task never eats them.
  const business = await Promise.all([1, 2, 3, 4].map(() => pool.acquire(undefined, { tier: 'business' })))
  assert.equal(pool.active, 5)
  assert.equal(pool.backgroundActive, 1)
  background()
  const releaseSecond = await waiting
  assert.equal(secondBackground, true)
  releaseSecond()
  for (const release of business) release()
  assert.equal(pool.active, 0)
  assert.equal(pool.backgroundActive, 0)
})

test('a queued business waiter is served before an earlier background waiter', async () => {
  const pool = new ProcessPool(1, { backgroundLimit: 1 })
  const held = await pool.acquire(undefined, { tier: 'business' })
  const order = []
  const background = pool.acquire(undefined, { tier: 'background' }).then(release => { order.push('background'); return release })
  await new Promise(setImmediate)
  const business = pool.acquire(undefined, { tier: 'business' }).then(release => { order.push('business'); return release })
  await new Promise(setImmediate)
  held()
  const releaseBusiness = await business
  assert.deepEqual(order, ['business'])
  // The background one is still waiting: it may not take the slot business holds.
  await new Promise(setImmediate)
  assert.deepEqual(order, ['business'])
  releaseBusiness()
  const releaseBackground = await background
  assert.deepEqual(order, ['business', 'background'])
  releaseBackground()
})

test('cancelling a queued background start leaves the pool untouched', async () => {
  const pool = new ProcessPool(1, { backgroundLimit: 1 })
  const held = await pool.acquire(undefined, { tier: 'business' })
  const controller = new AbortController()
  const queued = pool.acquire(controller.signal, { tier: 'background' })
  assert.equal(pool.waiting, 1)
  controller.abort(new Error('timed out'))
  await assert.rejects(queued, /timed out/)
  assert.equal(pool.waiting, 0)
  assert.equal(pool.active, 1)
  held()
  assert.equal(pool.active, 0)
  assert.equal(pool.backgroundActive, 0)
})

test('releasing a background lease twice never drives a counter negative', async () => {
  const pool = new ProcessPool(1, { backgroundLimit: 1 })
  const release = await pool.acquire(undefined, { tier: 'background' })
  release()
  release()
  release()
  assert.equal(pool.active, 0)
  assert.equal(pool.backgroundActive, 0)
  assert.ok(pool.active >= 0)
})

test('closing the pool rejects everyone still waiting', async () => {
  const pool = new ProcessPool(1)
  const held = await pool.acquire()
  const queued = pool.acquire()
  closePool(pool)
  await assert.rejects(queued, /pool closed/)
  assert.equal(pool.waiting, 0)
  held()
})
