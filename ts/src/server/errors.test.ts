import { describe, expect, it } from 'vitest'
import { SamnaError, errorText, isKind, sqlState } from './errors.js'

describe('errors', () => {
  it('walks not_home up to conflict and bad_request', () => {
    const err = new SamnaError('not_home', 'the prophet is p2')
    expect(isKind(err, 'not_home')).toBe(true)
    expect(isKind(err, 'conflict')).toBe(true)
    expect(isKind(err, 'bad_request')).toBe(true)
    expect(isKind(err, 'forbidden')).toBe(false)
    expect(err.message).toBe('not the home prophet: the prophet is p2')
  })

  it('does not treat a plain error as a kind', () => {
    expect(isKind(new Error('x'), 'internal')).toBe(false)
  })

  it('reads the sqlstate code and error text', () => {
    expect(sqlState({ code: 'P0403' })).toBe('P0403')
    expect(sqlState(new Error('x'))).toBeUndefined()
    expect(errorText('plain')).toBe('plain')
    expect(errorText(new Error('boom'))).toBe('boom')
  })
})
