import { createLocalJWKSet, decodeJwt, errors as joseErrors, jwtVerify } from 'jose'

export interface Jwks {
  keys: unknown[]
}

export interface ResponseToken {
  access_token: string
  refresh_token: string
  expires_in: number
  refresh_expires_in: number
  token_type: string
}

export class TokenExpired extends Error {
  constructor() {
    super('Token is expired')
    this.name = 'TokenExpired'
  }
}

export class TokenRefused extends Error {
  constructor(readonly status: number) {
    super(`auth server returned status ${status}`)
    this.name = 'TokenRefused'
  }
}

const JWKS_TTL_MS = 10 * 60 * 1000
const JWKS_TIMEOUT_MS = 3000
const jwksCache = new Map<string, { keys: Jwks; fetchedAt: number }>()

export async function getJWKS(jwksUri: string, fetchImpl: typeof fetch = fetch): Promise<Jwks> {
  const cached = jwksCache.get(jwksUri)
  if (cached && Date.now() - cached.fetchedAt < JWKS_TTL_MS) return cached.keys
  const res = await fetchImpl(jwksUri, { signal: AbortSignal.timeout(JWKS_TIMEOUT_MS) })
  if (!res.ok) throw new Error(`JWKS fetch failed: ${res.status}`)
  const keys = (await res.json()) as Jwks
  jwksCache.set(jwksUri, { keys, fetchedAt: Date.now() })
  return keys
}

export function clearJWKSCache(): void {
  jwksCache.clear()
}

export async function validateToken(token: string, issuer: string, audience: string, jwks: Jwks): Promise<{ id: string }> {
  try {
    const { payload } = await jwtVerify(token, createLocalJWKSet(jwks as never), { issuer, audience })
    if (!payload.sub) throw new Error('claims subject is missing')
    return { id: payload.sub }
  } catch (err) {
    if (err instanceof joseErrors.JWTExpired) throw new TokenExpired()
    throw err
  }
}

export function isKeyMissing(err: unknown): boolean {
  return err instanceof joseErrors.JWKSNoMatchingKey
}

export function claimsFromTokenUnsafe(token: string): { id: string } {
  const payload = decodeJwt(token)
  if (!payload.sub) throw new Error('parse user id: subject missing')
  return { id: payload.sub }
}

export function confirmationOf(token: string): { jkt?: string; 'x5t#S256'?: string } | undefined {
  return decodeJwt(token).cnf as { jkt?: string; 'x5t#S256'?: string } | undefined
}

export async function postRefreshToken(
  tokenUrl: string,
  slug: string,
  secret: string,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<ResponseToken> {
  const form = new URLSearchParams()
  form.set('grant_type', 'refresh_token')
  form.set('refresh_token', refreshToken)
  const res = await fetchImpl(tokenUrl, {
    method: 'POST',
    body: form.toString(),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
      'SAuth-App-Slug': slug,
      'SAuth-App-Secret': secret
    },
    signal: AbortSignal.timeout(JWKS_TIMEOUT_MS)
  })
  if (!res.ok) throw new TokenRefused(res.status)
  return (await res.json()) as ResponseToken
}
