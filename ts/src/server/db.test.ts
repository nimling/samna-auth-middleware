import { describe, expect, it, vi } from 'vitest'
import { Db, txOf } from './db.js'
import { RequestSeq } from './cursor.js'
import { isKind } from './errors.js'
import { fakeDb, silent } from './testkit.js'

describe('Db', () => {
  it('reads from the replica and repeats on the primary on 25006', async () => {
    const primary = { query: vi.fn(async () => ({ rows: [{ from: 'primary' }], rowCount: 1 })), on: () => undefined, end: async () => undefined }
    const replica = {
      query: vi.fn(async () => {
        throw Object.assign(new Error('read only'), { code: '25006' })
      }),
      on: () => undefined,
      end: async () => undefined
    }
    const db = new Db({ pool: primary as never, replica: replica as never, logger: silent, routeToProphet: false })
    expect(await db.read('SELECT 1')).toEqual([{ from: 'primary' }])
    expect(replica.query).toHaveBeenCalledTimes(1)
    const other = {
      query: async () => {
        throw new Error('boom')
      },
      on: () => undefined,
      end: async () => undefined
    }
    const failing = new Db({ pool: primary as never, replica: other as never, logger: silent, routeToProphet: false })
    await expect(failing.read('SELECT 1')).rejects.toThrow('boom')
  })

  it('carries the code hash on the connection for one statement and resets it', async () => {
    const hash = 'a'.repeat(64)
    const { db, calls } = fakeDb(() => [{ ok: 1 }])
    await db.query('SELECT 2', [], { codeHash: hash })
    expect(calls.map((c) => c.text)).toEqual(["SELECT set_config('claimius.samk', $1, false)", 'SELECT 2', "SELECT set_config('claimius.samk', '', false)"])
    expect(calls[0]!.params).toEqual([hash])
  })

  it('ignores a code hash that is not 64 hex characters', async () => {
    const { db, calls } = fakeDb(() => [])
    await db.query('SELECT 2', [], { codeHash: "x'; DROP" })
    expect(calls.map((c) => c.text)).toEqual(['SELECT 2'])
  })

  it('commits a transaction and rolls it back on an error', async () => {
    const { db, calls } = fakeDb(() => [])
    await db.tx(async (tx) => {
      await tx.query('SELECT 1')
    })
    expect(calls.map((c) => c.text)).toEqual(['BEGIN', 'SELECT 1', 'COMMIT'])
    await expect(
      db.tx(async () => {
        throw new Error('no')
      })
    ).rejects.toThrow('no')
    expect(calls.at(-1)!.text).toBe('ROLLBACK')
  })

  it('reads the cursor and waits until it reaches a target', async () => {
    let seq = 1
    const { db } = fakeDb(() => [{ last_applied_txid: '3', last_applied_seq: String(seq++) }])
    expect(await db.getSeq()).toEqual({ txid: 3, seq: 1 })
    await db.waitForSeq({ txid: 3, seq: 3 }, 2000)
    const stuck = fakeDb(() => [{ last_applied_txid: 1, last_applied_seq: 1 }])
    await expect(stuck.db.waitForSeq({ txid: 9, seq: 9 }, 120)).rejects.toThrow('timeout waiting for seq 9.9')
    const none = fakeDb(() => [])
    await expect(none.db.getSeq()).rejects.toSatisfy((e) => isKind(e, 'no_disciple_state'))
  })

  it('holds a read until the disciple applied the routed write of the request', async () => {
    const order: string[] = []
    let applied = 0
    const { db } = fakeDb((text) => {
      if (text.includes('disciple_state')) {
        order.push('cursor')
        return [{ last_applied_txid: 5, last_applied_seq: applied++ }]
      }
      order.push('read')
      return []
    }, { routeToProphet: true })
    const seq = new RequestSeq(2000)
    seq.put({ txid: 5, seq: 2 })
    await db.query('SELECT 1', [], { seq })
    expect(order.at(-1)).toBe('read')
    expect(order.filter((o) => o === 'cursor').length).toBeGreaterThanOrEqual(3)
  })

  it('reads anyway after the wait times out, and says so', async () => {
    const { db } = fakeDb((text) => (text.includes('disciple_state') ? [{ last_applied_txid: 1, last_applied_seq: 1 }] : [{ read: 1 }]), { routeToProphet: true })
    const seq = new RequestSeq(100)
    seq.put({ txid: 9, seq: 9 })
    expect(await db.query('SELECT 1', [], { seq })).toEqual([{ read: 1 }])
    expect(silent.lines.some((l) => l.includes('routed write 9.9 not yet applied'))).toBe(true)
  })

  it('does not wait when it is not routed', async () => {
    const { db, calls } = fakeDb(() => [], { routeToProphet: false })
    const seq = new RequestSeq(100)
    seq.put({ txid: 9, seq: 9 })
    await db.query('SELECT 1', [], { seq })
    expect(calls).toHaveLength(1)
  })

  it('holds the advisory lock while the work runs and stops it on the signal', async () => {
    const queries: string[] = []
    const released: unknown[] = []
    const client = {
      query: async (text: string) => {
        queries.push(text)
        return { rows: [{ held: true }], rowCount: 1 }
      },
      release: (arg?: unknown) => released.push(arg)
    }
    const pool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => client, on: () => undefined, end: async () => undefined }
    const db = new Db({ pool: pool as never, logger: silent, routeToProphet: false })
    const controller = new AbortController()
    let worked = false
    const led = db.leadSync(controller.signal, 'key', 20, async (signal) => {
      worked = true
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
    })
    await vi.waitFor(() => expect(queries.filter((q) => q === 'SELECT 1').length).toBeGreaterThan(0))
    controller.abort()
    await led
    expect(worked).toBe(true)
    expect(queries[0]).toContain('pg_try_advisory_lock(hashtextextended($1, 0))')
    expect(released).toContain(true)
  })

  it('does not run the work when another replica holds the lock', async () => {
    let attempts = 0
    const client = {
      query: async () => {
        attempts++
        return { rows: [{ held: false }], rowCount: 1 }
      },
      release: () => undefined
    }
    const pool = { query: async () => ({ rows: [], rowCount: 0 }), connect: async () => client, on: () => undefined, end: async () => undefined }
    const db = new Db({ pool: pool as never, logger: silent, routeToProphet: false })
    const controller = new AbortController()
    const work = vi.fn(async () => undefined)
    const led = db.leadSync(controller.signal, 'key', 10, work)
    await vi.waitFor(() => expect(attempts).toBeGreaterThan(1))
    controller.abort()
    await led
    expect(work).not.toHaveBeenCalled()
  })

  it('shapes execute and query on a transaction', async () => {
    const client = { query: async () => ({ rows: [{ a: 1 }], rowCount: 4 }) }
    const tx = txOf(client as never)
    expect(await tx.query('x')).toEqual([{ a: 1 }])
    expect(await tx.execute('x')).toBe(4)
  })
})
