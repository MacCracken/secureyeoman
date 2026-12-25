//! The built dashboard, served by sy-core itself.
//!
//! Sits in front of the rate limiter and authentication: one page load fetches
//! dozens of files, and the login page is part of what it fetches. The
//! local-network gate and the IP blocker stay in front of it.

use std::path::{Path, PathBuf};

use axum::body::Body;
use axum::extract::State;
use axum::http::header::{ACCEPT, CACHE_CONTROL, CONTENT_SECURITY_POLICY};
use axum::http::{HeaderMap, HeaderName, HeaderValue, Method, Request, Response, StatusCode};
use axum::middleware::Next;
use axum::response::IntoResponse;
use tower_http::services::{ServeDir, ServeFile};

use crate::middleware::security_headers;
use crate::state::AppState;

/// Where the images install the dashboard.
const DEFAULT_DIST: &str = "/usr/share/secureyeoman/dashboard";

/// Paths (and everything below them) that are never the dashboard's.
const RESERVED: &[&str] = &["/api", "/ws", "/health", "/metrics", "/prom"];

/// What the dashboard needs: inline styles (React, Monaco, Mermaid), `blob:`
/// and `data:` images, `blob:` workers (Monaco starts its workers from one),
/// and its own origin's API and WebSockets. No inline scripts.
const CSP: &str = "default-src 'self'; script-src 'self'; worker-src 'self' blob:; \
                   style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; \
                   font-src 'self' data:; connect-src 'self' ws: wss:; media-src 'self' blob:; \
                   object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

/// The API denies the microphone; the dashboard records voice input with it.
const PERMISSIONS: &str = "camera=(), microphone=(self), geolocation=()";

/// The directory from `SECUREYEOMAN_DASHBOARD_DIST`, or the default one, if a
/// dashboard is there.
pub fn dist_from_env() -> Option<PathBuf> {
    let configured = std::env::var_os("SECUREYEOMAN_DASHBOARD_DIST").filter(|v| !v.is_empty());
    let dist = configured
        .as_ref()
        .map_or_else(|| PathBuf::from(DEFAULT_DIST), PathBuf::from);
    if dist.join("index.html").is_file() {
        return Some(dist);
    }
    if configured.is_some() {
        tracing::warn!(
            dir = %dist.display(),
            "SECUREYEOMAN_DASHBOARD_DIST has no index.html; not serving a dashboard"
        );
    }
    None
}

fn is_dashboard_path(path: &str) -> bool {
    !RESERVED.iter().any(|prefix| {
        path.strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    })
}

/// `/metrics` is also the dashboard's landing page. A browser opening a page
/// asks for HTML; a scraper asks for `text/plain`, never for HTML.
fn is_landing_page(path: &str, headers: &HeaderMap) -> bool {
    path == "/metrics"
        && headers
            .get_all(ACCEPT)
            .iter()
            .any(|v| v.to_str().is_ok_and(|v| v.contains("text/html")))
}

/// Answer dashboard requests; pass everything else on.
pub async fn serve_dashboard(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response<Body> {
    let Some(dist) = state.dashboard_dist() else {
        return next.run(req).await;
    };
    let path = req.uri().path();
    if !matches!(*req.method(), Method::GET | Method::HEAD)
        || !(is_dashboard_path(path) || is_landing_page(path, req.headers()))
    {
        return next.run(req).await;
    }

    let mut resp = file_response(dist, req).await;
    let headers = resp.headers_mut();
    security_headers::set_common(headers);
    headers.insert(CONTENT_SECURITY_POLICY, HeaderValue::from_static(CSP));
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static(PERMISSIONS),
    );
    resp
}

/// A path whose last segment has an extension names a file; any other is a
/// client-side route, which `index.html` handles. A missing file is a 404 and
/// not `index.html`: a stale page asking for an old script would otherwise get
/// HTML in its place.
async fn file_response(dist: &Path, req: Request<Body>) -> Response<Body> {
    let path = req.uri().path();
    let is_file = path.rsplit('/').next().is_some_and(|s| s.contains('.'));
    // Vite puts a content hash into the names under /assets/, so one of those
    // never changes; everything else keeps its name from build to build.
    let hashed = is_file && path.starts_with("/assets/");

    let result = if is_file {
        ServeDir::new(dist).try_call(req).await
    } else {
        ServeFile::new(dist.join("index.html")).try_call(req).await
    };
    let mut resp = match result {
        Ok(resp) => resp.map(Body::new),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => StatusCode::NOT_FOUND.into_response(),
        Err(e) => {
            tracing::error!(error = %e, "cannot read a dashboard file");
            StatusCode::INTERNAL_SERVER_ERROR.into_response()
        }
    };
    if resp.status() == StatusCode::NOT_FOUND {
        resp = crate::server::not_found().await.into_response();
    }
    let cache = if hashed && !resp.status().is_client_error() && !resp.status().is_server_error() {
        "public, max-age=31536000, immutable"
    } else {
        "no-cache"
    };
    resp.headers_mut()
        .insert(CACHE_CONTROL, HeaderValue::from_static(cache));
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_whole_reserved_segments_are_kept_from_the_dashboard() {
        for path in ["/", "/index.html", "/security", "/apiary", "/healthy"] {
            assert!(is_dashboard_path(path), "{path}");
        }
        for path in ["/api", "/api/v1/x", "/ws/metrics", "/health/ready"] {
            assert!(!is_dashboard_path(path), "{path}");
        }
        assert!(!is_dashboard_path("/metrics"));
    }
}
