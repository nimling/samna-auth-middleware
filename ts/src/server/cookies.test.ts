import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.js'
import { clearCookie, cookieScope, cookieValues, serializeCookie, writeCookie } from './cookies.js'

describe('cookies', () => {
  it('collects every cookie of a name, decoded, skipping empty ones', () => {
    expect(cookieValues('a=1; sauth_x=one; sauth_x=; sauth_x=t%20wo', 'sauth_x')).toEqual(['one', 't wo'])
    expect(cookieValues(undefined, 'a')).toEqual([])
  })

  it('serializes the attributes', () => {
    expect(serializeCookie({ name: 'a', value: 'b c', path: '/', maxAge: 5, httpOnly: true, secure: true, sameSite: 'Lax', domain: 'x.io' })).toBe(
      'a=b%20c; Domain=x.io; Path=/; Max-Age=5; HttpOnly; Secure; SameSite=Lax'
    )
  })

  it('is secure when a domain resolves, and always for SameSite none', () => {
    const c = loadConfig({ SAUTH_REDIRECT_URI: 'https://app.example.com/api/auth/cb' })
    expect(cookieScope(c)).toEqual({ domain: 'app.example.com', secure: true, sameSite: 'Lax' })
    expect(cookieScope(loadConfig({}))).toEqual({ domain: '', secure: false, sameSite: 'Lax' })
    expect(cookieScope(loadConfig({ SAUTH_COOKIE_SAMESITE: 'none' })).secure).toBe(true)
    expect(cookieScope(loadConfig({ SAUTH_REDIRECT_URI: 'https://a.io/x', SAUTH_COOKIE_SECURE: 'false' })).secure).toBe(false)
  })

  it('writes and clears across the configured and the redirect domain', () => {
    const c = loadConfig({ SAUTH_REDIRECT_URI: 'https://app.example.com/x', SAUTH_COOKIE_DOMAIN: 'example.com' })
    expect(writeCookie(c, 'sauth_access_token', 'v', 60)).toContain('Domain=example.com')
    const cleared = clearCookie(c, 'sauth_access_token')
    expect(cleared).toHaveLength(2)
    expect(cleared[0]).toContain('Max-Age=-1')
    expect(cleared[1]).toContain('Domain=app.example.com')
  })
})
