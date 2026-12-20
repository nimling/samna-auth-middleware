import { describe, expect, it } from 'vitest'
import { ObjectUsage } from './usage.js'
import { fakeDb, silent } from './testkit.js'

describe('ObjectUsage', () => {
  it('counts checks and flushes them sorted through touch_object_usage', async () => {
    const { db, calls } = fakeDb(() => [])
    const usage = new ObjectUsage(db, silent, 60000, 1000)
    usage.add('u2', 'claimius.organization', 'o1')
    usage.add('u1', 'claimius.organization', 'o1')
    usage.add('u1', 'claimius.organization', 'o1')
    await usage.close()
    const call = calls.find((c) => c.text.includes('touch_object_usage'))!
    expect(call.params).toEqual([['u1', 'u2'], ['claimius.organization', 'claimius.organization'], ['o1', 'o1'], [2, 1]])
  })

  it('flushes at the key limit and drops what does not fit', async () => {
    const { db, calls } = fakeDb(() => [])
    const usage = new ObjectUsage(db, silent, 60000, 2)
    usage.add('u', 't', 'a')
    usage.add('u', 't', 'b')
    usage.add('u', 't', 'c')
    await usage.close()
    expect(calls.flatMap((c) => c.params[2] as string[])).toEqual(['a', 'b'])
  })

  it('ignores empty keys and a closed counter', async () => {
    const { db, calls } = fakeDb(() => [])
    const usage = new ObjectUsage(db, silent, 60000, 10)
    usage.add('', 't', 'a')
    await usage.close()
    usage.add('u', 't', 'a')
    await usage.flush()
    expect(calls).toHaveLength(0)
  })

  it('reports a failed flush and goes on', async () => {
    const { db } = fakeDb(() => {
      throw new Error('down')
    })
    const usage = new ObjectUsage(db, silent, 60000, 10)
    usage.add('u', 't', 'a')
    await usage.close()
    expect(silent.lines.some((l) => l.includes('usage flush: down'))).toBe(true)
  })
})
