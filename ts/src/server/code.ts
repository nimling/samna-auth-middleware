import { createHash } from 'node:crypto'
import { type Ctx, type Db, type Row } from './db.js'
import { SamnaError, isKind, sqlState } from './errors.js'
import type { ProphetClient } from './client.js'
import { applyEvent } from './apply.js'
import { OBJECT_TYPE_CODE, OBJECT_TYPE_USER_CLAIM } from './constants.js'

export interface ClaimOptionsSamk {
  value?: string
  hash?: string
  query: boolean
  header: boolean
  cookie: boolean
}

export interface PublicBinding {
  objectType: string
  objectId: string
  inherits: boolean
}

export interface PublicClaim {
  claimId: string
  samk: ClaimOptionsSamk | null
  startsAt: Date | null
  endsAt: Date | null
  bindings: PublicBinding[]
}

export class PublicClaims {
  constructor(readonly claims: PublicClaim[]) {}

  get length(): number {
    return this.claims.length
  }

  find(hash: string): PublicClaim | null {
    return this.claims.find((c) => c.samk?.hash === hash) ?? null
  }
}

export function acceptsCode(claim: PublicClaim, hash: string, via: { query: boolean; header: boolean; cookie: boolean }): boolean {
  if (!claim.samk || claim.samk.hash !== hash) return false
  return (via.query && claim.samk.query) || (via.header && claim.samk.header) || (via.cookie && claim.samk.cookie)
}

export function getCodeHash(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export interface CodeAccess {
  id: string
  kind: string
  claim_id: string
  object_id: string | null
  object_type: string | null
  data: unknown
  starts_at: string | null
  ends_at: string | null
  count: number
  used_count: number
  revoked_at: string | null
  deleted_at?: string | null
  owner_id: string
  app_id?: string | null
}

export function codeLive(code: CodeAccess | null, now: Date): boolean {
  if (!code || code.revoked_at || code.deleted_at) return false
  if (code.starts_at && now < new Date(code.starts_at)) return false
  if (code.ends_at && now >= new Date(code.ends_at)) return false
  if (code.count > 0 && code.used_count >= code.count) return false
  return true
}

const CODE_CACHE_TTL_MS = 30000

export class CodeCaches {
  private claims = new Map<string, PublicClaims>()
  private codes = new Map<string, { access: CodeAccess; at: number }>()

  clear(): void {
    this.claims.clear()
    this.codes.clear()
  }

  clearClaims(): void {
    this.claims.clear()
  }

  deleteCode(hash: string): void {
    this.codes.delete(hash)
  }

  getClaims(key: string): PublicClaims | undefined {
    return this.claims.get(key)
  }

  putClaims(key: string, claims: PublicClaims): void {
    this.claims.set(key, claims)
  }

  getCode(hash: string, now: number): CodeAccess | undefined {
    const held = this.codes.get(hash)
    return held && now - held.at < CODE_CACHE_TTL_MS ? held.access : undefined
  }

  putCode(hash: string, access: CodeAccess, now: number): void {
    this.codes.set(hash, { access, at: now })
  }
}

const caches = new WeakMap<Db, CodeCaches>()

export function cachesOf(db: Db): CodeCaches {
  let held = caches.get(db)
  if (!held) {
    held = new CodeCaches()
    caches.set(db, held)
  }
  return held
}

export function deletePublicClaimCache(db: Db): void {
  cachesOf(db).clearClaims()
}

export async function getPublicClaims(db: Db, ctx?: Ctx): Promise<PublicClaims> {
  const cache = cachesOf(db)
  const cached = cache.getClaims('')
  if (cached) return cached
  const rows = await db.query('SELECT * FROM claimius.get_public_claims()', [], ctx)
  const claims: PublicClaim[] = []
  for (const row of rows) {
    if (claims.length === 0 || claims[claims.length - 1]!.claimId !== row.claim_id) {
      const options = (row.options ?? {}) as { samk?: ClaimOptionsSamk }
      claims.push({
        claimId: row.claim_id,
        samk: options.samk ?? null,
        startsAt: row.starts_at ?? null,
        endsAt: row.ends_at ?? null,
        bindings: []
      })
    }
    if (row.object_type && row.object_id) {
      claims[claims.length - 1]!.bindings.push({ objectType: row.object_type, objectId: row.object_id, inherits: Boolean(row.inherits) })
    }
  }
  const result = new PublicClaims(claims)
  cache.putClaims('', result)
  return result
}

export async function getCodeAccess(db: Db, value: string, ctx?: Ctx): Promise<CodeAccess> {
  const hash = getCodeHash(value)
  const now = Date.now()
  const cache = cachesOf(db)
  const cached = cache.getCode(hash, now)
  if (cached) {
    if (!codeLive(cached, new Date(now))) throw new SamnaError('code_invalid')
    return cached
  }
  const row = await db.one<Row>('SELECT claimius.get_code($1) AS code', [hash], ctx)
  const access = row?.code as CodeAccess | null | undefined
  if (!access) throw new SamnaError('code_invalid')
  cache.putCode(hash, access, now)
  if (!codeLive(access, new Date(now))) throw new SamnaError('code_invalid')
  return access
}

export async function applyReplayed(db: Db, events: { eventType: string; raw: unknown }[]): Promise<void> {
  await db.tx(async (tx) => {
    await tx.query("SELECT set_config('claimius.replay_mode', 'true', true)")
    for (const event of events) {
      await applyEvent(tx, 'upsert', event.eventType, event.raw, { onClaimChange: () => cachesOf(db).clear() })
    }
    await tx.query("SELECT set_config('claimius.replay_mode', 'false', true)")
  })
}

export async function redeemCode(db: Db, client: ProphetClient, value: string, userId: string, ctx?: Ctx): Promise<Row> {
  const hash = getCodeHash(value)
  cachesOf(db).deleteCode(hash)
  let parts: { code: Row; user_claim: Row }
  if (db.routeToProphet) {
    try {
      parts = await client.post<{ code: Row; user_claim: Row }>('code/redeem', { hash, user_id: userId }, { signal: ctx?.signal })
    } catch (err) {
      if (isKind(err, 'not_found') || isKind(err, 'forbidden')) throw new SamnaError('code_invalid', undefined, { cause: err })
      throw err
    }
    await applyReplayed(db, [
      { eventType: OBJECT_TYPE_CODE, raw: parts.code },
      { eventType: OBJECT_TYPE_USER_CLAIM, raw: parts.user_claim }
    ])
    return parts.user_claim
  }
  try {
    const row = await db.one<Row>('SELECT claimius.redeem_code($1, $2::uuid) AS redeemed', [hash, userId], ctx)
    parts = row?.redeemed
  } catch (err) {
    const state = sqlState(err)
    if (state === 'P0404' || state === 'P0403') throw new SamnaError('code_invalid', undefined, { cause: err })
    throw err
  }
  return parts.user_claim
}
