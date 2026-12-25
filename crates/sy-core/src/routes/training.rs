//! Training routes (TS `training-routes`, `pretrain-routes` and
//! `continual-learning-routes`): data export, stored jobs, experiments, model
//! deployment, evaluations, preference data and continual learning.
//!
//! This server has no training runner and no model judge, so what would
//! start one answers 501; what an earlier server recorded stays readable.

use std::collections::BTreeSet;

use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, Utc};
use futures::stream::{self, Stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use crate::auth::middleware::AuthContext;
use crate::crypto;
use crate::db::security::policy_allows;
use crate::db::training::{
    self, AbTestRow, CurationRules, Deployment, EpisodeRow, EvalSample, ExperimentPatch,
    ExportConversation, ExportFilter, LineageRow, NewEpisode, NewEvalDataset, NewExperiment,
    NewPreferencePair, PreferenceFilter, PreferencePairRow, PretrainProgress,
};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::state::AppState;

const TENANT: &str = "default";

pub fn router() -> Router<AppState> {
    Router::new()
        // Export
        .route("/api/v1/training/export", post(export_training_data))
        .route("/api/v1/training/stats", get(export_stats))
        .route("/api/v1/training/stream", get(no_training_events))
        // Distillation and fine-tuning jobs
        .route(
            "/api/v1/training/distillation/jobs",
            get(list_distillation_jobs).post(no_training_runner),
        )
        .route(
            "/api/v1/training/distillation/jobs/{id}",
            get(get_distillation_job).delete(delete_distillation_job),
        )
        .route(
            "/api/v1/training/distillation/jobs/{id}/run",
            post(no_training_runner),
        )
        .route(
            "/api/v1/training/finetune/jobs",
            get(list_finetune_jobs).post(no_training_runner),
        )
        .route(
            "/api/v1/training/finetune/jobs/{id}",
            delete(delete_finetune_job),
        )
        .route(
            "/api/v1/training/finetune/jobs/{id}/checkpoints",
            get(list_checkpoints),
        )
        .route(
            "/api/v1/training/finetune/jobs/{id}/logs",
            get(no_training_runner),
        )
        .route(
            "/api/v1/training/finetune/jobs/{id}/register",
            post(no_training_runner),
        )
        .route(
            "/api/v1/training/finetune/jobs/{id}/resume",
            post(no_training_runner),
        )
        .route(
            "/api/v1/training/hyperparam/searches",
            get(list_hyperparam_searches).post(no_training_runner),
        )
        .route(
            "/api/v1/training/hyperparam/searches/{id}",
            get(get_hyperparam_search).delete(cancel_hyperparam_search),
        )
        .route(
            "/api/v1/training/hyperparam/searches/{id}/start",
            post(no_training_runner),
        )
        .route(
            "/api/v1/training/pretrain/jobs",
            get(list_pretrain_jobs).post(no_training_runner),
        )
        .route(
            "/api/v1/training/pretrain/jobs/{jobId}",
            get(get_pretrain_job).delete(delete_pretrain_job),
        )
        .route(
            "/api/v1/training/pretrain/jobs/{jobId}/cancel",
            post(cancel_pretrain_job),
        )
        .route(
            "/api/v1/training/pretrain/jobs/{jobId}/progress",
            post(report_pretrain_progress),
        )
        .route("/api/v1/training/pretrain/corpus", get(no_pretrain_corpus))
        .route(
            "/api/v1/training/pretrain/corpus/validate",
            post(no_pretrain_corpus),
        )
        .route(
            "/api/v1/training/pretrain/corpus/stats",
            get(no_pretrain_corpus),
        )
        // Experiments, model versions and A/B tests
        .route(
            "/api/v1/training/experiments",
            get(list_experiments).post(create_experiment),
        )
        .route(
            "/api/v1/training/experiments/diff",
            get(compare_experiments),
        )
        .route(
            "/api/v1/training/experiments/{id}",
            get(get_experiment)
                .patch(update_experiment)
                .delete(delete_experiment),
        )
        .route("/api/v1/training/deploy", post(deploy_model))
        .route("/api/v1/training/deploy/rollback", post(rollback_model))
        .route("/api/v1/training/model-versions", get(list_model_versions))
        .route(
            "/api/v1/training/model-versions/{id}",
            get(get_model_version),
        )
        .route(
            "/api/v1/training/ab-tests",
            get(list_ab_tests).post(no_ab_routing),
        )
        .route("/api/v1/training/ab-tests/{id}", get(get_ab_test))
        .route(
            "/api/v1/training/ab-tests/{id}/cancel",
            post(cancel_ab_test),
        )
        .route(
            "/api/v1/training/ab-tests/{id}/complete",
            post(complete_ab_test),
        )
        .route(
            "/api/v1/training/ab-tests/{id}/evaluate",
            post(evaluate_ab_test),
        )
        // Judge
        .route(
            "/api/v1/training/judge/datasets",
            get(list_eval_datasets).post(create_eval_dataset),
        )
        .route(
            "/api/v1/training/judge/datasets/{id}",
            get(get_eval_dataset).delete(delete_eval_dataset),
        )
        .route("/api/v1/training/judge/pointwise", post(no_judge))
        .route("/api/v1/training/judge/pairwise", post(no_judge))
        .route("/api/v1/training/judge/auto-eval", post(no_judge))
        .route("/api/v1/training/judge/runs", get(list_eval_runs))
        .route(
            "/api/v1/training/judge/runs/{id}",
            get(get_eval_run).delete(delete_eval_run),
        )
        .route("/api/v1/training/judge/comparisons", get(list_comparisons))
        .route(
            "/api/v1/training/judge/comparisons/{id}",
            get(get_comparison),
        )
        // Preference pairs and curated datasets
        .route(
            "/api/v1/training/preferences",
            get(list_preferences).post(create_preference),
        )
        .route(
            "/api/v1/training/preferences/{id}",
            delete(delete_preference),
        )
        .route(
            "/api/v1/training/preferences/export",
            post(export_preferences),
        )
        .route(
            "/api/v1/training/preference-pairs/export-file",
            post(no_dataset_files),
        )
        .route(
            "/api/v1/training/side-by-side/rate",
            post(rate_side_by_side),
        )
        .route(
            "/api/v1/training/curated-datasets",
            get(list_curated_datasets).post(no_dataset_files),
        )
        .route(
            "/api/v1/training/curated-datasets/preview",
            post(preview_curation),
        )
        .route(
            "/api/v1/training/curated-datasets/{id}",
            get(get_curated_dataset).delete(delete_curated_dataset),
        )
        // Conversation quality and computer use
        .route("/api/v1/training/quality", get(list_quality))
        .route("/api/v1/training/quality/score", post(score_quality))
        .route(
            "/api/v1/training/computer-use/episodes",
            get(list_episodes).post(create_episode),
        )
        .route(
            "/api/v1/training/computer-use/episodes/{id}",
            delete(delete_episode),
        )
        .route("/api/v1/training/computer-use/stats", get(episode_stats))
        // Pipeline approvals and lineage
        .route("/api/v1/training/approvals", get(list_approvals))
        .route("/api/v1/training/approvals/{id}", get(get_approval))
        .route("/api/v1/training/approvals/{id}/approve", post(approve))
        .route("/api/v1/training/approvals/{id}/reject", post(reject))
        .route("/api/v1/training/lineage", get(list_lineage))
        .route("/api/v1/training/lineage/{runId}", get(get_lineage))
        // Continual learning
        .route(
            "/api/v1/training/dataset-refresh/jobs",
            get(list_refresh_jobs).post(no_dataset_refresh),
        )
        .route(
            "/api/v1/training/dataset-refresh/jobs/{id}",
            delete(delete_refresh_job),
        )
        .route(
            "/api/v1/training/dataset-refresh/jobs/{id}/run",
            post(no_dataset_refresh),
        )
        .route(
            "/api/v1/training/drift/baselines",
            get(list_drift_baselines).post(create_drift_baseline),
        )
        .route(
            "/api/v1/training/drift/baselines/{id}/snapshots",
            get(list_drift_snapshots),
        )
        .route("/api/v1/training/drift/check", post(check_drift))
        .route(
            "/api/v1/training/online-updates",
            get(list_online_updates).post(no_training_runner),
        )
        .route(
            "/api/v1/training/online-updates/{id}",
            get(get_online_update),
        )
}

// ── What this server cannot do ──────────────────────────────────────────

async fn no_training_runner() -> Response {
    not_implemented(
        "This server has no training runner: the jobs an earlier server recorded can be read and \
         deleted, but no job can be created, run, resumed or registered",
    )
}

async fn no_training_events() -> Response {
    not_implemented("This server has no training runner, so there are no training events to stream")
}

async fn no_pretrain_corpus() -> Response {
    not_implemented("This server has no pre-training, so it keeps no corpus")
}

async fn no_judge() -> Response {
    not_implemented(
        "This server has no model judge: evaluations and comparisons cannot be run, only read",
    )
}

async fn no_ab_routing() -> Response {
    not_implemented(
        "This server does not split conversations between two models, so an A/B test would never \
         gather results",
    )
}

async fn no_dataset_files() -> Response {
    not_implemented(
        "This server does not write dataset files. Download the data instead: \
         POST /api/v1/training/export for conversations, \
         POST /api/v1/training/preferences/export for preference pairs",
    )
}

async fn no_dataset_refresh() -> Response {
    not_implemented("This server cannot refresh datasets: it does not write dataset files")
}

// ── Answers ─────────────────────────────────────────────────────────────

type Stored<T> = Result<T, sqlx::Error>;

fn answer<T: Serialize>(result: Stored<T>) -> Response {
    match result {
        Ok(value) => Json(value).into_response(),
        Err(e) => internal_error(e),
    }
}

/// `{ <key>: [...] }`
fn listed<T: Serialize>(key: &str, rows: Stored<Vec<T>>) -> Response {
    answer(rows.map(|rows| json!({ key: rows })))
}

fn found<T: Serialize>(row: Stored<Option<T>>, missing: &str) -> Response {
    match row {
        Ok(None) => error(StatusCode::NOT_FOUND, missing),
        Ok(Some(row)) => Json(row).into_response(),
        Err(e) => internal_error(e),
    }
}

fn created<T: Serialize>(row: Stored<T>) -> Response {
    match row {
        Ok(row) => (StatusCode::CREATED, Json(row)).into_response(),
        Err(e) => internal_error(e),
    }
}

/// `done` if the statement found its row.
fn changed(result: Stored<bool>, done: impl IntoResponse, missing: &str) -> Response {
    match result {
        Ok(true) => done.into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, missing),
        Err(e) if refers_elsewhere(&e) => error(
            StatusCode::CONFLICT,
            "Another training record still refers to this one",
        ),
        Err(e) => internal_error(e),
    }
}

fn refers_elsewhere(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .is_some_and(|e| e.is_foreign_key_violation())
}

fn bad_request(message: &str) -> Response {
    error(StatusCode::BAD_REQUEST, message)
}

fn is_blank(text: &str) -> bool {
    text.trim().is_empty()
}

/// A file read page by page while the client downloads it. The first page is
/// read up front, so a query that fails is a 500 and not a broken file.
async fn download(
    file_name: String,
    content_type: &str,
    pages: impl Stream<Item = Stored<String>> + Send + 'static,
) -> Response {
    let mut pages = Box::pin(pages);
    let first = match pages.try_next().await {
        Ok(first) => first.unwrap_or_default(),
        Err(e) => return internal_error(e),
    };
    let rest = pages.inspect_err(|e| tracing::error!(error = %e, "training export broke off"));
    (
        [
            (header::CONTENT_TYPE, content_type.to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{file_name}\""),
            ),
        ],
        Body::from_stream(stream::iter([Ok(first)]).chain(rest)),
    )
        .into_response()
}

const JSONL: &str = "application/x-ndjson";

fn today() -> impl std::fmt::Display {
    Utc::now().format("%Y-%m-%d")
}

// ── Export ──────────────────────────────────────────────────────────────

/// How many rows an export reads at a time.
const EXPORT_PAGE: i64 = 200;
/// Fewer of them for conversations, which come with all their messages.
const CONVERSATION_PAGE: i64 = 50;

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportBody {
    format: Option<String>,
    from: Option<i64>,
    to: Option<i64>,
    personality_ids: Option<Vec<String>>,
    limit: Option<i64>,
}

fn sharegpt(conversation: &ExportConversation) -> String {
    let turns: Vec<Value> = conversation
        .messages
        .iter()
        .map(|m| {
            let from = if m.role == "user" { "human" } else { "gpt" };
            json!({ "from": from, "value": m.content })
        })
        .collect();
    let line = json!({
        "id": conversation.id,
        "personality_id": conversation.personality_id,
        "conversations": turns,
    });
    format!("{line}\n")
}

/// One line for each question and the answer right after it.
fn instructions(conversation: &ExportConversation) -> String {
    conversation
        .messages
        .windows(2)
        .filter(|pair| pair[0].role == "user" && pair[1].role == "assistant")
        .map(|pair| {
            let line = json!({
                "instruction": pair[0].content,
                "output": pair[1].content,
                "personality_id": conversation.personality_id,
            });
            format!("{line}\n")
        })
        .collect()
}

fn raw_text(conversation: &ExportConversation) -> String {
    let mut text = format!("=== Conversation {} ===\n", conversation.id);
    for m in conversation.messages.iter() {
        text.push_str(&format!("[{}]: {}\n", m.role.to_uppercase(), m.content));
    }
    text.push('\n');
    text
}

fn episode_line(e: &EpisodeRow) -> String {
    let line = json!({
        "format": "computer_use",
        "id": e.id,
        "session_id": e.session_id,
        "skill_name": e.skill_name,
        "state": e.state_encoding,
        "action": { "type": e.action_type, "target": e.action_target, "value": e.action_value },
        "reward": e.reward,
        "done": e.done,
        "created_at": e.created_at,
    });
    format!("{line}\n")
}

/// The pool, when the security policy lets training data leave the server.
async fn export_pool(state: &AppState) -> Result<PgPool, Response> {
    let pool = state.db().ok_or_else(db_unavailable)?;
    if !policy_allows(pool, "allowTrainingExport").await {
        return Err(error(
            StatusCode::FORBIDDEN,
            "Exporting training data is switched off in the security policy (allowTrainingExport)",
        ));
    }
    Ok(pool.clone())
}

/// POST /api/v1/training/export — conversations of at least two messages, or
/// computer-use episodes, as a file.
async fn export_training_data(
    State(state): State<AppState>,
    body: Option<Json<ExportBody>>,
) -> Response {
    let Json(body) = body.unwrap_or_default();
    let (render, content_type, extension): (fn(&_) -> String, _, _) =
        match body.format.as_deref().unwrap_or("sharegpt") {
            "sharegpt" => (sharegpt, JSONL, "jsonl"),
            "instruction" => (instructions, JSONL, "jsonl"),
            "raw" => (raw_text, "text/plain; charset=utf-8", "txt"),
            "computer_use" => return export_episodes(state).await,
            _ => {
                return bad_request("format must be sharegpt, instruction, raw or computer_use");
            }
        };
    let pool = match export_pool(&state).await {
        Ok(pool) => pool,
        Err(refusal) => return refusal,
    };
    let filter = ExportFilter {
        from: body.from,
        to: body.to,
        personality_ids: body.personality_ids.filter(|ids| !ids.is_empty()),
    };
    let limit = body
        .limit
        .filter(|l| *l >= 1)
        .unwrap_or(10_000)
        .min(100_000);
    let start = ((i64::MIN, String::new()), limit);
    let pages = stream::try_unfold(start, move |(after, left)| {
        let (pool, filter) = (pool.clone(), filter.clone());
        async move {
            let page = training::export_conversations(
                &pool,
                TENANT,
                &filter,
                &after,
                left.min(CONVERSATION_PAGE),
            )
            .await?;
            Ok(page.last().map(|last| {
                let next = (last.created_at, last.id.clone());
                (
                    page.iter().map(render).collect::<String>(),
                    (next, left - page.len() as i64),
                )
            }))
        }
    });
    let file_name = format!("training-export-{}.{extension}", today());
    download(file_name, content_type, pages).await
}

async fn export_episodes(state: AppState) -> Response {
    let pool = match export_pool(&state).await {
        Ok(pool) => pool,
        Err(refusal) => return refusal,
    };
    let start = (DateTime::UNIX_EPOCH, String::new());
    let pages = stream::try_unfold(start, move |after| {
        let pool = pool.clone();
        async move {
            let page = training::export_episodes(&pool, &after, EXPORT_PAGE).await?;
            Ok(page.last().map(|last| {
                let next = (last.created_at, last.id.clone());
                (page.iter().map(episode_line).collect::<String>(), next)
            }))
        }
    });
    download(
        format!("computer-use-export-{}.jsonl", today()),
        JSONL,
        pages,
    )
    .await
}

/// GET /api/v1/training/stats — how much there is to export.
async fn export_stats(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::export_counts(pool, TENANT).await)
}

// ── Distillation and fine-tuning jobs ───────────────────────────────────

async fn list_distillation_jobs(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed("jobs", training::list_distillation_jobs(pool).await)
}

async fn get_distillation_job(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::get_distillation_job(pool, &id).await,
        "Job not found",
    )
}

async fn delete_distillation_job(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_distillation_job(pool, &id).await,
        StatusCode::NO_CONTENT,
        "Job not found",
    )
}

async fn list_finetune_jobs(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed("jobs", training::list_finetune_jobs(pool).await)
}

async fn delete_finetune_job(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_finetune_job(pool, &id).await,
        StatusCode::NO_CONTENT,
        "Job not found",
    )
}

/// GET /api/v1/training/finetune/jobs/{id}/checkpoints — a bare array, by step.
async fn list_checkpoints(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::list_checkpoints(pool, &id).await)
}

async fn list_hyperparam_searches(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::list_hyperparam_searches(pool).await)
}

async fn get_hyperparam_search(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::get_hyperparam_search(pool, id).await,
        "Search not found",
    )
}

/// DELETE /api/v1/training/hyperparam/searches/{id} — cancels it; the record
/// stays.
async fn cancel_hyperparam_search(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::cancel_hyperparam_search(pool, id).await,
        Json(json!({ "ok": true })),
        "Search not found or already completed",
    )
}

#[derive(Deserialize)]
struct StatusQuery {
    status: Option<String>,
    limit: Option<i64>,
}

impl StatusQuery {
    fn limit(&self) -> i64 {
        Page {
            limit: self.limit,
            offset: None,
        }
        .limit(20)
    }
}

async fn list_pretrain_jobs(
    State(state): State<AppState>,
    Query(q): Query<StatusQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let jobs = training::list_pretrain_jobs(pool, TENANT, q.status.as_deref()).await;
    answer(jobs.map(|jobs| json!({ "total": jobs.len(), "items": jobs })))
}

async fn get_pretrain_job(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::get_pretrain_job(pool, TENANT, &id).await,
        "Job not found",
    )
}

async fn cancel_pretrain_job(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::cancel_pretrain_job(pool, TENANT, &id).await,
        Json(json!({ "ok": true })),
        "Job not found or not cancellable",
    )
}

async fn delete_pretrain_job(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_pretrain_job(pool, TENANT, &id).await,
        Json(json!({ "ok": true })),
        "Job not found",
    )
}

/// POST /api/v1/training/pretrain/jobs/{jobId}/progress — reported by the
/// container that trains.
async fn report_pretrain_progress(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(progress): Json<PretrainProgress>,
) -> Response {
    if let Some(status) = &progress.status
        && !training::PRETRAIN_STATUSES.contains(&status.as_str())
    {
        return bad_request("Unknown job status");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::update_pretrain_progress(pool, TENANT, &id, &progress).await,
        "Job not found",
    )
}

// ── Experiments ─────────────────────────────────────────────────────────

const EXPERIMENT_MISSING: &str = "Experiment not found";

fn check_experiment_status(status: Option<&str>) -> Result<(), Response> {
    match status {
        Some(s) if !training::EXPERIMENT_STATUSES.contains(&s) => Err(bad_request(
            "status must be draft, running, completed, failed or archived",
        )),
        _ => Ok(()),
    }
}

async fn create_experiment(
    State(state): State<AppState>,
    Json(new): Json<NewExperiment>,
) -> Response {
    if is_blank(&new.name) {
        return bad_request("name is required");
    }
    if let Err(response) = check_experiment_status(new.status.as_deref()) {
        return response;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match training::create_experiment(pool, &new).await {
        Err(e) if refers_elsewhere(&e) => bad_request("finetuneJobId names no fine-tuning job"),
        result => created(result),
    }
}

async fn list_experiments(State(state): State<AppState>, Query(q): Query<StatusQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let rows = training::list_experiments(pool, q.status.as_deref(), q.limit()).await;
    listed("experiments", rows)
}

async fn get_experiment(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(training::get_experiment(pool, id).await, EXPERIMENT_MISSING)
}

async fn update_experiment(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Json(patch): Json<ExperimentPatch>,
) -> Response {
    if let Err(response) = check_experiment_status(patch.status.as_deref()) {
        return response;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::update_experiment(pool, id, &patch).await,
        EXPERIMENT_MISSING,
    )
}

async fn delete_experiment(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_experiment(pool, id).await,
        StatusCode::NO_CONTENT,
        EXPERIMENT_MISSING,
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiffQuery {
    id_a: Option<Uuid>,
    id_b: Option<Uuid>,
}

/// The keys whose values differ, as `{ key: { a, b } }`.
fn differences(a: &Value, b: &Value) -> Map<String, Value> {
    let keys: BTreeSet<&String> = [a, b]
        .into_iter()
        .filter_map(Value::as_object)
        .flat_map(Map::keys)
        .collect();
    keys.into_iter()
        .filter(|key| a.get(*key) != b.get(*key))
        .map(|key| (key.clone(), json!({ "a": a.get(key), "b": b.get(key) })))
        .collect()
}

/// GET /api/v1/training/experiments/diff?idA=&idB=
async fn compare_experiments(
    State(state): State<AppState>,
    Query(q): Query<DiffQuery>,
) -> Response {
    let (Some(id_a), Some(id_b)) = (q.id_a, q.id_b) else {
        return bad_request("idA and idB are required");
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let (a, b) = match tokio::try_join!(
        training::get_experiment(pool, id_a),
        training::get_experiment(pool, id_b)
    ) {
        Ok((Some(a), Some(b))) => (a, b),
        Ok(_) => return error(StatusCode::NOT_FOUND, "One or both experiments not found"),
        Err(e) => return internal_error(e),
    };
    Json(json!({
        "hyperparamDiffs": differences(&a.hyperparameters, &b.hyperparameters),
        "metricDiffs": differences(&a.eval_metrics, &b.eval_metrics),
        "lossCurveA": a.loss_curve,
        "lossCurveB": b.loss_curve,
    }))
    .into_response()
}

// ── Model deployment ────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DeployBody {
    personality_id: Option<Uuid>,
    #[serde(default)]
    model_name: String,
    experiment_id: Option<Uuid>,
    finetune_job_id: Option<String>,
}

/// POST /api/v1/training/deploy — make an Ollama model the personality's
/// default, remembering the one it replaces.
async fn deploy_model(State(state): State<AppState>, Json(body): Json<DeployBody>) -> Response {
    let Some(personality_id) = body.personality_id else {
        return bad_request("personalityId is required");
    };
    let model = body.model_name.trim();
    if model.is_empty() {
        return bad_request("modelName is required");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let deployment = Deployment {
        provider: "ollama",
        model,
        experiment_id: body.experiment_id,
        finetune_job_id: body.finetune_job_id.as_deref(),
    };
    match training::deploy_model(pool, TENANT, personality_id, &deployment).await {
        Ok(Some(version)) => created(Ok(version)),
        Ok(None) => error(StatusCode::NOT_FOUND, "Personality not found"),
        Err(e) if refers_elsewhere(&e) => {
            bad_request("experimentId or finetuneJobId names nothing that exists")
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfPersonality {
    personality_id: Option<Uuid>,
}

/// POST /api/v1/training/deploy/rollback
async fn rollback_model(
    State(state): State<AppState>,
    Json(body): Json<OfPersonality>,
) -> Response {
    let Some(personality_id) = body.personality_id else {
        return bad_request("personalityId is required");
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::rollback_model(pool, TENANT, personality_id).await,
        "No previous model to rollback to",
    )
}

async fn list_model_versions(
    State(state): State<AppState>,
    Query(q): Query<OfPersonality>,
) -> Response {
    let Some(personality_id) = q.personality_id else {
        return bad_request("personalityId query param is required");
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed(
        "versions",
        training::list_model_versions(pool, personality_id).await,
    )
}

async fn get_model_version(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::get_model_version(pool, id).await,
        "Model version not found",
    )
}

// ── A/B tests ───────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AbTestQuery {
    personality_id: Option<Uuid>,
    status: Option<String>,
}

const NOT_RUNNING: &str = "A/B test not found or not running";

async fn list_ab_tests(State(state): State<AppState>, Query(q): Query<AbTestQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let tests = training::list_ab_tests(pool, q.personality_id, q.status.as_deref()).await;
    listed("tests", tests)
}

async fn get_ab_test(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(training::get_ab_test(pool, id).await, "A/B test not found")
}

async fn cancel_ab_test(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::end_ab_test(pool, id, "cancelled", None).await,
        NOT_RUNNING,
    )
}

#[derive(Deserialize)]
struct WinnerBody {
    winner: Option<String>,
}

async fn complete_ab_test(
    State(state): State<AppState>,
    Path(id): Path<Uuid>,
    Json(body): Json<WinnerBody>,
) -> Response {
    let Some(winner) = body.winner.filter(|w| w == "a" || w == "b") else {
        return bad_request("winner must be \"a\" or \"b\"");
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::end_ab_test(pool, id, "completed", Some(&winner)).await,
        NOT_RUNNING,
    )
}

/// The better side, once there are enough conversations and both are scored.
fn ab_test_winner(test: &AbTestRow) -> Option<&'static str> {
    if test.conversations_a + test.conversations_b < test.min_conversations {
        return None;
    }
    let (a, b) = (test.avg_quality_a?, test.avg_quality_b?);
    Some(if a >= b { "a" } else { "b" })
}

/// POST /api/v1/training/ab-tests/{id}/evaluate — how the sides compare now;
/// it does not end the test.
async fn evaluate_ab_test(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let test = training::refresh_ab_test_quality(pool, id).await;
    let evaluation = test.map(|test| {
        test.map(|test| {
            json!({
                "winner": ab_test_winner(&test),
                "avgQualityA": test.avg_quality_a,
                "avgQualityB": test.avg_quality_b,
                "totalA": test.conversations_a,
                "totalB": test.conversations_b,
            })
        })
    });
    found(evaluation, "A/B test not found")
}

// ── Judge ───────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EvalDatasetBody {
    #[serde(default)]
    name: String,
    #[serde(default)]
    samples: Vec<EvalSample>,
    personality_id: Option<Uuid>,
    judge_prompt: Option<String>,
    judge_model: Option<String>,
}

/// POST /api/v1/training/judge/datasets — 201; the same samples again answer
/// the dataset that already holds them.
async fn create_eval_dataset(
    State(state): State<AppState>,
    Json(body): Json<EvalDatasetBody>,
) -> Response {
    if is_blank(&body.name) {
        return bad_request("name is required");
    }
    if body.samples.is_empty() {
        return bad_request("samples array is required and must be non-empty");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let mut canonical: Vec<&EvalSample> = body.samples.iter().collect();
    canonical.sort_by(|a, b| (&a.prompt, &a.gold).cmp(&(&b.prompt, &b.gold)));
    // Spelled as the TS gateway spelled it, so that its datasets are found.
    let canonical = serde_json::to_vec(&canonical).expect("samples are text");
    let content_hash = crypto::sha256(&canonical);
    let dataset = NewEvalDataset {
        name: &body.name,
        personality_id: body.personality_id,
        content_hash: &content_hash,
        samples: &body.samples,
        judge_prompt: body.judge_prompt.as_deref(),
        judge_model: body.judge_model.as_deref(),
    };
    created(training::create_eval_dataset(pool, &dataset).await)
}

async fn list_eval_datasets(
    State(state): State<AppState>,
    Query(q): Query<OfPersonality>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed(
        "datasets",
        training::list_eval_datasets(pool, q.personality_id).await,
    )
}

async fn get_eval_dataset(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::get_eval_dataset(pool, id).await,
        "Dataset not found",
    )
}

async fn delete_eval_dataset(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_eval_dataset(pool, id).await,
        StatusCode::NO_CONTENT,
        "Dataset not found",
    )
}

async fn list_eval_runs(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed("runs", training::list_eval_runs(pool).await)
}

async fn get_eval_run(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed("scores", training::eval_run_scores(pool, id).await)
}

async fn delete_eval_run(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_eval_run(pool, id).await,
        StatusCode::NO_CONTENT,
        "Eval run not found",
    )
}

async fn list_comparisons(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed("comparisons", training::list_comparisons(pool).await)
}

async fn get_comparison(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed("results", training::comparison_results(pool, id).await)
}

// ── Preference pairs ────────────────────────────────────────────────────

async fn create_preference(
    State(state): State<AppState>,
    Json(new): Json<NewPreferencePair>,
) -> Response {
    for (field, value) in [
        ("prompt", &new.prompt),
        ("chosen", &new.chosen),
        ("rejected", &new.rejected),
        ("source", &new.source),
    ] {
        if is_blank(value) {
            return bad_request(&format!("{field} is required"));
        }
    }
    if !training::PREFERENCE_SOURCES.contains(&new.source.as_str()) {
        return bad_request("source must be annotation, comparison, multi_turn or constitutional");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    created(training::create_preference_pair(pool, &new).await)
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct SideBySideRating {
    prompt: String,
    response_a: String,
    response_b: String,
    winner: String,
    personality_id: Option<Uuid>,
    annotator_id: Option<String>,
}

/// POST /api/v1/training/side-by-side/rate — 201 with the preference pair the
/// choice between two answers makes.
async fn rate_side_by_side(
    State(state): State<AppState>,
    Json(rating): Json<SideBySideRating>,
) -> Response {
    for (field, value) in [
        ("prompt", &rating.prompt),
        ("responseA", &rating.response_a),
        ("responseB", &rating.response_b),
    ] {
        if is_blank(value) {
            return bad_request(&format!("{field} is required"));
        }
    }
    let (chosen, rejected) = match rating.winner.as_str() {
        "a" => (rating.response_a, rating.response_b),
        "b" => (rating.response_b, rating.response_a),
        _ => return bad_request("winner must be \"a\" or \"b\""),
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let pair = NewPreferencePair {
        prompt: rating.prompt,
        chosen,
        rejected,
        source: "comparison".into(),
        personality_id: rating.personality_id,
        annotator_id: rating.annotator_id,
        ..Default::default()
    };
    created(training::create_preference_pair(pool, &pair).await)
}

async fn list_preferences(
    State(state): State<AppState>,
    Query(filter): Query<PreferenceFilter>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let pairs = training::list_preference_pairs(pool, &filter, page.limit(20), page.offset()).await;
    listed("pairs", pairs)
}

async fn delete_preference(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_preference_pair(pool, id).await,
        StatusCode::NO_CONTENT,
        "Preference pair not found",
    )
}

fn dpo_line(pair: &PreferencePairRow) -> String {
    let line = json!({
        "prompt": pair.prompt, "chosen": pair.chosen, "rejected": pair.rejected,
    });
    format!("{line}\n")
}

/// POST /api/v1/training/preferences/export — the matching pairs as DPO JSONL.
async fn export_preferences(
    State(state): State<AppState>,
    filter: Option<Json<PreferenceFilter>>,
) -> Response {
    let Json(filter) = filter.unwrap_or_default();
    let pool = match export_pool(&state).await {
        Ok(pool) => pool,
        Err(refusal) => return refusal,
    };
    let start = (DateTime::UNIX_EPOCH, Uuid::nil());
    let pages = stream::try_unfold(start, move |after| {
        let (pool, filter) = (pool.clone(), filter.clone());
        async move {
            let page =
                training::export_preference_pairs(&pool, &filter, &after, EXPORT_PAGE).await?;
            Ok(page.last().map(|last| {
                let next = (last.created_at, last.id);
                (page.iter().map(dpo_line).collect::<String>(), next)
            }))
        }
    });
    download(format!("dpo-export-{}.jsonl", today()), JSONL, pages).await
}

// ── Curated datasets ────────────────────────────────────────────────────

/// POST /api/v1/training/curated-datasets/preview — how many conversations
/// the rules select, and about how many tokens they hold.
async fn preview_curation(
    State(state): State<AppState>,
    rules: Option<Json<CurationRules>>,
) -> Response {
    let Json(rules) = rules.unwrap_or_default();
    if rules.exclude_tool_errors || rules.dedup_threshold.is_some() {
        return not_implemented(
            "excludeToolErrors and dedupThreshold cannot be applied: failed tool calls are not \
             recorded with a conversation, and there is no duplicate detection",
        );
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::preview_curation(pool, TENANT, &rules).await)
}

async fn list_curated_datasets(
    State(state): State<AppState>,
    Query(q): Query<StatusQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let rows = training::list_curated_datasets(pool, q.status.as_deref(), q.limit()).await;
    listed("datasets", rows)
}

async fn get_curated_dataset(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::get_curated_dataset(pool, id).await,
        "Curated dataset not found",
    )
}

async fn delete_curated_dataset(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_curated_dataset(pool, id).await,
        StatusCode::NO_CONTENT,
        "Curated dataset not found",
    )
}

// ── Conversation quality ────────────────────────────────────────────────

async fn list_quality(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let limit = page.limit.filter(|l| *l >= 1).unwrap_or(100).min(1000);
    listed(
        "conversations",
        training::list_conversation_quality(pool, limit).await,
    )
}

/// POST /api/v1/training/quality/score — `{ scored }`, how many conversations
/// got their first score.
async fn score_quality(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let scored = training::score_conversations(pool).await;
    answer(scored.map(|scored| json!({ "scored": scored })))
}

// ── Computer use ────────────────────────────────────────────────────────

async fn create_episode(State(state): State<AppState>, Json(new): Json<NewEpisode>) -> Response {
    for (field, value) in [
        ("sessionId", &new.session_id),
        ("skillName", &new.skill_name),
        ("actionType", &new.action_type),
    ] {
        if is_blank(value) {
            return bad_request(&format!("{field} is required"));
        }
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let id = Uuid::now_v7().to_string();
    created(training::create_episode(pool, &id, &new).await)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EpisodeQuery {
    skill_name: Option<String>,
    session_id: Option<String>,
}

async fn list_episodes(
    State(state): State<AppState>,
    Query(q): Query<EpisodeQuery>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let episodes = training::list_episodes(
        pool,
        q.skill_name.as_deref(),
        q.session_id.as_deref(),
        page.limit(100),
    )
    .await;
    listed("episodes", episodes)
}

async fn delete_episode(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_episode(pool, &id).await,
        StatusCode::NO_CONTENT,
        "Episode not found",
    )
}

/// GET /api/v1/training/computer-use/stats — `{ skillBreakdown, totals }`.
async fn episode_stats(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let stats = training::episode_stats(pool).await;
    answer(stats.map(|skills| {
        let total: i64 = skills.iter().map(|s| s.episode_count).sum();
        let reward: f64 = skills
            .iter()
            .map(|s| s.avg_reward * s.episode_count as f64)
            .sum();
        json!({
            "totals": {
                "totalEpisodes": total,
                "avgReward": if total > 0 { reward / total as f64 } else { 0.0 },
            },
            "skillBreakdown": skills,
        })
    }))
}

// ── Pipeline approvals and lineage ──────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApprovalQuery {
    status: Option<String>,
    run_id: Option<String>,
}

async fn list_approvals(State(state): State<AppState>, Query(q): Query<ApprovalQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let requests = training::list_approvals(pool, q.status.as_deref(), q.run_id.as_deref()).await;
    listed("requests", requests)
}

async fn get_approval(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(
        training::get_approval(pool, &id).await,
        "Approval request not found",
    )
}

#[derive(Default, Deserialize)]
struct Decision {
    reason: Option<String>,
}

/// Decided in the name of whoever is signed in, not of a name in the body.
async fn decide(
    state: &AppState,
    auth: Option<Extension<AuthContext>>,
    id: &str,
    body: Option<Json<Decision>>,
    status: &str,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let decided_by = auth.map(|Extension(a)| a.user_id);
    let reason = body.and_then(|Json(decision)| decision.reason);
    changed(
        training::decide_approval(pool, id, status, decided_by.as_deref(), reason.as_deref()).await,
        Json(json!({ status: true })),
        "Approval request not found or already decided",
    )
}

/// POST /api/v1/training/approvals/{id}/approve — `{ approved: true }`.
async fn approve(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
    body: Option<Json<Decision>>,
) -> Response {
    decide(&state, auth, &id, body, "approved").await
}

/// POST /api/v1/training/approvals/{id}/reject — `{ rejected: true }`.
async fn reject(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
    body: Option<Json<Decision>>,
) -> Response {
    decide(&state, auth, &id, body, "rejected").await
}

/// Each stage a pipeline run got to, `null` where it did not.
fn lineage(row: &LineageRow) -> Value {
    let ms = |t: Option<DateTime<Utc>>| t.map_or(0, |t| t.timestamp_millis());
    json!({
        "id": row.id,
        "workflowRunId": row.workflow_run_id,
        "workflowId": row.workflow_id,
        "dataset": row.dataset_id.as_ref().map(|id| json!({
            "datasetId": id,
            "path": row.dataset_path.as_deref().unwrap_or_default(),
            "sampleCount": row.dataset_sample_count.unwrap_or(0),
            "filters": row.dataset_filters,
            "snapshotAt": ms(row.dataset_snapshotted_at),
        })),
        "trainingJob": row.training_job_id.as_ref().map(|id| json!({
            "jobId": id,
            "jobType": row.training_job_type.as_deref().unwrap_or("distillation"),
            "jobStatus": row.training_job_status.as_deref().unwrap_or("unknown"),
        })),
        "evaluation": row.eval_id.as_ref().map(|id| json!({
            "evalId": id,
            "metrics": row.eval_metrics.clone().unwrap_or_else(|| json!({})),
            "completedAt": ms(row.eval_completed_at),
        })),
        "deployment": row.deployed_model_version.as_ref().map(|version| json!({
            "modelVersion": version,
            "personalityId": row.deployed_personality_id.as_deref().unwrap_or_default(),
            "deployedAt": ms(row.deployed_at),
        })),
        "createdAt": row.created_at.timestamp_millis(),
        "updatedAt": row.updated_at.timestamp_millis(),
    })
}

async fn list_lineage(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let records = training::list_lineage(pool).await;
    listed(
        "records",
        records.map(|rows| rows.iter().map(lineage).collect()),
    )
}

async fn get_lineage(State(state): State<AppState>, Path(run_id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let record = training::get_lineage_by_run(pool, &run_id).await;
    found(
        record.map(|row| row.as_ref().map(lineage)),
        "Lineage record not found",
    )
}

// ── Continual learning ──────────────────────────────────────────────────

async fn list_refresh_jobs(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::list_refresh_jobs(pool).await)
}

async fn delete_refresh_job(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    changed(
        training::delete_refresh_job(pool, id).await,
        Json(json!({ "ok": true })),
        "Job not found",
    )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BaselineBody {
    personality_id: Option<Uuid>,
    threshold: Option<f64>,
}

/// POST /api/v1/training/drift/baselines — 201 with the personality's normal
/// conversation quality, or 409 while none of its conversations is scored.
async fn create_drift_baseline(
    State(state): State<AppState>,
    Json(body): Json<BaselineBody>,
) -> Response {
    let Some(personality_id) = body.personality_id else {
        return bad_request("personalityId is required");
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let threshold = body.threshold.unwrap_or(0.15);
    match training::create_drift_baseline(pool, personality_id, threshold).await {
        Ok(Some(baseline)) => created(Ok(baseline)),
        Ok(None) => error(
            StatusCode::CONFLICT,
            "No conversation of this personality is scored yet; score them first",
        ),
        Err(e) => internal_error(e),
    }
}

async fn list_drift_baselines(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::list_drift_baselines(pool).await)
}

async fn list_drift_snapshots(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::list_drift_snapshots(pool, id).await)
}

/// POST /api/v1/training/drift/check — `{ snapshots }`, one for each baseline
/// with at least five conversations scored since.
async fn check_drift(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    listed("snapshots", training::check_drift(pool).await)
}

async fn list_online_updates(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    answer(training::list_online_updates(pool).await)
}

async fn get_online_update(State(state): State<AppState>, Path(id): Path<Uuid>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    found(training::get_online_update(pool, id).await, "Job not found")
}
