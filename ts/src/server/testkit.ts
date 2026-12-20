import { Db, type Row } from './db.js'
import { loadConfig, type Config, type Env } from './config.js'
import type { Logger } from './config.js'

export interface Call {
  text: string
  params: unknown[]
}

export type Handler = (text: string, params: unknown[]) => Row[] | { rows: Row[]; rowCount?: number } | Promise<Row[] | { rows: Row[]; rowCount?: number }>

export const silent: Logger & { lines: string[] } = {
  lines: [],
  debug() {},
  info() {},
  warn(m: string) {
    this.lines.push(`warn ${m}`)
  },
  error(m: string) {
    this.lines.push(`error ${m}`)
  }
}

function shape(out: Awaited<ReturnType<Handler>>) {
  if (Array.isArray(out)) return { rows: out, rowCount: out.length }
  return { rows: out.rows, rowCount: out.rowCount ?? out.rows.length }
}

export function fakeDb(handler: Handler, options: { env?: Env; routeToProphet?: boolean; config?: Config } = {}): { db: Db; calls: Call[] } {
  const calls: Call[] = []
  const run = async (text: string, params: unknown[] = []) => {
    calls.push({ text, params })
    return shape(await handler(text, params))
  }
  const client = { query: run, release: () => undefined }
  const pool = {
    query: run,
    connect: async () => client,
    on: () => undefined,
    end: async () => undefined
  }
  const config = options.config ?? loadConfig(options.env ?? {})
  const db = new Db({ pool: pool as never, config, logger: silent, routeToProphet: options.routeToProphet })
  return { db, calls }
}

export function jsonResponse(data: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify({ data }), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers }
  })
}
