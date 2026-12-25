//! What services on the same private network use: `/metrics` without
//! credentials, and the API with the MCP service's key.

#[allow(dead_code)]
mod common;

use std::net::SocketAddr;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{Request, StatusCode};
use sy_core::middleware::client_ip::TrustedProxies;

const PROXY: &str = "10.0.0.2";

/// An app behind one trusted proxy.
fn app() -> Router {
    let (proxies, _) = TrustedProxies::parse_list(PROXY);
    sy_core::server::build_router(common::test_state().with_trusted_proxies(proxies))
}

async fn get(
    app: &Router,
    path: &str,
    peer: &str,
    headers: &[(&str, &str)],
) -> (StatusCode, String) {
    let mut req = Request::get(path);
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    let mut req = req.body(Body::empty()).unwrap();
    let peer: SocketAddr = format!("{peer}:40000").parse().unwrap();
    req.extensions_mut().insert(ConnectInfo(peer));
    let (status, body) = common::send(app.clone(), req).await;
    (status, String::from_utf8_lossy(&body).into_owned())
}

#[tokio::test]
async fn metrics_are_for_private_clients() {
    let app = app();
    for path in ["/metrics", "/prom/metrics"] {
        let (status, body) = get(&app, path, "172.18.0.9", &[]).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
    }
    let forwarded_for = |ip| [("x-forwarded-for", ip)];
    let (status, _) = get(&app, "/metrics", PROXY, &forwarded_for("192.168.1.9")).await;
    assert_eq!(status, StatusCode::OK);

    let (status, body) = get(&app, "/metrics", "203.0.113.9", &[]).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(common::json(body.as_bytes())["error"].is_string());
    let (status, _) = get(&app, "/metrics", PROXY, &forwarded_for("203.0.113.9")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // A proxy nobody told us about: who is behind it is not known.
    let (status, _) = get(&app, "/metrics", "10.0.0.3", &forwarded_for("192.168.1.9")).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    // Nor is it without a peer address.
    let (status, _) = common::send(
        app.clone(),
        Request::get("/metrics").body(Body::empty()).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

fn value(metrics: &str, name: &str) -> Option<f64> {
    metrics
        .lines()
        .find_map(|l| l.strip_prefix(name)?.strip_prefix(' ')?.parse().ok())
}

#[tokio::test]
async fn metrics_count_what_happened_and_omit_what_is_not_known() {
    let app = app();
    let (_, before) = get(&app, "/metrics", "127.0.0.1", &[]).await;
    assert_eq!(value(&before, "secureyeoman_api_calls_total"), Some(0.0));
    assert_eq!(value(&before, "secureyeoman_api_latency_avg_ms"), None);

    let (status, _) = get(&app, "/api/v1/auth/me", "127.0.0.1", &[]).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let admin = format!("Bearer {}", common::test_token("admin"));
    let (status, _) = get(
        &app,
        "/api/v1/security/events",
        "127.0.0.1",
        &[("authorization", &admin)],
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    // Probes and scrapes are not API calls.
    get(&app, "/health", "127.0.0.1", &[]).await;

    let (_, after) = get(&app, "/metrics", "127.0.0.1", &[]).await;
    for (name, want) in [
        ("secureyeoman_api_calls_total", 2.0),
        ("secureyeoman_api_errors_total", 1.0),
        ("secureyeoman_auth_failures_total", 1.0),
        ("secureyeoman_rate_limit_hits_total", 0.0),
        ("secureyeoman_database_up", 0.0),
    ] {
        assert_eq!(value(&after, name), Some(want), "{name} in\n{after}");
        assert!(after.contains(&format!("# TYPE {name} ")), "{after}");
    }
    assert!(value(&after, "secureyeoman_api_latency_avg_ms").is_some_and(|ms| ms > 0.0));
    // Unknown without a database: absent, not zero.
    assert_eq!(value(&after, "secureyeoman_tasks_queue_depth"), None);
    assert_eq!(value(&after, "secureyeoman_cost_usd_today"), None);
    assert_eq!(value(&after, "secureyeoman_audit_chain_valid"), None);
}

#[tokio::test]
async fn the_mcp_service_signs_in_with_the_configured_key_only() {
    const KEY: &str = "0123456789abcdef0123456789abcdef";
    const SERVERS: &str = "/api/v1/mcp/servers";
    let with_key = sy_core::server::build_router(common::test_state().with_mcp_api_key(KEY));

    // Past authentication and RBAC; there is no database here to list from.
    let (status, body) = get(&with_key, SERVERS, "127.0.0.1", &[("x-api-key", KEY)]).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    // It is the service role's key, not an administrator's.
    let (status, body) = get(
        &with_key,
        "/api/v1/security/events",
        "127.0.0.1",
        &[("x-api-key", KEY)],
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
    assert_eq!(common::json(body.as_bytes())["role"], "service");

    let bearer = format!("Bearer {KEY}");
    for headers in [
        vec![],
        vec![("x-api-key", "")],
        vec![("x-api-key", &KEY[1..])],
        vec![("x-api-key", "0123456789abcdef0123456789abcdeF")],
        vec![("authorization", bearer.as_str())],
    ] {
        let (status, body) = get(&with_key, SERVERS, "127.0.0.1", &headers).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{headers:?}: {body}");
    }
    // A server without the key accepts none, an empty one least of all.
    for key in [KEY, ""] {
        let (status, body) = get(&app(), SERVERS, "127.0.0.1", &[("x-api-key", key)]).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED, "{key:?}: {body}");
    }
}

#[tokio::test]
async fn no_route_hands_out_a_key() {
    let (status, body) = get(&app(), "/api/v1/internal/mcp-bootstrap", "127.0.0.1", &[]).await;
    assert_ne!(status, StatusCode::OK, "{body}");
    assert!(!body.contains("apiKey"), "{body}");
}
