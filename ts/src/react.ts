import { useEffect, useSyncExternalStore } from 'react'
import type { PageAccess, PageGuard } from './guard.js'

export function usePageAccess(guard: PageGuard, page: string): PageAccess {
  guard.enter(page)
  useEffect(() => guard.enter(page), [guard, page])
  const decision = useSyncExternalStore(guard.subscribe, () => guard.decide(page), () => guard.decide(page))
  return { decision, redirect: guard.redirect(page) }
}
