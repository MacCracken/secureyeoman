//! Database-backed notification and alert rule tests over
//! `public.notifications` and `telemetry.alert_rules`, in the TS shapes the
//! dashboard reads. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;

#[tokio::test]
async fn notifications_are_listed_read_and_deleted() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7();
    let ids = [format!("n1-{tag}"), format!("n2-{tag}")];
    // In the future, so that they lead the newest-first list.
    let soon = chrono::Utc::now().timestamp_millis() + 86_400_000;
    for (i, id) in ids.iter().enumerate() {
        sqlx::query(
            "INSERT INTO public.notifications (id, type, title, body, level, created_at)
             VALUES ($1, 'heartbeat_alert', 'Down', 'the check failed', 'warn', $2)",
        )
        .bind(id)
        .bind(soon + i as i64)
        .execute(&pool)
        .await
        .unwrap();
    }
    let list = "/api/v1/notifications?limit=2";
    let unread = "/api/v1/notifications?unreadOnly=true&limit=100";
    let has = |body: &Value, id: &str| {
        body["notifications"]
            .as_array()
            .unwrap()
            .iter()
            .any(|n| n["id"] == id)
    };

    let (status, body) = call(&app, &admin, "GET", list, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["notifications"][0]["id"], ids[1].as_str());
    assert_eq!(body["notifications"][0]["readAt"], Value::Null);
    assert_eq!(body["notifications"][0]["body"], "the check failed");
    assert!(body["total"].as_i64().unwrap() >= 2);
    let (_, count) = call(&app, &admin, "GET", "/api/v1/notifications/count", None).await;
    assert!(count["unreadCount"].as_i64().unwrap() >= 2);

    let read = format!("/api/v1/notifications/{}/read", ids[0]);
    let (status, body) = call(&app, &admin, "POST", &read, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    let (status, _) = call(&app, &admin, "POST", &read, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, body) = call(&app, &admin, "GET", unread, None).await;
    assert!(!has(&body, &ids[0]) && has(&body, &ids[1]), "{body}");

    let (status, body) = call(&app, &admin, "POST", "/api/v1/notifications/read-all", None).await;
    assert_eq!(status, StatusCode::OK);
    assert!(body["updated"].as_i64().unwrap() >= 1);
    let (_, body) = call(&app, &admin, "GET", unread, None).await;
    assert!(!has(&body, &ids[1]), "{body}");

    for id in &ids {
        let path = format!("/api/v1/notifications/{id}");
        let (status, body) = call(&app, &admin, "DELETE", &path, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        for method in ["DELETE", "GET"] {
            let (status, _) = call(&app, &admin, method, &path, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
        }
    }
}

/// Stored rules can be changed, switched off and deleted. What would only
/// pretend to alert — creating, enabling or testing one — answers 501.
#[tokio::test]
async fn alert_rules_never_pretend_to_fire() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id = format!("rule-{}", uuid::Uuid::now_v7());
    sqlx::query(
        "INSERT INTO telemetry.alert_rules
           (id, name, metric_path, operator, threshold, channels, enabled, created_at, updated_at)
         VALUES ($1, 'CPU', 'resources.cpu', 'gt', 0.9, '[]', true, 1, 1)",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let path = format!("/api/v1/alerts/rules/{id}");

    let (status, one) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK, "{one}");
    assert_eq!(one["rule"]["metricPath"], "resources.cpu");
    assert_eq!(one["rule"]["threshold"], 0.9);
    let (status, list) = call(&app, &admin, "GET", "/api/v1/alerts/rules?limit=100", None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let rules = list["rules"].as_array().unwrap();
    assert!(rules.contains(&one["rule"]), "{list}");
    assert!(list["total"].as_u64().unwrap() >= rules.len() as u64);

    let test = format!("{path}/test");
    let rule = json!({ "name": "x", "metricPath": "a.b", "operator": "gt", "threshold": 1 });
    for (path, body) in [("/api/v1/alerts/rules", Some(&rule)), (&test, None)] {
        let (status, refused) = call(&app, &admin, "POST", path, body).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}");
        assert!(refused["error"].is_string() && refused["message"].is_string());
    }

    // The edit form resends everything, `enabled` included.
    let (status, edited) = call(
        &app,
        &admin,
        "PATCH",
        &path,
        Some(&json!({
            "name": "CPU high", "threshold": 0.75, "cooldownSeconds": 60, "enabled": true,
            "channels": [{ "type": "slack", "url": "https://hooks.example.com/x" }],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{edited}");
    assert_eq!(edited["rule"]["name"], "CPU high");
    assert_eq!(edited["rule"]["threshold"], 0.75);
    assert_eq!(edited["rule"]["channels"][0]["type"], "slack");
    assert_eq!(edited["rule"]["operator"], "gt");
    for bad in [
        json!({ "operator": "between" }),
        json!({ "name": "" }),
        json!({ "cooldownSeconds": -1 }),
        json!({ "threshold": 1e300 }),
    ] {
        let (status, _) = call(&app, &admin, "PATCH", &path, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }

    let off = json!({ "enabled": false });
    let (status, disabled) = call(&app, &admin, "PATCH", &path, Some(&off)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(disabled["rule"]["enabled"], false);
    let on = json!({ "enabled": true });
    let (status, _) = call(&app, &admin, "PATCH", &path, Some(&on)).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    let (_, one) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(one["rule"]["enabled"], false);

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, body) in [("GET", None), ("DELETE", None), ("PATCH", Some(&off))] {
        let (status, _) = call(&app, &admin, method, &path, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
}
