import { onScopeDispose, shallowRef, type ShallowRef } from 'vue'
import type { PageAccess, PageGuard } from './guard.js'

export function usePageAccess(guard: PageGuard, page: string): Readonly<ShallowRef<PageAccess>> {
  const leave = guard.enter(page)
  const read = (): PageAccess => ({ decision: guard.decide(page), redirect: guard.redirect(page) })
  const access = shallowRef(read())
  const stop = guard.subscribe(() => {
    if (guard.decide(page) !== access.value.decision) access.value = read()
  })
  onScopeDispose(() => {
    stop()
    leave()
  })
  return access
}
