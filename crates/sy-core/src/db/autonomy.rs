//! Autonomy storage — the level overview and the audit runs
//! (`public.autonomy_audit_runs`), as the TS `security/autonomy-audit.ts`.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

/// A skill or workflow in the overview.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct OverviewItem {
    pub id: String,
    pub name: String,
    #[serde(rename = "type")]
    #[sqlx(rename = "kind")]
    pub kind: String,
    pub autonomy_level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub emergency_stop_procedure: Option<String>,
}

/// Every enabled skill and workflow. Workflows are listed whatever the
/// `allowWorkflows` policy says: this build runs them regardless, so hiding
/// one would hide its emergency stop.
pub async fn overview_items(pool: &PgPool) -> Result<Vec<OverviewItem>, sqlx::Error> {
    sqlx::query_as(
        "SELECT id, name, 'skill' AS kind, autonomy_level, NULL AS emergency_stop_procedure
         FROM brain.skills WHERE enabled
         UNION ALL
         SELECT id::text, name, 'workflow', autonomy_level::text, emergency_stop_procedure
         FROM workflow.definitions WHERE is_enabled
         ORDER BY kind, name",
    )
    .fetch_all(pool)
    .await
}

/// One question of an audit run.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChecklistItem {
    pub id: String,
    pub section: String,
    pub text: String,
    pub status: String,
    pub note: String,
}

/// The statuses a checklist item can have.
pub const ITEM_STATUSES: &[&str] = &["pending", "pass", "fail", "deferred"];

/// The questions of a new run; the letter of the id is the section.
const CHECKLIST: &[(&str, &str)] = &[
    (
        "A1",
        "List all enabled skills and confirm their current autonomy level (L1–L5) is documented.",
    ),
    (
        "A2",
        "List all enabled workflows and confirm their current autonomy level (L1–L5) is documented.",
    ),
    (
        "A3",
        "Verify that every L4 and L5 item has a documented emergency stop procedure.",
    ),
    (
        "A4",
        "Confirm no new skills or workflows were added since the last audit without an assigned autonomy level.",
    ),
    (
        "B1",
        "Review each L3+ skill: is the current oversight level still appropriate given recent usage patterns?",
    ),
    (
        "B2",
        "Review each L3+ workflow: is the current oversight level still appropriate?",
    ),
    (
        "B3",
        "Confirm L1/L2 items have not drifted in scope or capability since last classified.",
    ),
    (
        "B4",
        "Verify automationLevel (runtime queue) is consistent with the declared autonomyLevel's intent for all L3+ items.",
    ),
    (
        "C1",
        "Confirm each L3+ item has a designated human approver or team responsible for it.",
    ),
    (
        "C2",
        "Verify emergency stop procedures are documented, accessible, and have been tested.",
    ),
    (
        "C3",
        "Confirm operators can execute an emergency stop without requiring special tooling or elevated permissions.",
    ),
    (
        "C4",
        "Review audit log for any autonomy escalation events (level increases) since the last audit.",
    ),
    (
        "C5",
        "Verify org intent delegation framework is consistent with the autonomy levels assigned.",
    ),
    (
        "D1",
        "Document and schedule remediation for any L5 items that lack an emergency stop procedure.",
    ),
    (
        "D2",
        "Create follow-up tasks for any classification gaps or items requiring level changes.",
    ),
    (
        "D3",
        "Update org intent document to reflect any changes identified during this audit.",
    ),
];

fn new_checklist() -> Vec<ChecklistItem> {
    CHECKLIST
        .iter()
        .map(|(id, text)| ChecklistItem {
            id: (*id).to_string(),
            section: id[..1].to_string(),
            text: (*text).to_string(),
            status: "pending".to_string(),
            note: String::new(),
        })
        .collect()
}

/// A row of `autonomy_audit_runs`, in the wire shape of the TS `AuditRun`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AuditRunRow {
    pub id: String,
    pub name: String,
    pub status: String,
    pub items: sqlx::types::Json<Vec<ChecklistItem>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report_markdown: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report_json: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
    pub created_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_at: Option<i64>,
}

/// Audit runs, newest first (at most 500).
pub async fn list_audits(pool: &PgPool) -> Result<Vec<AuditRunRow>, sqlx::Error> {
    sqlx::query_as("SELECT * FROM public.autonomy_audit_runs ORDER BY created_at DESC LIMIT 500")
        .fetch_all(pool)
        .await
}

pub async fn get_audit(pool: &PgPool, id: &str) -> Result<Option<AuditRunRow>, sqlx::Error> {
    sqlx::query_as("SELECT * FROM public.autonomy_audit_runs WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Start an audit run with a fresh checklist.
pub async fn create_audit(
    pool: &PgPool,
    id: &str,
    name: &str,
    created_by: Option<&str>,
) -> Result<AuditRunRow, sqlx::Error> {
    sqlx::query_as(
        "INSERT INTO public.autonomy_audit_runs (id, name, status, items, created_by, created_at)
         VALUES ($1, $2, 'in_progress', $3, $4, $5)
         RETURNING *",
    )
    .bind(id)
    .bind(name)
    .bind(sqlx::types::Json(new_checklist()))
    .bind(created_by)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Read a run for a change, holding its row until the transaction ends, so
/// two auditors editing different items do not undo each other.
async fn lock_audit(
    tx: &mut sqlx::PgConnection,
    id: &str,
) -> Result<Option<AuditRunRow>, sqlx::Error> {
    sqlx::query_as("SELECT * FROM public.autonomy_audit_runs WHERE id = $1 FOR UPDATE")
        .bind(id)
        .fetch_optional(tx)
        .await
}

/// Set the status and note of one item. `None` if there is no such run or
/// item.
pub async fn update_audit_item(
    pool: &PgPool,
    id: &str,
    item_id: &str,
    status: &str,
    note: &str,
) -> Result<Option<AuditRunRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let Some(mut run) = lock_audit(&mut tx, id).await? else {
        return Ok(None);
    };
    let Some(item) = run.items.iter_mut().find(|i| i.id == item_id) else {
        return Ok(None);
    };
    item.status = status.to_string();
    item.note = note.to_string();
    sqlx::query("UPDATE public.autonomy_audit_runs SET items = $2 WHERE id = $1")
        .bind(id)
        .bind(&run.items)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Some(run))
}

/// Complete a run and store its report. `None` if it does not exist.
pub async fn finalize_audit(pool: &PgPool, id: &str) -> Result<Option<AuditRunRow>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let Some(run) = lock_audit(&mut tx, id).await? else {
        return Ok(None);
    };
    let now = now_ms();
    let run = sqlx::query_as(
        "UPDATE public.autonomy_audit_runs
         SET status = 'completed', report_markdown = $2, report_json = $3, completed_at = $4
         WHERE id = $1
         RETURNING *",
    )
    .bind(id)
    .bind(report_markdown(&run, now))
    .bind(report_json(&run, now))
    .bind(now)
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(run))
}

const SECTIONS: &[(&str, &str)] = &[
    ("A", "Inventory"),
    ("B", "Level Review"),
    ("C", "Authority & Accountability"),
    ("D", "Gap Remediation"),
];

fn count(run: &AuditRunRow, status: &str) -> usize {
    run.items.iter().filter(|i| i.status == status).count()
}

fn report_json(run: &AuditRunRow, now: i64) -> serde_json::Value {
    let sections: serde_json::Map<String, serde_json::Value> = SECTIONS
        .iter()
        .map(|(section, _)| {
            let items: Vec<_> = run.items.iter().filter(|i| i.section == *section).collect();
            ((*section).to_string(), serde_json::json!(items))
        })
        .collect();
    serde_json::json!({
        "runId": run.id,
        "name": run.name,
        "generatedAt": now,
        "summary": {
            "total": run.items.len(),
            "pass": count(run, "pass"),
            "fail": count(run, "fail"),
            "deferred": count(run, "deferred"),
            "pending": count(run, "pending"),
        },
        "sections": sections,
    })
}

fn report_markdown(run: &AuditRunRow, now: i64) -> String {
    // A pipe or a line break in a note would break the table.
    let cell = |text: &str| text.replace('|', "\\|").replace(['\r', '\n'], " ");
    let generated = chrono::DateTime::from_timestamp_millis(now)
        .unwrap_or_default()
        .to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
    let mut lines = vec![
        format!("# Autonomy Audit Report: {}", run.name),
        String::new(),
        format!("**Run ID:** {}", run.id),
        format!("**Generated:** {generated}"),
        String::new(),
        "## Summary".to_string(),
        String::new(),
        "| Status | Count |".to_string(),
        "|--------|-------|".to_string(),
        format!("| Pass | {} |", count(run, "pass")),
        format!("| Fail | {} |", count(run, "fail")),
        format!("| Deferred | {} |", count(run, "deferred")),
        format!("| Pending | {} |", count(run, "pending")),
        format!("| **Total** | **{}** |", run.items.len()),
        String::new(),
    ];
    for (section, title) in SECTIONS {
        lines.push(format!("## Section {section} — {title}"));
        lines.push(String::new());
        lines.push("| # | Item | Status | Notes |".to_string());
        lines.push("|---|------|--------|-------|".to_string());
        for item in run.items.iter().filter(|i| i.section == *section) {
            let note = if item.note.is_empty() {
                "—"
            } else {
                &item.note
            };
            lines.push(format!(
                "| {} | {} | {} | {} |",
                item.id,
                cell(&item.text),
                item.status,
                cell(note)
            ));
        }
        lines.push(String::new());
    }
    lines.join("\n")
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
