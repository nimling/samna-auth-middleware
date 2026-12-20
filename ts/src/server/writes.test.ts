import { describe, expect, it } from 'vitest'
import type { AccessClaim } from './access.js'
import { ProphetClient } from './client.js'
import { isKind } from './errors.js'
import { type Handler, fakeDb, jsonResponse } from './testkit.js'
import { ClaimWriter } from './writes.js'

const actor: AccessClaim = {
  user_object_id: 'uo',
  user_id: 'a0000000-0000-4000-8000-00000000000a',
  user_claim_id: 'b0000000-0000-4000-8000-00000000000b',
  claim_id: 'c',
  claim_name: 'Owner',
  access: 15,
  scope: null,
  owner_id: 'd0000000-0000-4000-8000-00000000000d',
  root_id: 'e0000000-0000-4000-8000-00000000000e',
  location_id: null,
  direct_grant: true,
  level: 0
}

function routed(respond: (url: string, init: RequestInit) => Response) {
  const seen: { url: string; init: RequestInit }[] = []
  const { db, calls } = fakeDb(() => [{ id: 'x' }], { env: { SAUTH_ENDPOINT: 'https://p.test' }, routeToProphet: true })
  const client = new ProphetClient(db.config, (async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return respond(url, init)
  }) as unknown as typeof fetch)
  return { writer: new ClaimWriter(db, client), seen, calls }
}

function local(handler: Handler = () => [{ written: { id: 'w' } }]) {
  const { db, calls } = fakeDb(handler, { routeToProphet: false })
  return { writer: new ClaimWriter(db, new ProphetClient(db.config)), calls }
}

describe('ClaimWriter routed to the prophet', () => {
  it('posts a claim stamped from the actor, forwards the user and replays the answer', async () => {
    const { writer, seen, calls } = routed(() => jsonResponse({ id: 'n1', name: 'Read', access: 4 }, { status: 201, headers: { 'SAuth-Seq': '7.1' } }))
    const row = await writer.insertClaim(actor, { name: 'Read', access: 4 })
    expect(row.id).toBe('n1')
    expect(seen[0]!.url).toBe('https://p.test/sam/claim')
    const headers = seen[0]!.init.headers as Record<string, string>
    expect(headers['SAuth-Forwarded-User']).toBe(actor.user_id)
    expect(JSON.parse(seen[0]!.init.body as string)).toMatchObject({
      name: 'Read',
      access: 4,
      owner_id: actor.owner_id,
      root_id: actor.root_id,
      created_by: actor.user_claim_id,
      inherits: true,
      type: 'user'
    })
    expect(calls.some((c) => c.text.includes('INSERT INTO "claimius"."claim"'))).toBe(true)
    expect(calls.some((c) => c.text.includes("set_config('claimius.replay_mode', 'true', true)"))).toBe(true)
  })

  it('patches and deletes a claim, a binding and a grant on the routes of the prophet', async () => {
    const { writer, seen } = routed(() => jsonResponse({ id: 'r' }))
    await writer.updateClaim(actor, 'c1', { name: 'x' })
    await writer.deleteClaim(actor, 'c1')
    await writer.insertBinding(actor, 'c1', { object_id: 'o', object_type: 'claimius.organization' })
    await writer.updateBinding(actor, 'c1', 'b1', { inherits: false })
    await writer.deleteBinding(actor, 'c1', 'b1')
    await writer.insertGrant(actor, 'c1', { user_id: 'u' })
    await writer.updateGrant(actor, 'c1', 'g1', { reason: 'r' })
    await writer.deleteGrant(actor, 'c1', 'g1')
    expect(seen.map((s) => `${s.init.method} ${s.url.replace('https://p.test/sam/', '')}`)).toEqual([
      'PATCH claim/c1',
      'DELETE claim/c1',
      'POST claim/c1/object',
      'PATCH claim/c1/object/b1',
      'DELETE claim/c1/object/b1',
      'POST claim/c1/user',
      'PATCH claim/c1/user/g1',
      'DELETE claim/c1/user/g1'
    ])
  })

  it('maps a forbidden answer to no_access and refuses a missing actor', async () => {
    const { writer } = routed(() => new Response('', { status: 403 }))
    await expect(writer.insertClaim(actor, { name: 'x', access: 4 })).rejects.toSatisfy((e) => isKind(e, 'no_access'))
    await expect(writer.insertClaim(null, { name: 'x', access: 4 })).rejects.toSatisfy((e) => isKind(e, 'no_access'))
  })
})

describe('ClaimWriter on a local database', () => {
  it('calls the write functions with the actor token', async () => {
    const { writer, calls } = local()
    await writer.insertClaim(actor, { name: 'Read', access: 4, level: 2 })
    expect(calls[0]!.text).toContain('claimius.insert_claim($1, $2, $3::int, $4::uuid, $5::uuid, $6::uuid, $7::boolean, $8::claimius.claim_type, $9::int)')
    expect(calls[0]!.params).toEqual(['Read', null, 4, actor.owner_id, actor.root_id, actor.user_claim_id, true, 'user', 2])
    await writer.updateClaim(actor, 'c1', { name: 'N' })
    expect(calls[1]!.text).toContain('claimius.update_claim')
    await writer.deleteClaim(actor, 'c1')
    expect(calls[2]!.params).toEqual(['c1', actor.user_claim_id])
    await writer.insertBinding(actor, 'c1', { object_id: 'o', object_type: 'claimius.organization', scope: { a: 1 } })
    expect(calls[3]!.text).toContain('claimius.insert_claim_object')
    expect(calls[3]!.params[10]).toBe('{"a":1}')
    await writer.updateBinding(actor, 'c1', 'b1', { inherits: false })
    await writer.deleteBinding(actor, 'c1', 'b1')
    await writer.insertGrant(actor, 'c1', { user_id: 'u', options: { samk: { query: true } } })
    expect(calls[6]!.text).toContain('claimius.insert_user_claim')
    expect(calls[6]!.params[7]).toBe('{"samk":{"query":true}}')
    await writer.updateGrant(actor, 'c1', 'g1', { reason: 'r' })
    await writer.deleteGrant(actor, 'c1', 'g1')
    expect(calls.map((c) => c.text.match(/claimius\.(\w+)/)![1])).toEqual([
      'insert_claim',
      'update_claim',
      'delete_claim',
      'insert_claim_object',
      'update_claim_object',
      'delete_claim_object',
      'insert_user_claim',
      'update_user_claim',
      'delete_user_claim'
    ])
  })

  it('refuses a missing actor before touching the database', async () => {
    const { writer, calls } = local()
    await expect(writer.deleteGrant(undefined, 'c', 'g')).rejects.toSatisfy((e) => isKind(e, 'no_access'))
    expect(calls).toHaveLength(0)
  })
})
