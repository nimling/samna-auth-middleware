import { describe, expect, it } from 'vitest'
import { pause } from './timers.js'

describe('pause', () => {
  it('resolves when the signal aborts before the time is up', async () => {
    const controller = new AbortController()
    const started = Date.now()
    const waiting = pause(5000, controller.signal)
    controller.abort()
    await waiting
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('resolves at once for a signal already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    await pause(5000, controller.signal)
  })
})
