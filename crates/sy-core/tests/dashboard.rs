//! sy-core serving the built dashboard (`SECUREYEOMAN_DASHBOARD_DIST`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{HeaderMap, Request, StatusCode};
use http_body_util::BodyExt;
use tower::ServiceExt;

const PAGE: &str = "<!doctype html><title>dashboard</title>";

/// A built dashboard, and next to it a file that is none of its business.
fn dashboard() -> (tempfile::TempDir, Router) {
    let dir = tempfile::tempdir().unwrap();
    let dist = dir.path().join("dist");
    std::fs::create_dir_all(dist.join("assets")).unwrap();
    std::fs::write(dir.path().join("secret.txt"), "secret").unwrap();
    std::fs::write(dist.join("index.html"), PAGE).unwrap();
    std::fs::write(dist.join("favicon.svg"), "<svg/>").unwrap();
    std::fs::write(dist.join("assets/index-B1a2c3.js"), "let a = 1;").unwrap();
    let app = sy_core::server::build_router(common::test_state().with_dashboard_dist(dist));
    (dir, app)
}

async fn request(app: &Router, method: &str, path: &str) -> (StatusCode, HeaderMap, String) {
    let req = Request::builder().method(method).uri(path);
    send(app, req.body(Body::empty()).unwrap()).await
}

async fn send(app: &Router, req: Request<Body>) -> (StatusCode, HeaderMap, String) {
    let (parts, body) = app.clone().oneshot(req).await.unwrap().into_parts();
    let body = body.collect().await.unwrap().to_bytes();
    let body = String::from_utf8_lossy(&body).into_owned();
    (parts.status, parts.headers, body)
}

#[tokio::test]
async fn the_page_and_client_routes_are_served_without_credentials() {
    let (_dir, app) = dashboard();
    for path in [
        "/",
        "/index.html",
        "/login",
        "/security/audit?x=1",
        "/apiary",
    ] {
        let (status, headers, body) = request(&app, "GET", path).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        assert_eq!(body, PAGE, "{path}");
        assert_eq!(headers["content-type"], "text/html", "{path}");
        assert_eq!(headers["cache-control"], "no-cache", "{path}");
    }
    let (status, _, body) = request(&app, "HEAD", "/").await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, ""));
}

/// `/metrics` is both the dashboard's landing page and what Prometheus reads.
#[tokio::test]
async fn reloading_the_landing_page_shows_the_page() {
    let (_dir, app) = dashboard();
    let get = |path: &str, accept: &str| {
        Request::builder()
            .uri(path)
            .header("accept", accept)
            .body(Body::empty())
            .unwrap()
    };
    let browser = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
    let (status, _, body) = send(&app, get("/metrics", browser)).await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, PAGE));

    let prometheus =
        "application/openmetrics-text;version=1.0.0;q=0.5,text/plain;version=0.0.4;q=0.3,*/*;q=0.1";
    for (path, accept) in [
        ("/metrics", prometheus),
        ("/metrics", "*/*"),
        ("/prom/metrics", browser),
    ] {
        // Refused, as this request has no address to be private: not the page.
        let (status, _, body) = send(&app, get(path, accept)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} {accept}: {body}");
    }
}

#[tokio::test]
async fn the_page_may_run_its_own_scripts_and_nothing_else() {
    let (_dir, app) = dashboard();
    let (_, headers, _) = request(&app, "GET", "/").await;
    let csp = headers["content-security-policy"].to_str().unwrap();
    for directive in [
        "script-src 'self';",
        "style-src 'self' 'unsafe-inline';",
        "connect-src 'self' ws: wss:;",
        "worker-src 'self' blob:;",
        "frame-ancestors 'none'",
    ] {
        assert!(csp.contains(directive), "no {directive:?} in {csp}");
    }
    assert_eq!(headers["x-content-type-options"], "nosniff");
    // The API's own answers keep the policy that allows nothing.
    let (_, headers, _) = request(&app, "GET", "/health").await;
    let csp = headers["content-security-policy"].to_str().unwrap();
    assert!(csp.contains("default-src 'none'"), "{csp}");
}

#[tokio::test]
async fn hashed_assets_are_cached_for_good_and_missing_ones_are_404() {
    let (_dir, app) = dashboard();
    let (status, headers, body) = request(&app, "GET", "/assets/index-B1a2c3.js").await;
    assert_eq!((status, body.as_str()), (StatusCode::OK, "let a = 1;"));
    assert_eq!(headers["content-type"], "text/javascript");
    assert_eq!(
        headers["cache-control"],
        "public, max-age=31536000, immutable"
    );
    let (status, headers, _) = request(&app, "GET", "/favicon.svg").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["cache-control"], "no-cache");

    // Not index.html: a browser would try to run it as a script.
    let (status, headers, body) = request(&app, "GET", "/assets/index-GONE.js").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(common::json(body.as_bytes())["statusCode"], 404);
    assert_eq!(headers["cache-control"], "no-cache");
}

#[tokio::test]
async fn nothing_outside_the_directory_is_served() {
    let (_dir, app) = dashboard();
    for path in [
        "/../secret.txt",
        "/%2e%2e/secret.txt",
        "/..%2fsecret.txt",
        "/assets/../../secret.txt",
        "/assets/..%2f..%2fsecret.txt",
    ] {
        let (_, _, body) = request(&app, "GET", path).await;
        assert!(!body.contains("secret"), "{path}: {body}");
    }
}

#[tokio::test]
async fn the_api_answers_as_before() {
    let (_dir, app) = dashboard();
    let (status, _, body) = request(&app, "GET", "/api/v1/nonexistent").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(common::json(body.as_bytes())["error"].is_string());
    let (status, body) = common::send(
        app.clone(),
        common::authed_get("/api/v1/nonexistent", &common::test_token("admin")),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(common::json(&body)["error"], "Not Found");
    let (_, _, body) = request(&app, "GET", "/health").await;
    assert_eq!(common::json(body.as_bytes())["status"], "degraded");
    // Only reads are the dashboard's.
    let (status, _, _) = request(&app, "POST", "/").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn page_loads_do_not_use_up_the_request_budget() {
    let (_dir, app) = dashboard();
    for _ in 0..1000 {
        let (status, _, _) = request(&app, "GET", "/assets/index-B1a2c3.js").await;
        assert_eq!(status, StatusCode::OK);
    }
    let (status, _, _) = request(&app, "GET", "/api/v1/auth/me").await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "not 429");
}
