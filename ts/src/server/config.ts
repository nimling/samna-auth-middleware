import type { PoolConfig } from 'pg'
import { isUUID } from './uuid.js'

export type DebugMode = 'none' | 'user' | 'clients'

export interface DebugClient {
  name?: string
  client_id: string
  client_secret: string
  description?: string | null
  status?: string | null
  expires_at?: string | null
  owner_id?: string | null
}

export interface Logger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export const consoleLogger: Logger = {
  debug: () => undefined,
  info: (m) => console.info(m),
  warn: (m) => console.warn(m),
  error: (m) => console.error(m)
}

export interface Config {
  endpoint: string
  appSlug: string
  appSecret: string
  clientId: string
  clientSecret: string
  redirectUri: string
  pageRedirect: string
  clientTimeout: string
  debugUserId: string
  debugClients: string
  debugSeed: string
  debugInitiateApps: string
  replicaDsn: string
  rateLimit: string
  ratePeriod: string
  retention: string
  cookieDomain: string
  cookieSameSite: string
  cookieSecure: string
}

export type Env = Record<string, string | undefined>

export function loadConfig(env: Env = process.env): Config {
  const get = (key: string) => env[key] ?? ''
  return {
    endpoint: get('SAUTH_ENDPOINT'),
    appSlug: get('SAUTH_APP_SLUG'),
    appSecret: get('SAUTH_APP_SECRET'),
    clientId: get('SAUTH_CLIENT_ID'),
    clientSecret: get('SAUTH_CLIENT_SECRET'),
    redirectUri: get('SAUTH_REDIRECT_URI'),
    pageRedirect: get('SAUTH_PAGE_REDIRECT'),
    clientTimeout: get('SAUTH_CLIENT_TIMEOUT'),
    debugUserId: get('SAUTH_DEBUG_USER_ID'),
    debugClients: get('SAUTH_DEBUG_CLIENTS'),
    debugSeed: get('SAUTH_DEBUG_PRIVATE_SEED'),
    debugInitiateApps: get('SAUTH_DEBUG_INITIATE_APPS'),
    replicaDsn: get('SAUTH_REPLICA_DSN'),
    rateLimit: get('SAUTH_RATE_LIMIT'),
    ratePeriod: get('SAUTH_RATE_PERIOD'),
    retention: get('SAUTH_RETENTION'),
    cookieDomain: get('SAUTH_COOKIE_DOMAIN'),
    cookieSameSite: get('SAUTH_COOKIE_SAMESITE'),
    cookieSecure: get('SAUTH_COOKIE_SECURE')
  }
}

export function debugMode(config: Config): DebugMode {
  if (config.debugUserId !== '') return 'user'
  if (config.debugClients !== '') return 'clients'
  return 'none'
}

export function parseDebugUserId(config: Config): string | null {
  if (config.debugUserId === '') return null
  if (!isUUID(config.debugUserId)) {
    throw new Error('Environment variable SAUTH_DEBUG_USER_ID is not a valid UUID')
  }
  return config.debugUserId.toLowerCase()
}

export function parseDebugClients(config: Config): DebugClient[] {
  if (config.debugClients === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(config.debugClients)
  } catch (err) {
    throw new Error(`Environment variable SAUTH_DEBUG_CLIENTS is not valid JSON: ${String(err)}`)
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Environment variable SAUTH_DEBUG_CLIENTS is not valid JSON: want an object')
  }
  return Object.values(parsed as Record<string, DebugClient>)
}

export function requestTimeoutMs(config: Config): number {
  const n = Number.parseInt(config.clientTimeout, 10)
  return Number.isFinite(n) && n > 0 ? n * 1000 : 5000
}

export function parseRetention(raw: string): Record<string, number> {
  if (raw === '') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
    const out: Record<string, number> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isInteger(value)) out[key] = value
    }
    return out
  } catch {
    return {}
  }
}

export function cookieDomainFromURI(uri: string): string {
  try {
    const host = new URL(uri).hostname
    return host === 'localhost' ? '' : host
  } catch {
    return ''
  }
}

type Ssl = PoolConfig['ssl']

export function sslFor(mode: string): Ssl {
  switch (mode) {
    case 'disable':
      return false
    case 'allow':
    case 'prefer':
    case 'require':
      return { rejectUnauthorized: false }
    case 'verify-ca':
      return { rejectUnauthorized: true, checkServerIdentity: () => undefined }
    default:
      return true
  }
}

export function poolConfig(env: Env = process.env): PoolConfig {
  for (const key of ['PGHOST', 'PGDATABASE', 'PGPORT', 'PGUSER']) {
    if (env[key] === undefined) throw new Error(`${key} not set`)
  }
  const password = env.PGPASSWORD
  if (password === undefined) {
    throw new Error('PGPASSWORD not set: the Entra token login is not supported by the TypeScript disciple')
  }
  return {
    host: env.PGHOST,
    database: env.PGDATABASE,
    port: Number(env.PGPORT),
    user: env.PGUSER,
    password,
    ssl: sslFor(env.PGSSLMODE || 'verify-full'),
    max: 25,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 30000,
    maxLifetimeSeconds: 120
  }
}

export function replicaPoolConfig(dsn: string): PoolConfig {
  const url = new URL(dsn)
  return {
    host: url.hostname,
    port: url.port ? Number(url.port) : 5432,
    database: decodeURIComponent(url.pathname.replace(/^\//, '')),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: sslFor(url.searchParams.get('sslmode') || 'verify-full'),
    max: 25,
    idleTimeoutMillis: 15000,
    connectionTimeoutMillis: 30000,
    maxLifetimeSeconds: 120
  }
}
