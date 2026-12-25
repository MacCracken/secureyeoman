//! JSON error answers shared by the route handlers. Every body carries an
//! `error` field; clients show `message` when there is one, else `error`.

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

pub(crate) fn error(status: StatusCode, message: impl Into<String>) -> Response {
    (status, Json(serde_json::json!({ "error": message.into() }))).into_response()
}

pub(crate) fn bad_request(message: impl Into<String>) -> Response {
    error(StatusCode::BAD_REQUEST, message)
}

pub(crate) fn not_found(what: &str) -> Response {
    error(StatusCode::NOT_FOUND, format!("{what} not found"))
}

pub(crate) fn db_unavailable() -> Response {
    error(StatusCode::SERVICE_UNAVAILABLE, "Database not available")
}

/// A failed query: logged here, and never described to the client.
pub(crate) fn internal_error(e: sqlx::Error) -> Response {
    tracing::error!(error = %e, "database query failed");
    error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

/// An operation this server has no engine for; `message` says what is missing.
pub(crate) fn not_implemented(message: &str) -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        Json(serde_json::json!({ "error": "Not implemented", "message": message })),
    )
        .into_response()
}
