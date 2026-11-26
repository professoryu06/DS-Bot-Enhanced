import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { scheduleIdleRetirement } from '../src/host/bot-runtime/idle-reaper.js'

test('an idle session is retired after its grace period', async () => {
  const session = { state: 'idle' }
  let closed = 0
  scheduleIdleRetirement(session, () => { closed++ }, 10)
  await delay(40)
  assert.equal(closed, 1)
})

for (const state of ['running', 'suspended']) {
  test(`a ${state} session is not retired even when its old idle timer fires`, async () => {
    const session = { state: 'idle' }
    let closed = 0
    scheduleIdleRetirement(session, () => { closed++ }, 10)
    session.state = state
    await delay(40)
    assert.equal(closed, 0)
  })
}
