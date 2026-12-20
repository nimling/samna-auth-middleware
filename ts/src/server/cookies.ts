import { type Config, cookieDomainFromURI } from './config.js'

export interface CookieOptions {
  name: string
  value: string
  path?: string
  maxAge?: number
  expires?: Date
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Lax' | 'Strict' | 'None'
  domain?: string
}

export function serializeCookie(c: CookieOptions): string {
  const parts = [`${c.name}=${encodeURIComponent(c.value)}`]
  if (c.domain) parts.push(`Domain=${c.domain}`)
  parts.push(`Path=${c.path ?? '/'}`)
  if (c.expires) parts.push(`Expires=${c.expires.toUTCString()}`)
  if (c.maxAge !== undefined) parts.push(`Max-Age=${Math.trunc(c.maxAge)}`)
  if (c.httpOnly) parts.push('HttpOnly')
  if (c.secure) parts.push('Secure')
  if (c.sameSite) parts.push(`SameSite=${c.sameSite}`)
  return parts.join('; ')
}

export function cookieValues(header: string | undefined, name: string): string[] {
  const values: string[] = []
  if (!header) return values
  for (const part of header.split(';')) {
    const trimmed = part.trim()
    const eq = trimmed.indexOf('=')
    if (eq < 0 || trimmed.slice(0, eq) !== name) continue
    const raw = trimmed.slice(eq + 1)
    let value = raw
    try {
      value = decodeURIComponent(raw)
    } catch {
      value = raw
    }
    if (value !== '') values.push(value)
  }
  return values
}

function sameSiteOf(config: Config): 'Lax' | 'Strict' | 'None' {
  switch (config.cookieSameSite.toLowerCase()) {
    case 'none':
      return 'None'
    case 'strict':
      return 'Strict'
    default:
      return 'Lax'
  }
}

export interface CookieScope {
  domain: string
  secure: boolean
  sameSite: 'Lax' | 'Strict' | 'None'
}

export function cookieScope(config: Config): CookieScope {
  let domain = config.cookieDomain
  if (domain === '') domain = cookieDomainFromURI(config.redirectUri)
  let secure = domain !== ''
  if (config.cookieSecure !== '') secure = config.cookieSecure === 'true'
  const sameSite = sameSiteOf(config)
  if (sameSite === 'None') secure = true
  return { domain, secure, sameSite }
}

export function writeCookie(config: Config, name: string, value: string, maxAge: number, httpOnly = true): string {
  const scope = cookieScope(config)
  return serializeCookie({ name, value, path: '/', maxAge, httpOnly, secure: scope.secure, sameSite: scope.sameSite, domain: scope.domain || undefined })
}

export function clearCookie(config: Config, name: string): string[] {
  const scope = cookieScope(config)
  const domains = [scope.domain]
  const redirect = cookieDomainFromURI(config.redirectUri)
  if (redirect !== '' && redirect !== scope.domain) domains.push(redirect)
  return domains.map((domain) =>
    serializeCookie({ name, value: '', path: '/', maxAge: -1, httpOnly: true, secure: scope.secure, sameSite: scope.sameSite, domain: domain || undefined })
  )
}
