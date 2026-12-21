import { SamnaError } from './errors.js'
import { isUUID } from './uuid.js'

export interface ObjectWhere {
  whereSql: string
  orderSql: string
  params: unknown[]
}

export interface ObjectWhereOptions {
  objectId?: string | null
  after?: string | null
  limit?: number | null
  firstParam?: number
}

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/

function uuidOf(name: string, value: string): string {
  if (!isUUID(value)) throw new SamnaError('bad_request', `${name} must be a uuid`)
  return value.toLowerCase()
}

function accessOf(requiredAccess: number): number {
  if (!Number.isInteger(requiredAccess) || requiredAccess < 0) {
    throw new SamnaError('bad_request', 'required access must be a non negative integer')
  }
  return requiredAccess
}

export function userWhere(userId: string, requiredAccess: number): string {
  const user = uuidOf('user id', userId)
  const required = accessOf(requiredAccess)
  return `(samna_user.user_id = '${user}' OR (samna_user.user_id IN (SELECT user_id FROM claimius.get_users('${user}', ${required})) AND samna_user.user_id NOT IN (SELECT user_id FROM claimius.get_users WHERE type IN ('system', 'anonymous') AND sa_deleted_at IS NULL)))`
}

export function claimWhere(userId: string, requiredAccess: number): string {
  const user = uuidOf('user id', userId)
  const required = accessOf(requiredAccess)
  return `(claim.id IN (SELECT id FROM claimius.get_claims('${user}', ${required})) OR claim.id IN (SELECT object_id FROM claimius.get_objects('${user}', 'claimius.claim', ${required})))`
}

export function objectWhere(
  table: string,
  userId: string,
  objectType: string,
  requiredAccess: number,
  options: ObjectWhereOptions = {}
): ObjectWhere {
  if (!IDENTIFIER.test(table)) throw new SamnaError('bad_request', 'table must be a name or an alias')
  const user = uuidOf('user id', userId)
  const required = accessOf(requiredAccess)
  const n = options.firstParam ?? 1
  if (options.objectId) {
    const objectId = uuidOf('object id', options.objectId)
    return {
      whereSql: `${table}.id = $${n}::uuid AND EXISTS (SELECT 1 FROM claimius.get_access($${n + 1}::uuid, $${n}::uuid, $${n + 2}::text, $${n + 3}::int))`,
      orderSql: '',
      params: [objectId, user, objectType, required]
    }
  }
  const after = options.after ? uuidOf('after', options.after) : null
  const limit = options.limit && options.limit > 0 ? options.limit : null
  return {
    whereSql: `${table}.id IN (SELECT object_id FROM claimius.get_objects($${n}::uuid, $${n + 1}::text, $${n + 2}::int, $${n + 3}::uuid, $${n + 4}::int))`,
    orderSql: after !== null || limit !== null ? `${table}.id` : '',
    params: [user, objectType, required, after, limit]
  }
}
