//! Database-backed proactive tests: the stored triggers, suggestions and
//! heartbeat log, and no pretended engine. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json;
use sy_core::server::build_router;

const BASE: &str = "/api/v1/proactive";

#[tokio::test]
async fn triggers_and_suggestions_are_managed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let operator = common::test_token("operator");
    let trigger = uuid::Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO proactive.triggers (id, name, type, condition, action, builtin)
         VALUES ($1, 'Hook', 'webhook', $2, $3, true)",
    )
    .bind(&trigger)
    .bind(json!({ "type": "webhook", "path": "/hook", "secret": "hush" }))
    .bind(json!({ "type": "webhook", "url": "https://x.example", "headers": { "a": "hush" } }))
    .execute(&pool)
    .await
    .unwrap();
    for (n, expires) in [(1, "1 hour"), (2, "1 hour"), (3, "-1 hour")] {
        sqlx::query(
            "INSERT INTO proactive.suggestions
               (id, trigger_id, trigger_name, action, expires_at, suggested_at)
             VALUES ($1 || '-' || $2, $1, 'Hook', '{\"type\": \"message\"}',
                     now() + $3::interval, now() + make_interval(secs => $2::integer))",
        )
        .bind(&trigger)
        .bind(n.to_string())
        .bind(expires)
        .execute(&pool)
        .await
        .unwrap();
    }

    let triggers = format!("{BASE}/triggers");
    let one = format!("{triggers}/{trigger}");
    for path in [
        format!("{triggers}?type=webhook&enabled=true&limit=100"),
        format!("{triggers}/builtin"),
    ] {
        let (status, list) = call(&app, &operator, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{list}");
        assert!(list["total"].as_i64().unwrap() >= 1);
        let listed = list["triggers"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == trigger.as_str())
            .unwrap();
        assert_eq!(listed["type"], "webhook");
        assert_eq!(listed["approvalMode"], "suggest");
        assert_eq!(listed["enabled"], true);
        // Credentials stay in the database.
        assert_eq!(listed["condition"]["path"], "/hook");
        assert!(!listed.to_string().contains("hush"));
    }
    let (_, status_before) = call(&app, &operator, "GET", &format!("{BASE}/status"), None).await;
    assert_eq!(status_before["enabled"], false);
    assert!(status_before["triggers"]["byType"]["webhook"].as_i64() >= Some(1));
    assert!(status_before["suggestions"]["pending"].as_i64() >= Some(2));

    let (status, disabled) = call(&app, &operator, "POST", &format!("{one}/disable"), None).await;
    assert_eq!(status, StatusCode::OK, "{disabled}");
    assert_eq!(disabled["id"], trigger.as_str());
    assert_eq!(disabled["enabled"], false);

    // Suggestions: filtered, dismissed once, cleared when expired.
    let mine = format!("{BASE}/suggestions?triggerId={trigger}");
    let (status, list) = call(&app, &operator, "GET", &mine, None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert_eq!(list["total"], 3);
    assert_eq!(list["suggestions"][2]["id"], format!("{trigger}-1"));
    assert_eq!(list["suggestions"][2]["triggerName"], "Hook");
    assert!(list["suggestions"][2]["suggestedAt"].is_string());
    let dismiss = format!("{BASE}/suggestions/{trigger}-1/dismiss");
    for expected in [true, false] {
        let (status, dismissed) = call(&app, &operator, "POST", &dismiss, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(dismissed, json!({ "success": expected }));
    }
    let expired = format!("{BASE}/suggestions/expired");
    let (status, cleared) = call(&app, &operator, "DELETE", &expired, None).await;
    assert_eq!(status, StatusCode::OK, "{cleared}");
    assert!(cleared["deleted"].as_i64().unwrap() >= 1);
    let (_, left) = call(
        &app,
        &operator,
        "GET",
        &format!("{mine}&status=pending"),
        None,
    )
    .await;
    assert_eq!(left["total"], 1);
    assert_eq!(left["suggestions"][0]["id"], format!("{trigger}-2"));

    let (status, _) = call(&app, &operator, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, path) in [
        ("GET", one.clone()),
        ("DELETE", one.clone()),
        ("POST", format!("{one}/disable")),
    ] {
        let (status, _) = call(&app, &operator, method, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
}

#[tokio::test]
async fn heartbeat_results_are_listed_by_check() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let operator = common::test_token("operator");
    let check = format!("check-{}", uuid::Uuid::now_v7());
    for (ran_at, status) in [(1i64, "ok"), (2, "error")] {
        sqlx::query(
            "INSERT INTO proactive.heartbeat_log
               (id, check_name, ran_at, status, message, duration_ms)
             VALUES ($1 || $2::text, $1, $2, $3, 'ran', 7)",
        )
        .bind(&check)
        .bind(ran_at)
        .bind(status)
        .execute(&pool)
        .await
        .unwrap();
    }
    let path = format!("{BASE}/heartbeat/log?checkName={check}");
    let (status, log) = call(&app, &operator, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK, "{log}");
    assert_eq!(log["total"], 2);
    assert_eq!(log["entries"][0]["ranAt"], 2);
    assert_eq!(log["entries"][0]["status"], "error");
    assert_eq!(log["entries"][0]["durationMs"], 7);
    let (_, ok) = call(&app, &operator, "GET", &format!("{path}&status=ok"), None).await;
    assert_eq!(ok["total"], 1);
}

/// With no scheduler or executor, no trigger is taken on and no action run.
#[tokio::test]
async fn the_engine_is_not_pretended() {
    let app = common::test_app();
    let operator = common::test_token("operator");
    let trigger = json!({ "name": "t", "type": "schedule", "condition": {}, "action": {} });
    for (path, body) in [
        (format!("{BASE}/triggers"), Some(&trigger)),
        (format!("{BASE}/triggers/t/enable"), None),
        (format!("{BASE}/triggers/t/test"), None),
        (format!("{BASE}/suggestions/s/approve"), None),
    ] {
        let (status, refused) = call(&app, &operator, "POST", &path, body).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}");
        assert!(refused["error"].is_string() && refused["message"].is_string());
    }
}
