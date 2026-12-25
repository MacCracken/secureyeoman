//! Admin settings routes — system-wide preference CRUD.
//!
//! GET   /api/v1/admin/settings        — list all settings
//! PATCH /api/v1/admin/settings        — not implemented (501)

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{delete, get, patch, put};
use axum::{Json, Router};
use serde::Deserialize;

use crate::auth::middleware::AuthContext;
use crate::db::audit::NewAuditEntry;
use crate::routes::respond::{db_unavailable, internal_error};
use crate::state::{AppState, MCP_SERVICE_USER};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/admin/settings", get(list_settings))
        .route("/api/v1/admin/settings", patch(update_settings))
        // Secrets management (API keys, tokens)
        .route("/api/v1/secrets", get(list_secrets))
        .route("/api/v1/secrets/{name}", get(check_secret))
        .route("/api/v1/secrets/{name}", put(set_secret))
        .route("/api/v1/secrets/{name}", delete(delete_secret))
}

/// GET /api/v1/admin/settings — return current system preferences.
async fn list_settings(State(state): State<AppState>) -> impl IntoResponse {
    let has_db = state.database_up().await;
    Json(serde_json::json!({
        "environment": state.config().environment,
        "version": state.version(),
        "databaseAvailable": has_db,
        "settings": {
            "telemetryEnabled": false,
            "maintenanceMode": false,
            "maxSessionsPerUser": 10,
            "defaultTenantId": "default",
        },
        "message": "Settings management not yet persisted to database",
    }))
}

/// PATCH /api/v1/admin/settings — there is nowhere to store them yet.
async fn update_settings() -> axum::response::Response {
    super::not_implemented("Changing the system settings")
}

// ── Secrets Management ──────────────────────────────────────────────────────

/// Variables a stored secret may not set: they steer the process itself or the
/// programs it runs (the dynamic linker, the shell, git, ssh, an interpreter:
/// each has a variable that makes it run a command or trust another server), or
/// are security switches and boot settings that a stolen admin session could
/// otherwise pin across restarts.
const RESERVED_SECRET_PREFIXES: &[&str] = &[
    "LD_",
    "DYLD_",
    "GIT_",
    "SSH_",
    "SSL_",
    "OPENSSL_",
    "CURL_",
    "XDG_",
    "NODE_",
    "NPM_",
    "PYTHON",
    "PERL",
    "RUBY",
    "JAVA_",
    "BASH_",
    "PG",
    "TPM2",
    "RUST_",
    "DATABASE_",
    "OIDC_",
    "SY_",
    "SECUREYEOMAN_LICENSE_",
    "SECUREYEOMAN_RP_",
    "SECUREYEOMAN_EDGE_",
];
const RESERVED_SECRET_NAMES: &[&str] = &[
    "PATH",
    "HOME",
    "SHELL",
    "TMPDIR",
    "USER",
    "LOGNAME",
    "ENV",
    "IFS",
    "EDITOR",
    "VISUAL",
    "PAGER",
    "BROWSER",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "REQUESTS_CA_BUNDLE",
    "SECUREYEOMAN_JWT_SECRET",
    "SECUREYEOMAN_JWT_SECRET_PREVIOUS",
    "SECUREYEOMAN_ADMIN_PASSWORD_HASH",
    "SECUREYEOMAN_ALLOW_REMOTE_ACCESS",
    "SECUREYEOMAN_TRUST_PROXY_HEADERS",
    "SECUREYEOMAN_TRUSTED_PROXIES",
    "SECUREYEOMAN_CORS_ORIGINS",
    "SECUREYEOMAN_FINGERPRINT_ENABLED",
    "SECUREYEOMAN_HOST",
    "SECUREYEOMAN_PORT",
    "SECUREYEOMAN_CONFIG",
    "SECUREYEOMAN_DASHBOARD_DIST",
    // Whoever knows it acts as the MCP service.
    "MCP_CORE_API_KEY",
    // The directory whose git configuration the community sync obeys.
    "COMMUNITY_REPO_PATH",
];

/// Why a secret name is refused, if it is. A name is an environment variable
/// name (`^[A-Z][A-Z0-9_]{0,127}$`, as TS enforced): anything else — `=` or a
/// NUL above all, which make `set_var` panic and abort the server — is
/// refused before it reaches the database or the environment.
pub fn secret_name_error(name: &str) -> Option<&'static str> {
    malformed_secret_name(name).or_else(|| {
        is_reserved_secret_name(name)
            .then_some("This variable cannot be set as a secret; configure it in the environment")
    })
}

fn malformed_secret_name(name: &str) -> Option<&'static str> {
    let well_formed = (1..=128).contains(&name.len())
        && name.as_bytes()[0].is_ascii_uppercase()
        && name
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
    (!well_formed)
        .then_some("Secret names are 1-128 characters of A-Z, 0-9 and _, starting with a letter")
}

fn is_reserved_secret_name(name: &str) -> bool {
    RESERVED_SECRET_NAMES.contains(&name)
        || RESERVED_SECRET_PREFIXES.iter().any(|p| name.starts_with(p))
}

/// Refuses the MCP service every secret but the copies of its own SSH keys,
/// which are why its key may write secrets at all.
fn refuse_service(
    state: &AppState,
    auth: &Option<axum::Extension<AuthContext>>,
    name: &str,
) -> Option<axum::response::Response> {
    let axum::Extension(auth) = auth.as_ref()?;
    if auth.user_id != MCP_SERVICE_USER || name.starts_with(super::internal::SSH_KEY_PREFIX) {
        return None;
    }
    // On the record like a refusal by the RBAC, which let this one through.
    state.audit_event(
        NewAuditEntry::new("permission_denied", "warn", "Secret refused")
            .user(&auth.user_id)
            .metadata(serde_json::json!({ "role": auth.role, "secret": name })),
    );
    Some(super::respond::error(
        StatusCode::FORBIDDEN,
        "The MCP service can only store and delete its own SSH keys",
    ))
}

fn refuse_secret_name(name: &str, error: &str) -> axum::response::Response {
    (
        StatusCode::BAD_REQUEST,
        Json(serde_json::json!({"error": error, "name": name})),
    )
        .into_response()
}

/// GET /api/v1/secrets — list secret key names (not values).
async fn list_secrets(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return Json(serde_json::json!({"keys": []})).into_response();
    };

    // Use security.policy as a key/value store for secrets (prefix: secret:)
    let rows: Result<Vec<(String,)>, _> =
        sqlx::query_as("SELECT key FROM security.policy WHERE key LIKE 'secret:%' ORDER BY key")
            .fetch_all(pool)
            .await;
    let rows = match rows {
        Ok(rows) => rows,
        Err(e) => return internal_error(e),
    };

    let keys: Vec<String> = rows
        .into_iter()
        .map(|(k,)| k.strip_prefix("secret:").unwrap_or(&k).to_string())
        .collect();

    Json(serde_json::json!({"keys": keys})).into_response()
}

/// GET /api/v1/secrets/{name} — check if a secret exists (never returns the value).
async fn check_secret(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    if let Some(error) = secret_name_error(&name) {
        return refuse_secret_name(&name, error);
    }
    let exists = if let Some(pool) = state.db() {
        let key = format!("secret:{name}");
        let row: Result<Option<(String,)>, _> =
            sqlx::query_as("SELECT key FROM security.policy WHERE key = $1")
                .bind(&key)
                .fetch_optional(pool)
                .await;
        match row {
            Ok(row) => row.is_some(),
            Err(e) => return internal_error(e),
        }
    } else {
        // Check env var as fallback
        std::env::var(&name).map(|v| !v.is_empty()).unwrap_or(false)
    };

    Json(serde_json::json!({"name": name, "exists": exists})).into_response()
}

#[derive(Deserialize)]
struct SetSecretRequest {
    value: String,
}

/// PUT /api/v1/secrets/{name} — store a secret.
async fn set_secret(
    State(state): State<AppState>,
    auth: Option<axum::Extension<AuthContext>>,
    Path(name): Path<String>,
    Json(body): Json<SetSecretRequest>,
) -> impl IntoResponse {
    if let Some(refusal) = refuse_service(&state, &auth, &name) {
        return refusal;
    }
    if let Some(error) = secret_name_error(&name) {
        return refuse_secret_name(&name, error);
    }
    if body.value.contains('\0') {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "Secret values cannot contain NUL"})),
        )
            .into_response();
    }
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };

    let key = format!("secret:{name}");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64;

    match sqlx::query(
        "INSERT INTO security.policy (key, value, updated_at) VALUES ($1, $2, $3)
         ON CONFLICT (key) DO UPDATE SET value = $2, updated_at = $3",
    )
    .bind(&key)
    .bind(&body.value)
    .bind(now)
    .execute(pool)
    .await
    {
        Ok(_) => {
            // Also set as env var so the running process picks it up immediately.
            // SAFETY: the name and value were validated above (no `=` or NUL),
            // and std serialises its own environment reads and writes. Native
            // code reading the environment concurrently is the remaining
            // hazard; keeping secrets out of the process environment is
            // tracked in the roadmap.
            unsafe { std::env::set_var(&name, &body.value) };
            // Drop cached /model/info so sidebar sees the new provider within one poll.
            crate::routes::models::invalidate_model_info_cache().await;
            let mut entry =
                NewAuditEntry::new("secret_access", "info", &format!("Secret {name} stored"))
                    .metadata(serde_json::json!({ "secret": name, "action": "set" }));
            entry.user_id = auth.map(|axum::Extension(a)| a.user_id);
            state.audit_event(entry);
            (
                StatusCode::OK,
                Json(serde_json::json!({"saved": true, "name": name})),
            )
                .into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/secrets/{name} — remove a secret, also one stored before its
/// name was reserved.
async fn delete_secret(
    State(state): State<AppState>,
    auth: Option<axum::Extension<AuthContext>>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    if let Some(refusal) = refuse_service(&state, &auth, &name) {
        return refusal;
    }
    if let Some(error) = malformed_secret_name(&name) {
        return refuse_secret_name(&name, error);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };

    let key = format!("secret:{name}");
    // A failed delete must not look like success: the row would come back
    // into the environment at the next boot.
    if let Err(e) = sqlx::query("DELETE FROM security.policy WHERE key = $1")
        .bind(&key)
        .execute(pool)
        .await
    {
        return internal_error(e);
    }

    // A variable with a reserved name was never set from the secret: it is the
    // server's own.
    if !is_reserved_secret_name(&name) {
        // SAFETY: as in `set_secret` — a validated name, std-serialised access.
        unsafe { std::env::remove_var(&name) };
    }
    // Drop cached /model/info so sidebar can mute Chat within one poll.
    crate::routes::models::invalidate_model_info_cache().await;
    let mut entry = NewAuditEntry::new("secret_access", "info", &format!("Secret {name} deleted"))
        .metadata(serde_json::json!({ "secret": name, "action": "delete" }));
    entry.user_id = auth.map(|axum::Extension(a)| a.user_id);
    state.audit_event(entry);
    StatusCode::NO_CONTENT.into_response()
}

#[cfg(test)]
mod tests {
    use super::secret_name_error;

    #[test]
    fn secret_names_are_environment_variable_names() {
        for ok in [
            "OPENAI_API_KEY",
            "GITHUB_TOKEN",
            "GITLAB_TOKEN",
            "PERPLEXITY_API_KEY",
            "A",
            "X9_Y",
            "SECUREYEOMAN_ADMIN_PASSWORD",
        ] {
            assert_eq!(secret_name_error(ok), None, "{ok}");
        }
        // `=` and NUL make set_var/remove_var panic, which aborts the server.
        for bad in [
            "",
            "A=B",
            "A\0B",
            "lower",
            "9LEADING",
            "SP ACE",
            "Ü",
            &"A".repeat(129),
        ] {
            assert!(secret_name_error(bad).is_some(), "{bad:?}");
        }
    }

    #[test]
    fn process_and_security_switches_are_reserved() {
        for reserved in [
            "PATH",
            "LD_PRELOAD",
            "DYLD_INSERT_LIBRARIES",
            "GIT_CONFIG_COUNT",
            "GIT_SSH_COMMAND",
            "SSH_ASKPASS",
            "NODE_OPTIONS",
            "PYTHONPATH",
            "PERL5OPT",
            "BASH_ENV",
            "XDG_CONFIG_HOME",
            "HTTPS_PROXY",
            "SSL_CERT_FILE",
            "SECUREYEOMAN_ADMIN_PASSWORD_HASH",
            "SECUREYEOMAN_JWT_SECRET",
            "MCP_CORE_API_KEY",
            "SECUREYEOMAN_ALLOW_REMOTE_ACCESS",
            "SECUREYEOMAN_CORS_ORIGINS",
            "SY_LICENSE_TIER",
            "DATABASE_URL",
            "OIDC_DEFAULT_ROLE",
        ] {
            assert!(secret_name_error(reserved).is_some(), "{reserved}");
        }
    }
}
