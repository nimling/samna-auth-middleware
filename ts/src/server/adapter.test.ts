import { createServer, request as httpRequest } from 'node:http'
import type { IncomingMessage, RequestListener } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import { sessionOf, toAuthRequest } from './adapter.js'
import type { AuthOk, AuthRefused, AuthResult } from './auth.js'
import { connectMiddleware } from './connect.js'
import { RequestSeq } from './cursor.js'
import type { Disciple } from './disciple.js'
import { withAuth } from './http.js'
import { fakeDb } from './testkit.js'

const user = 'a0000000-0000-4000-8000-00000000000a'

function ok(over: Partial<AuthOk> = {}): AuthOk {
  return { ok: true, userId: user, source: 'bearer', anonymous: false, ctx: {}, url: '/x', headers: {}, setCookies: [], ...over }
}

function stub(result: AuthResult | (() => Promise<AuthResult>), waits: string[] = []): Disciple {
  const { db } = fakeDb(() => [])
  db.waitForSeq = async (target) => {
    waits.push(`${target.txid}.${target.seq}`)
  }
  return {
    db,
    authenticate: async () => (typeof result === 'function' ? result() : result)
  } as unknown as Disciple
}

const servers: { close: () => void }[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.close()
})

async function serve(listener: RequestListener) {
  const server = createServer(listener)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  servers.push({ close: () => server.close() })
  const port = (server.address() as AddressInfo).port
  return (path = '/x') =>
    new Promise<{ status: number; headers: IncomingMessage['headers']; body: string; order: string[] }>((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path }, (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks).toString(), order: [] }))
      })
      req.on('error', reject)
      req.end()
    })
}

describe('toAuthRequest', () => {
  it('carries the method, url, headers and peer address', async () => {
    let seen: ReturnType<typeof toAuthRequest> | undefined
    const get = await serve((req, res) => {
      seen = toAuthRequest(req)
      res.end('x')
    })
    await get('/p?q=1')
    expect(seen).toMatchObject({ method: 'GET', url: '/p?q=1', remoteAddress: '127.0.0.1' })
    expect(seen!.headers.host).toBeTruthy()
  })
})

describe('withAuth', () => {
  it('writes the refusal: status, body, cookies, headers and location', async () => {
    const refused: AuthRefused = { ok: false, status: 303, body: '', headers: { 'X-RateLimit-Limit': '5' }, setCookies: ['a=1', 'b=2'], location: '/login' }
    const get = await serve(withAuth(stub(refused), () => undefined))
    const res = await get()
    expect(res.status).toBe(303)
    expect(res.headers.location).toBe('/login')
    expect(res.headers['set-cookie']).toEqual(['a=1', 'b=2'])
    expect(res.headers['x-ratelimit-limit']).toBe('5')
  })

  it('runs the handler with the session, the rewritten url and the cookies of the result', async () => {
    const result = ok({ url: '/clean?a=1', setCookies: ['c=3'], headers: { 'Referrer-Policy': 'no-referrer' }, accessToken: 'tok' })
    const get = await serve(
      withAuth(stub(result), (req, res, session) => {
        expect(session).toBe(sessionOf(req))
        res.end(`${req.url} ${session.userId} ${session.source} ${session.accessToken}`)
      })
    )
    const res = await get('/dirty?samk=x&a=1')
    expect(res.body).toBe(`/clean?a=1 ${user} bearer tok`)
    expect(res.headers['set-cookie']).toEqual(['c=3'])
    expect(res.headers['referrer-policy']).toBe('no-referrer')
  })

  it('turns a 403 into a 401 for the anonymous user, on writeHead and on a bare status', async () => {
    const anonymous = ok({ anonymous: true })
    const explicit = await serve(
      withAuth(stub(anonymous), (_req, res) => {
        res.writeHead(403, { 'content-type': 'text/plain' })
        res.end('no')
      })
    )
    expect((await explicit()).status).toBe(401)
    const bare = await serve(
      withAuth(stub(anonymous), (_req, res) => {
        res.statusCode = 403
        res.end('no')
      })
    )
    expect((await bare()).status).toBe(401)
    const signedIn = await serve(
      withAuth(stub(ok()), (_req, res) => {
        res.statusCode = 403
        res.end('no')
      })
    )
    expect((await signedIn()).status).toBe(403)
  })

  it('holds the answer until the disciple applied the routed write of the request', async () => {
    const seq = new RequestSeq(1000)
    seq.put({ txid: 8, seq: 3 })
    const waits: string[] = []
    const get = await serve(
      withAuth(stub(ok({ ctx: { seq } }), waits), (_req, res) => {
        res.write('a')
        res.end('b')
      })
    )
    const res = await get()
    expect(res.body).toBe('ab')
    expect(waits).toEqual(['8.3'])
  })

  it('does not wait when the request made no routed write', async () => {
    const waits: string[] = []
    const get = await serve(withAuth(stub(ok({ ctx: { seq: new RequestSeq(1000) } }), waits), (_req, res) => res.end('x')))
    await get()
    expect(waits).toEqual([])
  })

  it('answers 500 when the handler throws', async () => {
    const get = await serve(
      withAuth(stub(ok()), () => {
        throw new Error('handler')
      })
    )
    expect(await get()).toMatchObject({ status: 500, body: 'Internal Server Error' })
  })
})

describe('connectMiddleware', () => {
  it('calls next with the session set', async () => {
    const middleware = connectMiddleware(stub(ok({ url: '/y' })))
    const get = await serve((req, res) => {
      middleware(req, res, (err) => {
        res.end(err ? 'err' : `${req.url} ${sessionOf(req)?.userId}`)
      })
    })
    expect((await get('/x?samk=1')).body).toBe(`/y ${user}`)
  })

  it('answers the refusal and does not call next', async () => {
    const middleware = connectMiddleware(stub({ ok: false, status: 401, body: 'Unauthorized', headers: {}, setCookies: [] }))
    let called = false
    const get = await serve((req, res) => middleware(req, res, () => (called = true)))
    expect(await get()).toMatchObject({ status: 401, body: 'Unauthorized' })
    expect(called).toBe(false)
  })

  it('passes an authentication failure to next', async () => {
    const middleware = connectMiddleware(
      stub(async () => {
        throw new Error('boom')
      })
    )
    const get = await serve((req, res) => middleware(req, res, (err) => res.end(String((err as Error).message))))
    expect((await get()).body).toBe('boom')
  })
})
