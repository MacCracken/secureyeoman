//! Agent replay routes — inspection of execution traces.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::respond::{db_unavailable, error, internal_error, not_implemented};
use crate::db::agent_replay::{self, TraceFilter, TraceRow};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/agent-replay/traces", get(list_traces))
        .route(
            "/api/v1/agent-replay/traces/{id}",
            get(get_trace).delete(delete_trace),
        )
        .route("/api/v1/agent-replay/traces/{id}/chain", get(get_chain))
        .route(
            "/api/v1/agent-replay/traces/{id}/replay",
            post(replay_trace),
        )
        .route("/api/v1/agent-replay/traces/{id}/summary", get(get_summary))
        .route("/api/v1/agent-replay/diff", get(diff_traces))
}

fn not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Trace not found")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    conversation_id: Option<String>,
    personality_id: Option<String>,
    is_replay: Option<bool>,
    /// Separated by commas.
    tags: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/agent-replay/traces — `{ items, total }`, newest first and
/// without their steps.
async fn list_traces(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let filter = TraceFilter {
        conversation_id: q.conversation_id,
        personality_id: q.personality_id,
        is_replay: q.is_replay,
        tags: q
            .tags
            .filter(|tags| !tags.is_empty())
            .map(|tags| tags.split(',').map(str::to_string).collect()),
    };
    let limit = q.limit.filter(|limit| *limit >= 1).unwrap_or(50).min(200);
    let offset = q.offset.unwrap_or(0).max(0);
    match agent_replay::list_traces(pool, &filter, limit, offset).await {
        Ok((items, total)) => Json(json!({ "items": items, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agent-replay/traces/{id} — the trace itself.
async fn get_trace(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agent_replay::get_trace(pool, &id).await {
        Ok(Some(trace)) => Json(trace).into_response(),
        Ok(None) => not_found(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/agent-replay/traces/{id} — `{ ok: true }`.
async fn delete_trace(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agent_replay::delete_trace(pool, &id).await {
        Ok(true) => Json(json!({ "ok": true })).into_response(),
        Ok(false) => not_found(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/agent-replay/traces/{id}/chain — `{ chain }`: the trace and
/// those it is a replay of, the original first.
async fn get_chain(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agent_replay::replay_chain(pool, &id).await {
        Ok(chain) if chain.is_empty() => not_found(),
        Ok(chain) => Json(json!({ "chain": chain })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/agent-replay/traces/{id}/replay — 501: nothing here can run a
/// recorded conversation again.
async fn replay_trace(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match agent_replay::get_trace(pool, &id).await {
        Ok(Some(_)) => {
            not_implemented("Replaying a trace needs the replay engine, which this server lacks")
        }
        Ok(None) => not_found(),
        Err(e) => internal_error(e),
    }
}

/// The steps of a trace that are of one type.
fn steps_of<'a>(steps: &'a [Value], kind: &'a str) -> impl Iterator<Item = &'a Value> {
    steps.iter().filter(move |step| step["type"] == kind)
}

fn steps(trace: &TraceRow) -> &[Value] {
    trace.steps.as_array().map_or(&[], Vec::as_slice)
}

/// GET /api/v1/agent-replay/traces/{id}/summary
async fn get_summary(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let trace = match agent_replay::get_trace(pool, &id).await {
        Ok(Some(trace)) => trace,
        Ok(None) => return not_found(),
        Err(e) => return internal_error(e),
    };
    Json(summary(&trace)).into_response()
}

fn summary(trace: &TraceRow) -> Value {
    let steps = steps(trace);
    let mut tool_names: Vec<&str> = Vec::new();
    for name in steps_of(steps, "tool_call").filter_map(|step| step["toolName"].as_str()) {
        if !tool_names.contains(&name) {
            tool_names.push(name);
        }
    }
    let mut summary = json!({
        "id": trace.id,
        "model": trace.model,
        "provider": trace.provider,
        "success": trace.success,
        "totalDurationMs": trace.total_duration_ms,
        "totalTokens": total_tokens(trace),
        "totalCostUsd": trace.total_cost_usd,
        "stepCount": steps.len(),
        "llmCallCount": steps_of(steps, "llm_call").count(),
        "toolCallCount": steps_of(steps, "tool_call").count(),
        "guardCheckCount": steps_of(steps, "guard_check").count(),
        "errorCount": steps_of(steps, "error").count(),
        "toolNames": tool_names,
        "blockedTools": steps_of(steps, "tool_call").filter(|step| step["blocked"] == true).count(),
        "isReplay": trace.is_replay,
    });
    if let Some(source) = &trace.source_trace_id {
        summary["sourceTraceId"] = json!(source);
    }
    summary
}

fn total_tokens(trace: &TraceRow) -> i64 {
    i64::from(trace.total_input_tokens) + i64::from(trace.total_output_tokens)
}

// ── Diff ────────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiffQuery {
    #[serde(default)]
    trace_a: String,
    #[serde(default)]
    trace_b: String,
}

/// GET /api/v1/agent-replay/diff?traceA=…&traceB=… — what B did otherwise.
async fn diff_traces(State(state): State<AppState>, Query(q): Query<DiffQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if q.trace_a.is_empty() || q.trace_b.is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "traceA and traceB query params required",
        );
    }
    let a = match agent_replay::get_trace(pool, &q.trace_a).await {
        Ok(Some(trace)) => trace,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Trace A not found"),
        Err(e) => return internal_error(e),
    };
    let b = match agent_replay::get_trace(pool, &q.trace_b).await {
        Ok(Some(trace)) => trace,
        Ok(None) => return error(StatusCode::NOT_FOUND, "Trace B not found"),
        Err(e) => return internal_error(e),
    };
    Json(TraceDiff::new(&a, &b)).into_response()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TraceDiff<'a> {
    trace_a: TraceName<'a>,
    trace_b: TraceName<'a>,
    output_match: bool,
    tool_call_diffs: Vec<ToolCallDiff<'a>>,
    duration_diff_ms: i64,
    token_diff: i64,
    cost_diff: f64,
    step_alignment: Vec<StepAlignment<'a>>,
}

#[derive(Serialize)]
struct TraceName<'a> {
    id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<&'a str>,
    model: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolCallDiff<'a> {
    tool_name: &'a Value,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail_a: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail_b: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct StepAlignment<'a> {
    index_a: Option<&'a Value>,
    index_b: Option<&'a Value>,
    r#type: &'a Value,
    r#match: &'static str,
    summary: String,
}

impl<'a> TraceName<'a> {
    fn new(trace: &'a TraceRow) -> Self {
        Self {
            id: &trace.id,
            label: trace.label.as_deref(),
            model: &trace.model,
        }
    }
}

impl<'a> TraceDiff<'a> {
    fn new(a: &'a TraceRow, b: &'a TraceRow) -> Self {
        Self {
            trace_a: TraceName::new(a),
            trace_b: TraceName::new(b),
            output_match: a.output == b.output,
            tool_call_diffs: diff_tool_calls(steps(a), steps(b)),
            duration_diff_ms: b.total_duration_ms - a.total_duration_ms,
            token_diff: total_tokens(b) - total_tokens(a),
            cost_diff: b.total_cost_usd - a.total_cost_usd,
            step_alignment: align_steps(steps(a), steps(b)),
        }
    }
}

/// Each tool call of A next to the first one of B to the same tool that is
/// not taken yet.
fn diff_tool_calls<'a>(a: &'a [Value], b: &'a [Value]) -> Vec<ToolCallDiff<'a>> {
    let plain = |tool_name, status| ToolCallDiff {
        tool_name,
        status,
        detail_a: None,
        detail_b: None,
    };
    let start = |result: &Value| {
        let text = result.as_str().unwrap_or_default();
        text.chars().take(200).collect::<String>()
    };
    let mut left: Vec<&Value> = steps_of(b, "tool_call").collect();
    let mut diffs = Vec::new();
    for call in steps_of(a, "tool_call") {
        let name = &call["toolName"];
        let Some(found) = left.iter().position(|other| other["toolName"] == *name) else {
            diffs.push(plain(name, "removed_in_b"));
            continue;
        };
        let other = left.remove(found);
        diffs.push(if call["args"] != other["args"] {
            ToolCallDiff {
                detail_a: Some(call["args"].to_string()),
                detail_b: Some(other["args"].to_string()),
                ..plain(name, "args_differ")
            }
        } else if call["result"] != other["result"] {
            ToolCallDiff {
                detail_a: Some(start(&call["result"])),
                detail_b: Some(start(&other["result"])),
                ..plain(name, "result_differ")
            }
        } else {
            plain(name, "same")
        });
    }
    diffs.extend(
        left.iter()
            .map(|call| plain(&call["toolName"], "added_in_b")),
    );
    diffs
}

/// The steps of both by position, which is enough for traces that ran one
/// step after the other.
fn align_steps<'a>(a: &'a [Value], b: &'a [Value]) -> Vec<StepAlignment<'a>> {
    (0..a.len().max(b.len()))
        .filter_map(|i| {
            let (r#match, summary) = match (a.get(i), b.get(i)) {
                (Some(a), Some(b)) if a["type"] != b["type"] => (
                    "different",
                    format!("A: {} vs B: {}", step_summary(a), step_summary(b)),
                ),
                (Some(a), Some(b)) if steps_equal(a, b) => ("exact", step_summary(a)),
                (Some(a), Some(_)) => ("similar", format!("{} (differs)", step_summary(a))),
                (Some(a), None) => ("missing_b", format!("Only in A: {}", step_summary(a))),
                (None, Some(b)) => ("missing_a", format!("Only in B: {}", step_summary(b))),
                (None, None) => return None,
            };
            Some(StepAlignment {
                index_a: a.get(i).map(|step| &step["index"]),
                index_b: b.get(i).map(|step| &step["index"]),
                r#type: &a.get(i).or(b.get(i))?["type"],
                r#match,
                summary,
            })
        })
        .collect()
}

fn step_summary(step: &Value) -> String {
    let text = |key: &str| step[key].as_str().unwrap_or("?");
    let count = |key: &str| step[key].as_i64().unwrap_or(0);
    match text("type") {
        "llm_call" => format!(
            "LLM call ({}, {} tokens)",
            text("model"),
            count("inputTokens") + count("outputTokens")
        ),
        "tool_call" => {
            let blocked = if step["blocked"] == true {
                " [BLOCKED]"
            } else {
                ""
            };
            let failed = if step["isError"] == true {
                " [ERROR]"
            } else {
                ""
            };
            format!("Tool: {}{blocked}{failed}", text("toolName"))
        }
        "guard_check" => format!(
            "Guard: {} ({}, {} findings)",
            text("guardName"),
            if step["passed"] == true {
                "passed"
            } else {
                "BLOCKED"
            },
            count("findingCount")
        ),
        "brain_retrieval" => format!(
            "Brain: {} memories, {} knowledge ({})",
            count("memoriesUsed"),
            count("knowledgeUsed"),
            text("retrievalMode")
        ),
        "error" => {
            let message: String = text("message").chars().take(100).collect();
            format!("Error: {message}")
        }
        other => other.to_string(),
    }
}

/// Whether two steps of the same type did the same.
fn steps_equal(a: &Value, b: &Value) -> bool {
    let same = |keys: [&str; 2]| keys.iter().all(|key| a[*key] == b[*key]);
    match a["type"].as_str() {
        Some("tool_call") => same(["toolName", "args"]),
        Some("llm_call") => same(["model", "responseText"]),
        Some("guard_check") => same(["guardName", "passed"]),
        _ => false,
    }
}
