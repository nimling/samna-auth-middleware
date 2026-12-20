import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AuthOk, AuthRefused, AuthRequest } from './auth.js'
import { cursorIsZero } from './cursor.js'
import type { Disciple } from './disciple.js'

export interface Session {
  readonly userId: string
  readonly source: AuthOk['source']
  readonly accessToken?: string
  readonly anonymous: boolean
  readonly ctx: AuthOk['ctx']
}

const sessions = new WeakMap<object, Session>()

export function sessionOf(req: IncomingMessage): Session | undefined {
  return sessions.get(req)
}

export function toAuthRequest(req: IncomingMessage): AuthRequest {
  return {
    method: req.method ?? 'GET',
    url: req.url ?? '/',
    headers: req.headers,
    remoteAddress: req.socket.remoteAddress
  }
}

export function sendRefusal(res: ServerResponse, refused: AuthRefused): void {
  for (const [name, value] of Object.entries(refused.headers)) res.setHeader(name, value)
  if (refused.setCookies.length > 0) res.setHeader('Set-Cookie', refused.setCookies)
  if (refused.location) res.setHeader('Location', refused.location)
  if (refused.body !== '') res.setHeader('Content-Type', 'text/plain; charset=utf-8')
  res.statusCode = refused.status
  res.end(refused.body)
}

type Writer = (...args: any[]) => any

export function guardResponse(res: ServerResponse, disciple: Disciple, ok: AuthOk): void {
  for (const [name, value] of Object.entries(ok.headers)) res.setHeader(name, value)
  if (ok.setCookies.length > 0) res.setHeader('Set-Cookie', ok.setCookies)
  const seq = ok.ctx.seq
  const original = { writeHead: res.writeHead.bind(res) as Writer, write: res.write.bind(res) as Writer, end: res.end.bind(res) as Writer }
  let released = false
  let started = false
  const queue: (() => void)[] = []

  const finish = () => {
    if (ok.anonymous && res.statusCode === 403) res.statusCode = 401
  }
  const flush = () => {
    released = true
    ;(res as { writeHead: Writer }).writeHead = original.writeHead
    ;(res as { write: Writer }).write = original.write
    ;(res as { end: Writer }).end = original.end
    for (const run of queue) run()
  }
  const start = () => {
    if (started) return
    started = true
    const target = seq?.get()
    if (!seq || !target || cursorIsZero(target)) {
      flush()
      return
    }
    disciple.db
      .waitForSeq(target, seq.timeoutMs)
      .catch((err) => disciple.db.logger.warn(`routed write not yet applied, answering anyway: ${String(err)}`))
      .finally(flush)
  }
  const hold = (name: 'writeHead' | 'write' | 'end'): Writer =>
    function held(...args: any[]) {
      if (name === 'writeHead' && ok.anonymous && args[0] === 403) args[0] = 401
      if (released) {
        finish()
        return original[name](...args)
      }
      queue.push(() => {
        finish()
        original[name](...args)
      })
      start()
      return name === 'write' ? true : res
    }
  ;(res as { writeHead: Writer }).writeHead = hold('writeHead')
  ;(res as { write: Writer }).write = hold('write')
  ;(res as { end: Writer }).end = hold('end')
}

export function attach(req: IncomingMessage, ok: AuthOk): void {
  req.url = ok.url
  sessions.set(req, {
    userId: ok.userId,
    source: ok.source,
    accessToken: ok.accessToken,
    anonymous: ok.anonymous,
    ctx: ok.ctx
  })
}
