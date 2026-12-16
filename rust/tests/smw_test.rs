use std::net::SocketAddr;
use std::sync::Mutex;
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::extract::{ConnectInfo, Request};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use http::{HeaderMap, HeaderValue, StatusCode};
use samna_auth_middleware::disciple::sdb;
use samna_auth_middleware::smw::{self, RateBudget, UserAuth};
use samna_auth_middleware::utils;
use tower::ServiceExt;
use url::Url;
use uuid::Uuid;

static ENV: Mutex<()> = Mutex::new(());

fn env_lock() -> std::sync::MutexGuard<'static, ()> {
    ENV.lock().unwrap_or_else(|e| e.into_inner())
}

async fn auth_server(refresh: Option<&'static str>) -> String {
    let app = Router::new().route(
        "/{*path}",
        any(move |req: Request| async move {
            if req.uri().path().ends_with("/jwks") {
                let mut response: Response = (StatusCode::OK, r#"{"keys":[]}"#).into_response();
                response.headers_mut().insert(
                    http::header::CONTENT_TYPE,
                    HeaderValue::from_static("application/json"),
                );
                return response;
            }
            match refresh {
                Some(body) => {
                    let mut response: Response = (StatusCode::OK, body).into_response();
                    response.headers_mut().insert(
                        http::header::CONTENT_TYPE,
                        HeaderValue::from_static("application/json"),
                    );
                    response
                }
                None => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            }
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr: SocketAddr = listener.local_addr().expect("addr");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve");
    });
    format!("http://{addr}")
}

fn protected(server: &str) -> Router {
    unsafe {
        std::env::set_var("SAUTH_DEBUG_USER_ID", "");
        std::env::set_var("SAUTH_DEBUG_CLIENTS", "");
        std::env::set_var("SAUTH_APP_SLUG", "testapp");
        std::env::set_var("SAUTH_APP_SECRET", "secret");
        std::env::set_var(
            "SAUTH_REDIRECT_URI",
            "http://localhost:4200/api/auth/callback",
        );
    }
    let token_url =
        Url::parse(&format!("{server}/api/app/testapp/oauth/token")).expect("token url");
    let jwks_url = Url::parse(&format!("{server}/jwks")).expect("jwks url");
    utils::set_oidc(server, token_url, jwks_url);
    let auth = UserAuth::new(None);
    Router::new()
        .route("/{*path}", get(|| async { (StatusCode::OK, "ok") }))
        .layer(axum::middleware::from_fn_with_state(auth, smw::user_auth))
}

async fn call(router: Router, target: &str, headers: &[(&str, &str)]) -> (StatusCode, HeaderMap) {
    let mut builder = Request::builder().method("GET").uri(target);
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let response = router
        .oneshot(builder.body(Body::empty()).expect("request"))
        .await
        .expect("response");
    (response.status(), response.headers().clone())
}

fn cookie(headers: &HeaderMap, name: &str) -> Option<(String, i64)> {
    for value in headers.get_all(http::header::SET_COOKIE) {
        let text = value.to_str().ok()?;
        let mut parts = text.split(';').map(str::trim);
        let first = parts.next()?;
        let (k, v) = first.split_once('=')?;
        if k != name {
            continue;
        }
        let max_age = parts
            .find_map(|p| p.strip_prefix("Max-Age="))
            .and_then(|a| a.parse().ok())
            .unwrap_or(0);
        return Some((v.to_string(), max_age));
    }
    None
}

#[tokio::test]
async fn refresh_auth_server_error_answers_unauthorized_on_fetch() {
    let _env = env_lock();
    let server = auth_server(None).await;
    let (status, _) = call(
        protected(&server),
        "/api/me/employee",
        &[("Cookie", "sauth_refresh_token=ref")],
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn refresh_auth_server_error_redirects_to_login_on_navigation() {
    let _env = env_lock();
    let server = auth_server(None).await;
    let (status, headers) = call(
        protected(&server),
        "/nimployment",
        &[
            ("Accept", "text/html"),
            ("Cookie", "sauth_refresh_token=ref"),
        ],
    )
    .await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(
        headers
            .get(http::header::LOCATION)
            .and_then(|h| h.to_str().ok()),
        Some("/api/auth/login")
    );
}

#[tokio::test]
async fn a_request_carrying_no_credential_is_refused_when_nothing_is_public() {
    let _env = env_lock();
    let server = auth_server(None).await;
    let (status, _) = call(protected(&server), "/api/me/employee", &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_refresh_keeps_the_csrf_token_the_browser_already_holds() {
    let _env = env_lock();
    let server = auth_server(Some(r#"{"access_token":"fresh","refresh_token":"next","token_type":"Bearer","expires_in":900,"refresh_expires_in":2592000}"#)).await;
    let (_, headers) = call(
        protected(&server),
        "/api/thing",
        &[
            ("Sec-Fetch-Mode", "cors"),
            ("Cookie", "sauth_refresh_token=old; sauth_csrf_token=held"),
        ],
    )
    .await;
    let (value, max_age) = cookie(&headers, "sauth_csrf_token")
        .expect("a refresh must rewrite the csrf cookie so it outlives a day");
    assert_eq!(
        value, "held",
        "a refresh must keep the csrf token the browser holds"
    );
    assert!(max_age > 0, "a refresh must extend the csrf cookie");
}

#[tokio::test]
async fn navigation_redirects_to_the_login_beside_the_redirect_uri() {
    let _env = env_lock();
    let server = auth_server(None).await;
    let router = protected(&server);
    unsafe {
        std::env::set_var(
            "SAUTH_REDIRECT_URI",
            "https://sign.example.test/auth/callback",
        )
    };
    let (status, headers) = call(
        router,
        "/screens",
        &[
            ("Accept", "text/html"),
            ("Cookie", "sauth_refresh_token=ref"),
        ],
    )
    .await;
    assert_eq!(status, StatusCode::FOUND);
    assert_eq!(
        headers
            .get(http::header::LOCATION)
            .and_then(|h| h.to_str().ok()),
        Some("/auth/login")
    );
}

#[tokio::test]
async fn get_origin_allowed_admits_the_initiate_app_origins() {
    let _env = env_lock();
    unsafe {
        std::env::set_var(
            "SAUTH_REDIRECT_URI",
            "http://localhost:4200/api/auth/callback",
        );
        std::env::set_var(
            "SAUTH_DEBUG_USER_ID",
            "a0000000-0000-4000-8000-00000000000a",
        );
        std::env::set_var(
            "SAUTH_DEBUG_INITIATE_APPS",
            "testapp-web=http://web.example",
        );
    }
    let origins = vec!["http://portal.example".to_string()];
    for (origin, want) in [
        ("http://portal.example", true),
        ("http://web.example", true),
        ("http://evil.example", false),
    ] {
        assert_eq!(
            smw::get_origin_allowed(&origins, origin).await,
            want,
            "origin {origin}"
        );
    }
    unsafe {
        std::env::set_var("SAUTH_DEBUG_USER_ID", "");
        std::env::set_var("SAUTH_DEBUG_INITIATE_APPS", "");
    }
}

fn database_available() -> bool {
    std::env::var("PGHOST").is_ok_and(|h| !h.is_empty())
}

async fn init_database() -> &'static samna_auth_middleware::shared::Db {
    unsafe {
        std::env::set_var(
            "SAUTH_DEBUG_USER_ID",
            "a0000000-0000-4000-8000-00000000000a",
        );
        std::env::set_var("SAUTH_APP_SLUG", "testapp");
        std::env::set_var("SAUTH_APP_SECRET", "app-secret");
        std::env::set_var(
            "SAUTH_REDIRECT_URI",
            "http://localhost:4200/api/auth/callback",
        );
    }
    match sdb::instance() {
        Some(db) => db,
        None => sdb::init().await.expect("sdb init"),
    }
}

fn rate_app(feature: &str, rate: i64) -> Router {
    let budget = RateBudget {
        rate,
        burst: rate,
        period: Duration::from_secs(60),
    };
    Router::new()
        .route("/", get(|| async { StatusCode::OK }))
        .layer(axum::middleware::from_fn_with_state(
            smw::rate_limiter(feature, budget),
            smw::rate_limited,
        ))
}

async fn rate_request(app: &Router, ip: &str, cookie: Option<&str>) -> Response {
    let mut req = Request::builder().uri("/").body(Body::empty()).unwrap();
    req.extensions_mut()
        .insert(ConnectInfo(SocketAddr::new(ip.parse().unwrap(), 1234)));
    if let Some(cookie) = cookie {
        req.headers_mut().insert(
            http::header::COOKIE,
            HeaderValue::from_str(&format!("sauth_anonymous_id={cookie}")).unwrap(),
        );
    }
    app.clone().oneshot(req).await.unwrap()
}

#[tokio::test]
#[ignore]
async fn the_fallback_budget_answers_429_with_retry_after_past_the_rate() {
    if !database_available() {
        return;
    }
    init_database().await;
    let app = rate_app(&Uuid::new_v4().to_string(), 3);
    for call in 1..=3 {
        let response = rate_request(&app, "203.0.113.7", None).await;
        assert_eq!(response.status(), StatusCode::OK, "call {call} is served");
    }
    let response = rate_request(&app, "203.0.113.7", None).await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let wait: i64 = response
        .headers()
        .get("Retry-After")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .expect("Retry-After in whole seconds");
    assert!(wait >= 1);
    assert_eq!(
        rate_request(&app, "203.0.113.8", None).await.status(),
        StatusCode::OK,
        "another address has its own budget"
    );
}

#[tokio::test]
#[ignore]
async fn an_ipv6_sixty_four_shares_one_partition() {
    if !database_available() {
        return;
    }
    init_database().await;
    let app = rate_app(&Uuid::new_v4().to_string(), 1);
    assert_eq!(
        rate_request(&app, "2001:db8:1:2::1", None).await.status(),
        StatusCode::OK
    );
    assert_eq!(
        rate_request(&app, "2001:db8:1:2:ffff:ffff:ffff:ffff", None)
            .await
            .status(),
        StatusCode::TOO_MANY_REQUESTS,
        "two addresses of one /64 share a partition"
    );
    assert_eq!(
        rate_request(&app, "2001:db8:1:3::1", None).await.status(),
        StatusCode::OK,
        "another /64 has its own partition"
    );
}

#[tokio::test]
#[ignore]
async fn a_different_anonymous_cookie_does_not_give_a_new_partition() {
    if !database_available() {
        return;
    }
    init_database().await;
    let app = rate_app(&Uuid::new_v4().to_string(), 1);
    let first = Uuid::new_v4().to_string();
    let second = Uuid::new_v4().to_string();
    assert_eq!(
        rate_request(&app, "203.0.113.20", Some(&first))
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        rate_request(&app, "203.0.113.20", Some(&second))
            .await
            .status(),
        StatusCode::TOO_MANY_REQUESTS
    );
    assert_eq!(
        rate_request(&app, "203.0.113.20", None).await.status(),
        StatusCode::TOO_MANY_REQUESTS
    );
}

#[tokio::test]
#[ignore]
async fn the_rate_limit_headers_answer_allowed_and_refused_requests() {
    if !database_available() {
        return;
    }
    init_database().await;
    let app = rate_app(&Uuid::new_v4().to_string(), 2);
    let header = |response: &Response, name: &str| {
        response
            .headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string)
    };

    let allowed = rate_request(&app, "203.0.113.50", None).await;
    assert_eq!(allowed.status(), StatusCode::OK);
    assert_eq!(header(&allowed, "X-RateLimit-Limit").as_deref(), Some("2"));
    assert_eq!(
        header(&allowed, "X-RateLimit-Remaining").as_deref(),
        Some("1")
    );
    let reset: i64 = header(&allowed, "X-RateLimit-Reset")
        .and_then(|v| v.parse().ok())
        .expect("seconds to reset");
    assert!((1..=60).contains(&reset));
    assert_eq!(header(&allowed, "Retry-After"), None);

    rate_request(&app, "203.0.113.50", None).await;
    let refused = rate_request(&app, "203.0.113.50", None).await;
    assert_eq!(refused.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(header(&refused, "X-RateLimit-Limit").as_deref(), Some("2"));
    assert_eq!(
        header(&refused, "X-RateLimit-Remaining").as_deref(),
        Some("0")
    );
    assert!(
        header(&refused, "X-RateLimit-Reset")
            .and_then(|v| v.parse::<i64>().ok())
            .is_some_and(|v| v >= 1)
    );
    assert!(
        header(&refused, "Retry-After")
            .and_then(|v| v.parse::<i64>().ok())
            .is_some_and(|v| v >= 1)
    );
}
