import { createHash, randomBytes } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { AuthRequest, Headers } from './auth.js'
import { type Config, type Env, type Logger, consoleLogger, loadConfig } from './config.js'
import { ACCESS_TOKEN_COOKIE, CSRF_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE } from './constants.js'
import { clearCookie, cookieValues, writeCookie } from './cookies.js'
import { errorText } from './errors.js'
import { LOGIN_ERROR_PAGE } from './login-page.js'
import type { ResponseToken } from './token.js'

export const PKCE_VERIFIER_COOKIE = 'sauth_pkce_verifier'
export const OAUTH_STATE_COOKIE = 'sauth_oauth_state'
export const LOGIN_NEXT_COOKIE = 'sauth_login_next'
export const LOGIN_RETRY_COOKIE = 'sauth_login_retry'

const CLI_TARGET_COOKIE = 'sauth_cli_target'
const LOGIN_RETRY_WINDOW = 60
const PROPHET_TIMEOUT_MS = 3000

const ERR_INVALID_REQUEST = 'invalid_request'
const ERR_INVALID_CLIENT = 'invalid_client'
const ERR_SERVER_ERROR = 'server_error'
const TEXT_NO_CODE = 'The sign in came back without an authorization code.'
const TEXT_STATE = 'The sign in state does not match this browser.'
const TEXT_VERIFIER = 'This browser holds no verifier for the sign in.'
const TEXT_EXCHANGE = 'The authorization code was refused.'
const TEXT_PROPHET = 'The sign in could not be completed.'
const TEXT_REFUSED = 'The sign in was refused.'
const TEXT_RETRY_EXHAUSTED = 'It failed twice within a minute, so it stops here instead of trying again.'

export interface LoginResponse {
  status: number
  headers: Record<string, string>
  setCookies: string[]
  location?: string
  body: string
}

export interface LoginOptions {
  env?: Env
  config?: Config
  logger?: Logger
  fetch?: typeof fetch
}

class TokenError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly description: string
  ) {
    super(description ? `auth server returned ${status} ${code}: ${description}` : `auth server returned ${status} ${code}`)
    this.name = 'TokenError'
  }
}

function header(headers: Headers, name: string): string {
  const value = headers[name.toLowerCase()]
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

function escapeHTML(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&#34;')
    .replace(/'/g, '&#39;')
}

function originOf(raw: string): string {
  try {
    const parsed = new URL(raw)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return ''
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return ''
  }
}

export function returnTo(raw: string, landing: string, origins: string[]): string {
  if (raw === '' || /[\\\r\n\t]/.test(raw)) return ''
  if (raw.startsWith('/')) {
    if (raw.startsWith('//')) return ''
    const base = originOf(landing)
    return base === '' ? raw : base + raw
  }
  let target: URL
  try {
    target = new URL(raw)
  } catch {
    return ''
  }
  if (target.protocol !== 'https:' && target.protocol !== 'http:') return ''
  if (target.host === '' || target.username !== '' || target.password !== '') return ''
  return origins.includes(`${target.protocol}//${target.host}`) ? target.toString() : ''
}

export class Login {
  private readonly config: Config
  private readonly logger: Logger
  private readonly fetchImpl: typeof fetch

  constructor(options: LoginOptions = {}) {
    this.config = options.config ?? loadConfig(options.env ?? process.env)
    this.logger = options.logger ?? consoleLogger
    this.fetchImpl = options.fetch ?? fetch
  }

  getLogin(req: AuthRequest): LoginResponse {
    const url = new URL(req.url, 'http://request')
    const verifier = randomBytes(32).toString('base64url')
    let state = randomBytes(32).toString('base64url')
    const out = this.response()

    const [landing, origins] = this.returnScope()
    let next = url.searchParams.get('next') ?? ''
    if (next === '') next = this.refererOf(req, url.pathname)
    if (returnTo(next, landing, origins) !== '') {
      state += `.${Buffer.from(next, 'utf8').toString('base64url')}`
      out.setCookies.push(writeCookie(this.config, LOGIN_NEXT_COOKIE, next, 600))
    }

    const authorize = new URL(this.prophet(`api/app/${this.config.appSlug}/oauth/authorize`))
    authorize.searchParams.set('response_type', 'code')
    authorize.searchParams.set('client_id', this.config.appSlug)
    authorize.searchParams.set('redirect_uri', this.config.redirectUri)
    authorize.searchParams.set('state', state)
    authorize.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'))
    authorize.searchParams.set('code_challenge_method', 'S256')
    for (const key of ['prompt', 'error', 'error_description']) {
      const value = url.searchParams.get(key) ?? ''
      if (value !== '') authorize.searchParams.set(key, value)
    }

    out.setCookies.push(...clearCookie(this.config, CLI_TARGET_COOKIE))
    out.setCookies.push(writeCookie(this.config, PKCE_VERIFIER_COOKIE, verifier, 600))
    out.setCookies.push(writeCookie(this.config, OAUTH_STATE_COOKIE, state, 600))
    out.status = 307
    out.location = authorize.toString()
    return out
  }

  async getCallback(req: AuthRequest): Promise<LoginResponse> {
    const url = new URL(req.url, 'http://request')
    const cookie = header(req.headers, 'cookie')
    const authPath = url.pathname.endsWith('callback') ? url.pathname.slice(0, -'callback'.length) : url.pathname
    const [landing, origins] = this.returnScope()

    const stateParam = url.searchParams.get('state') ?? ''
    let stateNext = ''
    const dot = stateParam.lastIndexOf('.')
    if (dot >= 0) {
      const raw = Buffer.from(stateParam.slice(dot + 1), 'base64url').toString('utf8')
      if (returnTo(raw, landing, origins) !== '') stateNext = raw
    }
    const fail = (code: string, description: string, cause: string) =>
      this.loginError(cookie, authPath, stateNext, code, description, cause)

    const refused = url.searchParams.get('error') ?? ''
    if (refused !== '') {
      return fail(refused, url.searchParams.get('error_description') || TEXT_REFUSED, 'the authorize request was answered with an error')
    }
    const code = url.searchParams.get('code') ?? ''
    if (code === '') return fail(ERR_INVALID_REQUEST, TEXT_NO_CODE, 'no code in the callback')

    const stateCookie = cookieValues(cookie, OAUTH_STATE_COOKIE)[0] ?? ''
    if (stateCookie === '' || stateParam === '' || stateParam !== stateCookie) {
      return fail(ERR_INVALID_REQUEST, TEXT_STATE, 'state cookie missing or not equal to the state parameter')
    }
    const verifier = cookieValues(cookie, PKCE_VERIFIER_COOKIE)[0] ?? ''
    if (verifier === '') return fail(ERR_INVALID_REQUEST, TEXT_VERIFIER, 'verifier cookie missing')

    let tokens: ResponseToken
    try {
      tokens = await this.postAuthCode(code, verifier)
    } catch (err) {
      if (err instanceof TokenError && err.status < 500 && err.code !== '' && err.code !== ERR_INVALID_CLIENT) {
        return fail(err.code, err.description || TEXT_EXCHANGE, errorText(err))
      }
      return fail(ERR_SERVER_ERROR, TEXT_PROPHET, errorText(err))
    }

    const out = this.response()
    for (const name of [PKCE_VERIFIER_COOKIE, OAUTH_STATE_COOKIE, LOGIN_RETRY_COOKIE]) {
      out.setCookies.push(...clearCookie(this.config, name))
    }
    out.setCookies.push(writeCookie(this.config, ACCESS_TOKEN_COOKIE, tokens.access_token, tokens.expires_in))
    if (tokens.refresh_token) {
      out.setCookies.push(writeCookie(this.config, REFRESH_TOKEN_COOKIE, tokens.refresh_token, tokens.refresh_expires_in))
    }
    out.setCookies.push(writeCookie(this.config, CSRF_TOKEN_COOKIE, randomBytes(32).toString('base64url'), 86400, false))

    let pageRedirect = this.config.pageRedirect || '/'
    const fromState = returnTo(stateNext, landing, origins)
    if (fromState !== '') pageRedirect = fromState
    const fromCookie = returnTo(cookieValues(cookie, LOGIN_NEXT_COOKIE)[0] ?? '', landing, origins)
    if (fromCookie !== '') pageRedirect = fromCookie
    out.setCookies.push(...clearCookie(this.config, LOGIN_NEXT_COOKIE))
    out.status = 302
    out.location = pageRedirect
    return out
  }

  async getLogout(req: AuthRequest): Promise<LoginResponse> {
    const accessToken = cookieValues(header(req.headers, 'cookie'), ACCESS_TOKEN_COOKIE)[0] ?? ''
    const out = this.response()
    for (const name of [CSRF_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE, ACCESS_TOKEN_COOKIE]) {
      out.setCookies.push(...clearCookie(this.config, name))
    }

    if (accessToken !== '') {
      try {
        const res = await this.fetchImpl(this.prophet('sam/logout'), {
          method: 'GET',
          headers: {
            'SAuth-App-Slug': this.config.appSlug,
            'SAuth-App-Secret': this.config.appSecret,
            Authorization: `Bearer ${accessToken}`
          },
          signal: AbortSignal.timeout(PROPHET_TIMEOUT_MS)
        })
        if (res.status >= 400) this.logger.error(`getLogout: auth server returned ${res.status}`)
      } catch (err) {
        this.logger.error(`getLogout: ${errorText(err)}`)
      }
    }

    const endSession = new URL(this.prophet(`api/app/${this.config.appSlug}/oauth/end_session`))
    if (this.config.pageRedirect !== '') endSession.searchParams.set('post_logout_redirect_uri', this.config.pageRedirect)
    out.status = 302
    out.location = endSession.toString()
    return out
  }

  private response(): LoginResponse {
    return { status: 200, headers: {}, setCookies: [], body: '' }
  }

  private prophet(path: string): string {
    return `${this.config.endpoint.replace(/\/+$/, '')}/${path}`
  }

  private returnScope(): [string, string[]] {
    const landing = this.config.pageRedirect
    const origin = originOf(landing)
    return [landing, origin === '' ? [] : [origin]]
  }

  private refererOf(req: AuthRequest, path: string): string {
    const raw = header(req.headers, 'referer')
    if (raw === '') return ''
    try {
      const referer = new URL(raw)
      if (referer.host.toLowerCase() !== header(req.headers, 'host').toLowerCase()) return ''
      if (referer.pathname === path) return ''
      return referer.pathname + referer.search
    } catch {
      return ''
    }
  }

  private async postAuthCode(code: string, verifier: string): Promise<ResponseToken> {
    const form = new URLSearchParams()
    form.set('grant_type', 'authorization_code')
    form.set('code', code)
    form.set('redirect_uri', this.config.redirectUri)
    form.set('code_verifier', verifier)
    const res = await this.fetchImpl(this.prophet(`api/app/${this.config.appSlug}/oauth/token`), {
      method: 'POST',
      body: form.toString(),
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
        'SAuth-App-Slug': this.config.appSlug,
        'SAuth-App-Secret': this.config.appSecret
      },
      signal: AbortSignal.timeout(PROPHET_TIMEOUT_MS)
    })
    const raw = await res.text()
    if (res.status !== 200) {
      let body: { error?: unknown; error_description?: unknown } = {}
      try {
        body = JSON.parse(raw) as typeof body
      } catch {
        body = {}
      }
      const tokenCode = typeof body.error === 'string' && body.error !== '' ? body.error : res.statusText || String(res.status)
      throw new TokenError(res.status, tokenCode, typeof body.error_description === 'string' ? body.error_description : '')
    }
    return JSON.parse(raw) as ResponseToken
  }

  private loginError(cookie: string, authPath: string, next: string, code: string, description: string, cause: string): LoginResponse {
    this.logger.warn(`getCallback ${code}: ${description}: ${cause}`)
    const out = this.response()
    for (const name of [
      PKCE_VERIFIER_COOKIE,
      OAUTH_STATE_COOKIE,
      CLI_TARGET_COOKIE,
      LOGIN_NEXT_COOKIE,
      CSRF_TOKEN_COOKIE,
      REFRESH_TOKEN_COOKIE,
      ACCESS_TOKEN_COOKIE
    ]) {
      out.setCookies.push(...clearCookie(this.config, name))
    }
    out.headers['Cache-Control'] = 'no-store'
    out.headers.Pragma = 'no-cache'

    const retries = Number.parseInt(cookieValues(cookie, LOGIN_RETRY_COOKIE)[0] ?? '', 10) || 0
    if (retries > 0) {
      out.headers['Content-Type'] = 'text/html; charset=UTF-8'
      out.headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'"
      out.headers['X-Frame-Options'] = 'DENY'
      out.headers['Referrer-Policy'] = 'no-referrer'
      out.status = 400
      out.body = LOGIN_ERROR_PAGE.replaceAll('{{.App}}', () => escapeHTML(this.config.appSlug))
        .replaceAll('{{.Description}}', () => escapeHTML(`${description} ${TEXT_RETRY_EXHAUSTED}`))
        .replaceAll('{{.Error}}', () => escapeHTML(code))
        .replaceAll('{{.Logout}}', () => escapeHTML(`${authPath}logout`))
      return out
    }
    out.setCookies.push(writeCookie(this.config, LOGIN_RETRY_COOKIE, String(retries + 1), LOGIN_RETRY_WINDOW))

    const params = new URLSearchParams()
    params.set('prompt', 'login')
    params.set('error', code)
    params.set('error_description', description)
    if (next !== '') params.set('next', next)
    out.status = 307
    out.location = `${authPath}login?${params.toString()}`
    return out
  }
}

export function sendLogin(res: ServerResponse, response: LoginResponse): void {
  for (const [name, value] of Object.entries(response.headers)) res.setHeader(name, value)
  if (response.setCookies.length > 0) res.setHeader('Set-Cookie', response.setCookies)
  if (response.location) res.setHeader('Location', response.location)
  res.statusCode = response.status
  res.end(response.body)
}
