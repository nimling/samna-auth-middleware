# @nimling/samna-auth-middleware

TypeScript caller for `samna_auth`. Reads OIDC discovery, builds login and logout redirect URLs, reads the active session cookie, and validates access tokens with `jose`. The Go middleware in this same repo remains the canonical implementation; this package surfaces a focused subset that fits browser and edge runtimes.

## Roles by runtime

Capabilities split on whether the runtime can hold a confidential client secret. Browsers cannot. Node servers and edge runtimes can.

### Always available, browser and server

1. Read the OIDC discovery document and JWKS from a samna_auth host.

2. Validate an access token signed by samna_auth.

3. Read the `sauth_access_token` cookie from `document.cookie` and validate it.

4. Build redirect URLs:

4.1. `getLoginUrl(provider?, returnTo?)` returns `${endpoint}/api/auth/login?app=${slug}&...`.

4.2. `getLogoutUrl(returnTo?)` returns the matching logout URL.

5. Drive the redirect: `startLogin` and `endSession` call those URLs from the browser.

6. Wrap `fetch` to include credentials and raise a typed `AuthError` on 401.

### Requires `client_id` and `client_secret`, server only

These flows hold a confidential secret and must run on a first-party backend.

1. Authorization code exchange at `/oauth/token`, through `postAuthCode`.

2. Refresh token exchange at `/oauth/token`, through `postRefreshToken`.

3. Service to service calls with client credentials, through `createServiceClient`.

4. Local schema sync, in Go and in the Node backend variant behind `@nimling/samna-auth-middleware/server`; a browser cannot hold the resulting database.

### Service to service

`createServiceClient` calls another Samna service with a machine client's credentials. It sends HTTP basic auth, unwraps the response envelope and returns `data`, and maps 401, 403, 404, 400 and 409 onto the exported `Err*` sentinels. 204 resolves to `undefined`.

```ts
import { createServiceClient } from '@nimling/samna-auth-middleware'

const api = createServiceClient({
  baseUrl: process.env.CONTENT_BASE_URL!,
  clientId: process.env.CONTENT_CLIENT_ID!,
  clientSecret: process.env.CONTENT_CLIENT_SECRET!
})

const articles = await api.get<Article[]>('/api/article')
```

The client id becomes the actor on the serving side, so what comes back is decided by the claims bound to that client. To act on behalf of a signed in human on the same call, pass `userToken` or `userExternalId` in the per call options; they travel as `SAuth-User-Token` and `SAuth-User-ID`.

Creating the client and granting it a claim happens on the prophet. See `docs/clients.md` in the repo root.

## Best practice: never ship client credentials to a plain frontend

This matches what the Go middleware in this repo documents and what `samna_auth` enforces. A `client_id` and `client_secret` represent the application, not the user. A frontend bundle is public by construction, so any secret embedded in it is the same as no secret at all.

When a flow needs the secret:

1. A first-party backend holds the secret in an environment variable.

2. The browser starts the login by being redirected to `samna_auth` through `getLoginUrl` or `startLogin`.

3. `samna_auth` redirects back to the first-party backend's callback URL with an authorization code.

4. The backend exchanges that code with its secret to obtain tokens, then sets the `sauth_access_token` cookie on the user's response.

5. From that point the browser only carries the cookie. The session is read with `readSessionFromDocument`. The browser never sees the secret.

The pattern matches the existing Go middleware's authentication flow. See the repo's top-level `README.md` for the canonical sequence.

## API

```ts
import {
  configureEdge,
  getLoginUrl,
  getLogoutUrl,
  getAppSlug,
  getAuthEndpoint,
  readSessionFromDocument,
  startLogin,
  endSession,
  createAuthFetch,
  validateToken,
  getOpenIDConfiguration,
  getJWKS,
  type ClaimUser
} from '@nimling/samna-auth-middleware'

configureEdge({
  endpoint: 'https://auth.example.com',
  clientSlug: 'docs'
})

const user: ClaimUser | null = await readSessionFromDocument()

startLogin('microsoft', window.location.pathname)

const url = getLoginUrl(undefined, '/protected')
```

## Consent and analytics

One call reads the visitor's consent, starts capture when the analytics category
is granted, and shows the banner when no decision is stored under the current
policy. Nothing it does can throw into the host app.

```ts
import { configureConsent, postView } from '@nimling/samna-auth-middleware'

await configureConsent({ endpoint: '/api' })

router.afterEach((to) => postView(to.fullPath))
```

The decision is stored against the account on the prophet, so one answer covers
every app the person signs in to. Reopen the sheet from a settings control with
`openConsentSheet()`, whether or not a decision is stored, and remove it without
recording one with `closeConsentSheet()`.

| Call | Does |
|---|---|
| `configureConsent(options)` | Reads consent, starts capture when it is already granted, and shows the sheet when the visitor has not decided under the current policy. The one call an app needs |
| `configureAnalytics(options)` | Reads the visitor's consent first and starts recording only when the analytics category is granted |
| `getConsent()` | Reads the decision from the backend; it resolves across every samna_auth app |
| `postConsent(categories)` | Records the decision and starts or stops capture to match it |
| `getConsentState()` | The current state, or null before the first read resolves |
| `postView(path, title)` | Records a page view; a single page app calls it on every route change, since a history navigation fires no load event |
| `flush(beacon)` | Posts the batch, from the worker when there is one; a failure is swallowed so capture never surfaces an error into the page |
| `stopAnalytics()` | Stops capture, releases every listener and drops the queue, as when the visitor withdraws the analytics category |

The categories a sheet carries come from the `data-categories` attribute, a comma
separated list where a name on its own starts on and a name suffixed with `:off`
starts off; absent means every category, each starting on. A category left out
is one the app does not use: the sheet leaves it out and the stored decision
records it false. `necessary` is always carried, always on and cannot be
switched off.

Pointer samples are folded into heat cells per page and viewport width as they
arrive, on the grid the prophet folds into, so an hour of mouse movement sends a
few hundred cell counts instead of tens of thousands of positions. The batch
class is stringified into the worker, so it reaches nothing outside itself.

The backend half mounts the same way every other saecho handler does. Put it
outside any group that requires a session, because an anonymous visitor reaches
consent before they have one:

```go
auth := e.Group("/api/auth")
auth.GET("/consent", saecho.GetConsent)
auth.POST("/consent", saecho.PostConsent)
auth.POST("/analytics", saecho.PostAnalytics)
```

The read routes answer with what was recorded about other people, so they belong
on a group that requires a session, behind whatever page grant gates the
consumer's admin surface:

```go
analytics := api.Group("/analytics")
analytics.GET("/event", saecho.GetAnalyticsEvents)
analytics.GET("/session", saecho.GetAnalyticsSessions)
```

## Uptime status

`getAppStatus(endpoint, slug)` reads the prophet's public status route,
`GET <endpoint>/api/app/<slug>/status`, with plain `fetch` and no framework, so
a nimpress page or any web can draw an app's uptime. It resolves to a
`MonitorStatus`: the app's enabled monitors with `last_checked_at`, `last_ok`
and their per day `days`, and the open incidents. It throws `ErrNotFound` for
an unknown app and an `Error` for any other failure.

```ts
import { getAppStatus } from '@nimling/samna-auth-middleware'

const status = await getAppStatus('https://auth.example.com', 'nimployer')
for (const monitor of status.monitors) {
  console.log(monitor.name, monitor.last_ok, monitor.days?.length)
}
```

The types `Monitor`, `MonitorCheck`, `MonitorCheckDay`, `MonitorIncident`,
`MonitorStatus`, `Beat`, `BeatCheck` and `Heartbeat` mirror the Go json. A
disciple that mounts `saecho.GetUptimeStatus` serves the same shape from its
own origin, so a page can also read it from there without knowing the prophet.

## Node backend variant

`@nimling/samna-auth-middleware/server` does for a Node service what the Go disciple does: it pulls the app's slice from the prophet's sync feed into the service's own Postgres, runs retention, resolves each request to a user and answers access through the claimius SQL functions. It is a server only export: the entries above load no Postgres client and no Node built in, and nothing in them changes. The tree under `src/server/` mirrors the Go disciple and the Rust crate module for module, and loads in native Node ESM.

1. Install `pg` beside the package. It is an optional peer dependency, the database client the Go side's pgdriver and the Rust side's tokio-postgres map to. `bcryptjs` is the second optional peer, needed only when machine clients authenticate with basic auth.

2. The environment is the one in the repo's `connect.md`: `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` and `PGPASSWORD` for the service's own database holding its replicated `claimius` schema (`PGSSLMODE` defaults to `verify-full`), `SAUTH_ENDPOINT`, `SAUTH_APP_SLUG` and `SAUTH_APP_SECRET` for the prophet, and optionally `SAUTH_REPLICA_DSN`, `SAUTH_CLIENT_TIMEOUT`, `SAUTH_RETENTION`, `SAUTH_RATE_LIMIT`, `SAUTH_RATE_PERIOD`, `SAUTH_REDIRECT_URI`, `SAUTH_COOKIE_DOMAIN`, `SAUTH_COOKIE_SAMESITE`, `SAUTH_COOKIE_SECURE` and the debug keys `SAUTH_DEBUG_USER_ID` and `SAUTH_DEBUG_CLIENTS`.

3. One `Disciple` holds the pool, the prophet client, the authenticator and the claim writer. `start()` runs the retention loop and the pull loop, each under the advisory lock the Go disciple takes, so one replica of a service leads each. Each page applies in one transaction under `SET LOCAL claimius.replay_mode = 'true'`, retention is `claimius.prune` once an hour, and the loop drains `access_diff` and removes orphan bindings between pulls.

```ts
import { createServer } from 'node:http'
import { Disciple, withAuth } from '@nimling/samna-auth-middleware/server'
import { ACCESS_READ, OBJECT_TYPE_ORGANIZATION } from '@nimling/samna-auth-middleware'

const disciple = await Disciple.create()
const sync = await disciple.start()

const server = createServer(
  withAuth(disciple, async (req, res, session) => {
    const access = await disciple.getAccess(session.userId, orgId, OBJECT_TYPE_ORGANIZATION, ACCESS_READ, session.ctx)
    res.end(JSON.stringify({ user: session.userId, access: access.access }))
  })
)

process.on('SIGTERM', async () => {
  server.close()
  await sync.stop()
  await disciple.close()
})
```

4. A request resolves to a user in the order the Go `smw.UserAuthMiddleware` uses: bearer token, session cookie (with the double submit csrf token on a write and the refresh when the access token expired), machine client by basic auth, then the anonymous user under `SAUTH_RATE_LIMIT` per `SAUTH_RATE_PERIOD`. A forwarded `SAuth-User-Token` or `SAuth-User-ID` acts as that user when the client may read the owner organization. A code in `samk`, `SAuth-Code` or the `__Host-sauth_samk` cookie reaches the walk as `claimius.samk` for the statements of that request. A reply is held until the disciple applied the routed write the request made, and the anonymous user's 403 is answered as 401.

5. The core is `disciple.authenticate(request)`, a function from `{ method, url, headers, remoteAddress }` to a user or a refusal, and `disciple.guard(request, { objectId, objectType, requiredAccess })`, which adds the access answer. `withAuth(disciple, handler)` is the adapter for a plain Node `http` server and `connectMiddleware(disciple)` the one for Express, Connect and Vite middleware; both put the session on the request, read it back with `sessionOf(req)`, and write a refusal themselves.

```ts
import { connectMiddleware, sessionOf } from '@nimling/samna-auth-middleware/server'

vite.middlewares.use('/api', connectMiddleware(disciple))
vite.middlewares.use('/api', (req, res) => res.end(sessionOf(req)!.userId))
```

6. Access is only the claimius functions, never a SELECT on a `claimius.*` table: `getAccess`, `getDirectAccess`, `mutationAccess`, `mutationAccessMany`, `scopeAccess`, `userAccess`, `rootAccess`, `getObjects` and `postAccessDiffDrain`. `sa_created_by` comes only from the `user_claim_id` of the returned access claim. The one place the variant reads a replicated table is the lookup of a machine client by `client_id` and, in debug mode, of `user_identity`, as the Go middleware does.

7. `disciple.writes` writes claims, grants and bindings. A routed disciple posts them to the prophet's `/sam/claim` routes with the actor forwarded and applies the answer under `replay_mode`; a disciple in debug mode calls `insert_claim`, `insert_user_claim`, `insert_claim_object` and their update and delete functions. The disciple never writes a claimius table itself.

8. Not mirrored from the Go disciple: the peer prophet pull, DPoP and mTLS bound tokens (a token carrying `cnf` is refused), the Entra token database login (`PGPASSWORD` is required), the notification listener, the Initiate apps and their cookie scope, the cli login routes, the `/sam` handlers a disciple mounts, the form body client credentials, and the app seed's use for secrets (the seed is fetched and held in memory). The analytics, audit and uptime reporters are the Go and Rust side's.

9. The tests sit beside the modules as `src/server/*.test.ts`. `SAUTH_DBTEST=disciple pnpm test` also runs `src/server/dbtest.test.ts` against the `PG*` of a `bash scripts/db.sh disciple` database, which `just test-ts` builds and removes.

## Build and publish

```bash
pnpm install
pnpm build
pnpm test
```

The repo's GitHub Actions workflow `typescript-publish.yml` builds and ships this package to GitHub Packages when a `v*` tag is pushed. The Go release workflow handles the Go module independently.
