//! Extension routes — extensions, their hooks and webhooks, in the TS
//! gateway's shapes. They are stored only: nothing in this server emits
//! events at the hook points, so no hook or webhook runs.

use axum::extract::{Extension, Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::middleware::AuthContext;
use crate::db::audit::NewAuditEntry;
use crate::db::extensions::{self, DeclaredHook, HookFilter, WebhookFields, observe};
use crate::routes::respond::{
    bad_request, db_unavailable, internal_error, not_found, not_implemented,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/extensions",
            get(list_extensions).post(register_extension),
        )
        .route("/api/v1/extensions/{id}", delete(delete_extension))
        .route(
            "/api/v1/extensions/hooks",
            get(list_hooks).post(create_hook),
        )
        .route("/api/v1/extensions/hooks/{id}", delete(delete_hook))
        .route("/api/v1/extensions/hooks/log", get(hook_log))
        .route("/api/v1/extensions/hooks/test", post(test_hook))
        .route(
            "/api/v1/extensions/webhooks",
            get(list_webhooks).post(create_webhook),
        )
        .route(
            "/api/v1/extensions/webhooks/{id}",
            put(update_webhook).delete(delete_webhook),
        )
        .route("/api/v1/extensions/config", get(config))
        .route("/api/v1/extensions/discover", post(discover))
}

const SEMANTICS: &[&str] = &["observe", "transform", "veto"];

fn check_hook(hook: &DeclaredHook) -> Result<(), String> {
    if hook.point.trim().is_empty() {
        return Err("a hook needs a hook point".into());
    }
    if !SEMANTICS.contains(&hook.semantics.as_str()) {
        return Err(format!(
            "semantics must be one of: {}",
            SEMANTICS.join(", ")
        ));
    }
    Ok(())
}

fn check_webhook(fields: &WebhookFields) -> Result<(), String> {
    if let Some(url) = &fields.url
        && !reqwest::Url::parse(url).is_ok_and(|u| matches!(u.scheme(), "http" | "https"))
    {
        return Err("url must be an http or https URL".into());
    }
    if fields.hook_points.as_ref().is_some_and(Vec::is_empty) {
        return Err("hookPoints must name at least one hook point".into());
    }
    Ok(())
}

/// Record what was registered or removed, and by whom.
fn audit(state: &AppState, auth: &Option<Extension<AuthContext>>, event: &str, metadata: Value) {
    let mut entry =
        NewAuditEntry::new(event, "info", &format!("Extension system: {event}")).metadata(metadata);
    if let Some(Extension(auth)) = auth {
        entry = entry.user(&auth.user_id);
    }
    state.audit_event(entry);
}

/// GET /api/v1/extensions — `{ extensions }`, by name.
async fn list_extensions(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::list_extensions(pool).await {
        Ok(rows) => Json(json!({ "extensions": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct RegisterExtensionRequest {
    id: Option<String>,
    #[serde(default)]
    name: String,
    version: Option<String>,
    #[serde(default)]
    hooks: Vec<DeclaredHook>,
}

/// POST /api/v1/extensions — `201 { extension }`; an existing id has its
/// manifest replaced.
async fn register_extension(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<RegisterExtensionRequest>,
) -> Response {
    if body.name.trim().is_empty() {
        return bad_request("name is required");
    }
    if let Err(message) = body.hooks.iter().try_for_each(check_hook) {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let id = body
        .id
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
    let version = body.version.as_deref().unwrap_or("1.0.0");
    match extensions::register_extension(pool, &id, &body.name, version, &body.hooks).await {
        Ok(row) => {
            let metadata = json!({
                "extensionId": row.id, "name": row.name, "version": row.version,
                "hookCount": body.hooks.len(),
            });
            audit(&state, &auth, "extension_registered", metadata);
            (StatusCode::CREATED, Json(json!({ "extension": row }))).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/extensions/{id} — 204, or 404.
async fn delete_extension(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::delete_extension(pool, &id).await {
        Ok(true) => {
            audit(
                &state,
                &auth,
                "extension_removed",
                json!({ "extensionId": id }),
            );
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => not_found("Extension"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/extensions/hooks — `{ hooks }`; `?extensionId=` and
/// `hookPoint` filter.
async fn list_hooks(State(state): State<AppState>, Query(filter): Query<HookFilter>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::list_hooks(pool, &filter).await {
        Ok(rows) => Json(json!({ "hooks": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateHookRequest {
    #[serde(default)]
    extension_id: String,
    #[serde(default)]
    hook_point: String,
    #[serde(default = "observe")]
    semantics: String,
    priority: Option<i32>,
}

/// POST /api/v1/extensions/hooks — `201 { hookId, hook }`.
async fn create_hook(
    State(state): State<AppState>,
    Json(body): Json<CreateHookRequest>,
) -> Response {
    let hook = DeclaredHook {
        point: body.hook_point,
        semantics: body.semantics,
        priority: body.priority,
    };
    if let Err(message) = check_hook(&hook) {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::create_hook(pool, &body.extension_id, &hook).await {
        Ok(row) => (
            StatusCode::CREATED,
            Json(json!({ "hookId": row.id, "hook": row })),
        )
            .into_response(),
        Err(sqlx::Error::Database(e)) if e.is_foreign_key_violation() => {
            bad_request("extensionId must name a registered extension")
        }
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/extensions/hooks/{id} — 204, or 404.
async fn delete_hook(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::delete_hook(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Hook"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/extensions/hooks/log — `{ entries }`: hook runs since the
/// start (TS kept them in memory), of which there are none.
async fn hook_log() -> Response {
    Json(json!({ "entries": [] })).into_response()
}

async fn test_hook() -> Response {
    not_implemented("This server does not run extension hooks or call their webhooks")
}

/// GET /api/v1/extensions/webhooks — `{ webhooks }`, without secrets.
async fn list_webhooks(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::list_webhooks(pool).await {
        Ok(rows) => Json(json!({ "webhooks": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/extensions/webhooks — `201 { webhook }`.
async fn create_webhook(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<WebhookFields>,
) -> Response {
    if body.url.is_none() || body.hook_points.is_none() {
        return bad_request("url and hookPoints are required");
    }
    if let Err(message) = check_webhook(&body) {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::create_webhook(pool, &body).await {
        Ok(row) => {
            let metadata =
                json!({ "webhookId": row.id, "url": row.url, "hookPoints": row.hook_points });
            audit(&state, &auth, "webhook_registered", metadata);
            (StatusCode::CREATED, Json(json!({ "webhook": row }))).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/extensions/webhooks/{id} — partial update; `{ webhook }`.
async fn update_webhook(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<WebhookFields>,
) -> Response {
    if let Err(message) = check_webhook(&body) {
        return bad_request(message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::update_webhook(pool, &id, &body).await {
        Ok(Some(row)) => Json(json!({ "webhook": row })).into_response(),
        Ok(None) => not_found("Webhook"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/extensions/webhooks/{id} — 204, or 404.
async fn delete_webhook(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match extensions::delete_webhook(pool, &id).await {
        Ok(true) => {
            audit(&state, &auth, "webhook_removed", json!({ "webhookId": id }));
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => not_found("Webhook"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/extensions/config — `{ config }`. The security policy's
/// `allowExtensions` is what opens the page; there is no engine to enable.
async fn config() -> Response {
    Json(json!({ "config": { "enabled": false } })).into_response()
}

async fn discover() -> Response {
    not_implemented("This server has no extension directory to search")
}
