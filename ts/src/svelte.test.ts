import { describe, it, expect, vi } from 'vitest'
import { derived, get } from 'svelte/store'
import { createPageGuard } from './guard'
import { usePageAccess } from './svelte'

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function deniedClient() {
  return { get: vi.fn(async () => ({ data: null, error: { kind: 'http', status: 403 }, meta: null })) }
}

describe('usePageAccess for svelte', () => {
  it('is a store that enters the page while subscribed and moves to blocked', async () => {
    const guard = createPageGuard({ blockedPath: '/blocked', signInPath: '/login' })
    const client = deniedClient()
    guard.attach(client)
    const access = usePageAccess(guard, 'campaign')
    const seen: string[] = []
    const stop = access.subscribe((value) => seen.push(value.decision))
    await client.get()
    await settle()
    expect(seen).toEqual(['unknown', 'blocked'])
    expect(get(derived(access, (value) => value.redirect))).toEqual({ path: '/blocked', state: { page: 'campaign' } })
    stop()
    await client.get()
    expect(guard.decide('campaign')).toBe('blocked')
  })

  it('leaves the page when the last subscriber goes', async () => {
    const guard = createPageGuard({ blockedPath: '/blocked', signInPath: '/login' })
    const client = deniedClient()
    guard.attach(client)
    const access = usePageAccess(guard, 'maps')
    const first = access.subscribe(() => {})
    const second = access.subscribe(() => {})
    first()
    await client.get()
    await settle()
    expect(guard.decide('maps')).toBe('blocked')
    second()
    guard.enter('other')
    await client.get()
    await settle()
    expect(guard.decide('other')).toBe('blocked')
    expect(guard.decide('maps')).toBe('blocked')
  })
})
