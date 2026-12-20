import { describe, expect, it } from 'vitest'
import { ACCESS_READ, OBJECT_TYPE_ORGANIZATION } from './constants.js'
import { Disciple } from './disciple.js'
import { isKind } from './errors.js'
import { type Handler, fakeDb, silent } from './testkit.js'

const user = 'a0000000-0000-4000-8000-00000000000a'
const org = '10000000-0000-4000-8000-000000000001'
const env = { SAUTH_DEBUG_USER_ID: user, SAUTH_APP_SLUG: 'norms' }

const grant = { user_object_id: 'uo', user_claim_id: 'uc', claim_id: 'c', claim_name: 'n', sa_access: 4, sa_owner_id: org, sa_root_id: org, direct_grant: true, level: 0 }

async function create(handler: Handler) {
  const { db, calls } = fakeDb(handler, { env })
  const disciple = await Disciple.create({ db, env, logger: silent })
  return { disciple, calls }
}

describe('Disciple', () => {
  it('opens on the public claims of the database it is handed', async () => {
    const { calls } = await create(() => [])
    expect(calls[0]!.text).toContain('claimius.get_public_claims')
  })

  it('answers a request with the user and the access to one object', async () => {
    const { disciple, calls } = await create((text) => (text.includes('get_access') ? [grant] : []))
    const guarded = await disciple.guard({ method: 'GET', url: '/x', headers: {} }, { objectId: org, objectType: OBJECT_TYPE_ORGANIZATION, requiredAccess: ACCESS_READ })
    expect(guarded.auth).toMatchObject({ ok: true, userId: user, source: 'debug' })
    expect(guarded.access).toMatchObject({ access: 4, owner_id: org })
    expect(calls.some((c) => c.text.includes('claimius.get_access'))).toBe(true)
  })

  it('answers a null access, not an error, when nothing is granted', async () => {
    const { disciple } = await create(() => [])
    const guarded = await disciple.guard({ method: 'GET', url: '/x', headers: {} }, { objectId: org, objectType: OBJECT_TYPE_ORGANIZATION })
    expect(guarded.auth.ok).toBe(true)
    expect(guarded.access).toBeNull()
    expect((await disciple.guard({ method: 'GET', url: '/x', headers: {} })).access).toBeNull()
  })

  it('exposes the lookups of the access module', async () => {
    const { disciple } = await create((text) => {
      if (text.includes('get_objects')) return [{ object_id: org, sa_access: 4, sa_owner_id: org, sa_root_id: org }]
      if (text.includes('get_scope_access') || text.includes('get_user_access')) return []
      return [grant]
    })
    expect((await disciple.getAccess(user, org, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).access).toBe(4)
    expect(await disciple.hasAccess(user, org, OBJECT_TYPE_ORGANIZATION)).toBe(true)
    expect((await disciple.getObjects(user, OBJECT_TYPE_ORGANIZATION))[0]!.object_id).toBe(org)
    expect((await disciple.mutationAccess(user, org, OBJECT_TYPE_ORGANIZATION, 2)).root_id).toBe(org)
    expect((await disciple.getDirectAccess(user, org, OBJECT_TYPE_ORGANIZATION)).root_id).toBe(org)
    expect(await disciple.scopeAccess(user, '$.page')).toEqual([])
    await expect(disciple.userAccess(user, 'x')).rejects.toSatisfy((e) => isKind(e, 'no_access'))
  })

  it('starts the retention job in debug mode and closes cleanly', async () => {
    const { disciple } = await create((text) => (text.includes('pg_try_advisory_lock') ? [{ held: false }] : []))
    const handle = await disciple.start()
    await handle.stop()
    await disciple.close()
  })
})
