//! Database-backed intent tests: organizational intent documents in the
//! shipped `org_intents` table, one active at a time, and signals read from
//! their data source. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json;
use sy_core::server::build_router;

/// One test: which document is active is global to the database.
#[tokio::test]
async fn documents_are_stored_activated_and_their_signals_read() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    sqlx::query("DELETE FROM org_intents")
        .execute(&pool)
        .await
        .unwrap();

    // The metric a signal reads.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let metric = format!("http://{}/error-rate", listener.local_addr().unwrap());
    let source = axum::Router::new().route(
        "/error-rate",
        axum::routing::get(|| async { axum::Json(json!({ "value": 7.5 })) }),
    );
    tokio::spawn(async move { axum::serve(listener, source).await.unwrap() });

    let (status, _) = call(&app, &admin, "GET", "/api/v1/intent/active", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "nothing is active yet");

    let (status, bad) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/intent",
        Some(&json!({ "name": "x", "goals": [{ "id": "g", "name": "G", "priority": 101 }] })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(bad["error"].as_str().unwrap().contains("priority"), "{bad}");

    let (status, created) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/intent",
        Some(&json!({
            "name": "Q1",
            "goals": [{ "id": "g1", "name": "Uptime" }],
            "dataSources": [
                { "id": "http", "name": "Errors", "type": "http", "connection": metric },
                { "id": "pg", "name": "Orders", "type": "postgres", "connection": "db" },
            ],
            "signals": [
                { "id": "errors", "name": "Error rate", "threshold": 10, "warningThreshold": 5,
                  "dataSources": ["http"] },
                { "id": "orders", "name": "Orders", "threshold": 1, "dataSources": ["pg"] },
                { "id": "bare", "name": "Bare", "threshold": 1 },
            ],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let intent = &created["intent"];
    let id = intent["id"].as_str().unwrap().to_string();
    assert_eq!(intent["isActive"], false);
    assert_eq!(intent["goals"][0]["priority"], 50, "defaults are filled in");
    assert_eq!(intent["hardBoundaries"], json!([]));

    let (_, other) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/intent",
        Some(&json!({ "name": "Q2" })),
    )
    .await;
    let other = other["intent"]["id"].as_str().unwrap().to_string();
    let (_, list) = call(&app, &admin, "GET", "/api/v1/intent", None).await;
    let listed = list["intents"].as_array().unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed.iter().all(|i| i.get("goals").is_none()), "{list}");

    // Activating one deactivates the other.
    for active in [&other, &id] {
        let path = format!("/api/v1/intent/{active}/activate");
        let (status, body) = call(&app, &admin, "POST", &path, None).await;
        assert_eq!((status, body), (StatusCode::OK, json!({ "success": true })));
    }
    let (_, active) = call(&app, &admin, "GET", "/api/v1/intent/active", None).await;
    assert_eq!(active["intent"]["id"], id.as_str());
    let active: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM org_intents WHERE is_active")
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(active, 1);
    for event in ["intent_doc_created", "intent_doc_activated"] {
        let who = common::audited_by(&pool, event, "intentId", &id).await;
        assert_eq!(who, "test-user-1", "{event}");
    }

    let signal = |id: &str| format!("/api/v1/intent/signals/{id}/value");
    let (status, reading) = call(&app, &admin, "GET", &signal("errors"), None).await;
    assert_eq!(status, StatusCode::OK, "{reading}");
    assert_eq!(reading["value"], 7.5);
    assert_eq!(reading["status"], "warning");
    for (id, want) in [
        ("orders", StatusCode::NOT_IMPLEMENTED),
        ("bare", StatusCode::NOT_FOUND),
        ("missing", StatusCode::NOT_FOUND),
    ] {
        let (status, body) = call(&app, &admin, "GET", &signal(id), None).await;
        assert_eq!(status, want, "{id}: {body}");
    }

    // An update replaces the sections it names.
    let path = format!("/api/v1/intent/{id}");
    let (status, updated) = call(
        &app,
        &admin,
        "PUT",
        &path,
        Some(&json!({ "goals": [], "hardBoundaries": [{ "id": "b1", "rule": "deny: x" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["intent"]["goals"], json!([]));
    assert_eq!(updated["intent"]["signals"].as_array().unwrap().len(), 3);
    assert_eq!(updated["intent"]["hardBoundaries"][0]["rule"], "deny: x");

    // Enforcement history a TS gateway recorded.
    sqlx::query(
        "INSERT INTO intent_enforcement_log (id, event_type, item_id, rule, created_at)
         VALUES ($1, 'boundary_violated', 'b1', 'deny: x', 5)",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .execute(&pool)
    .await
    .unwrap();
    let (status, log) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/intent/enforcement-log?eventType=boundary_violated&itemId=b1",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{log}");
    assert_eq!(log["entries"][0]["itemId"], "b1");
    assert_eq!(log["entries"][0]["createdAt"], 5);
    let (status, timeline) = call(
        &app,
        &admin,
        "GET",
        &format!("{path}/goals/g1/timeline"),
        None,
    )
    .await;
    assert_eq!((status, &timeline["entries"]), (StatusCode::OK, &json!([])));

    // Organizational intent is the administrator's.
    let (status, _) = call(
        &app,
        &common::test_token("operator"),
        "GET",
        "/api/v1/intent",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    for id in [&id, &other] {
        let path = format!("/api/v1/intent/{id}");
        let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}
