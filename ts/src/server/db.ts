import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import {
  type Config,
  type Env,
  type Logger,
  consoleLogger,
  debugMode,
  loadConfig,
  poolConfig,
  replicaPoolConfig
} from './config.js'
import { type RequestSeq, type SyncCursor, cursorIsZero, cursorLess, cursorOf, cursorString } from './cursor.js'
import { SamnaError, errorText, sqlState } from './errors.js'
import type { Forward } from './client.js'
import { pause } from './timers.js'
import { ObjectUsage } from './usage.js'

export type Row = Record<string, any>

export interface Ctx {
  signal?: AbortSignal
  codeHash?: string
  seq?: RequestSeq
  forward?: Forward
}

export interface Queryable {
  query<T extends Row = Row>(text: string, params?: unknown[], ctx?: Ctx): Promise<T[]>
}

export interface Tx extends Queryable {
  execute(text: string, params?: unknown[]): Promise<number>
}

export type RetentionSource = (signal: AbortSignal) => Record<string, number> | Promise<Record<string, number>>

export interface DbOptions {
  pool: Pool
  replica?: Pool
  logger?: Logger
  config?: Config
  routeToProphet?: boolean
  prophet?: boolean
  retention?: RetentionSource
}

const CODE_HASH = /^[0-9a-f]{64}$/

export class Db implements Queryable {
  readonly pool: Pool
  readonly replica?: Pool
  readonly logger: Logger
  readonly config: Config
  readonly prophet: boolean
  routeToProphet: boolean
  readonly usage: ObjectUsage
  retention?: RetentionSource

  constructor(options: DbOptions) {
    this.pool = options.pool
    this.replica = options.replica
    this.logger = options.logger ?? consoleLogger
    this.config = options.config ?? loadConfig()
    this.prophet = options.prophet ?? false
    this.routeToProphet = options.routeToProphet ?? debugMode(this.config) === 'none'
    this.retention = options.retention
    this.usage = new ObjectUsage(this, this.logger)
  }

  static async connect(options: { env?: Env; logger?: Logger; routeToProphet?: boolean; retention?: RetentionSource } = {}): Promise<Db> {
    const env = options.env ?? process.env
    const config = loadConfig(env)
    const logger = options.logger ?? consoleLogger
    const pool = new pg.Pool(poolConfig(env))
    pool.on('error', (err) => logger.error(`database pool: ${err.message}`))
    try {
      await pool.query('SELECT 1')
    } catch (err) {
      await pool.end()
      throw new Error(`ping: ${errorText(err)}`, { cause: err })
    }
    let replica: Pool | undefined
    if (config.replicaDsn !== '') {
      replica = new pg.Pool(replicaPoolConfig(config.replicaDsn))
      replica.on('error', (err) => logger.error(`database replica: ${err.message}`))
      try {
        await replica.query('SELECT 1')
      } catch (err) {
        await replica.end()
        await pool.end()
        throw new Error(`ping replica: ${errorText(err)}`, { cause: err })
      }
      logger.info('reads route to the replica')
    }
    return new Db({ pool, replica, logger, config, routeToProphet: options.routeToProphet, retention: options.retention })
  }

  async close(): Promise<void> {
    await this.usage.close()
    await this.replica?.end()
    await this.pool.end()
  }

  async query<T extends Row = Row>(text: string, params: unknown[] = [], ctx?: Ctx): Promise<T[]> {
    await this.holdForSeq(ctx)
    return this.run<T>(this.pool, text, params, ctx)
  }

  async one<T extends Row = Row>(text: string, params: unknown[] = [], ctx?: Ctx): Promise<T | undefined> {
    return (await this.query<T>(text, params, ctx))[0]
  }

  async read<T extends Row = Row>(text: string, params: unknown[] = [], ctx?: Ctx): Promise<T[]> {
    if (!this.replica) return this.run<T>(this.pool, text, params, ctx)
    try {
      return await this.run<T>(this.replica, text, params, ctx)
    } catch (err) {
      if (sqlState(err) === '25006') return this.run<T>(this.pool, text, params, ctx)
      throw err
    }
  }

  async tx<T>(work: (tx: Tx) => Promise<T>): Promise<T> {
    const client = await this.pool.connect()
    let discard = false
    try {
      await client.query('BEGIN')
      const result = await work(txOf(client))
      await client.query('COMMIT')
      return result
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        discard = true
      }
      throw err
    } finally {
      client.release(discard)
    }
  }

  async getSeq(ctx?: Ctx): Promise<SyncCursor> {
    const rows = await this.run<Row>(
      this.pool,
      'SELECT last_applied_txid, last_applied_seq FROM claimius.disciple_state LIMIT 1',
      [],
      ctx
    )
    const row = rows[0]
    if (!row) throw new SamnaError('no_disciple_state')
    return cursorOf(row.last_applied_txid, row.last_applied_seq)
  }

  async waitForSeq(target: SyncCursor, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + timeoutMs
    for (;;) {
      try {
        if (!cursorLess(await this.getSeq(), target)) return
      } catch (err) {
        if (Date.now() >= deadline) throw err
      }
      if (Date.now() >= deadline || signal?.aborted) {
        throw new Error(`timeout waiting for seq ${cursorString(target)}`)
      }
      await pause(50, signal)
    }
  }

  async leadSync(signal: AbortSignal, key: string, intervalMs: number, work: (signal: AbortSignal) => Promise<void>): Promise<void> {
    while (!signal.aborted) {
      let client: PoolClient | undefined
      try {
        client = await this.pool.connect()
        const held = await client.query<{ held: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS held', [key])
        if (held.rows[0]?.held) {
          await this.holdSyncLock(signal, client, intervalMs, work)
          client = undefined
        }
      } catch (err) {
        if (!signal.aborted) this.logger.error(`disciple sync: take sync lock: ${errorText(err)}`)
      } finally {
        client?.release()
      }
      await pause(intervalMs, signal)
    }
  }

  private async holdSyncLock(
    signal: AbortSignal,
    client: PoolClient,
    intervalMs: number,
    work: (signal: AbortSignal) => Promise<void>
  ): Promise<void> {
    const controller = new AbortController()
    const stop = () => controller.abort()
    signal.addEventListener('abort', stop, { once: true })
    let finished = false
    const running = work(controller.signal)
      .catch((err) => {
        if (!controller.signal.aborted) this.logger.error(`disciple sync: ${errorText(err)}`)
      })
      .finally(() => {
        finished = true
        controller.abort()
      })
    while (!finished && !signal.aborted) {
      await pause(intervalMs, controller.signal)
      if (finished || signal.aborted) break
      try {
        await client.query('SELECT 1')
      } catch {
        controller.abort()
        break
      }
    }
    controller.abort()
    await running
    signal.removeEventListener('abort', stop)
    client.release(true)
  }

  private async holdForSeq(ctx?: Ctx): Promise<void> {
    if (!this.routeToProphet || !ctx?.seq) return
    const target = ctx.seq.get()
    if (cursorIsZero(target)) return
    try {
      await this.waitForSeq(target, ctx.seq.timeoutMs, ctx.signal)
    } catch (err) {
      this.logger.warn(`routed write ${cursorString(target)} not yet applied, reading anyway: ${errorText(err)}`)
    }
  }

  private async run<T extends Row>(pool: Pool, text: string, params: unknown[], ctx?: Ctx): Promise<T[]> {
    const hash = ctx?.codeHash && CODE_HASH.test(ctx.codeHash) ? ctx.codeHash : ''
    if (!hash) return (await pool.query(text, params)).rows as T[]
    const client = await pool.connect()
    let broken: Error | undefined
    try {
      await client.query("SELECT set_config('claimius.samk', $1, false)", [hash])
      return (await client.query(text, params)).rows as T[]
    } catch (err) {
      broken = err instanceof Error ? err : new Error(String(err))
      throw err
    } finally {
      if (!broken) {
        try {
          await client.query("SELECT set_config('claimius.samk', '', false)")
        } catch (err) {
          broken = err instanceof Error ? err : new Error(String(err))
        }
      }
      client.release(broken)
    }
  }
}

export function txOf(client: PoolClient): Tx {
  return {
    async query<T extends Row = Row>(text: string, params: unknown[] = []): Promise<T[]> {
      return (await client.query(text, params)).rows as T[]
    },
    async execute(text: string, params: unknown[] = []): Promise<number> {
      return (await client.query(text, params)).rowCount ?? 0
    }
  }
}
