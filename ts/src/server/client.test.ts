import { describe, expect, it } from 'vitest'
import { ProphetClient, newMeta } from './client.js'
import { loadConfig } from './config.js'
import { RequestSeq } from './cursor.js'
import { isKind } from './errors.js'
import { jsonResponse } from './testkit.js'

const config = loadConfig({ SAUTH_ENDPOINT: 'https://auth.test/', SAUTH_APP_SLUG: 'norms', SAUTH_APP_SECRET: 'secret' })

function recorder(respond: (url: string, init: RequestInit) => Response) {
  const seen: { url: string; init: RequestInit }[] = []
  const impl = (async (url: string, init: RequestInit) => {
    seen.push({ url, init })
    return respond(url, init)
  }) as unknown as typeof fetch
  return { seen, client: new ProphetClient(config, impl) }
}

describe('ProphetClient', () => {
  it('sends the app credentials and unwraps the envelope', async () => {
    const { seen, client } = recorder(() => jsonResponse({ ok: 1 }))
    const out = await client.get<{ ok: number }>('sync/1.2?consumer=c')
    expect(out).toEqual({ ok: 1 })
    expect(seen[0]!.url).toBe('https://auth.test/sam/sync/1.2?consumer=c')
    const headers = seen[0]!.init.headers as Record<string, string>
    expect(headers['SAuth-App-Slug']).toBe('norms')
    expect(headers['SAuth-App-Secret']).toBe('secret')
    expect(headers['X-Request-ID']).toBeTruthy()
  })

  it('sends a machine client as basic auth instead of the app secret', async () => {
    const { seen, client } = recorder(() => jsonResponse(null))
    await client.get('x', { credentials: { id: 'id', secret: 's' } })
    const headers = seen[0]!.init.headers as Record<string, string>
    expect(headers.Authorization).toBe(`Basic ${Buffer.from('id:s').toString('base64')}`)
    expect(headers['SAuth-App-Secret']).toBeUndefined()
  })

  it('forwards the actor and posts json', async () => {
    const { seen, client } = recorder(() => jsonResponse({}))
    await client.post('claim', { name: 'n' }, { forward: { userId: 'u1', ip: '1.1.1.1', userAgent: 'ua' } })
    const headers = seen[0]!.init.headers as Record<string, string>
    expect(headers['SAuth-Forwarded-User']).toBe('u1')
    expect(headers['SAuth-Forwarded-For']).toBe('1.1.1.1')
    expect(headers['SAuth-Forwarded-Agent']).toBe('ua')
    expect(headers['Content-Type']).toBe('application/json')
    expect(seen[0]!.init.body).toBe('{"name":"n"}')
    expect(seen[0]!.init.method).toBe('POST')
  })

  it('maps the statuses onto the error kinds', async () => {
    const statuses: Record<number, string> = { 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 409: 'conflict', 400: 'bad_request', 500: 'internal' }
    for (const [status, kind] of Object.entries(statuses)) {
      const { client } = recorder(() => new Response('{"error":{"message":"why"}}', { status: Number(status) }))
      const err = await client.get('x').catch((e) => e)
      expect(isKind(err, kind as never)).toBe(true)
    }
  })

  it('reports the home prophet on a 409 that names one', async () => {
    const { client } = recorder(() => new Response('', { status: 409, headers: { 'SAuth-Home': 'p2' } }))
    const err = await client.get('x').catch((e) => e)
    expect(isKind(err, 'not_home')).toBe(true)
    expect(isKind(err, 'conflict')).toBe(true)
    expect(err.message).toContain('p2')
  })

  it('carries the message of a 400', async () => {
    const { client } = recorder(() => new Response('{"error":{"message":"name is required"}}', { status: 400 }))
    const err = await client.get('x').catch((e) => e)
    expect(err.message).toContain('name is required')
  })

  it('reads the prophet, the status and the highest SAuth-Seq', async () => {
    const { client } = recorder(() => jsonResponse({}, { status: 201, headers: { 'SAuth-Prophet': 'p1', 'SAuth-Seq': '4.2' } }))
    const meta = newMeta()
    const request = new RequestSeq(1000)
    await client.post('claim', {}, { meta, requestSeq: request })
    expect(meta).toMatchObject({ status: 201, prophet: 'p1', seq: { txid: 4, seq: 2 } })
    expect(request.get()).toEqual({ txid: 4, seq: 2 })
  })

  it('ignores an unreadable SAuth-Seq', async () => {
    const { client } = recorder(() => jsonResponse({}, { headers: { 'SAuth-Seq': 'x' } }))
    const meta = newMeta()
    await client.get('x', { meta })
    expect(meta.seq).toEqual({ txid: 0, seq: 0 })
  })

  it('sends to the bound endpoint and a target overrides it', async () => {
    const { seen, client } = recorder(() => jsonResponse({}))
    client.bind('https://bound.test', 'p9')
    await client.get('a')
    await client.get('b', { target: { endpoint: 'https://t.test', slug: 's', secret: 'x' } })
    expect(seen[0]!.url).toBe('https://bound.test/sam/a')
    expect(seen[1]!.url).toBe('https://t.test/sam/b')
    expect(client.prophet).toBe('p9')
  })

  it('fetches the app seed once', async () => {
    let calls = 0
    const { client } = recorder(() => {
      calls++
      return jsonResponse({ private_seed: 'abc', owner_id: 'o' })
    })
    expect((await client.appSeed()).private_seed).toBe('abc')
    await client.appSeed()
    expect(calls).toBe(1)
    client.dropAppSeed()
    await client.appSeed()
    expect(calls).toBe(2)
  })

  it('refuses an empty seed', async () => {
    const { client } = recorder(() => jsonResponse({ private_seed: '' }))
    await expect(client.appSeed()).rejects.toThrow('no app seed')
  })
})
