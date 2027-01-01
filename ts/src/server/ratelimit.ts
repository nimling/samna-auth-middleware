import { isIPv4, isIPv6 } from 'node:net'
import { ACCESS_EXECUTE } from './constants.js'
import { scopeAccess } from './access.js'
import type { Config } from './config.js'
import type { Db } from './db.js'
import { ANONYMOUS_USER_ID } from './uuid.js'

export const RATE_LIMIT_DEFAULT = 60
export const RATE_PERIOD_DEFAULT_SECONDS = 60
export const RATE_SCOPE_PATH = '$.rate_limit'

export interface RateBudget {
  rate: number
  burst: number
  periodSeconds: number
}

export interface RateResult {
  allowed: boolean
  remaining: number
  retryAfter: number
  resetAfter: number
  limit: number
}

interface RateScope {
  rate?: number
  burst?: number
  period?: number
  features?: Record<string, RateScope>
}

export function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value.trim())
  if (!match) return 0
  const n = Number(match[1])
  switch (match[2]) {
    case 'ms':
      return n / 1000
    case 's':
      return n
    case 'm':
      return n * 60
    default:
      return n * 3600
  }
}

export function rateSettings(config: Config): RateBudget {
  const limit = Number.parseInt(config.rateLimit, 10)
  const rate = Number.isFinite(limit) && limit > 0 ? limit : RATE_LIMIT_DEFAULT
  const parsed = parseDuration(config.ratePeriod)
  return { rate, burst: rate, periodSeconds: parsed > 0 ? parsed : RATE_PERIOD_DEFAULT_SECONDS }
}

function expandIPv6(address: string): number[] {
  const [head, tail = ''] = address.split('::')
  const left = head ? head.split(':') : []
  const right = tail ? tail.split(':') : []
  const missing = address.includes('::') ? 8 - left.length - right.length : 0
  return [...left, ...Array(missing).fill('0'), ...right].map((g) => Number.parseInt(g || '0', 16))
}

export function trustedProxy(address: string): boolean {
  const unmapped = address.startsWith('::ffff:') && isIPv4(address.slice(7)) ? address.slice(7) : address
  if (isIPv4(unmapped)) {
    const [a, b] = unmapped.split('.').map(Number) as [number, number]
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254)
  }
  if (isIPv6(unmapped)) {
    const groups = expandIPv6(unmapped.split('%')[0]!)
    const first = groups[0]!
    return (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) || (first & 0xfe00) === 0xfc00 || (first & 0xffc0) === 0xfe80
  }
  return false
}

export function networkPrefix(address: string): string {
  const unmapped = address.startsWith('::ffff:') && isIPv4(address.slice(7)) ? address.slice(7) : address
  if (isIPv4(unmapped)) return `${unmapped}/32`
  if (isIPv6(unmapped)) {
    const groups = expandIPv6(unmapped.split('%')[0]!)
    return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`
  }
  return 'invalid IP'
}

function applyScope(scope: RateScope | undefined, budget: RateBudget): RateBudget {
  if (!scope) return budget
  return {
    rate: scope.rate && scope.rate > 0 ? scope.rate : budget.rate,
    burst: scope.burst && scope.burst > 0 ? scope.burst : budget.burst,
    periodSeconds: scope.period && scope.period > 0 ? scope.period : budget.periodSeconds
  }
}

async function claimBudget(db: Db, actor: string, feature: string, fallback: RateBudget): Promise<RateBudget> {
  let claims
  try {
    claims = await scopeAccess(db, actor, RATE_SCOPE_PATH, ACCESS_EXECUTE)
  } catch {
    return fallback
  }
  let strongest: { scope: unknown } | null = null
  let level = Number.MIN_SAFE_INTEGER
  for (const claim of claims) {
    for (const object of claim.objects ?? []) {
      if (object.scope !== null && object.scope !== undefined && claim.level > level) {
        strongest = { scope: object.scope }
        level = claim.level
      }
    }
  }
  if (!strongest) return fallback
  const scope = (strongest.scope as { rate_limit?: RateScope }).rate_limit
  if (!scope) return fallback
  return applyScope(scope.features?.[feature], applyScope(scope, fallback))
}

export async function countRate(db: Db, actor: string, address: string, feature: string, fallback: RateBudget): Promise<RateResult> {
  let key = `ratelimit:${feature}:`
  if (actor !== ANONYMOUS_USER_ID) key += `actor:${actor}`
  else key += `net:${networkPrefix(address)}`
  const budget = await claimBudget(db, actor, feature, fallback)
  const row = await db.one(
    'SELECT allowed, remaining, retry_after, reset_after FROM claimius.rate_limit_gcra($1, $2::float8, $3::float8, $4::float8, $5::float8)',
    [key, budget.rate, budget.burst, budget.periodSeconds, 1]
  )
  return {
    allowed: Boolean(row?.allowed),
    remaining: Number(row?.remaining ?? 0),
    retryAfter: Number(row?.retry_after ?? 0),
    resetAfter: Number(row?.reset_after ?? 0),
    limit: budget.rate
  }
}
