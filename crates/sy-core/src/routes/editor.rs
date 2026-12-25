//! Editor routes — passages of code marked as training data. Searching and
//! replacing in the workspace need the sandbox and are not implemented.

use axum::extract::{Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::json;

use super::not_implemented;
use crate::auth::middleware::AuthContext;
use crate::db::editor::{self, AnnotationRow, NewAnnotation};
use crate::routes::audit::csv_safe;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/editor/search", post(editor_search))
        .route("/api/v1/editor/replace", post(editor_replace))
        .route(
            "/api/v1/editor/annotations",
            get(list_annotations).post(create_annotation),
        )
        .route("/api/v1/editor/annotations/export", get(export_annotations))
        .route("/api/v1/editor/annotations/{id}", delete(delete_annotation))
}

const LABELS: &[&str] = &["good", "bad", "instruction", "response"];

/// The most annotations one answer holds.
const MAX_ANNOTATIONS: i64 = 10_000;

/// POST /api/v1/editor/search — an empty result would read as "no matches".
async fn editor_search() -> Response {
    not_implemented("Searching the workspace")
}

/// POST /api/v1/editor/replace
async fn editor_replace() -> Response {
    not_implemented("Replacing in the workspace")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AnnotationQuery {
    file_path: Option<String>,
    personality_id: Option<String>,
}

/// GET /api/v1/editor/annotations — newest first; `{ annotations }`.
async fn list_annotations(
    State(state): State<AppState>,
    Query(q): Query<AnnotationQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let file = q.file_path.as_deref();
    let personality = q.personality_id.as_deref();
    match editor::list_annotations(pool, file, personality, MAX_ANNOTATIONS).await {
        Ok(annotations) => Json(json!({ "annotations": annotations })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/editor/annotations — 201 `{ annotation }`.
async fn create_annotation(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<NewAnnotation>,
) -> Response {
    if body.file_path.is_empty() {
        return bad_request("filePath is required");
    }
    if body.selected_text.is_empty() {
        return bad_request("selectedText is required");
    }
    if !LABELS.contains(&body.label.as_str()) {
        return bad_request(format!("label must be one of: {}", LABELS.join(", ")));
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let created_by = auth.as_ref().map(|Extension(ctx)| ctx.user_id.as_str());
    match editor::create_annotation(pool, &body, created_by).await {
        Ok(annotation) => (
            StatusCode::CREATED,
            Json(json!({ "annotation": annotation })),
        )
            .into_response(),
        Err(e) => internal_error(e),
    }
}

async fn delete_annotation(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match editor::delete_annotation(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Annotation"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ExportQuery {
    personality_id: Option<String>,
    format: Option<String>,
}

/// GET /api/v1/editor/annotations/export — a training dataset, as `?format=`
/// jsonl (default) or csv.
async fn export_annotations(
    State(state): State<AppState>,
    Query(q): Query<ExportQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let personality = q.personality_id.as_deref();
    let rows = match editor::list_annotations(pool, None, personality, MAX_ANNOTATIONS).await {
        Ok(rows) => rows,
        Err(e) => return internal_error(e),
    };
    let (content_type, disposition, body) = if q.format.as_deref() == Some("csv") {
        (
            "text/csv",
            "attachment; filename=\"annotations.csv\"",
            as_csv(&rows),
        )
    } else {
        (
            "application/jsonl",
            "attachment; filename=\"annotations.jsonl\"",
            as_jsonl(&rows),
        )
    };
    (
        [
            (header::CONTENT_TYPE, content_type),
            (header::CONTENT_DISPOSITION, disposition),
        ],
        body,
    )
        .into_response()
}

/// Instructions and responses become chat turns, the rest labelled text.
fn as_jsonl(rows: &[AnnotationRow]) -> String {
    let lines: Vec<String> = rows
        .iter()
        .map(|row| {
            let metadata = json!({
                "file": row.file_path,
                "lines": format!("{}-{}", row.start_line, row.end_line),
                "note": row.note,
            });
            match row.label.as_str() {
                "instruction" => {
                    json!({ "role": "user", "content": row.selected_text, "metadata": metadata })
                }
                "response" => json!({
                    "role": "assistant", "content": row.selected_text, "metadata": metadata,
                }),
                label => json!({ "text": row.selected_text, "label": label, "metadata": metadata }),
            }
            .to_string()
        })
        .collect();
    lines.join("\n")
}

fn as_csv(rows: &[AnnotationRow]) -> String {
    let mut csv = String::from("file,startLine,endLine,label,note,text\n");
    let lines: Vec<String> = rows
        .iter()
        .map(|row| {
            format!(
                "{},{},{},{},{},{}",
                csv_field(&row.file_path),
                row.start_line,
                row.end_line,
                csv_field(&row.label),
                csv_field(row.note.as_deref().unwrap_or("")),
                csv_field(&row.selected_text),
            )
        })
        .collect();
    csv.push_str(&lines.join("\n"));
    csv
}

fn csv_field(value: &str) -> String {
    format!("\"{}\"", csv_safe(value))
}
