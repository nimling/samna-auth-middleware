import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ACCESS_READ, ACCESS_WRITE, OBJECT_TYPE_ORGANIZATION } from './constants.js'
import {
  getAccess,
  getObjects,
  hasAccess,
  mutationAccess,
  postAccessDiffDrain,
  scopeAccess
} from './access.js'
import { applyEvent } from './apply.js'
import { ProphetClient } from './client.js'
import { cachesOf, getCodeHash, getPublicClaims } from './code.js'
import { loadConfig, poolConfig } from './config.js'
import { Db } from './db.js'
import { isKind } from './errors.js'
import { prune } from './retention.js'
import { Replica, syncLockKey, type SyncPayload } from './sam.js'
import { silent } from './testkit.js'
import { ANONYMOUS_USER_ID } from './uuid.js'
import { ClaimWriter } from './writes.js'

const enabled = process.env.SAUTH_DBTEST === 'disciple'
const iso = '2026-01-01T00:00:00Z'

let db: Db
let replica: Replica

async function put(...events: [string, string, object][]): Promise<void> {
  const from = await db.getSeq()
  const payloads: SyncPayload[] = []
  let seq = from.seq
  for (const [operation, eventType, payload] of events) payloads.push({ txid: from.txid, seq: ++seq, operation, event_type: eventType, payload })
  await replica.applyPage(from, { id: '', cursor: { txid: from.txid, seq }, prophet: '', endpoint: '' }, payloads, '')
}

const org = (id: string, parent = id, level = 0) => ({
  id,
  name: `Org ${id.slice(0, 4)}`,
  type: 'customer',
  private_seed: 'must-not-land',
  sa_owner_id: parent,
  sa_root_id: parent === id ? id : parent,
  sa_level: level,
  sa_created_by: id,
  sa_created_at: iso,
  sa_updated_at: iso
})

const person = (id: string) => ({ id, user_id: id, first_name: 'T', type: 'user', status: 'active', sa_created_at: iso, sa_updated_at: iso })

const claim = (id: string, owner: string, access: number, level = 0) => ({
  id,
  name: `claim ${access}`,
  sa_access: access,
  inherits: true,
  type: 'user',
  level,
  sa_owner_id: owner,
  sa_root_id: owner,
  sa_created_at: iso,
  sa_updated_at: iso
})

const binding = (id: string, claimId: string, owner: string, objectId: string) => ({
  id,
  claim_id: claimId,
  object_id: objectId,
  object_type: OBJECT_TYPE_ORGANIZATION,
  inherits: true,
  sa_owner_id: owner,
  sa_root_id: owner,
  sa_created_at: iso,
  sa_updated_at: iso
})

const grant = (id: string, claimId: string, userId: string, owner: string, options?: object) => ({
  id,
  claim_id: claimId,
  user_id: userId,
  sa_owner_id: owner,
  sa_created_by: userId,
  sa_created_at: iso,
  sa_updated_at: iso,
  ...(options ? { options } : {})
})

describe.skipIf(!enabled)('against a disciple database', () => {
  beforeAll(async () => {
    db = new Db({ pool: new pg.Pool(poolConfig()), logger: silent, config: loadConfig({ SAUTH_APP_SLUG: 'tsdisciple' }), routeToProphet: false })
    await db.query('SELECT claimius.upsert_disciple_state($1)', ['tsdisciple'])
    replica = new Replica(db, new ProphetClient(db.config))
  })

  afterAll(async () => {
    await db?.close()
  })

  it('derives the anonymous user id the way claimius does', async () => {
    const row = await db.one<{ id: string }>('SELECT claimius.anonymous_user_id() AS id')
    expect(row?.id).toBe(ANONYMOUS_USER_ID)
  })

  it('commits a page whole or rolls the whole page back', async () => {
    const from = await db.getSeq()
    const kept = randomUUID()
    const lost = randomUUID()
    const bad: SyncPayload[] = [
      { txid: from.txid, seq: from.seq + 1, operation: 'upsert', event_type: 'claimius.organization', payload: org(lost) },
      { txid: from.txid, seq: from.seq + 2, operation: 'upsert', event_type: 'claimius.unknown', payload: {} }
    ]
    const to = (seq: number) => ({ id: '', cursor: { txid: from.txid, seq }, prophet: '', endpoint: '' })
    await expect(replica.applyPage(from, to(from.seq + 2), bad, '')).rejects.toThrow('apply claimius.unknown')
    expect((await db.query('SELECT 1 FROM claimius.organization WHERE id = $1', [lost])).length).toBe(0)
    expect(await db.getSeq()).toEqual(from)

    const good: SyncPayload[] = [{ txid: from.txid, seq: from.seq + 1, operation: 'upsert', event_type: 'claimius.organization', payload: org(kept) }]
    await replica.applyPage(from, to(from.seq + 1), good, '')
    expect((await db.query('SELECT 1 FROM claimius.organization WHERE id = $1', [kept])).length).toBe(1)
    expect(await db.getSeq()).toEqual({ txid: from.txid, seq: from.seq + 1 })
    await expect(replica.applyPage(from, to(from.seq + 1), good, '')).rejects.toThrow('cursor moved from')
  })

  it('never writes the columns the disciple does not hold', async () => {
    const id = randomUUID()
    await put(['upsert', 'claimius.organization', org(id)])
    const row = await db.one<{ private_seed: string | null }>('SELECT private_seed FROM claimius.organization WHERE id = $1', [id])
    expect(row?.private_seed).not.toBe('must-not-land')
  })

  it('writes a reconcile audit row with the page', async () => {
    const from = await db.getSeq()
    await replica.applyPage(from, { id: '', cursor: { txid: from.txid, seq: from.seq + 1 }, prophet: '', endpoint: '' }, [], `reconcile ${randomUUID()}`)
    const row = await db.one<{ message: string; operation: string }>("SELECT message, operation FROM claimius.audit WHERE operation = 'disciple sync reconcile' ORDER BY sa_created_at DESC LIMIT 1")
    expect(row?.message).toMatch(/^reconcile /)
  })

  it('makes a feed grant readable through get_access, get_objects and mutation_access, and a deny wins by level', async () => {
    const root = randomUUID()
    const child = randomUUID()
    const reader = randomUUID()
    const denied = randomUUID()
    const nobody = randomUUID()
    const read = randomUUID()
    const deny = randomUUID()
    await put(
      ['upsert', 'claimius.organization', org(root)],
      ['upsert', 'claimius.organization', org(child, root, 1)],
      ['upsert', 'claimius.samna_user', person(reader)],
      ['upsert', 'claimius.samna_user', person(denied)],
      ['upsert', 'claimius.samna_user', person(nobody)],
      ['upsert', 'claimius.claim', claim(read, root, 4)],
      ['upsert', 'claimius.claim', claim(deny, root, 20, 5)],
      ['upsert', 'claimius.claim_object', binding(randomUUID(), read, root, root)],
      ['upsert', 'claimius.claim_object', binding(randomUUID(), deny, root, root)],
      ['upsert', 'claimius.user_claim', grant(randomUUID(), read, reader, root)],
      ['upsert', 'claimius.user_claim', grant(randomUUID(), read, denied, root)],
      ['upsert', 'claimius.user_claim', grant(randomUUID(), deny, denied, root)]
    )
    const got = await getAccess(db, reader, child, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)
    expect(got.access & ACCESS_READ).toBe(ACCESS_READ)
    expect(got.root_id).toBe(root)
    expect(await hasAccess(db, reader, child, OBJECT_TYPE_ORGANIZATION, ACCESS_WRITE)).toBe(false)
    expect(await hasAccess(db, nobody, child, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).toBe(false)
    expect(await hasAccess(db, denied, child, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).toBe(false)
    const listed = await getObjects(db, reader, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)
    expect(listed.map((o) => o.object_id).sort()).toEqual([root, child].sort())
    await expect(mutationAccess(db, reader, child, OBJECT_TYPE_ORGANIZATION, ACCESS_WRITE)).rejects.toSatisfy((e) => isKind(e, 'no_access'))
    await expect(mutationAccess(db, reader, randomUUID(), OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).rejects.toSatisfy((e) => isKind(e, 'not_found') || isKind(e, 'no_access'))
    expect((await mutationAccess(db, reader, child, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).user_claim_id).toBeTruthy()
    await db.usage.flush()
    expect(await postAccessDiffDrain(db, 1000)).toBeGreaterThanOrEqual(0)
  })

  it('reads a grant by scope, with no object', async () => {
    const root = randomUUID()
    const user = randomUUID()
    const page = randomUUID()
    await put(
      ['upsert', 'claimius.organization', org(root)],
      ['upsert', 'claimius.samna_user', person(user)],
      ['upsert', 'claimius.claim', claim(page, root, 4)],
      ['upsert', 'claimius.claim_object', { id: randomUUID(), claim_id: page, scope: { page: { reports: true } }, inherits: true, sa_owner_id: root, sa_root_id: root, sa_created_at: iso, sa_updated_at: iso }],
      ['upsert', 'claimius.user_claim', grant(randomUUID(), page, user, root)]
    )
    const claims = await scopeAccess(db, user, '$.page.reports', ACCESS_READ)
    expect(claims).toHaveLength(1)
    expect(claims[0]!.objects![0]!.scope).toEqual({ page: { reports: true } })
    expect(await scopeAccess(db, user, '$.page.other', ACCESS_READ)).toEqual([])
  })

  it('serves a public grant with a code only while the hash is on the connection', async () => {
    const root = randomUUID()
    const open = randomUUID()
    const value = `code-${randomUUID()}`
    const hash = getCodeHash(value)
    await put(
      ['upsert', 'claimius.organization', org(root)],
      ['upsert', 'claimius.claim', claim(open, root, 4)],
      ['upsert', 'claimius.claim_object', binding(randomUUID(), open, root, root)],
      ['upsert', 'claimius.user_claim', grant(randomUUID(), open, ANONYMOUS_USER_ID, root, { samk: { hash, query: true, header: true, cookie: false } })]
    )
    cachesOf(db).clear()
    const publicClaims = await getPublicClaims(db)
    expect(publicClaims.find(hash)?.bindings.map((b) => b.objectId)).toContain(root)
    expect(await hasAccess(db, ANONYMOUS_USER_ID, root, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).toBe(false)
    expect(await hasAccess(db, ANONYMOUS_USER_ID, root, OBJECT_TYPE_ORGANIZATION, ACCESS_READ, { codeHash: hash })).toBe(true)
    expect(await hasAccess(db, ANONYMOUS_USER_ID, root, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).toBe(false)
    const carried = await db.one<{ v: string }>("SELECT current_setting('claimius.samk', true) AS v", [], { codeHash: hash })
    expect(carried?.v).toBe(hash)
    const after = await db.one<{ v: string }>("SELECT coalesce(current_setting('claimius.samk', true), '') AS v")
    expect(after?.v).toBe('')
  })

  it('removes a retired organization on the feed and a deleted claim', async () => {
    const root = randomUUID()
    const gone = randomUUID()
    await put(['upsert', 'claimius.organization', org(root)], ['upsert', 'claimius.claim', claim(gone, root, 4)])
    await put(['delete', 'claimius.organization', { id: root, app_id: randomUUID() }], ['delete', 'claimius.claim', { id: gone }])
    expect((await db.query('SELECT sa_deleted_at FROM claimius.organization WHERE id = $1', [root]))[0]!.sa_deleted_at).not.toBeNull()
    expect((await db.query('SELECT 1 FROM claimius.claim WHERE id = $1', [gone])).length).toBe(0)
  })

  it('prunes through claimius.prune', async () => {
    expect(await prune(db, { audit_days: 3650 })).toBeGreaterThanOrEqual(0)
  })

  it('names orphan bindings and removes them', async () => {
    expect(await replica.cleanOrphans()).toBeGreaterThanOrEqual(0)
  })

  it('writes a claim, a binding and a grant through the write functions when not routed', async () => {
    const root = randomUUID()
    const actor = randomUUID()
    const target = randomUUID()
    const owner = randomUUID()
    await put(
      ['upsert', 'claimius.organization', org(root)],
      ['upsert', 'claimius.samna_user', person(actor)],
      ['upsert', 'claimius.samna_user', person(target)],
      ['upsert', 'claimius.claim', claim(owner, root, 15)],
      ['upsert', 'claimius.claim_object', binding(randomUUID(), owner, root, root)],
      ['upsert', 'claimius.user_claim', grant(randomUUID(), owner, actor, root)]
    )
    const ac = await mutationAccess(db, actor, root, OBJECT_TYPE_ORGANIZATION, 1)
    const writer = new ClaimWriter(db, new ProphetClient(db.config))
    const made = await writer.insertClaim(ac, { name: 'Written', access: 4 })
    expect(made.id).toBeTruthy()
    const bound = await writer.insertBinding(ac, made.id, { object_id: root, object_type: OBJECT_TYPE_ORGANIZATION })
    expect(bound.claim_id).toBe(made.id)
    const granted = await writer.insertGrant(ac, made.id, { user_id: target, owner_id: root })
    expect(granted.user_id).toBe(target)
    expect(await hasAccess(db, target, root, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).toBe(true)
    await writer.deleteGrant(ac, made.id, granted.id)
    expect(await hasAccess(db, target, root, OBJECT_TYPE_ORGANIZATION, ACCESS_READ)).toBe(false)
    const renamed = await writer.updateClaim(ac, made.id, { name: 'Renamed' })
    expect(renamed.name).toBe('Renamed')
    await writer.deleteBinding(ac, made.id, bound.id)
    await writer.deleteClaim(ac, made.id)
  })

  it('lets only one of two consumers lead a lock key', async () => {
    const other = new Db({ pool: new pg.Pool(poolConfig()), logger: silent, config: db.config, routeToProphet: false })
    const key = syncLockKey(`dbtest-${randomUUID()}`)
    const controller = new AbortController()
    const ran: string[] = []
    const lead = (d: Db, name: string) =>
      d.leadSync(controller.signal, key, 50, async (signal) => {
        ran.push(name)
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
      })
    const both = Promise.all([lead(db, 'a'), lead(other, 'b')])
    await new Promise((resolve) => setTimeout(resolve, 400))
    controller.abort()
    await both
    await other.close()
    expect(ran).toHaveLength(1)
  })

  it('applies a replayed event outside a page the way a routed write does', async () => {
    const root = randomUUID()
    await db.tx(async (tx) => {
      await tx.query("SELECT set_config('claimius.replay_mode', 'true', true)")
      await applyEvent(tx, 'upsert', 'claimius.organization', org(root))
    })
    expect((await db.query('SELECT 1 FROM claimius.organization WHERE id = $1', [root])).length).toBe(1)
  })

  it('stores a user whose sync event carries a jsonb null profile as the jsonb null, the way the Go disciple does', async () => {
    const id = randomUUID()
    await put(['upsert', 'claimius.samna_user', { ...person(id), profile: null }])
    const row = await db.one<{ kind: string }>('SELECT jsonb_typeof(profile) AS kind FROM claimius.samna_user WHERE id = $1', [id])
    expect(row?.kind).toBe('null')
    await put(['upsert', 'claimius.samna_user', { ...person(id), profile: { bio: 'x' } }])
    const next = await db.one<{ profile: object }>('SELECT profile FROM claimius.samna_user WHERE id = $1', [id])
    expect(next?.profile).toEqual({ bio: 'x' })
  })
})
