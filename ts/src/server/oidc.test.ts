import { afterEach, describe, expect, it, vi } from 'vitest'
import { loadConfig } from './config.js'
import { resolveOidc } from './oidc.js'
import { silent } from './testkit.js'

afterEach(() => vi.unstubAllGlobals())

const config = loadConfig({ SAUTH_ENDPOINT: 'https://auth.test', SAUTH_APP_SLUG: 'norms' })

describe('resolveOidc', () => {
  it('reads the discovery document of the app', async () => {
    const seen: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      seen.push(url)
      return new Response(JSON.stringify({ issuer: 'https://auth.test/api/app/norms', token_endpoint: 'https://auth.test/t', jwks_uri: 'https://auth.test/j' }), {
        headers: { 'content-type': 'application/json' }
      })
    })
    expect(await resolveOidc(config, silent)).toEqual({ issuer: 'https://auth.test/api/app/norms', tokenUrl: 'https://auth.test/t', jwksUri: 'https://auth.test/j' })
    expect(seen[0]).toBe('https://auth.test/api/app/norms/.well-known/openid-configuration')
  })

  it('returns null, and says why, for an unknown slug and for a failure', async () => {
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }))
    expect(await resolveOidc(config, silent)).toBeNull()
    vi.stubGlobal('fetch', async () => {
      throw new Error('offline')
    })
    expect(await resolveOidc(config, silent)).toBeNull()
    expect(silent.lines.some((l) => l.includes('oidc resolution failed: offline'))).toBe(true)
  })

  it('skips resolution in debug mode and without an endpoint', async () => {
    expect(await resolveOidc(loadConfig({ SAUTH_DEBUG_USER_ID: 'a0000000-0000-4000-8000-00000000000a' }), silent)).toBeNull()
    expect(await resolveOidc(loadConfig({}), silent)).toBeNull()
  })
})
