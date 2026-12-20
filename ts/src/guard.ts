import { listenFetch } from './fetch.js'
import { expandAccess, scopePages } from './nimpress.js'
import type { ViewerClaim } from './session.js'
import { ACCESS_DENY, ACCESS_READ } from './types.js'

export type PageDecision = 'open' | 'blocked' | 'signin' | 'unknown'

export type PageRedirect = { path: string; state: { page: string } }

export type PageAccess = { decision: PageDecision; redirect: PageRedirect | null }

export type RouteGuard = () => Promise<string | null | undefined | { path: string; state?: any }>

export interface PageGuardOptions {
  blockedPath: string
  signInPath: string
  claims?: () => Promise<ViewerClaim[]>
}

export interface PageGuard {
  attach: (client?: object) => () => void
  enter: (page: string) => () => void
  decide: (page: string) => PageDecision
  check: (page: string) => Promise<PageDecision>
  redirect: (page: string) => PageRedirect | null
  route: (page: string) => RouteGuard
  subscribe: (listener: () => void) => () => void
}

type Answer = 'read' | 'denied' | 'signin' | 'none'

type Tally = Record<Answer | 'pending', number> & { last: PageDecision }

type Result = {
  data?: unknown
  error?: { status?: number | null } | null
  meta?: { response?: { status?: number } | null } | null
}

const READ_METHODS = new Set(['GET', 'HEAD'])

function tally(last: PageDecision): Tally {
  return { read: 0, denied: 0, signin: 0, none: 0, pending: 0, last }
}

function within(page: string, key: string): boolean {
  return key === page || key.startsWith(`${page}.`)
}

function depth(key: string): number {
  return key.split('.').length
}

function grants(access: unknown): boolean | null {
  if (!access || typeof access !== 'object') return null
  const mask = (access as { access?: unknown }).access
  if (typeof mask !== 'number') return null
  const effective = expandAccess(mask)
  return (effective & ACCESS_DENY) === 0 && (effective & ACCESS_READ) !== 0
}

function rows(payload: unknown): unknown[] {
  if (payload === undefined || payload === null) return []
  if (Array.isArray(payload)) return payload
  if (typeof payload !== 'object') return [payload]
  const body = payload as Record<string, unknown>
  if ('access' in body || !('data' in body)) return [body]
  const data = body.data
  if (data === undefined || data === null) return []
  return Array.isArray(data) ? data : [data]
}

function answerOf(status: number, payload: unknown): Answer {
  if (status === 401) return 'signin'
  if (status === 403) return 'denied'
  if (status < 200 || status >= 300) return 'none'
  let denied = false
  for (const row of rows(payload)) {
    if (grants(row && typeof row === 'object' ? (row as { access?: unknown }).access : null) === false) {
      denied = true
      continue
    }
    return 'read'
  }
  return denied ? 'denied' : 'none'
}

function resultAnswer(result: Result): Answer {
  if (result.error) return typeof result.error.status === 'number' ? answerOf(result.error.status, undefined) : 'none'
  return answerOf(result.meta?.response?.status ?? 200, result.data)
}

async function responseAnswer(response: Response, copy: Response | null): Promise<Answer> {
  if (!copy) return answerOf(response.status, response.ok ? true : undefined)
  return answerOf(response.status, await copy.json().catch(() => undefined))
}

function decisionOf(sum: Tally): PageDecision {
  if (sum.read > 0) return 'open'
  if (sum.signin > 0) return 'signin'
  if (sum.pending > 0 || sum.none > 0 || sum.denied === 0) return 'unknown'
  return 'blocked'
}

export function createPageGuard(options: PageGuardOptions): PageGuard {
  const tallies = new Map<string, Tally>()
  const listeners = new Set<() => void>()
  let active: string[] = []
  let opened: Promise<string[]> | null = null
  let queued = false

  function notify(): void {
    if (queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      for (const listener of listeners) listener()
    })
  }

  function fold(page: string): Tally {
    const sum = tally(tallies.get(page)?.last ?? 'unknown')
    for (const [key, entry] of tallies) {
      if (!within(page, key)) continue
      sum.read += entry.read
      sum.denied += entry.denied
      sum.signin += entry.signin
      sum.none += entry.none
      sum.pending += entry.pending
    }
    return sum
  }

  function current(): string | null {
    let found: string | null = null
    for (const key of active) if (found === null || depth(key) >= depth(found)) found = key
    return found
  }

  function begin(): ((answer: Answer) => void) | null {
    const page = current()
    if (page === null) return null
    let entry = tallies.get(page)
    if (!entry) {
      entry = tally('unknown')
      tallies.set(page, entry)
    }
    const into = entry
    into.pending += 1
    notify()
    let settled = false
    return (answer) => {
      if (settled) return
      settled = true
      into.pending -= 1
      into[answer] += 1
      notify()
    }
  }

  function leave(page: string): void {
    const kept = active.filter((key) => !within(page, key))
    if (kept.length === active.length) return
    active = kept
    notify()
  }

  function enter(page: string): () => void {
    if (!active.includes(page)) {
      const reset = [...tallies.keys(), page].filter((key) => within(page, key) && !active.includes(key))
      const lasts = new Map(reset.map((key) => [key, decisionOf(fold(key))]))
      for (const [key, last] of lasts) tallies.set(key, tally(last))
      active = [...active.filter((key) => within(key, page) || within(page, key)), page]
      notify()
    }
    return () => leave(page)
  }

  function decide(page: string): PageDecision {
    return decisionOf(fold(page))
  }

  async function check(page: string): Promise<PageDecision> {
    if (options.claims) {
      opened ??= options.claims().then(scopePages, () => [])
      if ((await opened).includes(page)) return 'open'
    }
    const sum = fold(page)
    const answered = sum.read + sum.denied + sum.signin + sum.none + sum.pending > 0
    return answered ? decisionOf(sum) : sum.last
  }

  function target(page: string, decision: PageDecision): PageRedirect | null {
    if (decision === 'blocked') return { path: options.blockedPath, state: { page } }
    if (decision === 'signin') return { path: options.signInPath, state: { page } }
    return null
  }

  function attachClient(client: { get: (...args: unknown[]) => Promise<Result> }): () => void {
    const original = client.get
    const wrapped = (...args: unknown[]): Promise<Result> => {
      const settle = begin()
      const result = original.apply(client, args)
      if (settle) result.then((value) => settle(resultAnswer(value)), () => settle('none'))
      return result
    }
    client.get = wrapped
    return () => {
      if (client.get === wrapped) client.get = original
    }
  }

  function attach(client?: object): () => void {
    if (client === undefined) {
      return listenFetch((method, answer) => {
        if (!READ_METHODS.has(method.toUpperCase())) return
        const settle = begin()
        if (!settle) return
        answer.then(
          (response) => {
            const json = response.ok && (response.headers.get('content-type') ?? '').includes('json')
            return responseAnswer(response, json ? response.clone() : null).then(settle)
          },
          () => settle('none')
        )
      })
    }
    if (typeof (client as { get?: unknown }).get !== 'function') throw new TypeError('attach takes a nimquery client')
    return attachClient(client as { get: (...args: unknown[]) => Promise<Result> })
  }

  return {
    attach,
    enter,
    decide,
    check,
    redirect: (page) => target(page, decide(page)),
    route: (page) => async () => {
      const found = target(page, await check(page))
      if (!found) enter(page)
      return found
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    }
  }
}
