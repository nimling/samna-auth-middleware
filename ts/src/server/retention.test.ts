import { describe, expect, it, vi } from 'vitest'
import { loadConfig } from './config.js'
import { prune, pruneLoop, retentionEnv } from './retention.js'
import { fakeDb } from './testkit.js'

describe('retention', () => {
  it('reads SAUTH_RETENTION', () => {
    expect(retentionEnv(loadConfig({ SAUTH_RETENTION: '{"audit_days":5,"size_mb":10}' }))).toEqual({ audit_days: 5, size_mb: 10 })
    expect(retentionEnv(loadConfig({}))).toEqual({})
  })

  it('runs claimius.prune with the settings as jsonb', async () => {
    const { db, calls } = fakeDb(() => [{ pruned: '3' }])
    expect(await prune(db, { audit_days: 1 })).toBe(3)
    expect(calls[0]!.text).toBe('SELECT claimius.prune($1::jsonb) AS pruned')
    expect(calls[0]!.params).toEqual(['{"audit_days":1}'])
  })

  it('lets the app override the env and stops on the signal', async () => {
    const { db, calls } = fakeDb(() => [{ pruned: 0 }], { env: { SAUTH_RETENTION: '{"audit_days":5,"log_days":9}' } })
    db.retention = () => ({ audit_days: 1 })
    const controller = new AbortController()
    const looping = pruneLoop(db, controller.signal, 60000)
    await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0))
    controller.abort()
    await looping
    expect(JSON.parse(calls[0]!.params[0] as string)).toEqual({ audit_days: 1, log_days: 9 })
  })
})
