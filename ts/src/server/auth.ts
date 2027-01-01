import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { decodeJwt } from 'jose'
import {
  ACCESS_READ,
  ACCESS_TOKEN_COOKIE,
  CODE_COOKIE,
  CODE_HEADER,
  CODE_PARAM,
  CSRF_TOKEN_COOKIE,
  CSRF_TOKEN_HEADER,
  OBJECT_TYPE_ORGANIZATION,
  REFRESH_TOKEN_COOKIE,
  USER_EXTERNAL_HEADER,
  USER_TOKEN_HEADER
} from './constants.js'
import { hasAccess } from './access.js'
import type { ProphetClient } from './client.js'
import { acceptsCode, getCodeAccess, getCodeHash, getPublicClaims, redeemCode } from './code.js'
import { cookieValues, clearCookie, writeCookie } from './cookies.js'
import {
  type Config,
  type DebugClient,
  debugMode,
  parseDebugClients,
  parseDebugUserId
} from './config.js'
import type { Ctx, Db, Row } from './db.js'
import { errorText, isKind } from './errors.js'
import { RequestSeq } from './cursor.js'
import type { Oidc } from './oidc.js'
import {
  TokenExpired,
  TokenRefused,
  claimsFromTokenUnsafe,
  clearJWKSCache,
  confirmationOf,
  getJWKS,
  isKeyMissing,
  postRefreshToken,
  validateToken
} from './token.js'
import { countRate, trustedProxy, rateSettings } from './ratelimit.js'
import { ANONYMOUS_USER_ID, isUUID } from './uuid.js'

export const SEQ_TIMEOUT_MS = 10000
const CODE_INVITE_MAX_AGE = 600
const RATE_CHECK_TIMEOUT_MS = 5000

export type Headers = Record<string, string | string[] | undefined>

export interface AuthRequest {
  method: string
  url: string
  headers: Headers
  remoteAddress?: string
}

export type AuthSource = 'bearer' | 'cookie' | 'client' | 'anonymous' | 'debug'

export interface AuthOk {
  ok: true
  userId: string
  source: AuthSource
  accessToken?: string
  anonymous: boolean
  ctx: Ctx
  url: string
  headers: Record<string, string>
  setCookies: string[]
}

export interface AuthRefused {
  ok: false
  status: number
  body: string
  headers: Record<string, string>
  setCookies: string[]
  location?: string
}

export type AuthResult = AuthOk | AuthRefused

type FailureCode =
  | 'token_expired'
  | 'unauthorized'
  | 'forbidden'
  | 'credential_missing'
  | 'user_token_not_recognized'
  | 'user_external_not_recognized'

const failureText: Record<FailureCode, string> = {
  token_expired: 'Token is expired',
  unauthorized: 'Unauthorized',
  forbidden: 'Forbidden',
  credential_missing: 'Credential missing',
  user_token_not_recognized: 'User token not recognized',
  user_external_not_recognized: 'User external id not recognized'
}

export class AuthFailure extends Error {
  constructor(
    readonly code: FailureCode,
    detail?: string
  ) {
    super(detail ? `${failureText[code]}: ${detail}` : failureText[code])
    this.name = 'AuthFailure'
  }
}

export interface AuthOptions {
  clientSlug?: string
  clientSecret?: string
  redirectUri?: string
  seqTimeoutMs?: number
  trustProxyHeaders?: boolean
}

type Verified = { id: string }

function header(headers: Headers, name: string): string {
  const value = headers[name.toLowerCase()]
  return Array.isArray(value) ? (value[0] ?? '') : (value ?? '')
}

interface Pending {
  userId: string | null
  source: AuthSource
  accessToken?: string
  headers: Record<string, string>
  setCookies: string[]
  url: string
  codeHash?: string
}

export class Authenticator {
  private oidc: Oidc | null = null
  private readonly verifiedSecrets = new Map<string, { digest: Buffer; hash: string }>()
  private readonly debugUser: string | null
  private readonly debugClients: DebugClient[]
  private readonly mode
  private readonly slug: string
  private readonly seqTimeoutMs: number
  private readonly trustProxy: boolean

  constructor(
    readonly db: Db,
    readonly client: ProphetClient,
    readonly config: Config,
    options: AuthOptions = {}
  ) {
    this.mode = debugMode(config)
    this.debugUser = parseDebugUserId(config)
    this.debugClients = parseDebugClients(config)
    this.slug = options.clientSlug || config.appSlug
    this.seqTimeoutMs = options.seqTimeoutMs && options.seqTimeoutMs > 0 ? options.seqTimeoutMs : SEQ_TIMEOUT_MS
    this.trustProxy = options.trustProxyHeaders ?? true
  }

  setOidc(oidc: Oidc | null): void {
    this.oidc = oidc
  }

  get authDisabled(): boolean {
    return this.mode === 'none' && this.oidc === null
  }

  async authenticate(req: AuthRequest): Promise<AuthResult> {
    const pending: Pending = { userId: null, source: 'anonymous', headers: {}, setCookies: [], url: req.url }
    try {
      return await this.run(req, pending)
    } catch (err) {
      return this.refuse(req, pending, err)
    }
  }

  private async run(req: AuthRequest, pending: Pending): Promise<AuthResult> {
    if (this.mode === 'user') {
      pending.userId = this.debugUser
      pending.source = 'debug'
      await this.forwardUserToken(req, pending)
      await this.forwardUserExternal(req, pending)
      const code = this.readCode(req, pending)
      if (code.value !== '') return this.serveCode(req, pending, code.value, code.source)
      return this.proceed(pending, false)
    }
    if (this.mode === 'clients') {
      try {
        this.authenticateDebugClient(req, pending)
      } catch (err) {
        if (err instanceof AuthFailure && err.code === 'credential_missing') {
          const code = this.readCode(req, pending)
          return this.serveAnonymous(req, pending, code.value, code.source)
        }
        throw err
      }
      await this.forwardUserToken(req, pending)
      await this.forwardUserExternal(req, pending)
      const code = this.readCode(req, pending)
      if (code.value !== '') return this.serveCode(req, pending, code.value, code.source)
      return this.proceed(pending, false)
    }
    if (this.authDisabled) {
      return { ok: false, status: 503, body: 'Auth service unavailable', headers: {}, setCookies: [] }
    }
    const authenticated = await this.authenticateRequest(req, pending)
    const code = this.readCode(req, pending)
    if (authenticated) {
      if (code.value !== '') return this.serveCode(req, pending, code.value, code.source)
      return this.proceed(pending, false)
    }
    return this.serveAnonymous(req, pending, code.value, code.source)
  }

  private proceed(pending: Pending, anonymous: boolean): AuthOk {
    const ctx: Ctx = { codeHash: pending.codeHash }
    if (this.db.routeToProphet) ctx.seq = new RequestSeq(this.seqTimeoutMs)
    return {
      ok: true,
      userId: pending.userId!,
      source: pending.source,
      accessToken: pending.accessToken,
      anonymous,
      ctx,
      url: pending.url,
      headers: pending.headers,
      setCookies: pending.setCookies
    }
  }

  private async authenticateRequest(req: AuthRequest, pending: Pending): Promise<boolean> {
    try {
      await this.authenticateBearer(req, pending)
      return true
    } catch (err) {
      if (!(err instanceof AuthFailure && err.code === 'credential_missing')) throw err
    }
    try {
      await this.authenticateCookie(req, pending)
      return true
    } catch (err) {
      if (!(err instanceof AuthFailure && err.code === 'credential_missing')) throw err
    }
    try {
      await this.authenticateClient(req, pending)
    } catch (err) {
      if (err instanceof AuthFailure && err.code === 'credential_missing') return false
      throw err
    }
    await this.forwardUserToken(req, pending)
    await this.forwardUserExternal(req, pending)
    return true
  }

  private async authenticateBearer(req: AuthRequest, pending: Pending): Promise<void> {
    const authorization = header(req.headers, 'authorization')
    if (!authorization.startsWith('Bearer ')) throw new AuthFailure('credential_missing')
    const token = authorization.slice('Bearer '.length)
    let user: Verified
    try {
      user = await this.validate(token)
    } catch (err) {
      this.db.logger.error(`Failed to validate the bearer access_token: ${errorText(err)}`)
      throw err instanceof AuthFailure ? err : new AuthFailure('unauthorized', `validate bearer token: ${errorText(err)}`)
    }
    pending.userId = user.id
    pending.source = 'bearer'
    pending.accessToken = token
  }

  async validate(token: string): Promise<Verified> {
    const oidc = this.oidc
    if (!oidc) throw new AuthFailure('unauthorized', 'no issuer resolved')
    const cnf = confirmationOf(token)
    if (cnf && (cnf.jkt || cnf['x5t#S256'])) {
      throw new Error('a token bound to a dpop or mtls key is not supported by the TypeScript disciple')
    }
    const verify = async () => validateToken(token, oidc.issuer, this.slug, await getJWKS(oidc.jwksUri))
    let verified: Verified
    try {
      try {
        verified = await verify()
      } catch (err) {
        if (!isKeyMissing(err)) throw err
        clearJWKSCache()
        verified = await verify()
      }
    } catch (err) {
      if (err instanceof TokenExpired) throw new AuthFailure('token_expired')
      throw err
    }
    if (!isUUID(verified.id)) throw new Error('claims subject is not a valid UUID')
    return { id: verified.id.toLowerCase() }
  }

  private async authenticateCookie(req: AuthRequest, pending: Pending): Promise<void> {
    const cookie = header(req.headers, 'cookie')
    const accessValues = cookieValues(cookie, ACCESS_TOKEN_COOKIE)
    const refreshValues = cookieValues(cookie, REFRESH_TOKEN_COOKIE)
    if (accessValues.length === 0 && refreshValues.length === 0) throw new AuthFailure('credential_missing')
    this.enforceCSRF(req)
    let accessErr: unknown
    for (const value of accessValues) {
      try {
        const user = await this.validate(value)
        pending.userId = user.id
        pending.source = 'cookie'
        pending.accessToken = value
        return
      } catch (err) {
        accessErr = err
      }
    }
    const expired = accessErr instanceof AuthFailure && accessErr.code === 'token_expired'
    if (accessErr && !expired && refreshValues.length === 0) {
      this.db.logger.error(`Failed to validate the cookie access_token: ${errorText(accessErr)}`)
      this.clearSession(pending)
      throw new AuthFailure('credential_missing')
    }
    const oidc = this.oidc
    if (!oidc) throw new AuthFailure('unauthorized', 'no issuer resolved')
    let tokens
    let refreshErr: unknown
    for (const value of refreshValues) {
      try {
        tokens = await postRefreshToken(oidc.tokenUrl, this.slug, this.config.appSecret, value)
        break
      } catch (err) {
        refreshErr = err
      }
    }
    if (!tokens) {
      this.db.logger.warn(`Failed to refresh tokens: ${errorText(refreshErr)}`)
      if (refreshErr instanceof TokenRefused && refreshErr.status === 401) {
        this.clearSession(pending)
        throw new AuthFailure('credential_missing')
      }
      throw new AuthFailure('unauthorized', `refresh failed: ${errorText(refreshErr)}`)
    }
    const claims = claimsFromTokenUnsafe(tokens.access_token)
    pending.setCookies.push(writeCookie(this.config, ACCESS_TOKEN_COOKIE, tokens.access_token, tokens.expires_in))
    if (tokens.refresh_token) {
      pending.setCookies.push(writeCookie(this.config, REFRESH_TOKEN_COOKIE, tokens.refresh_token, tokens.refresh_expires_in))
    }
    const held = cookieValues(cookie, CSRF_TOKEN_COOKIE)[0]
    pending.setCookies.push(writeCookie(this.config, CSRF_TOKEN_COOKIE, held ?? randomBytes(32).toString('base64url'), 86400, false))
    pending.userId = claims.id
    pending.source = 'cookie'
    pending.accessToken = tokens.access_token
  }

  private clearSession(pending: Pending): void {
    for (const name of [ACCESS_TOKEN_COOKIE, REFRESH_TOKEN_COOKIE, CSRF_TOKEN_COOKIE]) {
      pending.setCookies.push(...clearCookie(this.config, name))
    }
  }

  private enforceCSRF(req: AuthRequest): void {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return
    const values = cookieValues(header(req.headers, 'cookie'), CSRF_TOKEN_COOKIE)
    if (values.length === 0) throw new AuthFailure('forbidden', 'csrf cookie missing')
    const presented = header(req.headers, CSRF_TOKEN_HEADER)
    if (presented === '' || !values.includes(presented)) throw new AuthFailure('forbidden', 'csrf token mismatch')
  }

  private readClientCredentials(req: AuthRequest): { id: string; secret: string } {
    const authorization = header(req.headers, 'authorization')
    if (authorization.startsWith('Basic ')) {
      const payload = Buffer.from(authorization.slice('Basic '.length), 'base64').toString()
      const colon = payload.indexOf(':')
      if (colon >= 0) return { id: payload.slice(0, colon), secret: payload.slice(colon + 1) }
    }
    const query = new URL(req.url, 'http://localhost').searchParams
    return { id: query.get('client_id') ?? '', secret: query.get('client_secret') ?? '' }
  }

  private authenticateDebugClient(req: AuthRequest, pending: Pending): void {
    const { id, secret } = this.readClientCredentials(req)
    if (id === '' || secret === '') throw new AuthFailure('credential_missing')
    for (const dc of this.debugClients) {
      if (dc.status && dc.status !== 'active') continue
      if (dc.expires_at && Date.now() > new Date(dc.expires_at).getTime()) continue
      if (id === dc.client_id && secret === dc.client_secret) {
        pending.userId = dc.client_id.toLowerCase()
        pending.source = 'client'
        return
      }
    }
    throw new AuthFailure('unauthorized', 'debug client basic auth mismatch')
  }

  private async authenticateClient(req: AuthRequest, pending: Pending): Promise<void> {
    const { id, secret } = this.readClientCredentials(req)
    if (id === '' || secret === '') throw new AuthFailure('credential_missing')
    if (!isUUID(id)) throw new AuthFailure('unauthorized', 'parse client_id')
    const row = await this.db
      .read<Row>(
        `SELECT client_id, secret_hash FROM claimius.samna_client
          WHERE client_id = $1::uuid AND sa_deleted_at IS NULL AND status = 'active' AND (expires_at IS NULL OR expires_at > now())`,
        [id]
      )
      .then((rows) => rows[0])
      .catch((err) => {
        throw new AuthFailure('unauthorized', `lookup client: ${errorText(err)}`)
      })
    if (!row) throw new AuthFailure('unauthorized', 'lookup client: no active client')
    if (!(await this.verifyClientSecret(row.client_id, row.secret_hash, secret))) {
      throw new AuthFailure('unauthorized', 'verify client_secret')
    }
    pending.userId = String(row.client_id).toLowerCase()
    pending.source = 'client'
  }

  private async verifyClientSecret(clientId: string, secretHash: string, secret: string): Promise<boolean> {
    const digest = createHash('sha256').update(secret).digest()
    const known = this.verifiedSecrets.get(clientId)
    if (known && known.hash === secretHash && timingSafeEqual(known.digest, digest)) return true
    const bcrypt = await import('bcryptjs')
    if (!(await bcrypt.compare(secret, secretHash))) return false
    this.verifiedSecrets.set(clientId, { digest, hash: secretHash })
    return true
  }

  private async forwardUserToken(req: AuthRequest, pending: Pending): Promise<void> {
    const token = header(req.headers, USER_TOKEN_HEADER)
    if (token === '') return
    let resolved: { userId: string; ownerId: string } | null
    try {
      resolved = await this.validateForwardedToken(token)
    } catch (err) {
      throw new AuthFailure('user_token_not_recognized', `validate forwarded user token: ${errorText(err)}`)
    }
    if (!resolved) throw new AuthFailure('user_token_not_recognized')
    const clientId = pending.userId ?? ''
    if (!resolved.ownerId || !(await hasAccess(this.db, clientId, resolved.ownerId, OBJECT_TYPE_ORGANIZATION, ACCESS_READ))) {
      throw new AuthFailure('user_token_not_recognized')
    }
    pending.userId = resolved.userId
  }

  private async validateForwardedToken(token: string): Promise<{ userId: string; ownerId: string } | null> {
    if (debugMode(this.config) === 'none') {
      const user = await this.client.post<{ user_id?: string; owner_id?: string }>('user/token/validate', { token })
      if (!user?.owner_id) throw new Error('token validation carried no owner')
      return user.user_id ? { userId: user.user_id, ownerId: user.owner_id } : null
    }
    const claims = decodeJwt(token)
    const row = await this.db.one<Row>(
      `SELECT t.user_id, t.sa_owner_id FROM claimius.user_identity t
        WHERE t.sa_deleted_at IS NULL AND t.external_id = ($1::jsonb ->> t.id_claim)
        ORDER BY t.sa_created_at DESC LIMIT 1`,
      [JSON.stringify(claims)]
    )
    return row ? { userId: row.user_id, ownerId: row.sa_owner_id } : null
  }

  private async forwardUserExternal(req: AuthRequest, pending: Pending): Promise<void> {
    const externalId = header(req.headers, USER_EXTERNAL_HEADER)
    if (externalId === '') return
    if (header(req.headers, USER_TOKEN_HEADER) !== '') throw new AuthFailure('forbidden')
    const callerId = pending.userId ?? ''
    let userId: string | null
    try {
      userId = await this.resolveExternalUser(callerId, externalId)
    } catch (err) {
      throw new AuthFailure('user_external_not_recognized', `resolve external user id: ${errorText(err)}`)
    }
    if (!userId) throw new AuthFailure('user_external_not_recognized')
    pending.userId = userId
  }

  private async resolveExternalUser(callerId: string, externalId: string): Promise<string | null> {
    if (this.db.routeToProphet) {
      let user: { user_id?: string; owner_id?: string }
      try {
        user = await this.client.post('user/token/validate', { external_id: externalId })
      } catch (err) {
        if (isKind(err, 'unauthorized')) return null
        throw err
      }
      if (!user?.owner_id || !callerId || !(await hasAccess(this.db, callerId, user.owner_id, OBJECT_TYPE_ORGANIZATION, ACCESS_READ))) {
        return null
      }
      return user.user_id ?? null
    }
    const row = await this.db.one<Row>(
      `SELECT t.user_id, t.sa_owner_id FROM claimius.user_identity t
        WHERE t.type = 'external' AND t.external_id = $1 AND t.sa_deleted_at IS NULL
        ORDER BY t.sa_created_at DESC LIMIT 1`,
      [externalId]
    )
    if (!row || !callerId || !(await hasAccess(this.db, callerId, row.sa_owner_id, OBJECT_TYPE_ORGANIZATION, ACCESS_READ))) return null
    return row.user_id
  }

  private readCode(req: AuthRequest, pending: Pending): { value: string; source: CodeSource } {
    const url = new URL(pending.url, 'http://localhost')
    if (url.searchParams.has(CODE_PARAM)) {
      const value = url.searchParams.get(CODE_PARAM) ?? ''
      url.searchParams.delete(CODE_PARAM)
      pending.url = `${url.pathname}${url.search}`
      if (value !== '') return { value, source: 'query' }
    }
    const fromHeader = header(req.headers, CODE_HEADER)
    if (fromHeader !== '') return { value: fromHeader, source: 'header' }
    const cookie = cookieValues(header(req.headers, 'cookie'), CODE_COOKIE)[0]
    if (cookie) return { value: cookie, source: 'cookie' }
    return { value: '', source: 'none' }
  }

  private isNavigation(req: AuthRequest): boolean {
    return header(req.headers, 'sec-fetch-mode') === 'navigate' || header(req.headers, 'accept').includes('text/html')
  }

  private isNavigationGet(req: AuthRequest): boolean {
    return req.method === 'GET' && this.isNavigation(req)
  }

  private loginPath(): string {
    const redirect = this.config.redirectUri
    try {
      const path = new URL(redirect).pathname
      if (path === '') return ''
      const dir = path.slice(0, path.lastIndexOf('/')) || '/'
      return `${dir === '/' ? '' : dir}/login`
    } catch {
      return ''
    }
  }

  private codeCookie(pending: Pending, value: string, maxAge: number, expires?: Date): void {
    let age = maxAge
    if (expires) {
      age = Math.trunc((expires.getTime() - Date.now()) / 1000)
      if (age <= 0) age = -1
    }
    pending.setCookies.push(
      `${CODE_COOKIE}=${encodeURIComponent(value)}; Path=/; Max-Age=${age}; HttpOnly; Secure; SameSite=Lax${expires ? `; Expires=${expires.toUTCString()}` : ''}`
    )
  }

  private stripped(pending: Pending): AuthRefused {
    return { ok: false, status: 303, body: '', headers: {}, setCookies: pending.setCookies, location: `/${pending.url.replace(/^[/\\]+/, '')}` }
  }

  private async rateLimited(req: AuthRequest, pending: Pending, feature: string): Promise<AuthRefused | null> {
    const actor = pending.userId ?? ANONYMOUS_USER_ID
    const address = this.clientAddress(req)
    const signal = AbortSignal.timeout(RATE_CHECK_TIMEOUT_MS)
    let result
    try {
      result = await Promise.race([
        countRate(this.db, actor, address, feature, rateSettings(this.config)),
        new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('rate check timed out')), { once: true }))
      ])
    } catch (err) {
      this.db.logger.error(`check rate limit: ${errorText(err)}`)
      return { ok: false, status: 503, body: 'Service Unavailable', headers: { 'Retry-After': '1' }, setCookies: pending.setCookies }
    }
    pending.headers['X-RateLimit-Limit'] = String(result.limit)
    pending.headers['X-RateLimit-Remaining'] = String(result.remaining)
    pending.headers['X-RateLimit-Reset'] = String(Math.trunc(result.resetAfter))
    if (result.allowed) return null
    return {
      ok: false,
      status: 429,
      body: 'Too Many Requests',
      headers: { ...pending.headers, 'Retry-After': String(Math.ceil(result.retryAfter)) },
      setCookies: pending.setCookies
    }
  }

  clientAddress(req: AuthRequest): string {
    const remote = req.remoteAddress ?? ''
    if (!this.trustProxy || !trustedProxy(remote)) return remote
    const hops = header(req.headers, 'x-forwarded-for').split(',').map((hop) => hop.trim()).filter((hop) => hop !== '')
    return [...hops].reverse().find((hop) => !trustedProxy(hop)) ?? hops[0] ?? remote
  }

  private async serveCode(req: AuthRequest, pending: Pending, value: string, source: CodeSource): Promise<AuthResult> {
    pending.headers['Referrer-Policy'] = 'no-referrer'
    const ctx: Ctx = {}
    const hash = getCodeHash(value)
    let publicClaims
    try {
      publicClaims = await getPublicClaims(this.db, ctx)
    } catch (err) {
      return this.serviceUnavailable(pending, 'load public claims', err)
    }
    if (publicClaims.find(hash)) {
      if (source === 'query' && this.isNavigationGet(req)) return this.stripped(pending)
      return this.proceed(pending, false)
    }
    if (source !== 'cookie') {
      const limited = await this.rateLimited(req, pending, 'code')
      if (limited) return limited
    }
    try {
      await getCodeAccess(this.db, value, ctx)
    } catch (err) {
      if (isKind(err, 'code_invalid')) {
        if (source === 'cookie') {
          pending.setCookies.push(this.clearCodeCookie())
          return this.proceed(pending, false)
        }
        return this.refusedCode(pending)
      }
      return this.serviceUnavailable(pending, 'resolve access code', err)
    }
    try {
      await redeemCode(this.db, this.client, value, pending.userId!, ctx)
    } catch (err) {
      if (source === 'cookie') pending.setCookies.push(this.clearCodeCookie())
      if (isKind(err, 'code_invalid')) return this.refusedCode(pending)
      return this.serviceUnavailable(pending, 'redeem access code', err)
    }
    if (source === 'cookie') pending.setCookies.push(this.clearCodeCookie())
    if (source === 'query' && this.isNavigationGet(req)) return this.stripped(pending)
    return this.proceed(pending, false)
  }

  private clearCodeCookie(): string {
    return `${CODE_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`
  }

  private refusedCode(pending: Pending): AuthRefused {
    return { ok: false, status: 401, body: 'Unauthorized', headers: pending.headers, setCookies: pending.setCookies }
  }

  private async serveAnonymous(req: AuthRequest, pending: Pending, value: string, source: CodeSource): Promise<AuthResult> {
    pending.userId = ANONYMOUS_USER_ID
    pending.source = 'anonymous'
    const limited = await this.rateLimited(req, pending, 'anonymous')
    if (limited) return limited
    const ctx: Ctx = {}
    let publicClaims
    try {
      publicClaims = await getPublicClaims(this.db, ctx)
    } catch (err) {
      return this.serviceUnavailable(pending, 'load public claims', err)
    }
    if (value !== '') {
      pending.headers['Referrer-Policy'] = 'no-referrer'
      const hash = getCodeHash(value)
      const claim = publicClaims.find(hash)
      if (claim && acceptsCode(claim, hash, { query: source === 'query', header: source === 'header', cookie: source === 'cookie' })) {
        pending.codeHash = hash
        if (source === 'query' && claim.samk?.cookie && this.isNavigationGet(req)) {
          this.codeCookie(pending, value, 0, claim.endsAt ?? undefined)
          return this.stripped(pending)
        }
      } else if (claim) {
        if (source !== 'cookie') return this.refusedCode(pending)
        pending.setCookies.push(this.clearCodeCookie())
      } else {
        try {
          await getCodeAccess(this.db, value, ctx)
          return this.serveInviteLogin(req, pending, value)
        } catch (err) {
          if (!isKind(err, 'code_invalid')) return this.serviceUnavailable(pending, 'resolve access code', err)
          if (source !== 'cookie') return this.refusedCode(pending)
          pending.setCookies.push(this.clearCodeCookie())
        }
      }
    }
    if (publicClaims.length === 0) return this.unauthenticated(req, pending)
    return this.proceed(pending, true)
  }

  private serveInviteLogin(req: AuthRequest, pending: Pending, value: string): AuthRefused {
    const login = this.loginPath()
    if (login === '' || !this.isNavigationGet(req)) return this.refusedCode(pending)
    this.codeCookie(pending, value, CODE_INVITE_MAX_AGE)
    return {
      ok: false,
      status: 303,
      body: '',
      headers: pending.headers,
      setCookies: pending.setCookies,
      location: `${login}?next=${encodeURIComponent(pending.url)}`
    }
  }

  private serviceUnavailable(pending: Pending, what: string, err: unknown): AuthRefused {
    this.db.logger.error(`${what}: ${errorText(err)}`)
    return { ok: false, status: 503, body: 'Service Unavailable', headers: pending.headers, setCookies: pending.setCookies }
  }

  private unauthenticated(req: AuthRequest, pending: Pending): AuthRefused {
    const login = this.loginPath()
    if (login !== '' && this.isNavigation(req)) {
      return { ok: false, status: 302, body: '', headers: pending.headers, setCookies: pending.setCookies, location: login }
    }
    return { ok: false, status: 401, body: 'Unauthorized', headers: pending.headers, setCookies: pending.setCookies }
  }

  private refuse(req: AuthRequest, pending: Pending, err: unknown): AuthRefused {
    const base = { headers: pending.headers, setCookies: pending.setCookies }
    if (err instanceof AuthFailure) {
      switch (err.code) {
        case 'user_token_not_recognized':
          return { ok: false, status: 404, body: failureText.user_token_not_recognized, ...base }
        case 'user_external_not_recognized':
          return { ok: false, status: 404, body: failureText.user_external_not_recognized, ...base }
        case 'forbidden':
          return { ok: false, status: 403, body: '', ...base }
        case 'unauthorized':
        case 'token_expired':
        case 'credential_missing':
          return this.unauthenticated(req, pending)
      }
    }
    if (isKind(err, 'no_access')) return { ok: false, status: 403, body: '', ...base }
    this.db.logger.error(`auth error: ${errorText(err)}`)
    return { ok: false, status: 500, body: 'Internal Server Error', ...base }
  }
}

type CodeSource = 'none' | 'query' | 'header' | 'cookie'
