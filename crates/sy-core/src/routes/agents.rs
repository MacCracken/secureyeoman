//! Agent routes — profiles and their skills, delegations and their settings.
//! Agents that work together are in [`super::agent_runs`].

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;

use super::respond::{db_unavailable, error, internal_error};
use crate::db::agents::{self, NewDelegation};
use crate::db::marketplace::CatalogItem;
use crate::db::security::policy_allows;
use crate::orchestration::delegation::{
    DEFAULT_MAX_DEPTH, DEFAULT_TIMEOUT_MS, MAX_CONCURRENT, MAX_TIMEOUT_MS, PolicyGatedDelegate,
    SLOTS, run_recorded,
};
use crate::orchestration::hoosh::HooshDelegate;
use crate::orchestration::running;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // ── Profiles ──
        .route("/api/v1/agents/profiles", get(list_profiles))
        .route("/api/v1/agents/profiles", post(create_profile))
        .route("/api/v1/agents/profiles/{id}", get(get_profile))
        .route("/api/v1/agents/profiles/{id}", put(update_profile))
        .route("/api/v1/agents/profiles/{id}", delete(delete_profile))
        .route(
            "/api/v1/agents/profiles/{id}/skills",
            get(list_profile_skills),
        )
        .route(
            "/api/v1/agents/profiles/{id}/skills",
            post(add_profile_skill),
        )
        .route(
            "/api/v1/agents/profiles/{profileId}/skills/{skillId}",
            delete(remove_profile_skill),
        )
        .route("/api/v1/agents/{id}", get(get_agent))
        // ── Config ──
        .route("/api/v1/agents/config", get(get_agent_config))
        .route("/api/v1/agents/config", patch(update_agent_config))
        // ── Delegations ──
        .route("/api/v1/agents/delegate", post(delegate_task))
        .route(
            "/api/v1/agents/delegations/active",
            get(list_active_delegations),
        )
        .route("/api/v1/agents/delegations", get(list_delegations))
        .route("/api/v1/agents/delegations/{id}", get(get_delegation))
        .route(
            "/api/v1/agents/delegations/{id}/cancel",
            post(cancel_delegation),
        )
        .route(
            "/api/v1/agents/delegations/{id}/messages",
            get(get_delegation_messages),
        )
        .merge(super::agent_runs::router())
}

async fn list_profiles(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match agents::list_profiles(pool).await {
        Ok(rows) => Json(serde_json::json!({"profiles": rows})).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateProfileRequest {
    name: String,
    #[serde(default)]
    description: String,
    system_prompt: String,
    #[serde(default = "default_tools")]
    allowed_tools: serde_json::Value,
    default_model: Option<String>,
    #[serde(default = "default_profile_budget")]
    max_token_budget: i32,
    #[serde(default = "default_type")]
    r#type: String,
}

fn default_tools() -> serde_json::Value {
    serde_json::json!([])
}
fn default_type() -> String {
    "llm".to_string()
}
fn default_profile_budget() -> i32 {
    50_000
}

/// Most tokens a profile or a delegation may be given (as in the TS gateway).
const MAX_AGENT_TOKEN_BUDGET: i32 = 500_000;

fn budget_error(budget: Option<i32>) -> Option<Response> {
    budget
        .is_some_and(|b| !(1..=MAX_AGENT_TOKEN_BUDGET).contains(&b))
        .then(|| {
            bad_request(format!(
                "maxTokenBudget must be between 1 and {MAX_AGENT_TOKEN_BUDGET}"
            ))
        })
}

/// A name that is taken and a profile that is still referred to are the
/// caller's conflicts, not server errors.
fn profile_write_error(e: sqlx::Error) -> Response {
    let code = e.as_database_error().and_then(|db| db.code());
    match code.as_deref() {
        Some("23505") => error(
            StatusCode::CONFLICT,
            "An agent profile with this name already exists",
        ),
        // PostgreSQL 18 has a code of its own for ON DELETE RESTRICT.
        Some("23503" | "23001") => error(
            StatusCode::CONFLICT,
            "The profile cannot be deleted: there are delegations to it on record",
        ),
        _ => internal_error(e),
    }
}

async fn create_profile(
    State(state): State<AppState>,
    Json(body): Json<CreateProfileRequest>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    if let Some(refused) = budget_error(Some(body.max_token_budget)) {
        return refused;
    }
    let id = uuid::Uuid::now_v7().to_string();
    match agents::create_profile(
        pool,
        &id,
        &body.name,
        &body.description,
        &body.system_prompt,
        &body.allowed_tools,
        body.default_model.as_deref(),
        body.max_token_budget,
        &body.r#type,
    )
    .await
    {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "profile": row })),
        )
            .into_response(),
        Err(e) => profile_write_error(e),
    }
}

async fn get_profile(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match agents::get_profile(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::to_value(row).unwrap()).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Profile not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn delete_profile(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match agents::delete_profile(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Profile not found or is builtin"})),
        )
            .into_response(),
        Err(e) => profile_write_error(e),
    }
}

async fn get_agent(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match agents::get_agent(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::to_value(row).unwrap()).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Agent not found"})),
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
struct DelegateTaskRequest {
    /// The agent profile, by id or name.
    profile: String,
    task: String,
    context: Option<String>,
    /// Defaults to, and is limited by, the profile's budget.
    max_token_budget: Option<i32>,
    #[serde(default = "default_max_depth")]
    max_depth: i32,
    /// Milliseconds.
    #[serde(default = "default_delegation_timeout_ms")]
    timeout: i32,
}

fn default_max_depth() -> i32 {
    DEFAULT_MAX_DEPTH
}
fn default_delegation_timeout_ms() -> i32 {
    DEFAULT_TIMEOUT_MS
}

/// POST /api/v1/agents/delegate — run a task with an agent profile and answer
/// `201` with how it went, a failure of the model included.
async fn delegate_task(
    State(state): State<AppState>,
    Json(body): Json<DelegateTaskRequest>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if body.task.is_empty() || body.task.chars().count() > 50_000 {
        return bad_request("task must be 1 to 50000 characters");
    }
    if body
        .context
        .as_ref()
        .is_some_and(|c| c.chars().count() > 100_000)
    {
        return bad_request("context must be at most 100000 characters");
    }
    if let Some(refused) = budget_error(body.max_token_budget) {
        return refused;
    }
    if !(1..=10).contains(&body.max_depth) {
        return bad_request("maxDepth must be between 1 and 10");
    }
    if !u32::try_from(body.timeout).is_ok_and(|ms| (1..=MAX_TIMEOUT_MS).contains(&ms)) {
        return bad_request(format!("timeout must be between 1 and {MAX_TIMEOUT_MS} ms"));
    }
    if !policy_allows(pool, "allowSubAgents").await {
        return (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({
                "error": "Sub-agent delegation is disabled by security policy",
            })),
        )
            .into_response();
    }
    let profile = match agents::find_profile(pool, &body.profile).await {
        Ok(Some(profile)) => profile,
        Ok(None) => return not_found(&format!("Agent profile not found: {}", body.profile)),
        Err(e) => return internal_error(e),
    };
    let Ok(slot) = SLOTS.try_acquire() else {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            format!("Maximum concurrent delegations ({MAX_CONCURRENT}) reached"),
        );
    };

    // In a task of its own: a client that stops waiting must not end it.
    let profile_name = profile.name.clone();
    let pool = pool.clone();
    let run = tokio::spawn(async move {
        let _slot = slot;
        let delegate = PolicyGatedDelegate::new(HooshDelegate::from_env(), pool.clone());
        let new = NewDelegation {
            profile_id: &profile.id,
            task: &body.task,
            context: body.context.as_deref(),
            max_depth: body.max_depth,
            token_budget: body.max_token_budget.map_or(profile.max_token_budget, |b| {
                b.min(profile.max_token_budget)
            }),
            timeout_ms: body.timeout,
            initiated_by: "user",
            correlation_id: None,
        };
        run_recorded(&delegate, &pool, &new).await
    });
    match run.await {
        Ok(Ok(Some(done))) => (
            StatusCode::CREATED,
            Json(serde_json::json!({
                "delegationId": done.id,
                "profile": profile_name,
                "status": done.status,
                "result": done.result,
                "error": done.error,
                "tokenUsage": {
                    "prompt": done.tokens_used_prompt,
                    "completion": done.tokens_used_completion,
                    "total": done.tokens_used_prompt + done.tokens_used_completion,
                },
                "durationMs": done
                    .completed_at
                    .zip(done.started_at)
                    .map_or(0, |(end, start)| (end - start).num_milliseconds()),
                "subDelegations": [],
            })),
        )
            .into_response(),
        Ok(Ok(None)) => not_found("Delegation not found"),
        Ok(Err(e)) => internal_error(e),
        Err(e) => {
            tracing::error!(error = %e, "a delegation was lost");
            error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
        }
    }
}

#[derive(Deserialize)]
struct ActiveDelegationQuery {
    #[serde(default = "default_limit")]
    limit: i64,
    #[serde(default)]
    offset: i64,
}

async fn list_active_delegations(
    State(state): State<AppState>,
    Query(q): Query<ActiveDelegationQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match agents::list_active_delegations(pool, q.limit.min(100), q.offset).await {
        Ok(rows) => {
            let total = rows.len();
            Json(serde_json::json!({"delegations": rows, "total": total})).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DelegationQuery {
    status: Option<String>,
    profile_id: Option<String>,
    #[serde(default = "default_limit")]
    limit: i64,
    #[serde(default)]
    offset: i64,
}

fn default_limit() -> i64 {
    20
}

async fn list_delegations(
    State(state): State<AppState>,
    Query(q): Query<DelegationQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match agents::list_delegations(
        pool,
        q.status.as_deref(),
        q.profile_id.as_deref(),
        q.limit.min(100),
        q.offset,
    )
    .await
    {
        Ok((rows, total)) => {
            Json(serde_json::json!({"delegations": rows, "total": total})).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn get_delegation(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match agents::delegation_tree(pool, &id).await {
        // The delegation itself comes first.
        Ok(tree) if !tree.is_empty() => {
            Json(serde_json::json!({ "delegation": tree[0], "tree": tree })).into_response()
        }
        Ok(_) => not_found("Delegation not found"),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn cancel_delegation(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match agents::cancel_delegation(pool, &id).await {
        Ok(true) => {
            running::stop(pool, &id).await;
            StatusCode::NO_CONTENT.into_response()
        }
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Delegation not found or not running"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

// ── Missing agent routes ────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateProfileRequest {
    name: Option<String>,
    description: Option<String>,
    system_prompt: Option<String>,
    allowed_tools: Option<serde_json::Value>,
    #[serde(default, deserialize_with = "crate::db::explicit_null")]
    default_model: Option<Option<String>>,
    max_token_budget: Option<i32>,
}

async fn update_profile(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateProfileRequest>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Some(refused) = budget_error(body.max_token_budget) {
        return refused;
    }
    match agents::update_profile(
        pool,
        &id,
        body.name.as_deref(),
        body.description.as_deref(),
        body.system_prompt.as_deref(),
        body.allowed_tools.as_ref(),
        body.default_model.as_ref().map(Option::as_deref),
        body.max_token_budget,
    )
    .await
    {
        Ok(Some(row)) => Json(serde_json::json!({ "profile": row })).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Profile not found or is builtin"})),
        )
            .into_response(),
        Err(e) => profile_write_error(e),
    }
}

/// GET /api/v1/agents/delegations/{id}/messages — `{ messages }`.
async fn get_delegation_messages(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_delegation_messages(pool, &id).await {
        Ok(messages) => Json(serde_json::json!({ "messages": messages })).into_response(),
        Err(e) => internal_error(e),
    }
}

// ── Config ──────────────────────────────────────────────────────────────────

/// `{ config, allowedBySecurityPolicy }`. What allows delegations is the
/// security policy; `config.enabled` is the choice the dashboard keeps, as in
/// the TS gateway. The rest is what this server keeps to.
async fn config_response(pool: &sqlx::PgPool) -> Response {
    let enabled = match agents::delegation_enabled(pool).await {
        Ok(enabled) => enabled,
        Err(e) => return internal_error(e),
    };
    Json(serde_json::json!({
        "config": {
            "enabled": enabled,
            "maxDepth": DEFAULT_MAX_DEPTH,
            "defaultTimeout": DEFAULT_TIMEOUT_MS,
            "maxConcurrent": MAX_CONCURRENT,
            "tokenBudget": {
                "default": default_profile_budget(),
                "max": MAX_AGENT_TOKEN_BUDGET,
            },
        },
        "allowedBySecurityPolicy": policy_allows(pool, "allowSubAgents").await,
    }))
    .into_response()
}

/// GET /api/v1/agents/config
async fn get_agent_config(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    config_response(pool).await
}

#[derive(Deserialize)]
struct UpdateConfigRequest {
    enabled: Option<bool>,
}

/// PATCH /api/v1/agents/config — `{ enabled? }`; answers as GET does.
async fn update_agent_config(
    State(state): State<AppState>,
    Json(body): Json<UpdateConfigRequest>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Some(enabled) = body.enabled
        && let Err(e) = agents::set_delegation_enabled(pool, enabled).await
    {
        return internal_error(e);
    }
    config_response(pool).await
}

// ── Profile Skills Handlers ─────────────────────────────────────────────────

/// GET /api/v1/agents/profiles/{id}/skills — `{ skills }`, as catalog items.
async fn list_profile_skills(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_profile(pool, &id).await {
        Ok(Some(_)) => {}
        Ok(None) => return not_found("Profile not found"),
        Err(e) => return internal_error(e),
    }
    match agents::profile_skills(pool, &id).await {
        Ok(rows) => {
            let skills: Vec<CatalogItem> = rows.into_iter().map(CatalogItem::from).collect();
            Json(serde_json::json!({ "skills": skills })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AddSkillRequest {
    skill_id: String,
}

/// POST /api/v1/agents/profiles/{id}/skills — `201 { skill }`.
async fn add_profile_skill(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<AddSkillRequest>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_profile(pool, &id).await {
        Ok(Some(_)) => {}
        Ok(None) => return not_found("Profile not found"),
        Err(e) => return internal_error(e),
    }
    let skill = match crate::db::marketplace::get_skill(pool, &body.skill_id).await {
        Ok(Some(row)) => CatalogItem::from(row),
        Ok(None) => return not_found("Skill not found"),
        Err(e) => return internal_error(e),
    };
    match agents::add_profile_skill(pool, &id, &body.skill_id).await {
        Ok(()) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "skill": skill })),
        )
            .into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct ProfileSkillPath {
    #[serde(rename = "profileId")]
    profile_id: String,
    #[serde(rename = "skillId")]
    skill_id: String,
}

async fn remove_profile_skill(
    State(state): State<AppState>,
    Path(p): Path<ProfileSkillPath>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match agents::remove_profile_skill(pool, &p.profile_id, &p.skill_id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Skill not found on profile"),
        Err(e) => internal_error(e),
    }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

fn bad_request(message: impl Into<String>) -> Response {
    error(StatusCode::BAD_REQUEST, message.into())
}

fn not_found(message: &str) -> Response {
    error(StatusCode::NOT_FOUND, message)
}
