use axum::extract::Request;
use axum::response::Response;
use http::header::SET_COOKIE;
use http::{HeaderMap, StatusCode};

use super::me::{actor, ctx, query_value};
use super::respond::{get_request_id, respond_error, respond_json};
use crate::analytics;
use crate::client::{self, Forward};
use crate::shared::{ConsentRequest, ConsentState};
use crate::smw::rate_limit::real_ip;
use crate::utils::cookie::write_cookie;

fn forward_context(req: &Request) -> Forward {
    let addr = req
        .extensions()
        .get::<axum::extract::ConnectInfo<std::net::SocketAddr>>()
        .map(|c| c.0);
    let mut f = Forward {
        ip: real_ip(req.headers(), addr),
        user_agent: req
            .headers()
            .get(http::header::USER_AGENT)
            .and_then(|h| h.to_str().ok())
            .unwrap_or("")
            .to_string(),
        user_id: String::new(),
    };
    if let Some(id) = actor(req) {
        f.user_id = id.to_string();
    }
    f
}

fn with_cookies(mut response: Response, cookies: HeaderMap) -> Response {
    for value in cookies.get_all(SET_COOKIE) {
        response.headers_mut().append(SET_COOKIE, value.clone());
    }
    response
}

pub async fn get_consent(req: Request) -> Response {
    let request_id = get_request_id(&req);
    let (id, cookie) =
        analytics::anonymous_id(req.headers(), query_value(&req, "anonymous_id").as_deref());
    let mut cookies = HeaderMap::new();
    if let Some(c) = cookie {
        write_cookie(&mut cookies, None, &c);
    }
    let forwarded = ctx(&req).with_forward(forward_context(&req));
    let encoded: String = url::form_urlencoded::byte_serialize(id.as_bytes()).collect();
    match client::get::<ConsentState>(&forwarded, &format!("consent?anonymous_id={encoded}")).await
    {
        Ok(mut state) => {
            if state.anonymous_id.is_empty() {
                state.anonymous_id = id;
            }
            with_cookies(respond_json(request_id, StatusCode::OK, state, 1), cookies)
        }
        Err(e) => {
            tracing::error!("GetConsent: {e}");
            with_cookies(
                respond_error(
                    request_id,
                    StatusCode::SERVICE_UNAVAILABLE,
                    "Consent service unavailable",
                ),
                cookies,
            )
        }
    }
}

async fn body_json<T: serde::de::DeserializeOwned>(req: Request) -> Result<(Request, T), Request> {
    let (parts, body) = req.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, 8 << 20).await else {
        return Err(Request::from_parts(parts, axum::body::Body::empty()));
    };
    match serde_json::from_slice::<T>(&bytes) {
        Ok(value) => Ok((Request::from_parts(parts, axum::body::Body::empty()), value)),
        Err(_) => Err(Request::from_parts(parts, axum::body::Body::empty())),
    }
}

pub async fn post_consent(req: Request) -> Response {
    let request_id = get_request_id(&req);
    let (req, mut body) = match body_json::<ConsentRequest>(req).await {
        Ok(v) => v,
        Err(_) => return respond_error(request_id, StatusCode::BAD_REQUEST, "Bad request"),
    };
    let mut cookies = HeaderMap::new();
    if body.anonymous_id.is_empty() {
        let (id, cookie) = analytics::anonymous_id(req.headers(), None);
        body.anonymous_id = id;
        if let Some(c) = cookie {
            write_cookie(&mut cookies, None, &c);
        }
    }
    if let Some(c) = analytics::write_anonymous_id(req.headers(), &body.anonymous_id) {
        write_cookie(&mut cookies, None, &c);
    }
    let forwarded = ctx(&req).with_forward(forward_context(&req));
    match client::post::<ConsentRequest, ConsentState>(&forwarded, "consent", &body).await {
        Ok(state) => with_cookies(respond_json(request_id, StatusCode::OK, state, 1), cookies),
        Err(e) => {
            tracing::error!("PostConsent: {e}");
            with_cookies(
                respond_error(
                    request_id,
                    StatusCode::BAD_GATEWAY,
                    "Consent service unavailable",
                ),
                cookies,
            )
        }
    }
}
