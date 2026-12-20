import { describe, expect, it } from 'vitest'
import { OBJECT_TYPE_CODE } from './constants.js'
import { ProphetClient } from './client.js'
import {
  PublicClaims,
  acceptsCode,
  applyReplayed,
  cachesOf,
  codeLive,
  getCodeAccess,
  getCodeHash,
  getPublicClaims,
  redeemCode
} from './code.js'
import { loadConfig } from './config.js'
import { isKind } from './errors.js'
import { fakeDb, jsonResponse } from './testkit.js'

const hash = getCodeHash('secret-code')

describe('code', () => {
  it('hashes with sha256 hex', () => {
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(getCodeHash('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  })

  it('groups the public claim rows per claim and caches them', async () => {
    const { db, calls } = fakeDb(() => [
      { claim_id: 'c1', options: { samk: { hash, query: true, header: false, cookie: true } }, starts_at: null, ends_at: null, object_type: 'claimius.organization', object_id: 'o1', inherits: true },
      { claim_id: 'c1', options: { samk: { hash, query: true, header: false, cookie: true } }, starts_at: null, ends_at: null, object_type: 'claimius.location', object_id: 'o2', inherits: false },
      { claim_id: 'c2', options: null, starts_at: null, ends_at: null, object_type: null, object_id: null, inherits: null }
    ])
    const claims = await getPublicClaims(db)
    expect(claims.length).toBe(2)
    expect(claims.find(hash)?.bindings).toHaveLength(2)
    await getPublicClaims(db)
    expect(calls).toHaveLength(1)
    cachesOf(db).clearClaims()
    await getPublicClaims(db)
    expect(calls).toHaveLength(2)
  })

  it('accepts a code only through the carriers the grant names', () => {
    const claim = { claimId: 'c', samk: { hash, query: true, header: false, cookie: true }, startsAt: null, endsAt: null, bindings: [] }
    expect(acceptsCode(claim, hash, { query: true, header: false, cookie: false })).toBe(true)
    expect(acceptsCode(claim, hash, { query: false, header: true, cookie: false })).toBe(false)
    expect(acceptsCode(claim, 'other', { query: true, header: true, cookie: true })).toBe(false)
    expect(new PublicClaims([claim]).find('x')).toBeNull()
  })

  it('judges a code live by revocation, window and use', () => {
    const now = new Date('2026-06-01T00:00:00Z')
    const base = { id: 'i', kind: 'invite', claim_id: 'c', object_id: null, object_type: null, data: null, starts_at: null, ends_at: null, count: 0, used_count: 0, revoked_at: null, owner_id: 'o' }
    expect(codeLive(base, now)).toBe(true)
    expect(codeLive({ ...base, revoked_at: '2026-01-01' }, now)).toBe(false)
    expect(codeLive({ ...base, starts_at: '2026-07-01T00:00:00Z' }, now)).toBe(false)
    expect(codeLive({ ...base, ends_at: '2026-05-01T00:00:00Z' }, now)).toBe(false)
    expect(codeLive({ ...base, count: 2, used_count: 2 }, now)).toBe(false)
    expect(codeLive(null, now)).toBe(false)
  })

  it('reads a code through get_code and caches it', async () => {
    const live = { id: 'i', kind: 'invite', claim_id: 'c', object_id: null, object_type: null, data: null, starts_at: null, ends_at: null, count: 0, used_count: 0, revoked_at: null, owner_id: 'o' }
    const { db, calls } = fakeDb(() => [{ code: live }])
    expect((await getCodeAccess(db, 'secret-code')).id).toBe('i')
    await getCodeAccess(db, 'secret-code')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.params).toEqual([hash])
  })

  it('answers code_invalid for an unknown code', async () => {
    const { db } = fakeDb(() => [{ code: null }])
    await expect(getCodeAccess(db, 'nope')).rejects.toSatisfy((e) => isKind(e, 'code_invalid'))
  })

  it('redeems through the prophet and replays the code and the grant', async () => {
    const { db, calls } = fakeDb(() => [{ id: 'x' }], { routeToProphet: true })
    const seen: string[] = []
    const client = new ProphetClient(loadConfig({ SAUTH_ENDPOINT: 'https://p.test' }), (async (url: string, init: RequestInit) => {
      seen.push(`${init.method} ${url} ${String(init.body)}`)
      return jsonResponse({ code: { id: 'c1', hash }, user_claim: { id: 'g1', claim_id: 'cl', user_id: 'u' } })
    }) as unknown as typeof fetch)
    const grant = await redeemCode(db, client, 'secret-code', 'u')
    expect(grant.id).toBe('g1')
    expect(seen[0]).toBe(`POST https://p.test/sam/code/redeem {"hash":"${hash}","user_id":"u"}`)
    expect(calls.some((c) => c.text.includes('BEGIN'))).toBe(true)
    expect(calls.some((c) => c.text.includes('"claimius"."code"'))).toBe(true)
    expect(calls.some((c) => c.text.includes('"claimius"."user_claim"'))).toBe(true)
  })

  it('maps a refused redeem to code_invalid', async () => {
    const { db } = fakeDb(() => [], { routeToProphet: true })
    const client = new ProphetClient(loadConfig({ SAUTH_ENDPOINT: 'https://p.test' }), (async () => new Response('', { status: 404 })) as unknown as typeof fetch)
    await expect(redeemCode(db, client, 'x', 'u')).rejects.toSatisfy((e) => isKind(e, 'code_invalid'))
  })

  it('redeems locally through redeem_code when not routed', async () => {
    const { db, calls } = fakeDb(() => [{ redeemed: { code: {}, user_claim: { id: 'g' } } }], { routeToProphet: false })
    const client = new ProphetClient(loadConfig({}))
    expect((await redeemCode(db, client, 'x', 'u')).id).toBe('g')
    expect(calls[0]!.text).toContain('claimius.redeem_code')
    const denied = fakeDb(() => {
      throw Object.assign(new Error('x'), { code: 'P0403' })
    }, { routeToProphet: false })
    await expect(redeemCode(denied.db, client, 'x', 'u')).rejects.toSatisfy((e) => isKind(e, 'code_invalid'))
  })

  it('replays events under replay_mode in one transaction', async () => {
    const { db, calls } = fakeDb(() => [{ id: 'x' }])
    await applyReplayed(db, [{ eventType: OBJECT_TYPE_CODE, raw: { id: 'c', hash: 'h' } }])
    const texts = calls.map((c) => c.text)
    expect(texts[0]).toBe('BEGIN')
    expect(texts[1]).toContain("set_config('claimius.replay_mode', 'true', true)")
    expect(texts.at(-2)).toContain("set_config('claimius.replay_mode', 'false', true)")
    expect(texts.at(-1)).toBe('COMMIT')
  })
})
