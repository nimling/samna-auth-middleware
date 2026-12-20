import type { Logger } from './config.js'
import type { Queryable } from './db.js'
import { errorText } from './errors.js'

export const USAGE_FLUSH_INTERVAL_MS = 10000
export const USAGE_FLUSH_KEYS = 1000

interface UsageEntry {
  userId: string
  objectType: string
  objectId: string
  count: number
}

export class ObjectUsage {
  private counts = new Map<string, UsageEntry>()
  private timer: NodeJS.Timeout | undefined
  private flushing: Promise<void> = Promise.resolve()
  private closed = false

  constructor(
    private readonly db: Queryable,
    private readonly logger: Logger,
    intervalMs: number = USAGE_FLUSH_INTERVAL_MS,
    private readonly limit: number = USAGE_FLUSH_KEYS
  ) {
    this.timer = setInterval(() => void this.flush(), intervalMs)
    this.timer.unref()
  }

  add(userId: string, objectType: string, objectId: string): void {
    if (this.closed || !userId || !objectId || !objectType) return
    const key = `${userId}|${objectType}|${objectId}`
    const held = this.counts.get(key)
    if (held) held.count++
    else if (this.counts.size < this.limit) this.counts.set(key, { userId, objectType, objectId, count: 1 })
    if (this.counts.size >= this.limit) void this.flush()
  }

  flush(): Promise<void> {
    this.flushing = this.flushing.then(() => this.post())
    return this.flushing
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    await this.flush()
  }

  private async post(): Promise<void> {
    const counted = [...this.counts.values()].sort((a, b) =>
      `${a.userId}|${a.objectType}|${a.objectId}`.localeCompare(`${b.userId}|${b.objectType}|${b.objectId}`)
    )
    this.counts = new Map()
    if (counted.length === 0) return
    try {
      await this.db.query('SELECT claimius.touch_object_usage($1::uuid[], $2::text[], $3::uuid[], $4::bigint[])', [
        counted.map((e) => e.userId),
        counted.map((e) => e.objectType),
        counted.map((e) => e.objectId),
        counted.map((e) => e.count)
      ])
    } catch (err) {
      this.logger.warn(`usage flush: ${errorText(err)}`)
    }
  }
}
