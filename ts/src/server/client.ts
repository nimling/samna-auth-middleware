import { networkInterfaces } from 'node:os'
import { randomUUID } from 'node:crypto'
import { type Config, requestTimeoutMs } from './config.js'
import { SamnaError } from './errors.js'
import { type SyncCursor, cursorLess, parseCursor, ZERO_CURSOR } from './cursor.js'
import type { RequestSeq } from './cursor.js'

export const HEADER_SYNC_SEQ = 'SAuth-Seq'
export const HEADER_PROPHET = 'SAuth-Prophet'
export const HEADER_HOME = 'SAuth-Home'
export const HEADER_PEER_SECRET = 'SAuth-Peer-Secret'

export interface Target {
  endpoint: string
  slug: string
  secret: string
  peerSecret?: string
}

export interface Forward {
  ip?: string
  userAgent?: string
  userId?: string
}

export interface CallMeta {
  status?: number
  prophet?: string
  seq: SyncCursor
}

export interface CallOptions {
  target?: Target
  timeoutMs?: number
  forward?: Forward
  credentials?: { id: string; secret: string }
  body?: unknown
  headers?: Record<string, string>
  signal?: AbortSignal
  meta?: CallMeta
  requestSeq?: RequestSeq
}

export interface AppSeed {
  private_seed: string
  owner_id: string
}

function localIP(): string {
  for (const list of Object.values(networkInterfaces())) {
    for (const addr of list ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address
    }
  }
  return 'unknown'
}

function joinURL(endpoint: string, path: string): string {
  return `${endpoint.replace(/\/+$/, '')}/sam/${path.replace(/^\/+/, '')}`
}

export function newMeta(): CallMeta {
  return { seq: { ...ZERO_CURSOR } }
}

export class ProphetClient {
  private boundEndpoint = ''
  private boundProphet = ''
  private seed: AppSeed | null = null

  constructor(
    readonly config: Config,
    private readonly fetchImpl: typeof fetch = fetch
  ) {}

  bind(endpoint: string, prophet: string): void {
    this.boundEndpoint = endpoint
    this.boundProphet = prophet
  }

  get prophet(): string {
    return this.boundProphet
  }

  defaultTarget(): Target {
    return {
      endpoint: this.boundEndpoint || this.config.endpoint,
      slug: this.config.appSlug,
      secret: this.config.appSecret
    }
  }

  get<T>(path: string, options: CallOptions = {}): Promise<T> {
    return this.call<T>('GET', path, options)
  }

  post<T>(path: string, body: unknown, options: CallOptions = {}): Promise<T> {
    return this.call<T>('POST', path, { ...options, body })
  }

  put<T>(path: string, body: unknown, options: CallOptions = {}): Promise<T> {
    return this.call<T>('PUT', path, { ...options, body })
  }

  patch<T>(path: string, body: unknown, options: CallOptions = {}): Promise<T> {
    return this.call<T>('PATCH', path, { ...options, body })
  }

  delete<T>(path: string, options: CallOptions = {}): Promise<T> {
    return this.call<T>('DELETE', path, options)
  }

  async appSeed(signal?: AbortSignal): Promise<AppSeed> {
    if (this.seed) return this.seed
    let delivered: AppSeed
    try {
      delivered = await this.get<AppSeed>('app', { signal })
    } catch (err) {
      throw new Error(`get app seed from the prophet: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err
      })
    }
    if (!delivered?.private_seed) throw new Error('the prophet delivered no app seed')
    this.seed = delivered
    return delivered
  }

  dropAppSeed(): void {
    this.seed = null
  }

  async call<T>(method: string, path: string, options: CallOptions): Promise<T> {
    const target = options.target ?? this.defaultTarget()
    const headers: Record<string, string> = {
      'X-Request-ID': randomUUID(),
      'X-Client-IP': localIP(),
      'SAuth-App-Slug': target.slug
    }
    if (options.credentials?.id && options.credentials.secret) {
      headers.Authorization = `Basic ${Buffer.from(`${options.credentials.id}:${options.credentials.secret}`).toString('base64')}`
    } else {
      headers['SAuth-App-Secret'] = target.secret
    }
    if (target.peerSecret) headers[HEADER_PEER_SECRET] = target.peerSecret
    const forward = options.forward
    if (forward?.ip) headers['SAuth-Forwarded-For'] = forward.ip
    if (forward?.userAgent) headers['SAuth-Forwarded-Agent'] = forward.userAgent
    if (forward?.userId) headers['SAuth-Forwarded-User'] = forward.userId
    let body: string | undefined
    if (options.body !== undefined && options.body !== null) {
      body = JSON.stringify(options.body)
      headers['Content-Type'] = 'application/json'
    }
    Object.assign(headers, options.headers)

    const timeout = AbortSignal.timeout(options.timeoutMs ?? requestTimeoutMs(this.config))
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    let res: Response
    try {
      res = await this.fetchImpl(joinURL(target.endpoint, path), { method, headers, body, signal })
    } catch (err) {
      throw new Error(`send request: ${err instanceof Error ? err.message : String(err)}`, { cause: err })
    }

    const ok = res.status >= 200 && res.status < 300
    if (ok) {
      const parsed = readSeq(res.headers.get(HEADER_SYNC_SEQ))
      if (parsed) {
        if (options.meta && cursorLess(options.meta.seq, parsed)) options.meta.seq = parsed
        options.requestSeq?.put(parsed)
      }
    }
    if (options.meta) {
      options.meta.status = res.status
      if (ok) options.meta.prophet = res.headers.get(HEADER_PROPHET) ?? ''
    }
    if (!ok) throw await refusal(res)
    return decode<T>(res)
  }
}

async function refusal(res: Response): Promise<SamnaError> {
  switch (res.status) {
    case 401:
      return new SamnaError('unauthorized')
    case 403:
      return new SamnaError('forbidden')
    case 404:
      return new SamnaError('not_found')
    case 409: {
      const home = res.headers.get(HEADER_HOME)
      if (home) return new SamnaError('not_home', `the prophet is ${home}`)
      return new SamnaError('conflict')
    }
    case 400: {
      let message = ''
      try {
        const envelope = (await res.json()) as { error?: { message?: string } }
        message = envelope.error?.message ?? ''
      } catch {
        message = ''
      }
      return new SamnaError('bad_request', message || undefined)
    }
    default:
      return new SamnaError('internal', `unexpected status code: ${res.status}`)
  }
}

async function decode<T>(res: Response): Promise<T> {
  const text = await res.text()
  if (text === '') return undefined as T
  let envelope: { data?: T }
  try {
    envelope = JSON.parse(text) as { data?: T }
  } catch (err) {
    throw new Error(`decode envelope: ${String(err)}`, { cause: err })
  }
  return envelope.data as T
}

function readSeq(header: string | null): SyncCursor | null {
  if (!header) return null
  try {
    return parseCursor(header)
  } catch {
    return null
  }
}
