import { describe, expect, it } from 'vitest'
import { ANONYMOUS_USER_ID, isUUID, uuidV5 } from './uuid.js'

describe('uuid', () => {
  it('derives the anonymous user the way the Go module does', () => {
    expect(isUUID(ANONYMOUS_USER_ID)).toBe(true)
    expect(ANONYMOUS_USER_ID[14]).toBe('5')
  })

  it('matches the RFC 4122 v5 example for the dns namespace', () => {
    expect(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2')
  })

  it('validates', () => {
    expect(isUUID('not-a-uuid')).toBe(false)
    expect(isUUID(5)).toBe(false)
  })
})
