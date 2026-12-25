//! What the MCP service fetches at its start: the copies of its GitHub SSH keys
//! and the secrets an administrator stored for its tools. Both answers hold
//! secrets, so they are for that service alone, and every one is audited. (TS
//! went by `integrations:read` and `:write`, which viewers and operators hold.)

use std::collections::BTreeMap;

use axum::extract::{Extension, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use super::audit_action;
use super::respond::{bad_request, db_unavailable, error, internal_error};
use crate::auth::middleware::AuthContext;
use crate::db::audit::NewAuditEntry;
use crate::state::{AppState, MCP_SERVICE_USER};

/// The secrets that hold the service's SSH keys. It encrypts them itself; this
/// server only keeps them.
pub(crate) const SSH_KEY_PREFIX: &str = "GITHUB_SSH_";

/// The secrets the service has a setting for: `MCP_SECRET_MAPPINGS` in
/// packages/mcp/src/config/config.ts (a test compares them). TS gave out any
/// name it was asked for, the keys of the model providers and the signing
/// secret among them.
const SERVICE_SECRETS: &[&str] = &[
    "MCP_WEB_SEARCH_API_KEY",
    "BRAVE_SEARCH_API_KEY",
    "BING_SEARCH_API_KEY",
    "EXA_API_KEY",
    "SEARXNG_URL",
    "SHODAN_API_KEY",
    "PROXY_BRIGHTDATA_URL",
    "PROXY_SCRAPINGBEE_KEY",
    "PROXY_SCRAPERAPI_KEY",
    "AGNOSTIC_API_KEY",
    "AGNOS_RUNTIME_API_KEY",
    "AGNOS_GATEWAY_API_KEY",
    "QUICKBOOKS_CLIENT_ID",
    "QUICKBOOKS_CLIENT_SECRET",
    "QUICKBOOKS_REALM_ID",
    "QUICKBOOKS_REFRESH_TOKEN",
    "DELTA_URL",
    "DELTA_API_TOKEN",
    "SHRUTI_URL",
    "SHRUTI_API_KEY",
];

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/internal/ssh-keys", get(ssh_keys))
        .route("/api/v1/internal/secrets/resolve", post(resolve_secrets))
}

/// Refuses everybody but the holder of the service's configured key. An
/// administrator passes the RBAC, and can make keys with the role `service`,
/// but nobody gets to see a stored secret again.
fn refuse_others(state: &AppState, auth: &AuthContext) -> Result<(), Response> {
    if auth.role == "service" && auth.user_id == MCP_SERVICE_USER {
        return Ok(());
    }
    // On the record like a refusal by the RBAC, which let this one through.
    state.audit_event(
        NewAuditEntry::new("permission_denied", "warn", "Secrets refused")
            .user(&auth.user_id)
            .metadata(serde_json::json!({ "role": auth.role, "resource": "internal" })),
    );
    Err(error(
        StatusCode::FORBIDDEN,
        "Only the MCP service can read secrets",
    ))
}

/// GET /api/v1/internal/ssh-keys — `{ keys: [{ name, ciphertext }] }`, the one
/// stored last at the end: the service keeps that one.
async fn ssh_keys(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
) -> Response {
    if let Err(refusal) = refuse_others(&state, &auth) {
        return refusal;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let rows: Result<Vec<(String, String)>, _> = sqlx::query_as(
        "SELECT substr(key, length('secret:') + 1), value FROM security.policy
         WHERE starts_with(key, 'secret:' || $1) AND value <> ''
         ORDER BY updated_at, key",
    )
    .bind(SSH_KEY_PREFIX)
    .fetch_all(pool)
    .await;
    match rows {
        Ok(rows) => {
            audit_read(&state, auth, rows.iter().map(|(name, _)| name));
            let keys: Vec<_> = rows
                .iter()
                .map(|(name, value)| serde_json::json!({ "name": name, "ciphertext": value }))
                .collect();
            Json(serde_json::json!({ "keys": keys })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct ResolveRequest {
    #[serde(default)]
    names: Vec<String>,
}

/// The most names one request may ask for.
const MAX_NAMES: usize = 100;

/// POST /api/v1/internal/secrets/resolve — `{ secrets: { name: value } }` for
/// the given names, without those that are not set or not for the service.
async fn resolve_secrets(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<ResolveRequest>,
) -> Response {
    if let Err(refusal) = refuse_others(&state, &auth) {
        return refusal;
    }
    if body.names.is_empty() {
        return bad_request("names array is required");
    }
    if body.names.len() > MAX_NAMES {
        return bad_request(format!("Too many names (max {MAX_NAMES})"));
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let names: Vec<String> = body
        .names
        .into_iter()
        .filter(|name| SERVICE_SECRETS.contains(&name.as_str()))
        .collect();
    let stored: Result<Vec<(String, String)>, _> = sqlx::query_as(
        "SELECT substr(key, length('secret:') + 1), value FROM security.policy
         WHERE key IN (SELECT 'secret:' || name FROM UNNEST($1::text[]) AS name)",
    )
    .bind(&names)
    .fetch_all(pool)
    .await;
    let stored = match stored {
        Ok(stored) => stored,
        Err(e) => return internal_error(e),
    };
    // Else the server's own environment, as in TS.
    let mut secrets: BTreeMap<String, String> = names
        .into_iter()
        .filter_map(|name| std::env::var(&name).ok().map(|value| (name, value)))
        .collect();
    secrets.extend(stored);
    secrets.retain(|_, value| !value.is_empty());
    audit_read(&state, auth, secrets.keys());
    Json(serde_json::json!({ "secrets": secrets })).into_response()
}

/// Record which secrets left the server; nothing when none did.
fn audit_read<'a>(state: &AppState, auth: AuthContext, names: impl Iterator<Item = &'a String>) {
    let names: Vec<&String> = names.collect();
    if !names.is_empty() {
        audit_action(
            state,
            Some(Extension(auth)),
            "secret_access",
            "Secrets read by the MCP service",
            serde_json::json!({ "secrets": names, "action": "read" }),
        );
    }
}

#[cfg(test)]
mod tests {
    use super::SERVICE_SECRETS;

    #[test]
    fn the_service_gets_the_secrets_it_has_a_setting_for() {
        let config = include_str!("../../../../packages/mcp/src/config/config.ts");
        let mapping = regex::Regex::new(r"secretName: '(\w+)'").unwrap();
        let asked: Vec<&str> = mapping
            .captures_iter(config)
            .map(|c| c.get(1).unwrap().as_str())
            .collect();
        assert_eq!(asked, SERVICE_SECRETS);
        for name in SERVICE_SECRETS {
            assert_eq!(
                crate::routes::admin_settings::secret_name_error(name),
                None,
                "{name} cannot be stored"
            );
        }
    }
}
