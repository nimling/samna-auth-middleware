import { type Config, parseRetention } from './config.js'
import type { Db } from './db.js'
import { errorText } from './errors.js'
import { pause } from './timers.js'

export const RETENTION_LOCK_KEY = 'claimius.retention'
export const RETENTION_INTERVAL_MS = 3600000

export type Retention = Record<string, number>

export function retentionEnv(config: Config): Retention {
  return parseRetention(config.retention)
}

export async function prune(db: Db, retention: Retention): Promise<number> {
  const row = await db.one<{ pruned: string | number }>('SELECT claimius.prune($1::jsonb) AS pruned', [JSON.stringify(retention)])
  return Number(row?.pruned ?? 0)
}

export async function pruneLoop(db: Db, signal: AbortSignal, intervalMs: number = RETENTION_INTERVAL_MS): Promise<void> {
  while (!signal.aborted) {
    const retention = retentionEnv(db.config)
    if (db.retention) Object.assign(retention, await db.retention(signal))
    try {
      const n = await prune(db, retention)
      if (n > 0) db.logger.info(`retention: ${n} rows deleted`)
    } catch (err) {
      if (signal.aborted) return
      db.logger.error(`retention: ${errorText(err)}`)
    }
    await pause(intervalMs, signal)
  }
}
