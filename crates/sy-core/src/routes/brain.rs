//! Brain routes — memory and knowledge CRUD.
//!
//! Mirrors the TS `brain/brain-routes.ts` endpoints.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;

use super::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::auth::middleware::AuthContext;
use crate::brain::manager::BrainError;
use crate::brain::vector::EntryKind;
use crate::db::brain;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // Memories
        .route("/api/v1/brain/memories", post(create_memory))
        .route("/api/v1/brain/memories", get(list_memories))
        .route("/api/v1/brain/memories/{id}", get(get_memory))
        .route("/api/v1/brain/memories/{id}", put(update_memory))
        .route("/api/v1/brain/memories/{id}", delete(delete_memory))
        // Search
        .route("/api/v1/brain/search", get(search_memories))
        .route("/api/v1/brain/search/similar", get(search_similar))
        // Knowledge
        .route("/api/v1/brain/knowledge", post(create_knowledge))
        .route("/api/v1/brain/knowledge", get(query_knowledge))
        .route(
            "/api/v1/brain/knowledge/{id}",
            get(get_knowledge)
                .put(update_knowledge)
                .delete(delete_knowledge),
        )
        // Documents
        .route("/api/v1/brain/documents", get(list_documents))
        .route(
            "/api/v1/brain/documents/{id}",
            get(get_document).delete(delete_document),
        )
        // Stats
        .route("/api/v1/brain/stats", get(get_stats))
        .route("/api/v1/brain/cognitive-stats", get(get_cognitive_stats))
        // Consolidation
        .route("/api/v1/brain/consolidation/run", post(run_consolidation))
        // Heartbeat (dashboard health widget)
        .route("/api/v1/brain/heartbeat/status", get(heartbeat_status))
        .route("/api/v1/brain/heartbeat/tasks", get(heartbeat_tasks))
        // Document ingestion
        .route("/api/v1/brain/documents/ingest-text", post(ingest_text))
        .route("/api/v1/brain/documents/ingest-url", post(ingest_url))
        // Reindex & sync
        .route("/api/v1/brain/reindex", post(reindex_brain))
        .route("/api/v1/brain/sync", post(no_external_sync))
        .route("/api/v1/brain/sync/status", get(no_external_sync))
        .route(
            "/api/v1/brain/sync/config",
            get(get_sync_config).put(no_external_sync),
        )
}

/// Why the brain refused or failed, as an answer.
pub(super) fn brain_failed(e: &BrainError) -> Response {
    match e {
        BrainError::ContentTooLong { .. } => error(StatusCode::BAD_REQUEST, e.to_string()),
        BrainError::NoEmbeddings | BrainError::Embedding(_) | BrainError::VectorStore(_) => {
            tracing::warn!(error = %e, "no semantic search");
            error(
                StatusCode::SERVICE_UNAVAILABLE,
                format!("Semantic search is not available: {e}"),
            )
        }
        BrainError::Storage(_) => {
            tracing::error!(error = %e, "brain query failed");
            error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
        }
    }
}

/// GET /api/v1/brain/heartbeat/status — sy-core runs no heartbeat.
async fn heartbeat_status() -> impl IntoResponse {
    Json(serde_json::json!({
        "running": false,
        "enabled": false,
        "intervalMs": 0,
        "beatCount": 0,
        "lastBeat": null,
        "tasks": [],
        "activePersonalityCount": 0,
        "totalTasks": 0,
        "enabledTasks": 0,
    }))
}

async fn heartbeat_tasks() -> impl IntoResponse {
    Json(serde_json::json!({ "tasks": [] }))
}

// ── Memory handlers ────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateMemoryRequest {
    r#type: String,
    content: String,
    source: String,
    #[serde(default)]
    context: serde_json::Map<String, serde_json::Value>,
    #[serde(default = "default_importance")]
    importance: f64,
    personality_id: Option<String>,
}

/// The types `brain.memories` takes.
const MEMORY_TYPES: &[&str] = &["episodic", "semantic", "procedural", "preference"];

fn default_importance() -> f64 {
    0.5
}

/// Store a memory and index it. `None` without a database, which the brain
/// comes with.
pub(super) async fn store_memory(
    state: &AppState,
    memory_type: &str,
    content: &str,
    source: &str,
    context: &serde_json::Value,
    importance: f64,
    personality_id: Option<&str>,
) -> Option<Result<brain::MemoryRow, BrainError>> {
    let brain = state.brain()?;
    Some(
        brain
            .remember(
                memory_type,
                content,
                source,
                context,
                importance,
                personality_id,
            )
            .await,
    )
}

/// POST /api/v1/brain/memories — 201 `{ memory }`.
async fn create_memory(
    State(state): State<AppState>,
    Json(body): Json<CreateMemoryRequest>,
) -> Response {
    if !MEMORY_TYPES.contains(&body.r#type.as_str()) {
        let types = MEMORY_TYPES.join(", ");
        return error(
            StatusCode::BAD_REQUEST,
            format!("type must be one of: {types}"),
        );
    }
    if body.content.trim().is_empty() {
        return error(StatusCode::BAD_REQUEST, "content is required");
    }
    let stored = store_memory(
        &state,
        &body.r#type,
        &body.content,
        &body.source,
        &body.context.into(),
        body.importance,
        body.personality_id.as_deref().filter(|p| !p.is_empty()),
    )
    .await;
    match stored {
        Some(Ok(row)) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "memory": row })),
        )
            .into_response(),
        Some(Err(e)) => brain_failed(&e),
        None => db_unavailable(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListMemoriesQuery {
    /// Words to recall memories by; the dashboard says `search`.
    #[serde(alias = "search")]
    q: Option<String>,
    /// One type, or several separated by commas.
    #[serde(alias = "types")]
    r#type: Option<String>,
    personality_id: Option<String>,
    #[serde(default = "default_limit")]
    limit: i64,
    #[serde(default)]
    offset: i64,
}

fn default_limit() -> i64 {
    20
}

/// The types of a comma-separated list; `None` when it names none.
fn split_types(types: Option<&str>) -> Option<Vec<&str>> {
    let types: Vec<&str> = types?
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect();
    (!types.is_empty()).then_some(types)
}

/// GET /api/v1/brain/memories — `{ memories }`: with a query the ones that
/// match it best, without one the newest.
async fn list_memories(
    State(state): State<AppState>,
    Query(q): Query<ListMemoriesQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let types = split_types(q.r#type.as_deref());
    let personality = q.personality_id.as_deref().filter(|p| !p.is_empty());
    let limit = q.limit.clamp(1, 1000);
    let found = match q.q.as_deref().map(str::trim).filter(|t| !t.is_empty()) {
        Some(text) => recall_memories(&state, pool, text, limit, personality, types.as_deref())
            .await
            .map(|found| found.into_iter().map(|(row, _)| row).collect()),
        None => brain::list_memories(
            pool,
            "default",
            types.as_deref(),
            personality,
            limit,
            q.offset.max(0),
        )
        .await
        .map_err(|e| e.to_string()),
    };
    match found {
        Ok::<Vec<_>, _>(rows) => Json(serde_json::json!({"memories": rows})).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e})),
        )
            .into_response(),
    }
}

/// Memories matching `text`, best first, with the score and the way they were
/// found when a brain manager ranked them; a plain word search without one.
async fn recall_memories(
    state: &AppState,
    pool: &sqlx::PgPool,
    text: &str,
    limit: i64,
    personality_id: Option<&str>,
    types: Option<&[&str]>,
) -> Result<Vec<(brain::MemoryRow, Option<(f64, String)>)>, String> {
    if let Some(brain_mgr) = state.brain() {
        let scored = brain_mgr
            .recall(text, limit as usize, personality_id, types)
            .await
            .map_err(|e| e.to_string())?;
        return Ok(scored
            .into_iter()
            .map(|sm| (sm.memory, Some((sm.score, format!("{:?}", sm.source)))))
            .collect());
    }
    let rows = brain::search_memories(pool, "default", text, types, personality_id, limit)
        .await
        .map_err(|e| e.to_string())?;
    Ok(rows.into_iter().map(|row| (row, None)).collect())
}

/// GET /api/v1/brain/memories/{id} — `{ memory }`.
async fn get_memory(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match brain::get_memory(pool, &id, "default").await {
        Ok(Some(row)) => Json(serde_json::json!({ "memory": row })).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "Memory not found"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct UpdateMemoryRequest {
    content: Option<String>,
    importance: Option<f64>,
    context: Option<serde_json::Map<String, serde_json::Value>>,
}

/// PUT /api/v1/brain/memories/{id} — change content, importance, context or
/// several of them; `{ memory }`.
async fn update_memory(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateMemoryRequest>,
) -> Response {
    if body.content.as_deref().is_some_and(|c| c.trim().is_empty()) {
        return error(StatusCode::BAD_REQUEST, "content must not be empty");
    }
    let Some(brain) = state.brain() else {
        return db_unavailable();
    };
    let context = body.context.map(serde_json::Value::Object);
    match brain
        .revise_memory(
            &id,
            body.content.as_deref(),
            body.importance,
            context.as_ref(),
        )
        .await
    {
        Ok(Some(row)) => Json(serde_json::json!({ "memory": row })).into_response(),
        Ok(None) => error(StatusCode::NOT_FOUND, "Memory not found"),
        Err(e) => brain_failed(&e),
    }
}

async fn delete_memory(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    // Use BrainManager to also cleanup vector index
    if let Some(brain_mgr) = state.brain() {
        return match brain_mgr.forget(&id).await {
            Ok(true) => StatusCode::NO_CONTENT.into_response(),
            Ok(false) => (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({"error": "Memory not found"})),
            )
                .into_response(),
            Err(e) => (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": e.to_string()})),
            )
                .into_response(),
        };
    }

    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match brain::delete_memory(pool, &id, "default").await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Memory not found"})),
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
struct SearchQuery {
    q: Option<String>,
    /// One type, or several separated by commas.
    #[serde(alias = "types")]
    r#type: Option<String>,
    personality_id: Option<String>,
    #[serde(default = "default_limit")]
    limit: i64,
}

async fn search_memories(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let types = split_types(q.r#type.as_deref());
    let found = recall_memories(
        &state,
        pool,
        q.q.as_deref().unwrap_or(""),
        q.limit.clamp(1, 100),
        q.personality_id.as_deref().filter(|p| !p.is_empty()),
        types.as_deref(),
    )
    .await;
    match found {
        Ok(found) => {
            let results: Vec<serde_json::Value> = found
                .iter()
                .map(|(memory, ranking)| {
                    let mut val = serde_json::to_value(memory).unwrap();
                    if let Some((score, source)) = ranking {
                        val["_score"] = serde_json::json!(score);
                        val["_matchSource"] = serde_json::json!(source);
                    }
                    val
                })
                .collect();
            Json(results).into_response()
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e})),
        )
            .into_response(),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimilarQuery {
    #[serde(default)]
    query: String,
    /// `memories`, `knowledge` or `all`, the default.
    r#type: Option<String>,
    threshold: Option<f32>,
    personality_id: Option<String>,
    #[serde(default = "default_limit")]
    limit: i64,
}

/// GET /api/v1/brain/search/similar — the entries closest in meaning to
/// `query`, best first: `{ results: [{ id, score, content, metadata }] }`. 503
/// without an embedding provider that fits the index.
async fn search_similar(State(state): State<AppState>, Query(q): Query<SimilarQuery>) -> Response {
    let query = q.query.trim();
    if query.is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "Query parameter \"query\" is required",
        );
    }
    let kinds: &[EntryKind] = match q.r#type.as_deref() {
        Some("memories") => &[EntryKind::Memory],
        Some("knowledge") => &[EntryKind::Knowledge],
        None | Some("" | "all") => &[EntryKind::Memory, EntryKind::Knowledge],
        Some(_) => {
            return error(
                StatusCode::BAD_REQUEST,
                "type must be one of: memories, knowledge, all",
            );
        }
    };
    let Some(brain) = state.brain() else {
        return db_unavailable();
    };
    let found = brain
        .semantic_search(
            query,
            kinds,
            q.personality_id.as_deref().filter(|p| !p.is_empty()),
            q.limit.clamp(1, 200) as usize,
            q.threshold,
        )
        .await;
    match found {
        Ok(hits) => Json(serde_json::json!({ "results": hits })).into_response(),
        Err(e) => brain_failed(&e),
    }
}

/// Delete expired memories once an hour, for as long as the server runs. The
/// gateway gives episodic memories an end; nothing here does so far.
pub async fn expire_hourly(pool: sqlx::PgPool) {
    let mut hourly = tokio::time::interval(std::time::Duration::from_secs(60 * 60));
    loop {
        hourly.tick().await;
        match brain::delete_expired_memories(&pool).await {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "expired memories removed"),
            Err(e) => tracing::error!(error = %e, "could not remove expired memories"),
        }
    }
}

// ── Knowledge handlers ─────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateKnowledgeRequest {
    topic: Option<String>,
    /// What the MCP tool files knowledge under instead of a topic.
    r#type: Option<String>,
    content: String,
    #[serde(default = "default_source")]
    source: String,
    #[serde(default = "default_confidence")]
    confidence: f64,
    personality_id: Option<String>,
}

/// Who taught it, when the client does not say.
fn default_source() -> String {
    "user".to_string()
}

fn default_confidence() -> f64 {
    0.8
}

fn knowledge_error(status: StatusCode, message: &str) -> axum::response::Response {
    (status, Json(serde_json::json!({ "error": message }))).into_response()
}

/// POST /api/v1/brain/knowledge — 201 with the entry, as `knowledge` (the TS
/// route) and as `entry` (what the dashboard reads).
async fn create_knowledge(
    State(state): State<AppState>,
    Json(body): Json<CreateKnowledgeRequest>,
) -> impl IntoResponse {
    let topic = body.topic.or(body.r#type).unwrap_or_default();
    let (topic, content) = (topic.trim(), body.content.trim());
    if topic.is_empty() || content.is_empty() {
        return knowledge_error(StatusCode::BAD_REQUEST, "topic and content are required");
    }
    let personality_id = body.personality_id.as_deref().filter(|p| !p.is_empty());
    // The brain manager also indexes the entry for vector search.
    let stored = if let Some(brain_mgr) = state.brain() {
        brain_mgr
            .learn(
                topic,
                content,
                &body.source,
                body.confidence,
                personality_id,
            )
            .await
    } else if let Some(pool) = state.db() {
        let id = uuid::Uuid::now_v7().to_string();
        brain::insert_knowledge(
            pool,
            &id,
            topic,
            content,
            &body.source,
            body.confidence,
            personality_id,
            "default",
        )
        .await
        .map_err(|e| BrainError::Storage(e.to_string()))
    } else {
        return knowledge_error(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };
    match stored {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "knowledge": row, "entry": row })),
        )
            .into_response(),
        Err(e) => brain_failed(&e),
    }
}

/// GET /api/v1/brain/knowledge/{id} — `{ knowledge }`.
async fn get_knowledge(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return knowledge_error(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };
    match brain::get_knowledge(pool, &id, "default").await {
        Ok(Some(row)) => Json(serde_json::json!({ "knowledge": row })).into_response(),
        Ok(None) => knowledge_error(StatusCode::NOT_FOUND, "Knowledge entry not found"),
        Err(e) => knowledge_error(StatusCode::INTERNAL_SERVER_ERROR, &e.to_string()),
    }
}

#[derive(Deserialize)]
struct UpdateKnowledgeRequest {
    content: Option<String>,
    confidence: Option<f64>,
}

/// PUT /api/v1/brain/knowledge/{id} — change content, confidence or both;
/// `{ knowledge }`.
async fn update_knowledge(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateKnowledgeRequest>,
) -> impl IntoResponse {
    let content = body.content.as_deref().map(str::trim);
    if content == Some("") {
        return knowledge_error(StatusCode::BAD_REQUEST, "content must not be empty");
    }
    if body.confidence.is_some_and(|c| !(0.0..=1.0).contains(&c)) {
        return knowledge_error(
            StatusCode::BAD_REQUEST,
            "confidence must be between 0 and 1",
        );
    }
    let updated = if let Some(brain_mgr) = state.brain() {
        brain_mgr
            .revise_knowledge(&id, content, body.confidence)
            .await
    } else if let Some(pool) = state.db() {
        brain::update_knowledge(pool, &id, content, body.confidence, "default")
            .await
            .map_err(|e| BrainError::Storage(e.to_string()))
    } else {
        return knowledge_error(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };
    match updated {
        Ok(Some(row)) => Json(serde_json::json!({ "knowledge": row })).into_response(),
        Ok(None) => knowledge_error(StatusCode::NOT_FOUND, "Knowledge entry not found"),
        Err(e) => brain_failed(&e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QueryKnowledgeParams {
    q: Option<String>,
    personality_id: Option<String>,
    #[serde(default = "default_limit")]
    limit: i64,
}

async fn query_knowledge(
    State(state): State<AppState>,
    Query(q): Query<QueryKnowledgeParams>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let query_text = q.q.as_deref().unwrap_or("");
    match brain::query_knowledge(
        pool,
        "default",
        query_text,
        q.personality_id.as_deref(),
        q.limit.clamp(1, 100),
    )
    .await
    {
        Ok(rows) => Json(serde_json::json!({"knowledge": rows})).into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn delete_knowledge(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    };
    match brain::delete_knowledge(pool, &id, "default").await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Knowledge not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

// ── Documents (the TS `document-routes.ts` contract) ──────────────────────

/// Roles that may read or delete any document: the TS ownership bypass
/// (`ADMIN_ROLES`). Documents record no owner, so other roles may not.
const DOCUMENT_ADMIN_ROLES: &[&str] = &["admin", "operator", "service"];

/// Most documents one list returns.
const MAX_DOCUMENTS: i64 = 1000;

fn can_access_documents(auth: Option<&Extension<AuthContext>>) -> bool {
    auth.is_some_and(|Extension(a)| DOCUMENT_ADMIN_ROLES.contains(&a.role.as_str()))
}

fn document_error(status: StatusCode, message: &str) -> axum::response::Response {
    (status, Json(serde_json::json!({ "error": message }))).into_response()
}

fn document_query_failed(e: sqlx::Error) -> axum::response::Response {
    tracing::error!(error = %e, "document query failed");
    document_error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListDocumentsQuery {
    personality_id: Option<String>,
    visibility: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/brain/documents — newest first; `?personalityId=` narrows to
/// that personality's documents and the global ones, `?visibility=` filters;
/// `{ documents, total }`.
async fn list_documents(
    State(state): State<AppState>,
    Query(q): Query<ListDocumentsQuery>,
) -> axum::response::Response {
    let Some(pool) = state.db() else {
        return document_error(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };
    let limit = q
        .limit
        .filter(|l| *l >= 1)
        .map_or(MAX_DOCUMENTS, |l| l.min(MAX_DOCUMENTS));
    let offset = q.offset.unwrap_or(0).max(0);
    let personality = q.personality_id.as_deref().filter(|p| !p.is_empty());
    let visibility = q.visibility.as_deref().filter(|v| !v.is_empty());
    match brain::list_documents(pool, personality, visibility, limit, offset).await {
        Ok((rows, total)) => {
            let documents: Vec<_> = rows.iter().map(brain::DocumentRow::to_json).collect();
            Json(serde_json::json!({ "documents": documents, "total": total })).into_response()
        }
        Err(e) => document_query_failed(e),
    }
}

/// GET /api/v1/brain/documents/{id} — `{ document }`.
async fn get_document(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> axum::response::Response {
    let Some(pool) = state.db() else {
        return document_error(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };
    match brain::get_document(pool, &id).await {
        Ok(Some(_)) if !can_access_documents(auth.as_ref()) => {
            document_error(StatusCode::FORBIDDEN, "Access denied")
        }
        Ok(Some(doc)) => Json(serde_json::json!({ "document": doc.to_json() })).into_response(),
        Ok(None) => document_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => document_query_failed(e),
    }
}

/// DELETE /api/v1/brain/documents/{id} — the document and the knowledge
/// chunks learned from it; 204.
async fn delete_document(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> axum::response::Response {
    let Some(pool) = state.db() else {
        return document_error(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };
    match brain::get_document(pool, &id).await {
        Ok(Some(_)) if !can_access_documents(auth.as_ref()) => {
            return document_error(StatusCode::FORBIDDEN, "Access denied");
        }
        Ok(Some(_)) => {}
        Ok(None) => return document_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => return document_query_failed(e),
    }
    match brain::delete_document(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => document_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => document_query_failed(e),
    }
}

// ── Stats ──────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StatsQuery {
    personality_id: Option<String>,
}

impl StatsQuery {
    fn personality(&self) -> Option<&str> {
        self.personality_id.as_deref().filter(|p| !p.is_empty())
    }
}

/// GET /api/v1/brain/stats — `{ stats: { memories: { total, byType },
/// knowledge: { total }, skills: { total } } }`, with `?personalityId=` of that
/// personality's entries and the global ones.
async fn get_stats(State(state): State<AppState>, Query(q): Query<StatsQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match brain::get_stats(pool, "default", q.personality()).await {
        Ok(stats) => Json(serde_json::json!({ "stats": stats })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/brain/cognitive-stats — `{ stats: { topMemories, topDocuments,
/// associationCount, avgAssociationWeight, accessTrend } }`.
async fn get_cognitive_stats(
    State(state): State<AppState>,
    Query(q): Query<StatsQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match brain::get_cognitive_stats(pool, "default", q.personality()).await {
        Ok(stats) => Json(serde_json::json!({ "stats": stats })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/brain/consolidation/run — 501.
async fn run_consolidation() -> Response {
    not_implemented("sy-core cannot consolidate memories yet; nothing was merged or removed.")
}

// ── Document Ingestion ─────────────────────────────────────────────────

/// Longest document title accepted.
const MAX_TITLE_CHARS: usize = 500;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IngestTextRequest {
    #[serde(default)]
    text: String,
    #[serde(default)]
    title: String,
    personality_id: Option<String>,
    visibility: Option<String>,
}

/// POST /api/v1/brain/documents/ingest-text — record the document, learn its
/// text as knowledge chunks, and mark it `ready` (`error` when no chunk could
/// be stored); 201 `{ document }`.
async fn ingest_text(
    State(state): State<AppState>,
    Json(body): Json<IngestTextRequest>,
) -> axum::response::Response {
    if body.text.trim().is_empty() {
        return document_error(StatusCode::BAD_REQUEST, "text is required");
    }
    let title = body.title.trim();
    if title.is_empty() {
        return document_error(StatusCode::BAD_REQUEST, "title is required");
    }
    if title.chars().count() > MAX_TITLE_CHARS {
        return document_error(
            StatusCode::BAD_REQUEST,
            "title must be at most 500 characters",
        );
    }
    let (Some(pool), Some(manager)) = (state.db(), state.brain()) else {
        return document_error(StatusCode::SERVICE_UNAVAILABLE, "Brain not available");
    };
    let personality = body.personality_id.as_deref().filter(|p| !p.is_empty());
    let visibility = if body.visibility.as_deref() == Some("shared") {
        "shared"
    } else {
        "private"
    };
    let new = brain::NewDocument {
        personality_id: personality,
        title,
        format: "txt",
        visibility,
    };
    let doc = match brain::create_document(pool, &new).await {
        Ok(doc) => doc,
        Err(sqlx::Error::Database(db)) if db.is_foreign_key_violation() => {
            return document_error(StatusCode::BAD_REQUEST, "Unknown personalityId");
        }
        Err(e) => return document_query_failed(e),
    };

    let learned = manager
        .learn_document(&doc.id, title, &body.text, personality)
        .await;
    let outcome = if learned.pieces > 0 && learned.failed == learned.pieces {
        Err("No chunk of the document could be stored")
    } else {
        Ok(learned.chunks.max(1) as i32)
    };
    match brain::finish_document(pool, &doc.id, outcome).await {
        Ok(Some(doc)) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "document": doc.to_json() })),
        )
            .into_response(),
        Ok(None) => document_error(StatusCode::NOT_FOUND, "Document not found"),
        Err(e) => document_query_failed(e),
    }
}

#[derive(Deserialize)]
struct IngestUrlRequest {
    #[serde(default)]
    url: String,
}

/// POST /api/v1/brain/documents/ingest-url — fetching and parsing a page is
/// not ported yet: 400 for a URL that is not http(s), otherwise 501.
async fn ingest_url(Json(body): Json<IngestUrlRequest>) -> axum::response::Response {
    let valid =
        reqwest::Url::parse(&body.url).is_ok_and(|u| matches!(u.scheme(), "http" | "https"));
    if !valid {
        return document_error(StatusCode::BAD_REQUEST, "url must be an http(s) URL");
    }
    document_error(
        StatusCode::NOT_IMPLEMENTED,
        "URL ingestion is not yet supported in Rust",
    )
}

// ── Reindex & Sync ─────────────────────────────────────────────────────

/// POST /api/v1/brain/reindex — embed, in the background, the memories and
/// knowledge entries that have no embedding; `{ message, memoriesCount,
/// knowledgeCount }` says how many wait for it. 503 without an embedding
/// provider that fits the index.
async fn reindex_brain(State(state): State<AppState>) -> Response {
    let Some(brain) = state.brain() else {
        return db_unavailable();
    };
    match brain.reindex().await {
        Ok((memories, knowledge)) => {
            let message = if memories + knowledge == 0 {
                "Everything is indexed"
            } else {
                "Reindexing started"
            };
            Json(serde_json::json!({
                "message": message,
                "memoriesCount": memories,
                "knowledgeCount": knowledge,
            }))
            .into_response()
        }
        Err(e) => brain_failed(&e),
    }
}

/// The export of the brain to a notes folder: run it, see how it went, set it
/// up — 501.
async fn no_external_sync() -> Response {
    not_implemented(
        "sy-core cannot sync the brain with an external folder yet; nothing is exported.",
    )
}

/// GET /api/v1/brain/sync/config — what the TS gateway answered without the
/// sync; the dashboard then says that it is not configured.
async fn get_sync_config() -> impl IntoResponse {
    Json(serde_json::json!({ "configured": false, "enabled": false }))
}
