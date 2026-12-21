import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { AuthRequest } from './auth.js'
import { loadConfig } from './config.js'
import {
  LOGIN_NEXT_COOKIE,
  LOGIN_RETRY_COOKIE,
  Login,
  OAUTH_STATE_COOKIE,
  PKCE_VERIFIER_COOKIE,
  returnTo
} from './login.js'

const env = {
  SAUTH_ENDPOINT: 'https://prophet.test',
  SAUTH_APP_SLUG: 'device',
  SAUTH_APP_SECRET: 'secret',
  SAUTH_REDIRECT_URI: 'https://app.test/api/auth/callback',
  SAUTH_PAGE_REDIRECT: 'https://app.test/home'
}

const silent = { debug() {}, info() {}, warn() {}, error() {} }

interface Call {
  url: string
  init: RequestInit
}

function loginWith(answer: (call: Call) => Response): { login: Login; calls: Call[] } {
  const calls: Call[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call = { url: String(input), init: init ?? {} }
    calls.push(call)
    return answer(call)
  }) as typeof fetch
  return { login: new Login({ config: loadConfig(env), logger: silent, fetch: fetchImpl }), calls }
}

function request(url: string, headers: Record<string, string> = {}): AuthRequest {
  return { method: 'GET', url, headers: { host: 'app.test', ...headers } }
}

function cookieOf(setCookies: string[], name: string): string | undefined {
  const line = setCookies.filter((c) => c.startsWith(`${name}=`)).pop()
  if (line === undefined) return undefined
  return decodeURIComponent(line.slice(name.length + 1).split(';')[0]!)
}

function cleared(setCookies: string[], name: string): boolean {
  return setCookies.some((c) => c.startsWith(`${name}=;`) && c.includes('Max-Age=-1'))
}

const tokens = { access_token: 'access', refresh_token: 'refresh', expires_in: 300, refresh_expires_in: 3600, token_type: 'Bearer' }

describe('returnTo', () => {
  const landing = 'https://app.test/home'
  const origins = ['https://app.test']

  it('keeps a path on the landing origin', () => {
    expect(returnTo('/orders?id=1', landing, origins)).toBe('https://app.test/orders?id=1')
    expect(returnTo('/orders', '/', [])).toBe('/orders')
  })

  it('keeps an absolute url on a registered origin', () => {
    expect(returnTo('https://app.test/orders', landing, origins)).toBe('https://app.test/orders')
  })

  it('refuses another origin, a scheme relative path, user info, another scheme and control characters', () => {
    expect(returnTo('https://evil.test/', landing, origins)).toBe('')
    expect(returnTo('//evil.test/', landing, origins)).toBe('')
    expect(returnTo('https://app.test@evil.test/', landing, origins)).toBe('')
    expect(returnTo('https://user@app.test/', landing, origins)).toBe('')
    expect(returnTo('javascript:alert(1)', landing, origins)).toBe('')
    expect(returnTo('/\\evil.test', landing, origins)).toBe('')
    expect(returnTo('/a\nb', landing, origins)).toBe('')
    expect(returnTo('', landing, origins)).toBe('')
  })
})

describe('getLogin', () => {
  it('redirects to the authorize url with a PKCE challenge of the verifier cookie', () => {
    const { login } = loginWith(() => new Response(''))
    const out = login.getLogin(request('/api/auth/login'))
    expect(out.status).toBe(307)
    const target = new URL(out.location!)
    expect(target.origin + target.pathname).toBe('https://prophet.test/api/app/device/oauth/authorize')
    expect(target.searchParams.get('response_type')).toBe('code')
    expect(target.searchParams.get('client_id')).toBe('device')
    expect(target.searchParams.get('redirect_uri')).toBe(env.SAUTH_REDIRECT_URI)
    expect(target.searchParams.get('code_challenge_method')).toBe('S256')
    const verifier = cookieOf(out.setCookies, PKCE_VERIFIER_COOKIE)!
    expect(target.searchParams.get('code_challenge')).toBe(createHash('sha256').update(verifier).digest('base64url'))
    expect(target.searchParams.get('state')).toBe(cookieOf(out.setCookies, OAUTH_STATE_COOKIE))
    expect(cookieOf(out.setCookies, LOGIN_NEXT_COOKIE)).toBeUndefined()
  })

  it('carries next in the state and its cookie', () => {
    const { login } = loginWith(() => new Response(''))
    const out = login.getLogin(request('/api/auth/login?next=%2Forders%3Fid%3D1'))
    const state = new URL(out.location!).searchParams.get('state')!
    expect(Buffer.from(state.slice(state.lastIndexOf('.') + 1), 'base64url').toString()).toBe('/orders?id=1')
    expect(cookieOf(out.setCookies, LOGIN_NEXT_COOKIE)).toBe('/orders?id=1')
  })

  it('drops a next on another origin', () => {
    const { login } = loginWith(() => new Response(''))
    const out = login.getLogin(request('/api/auth/login?next=https%3A%2F%2Fevil.test%2F'))
    expect(new URL(out.location!).searchParams.get('state')).not.toContain('.')
    expect(cookieOf(out.setCookies, LOGIN_NEXT_COOKIE)).toBeUndefined()
  })

  it('takes next from a referer on the same host and no other', () => {
    const { login } = loginWith(() => new Response(''))
    const same = login.getLogin(request('/api/auth/login', { referer: 'https://app.test/orders?id=2' }))
    expect(cookieOf(same.setCookies, LOGIN_NEXT_COOKIE)).toBe('/orders?id=2')
    const other = login.getLogin(request('/api/auth/login', { referer: 'https://evil.test/orders' }))
    expect(cookieOf(other.setCookies, LOGIN_NEXT_COOKIE)).toBeUndefined()
  })

  it('passes prompt and the error pair on to the prophet', () => {
    const { login } = loginWith(() => new Response(''))
    const out = login.getLogin(request('/api/auth/login?prompt=login&error=access_denied&error_description=No'))
    const target = new URL(out.location!)
    expect(target.searchParams.get('prompt')).toBe('login')
    expect(target.searchParams.get('error')).toBe('access_denied')
    expect(target.searchParams.get('error_description')).toBe('No')
  })
})

describe('getCallback', () => {
  const session = `${OAUTH_STATE_COOKIE}=state1; ${PKCE_VERIFIER_COOKIE}=verifier1`

  it('exchanges the code and writes the session cookies', async () => {
    const { login, calls } = loginWith(() => Response.json(tokens))
    const out = await login.getCallback(request('/api/auth/callback?code=c1&state=state1', { cookie: session }))
    expect(out.status).toBe(302)
    expect(out.location).toBe('https://app.test/home')
    expect(calls[0]!.url).toBe('https://prophet.test/api/app/device/oauth/token')
    const form = new URLSearchParams(String(calls[0]!.init.body))
    expect(form.get('grant_type')).toBe('authorization_code')
    expect(form.get('code')).toBe('c1')
    expect(form.get('code_verifier')).toBe('verifier1')
    expect(form.get('redirect_uri')).toBe(env.SAUTH_REDIRECT_URI)
    expect((calls[0]!.init.headers as Record<string, string>)['SAuth-App-Secret']).toBe('secret')
    expect(cookieOf(out.setCookies, 'sauth_access_token')).toBe('access')
    expect(cookieOf(out.setCookies, 'sauth_refresh_token')).toBe('refresh')
    const csrf = out.setCookies.find((c) => c.startsWith('sauth_csrf_token='))!
    expect(csrf).not.toContain('HttpOnly')
    expect(out.setCookies.find((c) => c.startsWith('sauth_access_token='))).toContain('HttpOnly')
    expect(cleared(out.setCookies, PKCE_VERIFIER_COOKIE)).toBe(true)
    expect(cleared(out.setCookies, OAUTH_STATE_COOKIE)).toBe(true)
  })

  it('returns to the next the state carries', async () => {
    const state = `state1.${Buffer.from('/orders').toString('base64url')}`
    const { login } = loginWith(() => Response.json(tokens))
    const out = await login.getCallback(
      request(`/api/auth/callback?code=c1&state=${state}`, { cookie: `${OAUTH_STATE_COOKIE}=${state}; ${PKCE_VERIFIER_COOKIE}=v` })
    )
    expect(out.location).toBe('https://app.test/orders')
  })

  it('sends a state that does not match back to login once, with no exchange', async () => {
    const { login, calls } = loginWith(() => Response.json(tokens))
    const out = await login.getCallback(request('/api/auth/callback?code=c1&state=other', { cookie: session }))
    expect(calls).toHaveLength(0)
    expect(out.status).toBe(307)
    const target = new URL(out.location!, 'https://app.test')
    expect(target.pathname).toBe('/api/auth/login')
    expect(target.searchParams.get('prompt')).toBe('login')
    expect(target.searchParams.get('error')).toBe('invalid_request')
    expect(cookieOf(out.setCookies, LOGIN_RETRY_COOKIE)).toBe('1')
    expect(cleared(out.setCookies, 'sauth_access_token')).toBe(true)
    expect(out.headers['Cache-Control']).toBe('no-store')
  })

  it('refuses a callback with no code or no verifier', async () => {
    const { login } = loginWith(() => Response.json(tokens))
    const noCode = await login.getCallback(request('/api/auth/callback?state=state1', { cookie: session }))
    expect(new URL(noCode.location!, 'https://app.test').searchParams.get('error')).toBe('invalid_request')
    const noVerifier = await login.getCallback(
      request('/api/auth/callback?code=c1&state=state1', { cookie: `${OAUTH_STATE_COOKIE}=state1` })
    )
    expect(new URL(noVerifier.location!, 'https://app.test').searchParams.get('error_description')).toBe(
      'This browser holds no verifier for the sign in.'
    )
  })

  it('relays the error the prophet answered the authorize request with', async () => {
    const { login } = loginWith(() => Response.json(tokens))
    const out = await login.getCallback(request('/api/auth/callback?error=access_denied&error_description=Nope', { cookie: session }))
    const target = new URL(out.location!, 'https://app.test')
    expect(target.searchParams.get('error')).toBe('access_denied')
    expect(target.searchParams.get('error_description')).toBe('Nope')
  })

  it('relays an OAuth error of the exchange, and answers server_error for invalid_client and a 5xx', async () => {
    const grant = loginWith(() => Response.json({ error: 'invalid_grant', error_description: 'Used' }, { status: 400 }))
    const a = await grant.login.getCallback(request('/api/auth/callback?code=c1&state=state1', { cookie: session }))
    expect(new URL(a.location!, 'https://app.test').searchParams.get('error')).toBe('invalid_grant')
    const client = loginWith(() => Response.json({ error: 'invalid_client' }, { status: 401 }))
    const b = await client.login.getCallback(request('/api/auth/callback?code=c1&state=state1', { cookie: session }))
    expect(new URL(b.location!, 'https://app.test').searchParams.get('error')).toBe('server_error')
    const down = loginWith(() => new Response('down', { status: 502 }))
    const c = await down.login.getCallback(request('/api/auth/callback?code=c1&state=state1', { cookie: session }))
    expect(new URL(c.location!, 'https://app.test').searchParams.get('error')).toBe('server_error')
  })

  it('shows the error page on the second failure within the minute, escaped', async () => {
    const { login } = loginWith(() => Response.json(tokens))
    const out = await login.getCallback(
      request('/api/auth/callback?error=%3Cscript%3E&error_description=%3Cb%3E', { cookie: `${session}; ${LOGIN_RETRY_COOKIE}=1` })
    )
    expect(out.status).toBe(400)
    expect(out.location).toBeUndefined()
    expect(out.headers['Content-Type']).toBe('text/html; charset=UTF-8')
    expect(out.headers['X-Frame-Options']).toBe('DENY')
    expect(out.body).toContain('&lt;script&gt;')
    expect(out.body).not.toContain('<script>')
    expect(out.body).toContain('href="/api/auth/logout"')
    expect(out.body).not.toContain('{{.')
  })
})

describe('getLogout', () => {
  it('clears the session, tells the prophet and redirects to the end session url', async () => {
    const { login, calls } = loginWith(() => new Response(''))
    const out = await login.getLogout(request('/api/auth/logout', { cookie: 'sauth_access_token=access' }))
    expect(calls[0]!.url).toBe('https://prophet.test/sam/logout')
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe('Bearer access')
    expect(cleared(out.setCookies, 'sauth_access_token')).toBe(true)
    expect(cleared(out.setCookies, 'sauth_refresh_token')).toBe(true)
    expect(cleared(out.setCookies, 'sauth_csrf_token')).toBe(true)
    expect(out.status).toBe(302)
    const target = new URL(out.location!)
    expect(target.origin + target.pathname).toBe('https://prophet.test/api/app/device/oauth/end_session')
    expect(target.searchParams.get('post_logout_redirect_uri')).toBe('https://app.test/home')
  })

  it('redirects without a call when no session cookie is held, and when the prophet is unreachable', async () => {
    const none = loginWith(() => new Response(''))
    const a = await none.login.getLogout(request('/api/auth/logout'))
    expect(none.calls).toHaveLength(0)
    expect(a.status).toBe(302)
    const down = loginWith(() => {
      throw new Error('unreachable')
    })
    const b = await down.login.getLogout(request('/api/auth/logout', { cookie: 'sauth_access_token=access' }))
    expect(b.status).toBe(302)
  })
})

describe('the login error page', () => {
  it('is the page the Go disciple embeds', async () => {
    const { readFile } = await import('node:fs/promises')
    const { LOGIN_ERROR_PAGE } = await import('./login-page.js')
    const source = await readFile(new URL('../../../disciple/echo/login/error.html', import.meta.url), 'utf8')
    expect(LOGIN_ERROR_PAGE).toBe(source)
  })
})
