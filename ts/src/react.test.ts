// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { createPageGuard, type PageGuard } from './guard'
import { usePageAccess } from './react'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function Page({ guard, page }: { guard: PageGuard; page: string }) {
  const access = usePageAccess(guard, page)
  return createElement('p', null, access.redirect ? `${access.decision} ${access.redirect.path}` : access.decision)
}

describe('usePageAccess for react', () => {
  it('renders the decision and leaves the page on unmount', async () => {
    const guard = createPageGuard({ blockedPath: '/blocked', signInPath: '/login' })
    const client = { get: vi.fn(async () => ({ data: null, error: { kind: 'http', status: 401 }, meta: null })) }
    guard.attach(client)
    const host = document.createElement('div')
    const root = createRoot(host)
    await act(async () => root.render(createElement(Page, { guard, page: 'profile' })))
    expect(host.textContent).toBe('unknown')
    await act(async () => {
      await client.get()
    })
    expect(host.textContent).toBe('signin /login')
    await act(async () => root.unmount())
    guard.enter('home')
    await client.get()
    expect(guard.decide('profile')).toBe('signin')
    expect(guard.decide('home')).toBe('signin')
  })
})
