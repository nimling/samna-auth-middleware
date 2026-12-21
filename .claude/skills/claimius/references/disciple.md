# A disciple service

How a product service uses the middleware, in any of its three languages. A disciple is a straight implementation of the middleware: it never decides access in its own code and never wraps the middleware in helpers of its own. The Go names are used here; `typescript.md` and `rust.md` give the same calls in those languages.

## Tables

1. Every table whose rows a person is given access to carries `sa_owner_id`, `sa_created_by`, `sa_deleted_at`, `sa_created_at` and `sa_updated_at`, and is registered with `claimius.upsert_table_info('public.<table>')` as the last statement of the file that creates it. That includes settings: a settings row is an object like any other.
2. Adding `sa_parent_id`, `sa_root_id` or `sa_location_id` to a live table takes a migration, a backfill and `upsert_table_info` with the same table list as that migration's last statement. A table that leaves claimius ends its drop migration with `delete_table_info`.
3. The only claimius write functions a service's SQL calls are `upsert_table_info`, `delete_table_info`, `upsert_disciple_state` and `upsert_search_source`. Its SQL reads through the `get_*` getters and `search`.
4. Object types are schema qualified in SQL and storage, `public.device`. On the wire an api carries the bare table name.

## A handler

1. A listing is the service's own query filtered by `sdb.ObjectWhere(q, actor, "public.<table>", sdb.ACCESS_READ, nil, nil, 0)`.
2. A read, write or delete of one row first calls `sdb.Instance().MutationAccess(ctx, actor, id, "public.<table>", required)`; `ErrNotFound` is 404 and `ErrNoAccess` 403.
3. A create calls `MutationAccess` on the owning organization with `ACCESS_EXECUTE`, or `RootAccess` for the actor's root. In one transaction it inserts the row with `sa_owner_id` and `sa_created_by = *ac.UserClaimID`, writes the audit with `sdb.Write`, and binds the actor's claim through the builder: `sdb.Instance().NewInsert().Model(&binding).Access(ac).Conn(tx)` on an `sdb.ClaimObject` with the actor's `ClaimID`, the row's id, type, owner and root, and `Inherits: true`.
4. A delete is soft: `sa_deleted_at = NOW()` with `sdb.Write` for the audit. Rows a foreign key used to cascade on a hard delete are soft deleted in the same transaction.
5. A fresh disciple holds no user, organization, claim or grant until the first sync.

## Never

1. Never query a `claimius` table from service code: no select, join, subquery or exists check on `claim`, `claim_object`, `user_claim`, `samna_user`, `organization`, `user_object`, `inheritance_info`, `guest_identity` or any other table of the schema. There is no small case.
2. Claimius state is read only through the middleware: an access lookup, `GetUsersMany`, `GetUserClaims`, the graph methods, or a `claimius.get_*` getter as the table expression of a query on the middleware's model. When no method and no getter answers the question the work stops and says so; a hand written lookup is never the fallback.
3. Never construct an `AccessClaim`, and never copy one and change `UserClaimID`, `OwnerID`, `RootID` or `ClaimID` on the copy. The only value passed on is the one the lookup returned.
4. A write on claimius goes through the middleware and nothing else: an insert on the builder with `.Access(ac)`, the `Claim` methods `With`, `AssignUser`, `AssignObject` and `ReCreateFor`, `PostUserGuest`, `DeleteUser`, and `sdb.Write` for the audit.
5. Never call `insert_claim_object`, `delete_claim_object` or any other claimius write function from a service's SQL or code. On a deployed disciple the builder routes `claim`, `claim_object` and `user_claim` to the prophet; local SQL lands on the disciple alone, and the prophet, the feed and every other disciple never see it. The one exception is a local seed step gated on `SAUTH_DEBUG_USER_ID`, which defines its own debug identity, claims, bindings and grants.
6. Never write a `claimius` table by hand in any database, deployed or local; local state that is wrong is rebuilt from the seed. Never call a claimius write function in a transaction to see what it allows. What it allows is read from the SQL of the pinned middleware.
7. Claims, grants and bindings are written by people and machine clients through the service's claim endpoints or `sauth`, never by SQL in a seed or a migration. A service never invents claims of its own to make a feature work.

## Claim endpoints and sharing

1. The service exposes claims through its own endpoints: list and read claims, create, replace, update and delete a claim, bind and unbind an object under `/claim/:id/object`, grant and revoke a user under `/claim/:id/user`, and the claims bound to one object under `/<type>/:id/claim`. Each handler checks the lookup first and writes through the builder. A `claim` sent without `type` fails; send `"type": "user"`.
2. Access has one route and every scenario takes it: create a claim, grant it to the user the access is for, and bind it with `claim_object` rows.
3. A binding takes one of two shapes: access to an object carries `object_id` and `object_type`, with the field gate in `scope`; a capability, such as page access, carries neither and holds what is granted in `scope`, read by `ScopeAccess`. A capability is never used in place of binding the objects it would open.
4. Sharing an object with people uses the same rows: bind a claim to the object, and to the objects it shows, then grant that claim to the people. Reuse a claim that already covers the object. A virtual claim is not a sharing mechanism.
5. A public link is a grant to the anonymous user with its code in `options.samk`; a guest is a temporary user of type `guest` a claim is granted to. No guest route group, no guest column on a claim, no open access.

## Users

1. A binding may not give more than its writer holds on that object: `_check_claim_composition`.
2. A user row is reached only through a claim held directly and bound to that user. A claim linked to another claim does not carry over to users.
3. A binding on a user needs the writer to hold its bits on that user. The first binding on a user is also allowed to a writer holding owner on the organization the binding names, when the user holds a grant owned by that organization.
4. A machine client holds `user_claim` rows whose `user_id` is its `samna_client.id`; its writes stamp one of those.
5. On a deployed prophet every user is bound to the prophet's own system claim, so no service binds a second claim to a signed in user.

## Pinning

1. A consumer pins one middleware version: the module, package or crate version and the `ref` of the `Claimius Schema` include in `database/migrate.yml` move together.
2. A consumer writes its own migrations in its own repo and never carries a claimius file of its own. The middleware ships nothing for one consumer; a need in the middleware is a change in the middleware, released first.
