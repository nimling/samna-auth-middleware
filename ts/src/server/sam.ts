import { type Tx, type Db, type Row } from './db.js'
import { type CallMeta, type ProphetClient, newMeta } from './client.js'
import { debugMode } from './config.js'
import {
  type SyncCursor,
  cursorIsZero,
  cursorLess,
  cursorOf,
  cursorString
} from './cursor.js'
import { SamnaError, errorText, isKind } from './errors.js'
import { applyEvent } from './apply.js'
import { cachesOf } from './code.js'
import { postAccessDiffDrain } from './access.js'
import { RETENTION_LOCK_KEY, pruneLoop } from './retention.js'
import { pause } from './timers.js'
import { NIL_UUID } from './uuid.js'

export const ACTIVE_INTERVAL_MS = 100
export const MAX_BACKOFF_MS = 30000
export const SNAPSHOT_BACKOFF_MS = 60000
export const MAX_SNAPSHOT_BACKOFF_MS = 3600000
export const FAILED_PULLS_BEFORE_RECONCILE = 10
export const LEAD_INTERVAL_MS = 5000
export const SYNC_HOLD_SECONDS = 25
export const SYNC_HOLD_MARGIN_MS = 10000
export const DRAIN_INTERVAL_MS = 1000
export const DRAIN_PAIRS = 1000
export const MOVE_INTERVAL_MS = 60000
export const CLEAN_INTERVAL_MS = 600000
export const CLEAN_GRACE_SECONDS = 600

export interface State {
  id: string
  cursor: SyncCursor
  prophet: string
  endpoint: string
}

export interface SyncPayload {
  txid: number
  seq: number
  operation: string
  event_type: string
  payload: unknown
}

export interface SnapshotResponse {
  records: SyncPayload[]
  txid: number
  seq: number
}

export function syncLockKey(appSlug: string): string {
  return `claimius.disciple_sync:${appSlug}`
}

function payloadCursor(p: SyncPayload): SyncCursor {
  return cursorOf(p.txid, p.seq)
}

export class Replica {
  constructor(
    readonly db: Db,
    readonly client: ProphetClient
  ) {}

  async getState(): Promise<State> {
    const row = await this.db.one<Row>('SELECT * FROM claimius.disciple_state LIMIT 1')
    if (!row) throw new SamnaError('no_disciple_state')
    return {
      id: row.id,
      cursor: cursorOf(row.last_applied_txid, row.last_applied_seq),
      prophet: row.prophet ?? '',
      endpoint: row.endpoint ?? ''
    }
  }

  private target(state: State, endpoint: string) {
    const config = this.db.config
    return {
      endpoint: endpoint || state.endpoint || config.endpoint,
      slug: config.appSlug,
      secret: config.appSecret
    }
  }

  private query(state: State): URLSearchParams {
    const q = new URLSearchParams()
    q.set('consumer', state.id)
    if (state.prophet !== '') q.set('prophet', state.prophet)
    return q
  }

  async pullSnapshot(endpoint: string, reconcile: string, signal?: AbortSignal): Promise<void> {
    let state: State
    try {
      state = await this.getState()
    } catch (err) {
      throw new Error(`get current seq: ${errorText(err)}`, { cause: err })
    }
    const target = this.target(state, endpoint)
    const meta: CallMeta = newMeta()
    let snapshot: SnapshotResponse
    try {
      snapshot = await this.client.get<SnapshotResponse>(`sync/snapshot?${this.query(state).toString()}`, { target, meta, signal })
    } catch (err) {
      if (isKind(err, 'not_found')) throw new SamnaError('sync_unreachable', undefined, { cause: err })
      throw new Error(`fetch snapshot: ${errorText(err)}`, { cause: err })
    }
    const to: State = {
      id: state.id,
      cursor: cursorOf(snapshot.txid, snapshot.seq),
      prophet: meta.prophet ?? '',
      endpoint: target.endpoint
    }
    await this.applyPage(state.cursor, to, snapshot.records ?? [], reconcile)
  }

  async pullSync(signal?: AbortSignal): Promise<number> {
    let state: State
    try {
      state = await this.getState()
    } catch (err) {
      throw new Error(`get current seq: ${errorText(err)}`, { cause: err })
    }
    const { payloads, prophet } = await this.getSyncPage(state, signal)
    if (state.prophet !== '' && prophet !== '' && prophet !== state.prophet) {
      throw new SamnaError('snapshot_required')
    }
    const bind = state.prophet === '' && prophet !== ''
    if (payloads.length === 0 && !bind) return 0
    const to: State = { id: state.id, cursor: state.cursor, prophet, endpoint: this.target(state, '').endpoint }
    for (const payload of payloads) {
      const cursor = payloadCursor(payload)
      if (cursorLess(to.cursor, cursor)) to.cursor = cursor
    }
    await this.applyPage(state.cursor, to, payloads, '')
    return payloads.length
  }

  async getSyncPage(state: State, signal?: AbortSignal): Promise<{ payloads: SyncPayload[]; prophet: string }> {
    const meta: CallMeta = newMeta()
    const q = this.query(state)
    q.set('wait', String(SYNC_HOLD_SECONDS))
    try {
      const payloads = await this.client.get<SyncPayload[]>(`sync/${cursorString(state.cursor)}?${q.toString()}`, {
        target: this.target(state, ''),
        timeoutMs: SYNC_HOLD_SECONDS * 1000 + SYNC_HOLD_MARGIN_MS,
        meta,
        signal
      })
      return { payloads: payloads ?? [], prophet: meta.prophet ?? '' }
    } catch (err) {
      if (isKind(err, 'not_found')) throw new SamnaError('sync_unreachable', undefined, { cause: err })
      if (isKind(err, 'not_home')) throw err
      if (isKind(err, 'conflict')) throw new SamnaError('snapshot_required', undefined, { cause: err })
      throw new Error(`fetch sync: ${errorText(err)}`, { cause: err })
    }
  }

  async applyPage(from: SyncCursor, to: State, payloads: SyncPayload[], reconcile: string): Promise<void> {
    await this.db.tx(async (tx) => {
      await tx.query("SET LOCAL claimius.replay_mode = 'true'")
      await tx.query('SET LOCAL synchronous_commit = off')
      await this.updateSeq(tx, from, to)
      const hooks = { onClaimChange: () => cachesOf(this.db).clear() }
      for (const payload of payloads) {
        try {
          await applyEvent(tx, payload.operation, payload.event_type, payload.payload, hooks)
        } catch (err) {
          throw new Error(`apply ${payload.event_type} seq ${cursorString(payloadCursor(payload))}: ${errorText(err)}`, { cause: err })
        }
      }
      if (reconcile === '') return
      await tx.query('SELECT FROM claimius.insert_audit($1, $2, $3, $4::uuid, $5::uuid, $6::uuid, $7)', [
        'disciple sync reconcile',
        'update',
        'claimius.disciple_state',
        NIL_UUID,
        NIL_UUID,
        null,
        reconcile
      ])
    })
  }

  async updateSeq(tx: Tx, from: SyncCursor, to: State): Promise<void> {
    const rows =
      to.prophet === ''
        ? await tx.execute(
            'UPDATE claimius.disciple_state SET last_applied_txid = $1, last_applied_seq = $2, sa_updated_at = now() WHERE last_applied_txid = $3 AND last_applied_seq = $4',
            [to.cursor.txid, to.cursor.seq, from.txid, from.seq]
          )
        : await tx.execute(
            'UPDATE claimius.disciple_state SET prophet = $1, endpoint = $2, last_applied_txid = $3, last_applied_seq = $4, sa_updated_at = now() WHERE last_applied_txid = $5 AND last_applied_seq = $6',
            [to.prophet, to.endpoint, to.cursor.txid, to.cursor.seq, from.txid, from.seq]
          )
    if (rows === 0) throw new Error(`update seq: cursor moved from ${cursorString(from)} before the page applied`)
  }

  async move(signal?: AbortSignal): Promise<void> {
    const state = await this.getState()
    const configured = this.db.config.endpoint
    if (state.endpoint === '' || state.endpoint === configured) return
    await this.pullSnapshot(
      configured,
      `moved from prophet ${state.prophet} at ${state.endpoint} to ${configured}`,
      signal
    )
  }

  async cleanOrphans(): Promise<number> {
    let bindings: Row[]
    try {
      bindings = await this.db.query('SELECT * FROM claimius.get_orphan_bindings($1::interval)', [`${CLEAN_GRACE_SECONDS} seconds`])
    } catch (err) {
      throw new Error(`orphan bindings: ${errorText(err)}`, { cause: err })
    }
    let removed = 0
    for (const binding of bindings) {
      try {
        await this.db.query('DELETE FROM claimius.claim_object WHERE id = $1::uuid', [binding.id])
      } catch (err) {
        throw new Error(`remove binding ${binding.id} on ${binding.claim_id}: ${errorText(err)}`, { cause: err })
      }
      removed++
    }
    return removed
  }

  private async reportStalledCursor(reason: string): Promise<string> {
    try {
      const state = await this.getState()
      const cursor = cursorString(state.cursor)
      this.db.logger.warn(`sync: cursor ${cursor} ${reason}, reconciling from snapshot`)
      return `cursor ${cursor} ${reason}, reconciled from a fresh snapshot`
    } catch (err) {
      this.db.logger.error(`sync: read cursor before reconcile: ${errorText(err)}`)
      return `cursor ${reason}, reconciled from a fresh snapshot`
    }
  }

  async pull(signal: AbortSignal): Promise<void> {
    const logger = this.db.logger
    const report = (err: unknown) => {
      if (!signal.aborted) logger.error(`sync: ${errorText(err)}`)
    }
    try {
      const state = await this.getState()
      if (cursorIsZero(state.cursor)) await this.pullSnapshot('', '', signal)
    } catch (err) {
      report(err)
    }
    let backoff = 1000
    let failed = 0
    let snapshotWait = SNAPSHOT_BACKOFF_MS
    let snapshotAt = 0
    let drained = 0
    let moved = 0
    let cleaned = 0
    const reset = () => {
      backoff = 1000
      failed = 0
      snapshotWait = SNAPSHOT_BACKOFF_MS
    }
    const reconcile = async (reason: string): Promise<boolean> => {
      if (Date.now() < snapshotAt) return false
      try {
        await this.pullSnapshot('', await this.reportStalledCursor(reason), signal)
        return true
      } catch (err) {
        report(err)
        snapshotAt = Date.now() + snapshotWait
        snapshotWait = Math.min(snapshotWait * 2, MAX_SNAPSHOT_BACKOFF_MS)
        return false
      }
    }
    while (!signal.aborted) {
      let wait = ACTIVE_INTERVAL_MS
      if (Date.now() - moved >= MOVE_INTERVAL_MS) {
        moved = Date.now()
        try {
          await this.move(signal)
        } catch (err) {
          if (isKind(err, 'not_home')) logger.warn(`sync: ${errorText(err)}, keeping the prophet the disciple is bound to`)
          else report(err)
        }
      }
      try {
        await this.pullSync(signal)
        reset()
        snapshotAt = 0
      } catch (err) {
        if (isKind(err, 'not_home')) {
          report(err)
          wait = backoff
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
        } else if (isKind(err, 'snapshot_required')) {
          if (await reconcile('was refused by the prophet feed')) {
            reset()
          } else {
            wait = backoff
            backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
          }
        } else {
          report(err)
          wait = backoff
          backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
          failed++
          if (failed >= FAILED_PULLS_BEFORE_RECONCILE && (await reconcile(`failed to apply ${failed} consecutive pulls, last error ${errorText(err)}`))) {
            reset()
          }
        }
      }
      if (signal.aborted) return
      if (Date.now() - drained >= DRAIN_INTERVAL_MS) {
        drained = Date.now()
        try {
          await postAccessDiffDrain(this.db, DRAIN_PAIRS)
        } catch (err) {
          report(new Error(`drain access_diff: ${errorText(err)}`))
        }
      }
      if (Date.now() - cleaned >= CLEAN_INTERVAL_MS) {
        cleaned = Date.now()
        try {
          await this.cleanOrphans()
        } catch (err) {
          report(new Error(`clean orphans: ${errorText(err)}`))
        }
      }
      await pause(wait, signal)
    }
  }
}

export interface SyncHandle {
  readonly done: Promise<void>
  stop(): Promise<void>
}

const running = new WeakMap<Db, SyncHandle>()

export async function startSync(db: Db, client: ProphetClient, options: { signal?: AbortSignal } = {}): Promise<SyncHandle> {
  if (running.has(db)) throw new SamnaError('started')
  const replica = new Replica(db, client)
  const mode = debugMode(db.config)
  if (mode === 'none') await replica.getState()
  const controller = new AbortController()
  const external = options.signal
  if (external) {
    if (external.aborted) controller.abort()
    else external.addEventListener('abort', () => controller.abort(), { once: true })
  }
  const signal = controller.signal
  const jobs: Promise<void>[] = []
  jobs.push(db.leadSync(signal, RETENTION_LOCK_KEY, LEAD_INTERVAL_MS, (s) => pruneLoop(db, s)))
  if (mode === 'none') {
    jobs.push(bindClient(replica, signal))
    jobs.push(getAppSeed(db, client, signal))
    jobs.push(db.leadSync(signal, syncLockKey(db.config.appSlug), LEAD_INTERVAL_MS, (s) => replica.pull(s)))
  }
  const done = Promise.all(jobs).then(() => {
    running.delete(db)
  })
  const handle: SyncHandle = {
    done,
    async stop() {
      controller.abort()
      await done
    }
  }
  running.set(db, handle)
  return handle
}

async function bindClient(replica: Replica, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      const state = await replica.getState()
      replica.client.bind(state.endpoint, state.prophet)
    } catch {
      replica.db.logger.debug('sync: no state to bind the client to yet')
    }
    await pause(LEAD_INTERVAL_MS, signal)
  }
}

async function getAppSeed(db: Db, client: ProphetClient, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    try {
      await client.appSeed(signal)
      return
    } catch (err) {
      if (signal.aborted) return
      db.logger.warn(`sync: ${errorText(err)}`)
    }
    await pause(LEAD_INTERVAL_MS, signal)
  }
}
