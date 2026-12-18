import { describe, it, expect, vi, afterEach } from 'vitest'
import { createPageGuard } from './guard'
import { createAuthFetch, guardedFetch } from './fetch'
import { configureEdge } from './session'
import { ErrUnauthorized } from './types'

type Answer = { status: number; body?: unknown }

function json(answer: Answer): Response {
  return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
    status: answer.status,
    headers: { 'Content-Type': 'application/json' }
  })
}

function stubFetch(routes: Record<string, Answer>): void {
  globalThis.fetch = vi.fn(async (url: unknown) => json(routes[String(url)] ?? { status: 404, body: {} })) as unknown as typeof fetch
}

function stubClient(routes: Record<string, Answer>) {
  return {
    get: vi.fn(async (path: string) => {
      const answer = routes[path] ?? { status: 404, body: {} }
      const response = json(answer)
      if (answer.status < 200 || answer.status >= 300) {
        return { data: null, error: { kind: 'http', status: answer.status, message: '', response, body: answer.body }, meta: null }
      }
      return { data: answer.body, error: null, meta: { response } }
    }),
    post: vi.fn(async () => ({ data: null, error: { kind: 'http', status: 403, message: '', response: null, body: {} }, meta: null }))
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

const options = { blockedPath: '/blocked', signInPath: '/login' }

afterEach(() => {
  configureEdge({ endpoint: '', clientSlug: '' })
})

describe('createPageGuard decision', () => {
  it('opens a page when one of its calls answers readable', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/campaign': { status: 403 }, '/sheet': { status: 200, body: { data: [{ id: 's1' }] } } })
    guard.attach(client)
    guard.enter('campaign')
    await client.get('/campaign')
    await client.get('/sheet')
    await settle()
    expect(guard.decide('campaign')).toBe('open')
    expect(guard.redirect('campaign')).toBeNull()
  })

  it('blocks a page when every call it makes answers no access', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({
      '/campaign': { status: 403 },
      '/map': { status: 200, body: { data: [{ id: 'm1', access: { access: 0 } }, { id: 'm2', access: { access: 16 | 4 } }] } }
    })
    guard.attach(client)
    guard.enter('campaign')
    await client.get('/campaign')
    await client.get('/map')
    await settle()
    expect(guard.decide('campaign')).toBe('blocked')
    expect(guard.redirect('campaign')).toEqual({ path: '/blocked', state: { page: 'campaign' } })
  })

  it('opens a row whose access grants read through a higher bit', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/map': { status: 200, body: { data: { id: 'm1', access: { access: 2 } } } } })
    guard.attach(client)
    guard.enter('maps')
    await client.get('/map')
    await settle()
    expect(guard.decide('maps')).toBe('open')
  })

  it('stays unknown while a call is in flight or answered with neither', async () => {
    const guard = createPageGuard(options)
    let release: (value: unknown) => void = () => {}
    const client = {
      get: vi.fn((path: string) =>
        path === '/slow'
          ? new Promise((resolve) => (release = resolve))
          : Promise.resolve({ data: null, error: { kind: 'http', status: 403 }, meta: null })
      )
    }
    guard.attach(client)
    guard.enter('page')
    const slow = client.get('/slow')
    await client.get('/denied')
    expect(guard.decide('page')).toBe('unknown')
    release({ data: [], error: null, meta: { response: { status: 200 } } })
    await slow
    await settle()
    expect(guard.decide('page')).toBe('unknown')
  })

  it('ignores writes', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/campaign': { status: 200, body: { data: { id: 'c1' } } } })
    guard.attach(client)
    guard.enter('campaign')
    await client.post()
    expect(guard.decide('campaign')).toBe('unknown')
  })

  it('folds a sub page into its page and keeps the sub page its own', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/campaign': { status: 200, body: { data: { id: 'c1' } } }, '/map': { status: 403 } })
    guard.attach(client)
    guard.enter('campaign')
    await client.get('/campaign')
    guard.enter('campaign.maps')
    await client.get('/map')
    await settle()
    expect(guard.decide('campaign.maps')).toBe('blocked')
    expect(guard.decide('campaign')).toBe('open')
  })

  it('answers sign in when a call answers 401', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/me': { status: 401 } })
    guard.attach(client)
    guard.enter('profile')
    await client.get('/me')
    await settle()
    expect(guard.decide('profile')).toBe('signin')
    expect(guard.redirect('profile')).toEqual({ path: '/login', state: { page: 'profile' } })
  })

  it('records nothing when no page is entered and nothing after detach', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/campaign': { status: 403 } })
    const original = client.get
    await client.get('/campaign')
    const detach = guard.attach(client)
    await client.get('/campaign')
    detach()
    expect(client.get).toBe(original)
    guard.enter('campaign')
    await client.get('/campaign')
    expect(guard.decide('campaign')).toBe('unknown')
  })

  it('refuses a target that is not a client', () => {
    const guard = createPageGuard(options)
    expect(() => guard.attach({})).toThrow(TypeError)
  })

  it('tells its subscribers when a decision moves', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/campaign': { status: 403 } })
    guard.attach(client)
    const listener = vi.fn()
    guard.subscribe(listener)
    guard.enter('campaign')
    await client.get('/campaign')
    await settle()
    expect(listener).toHaveBeenCalled()
  })
})

describe('createPageGuard on the package fetch', () => {
  it('learns from createAuthFetch and reads the rows of the envelope', async () => {
    const guard = createPageGuard(options)
    guard.attach()
    stubFetch({ 'https://api.example.io/campaign': { status: 200, body: { data: [{ id: 'c1', access: { access: 0 } }] } } })
    guard.enter('campaign')
    const res = await createAuthFetch('https://api.example.io')('/campaign')
    expect(((await res.json()) as { data: unknown[] }).data).toHaveLength(1)
    await settle()
    expect(guard.decide('campaign')).toBe('blocked')
  })

  it('learns from guardedFetch and records the 401 it throws on', async () => {
    const onUnauthenticated = vi.fn()
    configureEdge({ endpoint: 'https://auth.example.io', clientSlug: 'app', callbacks: { onUnauthenticated } })
    const guard = createPageGuard(options)
    const detach = guard.attach()
    stubFetch({ '/api/me': { status: 401 } })
    guard.enter('profile')
    await expect(guardedFetch('/api/me')).rejects.toBe(ErrUnauthorized)
    await settle()
    expect(guard.decide('profile')).toBe('signin')
    detach()
    guard.enter('other')
    stubFetch({ '/api/x': { status: 403 } })
    await guardedFetch('/api/x')
    await settle()
    expect(guard.decide('other')).toBe('unknown')
  })
})

describe('createPageGuard ahead of navigation', () => {
  it('answers from the last run of the page until it runs again', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/campaign': { status: 403 } })
    guard.attach(client)
    guard.enter('campaign')
    await client.get('/campaign')
    guard.enter('members')
    expect(await guard.check('campaign')).toBe('blocked')
    expect(await guard.route('campaign')()).toEqual({ path: '/blocked', state: { page: 'campaign' } })
  })

  it('opens a page a claim scope names', async () => {
    const claims = vi.fn(async () => [{ id: 'c1', name: 'Maps', access: 4, claim_objects: [{ scope: { page: { campaign: {} } } }] }])
    const guard = createPageGuard({ ...options, claims })
    const client = stubClient({ '/campaign': { status: 403 } })
    guard.attach(client)
    guard.enter('campaign')
    await client.get('/campaign')
    expect(await guard.check('campaign')).toBe('open')
    expect(await guard.check('members')).toBe('unknown')
    expect(claims).toHaveBeenCalledTimes(1)
  })

  it('lets a route through and enters it, so its calls are recorded under it', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/map': { status: 403 } })
    guard.attach(client)
    expect(await guard.route('campaign')()).toBeNull()
    expect(await guard.route('campaign.maps')()).toBeNull()
    await client.get('/map')
    await settle()
    expect(guard.decide('campaign.maps')).toBe('blocked')
    expect(await guard.route('campaign.maps')()).toEqual({ path: '/blocked', state: { page: 'campaign.maps' } })
  })

  it('redirects to sign in when the last run answered 401', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/me': { status: 401 } })
    guard.attach(client)
    await guard.route('profile')()
    await client.get('/me')
    await guard.route('home')()
    expect(await guard.route('profile')()).toEqual({ path: '/login', state: { page: 'profile' } })
  })

  it('starts a page afresh when it is entered again', async () => {
    const guard = createPageGuard(options)
    const client = stubClient({ '/campaign': { status: 403 } })
    guard.attach(client)
    guard.enter('campaign')
    await client.get('/campaign')
    guard.enter('members')
    guard.enter('campaign')
    expect(guard.decide('campaign')).toBe('unknown')
    expect(await guard.check('campaign')).toBe('blocked')
  })
})
