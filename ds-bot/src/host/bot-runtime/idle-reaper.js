export function scheduleIdleRetirement(session, retire, delayMs) {
  clearTimeout(session.idle)
  session.idle = undefined
  if (session.dead || session.state !== 'idle') return
  session.idle = setTimeout(() => {
    session.idle = undefined
    if (!session.dead && session.state === 'idle') retire()
  }, delayMs)
  session.idle.unref?.()
}
