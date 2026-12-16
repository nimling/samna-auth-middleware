---
name: claimius
description: "Writing or reviewing code in any Samna repo that talks to Claimius, the Postgres claim based access control schema named `claimius` that samna_auth_middleware ships to the prophet samna_auth and to every disciple. Use when SQL or app code reads from or writes to `claimius.*` tables, views or functions; when code touches `sa_owner_id`, `sa_root_id`, `sa_parent_id`, `sa_location_id`, `sa_created_by`, `sa_deleted_at` or `app_id` columns; when a migration registers an application table for access control; when a Go handler checks access through `MutationAccess`, `GetAccess`, `UserAccess`, `RootAccess`, `ScopeAccess` or `sdb.ObjectWhere`, or writes claims, grants and bindings through the builder; when code creates claims, user_claims, claim_objects, apps, organizations, locations, guests, secrets or asset links; when a change touches the prophet/disciple architecture, the sync, `replay_mode`, denies, levels or the access mask; any time the schema name `claimius` appears in code, migrations or comments. Holds the function surface of both role sets, the Go access calls and the SQL patterns, and stops the changes that have historically broken this codebase. Not for running a migration, which is the smig skill, not for creating apps, clients and grants on a live prophet, which is the apps skill with sauth, and not for releasing the schema, which is the middleware deploy skill."
allowed-tools: Read, Grep, Glob
---

How code reads, writes and checks access through `claimius`. Running migrations is the `smig` skill; apps, clients and grants on a live prophet are the `apps` skill; releasing the schema is the middleware `deploy` skill.

## Stop first

Claimius has been broken several times by confident changes that bypassed the architecture. Before doing any of the following, stop, tell the user what is about to happen and get explicit confirmation.

1. Reading `claimius.user_object` directly instead of through a `get_*` function.
2. Treating `samna_user.id` as the user identifier; it is `samna_user.user_id`.
3. Adding `sa_parent_id` without `sa_root_id`, or the reverse.
4. Making `sa_owner_id` or `sa_parent_id` nullable for a root. Every parent column is NOT NULL; roots self reference.
5. Inserting into `claim`, `user_claim` or `claim_object` directly instead of the write functions, or writing at all to `user_object`, `object_info`, `user_users`, `user_users_diff`, `usage_diff`, `inheritance_info`, `table_info`, `sync_event`, `access_diff`, `user_activity` or `claim_graph_cache`.
6. Changing access by editing `user_object` rows.
7. Leaving `app_id` out of a filter on a prophet table that carries it, `user_relation`, `user_field`, `object_field`, `user_identity`, `samna_client`, `samna_secret`, `audit`, `code`, `app_cost`, `object_asset`, `notification`, `consent` and the analytics tables, which leaks rows across apps. `samna_user`, `claim`, `user_claim`, `claim_object`, `user_object`, `user_users` and `access_diff` carry none.
8. Using a user identifier for `sa_created_by`, which is a `user_claim.id`.
9. Hard deleting from a registered table.
10. Reparenting an organization across roots.
11. Adding `p_system_app_secret` or anything like it to `upsert_system_app`. The app secret is rotatable, generated on demand by the implementing service and written by UPDATE to `samna_app.app_secret`; `private_key` and `private_seed` are the fixed identity and are init inputs.
12. Adding a route option, group or path for guests or anonymous callers. `smw.UserAuthMiddleware` resolves every route the same way; a request without a credential is the anonymous user, `shared.AnonymousUserID`, and what it reaches is a `user_claim` of that user, never a flag on a route, a claim or a mode. A host with its own credential check chains `smw.AnonymousMiddleware` after it, the same anonymous step exposed: an actor already on the context passes through untouched, anything else is resolved per app (`app_id` on the context, else `SAuth-App-Slug`, else the system app); each application decides where it mounts it. Such a host opens its own pool through `shared.GetCodeHashConnector(connector)` so the presented code reaches the walk as `claimius.samk`, and calls `shared.DeletePublicClaimCache()` after its own claim, binding and grant writes.

## The model

1. Apps register their tables with `upsert_table_info`. The triggers attached at registration keep the closure and `claimius.object_info`, settle the acting user's pairs in `claimius.user_object`, and record the area of the change in `claimius.access_diff` for every other user.
2. Another user's next check settles the one pair and its next listing settles its share; never assume another user's `user_object` row exists after a write.
3. Reads go through `get_*` functions; claim metadata is written through the write functions.
4. The same schema runs on prophets, the sources of truth, and disciples, the read replicas. A disciple pulls its app's source rows from the prophet's `sync_event` feed and applies each page in one transaction under `replay_mode = true`: no actor settles and no event is emitted, the closure is kept and the areas are raised, so every pair settles on the disciple's own reads. Derived rows never travel.
5. Roles hold the boundary: `claimius_writer` writes, `claimius_reader` cannot.
6. The schema ships as a baseline of nine files per role, `V1.0`, `V1.1`, `V2.1` to `V2.4`, `V3.0`, `V4.0`, `V6.0`, with no delta files and no migrations; a consumer pins a `ref` and runs one scoped `smig rebase` of its `claimius` base step. Any other file under `prophet/database` or `disciple/database` is dead and never cited.
7. Retention is `claimius.prune(p_settings JSONB)` on both roles: days per table or per kind, a size per kind or for all, lenient defaults, and a host's own `public.prune(JSONB)` run after. On the prophet it also removes every virtual claim older than 10 minutes with no live binding, the leftover of a routed write whose host never committed the object; a disciple's `CleanOrphans` removes only the orphan bindings. There is no retention table, kind, class, endpoint or cold storage, and application data is never aged: `references/functions.md` Materialization is paid on read.
8. The profile is one `profile JSONB` on `samna_user`: an object of key to entry, every entry `{"schema": {"type": ...}, "value": ...}`, the schema a JSON Schema fragment the renderer reads (type, format, component, title, enum, limits, items, properties) and the value what it describes. The user's own keys carry no dot and are written on Samna Auth through `update_profile`; an app writes `<app slug>.<field>` through `PUT /sam/profile`; the sync carries the object, and a disciple reads it off its own user row. Every entry is checked in Go on both roles before the write, `shared.ProfileSchema`, a typed struct that refuses any key outside its vocabulary at decode, `Validate` for the schema and `Check` for the value against it; SQL keeps the key namespace and the entry shape, `_check_profile_item`.

## Reads

1. Never read a claimius table directly for access; use the functions. Full signatures: `references/functions.md` Reads.
2. `get_access(p_user_id, p_object_id, p_object_type, p_required_access)` is the access check on both sets: the strongest surviving grant or no row. Gate with `SELECT EXISTS (SELECT 1 FROM claimius.get_access(...))`. Both sets also carry the overload `get_access(p_user_id, p_scope_key TEXT, p_required_access)` for a scope key.
3. `get_direct_access(p_user_id, p_object_id, p_object_type, p_required?, p_raise?, p_settle?)` walks the owner, location and parenthood chains for the closest, highest privilege `user_claim` when `get_access` returns nothing. Same row shape.
4. `get_objects(p_user_id, p_object_type, p_required_access, p_after?, p_limit?)` lists what a user sees in `object_id` order, with the name, description, link, owner and location from `object_info`, the mask, the scope and the actor token; pass the last id as `after` for the next page. Already filtered for active claims, windows and soft delete.
5. `get_organizations`, `get_locations`, `get_secrets` are typed pages with `after` and `limit`; `get_users`, `get_claims`, `get_audit` typed lists.
6. `get_scope_access(p_user_id, p_path JSONPATH, p_required_access)` reads grants with no object, such as page access.
7. `get_owner_graph` and `get_claim_graph` take optional `start_id` and `depth`, and a window `width`, `sort` (`name` or `usage`) and `next_id` bounding the children of each type per parent; on the prophet `get_owner_graph(p_user_id, p_app_id, ...)` keeps the app second while `get_claim_graph(p_user_id, p_start_id, ...)` takes none. Rows are `object_id`, `object_type` schema qualified, `label`, `parent_id`, and `data jsonb` with `access`, `level` and the per type fields with `sa_` stripped.
8. `search(p_user_id, p_query, p_object_types, p_required_access, p_limit, p_offset)` is full text search, with no app on either set; both sets add a scoped overload with id, owner subtree and parent filters and a `total_count` column. Both sets also carry `get_ancestors` and `get_descendants(p_object_type, p_object_id)` and the graph link builders `get_graph_links_owner(p_user_id, p_required_access, ...)`, with no app, and `get_graph_links_claim(p_user_id, p_app_id, p_required_access, ...)`, the prophet's with the app second: `references/functions.md` Reads 14 to 16.
9. On a disciple, the lookups by id with no reader and no access filter, soft deleted rows included, for what an admitted row names: `get_users`, `get_organizations`, `get_locations`, `get_claims`, `get_grants`, `get_bindings` with each binding's `effective_access`, `get_user_identities`, `get_object_types`, and `get_object_usage` for the reader's `used_count`. Also `get_relations(user_id, ids)`, `get_audit(user_id, required, limit, offset, ids)` and `get_descendants(object_id)` for a subtree of unknown type.
10. A bun select or belongs-to join on `samna_user`, `organization`, `location`, `claim` or `user_claim` reads the views `claimius.get_users`, `get_organizations`, `get_locations`, `get_claims`, `get_grants`; the shared models carry `select:claimius.get_<name>`, so bun reads the view and writes the table. Never join the table itself.
11. `shared.UserWhere` filters a `samna_user` listing: a user always reads its own row and `type = 'system'` users stay hidden from everyone else.

## The actor token

1. `sa_created_by` is a `user_claim.id`, the actor under whose authority the action ran, never a `samna_user.user_id`.
2. `get_access`, `get_objects` and `search` return `user_claim_id` beside the access; when `claim_id` is non null, `user_claim_id` is populated. Use it directly:

```sql
SELECT user_claim_id INTO :acting_user_claim
FROM claimius.get_access($user_id, $object_id, $object_type, $required_access);

UPDATE public.recipe SET name = :new_name, sa_created_by = :acting_user_claim
WHERE id = :recipe_id;
```

3. No row from `get_access`: fall back to `get_direct_access`.
4. `get_organizations`, `get_locations`, `get_users`, `get_claims`, `get_audit`, `get_secrets` and the graphs return no `user_claim_id`; call `get_access` on the object before writing.

## Writes through a function

1. `claim`: `insert_claim`, `update_claim`, `delete_claim`. `user_claim`: `insert_user_claim`, `update_user_claim`, `delete_user_claim`. `claim_object`: `insert_claim_object`, `update_claim_object`, `delete_claim_object`.
2. The per app `samna_user` row: `upsert_app_user`. Temporary users of type `guest`: `insert_organization_guest(p_caller_uc, p_owner_id, p_user JSONB, p_ends_at, p_reason)` on the prophet set, reached through `POST /sam/user/guest` and from a disciple by Go `PostUserGuest` (`shared/user.go:593`) with a `SamnaUserGuest`, writing the user, its grant and its `guest_identity`. The anonymous user: `anonymous_user_id()`, `shared.AnonymousUserID`, one `samna_user` of type `anonymous` named Public per app, written by the bootstrap and never in Go; a `user_claim` of it is the public grant of its claim, with an optional code in `user_claim.options.samk` (`insert_user_claim` and `update_user_claim` `p_options`, `_check_claim_options`, refused on any other user's grant), which the walk counts only while `claimius.samk` holds the presented hash. Access codes, invite only: `insert_code`, `delete_code`, `update_code_used`, `redeem_code`, written on the prophet by hash, never by value, and resolved on a disciple by `get_code`. Secrets: `insert_secret`, which stores the encrypted value and binds it to the actor's claim. The value is AES GCM ciphertext under the app's `private_seed`, stored on the prophet wrapped under `SAUTH_MASTER_KEY`. A deployed disciple gets its own app's seed from `GET /sam/app` at startup and holds it in memory only; a debug disciple uses `SAUTH_DEBUG_PRIVATE_SEED`. `SamnaSecret.Resolve(ctx, db, userID)` (`shared/secret.go:144`) reads the value through `get_secret_value(user, secret)`, on both sets, which answers it only to a user with read on the secret, and opens it in process; a background job passes the user of the row's `sa_created_by` grant. No `/sam` route answers plaintext. `peer_grant`: `upsert_peer_grant`, prophet only; `get_peer_grant` checks a peer secret.
3. Cross app moves: `merge_user`, prophet set only, called by samna_auth from `MergeUser` in `samna_auth/internal/service/user.go`. It hard deletes the source user's rows; confirm first.
4. Cross root moves: `migrate_root`, which hangs the object and its subtree under a live root of the same type, organizations through `sa_owner_id`, under `claimius.migrating_root`. Flag every call for human review.
5. Apps: `upsert_system_app` for the system app, every row stamped with the system user's `user_claim.id`; `upsert_app(p_actor_user_claim_id, p_slug, p_name, p_org_id, p_private_key, p_private_seed, p_redirect_uris, p_sync_uri, p_description, p_connection, p_owner_access, p_default_claim, p_app_id, p_parent_id)` for every other app, by an actor holding owner on `p_org_id` in its own app; with `p_parent_id` it registers an Initiate app, another frontend of the parent with its own slug, redirect URIs, pages and style, and creates nothing else. Never INSERT a `samna_app` row.
6. Bootstrap: `upsert_system_app` on the prophet set; `upsert_disciple_state(p_disciple_app_slug)` on the disciple set. The prophet set also carries `upsert_disciple_state` and `upsert_prophet_peer`, which takes the system app fields plus `p_upstream_prophet`, `p_upstream_endpoint`, `p_upstream_app_slug`, `p_upstream_app_secret`, `p_upstream_peer_secret`, runs `upsert_system_app` and registers the upstream in `prophet_peer`: a hybrid mirrors one app of a peer prophet.
7. Registration: `upsert_table_info` registers, `delete_table_info` deregisters.
8. Self identity, prophet set only: `get_app()` returns the system app and raises on a pure disciple; `get_disciple_app()` returns the upstream app on a pure disciple and raises on a prophet and on a hybrid; both return `SETOF claimius.samna_app`. Scalar `get_prophet_app_id()`, `get_disciple_app_id()` and `get_app_id()` serve column DEFAULTs; `get_app_id()` is the one on a hybrid. The disciple set carries none of them and its reads take no app argument. Never keep a local helper for this.
9. Write functions return one jsonb keyed by table, `{"claim": {...}}`; read ids as `(v -> 'claim' ->> 'id')::uuid`.
10. Notifications, both sets: `notify_object` fans out to every user holding read on the object, the actor excluded; `notify_user` writes to named users: `references/functions.md` Writes 13.
11. Profile, prophet set: `upsert_profile_item(p_app_id, p_user_id, p_field, p_item JSONB)` writes the app's entry `<app slug>.<field>` and `delete_profile_item(p_app_id, p_user_id, p_field)` removes one field or, with no field, every entry of the app, both reached by a disciple through `PUT` and `DELETE /sam/profile`; `update_profile(p_user_id, p_items JSONB)` writes the user's own keys, a null entry removing a key, called by the prophet for the signed in user through `prophet/sdb.PutProfile`. Each returns the profile. `_check_profile_item` refuses with `22023` a key outside the namespace or an entry that is not `{schema, value}`; the schema vocabulary and the value are `shared.ProfileSchema.Validate` and `Check` in Go, run on both roles.

## Writes direct, on the prophet

1. `samna_app` updates only; an app is created by `upsert_system_app` or `upsert_app`.
2. `organization`, `location`, `samna_client`, `samna_secret` updates, `object_field`, `user_field`, `user_relation`, `object_asset`, `prophet_state`, `disciple_state`, with every required `sa_*` column populated.
3. `prophet_peer` by the prophet's admin only; `app_handover` only through `insert_app_handover` and `update_app_handover`.
4. Triggers fire either way, so calc, audit and sync emission run the same; the function exists for validation and for the order of non obvious sequences.

## Never written

1. `user_object`, `object_info`, `user_users`: computed access. The reverse lookup is the index `idx_user_object_object_user`; `used_count` moves only through `touch_object_usage`.
2. `access_diff`, `user_activity`, `claim_graph_cache`: the settle, the drain and the graph.
3. `peer_collision`, written by `apply_peer_event`. `inheritance_info`, `table_info`, by registration and calc. `sync_event`, append only by triggers.
4. `audit`: `claimius.insert_audit` if a row must be written.
5. `user_users_diff` and `usage_diff`, raised by the statement triggers and the usage flush and folded by the reads. There is no `reconcile_queue` and no `access_diff_user`.

## A disciple service in Go

1. It calls no claimius write function from its own SQL or Go.
2. It checks with `sdb.Instance().MutationAccess`, filters listings with `sdb.ObjectWhere`, and writes `claim`, `claim_object` and `user_claim` through the builder, which routes them to the prophet. Which call when: `references/access.md`.
3. Owner is the one bit that edits or deletes an organization, a location, a `samna_user` or a claim directly: ask `MutationAccess(..., ACCESS_OWNER)` before the builder update or delete, or the builder refuses it with `ErrNoAccess`; a user's own `samna_user` row is the exception. Write is not enough, here or for a deny binding.
4. The handler shape, the way `bookable_server` does it: `~/Projects/samna/.claude/rules/claimius.md` A disciple service.
5. On a disciple only the sync layer writes claimius tables.

## Binding and cascade

1. Every resource in the access model has at least one direct `claim_object` row. Prophet side and middleware only: after inserting an organization, location, app or registered row, call `insert_claim_object` before any read looks for it. The claim is normally the one behind the actor's `user_claim_id`; pass another claim id for a different binding. A disciple service never does this; it binds through the builder, `~/Projects/samna/.claude/rules/claimius.md` A disciple service.
2. Exempt: `samna_user` rows, handled by `user_users` and `upsert_app_user`, and claims themselves.
3. A cascade fires only when both `claim.inherits` and that binding's `claim_object.inherits` are TRUE. A claim with `inherits = FALSE` blocks all its cascades.

## App scope

1. Filter on `app_id` where the prophet table carries it: `user_relation`, `user_field`, `object_field`, `user_identity`, `samna_client`, `samna_secret`, `audit`, `code`, `app_cost`, `object_asset`, `notification`, `consent` and the analytics tables. `samna_user`, `claim`, `user_claim`, `claim_object`, `user_object`, `user_users` and `access_diff` carry none: one human is one `user_id` across apps, and a claim belongs to the apps its owning organization is linked to.
2. The prophet routes a claim, a grant and a binding through the owning organization of the claim: `app_object_ids(p_app_id, p_object_type)` lists the organizations and locations linked to an app and `app_has_object(p_app_id, p_object_type, p_object_id)` tests one, so the feed of an app carries the claims whose `sa_owner_id` it links, each grant and binding with its claim written before it, and `get_app_home(p_app_id)` names the prophet deciding the app's writes, NULL when this one is, enforced by the `enforce_app_home` trigger with `P0409`. Link the organization with `upsert_app_object` before granting or binding a claim under it, else no disciple of the app receives the row.

## Denies, paths and grants

1. A deny is a claim whose `sa_access` carries `0x10` plus the bits to subtract, stored as given, bound with `insert_claim_object` and granted with `insert_user_claim`. A deny bound on an organization, a location or a `samna_user` needs owner on that object for the actor in `sa_created_by`, held directly or through a tree, and on a user as that user or through a grant bound on it; write is not enough and `_check_claim_composition` refuses it with `P0403`. A removal and a deny on any other type are exempt.
2. Bound on the object it subtracts from every grant there; reached through a tree it subtracts only from grants that also arrive through a tree, so a grant bound or composed on the object survives an inherited deny. A field scoped deny subtracts from those fields only. The remainder is closed under implication: denying read drops execute, write and owner.
3. Levels come first, and only `claim.level` compares: a deny at level N subtracts from every grant at a level below N whatever its class, a grant at a level above the deny keeps its bits, and at equal levels the classes decide as point 2 says, bit by bit; level 0 everywhere is the class rule alone. The level is never judged at write: a binding may not hand out a bit a deny reaching the writer on the object has taken from the writer's pair (`_check_claim_composition`), and handing a claim out or raising its level may not give, on any object it is bound to, a bit a deny reaching the actor there has taken (`_check_claim_denies`), so no one lifts a deny by handing out a claim. Only `claim.level` compares; the `level` of an organization or location is tree depth. `level` is never an access mask.
4. The settle stores the result; reads never filter denies.
5. A path is `tree_type, cascaded_from`: `direct` on the object, `ownership`, `location` or `parenthood` through an ancestor. A composed grant also carries `composed_from` and takes the class of the binding it came through.
6. `user_object.grants` carries one entry per contributing claim; `sa_access` is the OR of the surviving grants after denies. Each grant carries `claim & expand(coalesce(binding, claim))`, a composed one the bits both link and target binding carry. The row stays while some grant or `direct_grant` survives.

## Asset links

1. Store the asset and its bytes in the own service, then write a `claimius.object_asset` link: `object_type` a `claimius.*` type, `object_id` the object (a user's `user_id`), `asset_id`, `kind` (`profile`, `banner`, `logo`, `file`) and `mime_type`, with the optional `properties` JSONB, the frame of this link (crop, focal point, placement), so one asset is framed differently on each object it is linked to. Only the link syncs, `properties` included, to every app that sees the object. It takes no `claim_object`; access to a link is READ on its object.
2. On a disciple write it through the builder, `NewInsert().Model(&shared.ObjectAsset{...}).Access(ac)` with `ac` WRITE on the object, self for the actor's own user. The prophet checks WRITE again and stamps owner and grant; a link on the actor's own user takes its default claim grant in the home app and is refused without one.
3. On the prophet insert, update or soft delete it directly with `app_id` the home app.
4. Read with `get_object_assets`, in Go `GetObjectAssets(ctx, user, type, id, kind)` and `GetObjectAsset(ctx, user, linkID)`; never SELECT the table to decide what a user sees.
5. Serve the file from the own route with `disciple/echo.GetObjectAssetData(ctx, linkID)`, which fetches through the prophet; hand the middleware the storage as `disciple/echo` `Options{AssetSource, AssetCache}` through `PutOptions`; `disciple/sdb.Init(logger)` takes no options. `Content-Type`, `Content-Length`, `ETag`, `Last-Modified` and `Cache-Control` pass through untouched. Long form: `samna_auth_middleware/.nimpress/claimius/assets.md`.

## A registered application table

1. Columns, with `sa_parent_id` and `sa_root_id` both or neither:

```sql
CREATE TABLE public.my_table (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    app_id          UUID NOT NULL,
    sa_owner_id     UUID NOT NULL,
    sa_created_by   UUID NOT NULL,
    sa_created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    sa_updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    sa_deleted_at   TIMESTAMPTZ,
    sa_location_id  UUID,
    sa_parent_id    UUID NOT NULL,
    sa_root_id      UUID NOT NULL,
    name            TEXT,
    description     TEXT
);

SELECT claimius.upsert_table_info('public.my_table');
```

2. `upsert_table_info` validates the required columns and refuses registration when one, such as `sa_created_by`, is missing.
3. The root row has `sa_parent_id = id` and `sa_root_id = id`. Children set the parent and leave `sa_root_id` to the trigger.
4. After adding a column, rerun `upsert_table_info` with the same table list.
5. Soft delete with `sa_deleted_at = now()`. Hard deletes happen only inside `merge_user` and the calc functions.
6. The user reference is `samna_user.user_id`, shared by the per app rows of one human; `samna_user.id` is the row key and internal.

## Creation order

1. The tables reference each other in a circle: app and org, claim to org, user_claim to claim, claim_object to claim and object. Out of order, FKs fail or calc triggers misfire.
2. Fresh prophet: `upsert_system_app`; never replicate its body.
3. A new app on an existing prophet: the owning org exists and the actor holds owner on it in its own app; `upsert_app` with the actor's `user_claim.id` creates the app, its `prophet_state`, the actor's `samna_user`, the organization links, the owner claim bound and granted, and the default claim bound and set as `claim_id`; then `upsert_table_info` for any external tables.
4. A new org, location or registered row inside an app, prophet side and middleware only: direct INSERT with every `sa_*` column, then `insert_claim`, `insert_claim_object`, `insert_user_claim` to grant access. A disciple service never does this; it inserts its row and binds through the builder, `~/Projects/samna/.claude/rules/claimius.md` A disciple service.
5. When the order is not obvious, lay out the steps before writing SQL and ask.

## Ask when unsure

1. A table with `sa_parent_id` but no `sa_root_id`: a missing column, or no self reference wanted?
2. A query on a prophet table that carries `app_id` (`user_relation`, `user_field`, `object_field`, `user_identity`, `samna_client`, `samna_secret`, `audit`, `code`, `app_cost`, `object_asset`, `notification`, `consent`, the analytics tables) without it: should it filter by app? `user_object`, `user_users` and `access_diff` carry none.
3. About to call `merge_user`, which hard deletes the source user's rows: confirm.
4. Prophet side or disciple side? On a disciple only the sync layer writes claimius tables.
5. A column added to a registered table: rerun `upsert_table_info` after the migration?

## Hard rules

1. Never set `replay_mode` outside the sync layer: the disciple pull and a prophet's pull of a peer.
2. Never write a row of an app another prophet is home for; it is refused with `P0409`, or `409` with `SAuth-Home` over HTTP. Send it to the home.
3. Never call `get_disciple_app` on a hybrid; use `get_app_id`.
4. Never call `_grant_prophet_roles` or `_grant_disciple_roles`; the role grants live in `V6.0__claimius_grants.sql`, the last base file, and run on every build and replay.
5. Tree roots are `parent == root == id`, never NULL.
6. Reject a registered table missing a required column and tell the user.

## References

1. `references/functions.md`: every public function of both role sets with its arguments and what it settles, the tables written directly and never, the access mask, app scoping, asset links, types and trees, and the traps.
2. `references/access.md`: the Go calls on `shared.DB`, `MutationAccess`, `MutationAccessMany`, `GetAccess`, `GetDirectAccess`, `UserAccess`, `RootAccess`, `ScopeAccess`, which one a handler uses, where each runs, and actor stamping.
3. `references/patterns.md`: the SQL for a user logging in, granting a permission and gating a query on an own table.
4. A disciple service in Go, the way `bookable_server` does it: `~/Projects/samna/.claude/rules/claimius.md` A disciple service.
5. The SQL in `samna_auth_middleware/prophet/database` and `samna_auth_middleware/disciple/database` is the truth; the long form design is `samna_auth_middleware/.nimpress/claimius/`.
