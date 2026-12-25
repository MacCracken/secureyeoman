//! Database-backed autonomy tests: the level overview of the skills and
//! workflows the server uses, and the audit runs. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::{authed_request as req, json, send};
use serde_json::Value;
use sy_core::server::build_router;

async fn call(
    app: &Router,
    role: &str,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> (StatusCode, Value) {
    let token = common::test_token(role);
    let (status, bytes) = send(app.clone(), req(method, path, &token, body)).await;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        json(&bytes)
    };
    (status, value)
}

#[tokio::test]
async fn the_overview_lists_what_is_enabled_by_level() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let tag = uuid::Uuid::now_v7();
    let (on, off, workflow) = (format!("on-{tag}"), format!("off-{tag}"), tag);
    sqlx::query(
        "INSERT INTO brain.skills (id, name, enabled, autonomy_level, created_at, updated_at)
         VALUES ($1, $1, true, 'L4', 0, 0), ($2, $2, false, 'L4', 0, 0)",
    )
    .bind(&on)
    .bind(&off)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO workflow.definitions
             (id, name, is_enabled, autonomy_level, emergency_stop_procedure, created_at, updated_at)
         VALUES ($1, $2, true, 'L5', 'Pull the plug', 0, 0)",
    )
    .bind(workflow)
    .bind(format!("workflow-{tag}"))
    .execute(&pool)
    .await
    .unwrap();

    let (status, body) = call(&app, "admin", "GET", "/api/v1/autonomy/overview", None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let overview = &body["overview"];
    let find = |level: &str, id: &str| {
        overview["byLevel"][level]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == id)
            .cloned()
    };
    let skill = find("L4", &on).expect("an enabled skill is listed");
    assert_eq!(skill["type"], "skill");
    assert_eq!(skill["name"], on.as_str());
    assert!(find("L4", &off).is_none(), "a disabled one is not");
    let listed = find("L5", &workflow.to_string()).expect("so is a workflow");
    assert_eq!(listed["type"], "workflow");
    assert_eq!(listed["emergencyStopProcedure"], "Pull the plug");
    for level in ["L1", "L2", "L3", "L4", "L5"] {
        assert_eq!(
            overview["totals"][level].as_u64().unwrap() as usize,
            overview["byLevel"][level].as_array().unwrap().len(),
            "{level}"
        );
    }

    sqlx::query("DELETE FROM brain.skills WHERE id = $1 OR id = $2")
        .bind(&on)
        .bind(&off)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM workflow.definitions WHERE id = $1")
        .bind(workflow)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn an_audit_is_filled_in_and_reported() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let audits = "/api/v1/autonomy/audits";

    // Admins only, like everything about autonomy.
    for (method, path, body) in [
        ("GET", "/api/v1/autonomy/overview", None),
        ("GET", audits, None),
        ("POST", audits, Some(r#"{"name":"mine"}"#)),
    ] {
        let (status, _) = call(&app, "operator", method, path, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
    }

    let (status, _) = call(&app, "admin", "POST", audits, Some(r#"{"name":"  "}"#)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, body) = call(&app, "admin", "POST", audits, Some(r#"{"name":"Q3"}"#)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let run = &body["run"];
    assert_eq!(run["name"], "Q3");
    assert_eq!(run["status"], "in_progress");
    assert_eq!(run["createdBy"], "test-user-1");
    let items = run["items"].as_array().unwrap();
    assert_eq!(items.len(), 16);
    assert!(items.iter().all(|i| i["status"] == "pending"));
    assert_eq!(
        (&items[0]["id"], &items[0]["section"]),
        (&"A1".into(), &"A".into())
    );
    let id = run["id"].as_str().unwrap().to_string();
    let path = format!("{audits}/{id}");

    let (_, list) = call(&app, "admin", "GET", audits, None).await;
    assert!(
        list["runs"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["id"] == id.as_str())
    );

    let item = format!("{path}/items/B2");
    let answer = Some(r#"{"status":"fail","note":"a|b"}"#);
    let (status, body) = call(&app, "admin", "PUT", &item, answer).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let (_, body) = call(&app, "admin", "GET", &path, None).await;
    let b2 = body["run"]["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == "B2")
        .unwrap()
        .clone();
    assert_eq!(
        (&b2["status"], &b2["note"]),
        (&"fail".into(), &"a|b".into())
    );
    for (path, body, want) in [
        (
            item.clone(),
            r#"{"status":"maybe"}"#,
            StatusCode::BAD_REQUEST,
        ),
        (
            format!("{path}/items/Z9"),
            r#"{"status":"pass"}"#,
            StatusCode::NOT_FOUND,
        ),
        (
            format!("{audits}/no-such/items/A1"),
            r#"{"status":"pass"}"#,
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, _) = call(&app, "admin", "PUT", &path, Some(body)).await;
        assert_eq!(status, want, "{path}");
    }

    let (status, body) = call(&app, "admin", "POST", &format!("{path}/finalize"), None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let run = &body["run"];
    assert_eq!(run["status"], "completed");
    assert!(run["completedAt"].is_i64());
    assert_eq!(run["reportJson"]["summary"]["fail"], 1);
    assert_eq!(run["reportJson"]["summary"]["pending"], 15);
    let report = run["reportMarkdown"].as_str().unwrap();
    assert!(report.contains("Autonomy Audit Report: Q3"), "{report}");
    assert!(report.contains(r"| fail | a\|b |"), "{report}");
    for (method, path) in [
        ("GET", format!("{audits}/no-such")),
        ("POST", format!("{audits}/no-such/finalize")),
    ] {
        let (status, _) = call(&app, "admin", method, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }

    sqlx::query("DELETE FROM public.autonomy_audit_runs WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
}
