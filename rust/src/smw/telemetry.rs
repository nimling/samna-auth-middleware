use std::net::SocketAddr;

use axum::extract::Request;
use axum::middleware::Next;
use axum::response::Response;
use chrono::Utc;
use hmac::{Hmac, Mac};
use http::HeaderMap;
use sha2::Sha256;
use uuid::Uuid;

use super::rate_limit::network_prefix;
use crate::shared::{Ctx, Db};
use crate::utils::cfg;

pub async fn telemetry_middleware(req: Request, next: Next) -> Response {
    let span = tracing::info_span!("http.request", app = %cfg().app_slug, method = %req.method(), path = %req.uri().path(), user.hash = tracing::field::Empty);
    let _entered = span.enter();
    drop(_entered);
    tracing::Instrument::instrument(next.run(req), span).await
}

pub fn organization(root_id: Uuid, owner_id: Uuid) {
    tracing::Span::current().record("samna.root_id", tracing::field::display(root_id));
    tracing::Span::current().record("samna.owner_id", tracing::field::display(owner_id));
}

pub fn stamp_organization(root_id: Uuid, owner_id: Uuid) {
    organization(root_id, owner_id);
}

pub async fn stamp_anonymous(
    db: &Db,
    ctx: &Ctx,
    headers: &HeaderMap,
    addr: Option<SocketAddr>,
    anonymous_id: &str,
) {
    if db.prophet {
        return;
    }
    let Ok(app) = db.get_app(ctx).await else {
        return;
    };
    let Ok(seed) = hex::decode(&app.private_seed) else {
        return;
    };
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(&seed) else {
        return;
    };
    mac.update(
        format!(
            "{}|{}|{anonymous_id}",
            Utc::now().format("%Y-%m-%d"),
            network_prefix(headers, addr)
        )
        .as_bytes(),
    );
    tracing::Span::current().record("user.hash", hex::encode(mac.finalize().into_bytes()));
}
