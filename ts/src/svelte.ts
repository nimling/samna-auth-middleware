import type { PageAccess, PageGuard } from './guard.js'

export function usePageAccess(guard: PageGuard, page: string): { subscribe: (run: (access: PageAccess) => void) => () => void } {
  const runs = new Set<(access: PageAccess) => void>()
  let access: PageAccess | null = null
  let leave: (() => void) | null = null
  let stop: (() => void) | null = null

  function read(): void {
    const decision = guard.decide(page)
    if (access && access.decision === decision) return
    access = { decision, redirect: guard.redirect(page) }
    for (const run of runs) run(access)
  }

  return {
    subscribe(run) {
      if (runs.size === 0) {
        leave = guard.enter(page)
        stop = guard.subscribe(read)
        access = null
      }
      runs.add(run)
      if (access) run(access)
      else read()
      return () => {
        runs.delete(run)
        if (runs.size > 0) return
        stop?.()
        leave?.()
        stop = null
        leave = null
      }
    }
  }
}
