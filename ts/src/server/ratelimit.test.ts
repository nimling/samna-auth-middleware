import { describe, expect, it } from 'vitest'
import { loadConfig } from './config.js'
import { countRate, networkPrefix, parseDuration, rateSettings } from './ratelimit.js'
import { fakeDb } from './testkit.js'
import { ANONYMOUS_USER_ID } from './uuid.js'

describe('ratelimit', () => {
  it('defaults to 60 per minute and reads the env', () => {
    expect(rateSettings(loadConfig({}))).toEqual({ rate: 60, burst: 60, periodSeconds: 60 })
    expect(rateSettings(loadConfig({ SAUTH_RATE_LIMIT: '5', SAUTH_RATE_PERIOD: '2m' }))).toEqual({ rate: 5, burst: 5, periodSeconds: 120 })
    expect(rateSettings(loadConfig({ SAUTH_RATE_LIMIT: '-1', SAUTH_RATE_PERIOD: 'x' })).rate).toBe(60)
  })

  it('parses go style durations', () => {
    expect(parseDuration('500ms')).toBe(0.5)
    expect(parseDuration('30s')).toBe(30)
    expect(parseDuration('1h')).toBe(3600)
    expect(parseDuration('1h30m')).toBe(0)
  })

  it('groups a network by /32 and /64', () => {
    expect(networkPrefix('203.0.113.9')).toBe('203.0.113.9/32')
    expect(networkPrefix('::ffff:203.0.113.9')).toBe('203.0.113.9/32')
    expect(networkPrefix('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64')
    expect(networkPrefix('2001:db8::1')).toBe('2001:db8:0:0::/64')
    expect(networkPrefix('nonsense')).toBe('invalid IP')
  })

  it('keys an anonymous request by network and a user by actor', async () => {
    const { db, calls } = fakeDb((text) => (text.includes('rate_limit_gcra') ? [{ allowed: true, remaining: 4, retry_after: 0, reset_after: 1 }] : []))
    const fallback = { rate: 5, burst: 5, periodSeconds: 60 }
    const anon = await countRate(db, ANONYMOUS_USER_ID, '203.0.113.9', 'anonymous', fallback)
    expect(anon).toMatchObject({ allowed: true, remaining: 4, limit: 5 })
    const gcra = calls.filter((c) => c.text.includes('rate_limit_gcra'))
    expect(gcra[0]!.params[0]).toBe('ratelimit:anonymous:net:203.0.113.9/32')
    await countRate(db, 'u1', '203.0.113.9', 'code', fallback)
    expect(calls.filter((c) => c.text.includes('rate_limit_gcra'))[1]!.params[0]).toBe('ratelimit:code:actor:u1')
  })

  it('lets the strongest scope claim override the budget, the feature over the claim', async () => {
    const scope = (level: number, rate: number, feature?: number) => ({
      user_claim_id: 'u',
      claim_id: `c${level}`,
      claim_name: 'n',
      sa_access: 8,
      sa_owner_id: 'o',
      sa_root_id: 'o',
      object_row_id: `r${level}`,
      object_scope: { rate_limit: { rate, period: 10, features: feature ? { anonymous: { rate: feature } } : {} } },
      object_access: null,
      object_inherits: true,
      level
    })
    const { db, calls } = fakeDb((text) => (text.includes('get_scope_access') ? [scope(1, 100), scope(5, 200, 7)] : [{ allowed: false, remaining: 0, retry_after: 2.5, reset_after: 9 }]))
    const result = await countRate(db, ANONYMOUS_USER_ID, '1.1.1.1', 'anonymous', { rate: 5, burst: 5, periodSeconds: 60 })
    expect(result).toMatchObject({ allowed: false, limit: 7, retryAfter: 2.5 })
    expect(calls.find((c) => c.text.includes('rate_limit_gcra'))!.params.slice(1)).toEqual([7, 5, 10, 1])
  })
})
