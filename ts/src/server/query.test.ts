import { describe, expect, it } from 'vitest'
import { ACCESS_READ } from './constants.js'
import { isKind } from './errors.js'
import { claimWhere, objectWhere, userWhere } from './query.js'

const USER = '11111111-1111-4111-8111-111111111111'
const OBJECT = '22222222-2222-4222-8222-222222222222'
const AFTER = '33333333-3333-4333-8333-333333333333'

function refused(run: () => unknown): boolean {
  try {
    run()
    return false
  } catch (err) {
    return isKind(err, 'bad_request')
  }
}

describe('objectWhere', () => {
  it('filters a listing through get_objects and keeps the order the host gave', () => {
    const w = objectWhere('device', USER, 'public.device', ACCESS_READ)
    expect(w.whereSql).toBe(
      'device.id IN (SELECT object_id FROM claimius.get_objects($1::uuid, $2::text, $3::int, $4::uuid, $5::int))'
    )
    expect(w.orderSql).toBe('')
    expect(w.params).toEqual([USER, 'public.device', ACCESS_READ, null, null])
  })

  it('pages by id past the cursor', () => {
    const w = objectWhere('d', USER, 'public.device', ACCESS_READ, { after: AFTER, limit: 50 })
    expect(w.orderSql).toBe('d.id')
    expect(w.params).toEqual([USER, 'public.device', ACCESS_READ, AFTER, 50])
  })

  it('orders by id when only a limit is given, and reads a zero limit as none', () => {
    expect(objectWhere('d', USER, 'public.device', ACCESS_READ, { limit: 10 }).orderSql).toBe('d.id')
    const all = objectWhere('d', USER, 'public.device', ACCESS_READ, { limit: 0 })
    expect(all.orderSql).toBe('')
    expect(all.params[4]).toBeNull()
  })

  it('checks one row through get_access', () => {
    const w = objectWhere('public.device', USER, 'public.device', ACCESS_READ, { objectId: OBJECT })
    expect(w.whereSql).toBe(
      'public.device.id = $1::uuid AND EXISTS (SELECT 1 FROM claimius.get_access($2::uuid, $1::uuid, $3::text, $4::int))'
    )
    expect(w.orderSql).toBe('')
    expect(w.params).toEqual([OBJECT, USER, 'public.device', ACCESS_READ])
  })

  it('numbers its parameters from firstParam', () => {
    const w = objectWhere('d', USER, 'public.device', ACCESS_READ, { firstParam: 3 })
    expect(w.whereSql).toBe(
      'd.id IN (SELECT object_id FROM claimius.get_objects($3::uuid, $4::text, $5::int, $6::uuid, $7::int))'
    )
  })

  it('refuses a table that is not a name, and ids that are not uuids', () => {
    expect(refused(() => objectWhere('d; DROP TABLE x', USER, 'public.device', ACCESS_READ))).toBe(true)
    expect(refused(() => objectWhere('d', 'nobody', 'public.device', ACCESS_READ))).toBe(true)
    expect(refused(() => objectWhere('d', USER, 'public.device', ACCESS_READ, { objectId: 'x' }))).toBe(true)
    expect(refused(() => objectWhere('d', USER, 'public.device', ACCESS_READ, { after: 'x' }))).toBe(true)
    expect(refused(() => objectWhere('d', USER, 'public.device', 1.5))).toBe(true)
  })
})

describe('userWhere', () => {
  it('reads the same predicate as the Go module', () => {
    expect(userWhere(USER, ACCESS_READ)).toBe(
      `(samna_user.user_id = '${USER}' OR (samna_user.user_id IN (SELECT user_id FROM claimius.get_users('${USER}', 4)) AND samna_user.user_id NOT IN (SELECT user_id FROM claimius.get_users WHERE type IN ('system', 'anonymous') AND sa_deleted_at IS NULL)))`
    )
  })

  it('refuses a user id that is not a uuid', () => {
    expect(refused(() => userWhere("x' OR '1'='1", ACCESS_READ))).toBe(true)
  })
})

describe('claimWhere', () => {
  it('reads the same predicate as the Go module', () => {
    expect(claimWhere(USER, ACCESS_READ)).toBe(
      `(claim.id IN (SELECT id FROM claimius.get_claims('${USER}', 4)) OR claim.id IN (SELECT object_id FROM claimius.get_objects('${USER}', 'claimius.claim', 4)))`
    )
  })

  it('refuses a user id that is not a uuid', () => {
    expect(refused(() => claimWhere('nobody', ACCESS_READ))).toBe(true)
  })
})
