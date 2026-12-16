use std::collections::HashMap;
use std::net::{IpAddr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{ConnectInfo, Request, State};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use http::{HeaderMap, StatusCode};
use serde::Deserialize;
use uuid::Uuid;

use super::code::respond_unavailable;
use super::main::{Actor, RequestCtx};
use crate::disciple::sdb;
use crate::shared::code::ANONYMOUS_USER_ID;
use crate::shared::{ACCESS_EXECUTE, Ctx, Db, Error, Result};
use crate::utils::cfg;

const RATE_LIMIT_DEFAULT: i64 = 60;
const RATE_PERIOD_DEFAULT: Duration = Duration::from_secs(60);
const RATE_KEY_PREFIX: &str = "ratelimit:";
const RATE_SCOPE_KEY: &str = "rate_limit";
const RATE_SCOPE_PATH: &str = "$.rate_limit";
const RATE_CHECK_TIMEOUT: Duration = Duration::from_secs(5);
const RATE_IPV4_BITS: u8 = 32;
const RATE_IPV6_BITS: u8 = 64;
const RATE_IPV6_SEGMENTS: usize = 4;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct RateBudget {
    pub rate: i64,
    pub burst: i64,
    pub period: Duration,
}

#[derive(Default, Deserialize)]
struct RateScope {
    rate: Option<i64>,
    burst: Option<i64>,
    period: Option<i64>,
    #[serde(default)]
    features: HashMap<String, RateScope>,
}

#[derive(Deserialize)]
struct RateResult {
    allowed: bool,
    remaining: i64,
    retry_after: f64,
    reset_after: f64,
    #[serde(skip)]
    limit: i64,
}

pub struct RateLimiter {
    feature: String,
    budget: RateBudget,
}

impl RateLimiter {
    pub fn new(feature: &str, budget: RateBudget) -> RateLimiter {
        RateLimiter {
            feature: feature.to_string(),
            budget,
        }
    }
}

impl RateScope {
    fn apply(&self, mut budget: RateBudget) -> RateBudget {
        if let Some(rate) = self.rate
            && rate > 0
        {
            budget.rate = rate;
        }
        if let Some(burst) = self.burst
            && burst > 0
        {
            budget.burst = burst;
        }
        if let Some(period) = self.period
            && period > 0
        {
            budget.period = Duration::from_secs(period as u64);
        }
        budget
    }
}

pub fn rate_settings() -> RateBudget {
    let c = cfg();
    let mut limit = RATE_LIMIT_DEFAULT;
    let mut period = RATE_PERIOD_DEFAULT;
    if let Ok(n) = c.rate_limit.parse::<i64>()
        && n > 0
    {
        limit = n;
    }
    if let Some(d) = parse_go_duration(&c.rate_period)
        && d > Duration::ZERO
    {
        period = d;
    }
    RateBudget {
        rate: limit,
        burst: limit,
        period,
    }
}

pub fn network_prefix(headers: &HeaderMap, addr: Option<SocketAddr>) -> String {
    match real_ip(headers, addr).parse::<IpAddr>() {
        Ok(IpAddr::V4(ip)) => format!("{ip}/{RATE_IPV4_BITS}"),
        Ok(IpAddr::V6(ip)) => match ip.to_ipv4_mapped() {
            Some(mapped) => format!("{mapped}/{RATE_IPV4_BITS}"),
            None => {
                let mut kept = [0u16; 8];
                kept[..RATE_IPV6_SEGMENTS].copy_from_slice(&ip.segments()[..RATE_IPV6_SEGMENTS]);
                format!("{}/{RATE_IPV6_BITS}", Ipv6Addr::from(kept))
            }
        },
        Err(_) => "invalid Prefix".to_string(),
    }
}

async fn count_rate(
    ctx: Ctx,
    actor: Uuid,
    key: String,
    feature: String,
    fallback: RateBudget,
) -> Result<RateResult> {
    let Some(db) = sdb::instance() else {
        return Err(Error::other("no database to count against"));
    };
    let budget = claim_budget(db, &ctx, actor, &feature, fallback).await;
    let rows = db
        .query_values::<RateResult>(
            &ctx,
            "SELECT allowed, remaining, retry_after, reset_after FROM claimius.rate_limit_gcra($1, $2, $3, $4, $5)",
            &[
                &key,
                &(budget.rate as f64),
                &(budget.burst as f64),
                &budget.period.as_secs_f64(),
                &1.0f64,
            ],
        )
        .await?;
    let mut res = rows.into_iter().next().ok_or_else(Error::no_rows)?;
    res.limit = budget.rate;
    Ok(res)
}

async fn claim_budget(
    db: &Db,
    ctx: &Ctx,
    actor: Uuid,
    feature: &str,
    fallback: RateBudget,
) -> RateBudget {
    let Ok(claims) = db
        .scope_access(ctx, actor, RATE_SCOPE_PATH, ACCESS_EXECUTE)
        .await
    else {
        return fallback;
    };
    let Some(scope) = claims
        .iter()
        .flat_map(|claim| {
            claim
                .objects
                .iter()
                .filter_map(move |object| object.scope.as_ref().map(|scope| (claim.level, scope)))
        })
        .max_by_key(|(level, _)| *level)
        .map(|(_, scope)| scope)
    else {
        return fallback;
    };
    let Some(limit) = scope
        .get(RATE_SCOPE_KEY)
        .and_then(|v| serde_json::from_value::<RateScope>(v.clone()).ok())
    else {
        return fallback;
    };
    let base = limit.apply(fallback);
    match limit.features.get(feature) {
        Some(scope) => scope.apply(base),
        None => base,
    }
}

pub fn check_rate(
    req: &Request,
    feature: &str,
    fallback: RateBudget,
) -> impl Future<Output = std::result::Result<HeaderMap, Response>> + Send + use<> {
    let ctx = req
        .extensions()
        .get::<RequestCtx>()
        .map(|c| c.0.clone())
        .unwrap_or_default();
    let addr = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0);
    let actor = req
        .extensions()
        .get::<Actor>()
        .map(|a| a.0)
        .filter(|a| !a.is_nil())
        .unwrap_or(*ANONYMOUS_USER_ID);
    let key = if actor == *ANONYMOUS_USER_ID {
        format!(
            "{RATE_KEY_PREFIX}{feature}:net:{}",
            network_prefix(req.headers(), addr)
        )
    } else {
        format!("{RATE_KEY_PREFIX}{feature}:actor:{actor}")
    };
    let feature = feature.to_string();
    async move {
        let counted = tokio::time::timeout(
            RATE_CHECK_TIMEOUT,
            count_rate(ctx, actor, key, feature.clone(), fallback),
        )
        .await;
        match counted {
            Ok(Ok(res)) if res.allowed => Ok(rate_headers(&res)),
            Ok(Ok(res)) => {
                tracing::warn!(name: "rate_limited", feature = feature.as_str());
                Err(with_rate_headers(
                    respond_rate_limited(res.retry_after),
                    rate_headers(&res),
                ))
            }
            Ok(Err(e)) => Err(respond_rate_unavailable(&e)),
            Err(_) => Err(respond_rate_unavailable(&Error::other(
                "rate limit check timed out",
            ))),
        }
    }
}

fn rate_headers(res: &RateResult) -> HeaderMap {
    let mut headers = HeaderMap::new();
    for (name, value) in [
        ("X-RateLimit-Limit", res.limit),
        ("X-RateLimit-Remaining", res.remaining),
        ("X-RateLimit-Reset", res.reset_after as i64),
    ] {
        if let Ok(v) = value.to_string().parse() {
            headers.insert(name, v);
        }
    }
    headers
}

pub fn with_rate_headers(mut response: Response, headers: HeaderMap) -> Response {
    response.headers_mut().extend(headers);
    response
}

fn respond_rate_limited(retry_after: f64) -> Response {
    let mut response = (StatusCode::TOO_MANY_REQUESTS, "Too Many Requests").into_response();
    if let Ok(v) = (retry_after.ceil() as i64).to_string().parse() {
        response.headers_mut().insert("Retry-After", v);
    }
    response
}

fn respond_rate_unavailable(err: &Error) -> Response {
    let mut response = respond_unavailable("check rate limit", err);
    response
        .headers_mut()
        .insert("Retry-After", http::HeaderValue::from_static("1"));
    response
}

pub fn rate_limiter(feature: &str, budget: RateBudget) -> Arc<RateLimiter> {
    Arc::new(RateLimiter::new(feature, budget))
}

pub async fn rate_limited(
    State(limiter): State<Arc<RateLimiter>>,
    req: Request,
    next: Next,
) -> Response {
    match check_rate(&req, &limiter.feature, limiter.budget).await {
        Ok(headers) => with_rate_headers(next.run(req).await, headers),
        Err(response) => response,
    }
}

pub fn parse_go_duration(text: &str) -> Option<Duration> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    let mut total = Duration::ZERO;
    let mut number = String::new();
    let mut unit = String::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_digit() || c == '.' {
            if !unit.is_empty() {
                total += unit_duration(&number, &unit)?;
                number.clear();
                unit.clear();
            }
            number.push(c);
        } else {
            unit.push(c);
        }
        if chars.peek().is_none() {
            total += unit_duration(&number, &unit)?;
        }
    }
    Some(total)
}

fn unit_duration(number: &str, unit: &str) -> Option<Duration> {
    let n: f64 = number.parse().ok()?;
    let secs = match unit {
        "ns" => n / 1e9,
        "us" | "µs" => n / 1e6,
        "ms" => n / 1e3,
        "s" => n,
        "m" => n * 60.0,
        "h" => n * 3600.0,
        _ => return None,
    };
    Some(Duration::from_secs_f64(secs))
}

pub fn real_ip(headers: &HeaderMap, addr: Option<SocketAddr>) -> String {
    let Some(direct) = addr.map(|a| a.ip()) else {
        return String::new();
    };
    if !trusted_proxy(direct) {
        return direct.to_string();
    }
    let mut hops: Vec<IpAddr> = headers
        .get_all("X-Forwarded-For")
        .iter()
        .filter_map(|h| h.to_str().ok())
        .flat_map(|h| h.split(','))
        .filter_map(|ip| {
            ip.trim()
                .trim_start_matches('[')
                .trim_end_matches(']')
                .parse()
                .ok()
        })
        .collect();
    hops.push(direct);
    hops.iter()
        .rev()
        .find(|ip| !trusted_proxy(**ip))
        .unwrap_or(&hops[0])
        .to_string()
}

fn trusted_proxy(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => v4.is_loopback() || v4.is_link_local() || v4.is_private(),
        IpAddr::V6(v6) => match v6.to_ipv4_mapped() {
            Some(v4) => trusted_proxy(IpAddr::V4(v4)),
            None => v6.is_loopback() || v6.is_unicast_link_local() || v6.is_unique_local(),
        },
    }
}
