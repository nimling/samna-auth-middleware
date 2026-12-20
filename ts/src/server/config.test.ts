import { describe, expect, it } from 'vitest'
import {
  cookieDomainFromURI,
  debugMode,
  loadConfig,
  parseDebugClients,
  parseDebugUserId,
  parseRetention,
  poolConfig,
  replicaPoolConfig,
  requestTimeoutMs,
  sslFor
} from './config.js'

describe('config', () => {
  it('reads the env keys of connect.md', () => {
    const c = loadConfig({
      SAUTH_ENDPOINT: 'https://auth',
      SAUTH_APP_SLUG: 'norms',
      SAUTH_APP_SECRET: 's',
      SAUTH_CLIENT_TIMEOUT: '9',
      SAUTH_RATE_LIMIT: '5',
      SAUTH_RATE_PERIOD: '10s',
      SAUTH_REPLICA_DSN: 'postgres://r',
      SAUTH_RETENTION: '{"audit_days":10}'
    })
    expect(c.endpoint).toBe('https://auth')
    expect(c.appSlug).toBe('norms')
    expect(requestTimeoutMs(c)).toBe(9000)
    expect(parseRetention(c.retention)).toEqual({ audit_days: 10 })
    expect(requestTimeoutMs(loadConfig({}))).toBe(5000)
  })

  it('picks the debug mode', () => {
    expect(debugMode(loadConfig({}))).toBe('none')
    expect(debugMode(loadConfig({ SAUTH_DEBUG_CLIENTS: '{}' }))).toBe('clients')
    expect(debugMode(loadConfig({ SAUTH_DEBUG_USER_ID: 'a0000000-0000-4000-8000-00000000000a', SAUTH_DEBUG_CLIENTS: '{}' }))).toBe('user')
  })

  it('refuses a bad debug user and bad debug clients', () => {
    expect(() => parseDebugUserId(loadConfig({ SAUTH_DEBUG_USER_ID: 'x' }))).toThrow('not a valid UUID')
    expect(() => parseDebugClients(loadConfig({ SAUTH_DEBUG_CLIENTS: '{' }))).toThrow('not valid JSON')
    const clients = parseDebugClients(
      loadConfig({ SAUTH_DEBUG_CLIENTS: '{"a":{"client_id":"c","client_secret":"s"}}' })
    )
    expect(clients).toEqual([{ client_id: 'c', client_secret: 's' }])
  })

  it('ignores a retention value that is not an object of integers', () => {
    expect(parseRetention('')).toEqual({})
    expect(parseRetention('[1]')).toEqual({})
    expect(parseRetention('{"a":1,"b":"x","c":1.5}')).toEqual({ a: 1 })
    expect(parseRetention('nope')).toEqual({})
  })

  it('maps sslmode like the Go connect', () => {
    expect(sslFor('disable')).toBe(false)
    expect(sslFor('require')).toEqual({ rejectUnauthorized: false })
    expect(sslFor('verify-full')).toBe(true)
    expect(sslFor('')).toBe(true)
  })

  it('builds the pool from PG env and demands the same keys', () => {
    expect(() => poolConfig({})).toThrow('PGHOST not set')
    expect(() => poolConfig({ PGHOST: 'h', PGDATABASE: 'd', PGPORT: '1', PGUSER: 'u' })).toThrow('PGPASSWORD not set')
    const p = poolConfig({ PGHOST: 'h', PGDATABASE: 'd', PGPORT: '5432', PGUSER: 'u', PGPASSWORD: 'p', PGSSLMODE: 'disable' })
    expect(p).toMatchObject({ host: 'h', database: 'd', port: 5432, user: 'u', password: 'p', ssl: false })
    expect(replicaPoolConfig('postgres://u:p%40@rh:6543/db?sslmode=disable')).toMatchObject({ host: 'rh', port: 6543, user: 'u', password: 'p@', database: 'db', ssl: false })
  })

  it('takes the cookie domain from the redirect uri', () => {
    expect(cookieDomainFromURI('https://app.example.com/api/auth/callback')).toBe('app.example.com')
    expect(cookieDomainFromURI('http://localhost:3000/x')).toBe('')
    expect(cookieDomainFromURI('not a url')).toBe('')
  })
})
