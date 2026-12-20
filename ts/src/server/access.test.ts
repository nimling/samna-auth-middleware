import { describe, expect, it } from 'vitest'
import { ACCESS_ALL, ACCESS_READ, OBJECT_TYPE_ORGANIZATION, OBJECT_TYPE_USER } from './constants.js'
import {
  AccessClaimSet,
  getAccess,
  getDirectAccess,
  getObjects,
  hasAccess,
  mutationAccess,
  mutationAccessMany,
  postAccessDiffDrain,
  rootAccess,
  scopeAccess,
  selfAccessClaim,
  userAccess
} from './access.js'
import { isKind } from './errors.js'
import { fakeDb } from './testkit.js'

const user = 'a0000000-0000-4000-8000-00000000000a'
const org = '10000000-0000-4000-8000-000000000001'

const accessRow = {
  user_object_id: 'uo',
  user_claim_id: 'uc',
  claim_id: 'c',
  claim_name: 'Read',
  sa_access: 4,
  scope: null,
  sa_owner_id: org,
  sa_root_id: org,
  sa_location_id: null,
  direct_grant: true,
  level: 3
}

describe('access', () => {
  it('answers get_access through the SQL function and counts the use', async () => {
    const { db, calls } = fakeDb(() => [accessRow])
    const claim = await getAccess(db, user, org, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)
    expect(calls[0]!.text).toBe('SELECT * FROM claimius.get_access($1::uuid, $2::uuid, $3::text, $4::int)')
    expect(calls[0]!.params).toEqual([user, org, OBJECT_TYPE_ORGANIZATION, ACCESS_READ])
    expect(claim).toMatchObject({ user_id: user, user_claim_id: 'uc', access: 4, owner_id: org, root_id: org, level: 3, direct_grant: true })
    await db.usage.flush()
    expect(calls.some((c) => c.text.includes('touch_object_usage'))).toBe(true)
  })

  it('throws no_access on no row and internal on a database failure', async () => {
    const none = fakeDb(() => [])
    await expect(getAccess(none.db, user, org, OBJECT_TYPE_ORGANIZATION)).rejects.toSatisfy((e) => isKind(e, 'no_access'))
    const broken = fakeDb(() => {
      throw new Error('down')
    })
    await expect(getAccess(broken.db, user, org, OBJECT_TYPE_ORGANIZATION)).rejects.toSatisfy((e) => isKind(e, 'internal'))
    expect(await hasAccess(none.db, user, org, OBJECT_TYPE_ORGANIZATION)).toBe(false)
  })

  it('short circuits a user on itself without touching the database', async () => {
    const { db, calls } = fakeDb(() => [])
    expect(await getAccess(db, user, user, OBJECT_TYPE_USER, ACCESS_READ)).toEqual(selfAccessClaim(user, ACCESS_READ))
    expect((await getDirectAccess(db, user, user, OBJECT_TYPE_USER)).access).toBe(ACCESS_ALL)
    expect((await mutationAccess(db, user, user, OBJECT_TYPE_USER, 2)).access).toBe(2)
    expect(calls).toHaveLength(0)
  })

  it('maps mutation_access P0404 and P0403', async () => {
    const notFound = fakeDb(() => {
      throw Object.assign(new Error('x'), { code: 'P0404' })
    })
    await expect(mutationAccess(notFound.db, user, org, OBJECT_TYPE_ORGANIZATION, 2)).rejects.toSatisfy((e) => isKind(e, 'not_found'))
    const denied = fakeDb(() => {
      throw Object.assign(new Error('x'), { code: 'P0403' })
    })
    await expect(mutationAccess(denied.db, user, org, OBJECT_TYPE_ORGANIZATION, 2)).rejects.toSatisfy((e) => isKind(e, 'no_access'))
    const granted = fakeDb(() => [accessRow])
    expect((await mutationAccess(granted.db, user, org, OBJECT_TYPE_ORGANIZATION, 2)).claim_name).toBe('Read')
    expect(granted.calls[0]!.text).toContain('claimius.mutation_access')
  })

  it('answers many checks, a denied row being a null claim', async () => {
    const { db, calls } = fakeDb(() => [
      { ...accessRow, idx: '1' },
      { idx: '2', user_object_id: null }
    ])
    const set = await mutationAccessMany(db, [
      { userId: user, objectId: org, objectType: OBJECT_TYPE_ORGANIZATION, requiredAccess: 4 },
      { userId: user, objectId: user, objectType: OBJECT_TYPE_ORGANIZATION, requiredAccess: 4 }
    ])
    expect(calls[0]!.text).toContain('claimius.resolve_access')
    expect(set.has(OBJECT_TYPE_ORGANIZATION, org, user, 4)).toBe(true)
    expect(set.has(OBJECT_TYPE_ORGANIZATION, org, user, 5)).toBe(false)
    expect(set.get(OBJECT_TYPE_ORGANIZATION, user, user)).toBeNull()
    expect((await mutationAccessMany(db, [])).entries).toHaveLength(0)
    expect(new AccessClaimSet([]).has('t', 'o', 'u')).toBe(false)
  })

  it('groups scope rows per claim and merges the access', async () => {
    const { db, calls } = fakeDb(() => [
      { user_claim_id: 'u1', claim_id: 'c1', claim_name: 'N', sa_access: 4, sa_owner_id: org, sa_root_id: org, object_row_id: 'r1', object_scope: { page: 1 }, object_access: null, object_inherits: true, level: 2 },
      { user_claim_id: 'u1', claim_id: 'c1', claim_name: 'N', sa_access: 8, sa_owner_id: org, sa_root_id: org, object_row_id: 'r2', object_scope: { page: 2 }, object_access: 4, object_inherits: false, level: 2 }
    ])
    const claims = await scopeAccess(db, user, '$.page', ACCESS_READ)
    expect(calls[0]!.text).toContain('get_scope_access($1::uuid, $2::jsonpath, $3::int)')
    expect(claims).toHaveLength(1)
    expect(claims[0]!.access).toBe(12)
    expect(claims[0]!.objects).toHaveLength(2)
    expect(claims[0]!.objects![1]).toMatchObject({ id: 'r2', access: 4, inherits: false })
  })

  it('resolves a user target and tells not found from no access', async () => {
    const found = fakeDb(() => [{ target_user_id: 't', access: '4', direct_grant: false }])
    expect((await userAccess(found.db, user, 'ext', 4)).target_user_id).toBe('t')
    const missing = fakeDb((text) => {
      if (text.includes('mutation_access')) throw Object.assign(new Error('x'), { code: 'P0404' })
      return []
    })
    await expect(userAccess(missing.db, user, 'ext', 4)).rejects.toSatisfy((e) => isKind(e, 'not_found'))
    const denied = fakeDb(() => [])
    await expect(userAccess(denied.db, user, 'ext', 4)).rejects.toSatisfy((e) => isKind(e, 'no_access'))
  })

  it('walks the roots the actor holds a claim under', async () => {
    const { db, calls } = fakeDb(() => [accessRow])
    await rootAccess(db, user, ACCESS_READ)
    expect(calls[0]!.text).toContain('CROSS JOIN LATERAL claimius.get_access')
    const none = fakeDb(() => [])
    await expect(rootAccess(none.db, user)).rejects.toSatisfy((e) => isKind(e, 'no_access'))
  })

  it('lists objects with the paging arguments', async () => {
    const { db, calls } = fakeDb(() => [{ object_id: 'o', sa_access: 4, sa_owner_id: org, sa_root_id: org, sa_name: 'Name', direct_grant: true }])
    const rows = await getObjects(db, user, OBJECT_TYPE_ORGANIZATION, ACCESS_READ, { after: 'x', limit: 10 })
    expect(calls[0]!.params).toEqual([user, OBJECT_TYPE_ORGANIZATION, ACCESS_READ, 'x', 10])
    expect(rows[0]).toMatchObject({ object_id: 'o', access: 4, name: 'Name', direct_grant: true })
  })

  it('drains access_diff and fails on the failures it names', async () => {
    const ok = fakeDb(() => [{ settled: 7, failures: [] }])
    expect(await postAccessDiffDrain(ok.db, 1000)).toBe(7)
    expect(ok.calls[0]!.text).toBe('SELECT * FROM claimius.drain_access_diff($1::int)')
    const bad = fakeDb(() => [{ settled: 1, failures: ['a', 'b'] }])
    await expect(postAccessDiffDrain(bad.db, 10)).rejects.toThrow('drain: a; b')
  })
})
