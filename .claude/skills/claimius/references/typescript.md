# A disciple in TypeScript

The server tree of `@nimling/samna-auth-middleware`, imported from `@nimling/samna-auth-middleware/server` and written in `samna_auth_middleware/ts/src/server/`. It is the disciple side for a Node host: request validation, the access lookups, routed claim writes, the pull and retention. It mirrors the Go disciple module for module, so `access.md` holds for it with the names below.

## Installing

1. The package ships as a file on the GitHub release of each tag, `nimling-samna-auth-middleware-<version>.tgz`, and on no registry. The repo is public, so the install needs no token and no `.npmrc`.
2. `pnpm add https://github.com/nimling/samna-auth-middleware/releases/download/v<version>/nimling-samna-auth-middleware-<version>.tgz pg bcryptjs`, with `<version>` the release, such as `2.0.0-alpha0170`. The import name stays `@nimling/samna-auth-middleware`. `pg` and `bcryptjs` are optional peers the server tree needs; the browser half needs neither. Moving to a new release is the same command with the new version.
3. The database is the same as for a Go disciple: the `Claimius Schema` include of `disciple/database` at the tag of the package version, applied by `smig`, and `claimius.upsert_disciple_state` at setup. A missing state row is the error kind `no_disciple_state`.
4. The environment is the same `SAUTH_` and `PG*` keys, read by `loadConfig`; the host never reads one itself.

## Starting

1. `const disciple = await Disciple.create()` connects the pool, loads the public claims and resolves the OIDC endpoints. `DiscipleOptions` takes `env`, `logger`, `db`, `fetch`, `auth` and `retention`.
2. `await disciple.start({ signal })` starts the pull, one puller per database. `await disciple.close()` stops it and closes the pool, after the http server has shut down.
3. Debug mode is the same keys as in Go, `SAUTH_DEBUG_USER_ID` and `SAUTH_DEBUG_CLIENTS`, read by `debugMode`.

## Authenticating a request

1. `node:http`: `withAuth(disciple, handler)` wraps a `(req, res, session)` handler.
2. Express and Connect: `app.use(connectMiddleware(disciple))`, then `sessionOf(req)` in the handler.
3. Any other framework: `disciple.authenticate({ method, url, headers, remoteAddress })`. On `ok: false` answer with the `status`, `headers`, `setCookies`, `location` and `body` it carries; on `ok: true` use `userId` and pass `ctx` on.
4. The `Session` is `userId`, `source` (`bearer`, `cookie`, `client`, `anonymous` or `debug`), `accessToken`, `anonymous` and `ctx`. A request with no credential is the anonymous user, `ANONYMOUS_USER_ID`, exactly as in Go; no route is marked public.
5. Pass `session.ctx` as the last argument of every call below. It carries the access code the request presented and the position of its routed writes.
6. Both adapters turn a `403` answered to the anonymous user into `401`, and hold the response of a request that made routed writes until the pull has applied them.
7. `./server` serves no route of its own. Login, callback and logout are the separate entry below, so a host that only validates requests loads none of it.

## Login, callback and logout

1. `@nimling/samna-auth-middleware/server/login` is its own entry, outside `./server`: `new Login()` reads the same environment and needs no database and no `Disciple`.
2. `login.getLogin(req)`, `login.getCallback(req)` and `login.getLogout(req)` take the `{ method, url, headers }` request and answer a `LoginResponse` of `status`, `headers`, `setCookies`, `location` and `body`; `sendLogin(res, response)` writes one to a Node response.
3. Mount them outside the authenticated group, at the path of `SAUTH_REDIRECT_URI` and beside it: `/api/auth/login`, `/api/auth/callback`, `/api/auth/logout`.

```ts
import { toAuthRequest } from '@nimling/samna-auth-middleware/server'
import { Login, sendLogin } from '@nimling/samna-auth-middleware/server/login'

const login = new Login()
app.get('/api/auth/login', (req, res) => sendLogin(res, login.getLogin(toAuthRequest(req))))
app.get('/api/auth/callback', async (req, res) => sendLogin(res, await login.getCallback(toAuthRequest(req))))
app.get('/api/auth/logout', async (req, res) => sendLogin(res, await login.getLogout(toAuthRequest(req))))
```

4. It is the Go `GetLogin`, `GetCallback` and `GetLogout` of `disciple/echo/auth.go`: PKCE with the verifier and state in cookies, `next` carried in the state and kept to the origin of `SAUTH_PAGE_REDIRECT`, one retry within a minute and then the error page. Initiate apps and the cli login are not in it.

## Gating an endpoint

1. Before a write, or a read of one row: `disciple.mutationAccess(userId, id, 'public.<table>', required, ctx)`. It answers the `AccessClaim` or throws a `SamnaError`: `isKind(err, 'not_found')` is 404, `isKind(err, 'no_access')` is 403.

```ts
import { connectMiddleware, Disciple, isKind, sessionOf } from '@nimling/samna-auth-middleware/server'
import { ACCESS_WRITE } from '@nimling/samna-auth-middleware'

const disciple = await Disciple.create()
await disciple.start()
app.use('/api', connectMiddleware(disciple))

app.put('/api/device/:id', async (req, res) => {
  const session = sessionOf(req)!
  try {
    const ac = await disciple.mutationAccess(session.userId, req.params.id, 'public.device', ACCESS_WRITE, session.ctx)
    res.json(await updateDevice(req.params.id, req.body, ac))
  } catch (err) {
    if (isKind(err, 'not_found')) return res.sendStatus(404)
    if (isKind(err, 'no_access')) return res.sendStatus(403)
    throw err
  }
})
```

`updateDevice` stands for the host's own write.

2. The bits are `ACCESS_OWNER`, `ACCESS_WRITE`, `ACCESS_READ`, `ACCESS_EXECUTE`, `ACCESS_DENY`, `ACCESS_MEMBER` and `ACCESS_ALL`, exported by the root entry `@nimling/samna-auth-middleware`.
3. A row the host inserts or updates stamps `sa_created_by` with `ac.user_claim_id` and nothing else.
4. `disciple.guard(req, { objectId, objectType, requiredAccess })` authenticates and reads `getAccess` in one call; `access` is null when the actor lacks it.
5. The other lookups carry the Go names in camel case, on `Disciple` or as functions taking the `Db` first: `getAccess`, `hasAccess`, `getDirectAccess`, `mutationAccessMany`, `userAccess`, `rootAccess`, `scopeAccess`. Which one when: `access.md`.
6. A capability with no object, such as a page: `disciple.scopeAccess(userId, '$.page', required, ctx)`. An empty array is the answer no.

## Listing

1. `disciple.getObjects(userId, 'public.<table>', ACCESS_READ, { after, limit }, ctx)` answers the page of what the actor reaches in `object_id` order: `object_id`, `access`, `scope`, `owner_id`, `location_id`, `root_id`, `name`, `description`, `link`. Pass the last `object_id` as `after` for the next page.
2. To filter the host's own query in one statement: `objectWhere(table, userId, objectType, required, { objectId, after, limit, firstParam })` answers `whereSql`, `orderSql` and `params`, numbered from `firstParam`, the twin of the Go `ObjectWhere`. `table` is the table or its alias; with `objectId` it is the check of that one row. `userWhere(userId, required)` and `claimWhere(userId, required)` answer the predicate for a `samna_user` and a `claim` listing.
3. The same join written by hand: `patterns.md` Building a query against your own table.
4. A listing row is no authority to act; call `mutationAccess` on the one row before a write.

## Column security

1. `AccessClaim.scope` and each `ObjectListing.scope` carry the field masks of the pair. `null` means every column carries `access`.
2. Otherwise it is an object of column name to mask, with `*` the mask of every column it does not name.
3. The host renders the row, so the host redacts: a column whose mask lacks `ACCESS_READ` is left out of the response, and a column whose mask lacks `ACCESS_WRITE` is refused in a write body. The package carries no helper for it.
4. A column is opened or closed by data, never by code: a binding whose `scope` names the columns, `{ "first_name": true, "last_name": true }`, written with `insertBinding`, or a deny claim bound with a scope. The design is `samna_auth_middleware/.nimpress/claimius/redaction.md`.

## Writing claims, bindings and grants

1. `disciple.writes` is the `ClaimWriter`: `insertClaim`, `updateClaim`, `deleteClaim`, `insertBinding`, `updateBinding`, `deleteBinding`, `insertGrant`, `updateGrant`, `deleteGrant`.
2. Each takes the `AccessClaim` `mutationAccess` answered as its first argument and refuses a null one with `no_access`. Never build an `AccessClaim` by hand or change a field on one.
3. A deployed disciple routes each to the prophet and applies the answer locally; the write is readable when the call returns.
4. A new row of the host's own table is bound with `insertBinding(ac, ac.claim_id, { object_id, object_type, inherits: true })`, or only its creator sees it.
5. The host calls no `claimius` write function from its own SQL and never selects a `claimius` table.

## Tests

`ts/src/server/<name>.test.ts`, the database ones behind `SAUTH_DBTEST=disciple`, run by `just test-ts`.
