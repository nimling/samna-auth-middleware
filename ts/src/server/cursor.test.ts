import { describe, expect, it } from 'vitest'
import { RequestSeq, cursorIsZero, cursorLess, cursorOf, cursorString, parseCursor } from './cursor.js'

describe('cursor', () => {
  it('orders by txid then seq', () => {
    expect(cursorLess({ txid: 1, seq: 9 }, { txid: 2, seq: 0 })).toBe(true)
    expect(cursorLess({ txid: 2, seq: 1 }, { txid: 2, seq: 2 })).toBe(true)
    expect(cursorLess({ txid: 2, seq: 2 }, { txid: 2, seq: 2 })).toBe(false)
  })

  it('formats and parses txid.seq', () => {
    expect(cursorString({ txid: 12, seq: 3 })).toBe('12.3')
    expect(parseCursor('12.3')).toEqual({ txid: 12, seq: 3 })
    expect(() => parseCursor('12')).toThrow('want <txid>.<seq>')
    expect(() => parseCursor('a.1')).toThrow('bad txid')
    expect(() => parseCursor('1.-2')).toThrow('bad seq')
  })

  it('reads bigint strings from the database', () => {
    expect(cursorOf('7', '8')).toEqual({ txid: 7, seq: 8 })
    expect(cursorIsZero(cursorOf(null, undefined))).toBe(true)
  })

  it('keeps the greatest seq a request saw', () => {
    const seq = new RequestSeq(1000)
    seq.put({ txid: 2, seq: 1 })
    seq.put({ txid: 1, seq: 9 })
    expect(seq.get()).toEqual({ txid: 2, seq: 1 })
  })
})
