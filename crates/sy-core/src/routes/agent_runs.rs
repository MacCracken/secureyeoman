//! Agents that work together — swarms, councils and teams, and their runs.
//!
//! A run is put on record and executed in the background; clients poll it.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::PgPool;

use super::Page;
use super::respond::{db_unavailable, error, internal_error};
use crate::db::agents::{self, CouncilTemplateChanges, NewCouncilTemplate};
use crate::db::{runs, security};
use crate::orchestration::council::{self, CouncilExecutor, CouncilMember};
use crate::orchestration::delegation::PolicyGatedDelegate;
use crate::orchestration::hoosh::HooshDelegate;
use crate::orchestration::running;
use crate::orchestration::swarm::{SwarmExecutor, SwarmRole};
use crate::orchestration::team::{TeamExecutor, TeamMember};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // ── Swarms ──
        .route(
            "/api/v1/agents/swarms/templates",
            get(list_swarm_templates).post(create_swarm_template),
        )
        .route(
            "/api/v1/agents/swarms/templates/import",
            post(import_swarm_template),
        )
        .route(
            "/api/v1/agents/swarms/templates/{id}",
            get(get_swarm_template)
                .patch(update_swarm_template)
                .delete(delete_swarm_template),
        )
        .route(
            "/api/v1/agents/swarms/templates/{id}/export",
            get(export_swarm_template),
        )
        .route(
            "/api/v1/agents/swarms",
            get(list_swarm_runs).post(execute_swarm),
        )
        .route("/api/v1/agents/swarms/{id}", get(get_swarm_run))
        .route("/api/v1/agents/swarms/{id}/cancel", post(cancel_swarm))
        // ── Councils ──
        .route("/api/v1/agents/councils/catalog", get(get_council_catalog))
        .route(
            "/api/v1/agents/councils/catalog/{name}/install",
            post(install_council_from_catalog),
        )
        .route(
            "/api/v1/agents/councils/templates",
            get(list_council_templates).post(create_council_template),
        )
        .route(
            "/api/v1/agents/councils/templates/{id}",
            get(get_council_template)
                .put(update_council_template)
                .delete(delete_council_template),
        )
        .route("/api/v1/agents/councils", post(convene_council))
        .route("/api/v1/agents/councils/runs", get(list_council_runs))
        .route("/api/v1/agents/councils/runs/{id}", get(get_council_run))
        .route(
            "/api/v1/agents/councils/runs/{id}/cancel",
            post(cancel_council_run),
        )
        // ── Teams ──
        .route("/api/v1/agents/teams", get(list_teams).post(create_team))
        .route("/api/v1/agents/teams/runs/{runId}", get(get_team_run))
        .route(
            "/api/v1/agents/teams/{id}",
            get(get_team).put(update_team).delete(delete_team),
        )
        .route("/api/v1/agents/teams/{id}/run", post(run_team))
        .route("/api/v1/agents/teams/{id}/runs", get(list_team_runs))
}

// ── Shared by all three ─────────────────────────────────────────────────────

fn bad_request(message: &str) -> Response {
    error(StatusCode::BAD_REQUEST, message)
}

fn not_found(what: &str) -> Response {
    error(StatusCode::NOT_FOUND, format!("{what} not found"))
}

fn builtin(action: &str, what: &str) -> Response {
    error(
        StatusCode::FORBIDDEN,
        format!("Cannot {action} built-in {what}"),
    )
}

/// Template names are unique: a clash is the caller's conflict, not a server
/// error.
fn write_error(e: sqlx::Error, name: &str) -> Response {
    match &e {
        sqlx::Error::Database(db) if db.is_unique_violation() => error(
            StatusCode::CONFLICT,
            format!("A template named \"{name}\" already exists"),
        ),
        _ => internal_error(e),
    }
}

/// The limits of the TS schemas, in characters.
fn length(what: &str, value: &str, min: usize, max: usize) -> Result<(), String> {
    if (min..=max).contains(&value.chars().count()) {
        Ok(())
    } else {
        Err(format!("{what} must be {min} to {max} characters"))
    }
}

/// `length` of a field that may be left out.
fn optional_length(what: &str, value: Option<&str>, min: usize, max: usize) -> Result<(), String> {
    value.map_or(Ok(()), |value| length(what, value, min, max))
}

/// What a run is asked to do. The budget is divided among its agents, so it
/// also bounds what they are asked for.
fn check_run(
    what: &str,
    task: &str,
    context: Option<&str>,
    token_budget: i32,
) -> Result<(), String> {
    const MAX_TOKEN_BUDGET: i32 = 2_000_000;

    length(what, task, 1, 50_000)?;
    optional_length("context", context, 0, 100_000)?;
    if !(1..=MAX_TOKEN_BUDGET).contains(&token_budget) {
        return Err(format!(
            "tokenBudget must be between 1 and {MAX_TOKEN_BUDGET}"
        ));
    }
    Ok(())
}

/// Refuse a run the security policy would not let any agent work on.
async fn refused_by_policy(pool: &PgPool, flags: &[&str]) -> Option<Response> {
    for flag in flags {
        if !security::policy_allows(pool, flag).await {
            return Some(error(
                StatusCode::FORBIDDEN,
                format!("Disabled by security policy ({flag})"),
            ));
        }
    }
    None
}

fn delegate(pool: &PgPool) -> PolicyGatedDelegate<HooshDelegate> {
    PolicyGatedDelegate::new(HooshDelegate::from_env(), pool.clone())
}

/// Stop the agents of a run that is on record as cancelled.
async fn stop_run(pool: &PgPool, id: &str) -> Response {
    running::stop(pool, id).await;
    match runs::end_open_calls(pool, id, None).await {
        Ok(()) => Json(json!({ "success": true })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// Stop the runs that went with the template or team they are of.
async fn deleted(pool: &PgPool, active_runs: &[String]) -> Response {
    for run in active_runs {
        running::stop(pool, run).await;
    }
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
struct RunFilter {
    status: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

impl RunFilter {
    fn page(&self) -> Page {
        Page {
            limit: self.limit,
            offset: self.offset,
        }
    }
}

fn no_profile_if_empty(profile: Option<String>) -> Option<String> {
    profile.filter(|p| !p.is_empty())
}

// ── Swarm templates ─────────────────────────────────────────────────────────

/// GET /api/v1/agents/swarms/templates — `{ templates, total }`.
async fn list_swarm_templates(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::list_swarm_templates(pool, page.limit(50), page.offset()).await {
        Ok((templates, total)) => {
            Json(json!({ "templates": templates, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agents/swarms/templates/{id} — `{ template }`.
async fn get_swarm_template(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_swarm_template(pool, &id).await {
        Ok(Some(template)) => Json(json!({ "template": template })).into_response(),
        Ok(None) => not_found("Template"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwarmTemplateBody {
    #[serde(default)]
    name: String,
    #[serde(default)]
    description: String,
    strategy: Option<String>,
    #[serde(default)]
    roles: Vec<SwarmRole>,
    coordinator_profile: Option<String>,
}

fn check_strategy(strategy: &str) -> Result<(), String> {
    if ["sequential", "parallel", "dynamic"].contains(&strategy) {
        Ok(())
    } else {
        Err("strategy must be sequential, parallel or dynamic".into())
    }
}

fn check_roles(roles: &[SwarmRole]) -> Result<(), String> {
    for role in roles {
        length("roles[].role", &role.role, 1, 64)?;
        length("roles[].profileName", &role.profile_name, 1, 64)?;
        length("roles[].description", &role.description, 0, 500)?;
    }
    Ok(())
}

/// Store a template; `default_strategy` is for one that names none.
async fn store_swarm_template(
    pool: &PgPool,
    body: SwarmTemplateBody,
    default_strategy: &str,
) -> Result<agents::SwarmTemplateRow, Response> {
    let strategy = body.strategy.as_deref().unwrap_or(default_strategy);
    length("name", &body.name, 1, 128)
        .and_then(|()| length("description", &body.description, 0, 500))
        .and_then(|()| check_strategy(strategy))
        .and_then(|()| check_roles(&body.roles))
        .map_err(|message| bad_request(&message))?;
    agents::create_swarm_template(
        pool,
        &body.name,
        &body.description,
        strategy,
        &json!(body.roles),
        no_profile_if_empty(body.coordinator_profile).as_deref(),
    )
    .await
    .map_err(|e| write_error(e, &body.name))
}

/// POST /api/v1/agents/swarms/templates — `201 { template }`.
async fn create_swarm_template(
    State(state): State<AppState>,
    Json(body): Json<SwarmTemplateBody>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match store_swarm_template(pool, body, "parallel").await {
        Ok(template) => {
            (StatusCode::CREATED, Json(json!({ "template": template }))).into_response()
        }
        Err(refused) => refused,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SwarmTemplatePatch {
    name: Option<String>,
    description: Option<String>,
    strategy: Option<String>,
    roles: Option<Vec<SwarmRole>>,
    #[serde(default, deserialize_with = "crate::db::explicit_null")]
    coordinator_profile: Option<Option<String>>,
}

/// PATCH /api/v1/agents/swarms/templates/{id} — `{ template }`.
async fn update_swarm_template(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<SwarmTemplatePatch>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Err(message) = optional_length("name", body.name.as_deref(), 1, 128)
        .and_then(|()| optional_length("description", body.description.as_deref(), 0, 500))
        .and_then(|()| body.strategy.as_deref().map_or(Ok(()), check_strategy))
        .and_then(|()| body.roles.as_deref().map_or(Ok(()), check_roles))
    {
        return bad_request(&message);
    }
    match agents::get_swarm_template(pool, &id).await {
        Ok(Some(template)) if template.is_builtin => return builtin("edit", "templates"),
        Ok(Some(_)) => {}
        Ok(None) => return not_found("Template"),
        Err(e) => return internal_error(e),
    }
    let coordinator_profile = body.coordinator_profile.map(no_profile_if_empty);
    match agents::update_swarm_template(
        pool,
        &id,
        body.name.as_deref(),
        body.description.as_deref(),
        body.strategy.as_deref(),
        body.roles.map(|roles| json!(roles)).as_ref(),
        coordinator_profile.as_ref().map(Option::as_deref),
    )
    .await
    {
        Ok(Some(template)) => Json(json!({ "template": template })).into_response(),
        Ok(None) => not_found("Template"),
        Err(e) => write_error(e, body.name.as_deref().unwrap_or_default()),
    }
}

/// DELETE /api/v1/agents/swarms/templates/{id} — 204; its runs go with it.
async fn delete_swarm_template(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_swarm_template(pool, &id).await {
        Ok(Some(template)) if template.is_builtin => return builtin("delete", "templates"),
        Ok(_) => {}
        Err(e) => return internal_error(e),
    }
    match agents::delete_swarm_template(pool, &id).await {
        Ok(Some(active)) => deleted(pool, &active).await,
        Ok(None) => not_found("Template"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agents/swarms/templates/{id}/export —
/// `{ exportedAt, requires: { profileRoles }, template }`.
async fn export_swarm_template(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_swarm_template(pool, &id).await {
        Ok(Some(template)) => {
            let profiles: Vec<_> = template
                .roles
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|role| role.get("profileName"))
                .collect();
            Json(json!({
                "exportedAt": chrono::Utc::now().timestamp_millis(),
                "requires": { "profileRoles": profiles },
                "template": template,
            }))
            .into_response()
        }
        Ok(None) => not_found("Template"),
        Err(e) => internal_error(e),
    }
}

/// What an export wraps around its template does not matter here.
#[derive(Deserialize)]
struct SwarmImport {
    template: SwarmExport,
}

#[derive(Deserialize)]
struct SwarmExport {
    template: SwarmTemplateBody,
}

/// POST /api/v1/agents/swarms/templates/import — `{ template: <export> }`;
/// `201 { template, compatibility: { compatible, gaps: { profileRoles? } } }`,
/// where the gaps are the profiles this server does not have.
async fn import_swarm_template(
    State(state): State<AppState>,
    Json(body): Json<SwarmImport>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let body = body.template.template;
    if body.roles.is_empty() {
        return bad_request("Invalid export: template.roles must be a non-empty array");
    }
    let mut missing: Vec<String> = Vec::new();
    for name in body
        .roles
        .iter()
        .map(|role| &role.profile_name)
        .chain(&body.coordinator_profile)
    {
        match agents::find_profile(pool, name).await {
            Ok(None) if !name.is_empty() && !missing.contains(name) => missing.push(name.clone()),
            Ok(_) => {}
            Err(e) => return internal_error(e),
        }
    }
    let gaps = if missing.is_empty() {
        json!({})
    } else {
        json!({ "profileRoles": missing })
    };
    match store_swarm_template(pool, body, "sequential").await {
        Ok(template) => (
            StatusCode::CREATED,
            Json(json!({
                "template": template,
                "compatibility": { "compatible": missing.is_empty(), "gaps": gaps },
            })),
        )
            .into_response(),
        Err(refused) => refused,
    }
}

// ── Swarm runs ──────────────────────────────────────────────────────────────

/// GET /api/v1/agents/swarms — `{ runs, total }`, newest first.
async fn list_swarm_runs(
    State(state): State<AppState>,
    Query(filter): Query<RunFilter>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = filter.page();
    match agents::list_swarm_runs(
        pool,
        filter.status.as_deref(),
        page.limit(50),
        page.offset(),
    )
    .await
    {
        Ok((runs, total)) => Json(json!({ "runs": runs, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// What a swarm or a council may use unless the caller says (as in the TS
/// gateway).
const DEFAULT_RUN_BUDGET: i32 = 500_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExecuteSwarmBody {
    template_id: String,
    task: String,
    context: Option<String>,
    token_budget: Option<i32>,
}

/// POST /api/v1/agents/swarms — `201 { run }`, which goes on in the background.
async fn execute_swarm(
    State(state): State<AppState>,
    Json(body): Json<ExecuteSwarmBody>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let token_budget = body.token_budget.unwrap_or(DEFAULT_RUN_BUDGET);
    if let Err(message) = check_run("task", &body.task, body.context.as_deref(), token_budget) {
        return bad_request(&message);
    }
    if let Some(refused) = refused_by_policy(pool, &["allowSubAgents", "allowSwarms"]).await {
        return refused;
    }
    let template = match agents::get_swarm_template(pool, &body.template_id).await {
        Ok(Some(template)) => template,
        Ok(None) => return not_found("Swarm template"),
        Err(e) => return internal_error(e),
    };
    let run = match agents::create_swarm_run(
        pool,
        &template,
        &body.task,
        body.context.as_deref(),
        token_budget,
    )
    .await
    {
        Ok(run) => run,
        Err(e) => return internal_error(e),
    };
    let answer = (StatusCode::CREATED, Json(json!({ "run": run }))).into_response();
    let executor = SwarmExecutor::new(delegate(pool), pool.clone());
    running::spawn(pool.clone(), run.id.clone(), async move {
        executor.execute(&run, &template).await;
    });
    answer
}

/// A run with its `members` or `positions`.
fn with_parts(run: impl Serialize, name: &str, parts: impl Serialize) -> Response {
    let mut run = json!(run);
    run[name] = json!(parts);
    Json(json!({ "run": run })).into_response()
}

/// GET /api/v1/agents/swarms/{id} — `{ run }` with its `members`.
async fn get_swarm_run(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let run = match agents::get_swarm_run(pool, &id).await {
        Ok(Some(run)) => run,
        Ok(None) => return not_found("Swarm run"),
        Err(e) => return internal_error(e),
    };
    match agents::list_swarm_members(pool, &id).await {
        Ok(members) => with_parts(run, "members", members),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/agents/swarms/{id}/cancel — `{ success: true }`.
async fn cancel_swarm(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::cancel_swarm_run(pool, &id).await {
        Ok(true) => stop_run(pool, &id).await,
        Ok(false) => not_found("Active swarm run"),
        Err(e) => internal_error(e),
    }
}

// ── Council templates ───────────────────────────────────────────────────────

/// The councils to install with one click, from the TS gateway.
static CATALOG: std::sync::LazyLock<Vec<CouncilTemplateBody>> = std::sync::LazyLock::new(|| {
    serde_json::from_str(include_str!("council_catalog.json"))
        .expect("the bundled catalog is valid")
});

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CouncilTemplateBody {
    name: String,
    #[serde(default)]
    description: String,
    members: Vec<CouncilMember>,
    facilitator_profile: String,
    #[serde(default = "default_deliberation")]
    deliberation_strategy: String,
    #[serde(default = "default_max_rounds")]
    max_rounds: i32,
    #[serde(default = "default_voting")]
    voting_strategy: String,
}

fn default_deliberation() -> String {
    "rounds".into()
}

fn default_max_rounds() -> i32 {
    3
}

fn default_voting() -> String {
    "facilitator_judgment".into()
}

fn check_council_members(members: &[CouncilMember]) -> Result<(), String> {
    if members.is_empty() {
        return Err("members must not be empty".into());
    }
    for member in members {
        length("members[].role", &member.role, 1, 64)?;
        length("members[].profileName", &member.profile_name, 1, 64)?;
        length("members[].description", &member.description, 0, 500)?;
        optional_length(
            "members[].perspective",
            member.perspective.as_deref(),
            0,
            1000,
        )?;
        if !(0.0..=100.0).contains(&member.weight) {
            return Err("members[].weight must be between 0 and 100".into());
        }
    }
    Ok(())
}

fn check_deliberation(strategy: &str) -> Result<(), String> {
    if ["rounds", "until_consensus", "single_pass"].contains(&strategy) {
        Ok(())
    } else {
        Err("deliberationStrategy must be rounds, until_consensus or single_pass".into())
    }
}

fn check_voting(strategy: &str) -> Result<(), String> {
    if ["facilitator_judgment", "majority", "unanimous", "weighted"].contains(&strategy) {
        Ok(())
    } else {
        Err("votingStrategy must be facilitator_judgment, majority, unanimous or weighted".into())
    }
}

fn check_rounds(rounds: i32) -> Result<(), String> {
    if (1..=council::MAX_ROUNDS).contains(&rounds) {
        Ok(())
    } else {
        Err(format!(
            "maxRounds must be between 1 and {}",
            council::MAX_ROUNDS
        ))
    }
}

async fn store_council_template(pool: &PgPool, body: &CouncilTemplateBody) -> Response {
    let new = NewCouncilTemplate {
        name: &body.name,
        description: &body.description,
        members: &json!(body.members),
        facilitator_profile: &body.facilitator_profile,
        deliberation_strategy: &body.deliberation_strategy,
        max_rounds: body.max_rounds,
        voting_strategy: &body.voting_strategy,
    };
    match agents::create_council_template(pool, &new).await {
        Ok(template) => {
            (StatusCode::CREATED, Json(json!({ "template": template }))).into_response()
        }
        Err(e) => write_error(e, &body.name),
    }
}

/// GET /api/v1/agents/councils/catalog — `{ templates }`, without ids: they
/// are not installed.
async fn get_council_catalog() -> Response {
    Json(json!({ "templates": *CATALOG })).into_response()
}

/// POST /api/v1/agents/councils/catalog/{name}/install — `201 { template }`,
/// 409 when there is a template of that name already.
async fn install_council_from_catalog(
    State(state): State<AppState>,
    Path(name): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match CATALOG.iter().find(|template| template.name == name) {
        Some(template) => store_council_template(pool, template).await,
        None => not_found("Catalog template"),
    }
}

/// GET /api/v1/agents/councils/templates — `{ templates, total }`.
async fn list_council_templates(
    State(state): State<AppState>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::list_council_templates(pool, page.limit(50), page.offset()).await {
        Ok((templates, total)) => {
            Json(json!({ "templates": templates, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agents/councils/templates/{id} — `{ template }`.
async fn get_council_template(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_council_template(pool, &id).await {
        Ok(Some(template)) => Json(json!({ "template": template })).into_response(),
        Ok(None) => not_found("Template"),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/agents/councils/templates — `201 { template }`.
async fn create_council_template(
    State(state): State<AppState>,
    Json(body): Json<CouncilTemplateBody>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Err(message) = length("name", &body.name, 1, 128)
        .and_then(|()| length("description", &body.description, 0, 500))
        .and_then(|()| check_council_members(&body.members))
        .and_then(|()| length("facilitatorProfile", &body.facilitator_profile, 1, 64))
        .and_then(|()| check_deliberation(&body.deliberation_strategy))
        .and_then(|()| check_rounds(body.max_rounds))
        .and_then(|()| check_voting(&body.voting_strategy))
    {
        return bad_request(&message);
    }
    store_council_template(pool, &body).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CouncilTemplatePut {
    name: Option<String>,
    description: Option<String>,
    members: Option<Vec<CouncilMember>>,
    facilitator_profile: Option<String>,
    deliberation_strategy: Option<String>,
    max_rounds: Option<i32>,
    voting_strategy: Option<String>,
}

/// PUT /api/v1/agents/councils/templates/{id} — `{ template }`; fields left
/// out stay as they are.
async fn update_council_template(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<CouncilTemplatePut>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let facilitator = body.facilitator_profile.as_deref();
    let deliberation = body.deliberation_strategy.as_deref();
    let voting = body.voting_strategy.as_deref();
    if let Err(message) = optional_length("name", body.name.as_deref(), 1, 128)
        .and_then(|()| optional_length("description", body.description.as_deref(), 0, 500))
        .and_then(|()| {
            body.members
                .as_deref()
                .map_or(Ok(()), check_council_members)
        })
        .and_then(|()| optional_length("facilitatorProfile", facilitator, 1, 64))
        .and_then(|()| deliberation.map_or(Ok(()), check_deliberation))
        .and_then(|()| body.max_rounds.map_or(Ok(()), check_rounds))
        .and_then(|()| voting.map_or(Ok(()), check_voting))
    {
        return bad_request(&message);
    }
    match agents::get_council_template(pool, &id).await {
        Ok(Some(template)) if template.is_builtin => return builtin("edit", "templates"),
        Ok(Some(_)) => {}
        Ok(None) => return not_found("Template"),
        Err(e) => return internal_error(e),
    }
    let members = body.members.map(|members| json!(members));
    let changes = CouncilTemplateChanges {
        name: body.name.as_deref(),
        description: body.description.as_deref(),
        members: members.as_ref(),
        facilitator_profile: facilitator,
        deliberation_strategy: deliberation,
        max_rounds: body.max_rounds,
        voting_strategy: voting,
    };
    match agents::update_council_template(pool, &id, &changes).await {
        Ok(Some(template)) => Json(json!({ "template": template })).into_response(),
        Ok(None) => not_found("Template"),
        Err(e) => write_error(e, body.name.as_deref().unwrap_or_default()),
    }
}

/// DELETE /api/v1/agents/councils/templates/{id} — 204; its runs go with it.
async fn delete_council_template(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_council_template(pool, &id).await {
        Ok(Some(template)) if template.is_builtin => return builtin("delete", "templates"),
        Ok(_) => {}
        Err(e) => return internal_error(e),
    }
    match agents::delete_council_template(pool, &id).await {
        Ok(Some(active)) => deleted(pool, &active).await,
        Ok(None) => not_found("Template"),
        Err(e) => internal_error(e),
    }
}

// ── Council runs ────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConveneCouncilBody {
    template_id: String,
    topic: String,
    context: Option<String>,
    token_budget: Option<i32>,
    /// Defaults to the template's.
    max_rounds: Option<i32>,
}

/// POST /api/v1/agents/councils — `201 { run }`, which goes on in the
/// background.
async fn convene_council(
    State(state): State<AppState>,
    Json(body): Json<ConveneCouncilBody>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let token_budget = body.token_budget.unwrap_or(DEFAULT_RUN_BUDGET);
    if let Err(message) = check_run("topic", &body.topic, body.context.as_deref(), token_budget)
        .and_then(|()| body.max_rounds.map_or(Ok(()), check_rounds))
    {
        return bad_request(&message);
    }
    if let Some(refused) = refused_by_policy(pool, &["allowSubAgents"]).await {
        return refused;
    }
    let template = match agents::get_council_template(pool, &body.template_id).await {
        Ok(Some(template)) => template,
        Ok(None) => return not_found("Council template"),
        Err(e) => return internal_error(e),
    };
    let run = match agents::create_council_run(
        pool,
        &template,
        &body.topic,
        body.context.as_deref(),
        token_budget,
        body.max_rounds.unwrap_or(template.max_rounds),
    )
    .await
    {
        Ok(run) => run,
        Err(e) => return internal_error(e),
    };
    let answer = (StatusCode::CREATED, Json(json!({ "run": run }))).into_response();
    let executor = CouncilExecutor::new(delegate(pool), pool.clone());
    running::spawn(pool.clone(), run.id.clone(), async move {
        executor.execute(&run, &template).await;
    });
    answer
}

/// GET /api/v1/agents/councils/runs — `{ runs, total }`, newest first.
async fn list_council_runs(
    State(state): State<AppState>,
    Query(filter): Query<RunFilter>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = filter.page();
    match agents::list_council_runs(
        pool,
        filter.status.as_deref(),
        page.limit(50),
        page.offset(),
    )
    .await
    {
        Ok((runs, total)) => Json(json!({ "runs": runs, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agents/councils/runs/{id} — `{ run }` with its `positions`.
async fn get_council_run(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let run = match agents::get_council_run(pool, &id).await {
        Ok(Some(run)) => run,
        Ok(None) => return not_found("Council run"),
        Err(e) => return internal_error(e),
    };
    match agents::list_council_positions(pool, &id).await {
        Ok(positions) => with_parts(run, "positions", positions),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/agents/councils/runs/{id}/cancel — `{ success: true }`.
async fn cancel_council_run(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::cancel_council_run(pool, &id).await {
        Ok(true) => stop_run(pool, &id).await,
        Ok(false) => not_found("Active council run"),
        Err(e) => internal_error(e),
    }
}

// ── Teams ───────────────────────────────────────────────────────────────────

/// GET /api/v1/agents/teams — `{ teams, total }`, oldest first.
async fn list_teams(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::list_teams(pool, page.limit(100), page.offset()).await {
        Ok((teams, total)) => Json(json!({ "teams": teams, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agents/teams/{id} — `{ team }`.
async fn get_team(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_team(pool, &id).await {
        Ok(Some(team)) => Json(json!({ "team": team })).into_response(),
        Ok(None) => not_found("Team"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateTeamBody {
    name: String,
    description: Option<String>,
    members: Vec<TeamMember>,
    coordinator_profile_name: Option<String>,
}

fn check_team_members(members: &[TeamMember]) -> Result<(), String> {
    if members.is_empty() {
        return Err("members must not be empty".into());
    }
    for member in members {
        length("members[].role", &member.role, 1, 128)?;
        length("members[].profileName", &member.profile_name, 1, 128)?;
        optional_length(
            "members[].description",
            member.description.as_deref(),
            0,
            1000,
        )?;
    }
    Ok(())
}

/// POST /api/v1/agents/teams — `201 { team }`.
async fn create_team(State(state): State<AppState>, Json(body): Json<CreateTeamBody>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Err(message) = length("name", &body.name, 1, 256)
        .and_then(|()| optional_length("description", body.description.as_deref(), 0, 1000))
        .and_then(|()| check_team_members(&body.members))
    {
        return bad_request(&message);
    }
    match agents::create_team(
        pool,
        &body.name,
        body.description.as_deref(),
        &json!(body.members),
        no_profile_if_empty(body.coordinator_profile_name).as_deref(),
    )
    .await
    {
        Ok(team) => (StatusCode::CREATED, Json(json!({ "team": team }))).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateTeamBody {
    name: Option<String>,
    description: Option<String>,
    members: Option<Vec<TeamMember>>,
    #[serde(default, deserialize_with = "crate::db::explicit_null")]
    coordinator_profile_name: Option<Option<String>>,
}

/// PUT /api/v1/agents/teams/{id} — `{ team }`; fields left out stay as they
/// are, and no name for the coordinator leaves the team without one.
async fn update_team(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateTeamBody>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Err(message) = optional_length("name", body.name.as_deref(), 1, 256)
        .and_then(|()| optional_length("description", body.description.as_deref(), 0, 1000))
        .and_then(|()| body.members.as_deref().map_or(Ok(()), check_team_members))
    {
        return bad_request(&message);
    }
    match agents::get_team(pool, &id).await {
        Ok(Some(team)) if team.is_builtin => return builtin("edit", "teams"),
        Ok(Some(_)) => {}
        Ok(None) => return not_found("Team"),
        Err(e) => return internal_error(e),
    }
    let coordinator = body.coordinator_profile_name.map(no_profile_if_empty);
    match agents::update_team(
        pool,
        &id,
        body.name.as_deref(),
        body.description.as_deref(),
        body.members.map(|members| json!(members)).as_ref(),
        coordinator.as_ref().map(Option::as_deref),
    )
    .await
    {
        Ok(Some(team)) => Json(json!({ "team": team })).into_response(),
        Ok(None) => not_found("Team"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/agents/teams/{id} — 204; its runs go with it.
async fn delete_team(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_team(pool, &id).await {
        Ok(Some(team)) if team.is_builtin => return builtin("delete", "teams"),
        Ok(_) => {}
        Err(e) => return internal_error(e),
    }
    match agents::delete_team(pool, &id).await {
        Ok(Some(active)) => deleted(pool, &active).await,
        Ok(None) => not_found("Team"),
        Err(e) => internal_error(e),
    }
}

// ── Team runs ───────────────────────────────────────────────────────────────

/// What a team may use unless the caller says (as in the TS gateway).
const DEFAULT_TEAM_BUDGET: i32 = 100_000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RunTeamBody {
    task: String,
    context: Option<String>,
    token_budget: Option<i32>,
}

/// POST /api/v1/agents/teams/{id}/run — `202 { run }`, which goes on in the
/// background.
async fn run_team(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RunTeamBody>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let token_budget = body.token_budget.unwrap_or(DEFAULT_TEAM_BUDGET);
    if let Err(message) = check_run("task", &body.task, body.context.as_deref(), token_budget) {
        return bad_request(&message);
    }
    if let Some(refused) = refused_by_policy(pool, &["allowSubAgents"]).await {
        return refused;
    }
    let team = match agents::get_team(pool, &id).await {
        Ok(Some(team)) => team,
        Ok(None) => return not_found("Team"),
        Err(e) => return internal_error(e),
    };
    let run = match agents::create_team_run(pool, &team, &body.task, token_budget).await {
        Ok(run) => run,
        Err(e) => return internal_error(e),
    };
    let answer = (StatusCode::ACCEPTED, Json(json!({ "run": run }))).into_response();
    let executor = TeamExecutor::new(delegate(pool), pool.clone());
    running::spawn(pool.clone(), run.id.clone(), async move {
        executor.execute(&run, &team, body.context.as_deref()).await;
    });
    answer
}

/// GET /api/v1/agents/teams/{id}/runs — `{ runs, total }`, newest first.
async fn list_team_runs(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::list_team_runs(pool, &id, page.limit(50), page.offset()).await {
        Ok((runs, total)) => Json(json!({ "runs": runs, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agents/teams/runs/{runId} — `{ run }`.
async fn get_team_run(State(state): State<AppState>, Path(run_id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agents::get_team_run(pool, &run_id).await {
        Ok(Some(run)) => Json(json!({ "run": run })).into_response(),
        Ok(None) => not_found("Run"),
        Err(e) => internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_council_catalog_can_be_installed() {
        assert_eq!(CATALOG.len(), 2);
        for template in CATALOG.iter() {
            check_council_members(&template.members).unwrap();
            check_deliberation(&template.deliberation_strategy).unwrap();
            check_rounds(template.max_rounds).unwrap();
            check_voting(&template.voting_strategy).unwrap();
        }
    }
}
