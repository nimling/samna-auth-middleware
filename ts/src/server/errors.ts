export type ErrorKind =
  | 'bad_request'
  | 'conflict'
  | 'not_home'
  | 'forbidden'
  | 'unauthorized'
  | 'not_found'
  | 'no_access'
  | 'internal'
  | 'not_connected'
  | 'no_disciple_state'
  | 'sync_unreachable'
  | 'snapshot_required'
  | 'code_invalid'
  | 'not_started'
  | 'started'

const parent: Partial<Record<ErrorKind, ErrorKind>> = {
  not_home: 'conflict',
  conflict: 'bad_request'
}

const messages: Record<ErrorKind, string> = {
  bad_request: 'bad request',
  conflict: 'conflict',
  not_home: 'not the home prophet',
  forbidden: 'forbidden',
  unauthorized: 'unauthorized',
  not_found: 'not found',
  no_access: 'no access',
  internal: 'internal server error',
  not_connected: 'not connected: create the database first',
  no_disciple_state:
    'claimius.disciple_state has no row: the service must call claimius.upsert_disciple_state at setup',
  sync_unreachable: 'sync unreachable: app inactive on samna_auth',
  snapshot_required: 'sync cursor refused by the prophet feed, snapshot required',
  code_invalid: 'code is unknown, revoked, outside its window or used up',
  not_started: 'sync not started: call startSync',
  started: 'sync already started'
}

export class SamnaError extends Error {
  readonly kind: ErrorKind
  readonly sqlState?: string

  constructor(kind: ErrorKind, detail?: string, options?: { cause?: unknown; sqlState?: string }) {
    super(detail ? `${messages[kind]}: ${detail}` : messages[kind], { cause: options?.cause })
    this.name = 'SamnaError'
    this.kind = kind
    this.sqlState = options?.sqlState
  }
}

export function isKind(err: unknown, kind: ErrorKind): boolean {
  if (!(err instanceof SamnaError)) return false
  for (let k: ErrorKind | undefined = err.kind; k; k = parent[k]) {
    if (k === kind) return true
  }
  return false
}

export function sqlState(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    const code = (err as { code?: unknown }).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
