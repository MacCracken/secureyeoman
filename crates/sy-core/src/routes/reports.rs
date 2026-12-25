//! Report routes — audit reports in the TS gateway's shapes. A report is
//! rendered when it is requested, from the audit log and the task history,
//! and kept so it can be downloaded again. Reading one is reading the audit
//! log, so generating and downloading need `audit:export` (see
//! `auth::permissions`).

use axum::extract::{Extension, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::json;

use crate::auth::middleware::AuthContext;
use crate::db::audit::{self, AuditEntryRow, EntryFilter};
use crate::db::reports::{self, NewReport, TaskLine};
use crate::routes::Page;
use crate::routes::audit::csv_safe;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/reports", get(list_reports))
        .route("/api/v1/reports/generate", post(generate_report))
        .route("/api/v1/reports/{id}", get(get_report))
        .route("/api/v1/reports/{id}/download", get(download_report))
}

/// GET /api/v1/reports — `{ reports, total }`, newest first.
async fn list_reports(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match reports::list_reports(pool, page.limit(100), page.offset()).await {
        Ok((rows, total)) => Json(json!({ "reports": rows, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// The TS `AuditReportOptions`.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GenerateReportRequest {
    title: Option<String>,
    format: Option<String>,
    /// Unix milliseconds.
    from: Option<i64>,
    to: Option<i64>,
    #[serde(default)]
    event_types: Vec<String>,
    #[serde(default)]
    severities: Vec<String>,
    max_entries: Option<i64>,
}

/// Tasks listed in a report (the TS limit).
const MAX_TASKS: i64 = 1000;

/// POST /api/v1/reports/generate — `201 { report }`: the newest `maxEntries`
/// (10,000) matching audit entries, the task history and whether the audit
/// chain verifies, as json, html or csv.
async fn generate_report(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<GenerateReportRequest>,
) -> Response {
    let title = body.title.as_deref().unwrap_or("Audit Report");
    if title.trim().is_empty() || title.chars().count() > 200 {
        return bad_request("title must be 1-200 characters");
    }
    let format = body.format.as_deref().unwrap_or("json");
    if !["json", "html", "csv"].contains(&format) {
        return bad_request("format must be one of: json, html, csv");
    }
    let max_entries = body.max_entries.unwrap_or(10_000);
    if !(1..=100_000).contains(&max_entries) {
        return bad_request("maxEntries must be between 1 and 100000");
    }
    let (Some(pool), Some(trail)) = (state.db(), state.audit()) else {
        return db_unavailable();
    };
    let filter = EntryFilter {
        from: body.from,
        to: body.to,
        events: body.event_types.iter().map(String::as_str).collect(),
        levels: body.severities.iter().map(String::as_str).collect(),
        ..Default::default()
    };
    let data = async {
        let chain_valid = trail.verify(pool).await?.valid;
        let (mut entries, _) = audit::list_entries(pool, &filter, max_entries, 0).await?;
        entries.reverse();
        let tasks = reports::list_tasks(pool, MAX_TASKS).await?;
        Ok(ReportData {
            generated_at: chrono::Utc::now(),
            chain_valid,
            entries,
            tasks,
        })
    };
    let data = match data.await {
        Ok(data) => data,
        Err(e) => return internal_error(e),
    };
    let content = match format {
        "html" => data.html(title),
        "csv" => data.csv(),
        _ => data.json(title),
    };
    let report = NewReport {
        title,
        format,
        generated_at: data.generated_at.timestamp_millis(),
        entry_count: (data.entries.len() + data.tasks.len()) as i32,
        content: &content,
        created_by: auth.as_ref().map(|Extension(a)| a.user_id.as_str()),
    };
    match reports::create_report(pool, &report).await {
        Ok(row) => (StatusCode::CREATED, Json(json!({ "report": row }))).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/reports/{id} — `{ report }`, without the content.
async fn get_report(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match reports::get_report(pool, &id).await {
        Ok(Some(row)) => Json(json!({ "report": row })).into_response(),
        Ok(None) => not_found("Report"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/reports/{id}/download — the report itself, as a file.
async fn download_report(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match reports::report_content(pool, &id).await {
        Ok(Some((format, content))) => {
            let content_type = match format.as_str() {
                "html" => "text/html; charset=utf-8",
                "csv" => "text/csv; charset=utf-8",
                _ => "application/json",
            };
            (
                [
                    (header::CONTENT_TYPE, content_type.to_string()),
                    (
                        header::CONTENT_DISPOSITION,
                        // A stored report's id is one of our UUIDs.
                        format!("attachment; filename=\"report-{id}.{format}\""),
                    ),
                ],
                content,
            )
                .into_response()
        }
        Ok(None) => not_found("Report"),
        Err(e) => internal_error(e),
    }
}

// ── Rendering (TS `templates.ts`) ────────────────────────────────────────

struct ReportData {
    generated_at: chrono::DateTime<chrono::Utc>,
    chain_valid: bool,
    entries: Vec<AuditEntryRow>,
    tasks: Vec<TaskLine>,
}

fn iso(ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ms)
        .map(|t| t.to_rfc3339())
        .unwrap_or_default()
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

/// Rows of the audit and task tables, before escaping.
type Cells = [String; 5];

impl ReportData {
    fn entry_cells(&self) -> impl Iterator<Item = Cells> {
        self.entries.iter().map(|e| {
            [
                e.id.clone(),
                e.event.clone(),
                e.level.clone(),
                e.message.clone(),
                iso(e.timestamp),
            ]
        })
    }

    fn task_cells(&self) -> impl Iterator<Item = Cells> {
        self.tasks.iter().map(|t| {
            [
                t.id.clone(),
                t.name.clone(),
                t.r#type.clone(),
                t.status.clone(),
                iso(t.created_at),
            ]
        })
    }

    fn json(&self, title: &str) -> String {
        let entries: Vec<_> = self.entries.iter().map(AuditEntryRow::to_wire).collect();
        format!(
            "{:#}",
            json!({
                "title": title,
                "generatedAt": self.generated_at.timestamp_millis(),
                "chainValid": self.chain_valid,
                "auditEntries": entries,
                "tasks": self.tasks,
            })
        )
    }

    fn csv(&self) -> String {
        let line = |cells: Cells| cells.map(|c| format!("\"{}\"", csv_safe(&c))).join(",");
        let mut lines = vec![
            "# Audit Log".to_string(),
            "id,event,level,message,timestamp".to_string(),
        ];
        lines.extend(self.entry_cells().map(line));
        lines.extend([
            String::new(),
            "# Task History".to_string(),
            "id,name,type,status,createdAt".to_string(),
        ]);
        lines.extend(self.task_cells().map(line));
        lines.join("\n")
    }

    fn html(&self, title: &str) -> String {
        fn table(heads: [&str; 5], rows: impl Iterator<Item = Cells>, empty: &str) -> String {
            let rows: Vec<String> = rows
                .map(|cells| {
                    format!(
                        "<tr>{}</tr>",
                        cells
                            .map(|c| format!("<td>{}</td>", escape_html(&c)))
                            .concat()
                    )
                })
                .collect();
            if rows.is_empty() {
                return format!("<p>{empty}</p>");
            }
            format!(
                "<table>\n<thead><tr>{}</tr></thead>\n<tbody>{}</tbody>\n</table>",
                heads.map(|h| format!("<th>{h}</th>")).concat(),
                rows.join("\n")
            )
        }
        let title = escape_html(title);
        let chain = if self.chain_valid { "Valid" } else { "Invalid" };
        format!(
            "<!DOCTYPE html>\n<html lang=\"en\">\n<head><meta charset=\"UTF-8\"><title>{title}</title>\n\
             <style>\nbody{{font-family:system-ui,sans-serif;margin:2rem;color:#333}}\n\
             table{{border-collapse:collapse;width:100%;margin-bottom:2rem}}\n\
             th,td{{border:1px solid #ddd;padding:8px;text-align:left;font-size:0.9rem}}\n\
             th{{background:#f5f5f5}}\n</style></head>\n<body>\n<h1>{title}</h1>\n\
             <p><strong>Generated:</strong> {}</p>\n<p><strong>Audit Chain:</strong> {chain}</p>\n\
             <p><strong>Audit Entries:</strong> {}</p>\n<p><strong>Tasks:</strong> {}</p>\n\
             <h2>Audit Log</h2>\n{}\n<h2>Task History</h2>\n{}\n</body></html>",
            self.generated_at.to_rfc3339(),
            self.entries.len(),
            self.tasks.len(),
            table(
                ["ID", "Event", "Level", "Message", "Timestamp"],
                self.entry_cells(),
                "No audit entries."
            ),
            table(
                ["ID", "Name", "Type", "Status", "Created"],
                self.task_cells(),
                "No tasks recorded."
            ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rendered_reports_escape_what_they_quote() {
        let data = ReportData {
            generated_at: chrono::DateTime::from_timestamp_millis(0).unwrap(),
            chain_valid: false,
            entries: vec![],
            tasks: vec![TaskLine {
                id: "t1".into(),
                name: "say \"<hi>\"".into(),
                r#type: "query".into(),
                status: "completed".into(),
                created_at: 0,
            }],
        };
        let csv = data.csv();
        assert!(csv.contains("\"say \"\"<hi>\"\"\",\"query\""), "{csv}");
        let html = data.html("A & B");
        assert!(html.contains("<h1>A &amp; B</h1>"));
        assert!(html.contains("say &quot;&lt;hi&gt;&quot;"));
        assert!(html.contains("No audit entries."));
        assert!(html.contains("Audit Chain:</strong> Invalid"));
    }
}
