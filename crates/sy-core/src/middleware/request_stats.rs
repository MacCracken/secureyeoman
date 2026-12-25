//! Counters over API requests, for `GET /metrics`.

use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
use std::time::Instant;

use axum::body::Body;
use axum::extract::State;
use axum::http::{Request, Response, StatusCode};
use axum::middleware::Next;

use crate::state::AppState;

/// Totals since the server started.
#[derive(Debug, Default)]
pub struct RequestStats {
    pub calls: AtomicU64,
    /// Answered 5xx.
    pub errors: AtomicU64,
    /// Answered 401: bad logins, and missing, expired or revoked credentials.
    pub auth_failures: AtomicU64,
    /// Answered 429.
    pub rate_limited: AtomicU64,
    latency_us: AtomicU64,
}

impl RequestStats {
    fn record(&self, status: StatusCode, started: Instant) {
        self.calls.fetch_add(1, Relaxed);
        self.latency_us
            .fetch_add(started.elapsed().as_micros() as u64, Relaxed);
        match status {
            StatusCode::UNAUTHORIZED => self.auth_failures.fetch_add(1, Relaxed),
            StatusCode::TOO_MANY_REQUESTS => self.rate_limited.fetch_add(1, Relaxed),
            s if s.is_server_error() => self.errors.fetch_add(1, Relaxed),
            _ => 0,
        };
    }

    /// Mean time to the response head; `None` before the first request.
    pub fn latency_avg_ms(&self) -> Option<f64> {
        let calls = self.calls.load(Relaxed);
        (calls > 0).then(|| self.latency_us.load(Relaxed) as f64 / calls as f64 / 1000.0)
    }
}

/// Count every `/api` request, the refused ones included.
pub async fn count_requests(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response<Body> {
    if !req.uri().path().starts_with("/api/") {
        return next.run(req).await;
    }
    let started = Instant::now();
    let resp = next.run(req).await;
    state.request_stats().record(resp.status(), started);
    resp
}
