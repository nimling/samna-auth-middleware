import { ACCESS_ALL, OBJECT_TYPE_ORGANIZATION, OBJECT_TYPE_USER } from './constants.js'
import type { Ctx, Db, Row } from './db.js'
import { SamnaError, sqlState } from './errors.js'

export interface ClaimObjectRow {
  id: string
  claim_id: string
  scope: unknown
  access: number | null
  inherits: boolean
  owner_id: string
  root_id: string
}

export interface AccessClaim {
  user_object_id: string
  user_id: string
  user_claim_id: string | null
  claim_id: string | null
  claim_name: string | null
  access: number
  scope: unknown
  owner_id: string
  root_id: string
  location_id: string | null
  direct_grant: boolean
  level: number
  objects?: ClaimObjectRow[]
}

export interface AccessUser {
  target_user_id: string
  access: number
  user_claim_id: string | null
  claim_id: string | null
  claim_name: string | null
  owner_id: string | null
  root_id: string | null
  location_id: string | null
  direct_grant: boolean
}

export interface AccessRequest {
  userId: string
  objectId: string
  objectType: string
  requiredAccess: number
}

export interface ObjectListing {
  object_id: string
  user_claim_id: string | null
  claim_id: string | null
  claim_name: string | null
  access: number
  scope: unknown
  owner_id: string
  location_id: string | null
  root_id: string
  name: string | null
  description: string | null
  link: string | null
  direct_grant: boolean
}

export function selfAccessClaim(userId: string, access: number): AccessClaim {
  return {
    user_object_id: userId,
    user_id: userId,
    user_claim_id: null,
    claim_id: null,
    claim_name: null,
    access,
    scope: null,
    owner_id: userId,
    root_id: userId,
    location_id: null,
    direct_grant: true,
    level: 0
  }
}

function accessClaimOf(row: Row, userId: string): AccessClaim {
  return {
    user_object_id: row.user_object_id,
    user_id: userId,
    user_claim_id: row.user_claim_id ?? null,
    claim_id: row.claim_id ?? null,
    claim_name: row.claim_name ?? null,
    access: Number(row.sa_access),
    scope: row.scope ?? null,
    owner_id: row.sa_owner_id,
    root_id: row.sa_root_id,
    location_id: row.sa_location_id ?? null,
    direct_grant: Boolean(row.direct_grant),
    level: Number(row.level ?? 0)
  }
}

function internal(err: unknown): SamnaError {
  return new SamnaError('internal', undefined, { cause: err })
}

export async function getAccess(
  db: Db,
  userId: string,
  objectId: string,
  objectType: string,
  requiredAccess = 0,
  ctx?: Ctx
): Promise<AccessClaim> {
  if (objectType === OBJECT_TYPE_USER && userId === objectId) return selfAccessClaim(userId, requiredAccess)
  let rows: Row[]
  try {
    rows = await db.query('SELECT * FROM claimius.get_access($1::uuid, $2::uuid, $3::text, $4::int)', [userId, objectId, objectType, requiredAccess], ctx)
  } catch (err) {
    throw internal(err)
  }
  if (rows.length === 0) throw new SamnaError('no_access')
  db.usage.add(userId, objectType, objectId)
  return accessClaimOf(rows[0]!, userId)
}

export async function hasAccess(
  db: Db,
  userId: string,
  objectId: string,
  objectType: string,
  requiredAccess = 0,
  ctx?: Ctx
): Promise<boolean> {
  try {
    await getAccess(db, userId, objectId, objectType, requiredAccess, ctx)
    return true
  } catch {
    return false
  }
}

export async function getDirectAccess(db: Db, userId: string, objectId: string, objectType: string, ctx?: Ctx): Promise<AccessClaim> {
  if (objectType === OBJECT_TYPE_USER && userId === objectId) return selfAccessClaim(userId, ACCESS_ALL)
  let rows: Row[]
  try {
    rows = await db.query('SELECT * FROM claimius.get_direct_access($1::uuid, $2::uuid, $3::text)', [userId, objectId, objectType], ctx)
  } catch (err) {
    throw internal(err)
  }
  if (rows.length === 0) throw new SamnaError('no_access')
  return accessClaimOf(rows[0]!, userId)
}

export async function mutationAccess(
  db: Db,
  userId: string,
  objectId: string,
  objectType: string,
  requiredAccess: number,
  ctx?: Ctx
): Promise<AccessClaim> {
  if (objectType === OBJECT_TYPE_USER && userId === objectId) return selfAccessClaim(userId, requiredAccess)
  let rows: Row[]
  try {
    rows = await db.query('SELECT * FROM claimius.mutation_access($1::uuid, $2::text, $3::text, $4::int)', [userId, objectId, objectType, requiredAccess], ctx)
  } catch (err) {
    const state = sqlState(err)
    if (state === 'P0404') throw new SamnaError('not_found', undefined, { cause: err })
    if (state === 'P0403') throw new SamnaError('no_access', undefined, { cause: err })
    throw internal(err)
  }
  if (rows.length === 0) throw new SamnaError('no_access')
  db.usage.add(userId, objectType, objectId)
  return accessClaimOf(rows[0]!, userId)
}

export interface AccessClaimSetEntry {
  request: AccessRequest
  claim: AccessClaim | null
}

export class AccessClaimSet {
  constructor(readonly entries: AccessClaimSetEntry[]) {}

  get(objectType: string, objectId: string, userId: string): AccessClaim | null {
    const found = this.entries.find(
      (e) => e.request.userId === userId && e.request.objectType === objectType && e.request.objectId === objectId
    )
    return found?.claim ?? null
  }

  has(objectType: string, objectId: string, userId: string, required?: number): boolean {
    const claim = this.get(objectType, objectId, userId)
    if (!claim) return false
    if (required === undefined) return true
    return (claim.access & required) === required
  }
}

export async function mutationAccessMany(db: Db, requests: AccessRequest[], ctx?: Ctx): Promise<AccessClaimSet> {
  const entries: AccessClaimSetEntry[] = requests.map((request) => ({ request, claim: null }))
  if (requests.length === 0) return new AccessClaimSet(entries)
  let rows: Row[]
  try {
    rows = await db.query(
      `WITH inputs AS (
         SELECT user_id, object_id, object_type, required_access, row_number() OVER () AS idx
         FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::int[]) AS u(user_id, object_id, object_type, required_access)
       )
       SELECT inputs.idx, g.user_object_id, g.user_claim_id, g.claim_id, g.claim_name, g.sa_access, g.scope,
              g.sa_owner_id, g.sa_root_id, g.sa_location_id, g.direct_grant, g.level
       FROM inputs
       LEFT JOIN LATERAL claimius.resolve_access(inputs.user_id, inputs.object_id::text, inputs.object_type, inputs.required_access) g ON TRUE
       ORDER BY inputs.idx`,
      [requests.map((r) => r.userId), requests.map((r) => r.objectId), requests.map((r) => r.objectType), requests.map((r) => r.requiredAccess)],
      ctx
    )
  } catch (err) {
    throw internal(err)
  }
  for (const row of rows) {
    const index = Number(row.idx) - 1
    const entry = entries[index]
    if (!entry || !row.user_object_id) continue
    entry.claim = accessClaimOf(row, entry.request.userId)
    db.usage.add(entry.request.userId, entry.request.objectType, entry.request.objectId)
  }
  return new AccessClaimSet(entries)
}

export async function scopeAccess(db: Db, userId: string, scopePath: string, requiredAccess = 0, ctx?: Ctx): Promise<AccessClaim[]> {
  let rows: Row[]
  try {
    rows = await db.read('SELECT * FROM claimius.get_scope_access($1::uuid, $2::jsonpath, $3::int)', [userId, scopePath, requiredAccess], ctx)
  } catch (err) {
    throw internal(err)
  }
  const byClaim = new Map<string, AccessClaim>()
  for (const row of rows) {
    let claim = byClaim.get(row.claim_id)
    if (!claim) {
      claim = {
        user_object_id: '',
        user_id: userId,
        user_claim_id: row.user_claim_id,
        claim_id: row.claim_id,
        claim_name: row.claim_name,
        access: Number(row.sa_access),
        scope: null,
        owner_id: row.sa_owner_id,
        root_id: row.sa_root_id,
        location_id: null,
        direct_grant: false,
        level: Number(row.level ?? 0),
        objects: []
      }
      byClaim.set(row.claim_id, claim)
    } else {
      claim.access |= Number(row.sa_access)
    }
    claim.objects!.push({
      id: row.object_row_id,
      claim_id: row.claim_id,
      scope: row.object_scope ?? null,
      access: row.object_access === null || row.object_access === undefined ? null : Number(row.object_access),
      inherits: Boolean(row.object_inherits),
      owner_id: row.sa_owner_id,
      root_id: row.sa_root_id
    })
  }
  return [...byClaim.values()]
}

export async function userAccess(db: Db, actorId: string, target: string, requiredAccess = 0, ctx?: Ctx): Promise<AccessUser> {
  let rows: Row[]
  try {
    rows = await db.query('SELECT * FROM claimius.get_user_access($1::uuid, $2::text, $3::int)', [actorId, target, requiredAccess], ctx)
  } catch (err) {
    throw internal(err)
  }
  const row = rows[0]
  if (!row) {
    try {
      await db.query('SELECT * FROM claimius.mutation_access($1::uuid, $2::text, $3::text, $4::int)', [actorId, target, OBJECT_TYPE_USER, requiredAccess], ctx)
    } catch (err) {
      if (sqlState(err) === 'P0404') throw new SamnaError('not_found', undefined, { cause: err })
    }
    throw new SamnaError('no_access')
  }
  db.usage.add(actorId, OBJECT_TYPE_USER, row.target_user_id)
  return {
    target_user_id: row.target_user_id,
    access: Number(row.access),
    user_claim_id: row.user_claim_id ?? null,
    claim_id: row.claim_id ?? null,
    claim_name: row.claim_name ?? null,
    owner_id: row.owner_id ?? null,
    root_id: row.root_id ?? null,
    location_id: row.location_id ?? null,
    direct_grant: Boolean(row.direct_grant)
  }
}

export async function rootAccess(db: Db, userId: string, requiredAccess = 0, ctx?: Ctx): Promise<AccessClaim> {
  let rows: Row[]
  try {
    rows = await db.query(
      `SELECT claim.*
         FROM (
           SELECT DISTINCT c.sa_root_id
             FROM claimius.user_claim uc
             JOIN claimius.claim c ON c.id = uc.claim_id
             JOIN claimius.organization o ON o.id = c.sa_root_id AND o.sa_deleted_at IS NULL
            WHERE uc.user_id = $1::uuid AND uc.sa_deleted_at IS NULL AND c.sa_deleted_at IS NULL
         ) root
         CROSS JOIN LATERAL claimius.get_access($1::uuid, root.sa_root_id, $2::text, $3::int) AS claim
         ORDER BY root.sa_root_id
         LIMIT 1`,
      [userId, OBJECT_TYPE_ORGANIZATION, requiredAccess],
      ctx
    )
  } catch (err) {
    throw internal(err)
  }
  if (rows.length === 0) throw new SamnaError('no_access')
  return accessClaimOf(rows[0]!, userId)
}

export async function getObjects(
  db: Db,
  userId: string,
  objectType: string,
  requiredAccess = 0,
  options: { after?: string | null; limit?: number | null } = {},
  ctx?: Ctx
): Promise<ObjectListing[]> {
  let rows: Row[]
  try {
    rows = await db.query(
      'SELECT * FROM claimius.get_objects($1::uuid, $2::text, $3::int, $4::uuid, $5::int)',
      [userId, objectType, requiredAccess, options.after ?? null, options.limit ?? null],
      ctx
    )
  } catch (err) {
    throw internal(err)
  }
  return rows.map((row) => ({
    object_id: row.object_id,
    user_claim_id: row.user_claim_id ?? null,
    claim_id: row.claim_id ?? null,
    claim_name: row.claim_name ?? null,
    access: Number(row.sa_access),
    scope: row.scope ?? null,
    owner_id: row.sa_owner_id,
    location_id: row.sa_location_id ?? null,
    root_id: row.sa_root_id,
    name: row.sa_name ?? null,
    description: row.sa_description ?? null,
    link: row.sa_link ?? null,
    direct_grant: Boolean(row.direct_grant)
  }))
}

export async function postAccessDiffDrain(db: Db, limitPairs: number): Promise<number> {
  const row = await db.one<{ settled: number; failures: string[] | null }>('SELECT * FROM claimius.drain_access_diff($1::int)', [limitPairs])
  const failures = row?.failures ?? []
  if (failures.length > 0) throw new Error(`drain: ${failures.join('; ')}`)
  return Number(row?.settled ?? 0)
}
