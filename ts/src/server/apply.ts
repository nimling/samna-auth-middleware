import {
  OBJECT_TYPE_CLAIM,
  OBJECT_TYPE_CLAIM_OBJECT,
  OBJECT_TYPE_CODE,
  OBJECT_TYPE_USER_CLAIM
} from './constants.js'
import type { Queryable } from './db.js'
import { isUUID } from './uuid.js'

interface TableSpec {
  table: string
  columns: string[]
  remove: 'delete' | 'retire'
  jsonNull?: string[]
}

const owned = ['sa_owner_id', 'sa_created_by', 'sa_deleted_at', 'sa_created_at', 'sa_updated_at']

function spec(table: string, own: string[], remove: 'delete' | 'retire' = 'delete'): TableSpec {
  return { table, columns: ['id', ...own], remove }
}

export const TABLES: Record<string, TableSpec> = {
  'claimius.samna_user': {
    ...spec(
      'claimius.samna_user',
      ['user_id', 'first_name', 'last_name', 'user_name', 'phone', 'email', 'external_id', 'user_image', 'profile', 'status', 'type', 'config', 'sa_deleted_at', 'sa_created_at', 'sa_updated_at']
    ),
    jsonNull: ['profile']
  },
  'claimius.samna_client': spec(
    'claimius.samna_client',
    ['name', 'description', 'client_id', 'secret_hash', 'status', 'expires_at', ...owned]
  ),
  'claimius.samna_secret': spec('claimius.samna_secret', ['key', 'value', 'expires_at', ...owned]),
  'claimius.organization': spec(
    'claimius.organization',
    ['name', 'description', 'kind', 'type', 'sa_owner_id', 'sa_root_id', 'sa_location_id', 'sa_level', 'external_id', 'sa_created_by', 'sa_deleted_at', 'sa_created_at', 'sa_updated_at'],
    'retire'
  ),
  'claimius.location': spec(
    'claimius.location',
    ['sa_owner_id', 'sa_parent_id', 'sa_root_id', 'name', 'description', 'type', 'longitude', 'latitude', 'sa_level', 'code_type', 'code', 'external_id', 'sa_created_by', 'sa_deleted_at', 'sa_created_at', 'sa_updated_at'],
    'retire'
  ),
  'claimius.claim': spec(
    'claimius.claim',
    ['name', 'description', 'sa_access', 'inherits', 'level', 'type', 'sa_owner_id', 'sa_root_id', 'sa_created_by', 'sa_deleted_at', 'sa_created_at', 'sa_updated_at']
  ),
  'claimius.user_claim': spec(
    'claimius.user_claim',
    ['claim_id', 'user_id', 'reason', 'starts_at', 'ends_at', 'options', ...owned]
  ),
  'claimius.claim_object': spec(
    'claimius.claim_object',
    ['claim_id', 'object_id', 'object_type', 'reason', 'scope', 'sa_access', 'inherits', 'ref_id', 'sa_owner_id', 'sa_root_id', 'sa_created_by', 'sa_deleted_at', 'sa_created_at', 'sa_updated_at']
  ),
  'claimius.object_field': spec(
    'claimius.object_field',
    ['object_type', 'name', 'description', 'json_schema', 'required', 'value', ...owned]
  ),
  'claimius.user_field': spec('claimius.user_field', ['field_id', 'user_id', 'value', ...owned]),
  'claimius.user_relation': spec(
    'claimius.user_relation',
    ['user_id', 'description', 'object_type', 'object_id', 'pinned', 'priority', 'used_at', 'parent_id', 'sibling_id', 'sa_deleted_at', 'sa_created_at', 'sa_updated_at']
  ),
  'claimius.object_asset': spec(
    'claimius.object_asset',
    ['object_type', 'object_id', 'asset_id', 'kind', 'name', 'description', 'mime_type', 'size', 'index', 'properties', ...owned]
  ),
  'claimius.app_cost': spec(
    'claimius.app_cost',
    ['module', 'kind', 'period_start', 'period_end', 'quantity', 'unit', 'unit_price', 'amount', 'currency', 'ref', 'supersedes_id', 'status', 'schema', 'detail', ...owned]
  ),
  'claimius.user_identity': spec(
    'claimius.user_identity',
    ['user_id', 'id_claim', 'external_id', 'type', 'claim_id', 'data', ...owned]
  ),
  [OBJECT_TYPE_CODE]: spec(
    OBJECT_TYPE_CODE,
    ['hash', 'kind', 'claim_id', 'object_id', 'object_type', 'data', 'starts_at', 'ends_at', 'count', 'used_count', 'revoked_at', ...owned]
  ),
  'claimius.audit': spec(
    'claimius.audit',
    ['operation', 'message', 'type', 'object_type', 'object_id', 'sa_owner_id', 'sa_created_by', 'sa_created_at', 'sa_updated_at']
  )
}

export type Payload = Record<string, unknown>

export interface ApplyHooks {
  onClaimChange?: () => void
}

function alias(column: string): string {
  return column.startsWith('sa_') ? column.slice(3) : column
}

export function presentRow(table: TableSpec, raw: Payload): Record<string, unknown> {
  const row: Record<string, unknown> = {}
  for (const column of table.columns) {
    if (column in raw) row[column] = raw[column]
    else if (alias(column) in raw) row[column] = raw[alias(column)]
  }
  return row
}

export function quoteTable(table: string): string {
  return table
    .split('.')
    .map((part) => `"${part}"`)
    .join('.')
}

function stripAppID(raw: Payload): Payload {
  if (!('app_id' in raw)) return raw
  const { app_id: _dropped, ...rest } = raw
  return rest
}

export async function applyEvent(
  tx: Queryable,
  operation: string,
  eventType: string,
  payload: unknown,
  hooks: ApplyHooks = {}
): Promise<void> {
  if (eventType === 'claimius.samna_app') return
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('unmarshal: not an object')
  }
  const raw = stripAppID(payload as Payload)
  if (eventType === OBJECT_TYPE_CODE || eventType === OBJECT_TYPE_CLAIM || eventType === OBJECT_TYPE_USER_CLAIM) {
    hooks.onClaimChange?.()
  }
  switch (operation) {
    case 'upsert':
      if (!(await applyUpsert(tx, eventType, raw))) return
      break
    case 'delete':
      await applyDelete(tx, eventType, raw)
      break
    default:
      throw new Error(`unknown sync operation: ${operation}`)
  }
  await recomputeExternal(tx, eventType, raw)
}

async function applyUpsert(tx: Queryable, eventType: string, raw: Payload): Promise<boolean> {
  const table = TABLES[eventType]
  if (!table) throw new Error(`unknown event_type for upsert: ${eventType}`)
  const row = presentRow(table, raw)
  const columns = Object.keys(row)
  if (columns.length === 0) return false
  const quoted = columns.map((c) => `"${c}"`)
  const target = quoteTable(table.table)
  if (eventType === 'claimius.audit') {
    const rows = await tx.query(
      `INSERT INTO ${target} (${quoted.join(', ')}) SELECT ${quoted.join(', ')} FROM jsonb_populate_record(NULL::${target}, $1::jsonb) ON CONFLICT DO NOTHING RETURNING id`,
      [JSON.stringify(row)]
    )
    return rows.length > 0
  }
  const picked = quoted.map((c, i) => (table.jsonNull?.includes(columns[i]) ? `coalesce(${c}, 'null'::jsonb) AS ${c}` : c))
  const sets = quoted.map((c) => `${c} = EXCLUDED.${c}`).join(', ')
  const current = quoted.map((c) => `t.${c}`).join(', ')
  const incoming = quoted.map((c) => `EXCLUDED.${c}`).join(', ')
  const rows = await tx.query(
    `INSERT INTO ${target} AS t (${quoted.join(', ')}) SELECT ${picked.join(', ')} FROM jsonb_populate_record(NULL::${target}, $1::jsonb) ON CONFLICT (id) DO UPDATE SET ${sets} WHERE ROW(${current}) IS DISTINCT FROM ROW(${incoming}) RETURNING t.id`,
    [JSON.stringify(row)]
  )
  return rows.length > 0
}

async function applyDelete(tx: Queryable, eventType: string, raw: Payload): Promise<void> {
  const table = TABLES[eventType]
  if (!table || eventType === 'claimius.audit') throw new Error(`delete not supported for event_type: ${eventType}`)
  const id = raw.id
  if (!isUUID(id)) throw new Error(`unmarshal id: ${JSON.stringify(id)}`)
  const target = quoteTable(table.table)
  if (table.remove === 'retire') {
    await tx.query(
      `UPDATE ${target} SET sa_deleted_at = now(), sa_updated_at = now() WHERE id = $1::uuid AND sa_deleted_at IS NULL`,
      [id]
    )
    return
  }
  await tx.query(`DELETE FROM ${target} WHERE id = $1::uuid`, [id])
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null
}

export function claimAreas(eventType: string, raw: Payload): string[] {
  let claimId: string | null
  const objectId = text(raw.object_id)
  const objectType = text(raw.object_type)
  switch (eventType) {
    case OBJECT_TYPE_CLAIM:
      claimId = text(raw.id)
      break
    case OBJECT_TYPE_CLAIM_OBJECT:
    case OBJECT_TYPE_USER_CLAIM:
      claimId = text(raw.claim_id)
      break
    default:
      return []
  }
  if (eventType === OBJECT_TYPE_CLAIM_OBJECT && objectId && objectType && objectType !== OBJECT_TYPE_CLAIM) return []
  const areas: string[] = []
  if (claimId) areas.push(claimId)
  if (eventType === OBJECT_TYPE_CLAIM_OBJECT && objectType === OBJECT_TYPE_CLAIM && objectId) areas.push(objectId)
  return areas
}

export async function recomputeExternal(tx: Queryable, eventType: string, raw: Payload): Promise<void> {
  const areas = claimAreas(eventType, raw)
  let assignee: string | null = null
  if (eventType === OBJECT_TYPE_USER_CLAIM) {
    assignee = text(raw.user_id)
  } else if (eventType === OBJECT_TYPE_CLAIM_OBJECT) {
    const objectId = text(raw.object_id)
    const objectType = text(raw.object_type)
    if (objectId && objectType && objectType !== OBJECT_TYPE_CLAIM) {
      await tx.query('SELECT claimius._raise_object_diff($1::text, $2::uuid, TRUE)', [objectType, objectId])
    }
  }
  for (const claimId of areas) {
    await tx.query('SELECT claimius._raise_claim_diff($1::uuid, $2::uuid)', [claimId, assignee])
  }
}
