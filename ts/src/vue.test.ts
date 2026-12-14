import { describe, it, expect, vi } from 'vitest'
import { effectScope, watch } from 'vue'
import { createPageGuard } from './guard'
import { usePageAccess } from './vue'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('usePageAccess for vue', () => {
  it('is a ref that follows the decision and leaves the page with its scope', async () => {
    const guard = createPageGuard({ blockedPath: '/blocked', signInPath: '/login' })
    const client = { get: vi.fn(async () => ({ data: null, error: { kind: 'http', status: 403 }, meta: null })) }
    guard.attach(client)
    const scope = effectScope()
    const access = scope.run(() => usePageAccess(guard, 'campaign'))!
    const seen: string[] = []
    scope.run(() => watch(access, (value) => seen.push(value.decision)))
    expect(access.value.decision).toBe('unknown')
    await client.get()
    await settle()
    expect(access.value).toEqual({ decision: 'blocked', redirect: { path: '/blocked', state: { page: 'campaign' } } })
    expect(seen).toEqual(['blocked'])
    scope.stop()
    guard.enter('members')
    await client.get()
    await settle()
    expect(guard.decide('members')).toBe('blocked')
    expect(access.value.decision).toBe('blocked')
  })
})
