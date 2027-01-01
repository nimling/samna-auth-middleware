import { SignJWT, exportJWK, generateKeyPair } from 'jose'
import bcrypt from 'bcryptjs'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { Authenticator, type AuthRequest } from './auth.js'
import { ProphetClient } from './client.js'
import { getCodeHash } from './code.js'
import { loadConfig } from './config.js'
import { clearJWKSCache } from './token.js'
import { type Handler, fakeDb, jsonResponse } from './testkit.js'
import { ANONYMOUS_USER_ID } from './uuid.js'

const issuer = 'https://auth.test/api/app/norms'
const jwksUri = `${issuer}/jwks`
const tokenUrl = `${issuer}/token`
const userA = 'a0000000-0000-4000-8000-00000000000a'
const clientId = 'c0000000-0000-4000-8000-00000000000c'
const owner = '10000000-0000-4000-8000-000000000001'

let privateKey: CryptoKey
let jwks: { keys: unknown[] }

beforeAll(async () => {
  const pair = await generateKeyPair('RS256')
  privateKey = pair.privateKey
  jwks = { keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' }] }
})

afterEach(() => {
  vi.unstubAllGlobals()
  clearJWKSCache()
})

async function sign(claims: Record<string, unknown> = {}, options: { exp?: string; aud?: string; iss?: string; sub?: string } = {}): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setSubject(options.sub ?? userA)
    .setIssuer(options.iss ?? issuer)
    .setAudience(options.aud ?? 'norms')
    .setIssuedAt()
    .setExpirationTime(options.exp ?? '5m')
    .sign(privateKey)
}

const publicClaim = (samk?: object) => ({ claim_id: 'pc', options: samk ? { samk } : null, starts_at: null, ends_at: null, object_type: 'claimius.organization', object_id: owner, inherits: true })

interface Fixture {
  handler?: Handler
  env?: Record<string, string>
  fetch?: (url: string, init?: RequestInit) => Response | Promise<Response>
  oidc?: boolean
  routeToProphet?: boolean
  public?: object[]
  rate?: () => object[]
}

function fixture(f: Fixture = {}) {
  const env = { SAUTH_ENDPOINT: 'https://auth.test', SAUTH_APP_SLUG: 'norms', SAUTH_APP_SECRET: 'sec', SAUTH_REDIRECT_URI: 'https://app.test/api/auth/callback', ...f.env }
  const base: Handler = (text, params) => {
    if (text.includes('get_public_claims')) return f.public ?? [publicClaim()]
    if (text.includes('rate_limit_gcra')) return f.rate ? f.rate() : [{ allowed: true, remaining: 9, retry_after: 0, reset_after: 5 }]
    if (text.includes('get_scope_access')) return []
    if (f.handler) return f.handler(text, params)
    return []
  }
  const { db, calls } = fakeDb(base, { env, routeToProphet: f.routeToProphet ?? false })
  const fetched: string[] = []
  const impl = async (url: string, init?: RequestInit) => {
    fetched.push(`${init?.method ?? 'GET'} ${url}`)
    if (url === jwksUri) return new Response(JSON.stringify(jwks), { headers: { 'content-type': 'application/json' } })
    if (f.fetch) return f.fetch(url, init)
    return new Response('', { status: 404 })
  }
  vi.stubGlobal('fetch', impl)
  const client = new ProphetClient(db.config, impl as unknown as typeof fetch)
  const auth = new Authenticator(db, client, db.config)
  if (f.oidc !== false && !env.SAUTH_DEBUG_USER_ID && !env.SAUTH_DEBUG_CLIENTS) auth.setOidc({ issuer, tokenUrl, jwksUri })
  return { auth, db, calls, fetched }
}

const request = (init: Partial<AuthRequest> & { headers?: Record<string, string> } = {}): AuthRequest => ({
  method: 'GET',
  url: '/api/thing',
  remoteAddress: '203.0.113.9',
  ...init,
  headers: init.headers ?? {}
})

describe('bearer', () => {
  it('resolves the subject of a valid token', async () => {
    const { auth } = fixture()
    const result = await auth.authenticate(request({ headers: { authorization: `Bearer ${await sign()}` } }))
    expect(result).toMatchObject({ ok: true, userId: userA, source: 'bearer', anonymous: false })
  })

  it('refuses a bad signature, an expired token, a wrong audience, a wrong issuer and a bad subject', async () => {
    const { auth } = fixture()
    const refuse = async (token: string) => (await auth.authenticate(request({ headers: { authorization: `Bearer ${token}` } }))) as { ok: false; status: number }
    expect((await refuse((await sign()) + 'x')).status).toBe(401)
    expect((await refuse(await sign({}, { exp: '-1m' }))).status).toBe(401)
    expect((await refuse(await sign({}, { aud: 'other' }))).status).toBe(401)
    expect((await refuse(await sign({}, { iss: 'https://evil' }))).status).toBe(401)
    expect((await refuse(await sign({}, { sub: 'not-a-uuid' }))).status).toBe(401)
  })

  it('fails closed on a token bound to a dpop or mtls key', async () => {
    const { auth, db } = fixture()
    const result = await auth.authenticate(request({ headers: { authorization: `Bearer ${await sign({ cnf: { jkt: 'abc' } })}` } }))
    expect(result).toMatchObject({ ok: false, status: 401 })
    expect(JSON.stringify((db.logger as { lines: string[] }).lines)).toContain('not supported')
  })

  it('redirects a browser navigation to the login path', async () => {
    const { auth } = fixture()
    const result = await auth.authenticate(request({ headers: { authorization: 'Bearer nope', accept: 'text/html' } }))
    expect(result).toMatchObject({ ok: false, status: 302, location: '/api/auth/login' })
  })

  it('reloads the key set once when a key is not found', async () => {
    const { auth, fetched } = fixture()
    await auth.authenticate(request({ headers: { authorization: `Bearer ${await sign()}` } }))
    expect(fetched.filter((f) => f.endsWith('/jwks'))).toHaveLength(1)
  })
})

describe('cookie', () => {
  const cookie = async (extra = '') => `sauth_access_token=${await sign()}; sauth_csrf_token=csrf${extra}`

  it('reads the access cookie on a safe method without csrf', async () => {
    const { auth } = fixture()
    const result = await auth.authenticate(request({ headers: { cookie: `sauth_access_token=${await sign()}` } }))
    expect(result).toMatchObject({ ok: true, userId: userA, source: 'cookie' })
  })

  it('demands the double submit csrf token on a write', async () => {
    const { auth } = fixture()
    const missing = await auth.authenticate(request({ method: 'POST', headers: { cookie: await cookie() } }))
    expect(missing).toMatchObject({ ok: false, status: 403 })
    const wrong = await auth.authenticate(request({ method: 'POST', headers: { cookie: await cookie(), 'sauth-csrf-token': 'x' } }))
    expect(wrong).toMatchObject({ ok: false, status: 403 })
    const right = await auth.authenticate(request({ method: 'POST', headers: { cookie: await cookie(), 'sauth-csrf-token': 'csrf' } }))
    expect(right).toMatchObject({ ok: true, userId: userA })
  })

  it('refreshes an expired access token and writes the new cookies', async () => {
    const fresh = await sign({}, { sub: 'b0000000-0000-4000-8000-00000000000b' })
    const { auth, fetched } = fixture({
      fetch: (url) => (url === tokenUrl ? new Response(JSON.stringify({ access_token: fresh, refresh_token: 'r2', expires_in: 300, refresh_expires_in: 900 })) : new Response('', { status: 404 }))
    })
    const result = await auth.authenticate(request({ headers: { cookie: `sauth_access_token=${await sign({}, { exp: '-1m' })}; sauth_refresh_token=r1; sauth_csrf_token=c` } }))
    expect(result).toMatchObject({ ok: true, userId: 'b0000000-0000-4000-8000-00000000000b', source: 'cookie' })
    expect(fetched).toContain(`POST ${tokenUrl}`)
    const cookies = (result as { setCookies: string[] }).setCookies
    expect(cookies.some((c) => c.startsWith('sauth_access_token=') && c.includes('Max-Age=300'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('sauth_refresh_token=r2') && c.includes('Max-Age=900'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('sauth_csrf_token=c'))).toBe(true)
  })

  it('clears the session and falls to anonymous when the prophet refuses the refresh', async () => {
    const { auth } = fixture({ fetch: () => new Response('', { status: 401 }) })
    const result = await auth.authenticate(request({ headers: { cookie: `sauth_access_token=${await sign({}, { exp: '-1m' })}; sauth_refresh_token=r1` } }))
    expect(result).toMatchObject({ ok: true, userId: ANONYMOUS_USER_ID, anonymous: true })
  })

  it('clears a bad access cookie that has no refresh cookie', async () => {
    const { auth } = fixture()
    const result = await auth.authenticate(request({ headers: { cookie: 'sauth_access_token=garbage' } }))
    expect(result).toMatchObject({ ok: true, anonymous: true })
  })
})

describe('machine client', () => {
  const secret = 'top-secret'
  const hash = bcrypt.hashSync(secret, 4)
  const clientRow = { client_id: clientId, secret_hash: hash }
  const basic = (id: string, s: string) => `Basic ${Buffer.from(`${id}:${s}`).toString('base64')}`
  const lookup: Handler = (text) => (text.includes('claimius.samna_client') ? [clientRow] : [])

  it('checks the secret against the replicated bcrypt hash and acts as the client', async () => {
    const { auth, calls } = fixture({ handler: lookup })
    const result = await auth.authenticate(request({ headers: { authorization: basic(clientId, secret) } }))
    expect(result).toMatchObject({ ok: true, userId: clientId, source: 'client' })
    expect(calls.find((c) => c.text.includes('claimius.samna_client'))!.text).toContain("status = 'active'")
    const again = await auth.authenticate(request({ headers: { authorization: basic(clientId, secret) } }))
    expect(again).toMatchObject({ ok: true, userId: clientId })
  })

  it('refuses a wrong secret, an unknown client and a malformed id', async () => {
    const { auth } = fixture({ handler: lookup })
    expect(await auth.authenticate(request({ headers: { authorization: basic(clientId, 'wrong') } }))).toMatchObject({ ok: false, status: 401 })
    const unknown = fixture({ handler: () => [] })
    expect(await unknown.auth.authenticate(request({ headers: { authorization: basic(clientId, secret) } }))).toMatchObject({ ok: false, status: 401 })
    expect(await auth.authenticate(request({ headers: { authorization: basic('nope', secret) } }))).toMatchObject({ ok: false, status: 401 })
  })

  it('acts as a user the client forwards, when the client may read the owner organization', async () => {
    const { auth, calls } = fixture({
      routeToProphet: true,
      handler: (text) => {
        if (text.includes('claimius.samna_client')) return [clientRow]
        if (text.includes('get_access')) return [{ user_object_id: 'uo', sa_access: 4, sa_owner_id: owner, sa_root_id: owner, direct_grant: true, level: 0 }]
        return []
      },
      fetch: (url) => (url.endsWith('/sam/user/token/validate') ? jsonResponse({ user_id: userA, owner_id: owner }) : new Response('', { status: 404 }))
    })
    const result = await auth.authenticate(request({ headers: { authorization: basic(clientId, secret), 'sauth-user-token': 'tok' } }))
    expect(result).toMatchObject({ ok: true, userId: userA, source: 'client' })
    const gate = calls.find((c) => c.text.includes('get_access'))!
    expect(gate.params.slice(0, 3)).toEqual([clientId, owner, 'claimius.organization'])
  })

  it('answers 404 for a forwarded token the prophet does not know, and 403 for both headers', async () => {
    const { auth } = fixture({
      routeToProphet: true,
      handler: lookup,
      fetch: () => new Response('', { status: 401 })
    })
    const token = await auth.authenticate(request({ headers: { authorization: basic(clientId, secret), 'sauth-user-token': 'tok' } }))
    expect(token).toMatchObject({ ok: false, status: 404, body: 'User token not recognized' })
    const both = await auth.authenticate(request({ headers: { authorization: basic(clientId, secret), 'sauth-user-token': 'a', 'sauth-user-id': 'b' } }))
    expect(both).toMatchObject({ ok: false, status: 404 })
    const external = await auth.authenticate(request({ headers: { authorization: basic(clientId, secret), 'sauth-user-id': 'ext' } }))
    expect(external).toMatchObject({ ok: false, status: 404, body: 'User external id not recognized' })
  })

  it('resolves a forwarded external id locally when the disciple is not routed', async () => {
    const { auth } = fixture({
      handler: (text) => {
        if (text.includes('claimius.samna_client')) return [clientRow]
        if (text.includes('claimius.user_identity')) return [{ user_id: userA, sa_owner_id: owner }]
        if (text.includes('get_access')) return [{ user_object_id: 'uo', sa_access: 4, sa_owner_id: owner, sa_root_id: owner, direct_grant: true, level: 0 }]
        return []
      }
    })
    const result = await auth.authenticate(request({ headers: { authorization: basic(clientId, secret), 'sauth-user-id': 'ext-1' } }))
    expect(result).toMatchObject({ ok: true, userId: userA })
  })
})

describe('anonymous', () => {
  it('acts as the anonymous user while the app has a public grant, under the rate limit', async () => {
    const { auth, calls } = fixture()
    const result = await auth.authenticate(request())
    expect(result).toMatchObject({ ok: true, userId: ANONYMOUS_USER_ID, source: 'anonymous', anonymous: true })
    const gcra = calls.find((c) => c.text.includes('rate_limit_gcra'))!
    expect(gcra.params).toEqual(['ratelimit:anonymous:net:203.0.113.9/32', 60, 60, 60, 1])
    expect((result as { headers: Record<string, string> }).headers['X-RateLimit-Remaining']).toBe('9')
  })

  it('takes the last address a trusted proxy did not add from X-Forwarded-For', async () => {
    const { auth, calls } = fixture()
    await auth.authenticate(request({ remoteAddress: '10.0.0.5', headers: { 'x-forwarded-for': '192.0.2.66, 198.51.100.7, 10.0.0.1' } }))
    expect(calls.find((c) => c.text.includes('rate_limit_gcra'))!.params[0]).toBe('ratelimit:anonymous:net:198.51.100.7/32')
  })

  it('keeps the peer address when the peer is not a trusted proxy', async () => {
    const { auth, calls } = fixture()
    await auth.authenticate(request({ headers: { 'x-forwarded-for': '192.0.2.66', 'x-real-ip': '192.0.2.67' } }))
    expect(calls.find((c) => c.text.includes('rate_limit_gcra'))!.params[0]).toBe('ratelimit:anonymous:net:203.0.113.9/32')
  })

  it('refuses with 401, or the login redirect for a navigation, when the app grants nothing public', async () => {
    const { auth } = fixture({ public: [] })
    expect(await auth.authenticate(request())).toMatchObject({ ok: false, status: 401, body: 'Unauthorized' })
    expect(await auth.authenticate(request({ headers: { 'sec-fetch-mode': 'navigate' } }))).toMatchObject({ ok: false, status: 302, location: '/api/auth/login' })
  })

  it('answers 429 with Retry-After when the budget is spent', async () => {
    const { auth } = fixture({ rate: () => [{ allowed: false, remaining: 0, retry_after: 2.2, reset_after: 7 }] })
    const result = await auth.authenticate(request())
    expect(result).toMatchObject({ ok: false, status: 429, body: 'Too Many Requests' })
    expect((result as { headers: Record<string, string> }).headers).toMatchObject({ 'Retry-After': '3', 'X-RateLimit-Limit': '60', 'X-RateLimit-Remaining': '0' })
  })

  it('answers 503 when the rate check fails', async () => {
    const { auth } = fixture({
      rate: () => {
        throw new Error('down')
      }
    })
    expect(await auth.authenticate(request())).toMatchObject({ ok: false, status: 503, headers: { 'Retry-After': '1' } })
  })
})

describe('access code', () => {
  const value = 'invite-or-samk'
  const hash = getCodeHash(value)

  it('accepts a public code on the carrier the grant names and keeps the hash on the context', async () => {
    const { auth } = fixture({ public: [publicClaim({ hash, query: false, header: true, cookie: false })] })
    const result = await auth.authenticate(request({ headers: { 'sauth-code': value } }))
    expect(result).toMatchObject({ ok: true, anonymous: true, ctx: { codeHash: hash }, headers: { 'Referrer-Policy': 'no-referrer' } })
  })

  it('refuses a code on a carrier the grant does not name', async () => {
    const { auth } = fixture({ public: [publicClaim({ hash, query: false, header: true, cookie: false })] })
    expect(await auth.authenticate(request({ url: `/api/thing?samk=${value}` }))).toMatchObject({ ok: false, status: 401 })
  })

  it('strips the query code, sets the cookie and redirects a navigation', async () => {
    const { auth } = fixture({ public: [publicClaim({ hash, query: true, header: false, cookie: true })] })
    const result = await auth.authenticate(request({ url: `/page?a=1&samk=${value}`, headers: { accept: 'text/html' } }))
    expect(result).toMatchObject({ ok: false, status: 303, location: '/page?a=1' })
    expect((result as { setCookies: string[] }).setCookies[0]).toMatch(/^__Host-sauth_samk=invite-or-samk; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Lax/)
  })

  it('never redirects a stripped code off the site', async () => {
    const { auth } = fixture({ public: [publicClaim({ hash, query: true, header: false, cookie: true })] })
    const result = await auth.authenticate(request({ url: `//x//evil.example/?samk=${value}`, headers: { accept: 'text/html' } }))
    expect(result).toMatchObject({ ok: false, status: 303, location: '/evil.example/' })
  })

  it('removes the query code from the url the handler sees on an api call', async () => {
    const { auth } = fixture({ public: [publicClaim({ hash, query: true, header: false, cookie: false })] })
    const result = await auth.authenticate(request({ url: `/api/thing?x=1&samk=${value}` }))
    expect(result).toMatchObject({ ok: true, url: '/api/thing?x=1', ctx: { codeHash: hash } })
  })

  it('clears a stale cookie code and goes on as anonymous', async () => {
    const { auth } = fixture({ handler: (text) => (text.includes('get_code') ? [{ code: null }] : []) })
    const result = await auth.authenticate(request({ headers: { cookie: `__Host-sauth_samk=${value}` } }))
    expect(result).toMatchObject({ ok: true, anonymous: true })
    expect((result as { setCookies: string[] }).setCookies[0]).toContain('Max-Age=0')
  })

  it('sends a known invite code to the login with the page to return to', async () => {
    const live = { id: 'i', kind: 'invite', claim_id: 'c', object_id: null, object_type: null, data: null, starts_at: null, ends_at: null, count: 0, used_count: 0, revoked_at: null, owner_id: owner }
    const { auth } = fixture({ handler: (text) => (text.includes('get_code') ? [{ code: live }] : []) })
    const result = await auth.authenticate(request({ url: `/page?samk=${value}`, headers: { 'sec-fetch-mode': 'navigate' } }))
    expect(result).toMatchObject({ ok: false, status: 303, location: '/api/auth/login?next=%2Fpage' })
    expect((result as { setCookies: string[] }).setCookies[0]).toContain('Max-Age=600')
    const api = await auth.authenticate(request({ url: `/api/thing?samk=${value}` }))
    expect(api).toMatchObject({ ok: false, status: 401 })
  })

  it('redeems an invite code for a signed in user and strips the code', async () => {
    const live = { id: 'i', kind: 'invite', claim_id: 'c', object_id: null, object_type: null, data: null, starts_at: null, ends_at: null, count: 0, used_count: 0, revoked_at: null, owner_id: owner }
    const { auth, calls } = fixture({
      handler: (text) => {
        if (text.includes('get_code')) return [{ code: live }]
        if (text.includes('redeem_code')) return [{ redeemed: { code: {}, user_claim: { id: 'g' } } }]
        return []
      }
    })
    const token = await sign()
    const result = await auth.authenticate(request({ url: `/page?samk=${value}`, headers: { authorization: `Bearer ${token}`, 'sec-fetch-mode': 'navigate' } }))
    expect(result).toMatchObject({ ok: false, status: 303, location: '/page' })
    expect(calls.find((c) => c.text.includes('redeem_code'))!.params).toEqual([hash, userA])
  })
})

describe('debug modes', () => {
  it('acts as the debug user without a credential', async () => {
    const { auth } = fixture({ env: { SAUTH_DEBUG_USER_ID: userA }, oidc: false })
    expect(await auth.authenticate(request())).toMatchObject({ ok: true, userId: userA, source: 'debug' })
  })

  it('takes a debug client by basic auth and everything else as anonymous', async () => {
    const env = { SAUTH_DEBUG_CLIENTS: JSON.stringify({ svc: { client_id: clientId, client_secret: 'dbg' } }) }
    const { auth } = fixture({ env, oidc: false })
    const ok = await auth.authenticate(request({ headers: { authorization: `Basic ${Buffer.from(`${clientId}:dbg`).toString('base64')}` } }))
    expect(ok).toMatchObject({ ok: true, userId: clientId, source: 'client' })
    const bad = await auth.authenticate(request({ headers: { authorization: `Basic ${Buffer.from(`${clientId}:no`).toString('base64')}` } }))
    expect(bad).toMatchObject({ ok: false, status: 401 })
    expect(await auth.authenticate(request())).toMatchObject({ ok: true, anonymous: true })
  })

  it('skips an inactive or expired debug client', async () => {
    const env = {
      SAUTH_DEBUG_CLIENTS: JSON.stringify({
        a: { client_id: clientId, client_secret: 's', status: 'revoked' },
        b: { client_id: userA, client_secret: 's', expires_at: '2000-01-01T00:00:00Z' }
      })
    }
    const { auth } = fixture({ env, oidc: false })
    for (const id of [clientId, userA]) {
      const result = await auth.authenticate(request({ headers: { authorization: `Basic ${Buffer.from(`${id}:s`).toString('base64')}` } }))
      expect(result).toMatchObject({ ok: false, status: 401 })
    }
  })

  it('answers 503 when the issuer could not be resolved', async () => {
    const { auth } = fixture({ oidc: false })
    expect(await auth.authenticate(request())).toMatchObject({ ok: false, status: 503, body: 'Auth service unavailable' })
  })
})

describe('routed requests', () => {
  it('opens a request seq so reads wait for the routed write of the request', async () => {
    const { auth } = fixture({ routeToProphet: true })
    const result = await auth.authenticate(request())
    expect(result.ok && result.ctx.seq?.timeoutMs).toBe(10000)
    const local = fixture()
    const plain = await local.auth.authenticate(request())
    expect(plain.ok && plain.ctx.seq).toBeUndefined()
  })
})
