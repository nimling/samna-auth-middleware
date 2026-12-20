import { describe, expect, it } from 'vitest'
import { TABLES, applyEvent, claimAreas, presentRow } from './apply.js'
import { fakeDb } from './testkit.js'

const claimId = '10000000-0000-4000-8000-000000000001'
const userId = '20000000-0000-4000-8000-000000000002'
const objectId = '30000000-0000-4000-8000-000000000003'

describe('applyEvent', () => {
  it('upserts only the columns the payload carries, under their column names', async () => {
    const { db, calls } = fakeDb(() => [{ id: claimId }])
    await applyEvent(db, 'upsert', 'claimius.claim', { id: claimId, name: 'Read', access: 4, owner_id: objectId, app_id: 'x' })
    const insert = calls[0]!
    expect(insert.text).toContain('INSERT INTO "claimius"."claim" AS t ("id", "name", "sa_access", "sa_owner_id")')
    expect(insert.text).toContain('jsonb_populate_record(NULL::"claimius"."claim", $1::jsonb)')
    expect(insert.text).toContain('IS DISTINCT FROM')
    expect(JSON.parse(insert.params[0] as string)).toEqual({ id: claimId, name: 'Read', sa_access: 4, sa_owner_id: objectId })
  })

  it('never writes the app id, txid or the columns the disciple does not hold', () => {
    const row = presentRow(TABLES['claimius.organization']!, { id: 'i', private_seed: 'x', provider_id: 'y', txid: 1, app_id: 'a', name: 'n' })
    expect(row).toEqual({ id: 'i', name: 'n' })
  })

  it('does nothing and raises no area when the row did not change', async () => {
    const { db, calls } = fakeDb(() => [])
    await applyEvent(db, 'upsert', 'claimius.claim', { id: claimId, name: 'Read' })
    expect(calls).toHaveLength(1)
  })

  it('raises the claim area for a claim, a grant and a binding of a claim', async () => {
    const { db, calls } = fakeDb(() => [{ id: 'x' }])
    await applyEvent(db, 'upsert', 'claimius.user_claim', { id: 'g', claim_id: claimId, user_id: userId })
    expect(calls[1]!.text).toContain('claimius._raise_claim_diff')
    expect(calls[1]!.params).toEqual([claimId, userId])
  })

  it('raises the object diff for a binding on an application object, and no claim area', async () => {
    const { db, calls } = fakeDb(() => [{ id: 'x' }])
    await applyEvent(db, 'upsert', 'claimius.claim_object', { id: 'b', claim_id: claimId, object_id: objectId, object_type: 'claimius.organization' })
    expect(calls).toHaveLength(2)
    expect(calls[1]!.text).toContain('claimius._raise_object_diff')
    expect(calls[1]!.params).toEqual(['claimius.organization', objectId])
  })

  it('raises both claim areas for a binding on a claim', () => {
    expect(claimAreas('claimius.claim_object', { claim_id: claimId, object_id: objectId, object_type: 'claimius.claim' })).toEqual([claimId, objectId])
    expect(claimAreas('claimius.claim', { id: claimId })).toEqual([claimId])
    expect(claimAreas('claimius.organization', { id: claimId })).toEqual([])
  })

  it('hard deletes a claim and retires an organization', async () => {
    const { db, calls } = fakeDb(() => [])
    await applyEvent(db, 'delete', 'claimius.claim', { id: claimId })
    expect(calls[0]!.text).toBe('DELETE FROM "claimius"."claim" WHERE id = $1::uuid')
    await applyEvent(db, 'delete', 'claimius.organization', { id: claimId })
    expect(calls[2]!.text).toContain('UPDATE "claimius"."organization" SET sa_deleted_at = now()')
  })

  it('inserts an audit row once', async () => {
    const { db, calls } = fakeDb(() => [{ id: 'a' }])
    await applyEvent(db, 'upsert', 'claimius.audit', { id: 'a', operation: 'insert', message: 'm' })
    expect(calls[0]!.text).toContain('ON CONFLICT DO NOTHING')
  })

  it('skips the app row, refuses an unknown type and operation', async () => {
    const { db, calls } = fakeDb(() => [])
    await applyEvent(db, 'upsert', 'claimius.samna_app', { id: 'x' })
    expect(calls).toHaveLength(0)
    await expect(applyEvent(db, 'upsert', 'claimius.nope', { id: 'x' })).rejects.toThrow('unknown event_type for upsert: claimius.nope')
    await expect(applyEvent(db, 'delete', 'claimius.audit', { id: claimId })).rejects.toThrow('delete not supported')
    await expect(applyEvent(db, 'merge', 'claimius.claim', { id: 'x' })).rejects.toThrow('unknown sync operation: merge')
    await expect(applyEvent(db, 'delete', 'claimius.claim', { id: 'not-a-uuid' })).rejects.toThrow('unmarshal id')
    await expect(applyEvent(db, 'upsert', 'claimius.claim', null)).rejects.toThrow('not an object')
  })

  it('clears the caches when a code, a claim or a grant arrives', async () => {
    const { db } = fakeDb(() => [{ id: 'x' }])
    const seen: string[] = []
    const hooks = { onClaimChange: () => seen.push('x') }
    await applyEvent(db, 'upsert', 'claimius.code', { id: 'c', hash: 'h' }, hooks)
    await applyEvent(db, 'upsert', 'claimius.claim', { id: 'c', name: 'n' }, hooks)
    await applyEvent(db, 'upsert', 'claimius.user_claim', { id: 'c', claim_id: claimId }, hooks)
    await applyEvent(db, 'upsert', 'claimius.organization', { id: 'c', name: 'n' }, hooks)
    expect(seen).toHaveLength(3)
  })

  it('accepts the json names a routed answer carries', () => {
    expect(presentRow(TABLES['claimius.claim']!, { id: 'i', access: 4, owner_id: 'o', deleted_at: null })).toEqual({
      id: 'i',
      sa_access: 4,
      sa_owner_id: 'o',
      sa_deleted_at: null
    })
  })
})
