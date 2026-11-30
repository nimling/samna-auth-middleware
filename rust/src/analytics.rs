use std::sync::{Arc, Mutex, OnceLock};

use http::HeaderMap;
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::shared::{
    Consent, ConsentCategories, ConsentRequest, ConsentState, Ctx, Db, Error, Result,
};
use crate::utils::cfg;
use crate::utils::cookie::{CookieWrite, cookie_value};

const POLICY_VERSION: &str = "1";
const POLICY_PATH: &str = "/legal/cookie-policy";
pub const ANONYMOUS_COOKIE: &str = "sauth_anonymous_id";

struct Runner {
    db: &'static Db,
    stop: CancellationToken,
}

static RUN: OnceLock<Mutex<Option<Arc<Runner>>>> = OnceLock::new();

fn current() -> Option<Arc<Runner>> {
    RUN.get().and_then(|r| r.lock().expect("analytics").clone())
}

pub async fn init(stop: CancellationToken, db: &'static Db) -> Result<()> {
    let slot = RUN.get_or_init(|| Mutex::new(None));
    if let Some(run) = slot.lock().expect("analytics").as_ref()
        && !run.stop.is_cancelled()
    {
        return Err(Error::other("analytics already started"));
    }
    *slot.lock().expect("analytics") = Some(Arc::new(Runner { db, stop }));
    tracing::info!("analytics runner started");
    Ok(())
}

pub fn policy_version() -> &'static str {
    POLICY_VERSION
}

pub fn policy_url() -> String {
    format!("{}{POLICY_PATH}", cfg().endpoint.trim_end_matches('/'))
}

pub fn anonymous_id(headers: &HeaderMap, query: Option<&str>) -> (String, Option<CookieWrite>) {
    let mut id = cookie_value(headers, ANONYMOUS_COOKIE).unwrap_or_default();
    if id.is_empty() {
        id = query.unwrap_or("").to_string();
    }
    if id.is_empty() {
        id = Uuid::new_v4().to_string();
    }
    let cookie = write_anonymous_id(headers, &id);
    (id, cookie)
}

pub fn write_anonymous_id(headers: &HeaderMap, value: &str) -> Option<CookieWrite> {
    if value.is_empty() {
        return None;
    }
    if cookie_value(headers, ANONYMOUS_COOKIE).as_deref() == Some(value) {
        return None;
    }
    Some(CookieWrite::new(
        ANONYMOUS_COOKIE,
        value,
        "/",
        60 * 60 * 24 * 365,
    ))
}

fn null_string(s: &str) -> Option<String> {
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

pub async fn get_consent(
    ctx: &Ctx,
    app_id: Uuid,
    user_id: Option<Uuid>,
    anonymous_id: &str,
) -> Result<ConsentState> {
    let mut state = ConsentState {
        anonymous_id: anonymous_id.to_string(),
        policy_version: POLICY_VERSION.to_string(),
        policy_url: policy_url(),
        categories: ConsentCategories {
            necessary: true,
            ..ConsentCategories::default()
        },
        ..ConsentState::default()
    };
    let Some(run) = current() else {
        return Err(Error::other("analytics not started: call sam.Init"));
    };
    let rows = run
        .db
        .query_models::<Consent>(
            ctx,
            "SELECT * FROM claimius.get_consent($1, $2, $3)",
            &[&app_id, &user_id, &null_string(anonymous_id)],
        )
        .await?;
    let Some(row) = rows.into_iter().next() else {
        return Ok(state);
    };
    if row.policy_version != state.policy_version {
        return Ok(state);
    }
    if !row.categories.is_null() {
        state.categories = serde_json::from_value(row.categories.clone())?;
    }
    state.categories.necessary = true;
    state.decided = true;
    state.granted_at = Some(row.granted_at);
    Ok(state)
}

pub async fn post_consent(
    ctx: &Ctx,
    app_id: Uuid,
    input: ConsentRequest,
    user_id: Option<Uuid>,
    ip: &str,
    user_agent: &str,
) -> Result<ConsentState> {
    let mut input = input;
    input.categories.necessary = true;
    let categories = serde_json::to_value(&input.categories)?;
    let Some(run) = current() else {
        return Err(Error::other("analytics not started: call sam.Init"));
    };
    let result: String = run
        .db
        .query_scalar::<String>(
            ctx,
            "SELECT claimius.insert_consent($1, $2, $3::jsonb, $4, $5, $6::text::inet, $7)::text",
            &[
                &app_id,
                &input.anonymous_id,
                &categories,
                &input.policy_version,
                &user_id,
                &null_string(ip),
                &null_string(user_agent),
            ],
        )
        .await?;
    let wrapper: Value = serde_json::from_str(&result)?;
    let consent: Consent =
        serde_json::from_value(wrapper.get("consent").cloned().unwrap_or(Value::Null))?;
    Ok(ConsentState {
        anonymous_id: consent.anonymous_id,
        policy_version: consent.policy_version,
        policy_url: policy_url(),
        decided: true,
        categories: input.categories,
        granted_at: Some(consent.granted_at),
        captured: Vec::new(),
    })
}
