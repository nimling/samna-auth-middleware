import { describe, expect, it, vi } from 'vitest'
import { ProphetClient } from './client.js'
import { loadConfig } from './config.js'
import { isKind } from './errors.js'
import { Replica, startSync, syncLockKey } from './sam.js'
import { type Handler, fakeDb, jsonResponse, silent } from './testkit.js'

const env = { SAUTH_ENDPOINT: 'https://p.test', SAUTH_APP_SLUG: 'norms', SAUTH_APP_SECRET: 's' }
const state = { id: 'd0000000-0000-4000-8000-000000000001', last_applied_txid: '5', last_applied_seq: '2', prophet: null, endpoint: null }
const claim = { id: 'c0000000-0000-4000-8000-000000000001', name: 'Read', access: 4 }

function replica(options: { handler?: Handler; fetch: (url: string, init: RequestInit) => Response | Promise<Response>; row?: object | null }) {
  const row = options.row === undefined ? state : options.row
  const handler: Handler = (text, params) => {
    if (text.includes('FROM claimius.disciple_state')) return row ? [row] : []
    if (text.startsWith('UPDATE claimius.disciple_state')) return { rows: [], rowCount: 1 }
    return options.handler ? options.handler(text, params) : [{ id: 'x' }]
  }
  const { db, calls } = fakeDb(handler, { env })
  const urls: string[] = []
  const client = new ProphetClient(db.config, (async (url: string, init: RequestInit) => {
    urls.push(url)
    return options.fetch(url, init)
  }) as unknown as typeof fetch)
  return { r: new Replica(db, client), db, calls, urls }
}

describe('Replica', () => {
  it('names the lock by app slug', () => {
    expect(syncLockKey('norms')).toBe('claimius.disciple_sync:norms')
  })

  it('refuses a disciple that has no state row', async () => {
    const { r } = replica({ row: null, fetch: () => jsonResponse([]) })
    await expect(r.getState()).rejects.toSatisfy((e) => isKind(e, 'no_disciple_state'))
  })

  it('applies a snapshot page in one transaction under replay_mode and binds the prophet', async () => {
    const { r, calls, urls } = replicaWithSnapshot()
    await r.pullSnapshot('', 'reason one')
    expect(urls[0]).toBe(`https://p.test/sam/sync/snapshot?consumer=${state.id}`)
    const texts = calls.map((c) => c.text)
    const begin = texts.indexOf('BEGIN')
    expect(texts.slice(begin, begin + 3)).toEqual(['BEGIN', "SET LOCAL claimius.replay_mode = 'true'", 'SET LOCAL synchronous_commit = off'])
    const update = calls.find((c) => c.text.startsWith('UPDATE claimius.disciple_state'))!
    expect(update.text).toContain('prophet = $1, endpoint = $2')
    expect(update.params).toEqual(['prophet-a', 'https://p.test', 9, 4, 5, 2])
    expect(texts.some((t) => t.includes('INSERT INTO "claimius"."claim"'))).toBe(true)
    const audit = calls.find((c) => c.text.includes('insert_audit'))!
    expect(audit.params[0]).toBe('disciple sync reconcile')
    expect(audit.params[6]).toBe('reason one')
    expect(texts.at(-1)).toBe('COMMIT')
  })

  it('maps a 404 on the snapshot to sync_unreachable', async () => {
    const { r } = replica({ fetch: () => new Response('', { status: 404 }) })
    await expect(r.pullSnapshot('', '')).rejects.toSatisfy((e) => isKind(e, 'sync_unreachable'))
  })

  it('pulls a page past the cursor and moves the cursor to the highest payload', async () => {
    const { r, calls, urls } = replica({
      fetch: () =>
        jsonResponse(
          [
            { txid: 6, seq: 1, operation: 'upsert', event_type: 'claimius.claim', payload: claim },
            { txid: 6, seq: 3, operation: 'delete', event_type: 'claimius.claim', payload: { id: claim.id } }
          ],
          { headers: { 'SAuth-Prophet': 'prophet-a' } }
        )
    })
    expect(await r.pullSync()).toBe(2)
    expect(urls[0]).toBe(`https://p.test/sam/sync/5.2?consumer=${state.id}&wait=25`)
    const update = calls.find((c) => c.text.startsWith('UPDATE claimius.disciple_state'))!
    expect(update.params).toEqual(['prophet-a', 'https://p.test', 6, 3, 5, 2])
  })

  it('does nothing for an empty page on a bound prophet, and binds an empty page on an unbound one', async () => {
    const bound = replica({ row: { ...state, prophet: 'prophet-a', endpoint: 'https://p.test' }, fetch: () => jsonResponse([], { headers: { 'SAuth-Prophet': 'prophet-a' } }) })
    expect(await bound.r.pullSync()).toBe(0)
    expect(bound.calls.some((c) => c.text === 'BEGIN')).toBe(false)
    const unbound = replica({ fetch: () => jsonResponse([], { headers: { 'SAuth-Prophet': 'prophet-a' } }) })
    expect(await unbound.r.pullSync()).toBe(0)
    expect(unbound.calls.some((c) => c.text === 'BEGIN')).toBe(true)
  })

  it('asks for a snapshot when the prophet changed or refuses the cursor', async () => {
    const changed = replica({ row: { ...state, prophet: 'prophet-a', endpoint: 'e' }, fetch: () => jsonResponse([], { headers: { 'SAuth-Prophet': 'prophet-b' } }) })
    await expect(changed.r.pullSync()).rejects.toSatisfy((e) => isKind(e, 'snapshot_required'))
    const refused = replica({ fetch: () => new Response('', { status: 409 }) })
    await expect(refused.r.pullSync()).rejects.toSatisfy((e) => isKind(e, 'snapshot_required'))
  })

  it('keeps not_home and maps 404 to sync_unreachable on the feed', async () => {
    const home = replica({ fetch: () => new Response('', { status: 409, headers: { 'SAuth-Home': 'p2' } }) })
    await expect(home.r.pullSync()).rejects.toSatisfy((e) => isKind(e, 'not_home'))
    const gone = replica({ fetch: () => new Response('', { status: 404 }) })
    await expect(gone.r.pullSync()).rejects.toSatisfy((e) => isKind(e, 'sync_unreachable'))
  })

  it('rolls the page back and names the event and cursor that failed', async () => {
    const { r, calls } = replica({
      handler: (text) => {
        if (text.includes('INSERT INTO "claimius"."claim"')) throw new Error('constraint')
        return [{ id: 'x' }]
      },
      fetch: () => jsonResponse([{ txid: 6, seq: 1, operation: 'upsert', event_type: 'claimius.claim', payload: claim }], { headers: { 'SAuth-Prophet': 'p' } })
    })
    await expect(r.pullSync()).rejects.toThrow('apply claimius.claim seq 6.1: constraint')
    expect(calls.at(-1)!.text).toBe('ROLLBACK')
  })

  it('fails the page when the cursor moved under it', async () => {
    const { r } = replica({
      handler: () => [{ id: 'x' }],
      fetch: () => jsonResponse([{ txid: 6, seq: 1, operation: 'upsert', event_type: 'claimius.claim', payload: claim }], { headers: { 'SAuth-Prophet': 'p' } })
    })
    const moved = new Replica(r.db, r.client)
    vi.spyOn(moved.db, 'tx').mockImplementation(async (work) => work({ query: async () => [], execute: async () => 0 }))
    await expect(moved.pullSync()).rejects.toThrow('cursor moved from 5.2 before the page applied')
  })

  it('moves to the configured endpoint with a snapshot only when they differ', async () => {
    const same = replica({ row: { ...state, prophet: 'p', endpoint: 'https://p.test' }, fetch: () => jsonResponse({ records: [], txid: 1, seq: 1 }) })
    await same.r.move()
    expect(same.urls).toHaveLength(0)
    const none = replica({ row: { ...state, prophet: null, endpoint: null }, fetch: () => jsonResponse({ records: [], txid: 1, seq: 1 }) })
    await none.r.move()
    expect(none.urls).toHaveLength(0)
    const moved = replica({ row: { ...state, prophet: 'old', endpoint: 'https://old.test' }, fetch: () => jsonResponse({ records: [], txid: 1, seq: 1 }, { headers: { 'SAuth-Prophet': 'new' } }) })
    await moved.r.move()
    expect(moved.urls[0]).toContain('https://p.test/sam/sync/snapshot')
    const audit = moved.calls.find((c) => c.text.includes('insert_audit'))!
    expect(audit.params[6]).toBe('moved from prophet old at https://old.test to https://p.test')
  })

  it('removes each orphan binding the function names', async () => {
    const { r, calls } = replica({
      handler: (text) => (text.includes('get_orphan_bindings') ? [{ id: 'b1', claim_id: 'c' }, { id: 'b2', claim_id: 'c' }] : []),
      fetch: () => jsonResponse([])
    })
    expect(await r.cleanOrphans()).toBe(2)
    expect(calls[0]!.params).toEqual(['600 seconds'])
    expect(calls.filter((c) => c.text.startsWith('DELETE FROM claimius.claim_object')).map((c) => c.params[0])).toEqual(['b1', 'b2'])
  })

  it('runs the pull loop: a snapshot for a zero cursor, then drains and cleans, until aborted', async () => {
    const zero = { ...state, last_applied_txid: '0', last_applied_seq: '0' }
    const controller = new AbortController()
    const { r, calls, urls } = replica({
      row: zero,
      handler: (text) => {
        if (text.includes('drain_access_diff')) {
          controller.abort()
          return [{ settled: 0, failures: [] }]
        }
        if (text.includes('get_orphan_bindings')) return []
        return [{ id: 'x' }]
      },
      fetch: (url) => (url.includes('snapshot') ? jsonResponse({ records: [], txid: 3, seq: 1 }, { headers: { 'SAuth-Prophet': 'p' } }) : jsonResponse([], { headers: { 'SAuth-Prophet': 'p' } }))
    })
    await r.pull(controller.signal)
    expect(urls[0]).toContain('sync/snapshot')
    expect(calls.some((c) => c.text.includes('drain_access_diff'))).toBe(true)
    expect(calls.some((c) => c.text.includes('get_orphan_bindings'))).toBe(true)
  })
})

function replicaWithSnapshot() {
  return replica({
    fetch: () =>
      jsonResponse(
        { records: [{ txid: 9, seq: 4, operation: 'upsert', event_type: 'claimius.claim', payload: claim }], txid: 9, seq: 4 },
        { headers: { 'SAuth-Prophet': 'prophet-a' } }
      )
  })
}

describe('startSync', () => {
  it('refuses a second start and a disciple with no state, and stops its jobs', async () => {
    const none = fakeDb(() => [], { env })
    const client = new ProphetClient(loadConfig(env))
    await expect(startSync(none.db, client)).rejects.toSatisfy((e) => isKind(e, 'no_disciple_state'))

    const { db } = fakeDb((text) => (text.includes('disciple_state') ? [state] : text.includes('pg_try_advisory_lock') ? [{ held: false }] : []), { env })
    const handle = await startSync(db, client)
    await expect(startSync(db, client)).rejects.toSatisfy((e) => isKind(e, 'started'))
    await handle.stop()
    const again = await startSync(db, client)
    await again.stop()
    expect(silent.lines.filter((l) => l.includes('take sync lock'))).toHaveLength(0)
  })

  it('runs only the retention job in debug mode', async () => {
    const debugEnv = { ...env, SAUTH_DEBUG_USER_ID: 'a0000000-0000-4000-8000-00000000000a' }
    const keys: unknown[] = []
    const { db } = fakeDb((text, params) => {
      if (text.includes('pg_try_advisory_lock')) keys.push(params[0])
      return [{ held: false }]
    }, { env: debugEnv })
    const handle = await startSync(db, new ProphetClient(loadConfig(debugEnv)))
    await vi.waitFor(() => expect(keys.length).toBeGreaterThan(0))
    await handle.stop()
    expect(new Set(keys)).toEqual(new Set(['claimius.retention']))
  })
})
