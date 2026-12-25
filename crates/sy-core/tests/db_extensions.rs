//! Database-backed tests of extensions and of the sandbox scan history, in the
//! TS wire shapes. Skipped unless `SY_TEST_DATABASE_URL` is set.

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json;
use sy_core::server::build_router;

#[tokio::test]
async fn extensions_register_with_their_hooks_and_webhooks() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id = format!("ext-{}", uuid::Uuid::now_v7());

    // What ExtensionsPage posts.
    let manifest = json!({
        "id": id, "name": "Greeter", "version": "1.2.0",
        "hooks": [{ "point": "message:inbound", "semantics": "observe", "priority": 5 }],
    });
    let (status, made) = call(&app, &admin, "POST", "/api/v1/extensions", Some(&manifest)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["extension"]["version"], "1.2.0");
    assert_eq!(made["extension"]["enabled"], true);
    // Registering it again adds no second hook.
    call(&app, &admin, "POST", "/api/v1/extensions", Some(&manifest)).await;

    let (_, list) = call(&app, &admin, "GET", "/api/v1/extensions", None).await;
    let listed: Vec<_> = list["extensions"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["id"] == id.as_str())
        .collect();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["hooks"][0]["point"], "message:inbound");

    let hooks_of = format!("/api/v1/extensions/hooks?extensionId={id}");
    let (_, hooks) = call(&app, &admin, "GET", &hooks_of, None).await;
    assert_eq!(hooks["hooks"].as_array().unwrap().len(), 1, "{hooks}");
    assert_eq!(hooks["hooks"][0]["priority"], 5);

    let (status, hook) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/extensions/hooks",
        Some(&json!({ "extensionId": id, "hookPoint": "tool:before", "semantics": "veto" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{hook}");
    let hook_path = format!(
        "/api/v1/extensions/hooks/{}",
        hook["hookId"].as_str().unwrap()
    );
    for body in [
        json!({ "extensionId": "nobody", "hookPoint": "tool:before" }),
        json!({ "extensionId": id, "hookPoint": "tool:before", "semantics": "maybe" }),
        json!({ "extensionId": id }),
    ] {
        let path = "/api/v1/extensions/hooks";
        let (status, refused) = call(&app, &admin, "POST", path, Some(&body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
        assert!(refused["error"].is_string());
    }
    let (status, _) = call(&app, &admin, "DELETE", &hook_path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "DELETE", &hook_path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // An extension takes its hooks with it.
    let path = format!("/api/v1/extensions/{id}");
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, hooks) = call(&app, &admin, "GET", &hooks_of, None).await;
    assert_eq!(hooks["hooks"], json!([]));
    for event in ["extension_registered", "extension_removed"] {
        let who = common::audited_by(&pool, event, "extensionId", &id).await;
        assert_eq!(who, "test-user-1", "{event}");
    }
}

#[tokio::test]
async fn webhooks_keep_their_secret_to_themselves() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");

    let (status, made) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/extensions/webhooks",
        Some(&json!({
            "url": "https://hooks.example/in", "hookPoints": ["message:inbound"],
            "secret": "s3cr3t-value", "enabled": true,
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["webhook"]["hasSecret"], true);
    let id = made["webhook"]["id"].as_str().unwrap().to_string();
    let path = format!("/api/v1/extensions/webhooks/{id}");

    let (_, list) = call(&app, &admin, "GET", "/api/v1/extensions/webhooks", None).await;
    let listed = list["webhooks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == id.as_str())
        .expect("webhook listed");
    assert_eq!(listed["hookPoints"], json!(["message:inbound"]));
    for shown in [&made, &list] {
        assert!(!shown.to_string().contains("s3cr3t-value"), "{shown}");
    }

    let (status, changed) = call(
        &app,
        &admin,
        "PUT",
        &path,
        Some(&json!({ "enabled": false })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["webhook"]["enabled"], false);
    assert_eq!(changed["webhook"]["url"], "https://hooks.example/in");
    assert_eq!(changed["webhook"]["hasSecret"], true);

    for body in [
        json!({ "url": "ftp://x", "hookPoints": ["a"] }),
        json!({ "hookPoints": ["a"] }),
    ] {
        let all = "/api/v1/extensions/webhooks";
        let (status, _) = call(&app, &admin, "POST", all, Some(&body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    for event in ["webhook_registered", "webhook_removed"] {
        let who = common::audited_by(&pool, event, "webhookId", &id).await;
        assert_eq!(who, "test-user-1", "{event}");
    }
}

#[tokio::test]
async fn sandbox_scans_are_listed_and_counted_from_the_history() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let context = format!("test-{}", uuid::Uuid::now_v7());
    let blocked = uuid::Uuid::now_v7();
    for (id, verdict, severity, ms) in [
        (blocked, "block", "critical", 30),
        (uuid::Uuid::now_v7(), "pass", "info", 10),
    ] {
        sqlx::query(
            "INSERT INTO sandbox.scan_history
               (id, artifact_id, artifact_type, source_context, verdict, worst_severity,
                finding_count, scan_duration_ms)
             VALUES ($1, $2, 'text/plain', $3, $4, $5, 1, $6)",
        )
        .bind(id)
        .bind(uuid::Uuid::now_v7())
        .bind(&context)
        .bind(verdict)
        .bind(severity)
        .bind(ms)
        .execute(&pool)
        .await
        .unwrap();
    }

    let path = format!("/api/v1/sandbox/scans?sourceContext={context}&verdict=block");
    let (status, scans) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK, "{scans}");
    assert_eq!(scans["total"], 1);
    assert_eq!(scans["rows"][0]["id"], blocked.to_string());
    assert_eq!(scans["rows"][0]["worstSeverity"], "critical");

    // `stats` used to be taken for a scan id and answer 404.
    let (status, stats) = call(&app, &admin, "GET", "/api/v1/sandbox/scans/stats", None).await;
    assert_eq!(status, StatusCode::OK, "{stats}");
    let stats = &stats["stats"];
    assert!(stats["total"].as_i64().unwrap() >= 2);
    assert!(stats["byVerdict"]["block"].as_i64().unwrap() >= 1);
    assert!(stats["bySeverity"]["critical"].as_i64().unwrap() >= 1);
    assert!(stats["last24h"].as_i64().unwrap() >= 2);
    assert!(stats["avgDurationMs"].as_f64().unwrap() > 0.0);

    let path = format!("/api/v1/sandbox/scans/{blocked}");
    let (_, one) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(one["record"]["verdict"], "block");
    let (status, _) = call(&app, &admin, "GET", "/api/v1/sandbox/scans/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// The sidebar and ExtensionsPage read `config.enabled`.
#[tokio::test]
async fn the_extension_config_is_answered_without_a_table() {
    let admin = common::test_token("admin");
    let app = common::test_app();
    let (status, answer) = call(&app, &admin, "GET", "/api/v1/extensions/config", None).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer, json!({ "config": { "enabled": false } }));
}
