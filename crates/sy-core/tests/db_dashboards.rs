//! Database-backed tests of custom dashboards and editor annotations, and of
//! the diagnostics routes, in the TS wire shapes. Those that need the database
//! are skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{authed_request, call, send, test_app, test_token};
use serde_json::{Value, json};
use sy_core::server::build_router;

#[tokio::test]
async fn dashboards_are_made_changed_and_removed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = test_token("admin");
    let all = "/api/v1/dashboards";

    let widget = json!({ "id": "w1", "type": "metrics", "x": 0, "y": 0 });
    let body = json!({ "name": "Ops", "widgets": [widget] });
    let (status, made) = call(&app, &admin, "POST", all, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let made = &made["dashboard"];
    assert_eq!(made["widgets"], json!([widget]));
    assert_eq!(made["description"], "");
    assert_eq!(made["isDefault"], false);
    let one = format!("{all}/{}", made["id"].as_str().unwrap());

    let (status, list) = call(&app, &admin, "GET", &format!("{all}?limit=1"), None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["dashboards"].as_array().unwrap().len(), 1);
    assert!(list["total"].as_i64().unwrap() >= 1);

    let change = json!({ "description": "Night shift", "isDefault": true });
    let (status, changed) = call(&app, &admin, "PUT", &one, Some(&change)).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    let (_, read) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(read, changed);
    assert_eq!(read["dashboard"]["name"], "Ops", "what is not named stays");
    assert_eq!(read["dashboard"]["widgets"], json!([widget]));
    assert_eq!(read["dashboard"]["description"], "Night shift");
    assert_eq!(read["dashboard"]["isDefault"], true);

    for bad in [
        json!({}),
        json!({ "name": "" }),
        json!({ "name": "x".repeat(201) }),
    ] {
        let (status, _) = call(&app, &admin, "POST", all, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, _) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, body) in [("GET", None), ("PUT", Some(&change)), ("DELETE", None)] {
        let (status, _) = call(&app, &admin, method, &one, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
}

/// What `AnnotationContextMenu` posts, and the dataset made of it.
#[tokio::test]
async fn annotations_become_a_training_dataset() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = test_token("admin");
    let all = "/api/v1/editor/annotations";
    let personality = format!("p-{}", uuid::Uuid::now_v7());
    let annotate = async |label: &str, text: &str, note: Option<&str>| {
        let body = json!({
            "filePath": "src/main.rs", "startLine": 3, "endLine": 5, "selectedText": text,
            "label": label, "note": note, "personalityId": personality,
        });
        call(&app, &admin, "POST", all, Some(&body)).await
    };

    let (status, made) = annotate("instruction", "Say \"hi\"", None).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let first = made["annotation"].clone();
    assert_eq!(first["startLine"], 3);
    assert!(first["createdAt"].as_str().unwrap().contains('T'));
    annotate("bad", "=1+1", Some("a formula")).await;
    let (status, _) = annotate("splendid", "x", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    let (_, list) = call(
        &app,
        &admin,
        "GET",
        &format!("{all}?personalityId={personality}"),
        None,
    )
    .await;
    let list = list["annotations"].as_array().unwrap();
    assert_eq!(list.len(), 2);
    assert_eq!(list[1], first, "newest first");
    let (_, other) = call(
        &app,
        &admin,
        "GET",
        &format!("{all}?personalityId={personality}&filePath=other.rs"),
        None,
    )
    .await;
    assert_eq!(other["annotations"], json!([]));

    let export = async |format: &str| {
        let path = format!("{all}/export?personalityId={personality}&format={format}");
        let request = authed_request("GET", &path, &admin, None);
        let (status, body) = send(app.clone(), request).await;
        assert_eq!(status, StatusCode::OK);
        String::from_utf8(body.to_vec()).unwrap()
    };
    let lines: Vec<Value> = export("jsonl")
        .await
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(lines[0]["label"], "bad");
    assert_eq!(lines[0]["metadata"]["lines"], "3-5");
    assert_eq!(lines[1]["role"], "user");
    assert_eq!(lines[1]["content"], "Say \"hi\"");
    let csv = export("csv").await;
    assert_eq!(
        csv.lines().nth(1).unwrap(),
        r#""src/main.rs",3,5,"bad","a formula","'=1+1""#
    );
    assert!(csv.contains(r#""Say ""hi""""#));

    let one = format!("{all}/{}", first["id"].as_str().unwrap());
    let (status, _) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// The MCP tools `diag_report_status`, `diag_query_agent` and
/// `diag_ping_integrations`.
#[tokio::test]
async fn an_agents_latest_report_can_be_read() {
    let app = test_app();
    let admin = test_token("admin");
    let agent = format!("agent-{}", uuid::Uuid::now_v7());
    let reports = "/api/v1/diagnostics/agent-report";
    let mine = format!("{reports}/{agent}");
    let (status, answer) = call(&app, &admin, "GET", &mine, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(answer["error"], "No report found for agent");

    for tasks in [1, 2] {
        let body = json!({ "agentId": agent, "uptime": 12.5, "taskCount": tasks, "notes": "ok" });
        let (status, answer) = call(&app, &admin, "POST", reports, Some(&body)).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["ok"], true);
        assert!(answer["reportedAt"].as_i64().unwrap() > 0);
    }
    let (_, read) = call(&app, &admin, "GET", &mine, None).await;
    assert_eq!(
        read["report"]["taskCount"], 2.0,
        "the latest replaces the last"
    );
    assert_eq!(read["report"]["uptime"], 12.5);
    assert!(read["report"].get("lastError").is_none());

    for bad in [
        json!({ "agentId": "" }),
        json!({ "agentId": agent, "notes": "x".repeat(2001) }),
    ] {
        let (status, _) = call(&app, &admin, "POST", reports, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let ping = "/api/v1/diagnostics/ping-integrations";
    let (status, _) = call(&app, &admin, "GET", ping, None).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
}

/// The TS Statement of Applicability named the TS gateway's own files.
#[tokio::test]
async fn no_statement_of_applicability_is_made_up() {
    let app = test_app();
    let admin = test_token("admin");
    for path in ["", "/markdown", "/summary", "/hipaa", "/hipaa/markdown"] {
        let path = format!("/api/v1/compliance/soa{path}");
        let (status, answer) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}");
        assert!(answer["message"].is_string());
    }
}
