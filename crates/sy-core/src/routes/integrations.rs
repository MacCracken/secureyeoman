//! Integration routes — connected services CRUD, platform/plugin management and
//! sending messages through the connected services.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{delete, get, post, put};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::integrations::{self, IntegrationRow};
use crate::integrations::access::{self, AccessMode, Account};
use crate::integrations::message::Message;
use crate::integrations::upstream::{Refusal, missing, refuse};
use crate::privacy::redact::redacted;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // Core CRUD
        .route("/api/v1/integrations", get(list_integrations))
        .route("/api/v1/integrations", post(create_integration))
        .route("/api/v1/integrations/{id}", delete(delete_integration))
        .route(
            "/api/v1/integrations/{id}",
            get(get_integration).put(update_integration),
        )
        .route("/api/v1/integrations/{id}/status", put(update_status))
        .route("/api/v1/integrations/{id}/start", post(start_integration))
        .route("/api/v1/integrations/{id}/stop", post(stop_integration))
        .route("/api/v1/integrations/{id}/test", post(test_integration))
        // Platforms
        .route("/api/v1/integrations/platforms", get(list_platforms))
        .route(
            "/api/v1/integrations/platforms/{name}/install",
            post(install_platform),
        )
        .route(
            "/api/v1/integrations/platforms/{name}",
            delete(uninstall_platform),
        )
        // Plugins
        .route(
            "/api/v1/integrations/plugins",
            get(list_plugins).post(register_plugin),
        )
        // Messages
        .route("/api/v1/integrations/{id}/messages", post(send_through))
        .route("/api/v1/integrations/message", post(route_message))
        .route(
            "/api/v1/integrations/message/batch",
            post(route_message_batch),
        )
}

// ---------------------------------------------------------------------------
// Core CRUD
// ---------------------------------------------------------------------------

fn database(state: &AppState) -> Result<&sqlx::PgPool, Refusal> {
    state
        .db()
        .ok_or_else(|| refuse(StatusCode::SERVICE_UNAVAILABLE, "Database not available"))
}

fn database_error(e: sqlx::Error) -> Refusal {
    refuse(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())
}

async fn stored(pool: &sqlx::PgPool, id: &str) -> Result<IntegrationRow, Refusal> {
    integrations::get_integration(pool, id)
        .await
        .map_err(database_error)?
        .ok_or_else(not_found)
}

fn not_found() -> Refusal {
    refuse(StatusCode::NOT_FOUND, "Integration not found")
}

/// Whether the integration is in use: enabled, and its credentials worked when
/// it was started.
fn is_running(row: &IntegrationRow) -> bool {
    row.enabled && row.status == "connected"
}

#[derive(Deserialize)]
struct ListFilter {
    platform: Option<String>,
    enabled: Option<bool>,
}

async fn list_integrations(
    State(state): State<AppState>,
    Query(filter): Query<ListFilter>,
) -> Result<Json<serde_json::Value>, Refusal> {
    let rows = integrations::list_integrations(
        database(&state)?,
        filter.platform.as_deref(),
        filter.enabled,
    )
    .await
    .map_err(database_error)?;
    let running = rows.iter().filter(|row| is_running(row)).count();
    Ok(Json(serde_json::json!({
        "total": rows.len(),
        "running": running,
        "integrations": rows,
    })))
}

async fn get_integration(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Refusal> {
    let row = stored(database(&state)?, &id).await?;
    let running = is_running(&row);
    Ok(Json(serde_json::json!({
        "integration": row,
        "running": running,
        "healthy": running,
    })))
}

#[derive(Deserialize)]
struct UpdateStatusRequest {
    enabled: bool,
    /// Left as it is when not given.
    status: Option<String>,
}

async fn update_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateStatusRequest>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match integrations::update_integration_status(pool, &id, body.enabled, body.status.as_deref())
        .await
    {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Integration not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateIntegrationRequest {
    #[serde(default)]
    platform: String,
    #[serde(default)]
    display_name: String,
    #[serde(default)]
    enabled: bool,
    #[serde(default = "empty_obj")]
    config: serde_json::Value,
}

fn empty_obj() -> serde_json::Value {
    serde_json::json!({})
}

async fn create_integration(
    State(state): State<AppState>,
    Json(body): Json<CreateIntegrationRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), Refusal> {
    if body.platform.is_empty() || body.display_name.is_empty() {
        return Err(missing("platform, displayName"));
    }
    let id = uuid::Uuid::now_v7().to_string();
    let row = integrations::create_integration(
        database(&state)?,
        &id,
        &body.platform,
        &body.display_name,
        body.enabled,
        &body.config,
    )
    .await
    .map_err(database_error)?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({ "integration": row })),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateIntegrationRequest {
    display_name: Option<String>,
    enabled: Option<bool>,
    config: Option<serde_json::Value>,
}

/// Change the fields given. `config` replaces the stored one as a whole; a
/// client sends back what it read, so credentials it was only shown masked
/// keep their stored value.
async fn update_integration(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(mut body): Json<UpdateIntegrationRequest>,
) -> Result<Json<serde_json::Value>, Refusal> {
    let pool = database(&state)?;
    if let Some(config) = body.config.as_mut() {
        let row = stored(pool, &id).await?;
        let restored = restore_masked(config, &row.config, &redacted(&row.config));
        // Whoever may edit an integration may not read its credentials, and
        // could by having them sent to a server of their own.
        if restored && config.get("instanceUrl") != row.config.get("instanceUrl") {
            return Err(refuse(
                StatusCode::BAD_REQUEST,
                "Changing instanceUrl needs the credentials entered again",
            ));
        }
    }
    let row = integrations::update_integration(
        pool,
        &id,
        body.display_name.as_deref().filter(|name| !name.is_empty()),
        body.enabled,
        body.config.as_ref(),
    )
    .await
    .map_err(database_error)?
    .ok_or_else(not_found)?;
    Ok(Json(serde_json::json!({ "integration": row })))
}

/// Put back the stored value wherever `new` holds the mask a response showed
/// in its place, and say whether there was one.
fn restore_masked(
    new: &mut serde_json::Value,
    stored: &serde_json::Value,
    masked: &serde_json::Value,
) -> bool {
    use serde_json::Value;
    if new == masked {
        *new = stored.clone();
        return stored != masked;
    }
    let mut restored = false;
    if let (Value::Object(new), Value::Object(stored), Value::Object(masked)) =
        (new, stored, masked)
    {
        for (key, value) in new {
            if let (Some(stored), Some(masked)) = (stored.get(key), masked.get(key)) {
                restored |= restore_masked(value, stored, masked);
            }
        }
    }
    restored
}

/// Make one call to the integration's API with its credentials.
async fn check(row: IntegrationRow) -> Result<(), Refusal> {
    let account = Account {
        id: row.id,
        config: row.config,
        mode: AccessMode::Suggest,
        listed: false,
    };
    use crate::routes::{github, gmail, google_calendar, jira, linear, notion, todoist, twitter};
    match row.platform.as_str() {
        "github" => github::check(&account).await,
        "gmail" => gmail::check(&account).await,
        "googlecalendar" => google_calendar::check(&account).await,
        "jira" => jira::check(&account).await,
        "linear" => linear::check(&account).await,
        "notion" => notion::check(&account).await,
        "todoist" => todoist::check(&account).await,
        "twitter" => twitter::check(&account).await,
        platform => Err(refuse(
            StatusCode::NOT_IMPLEMENTED,
            format!("This server cannot connect to {platform} yet"),
        )),
    }
}

/// Put an integration to use: enable it and see that its credentials work.
/// Nothing runs in the background; the integration's routes call the API with
/// these credentials.
async fn start_integration(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Refusal> {
    let pool = database(&state)?;
    let row = stored(pool, &id).await?;
    let was_enabled = row.enabled;
    let outcome = match check(row).await {
        Err(refusal @ (StatusCode::NOT_IMPLEMENTED, _)) => return Err(refusal),
        outcome => outcome,
    };
    let (status, error) = match &outcome {
        Ok(()) => ("connected", None),
        Err((_, Json(body))) => ("error", body["error"].as_str()),
    };
    let enabled = was_enabled || outcome.is_ok();
    integrations::set_connection(pool, &id, enabled, status, error)
        .await
        .map_err(database_error)?;
    match outcome {
        Ok(()) => Ok(Json(serde_json::json!({
            "message": "Integration started: its credentials were accepted",
        }))),
        // The provider's own status is about its credentials, not the caller's.
        Err((_, body)) => Err((StatusCode::BAD_REQUEST, body)),
    }
}

/// Take an integration out of use: its credentials serve no request until it
/// is started again.
async fn stop_integration(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Refusal> {
    if !integrations::set_connection(database(&state)?, &id, false, "disconnected", None)
        .await
        .map_err(database_error)?
    {
        return Err(not_found());
    }
    Ok(Json(
        serde_json::json!({ "message": "Integration stopped" }),
    ))
}

/// See whether the integration's credentials work, changing nothing.
async fn test_integration(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>, Refusal> {
    match check(stored(database(&state)?, &id).await?).await {
        Ok(()) => Ok(Json(serde_json::json!({
            "ok": true,
            "message": "The credentials were accepted",
        }))),
        Err(refusal @ (StatusCode::NOT_IMPLEMENTED, _)) => Err(refusal),
        Err((_, Json(body))) => Ok(Json(serde_json::json!({
            "ok": false,
            "message": body["error"],
        }))),
    }
}

async fn delete_integration(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match integrations::delete_integration(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Integration not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

// ---------------------------------------------------------------------------
// Platforms
// ---------------------------------------------------------------------------

/// The platforms this server has routes for, by the ids the dashboard and the
/// stored integrations use. The dashboard offers to connect these and marks
/// the rest of its catalogue as coming.
const PLATFORMS: &[&str] = &[
    "github",
    "gmail",
    "googlecalendar",
    "jira",
    "linear",
    "notion",
    "todoist",
    "twitter",
];

async fn list_platforms() -> Json<serde_json::Value> {
    Json(serde_json::json!({ "platforms": PLATFORMS }))
}

async fn install_platform(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let id = uuid::Uuid::now_v7().to_string();
    match integrations::create_integration(pool, &id, &name, &name, false, &empty_obj()).await {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::to_value(row).unwrap()),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn uninstall_platform(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    // Delete all integrations for this platform
    match sqlx::query("DELETE FROM integration.integrations WHERE platform = $1")
        .bind(&name)
        .execute(pool)
        .await
    {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

// ---------------------------------------------------------------------------
// Plugins
// ---------------------------------------------------------------------------

async fn list_plugins(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    // Plugins are integrations with platform prefix "plugin:"
    match sqlx::query_as::<_, IntegrationRow>(
        "SELECT * FROM integration.integrations WHERE platform LIKE 'plugin:%' ORDER BY display_name ASC",
    )
    .fetch_all(pool)
    .await
    {
        Ok(rows) => Json(serde_json::to_value(rows).unwrap()).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RegisterPluginRequest {
    name: String,
    display_name: String,
    #[serde(default = "empty_obj")]
    config: serde_json::Value,
}

async fn register_plugin(
    State(state): State<AppState>,
    Json(body): Json<RegisterPluginRequest>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let id = uuid::Uuid::now_v7().to_string();
    let platform = format!("plugin:{}", body.name);
    match integrations::create_integration(
        pool,
        &id,
        &platform,
        &body.display_name,
        false,
        &body.config,
    )
    .await
    {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::to_value(row).unwrap()),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/// A message that was sent.
pub(super) struct Sent {
    integration_id: String,
    /// The id the platform gave it.
    platform_message_id: String,
}

/// Send a message through an integration of `platform`, the one with this id
/// if there is one: refused when the platform has no adapter here (501), the
/// integration is not in use, or its access mode does not allow it.
pub(super) async fn send_message(
    state: &AppState,
    platform: &str,
    id: Option<&str>,
    message: &Message<'_>,
) -> Result<Sent, Refusal> {
    let unsupported = || {
        refuse(
            StatusCode::NOT_IMPLEMENTED,
            format!("This server cannot send messages to {platform} yet"),
        )
    };
    if !PLATFORMS.contains(&platform) {
        return Err(unsupported());
    }
    if message.text.trim().is_empty() {
        return Err(missing("text"));
    }
    let account = access::account_for_sending(state, platform, id).await?;
    use crate::routes::{github, gmail, google_calendar, jira, linear, notion, todoist, twitter};
    let sent = match platform {
        "github" => github::send(&account, message).await,
        "gmail" => gmail::send(&account, message).await,
        "googlecalendar" => google_calendar::send(&account, message).await,
        "jira" => jira::send(&account, message).await,
        "linear" => linear::send(&account, message).await,
        "notion" => notion::send(&account, message).await,
        "todoist" => todoist::send(&account, message).await,
        "twitter" => twitter::send(&account, message).await,
        _ => Err(unsupported()),
    };
    let platform_message_id = sent.map_err(|(status, body)| match status {
        // The integration's credentials are refused, not the caller's.
        StatusCode::UNAUTHORIZED => (StatusCode::BAD_GATEWAY, body),
        _ => (status, body),
    })?;
    // It is out: failing to put it on record does not undo that.
    if let Some(pool) = state.db()
        && let Err(e) = integrations::record_sent(
            pool,
            &account.id,
            message.chat_id,
            message.text,
            message.metadata,
            &platform_message_id,
        )
        .await
    {
        tracing::warn!(platform, error = %e, "sent message not recorded");
    }
    Ok(Sent {
        integration_id: account.id,
        platform_message_id,
    })
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SendRequest {
    #[serde(default)]
    chat_id: String,
    #[serde(default)]
    text: String,
    #[serde(default = "empty_obj")]
    metadata: serde_json::Value,
}

/// POST /api/v1/integrations/{id}/messages — send a text through the
/// integration; 201 `{ platformMessageId }`.
async fn send_through(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<SendRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), Refusal> {
    let row = stored(database(&state)?, &id).await?;
    let message = Message {
        chat_id: &body.chat_id,
        text: &body.text,
        metadata: &body.metadata,
    };
    let sent = send_message(&state, &row.platform, Some(&id), &message).await?;
    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({ "platformMessageId": sent.platform_message_id })),
    ))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RouteMessageRequest {
    platform: String,
    #[serde(default)]
    channel_id: Option<String>,
    content: String,
    #[serde(default = "empty_obj")]
    metadata: serde_json::Value,
}

/// Send a message to a platform through the account a request to it uses.
async fn route(
    state: &AppState,
    message: &RouteMessageRequest,
) -> Result<serde_json::Value, Refusal> {
    let text = Message {
        chat_id: message.channel_id.as_deref().unwrap_or_default(),
        text: &message.content,
        metadata: &message.metadata,
    };
    let sent = send_message(state, &message.platform, None, &text).await?;
    Ok(serde_json::json!({
        "status": "sent",
        "platform": message.platform,
        "channelId": message.channel_id,
        "integrationId": sent.integration_id,
        "platformMessageId": sent.platform_message_id,
    }))
}

/// POST /api/v1/integrations/message — 201 `{ status: "sent", platform,
/// channelId, integrationId, platformMessageId }`.
async fn route_message(
    State(state): State<AppState>,
    Json(body): Json<RouteMessageRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), Refusal> {
    let sent = route(&state, &body).await?;
    Ok((StatusCode::CREATED, Json(sent)))
}

#[derive(Deserialize)]
struct RouteBatchRequest {
    messages: Vec<RouteMessageRequest>,
}

/// Most messages of one batch; they are sent one after the other.
const MAX_BATCH: usize = 100;

/// POST /api/v1/integrations/message/batch — `{ results, total, sent }`, a
/// result being what `/message` answers or `{ status: "failed", platform,
/// channelId, code, error }`. 201 when all were sent, else 207.
async fn route_message_batch(
    State(state): State<AppState>,
    Json(body): Json<RouteBatchRequest>,
) -> Result<(StatusCode, Json<serde_json::Value>), Refusal> {
    if body.messages.is_empty() {
        return Err(missing("messages"));
    }
    if body.messages.len() > MAX_BATCH {
        return Err(refuse(
            StatusCode::BAD_REQUEST,
            format!("At most {MAX_BATCH} messages at once"),
        ));
    }
    let mut results = Vec::with_capacity(body.messages.len());
    let mut sent = 0;
    for message in &body.messages {
        results.push(match route(&state, message).await {
            Ok(result) => {
                sent += 1;
                result
            }
            Err((status, Json(reason))) => serde_json::json!({
                "status": "failed",
                "platform": message.platform,
                "channelId": message.channel_id,
                "code": status.as_u16(),
                "error": reason["error"],
            }),
        });
    }
    let status = if sent == results.len() {
        StatusCode::CREATED
    } else {
        StatusCode::MULTI_STATUS
    };
    let total = results.len();
    Ok((
        status,
        Json(serde_json::json!({ "results": results, "total": total, "sent": sent })),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_config_sent_back_masked_keeps_the_stored_credentials() {
        let stored = json!({
            "accessToken": "ya29.real",
            "enableSend": false,
            "provider": {"clientSecret": "real", "redirectUri": "https://a.example/cb"},
            "note": "postgres://user:hunter2@db/x",
        });
        let masked = redacted(&stored);
        assert_eq!(masked["accessToken"], "[REDACTED]");
        let mut edited = masked.clone();
        edited["enableSend"] = json!(true);
        edited["provider"]["redirectUri"] = json!("https://b.example/cb");
        assert!(restore_masked(&mut edited, &stored, &masked));
        assert_eq!(
            edited,
            json!({
                "accessToken": "ya29.real",
                "enableSend": true,
                "provider": {"clientSecret": "real", "redirectUri": "https://b.example/cb"},
                "note": "postgres://user:hunter2@db/x",
            })
        );

        // A new credential replaces the stored one, a key left out is gone.
        let mut replaced = json!({"accessToken": "ya29.new", "enableSend": false});
        assert!(!restore_masked(&mut replaced, &stored, &masked));
        assert_eq!(
            replaced,
            json!({"accessToken": "ya29.new", "enableSend": false})
        );
    }
}
