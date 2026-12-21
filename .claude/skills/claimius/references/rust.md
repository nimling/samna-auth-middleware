# A disciple in Rust

The crate `samna-auth-middleware`, written in `samna_auth_middleware/rust/src/`. It is the disciple side for an axum host on `tokio-postgres`, mirroring the Go disciple module for module, so `access.md` holds for it with the names below. The prophet only pieces have no mirror.

## Installing

1. A git dependency on the release tag in the consumer's `Cargo.toml`: `git = "https://github.com/nimling/samna-auth-middleware"` with `tag` the release. The crate is not on a registry.
2. `tag`, the `ref` of the `Claimius Schema` include in `database/migrate.yml` and, in a repo that also holds Go, the `go.mod` pin move together.
3. The database and the environment are the same as for a Go disciple: `disciple/database` applied by `smig`, the `SAUTH_` and `PG*` keys.

## The host

1. `sdb::init().await`, then `sam::init(stop).await` once, joined by `sam::done()`; `sdb::need()` or `sdb::instance()` hands out the `Db`.
2. Authentication is one layer: `axum::middleware::from_fn_with_state(smw::UserAuth::new(None), smw::user_auth)`. The actor and the request context reach a handler as `smw::Actor` and `smw::RequestCtx`.
3. `sam::register_endpoints`, `sam::register_status` and `sam::register_cli` mount the same routes as in Go.
4. The runnable host is `samna_auth_middleware/rust/examples/disciple.rs`, the twin of `example/disciple` that the hurl files also run against.

## Access

1. The lookups are methods on `Db` in `shared/access.rs`, each taking the `&Ctx` first: `get_access`, `get_direct_access`, `has_access`, `mutation_access`, `mutation_access_many`, `scope_access`, `user_access`, `root_access`.
2. `mutation_access(&ctx, actor, object_id, object_type, required)` answers `Result<AccessClaim>`; `Error::NoAccess` is 403 and `Error::NotFound` 404.
3. The bits are `ClaimAccess` constants in `shared::models`: `ACCESS_OWNER`, `ACCESS_WRITE`, `ACCESS_READ`, `ACCESS_EXECUTE`.
4. A listing filters the host's own query with `shared::object_where(table, user_id, object_type, required, object_id, after, limit, first_param)`, which answers the predicate and its parameters.
5. Field masks arrive as `scope` on the `AccessClaim`, read as `typescript.md` Column security says.

## Tests

`rust/tests/<module>_test.rs`, `#[ignore]` when they need a database, run by `just test-rust`; `just fmt-rust` is the format check.
