import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createEviction, EVICTION_DISPOSED, EVICTION_EVICTING, EVICTION_IDLE } from '../src/host/bot-runtime/eviction.js'

test('concurrent evictions dispose once and every caller waits for the same shutdown', async () => {
  let disposals = 0
  const eviction = createEviction(async () => {
    disposals++
    await delay(20)
  })
  assert.equal(eviction.state, EVICTION_IDLE)
  const first = eviction.evict()
  assert.equal(eviction.state, EVICTION_EVICTING)
  const second = eviction.evict()
  const third = eviction.evict()
  assert.equal(first, second)
  assert.equal(second, third)
  await Promise.all([first, second, third])
  assert.equal(disposals, 1)
  assert.equal(eviction.state, EVICTION_DISPOSED)
  assert.equal(await eviction.evict(), true)
  assert.equal(disposals, 1)
})

test('a failed disposal goes back to idle so a later attempt can retry', async () => {
  let attempts = 0
  const eviction = createEviction(async () => {
    attempts++
    if (attempts === 1) throw new Error('close failed')
  })
  await assert.rejects(eviction.evict(), /close failed/)
  assert.equal(eviction.state, EVICTION_IDLE)
  assert.equal(await eviction.evict(), true)
  assert.equal(attempts, 2)
  assert.equal(eviction.state, EVICTION_DISPOSED)
})
