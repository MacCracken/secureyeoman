//! Database-backed report tests: an audit report is rendered from the real
//! audit log, listed, and downloaded in the format asked for. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{authed_request as req, call, send};
use serde_json::{Value, json};
use sy_core::db::audit::{self, NewAuditEntry};
use sy_core::server::build_router;

#[tokio::test]
async fn a_report_quotes_the_audit_log_and_is_kept() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let trail = state.audit().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let event = format!("report_test_{}", uuid::Uuid::now_v7().simple());
    // `=`: a spreadsheet would run it.
    let entry = NewAuditEntry::new(&event, "warn", "=a \"quoted\" <b>");
    audit::append(&pool, trail.signing_key(), &entry)
        .await
        .unwrap();

    let generate = "/api/v1/reports/generate";
    for bad in [json!({ "format": "pdf" }), json!({ "maxEntries": 0 })] {
        let (status, _) = call(&app, &admin, "POST", generate, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let mut ids = Vec::new();
    for (format, content_type, needle) in [
        ("json", "application/json", event.as_str()),
        ("html", "text/html; charset=utf-8", "&lt;b&gt;"),
        (
            "csv",
            "text/csv; charset=utf-8",
            "\"'=a \"\"quoted\"\" <b>\"",
        ),
    ] {
        let (status, made) = call(
            &app,
            &admin,
            "POST",
            generate,
            Some(&json!({ "title": format, "format": format, "eventTypes": [event] })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        let report = &made["report"];
        assert_eq!(report["format"], format);
        assert!(report["entryCount"].as_i64().unwrap() >= 1);
        let id = report["id"].as_str().unwrap().to_string();

        let path = format!("/api/v1/reports/{id}/download");
        let response = tower::ServiceExt::oneshot(app.clone(), req("GET", &path, &admin, None))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers()["content-type"], content_type);
        let disposition = response.headers()["content-disposition"].to_str().unwrap();
        assert_eq!(
            disposition,
            format!("attachment; filename=\"report-{id}.{format}\"")
        );
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(report["sizeBytes"], body.len());
        let text = String::from_utf8(body.to_vec()).unwrap();
        assert!(text.contains(needle), "{format}: {text}");
        if format == "json" {
            let doc: Value = serde_json::from_str(&text).unwrap();
            assert_eq!(doc["auditEntries"].as_array().unwrap().len(), 1);
            assert!(doc["chainValid"].is_boolean());
        }
        ids.push(id);
    }

    let (_, list) = call(&app, &admin, "GET", "/api/v1/reports", None).await;
    let listed = list["reports"].as_array().unwrap();
    assert!(ids.iter().all(|id| listed.iter().any(|r| r["id"] == *id)));
    let (_, one) = call(
        &app,
        &admin,
        "GET",
        &format!("/api/v1/reports/{}", ids[0]),
        None,
    )
    .await;
    assert_eq!(one["report"]["title"], "json");
    assert!(one["report"].get("content").is_none());
    let (status, _) = call(&app, &admin, "GET", "/api/v1/reports/none", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // The report holds the audit log, which operators may not read.
    let operator = common::test_token("operator");
    let download = format!("/api/v1/reports/{}/download", ids[0]);
    for (method, path) in [("POST", generate), ("GET", download.as_str())] {
        let (status, _) = send(app.clone(), req(method, path, &operator, Some("{}"))).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }
    sqlx::query("DELETE FROM reports.reports WHERE id = ANY($1)")
        .bind(ids)
        .execute(&pool)
        .await
        .unwrap();
}
