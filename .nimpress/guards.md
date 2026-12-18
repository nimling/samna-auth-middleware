---
layout: doc
title: Page guards
description: The browser half decides whether a page, and each sub page, is shown, blocked or sent to sign in, from what the calls the page makes answered, with adapters for Svelte, Vue and React and route guards for sly-svelte-location-router.
tags: page guard, createPageGuard, usePageAccess, route guard, RouteGuard, sly-svelte-location-router, nimquery, svelte, vue, react, blocked page, sub page
gate: samna-developer
lastUpdated: true
---

# Page guards

A page that only calls endpoints the reader cannot read has nothing to show. `createPageGuard` learns this from the calls themselves, as they answer, so no page lists its endpoints. It never decides access on its own: it reads what the service already answered and hides what the service already refused.

## The decision

A page is the page the reader is on when a call starts. A sub page is written under its page with a dot, `campaign.maps` under `campaign`, the same keys a claim scope carries under `page`. A page's decision folds in the calls of its sub pages; a sub page keeps its own.

| Decision | When |
|---|---|
| `open` | At least one read answered with something the reader may read |
| `blocked` | Every read answered no access: `403`, or rows whose `access` grants no read, and none is still in flight |
| `signin` | No read answered readable and one answered `401` |
| `unknown` | Nothing answered yet, a read is in flight, or a read answered neither, such as an empty list or a `404` |

Only `GET` and `HEAD` count; a write the reader may not make does not block the page it is made from. A row is read as denied only when it carries the `access` relation a service answers with `?with=access`, `{ "access": { "access": <mask> } }`; a row without it was answered, so the reader may read it. `unknown` shows the page, so a guard that has not learned enough never hides anything.

## Creating one

```ts
import { createPageGuard, readClaims } from '@nimling/samna-auth-middleware'

export const guard = createPageGuard({
  blockedPath: '/blocked',
  signInPath: '/login',
  claims: readClaims
})
```

| Option | Holds |
|---|---|
| `blockedPath` | Where a blocked page redirects, with `{ page }` as the navigation state |
| `signInPath` | Where a page that answered `401` redirects, with `{ page }` as the navigation state |
| `claims` | Optional. Loads the reader's claims once; a page a claim's `page` scope names is open ahead of navigation, as `scopePages` reads it |

## Learning from the calls

`guard.attach()` listens to every call made through `guardedFetch` and through the fetch `createAuthFetch` returns. `guard.attach(api)` attaches to a nimquery client instead, the object `createClient` returns, and records every `get` it answers, the reads a nimquery query client makes over it included. The package does not import nimquery and does not depend on it: the client is found by its shape when it is handed over. Both return a function that detaches.

```ts
import { createClient, createQueryClient } from '@nimling/nimquery'
import { guard } from './guard'

export const api = createClient<Paths>({ baseURL, credentials: 'include', operations })
guard.attach(api)
export const queryClient = createQueryClient<Paths, EntityTypes>(api, operations, { entities })
```

A nimquery query client is attached through the client it was created over, because its own hooks report errors and mutations but not a query that answered readable.

## Asking the guard

| Call | Answers |
|---|---|
| `guard.enter(page)` | Makes `page` the page calls are recorded under, starting it afresh when it was not already entered; returns the function that leaves it |
| `guard.decide(page)` | The decision from the calls of this run of the page |
| `guard.check(page)` | Ahead of navigation: `open` when a claim scope names the page, else the decision this session learned the last time the page ran |
| `guard.redirect(page)` | `{ path, state: { page } }` for a blocked or sign in decision, else `null` |
| `guard.subscribe(listener)` | Calls `listener` when a decision may have moved; returns the function that stops it |

## Route guards

`guard.route(page)` returns the `RouteGuard` sly-svelte-location-router runs before it resolves a route. It answers `null` and enters the page when the page may be shown, and `{ path, state: { page } }` to the blocked or sign in path when `check` says it may not. A sub route in a nested router is guarded the same way under its dotted key.

```ts
import type { Routes } from 'sly-svelte-location-router'
import { guard } from './guard'

const routes: Routes = {
  '/campaign/:id': { name: 'campaign', component: () => import('./Campaign.svelte'), guard: guard.route('campaign') }
}

const campaignRoutes: Routes = {
  '/maps': { name: 'maps', component: () => import('./Maps.svelte'), guard: guard.route('campaign.maps') }
}
```

The same `check` serves any router that awaits a guard before it navigates, such as a Vue Router `beforeEach`.

## Adapters

Each framework has its own entry, so the main entry imports none of them. Each `usePageAccess(guard, page)` enters the page while the component lives, leaves it when the component goes, and gives the component `{ decision, redirect }` to show its content, a blocked state or a redirect.

| Entry | Gives |
|---|---|
| `@nimling/samna-auth-middleware/svelte` | A Svelte store of `{ decision, redirect }`; the page is entered while the store has a subscriber |
| `@nimling/samna-auth-middleware/vue` | A shallow ref of `{ decision, redirect }`; the page is left when the component's scope is disposed |
| `@nimling/samna-auth-middleware/react` | `{ decision, redirect }` from a hook; the page is left when the component unmounts |

```svelte
<script lang="ts">
  import { navigate } from 'sly-svelte-location-router'
  import { usePageAccess } from '@nimling/samna-auth-middleware/svelte'
  import { guard } from './guard'

  const access = usePageAccess(guard, 'campaign.maps')
  $effect(() => {
    if ($access.redirect) navigate($access.redirect.path, $access.redirect.state)
  })
</script>

{#if $access.decision !== 'blocked'}
  <Maps />
{/if}
```

`vue` and `react` are optional peer dependencies, needed only by the entry that imports them; the Svelte entry imports nothing of Svelte.
