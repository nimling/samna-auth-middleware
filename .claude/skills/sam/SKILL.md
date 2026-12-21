---
name: sam
description: "Explains how Samna access works and where each part of it is written: claims, the `claimius` schema, the Samna Auth Middleware and Samna Auth, with the intention behind them, and routes a question to the one design page, host guide or SQL file that answers it. Use when asked what a claim, a grant, a binding, a deny, a level, the prophet, a disciple or the anonymous user is; how a service connects to Samna Auth, which `SAUTH_` keys it sets, how it pulls the `Claimius Schema` include or wires `sdb.Init`, `sam.Init` and `smw.UserAuthMiddleware`; how login, sessions, machine clients, cli login, access codes, guests, sync, retention, uptime, the bff or page guards work; why claimius is built the way it is, what a read or a write costs, or how it compares to Zanzibar; and at the start of any task in a service that embeds `github.com/nimling/samna-auth-middleware`. Not for writing or reviewing code that touches `claimius`, which is the claimius skill."
allowed-tools: Read, Grep, Glob
---

The map of Samna access: what each part is for, how a service uses it, and which file holds the detail. The rules for code that reads, writes or checks access are the `claimius` skill beside this one; load it before writing such code.

Every path below is relative to `${CLAUDE_SKILL_DIR}/../../..`, the root of `nimling/samna-auth-middleware`. Read a page there, never from memory.

## The intention

1. One question, one place: may this user or client do this to this object. The answer is a row in the service's own Postgres, so a check is one indexed lookup and never a call to another server.
2. Access is data, not code. A handler asks the database and never decides in Go, a route carries no role, flag or mode, and the logic lives in SQL so every language gets the same answer.
3. One model for every holder: a person, a machine client, a guest and a request with no credential are all users holding claims.
4. Writes are cheap and local. A change settles the actor's own pairs and records the area it touched; every other user pays for exactly that change on their next read, and a share nobody reads is never computed.
5. A service keeps answering when Samna Auth is unreachable, from the copy it already holds.

## The parts

| Part | Is | Lives |
|---|---|---|
| Samna Auth | The identity server and the prophet: login, OAuth and OIDC, tokens, JWKS, apps, machine clients, and the one place grants are decided | [Samna Auth](https://developer.samna.io/solutions/samna-auth/), repo `nimling/samna-auth`, cli `sauth` |
| Claimius | The Postgres schema `claimius`: the tables, the `get_*` reads, the write functions, the triggers and the settle | `prophet/database`, `disciple/database` |
| The middleware | The Go module `github.com/nimling/samna-auth-middleware/v2` that carries claimius for both roles and adds authentication, routed writes, the pull loop and the access calls | this repo |
| The TypeScript package | `@nimling/samna-auth-middleware`: the browser half, and under `./server` the disciple side for a Node host | `ts/` |
| The crate | `samna-auth-middleware`, the disciple side in Rust, pinned by git tag | `rust/` |
| A disciple | A product service mirroring one app of the prophet into its own database | the consumer's repo |

A binary links one role. The prophet holds every app and owns every grant; a disciple pulls its app's source rows and derives access itself.

## The model

1. A claim is a permission template: a mask and an inherit flag. A `user_claim` grants it to one user, optionally inside a window. A `claim_object` binds it to one object, optionally with a narrower mask.
2. The bits: owner 1, write 2, read 4, execute 8, deny 16, member 32. Owner implies write, read and execute; write implies read and execute; execute implies read.
3. An object sits in up to three trees: ownership (`sa_owner_id`), location (`sa_location_id`) and its own parenthood (`sa_parent_id` with `sa_root_id`). A binding reaches every descendant only when the claim and the binding both inherit.
4. A binding on another claim composes the two, one hop and never further.
5. The creator of a row, the user behind its `sa_created_by` grant, holds it in full less what a deny takes.
6. A deny is a claim with bit 16; its other bits name what it subtracts. Only `claim.level` compares: the higher level wins, and at equal levels a deny bound on the object subtracts from every grant there while a deny reached through a tree subtracts only from grants reached through a tree.
7. A user's access to an object is the OR of what survives, stored as one row of `user_object` that no application code reads or writes directly.
8. Three holders and nothing else: a user, a temporary user of type `guest`, and the anonymous user, one per app, whose grants are the public grants of the app.

## Connecting a service

1. The app and its secret come from Samna Auth through `sauth app create` and `sauth app secret create`, never a seed.
2. The environment names the prophet and the app: `SAUTH_ENDPOINT`, `SAUTH_APP_SLUG`, `SAUTH_APP_SECRET`, `SAUTH_REDIRECT_URI`, `SAUTH_PAGE_REDIRECT`, and `PG*` for the service's own database. The middleware reads every `SAUTH_` key itself; the full table is `.nimpress/index.md` Configuration.
3. The schema arrives as the `Claimius Schema` git include of the service's `database/migrate.yml`, `path: disciple/database`, at the same tag its `go.mod` pins, applied by `smig`. A service holds none of the SQL and writes its own migration for its own tables.
4. The host calls `sdb.Init`, then `sam.Init(runCtx)` once, mounts the login routes and `smw.UserAuthMiddleware(nil)` on its api group, and shuts down in the order of `.nimpress/disciple.md` Lifecycle.
5. Its own tables carry the `sa_*` columns and are registered once with `claimius.upsert_table_info`.
6. Only the service backend reaches the prophet. A cli, a browser and a doc know one url, the service's own.

## Working with claims in a handler

1. Before a write, or a read of one object: `sdb.Instance().MutationAccess(ctx, actor, id, type, required)`. It answers 200, 403 or 404 in one round trip and returns the `AccessClaim` whose `UserClaimID` is stamped into `sa_created_by`.
2. A listing: `sdb.ObjectWhere` on the handler's own query. A listing is no authority to act on a row in it.
3. A capability with no object, such as a page: `ScopeAccess` with a jsonpath.
4. A claim, a grant or a binding is written through the builder with that `AccessClaim`; a deployed disciple routes it to the prophet and the answer is upserted locally.
5. A new row is bound to a claim, or only its creator sees it.
6. Sharing something publicly is a grant to the anonymous user, never a route option.
7. Which call when, and everything that must not be done: the `claimius` skill. The same calls in TypeScript and Rust are its `references/typescript.md` and `references/rust.md`.

## Where each question is answered

| Question | Read |
|---|---|
| What claimius is, without formulas | `.nimpress/claimius/plain.md` |
| The model, its math and the index of every page | `.nimpress/claimius/index.md` |
| Claims, grants, bindings, masks, composition, windows | `.nimpress/claimius/claims.md` |
| Denies and levels | `.nimpress/claimius/denials.md` |
| Field masks, and grants with no object | `.nimpress/claimius/redaction.md`, `.nimpress/claimius/capabilities.md` |
| Organizations, locations, registered tables | `.nimpress/claimius/organizations.md`, `locations.md`, `objects.md` |
| Users, machine clients, guests, the anonymous user, access codes, the profile | `.nimpress/claimius/users.md` |
| Apps, Initiate apps, app scoping | `.nimpress/claimius/apps.md`, `docs/app_scoping.md` |
| Every read and every write function with its cost | `.nimpress/claimius/reads.md`, `writes.md` |
| How a change settles | `.nimpress/claimius/materialization.md` |
| Search, graphs, usage | `.nimpress/claimius/search.md`, `graphs.md`, `usage.md` |
| Sync, prophets, peers, handovers | `.nimpress/claimius/sync.md`, `prophets.md` |
| Assets, cost rows, audit | `.nimpress/claimius/assets.md`, `cost.md`, `audit.md` |
| Roles, secrets, a compromised disciple | `.nimpress/claimius/security.md` |
| Rows and bytes, and claimius against Zanzibar and Entra ID | `.nimpress/claimius/storage.md`, `comparison.md` |
| A live tree with its claims | `.nimpress/claimius/example.md` |
| The Go module package by package, and authentication | `.nimpress/index.md`, `.nimpress/claimius/middleware/index.md` |
| The access calls in Go | `.nimpress/access.md`, `.nimpress/claimius/middleware/access.md` |
| Routed and local writes, debug mode | `.nimpress/claimius/middleware/writes.md` |
| The pull loop and reading a routed write back | `.nimpress/claimius/middleware/sync.md`, `docs/sync.md` |
| A disciple end to end: wiring, lifecycle, retention, writes | `.nimpress/disciple.md`, `docs/disciple.md` |
| Gating an endpoint, listing and column security in a Node host, and installing the package | `.claude/skills/claimius/references/typescript.md`, then `ts/src/server/` |
| An axum host on the crate | `.claude/skills/claimius/references/rust.md`, then `rust/src/` |
| A disciple service in any language: its tables, the handler shape, what it never does, claim endpoints, sharing | `.claude/skills/claimius/references/disciple.md` |
| The browser half: session, fetch, page guards and the Svelte, Vue and React adapters | `.nimpress/guards.md`, then `ts/src/` |
| A prophet host | `docs/prophet.md` |
| Machine clients | `docs/clients.md` |
| A static site, the bff, page guards in the browser, health | `.nimpress/static.md`, `bff.md`, `guards.md`, `health.md` |
| RFCs carried and the security checks | `.nimpress/standards.md`, `.nimpress/compliance.md` |
| The exact shape of a table, a function or a trigger | the nine baseline files under `prophet/database` and `disciple/database` |
| A runnable host | `example/prophet`, `example/disciple`, `rust/examples/disciple.rs` |

Samna Auth's own pages, its login screen, the `sauth` cli and its api, are at [developer.samna.io/solutions/samna-auth](https://developer.samna.io/solutions/samna-auth/).

## Reading it right

1. The SQL of the two role sets is the truth, then the references of the `claimius` skill, then the pages. Where they disagree, say so and follow the SQL.
2. The two sets differ: the disciple set has no `app_id` and no `app_object`. Answer for the role in hand, and name it.
3. A path the `claimius` skill writes as `samna_auth_middleware/...` is that path under the root above, and a `references/` path of it is under `.claude/skills/claimius/`.
4. An answer names the page or the file it came from.
