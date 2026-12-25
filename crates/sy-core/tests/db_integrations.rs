//! Database-backed integration tests: an integration's stored credentials
//! never leave the server. Viewers read integrations, so every response masks
//! the credential-like keys of `config` (TS `maskIntegration`), while the
//! database keeps the real values — also when a client sends back the masked
//! config it read. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::{authed_request as req, json, send};
use serde_json::{Value, json as obj};
use sqlx::PgPool;
use sy_core::server::build_router;

async fn call(
    app: &Router,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> (StatusCode, Value) {
    let (status, bytes) = send(app.clone(), req(method, path, token, body)).await;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        json(&bytes)
    };
    (status, value)
}

#[tokio::test]
async fn integration_credentials_are_masked_in_every_response() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let viewer = common::test_token("viewer");

    let name = format!("Telegram {}", uuid::Uuid::now_v7());
    let body = serde_json::json!({
        "platform": "telegram",
        "displayName": name,
        "config": {
            "botToken": "123456:SECRET-bot-token",
            "chatId": "42",
            "provider": { "clientSecret": "SECRET-client", "redirectUri": "https://example.com/cb" },
        },
    })
    .to_string();
    let (status, created) = call(&app, &admin, "POST", "/api/v1/integrations", Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert!(!created.to_string().contains("SECRET"), "{created}");
    let created = &created["integration"];
    assert_eq!(created["platform"], "telegram");
    assert_eq!(created["enabled"], false);
    let id = created["id"].as_str().unwrap().to_string();

    // The list and the single read, as a viewer.
    let (status, list) = call(&app, &viewer, "GET", "/api/v1/integrations", None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let mine = list["integrations"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == id.as_str())
        .expect("created integration is listed")
        .clone();
    let (status, one) = call(
        &app,
        &viewer,
        "GET",
        &format!("/api/v1/integrations/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{one}");
    assert_eq!(
        (&one["running"], &one["healthy"]),
        (&obj!(false), &obj!(false))
    );
    for row in [&mine, &one["integration"]] {
        assert_eq!(row["config"]["botToken"], "[REDACTED]");
        assert_eq!(row["config"]["provider"]["clientSecret"], "[REDACTED]");
        // Non-credential settings stay readable.
        assert_eq!(row["config"]["chatId"], "42");
        assert_eq!(
            row["config"]["provider"]["redirectUri"],
            "https://example.com/cb"
        );
    }
    assert!(!list.to_string().contains("SECRET"));

    // The database keeps the real credential for the integration to use.
    let stored: String = sqlx::query_scalar(
        "SELECT config->>'botToken' FROM integration.integrations WHERE id = $1",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(stored, "123456:SECRET-bot-token");

    let (status, _) = call(
        &app,
        &admin,
        "DELETE",
        &format!("/api/v1/integrations/{id}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

async fn stored_config(pool: &PgPool, id: &str) -> Value {
    sqlx::query_scalar("SELECT config FROM integration.integrations WHERE id = $1")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn an_edit_changes_what_it_names_and_keeps_masked_credentials() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let send_json = async |method: &str, path: &str, body: Value| {
        call(&app, &admin, method, path, Some(&body.to_string())).await
    };

    for body in [
        obj!({}),
        obj!({"platform": "jira"}),
        obj!({"displayName": "x"}),
    ] {
        let (status, _) = send_json("POST", "/api/v1/integrations", body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    let config = obj!({
        "instanceUrl": "https://one.example", "email": "me@example.com", "apiToken": "SECRET",
    });
    let (status, created) = send_json(
        "POST",
        "/api/v1/integrations",
        obj!({"platform": "jira", "displayName": "One", "enabled": true, "config": config}),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["integration"]["enabled"], true);
    let id = created["integration"]["id"].as_str().unwrap().to_string();
    let path = format!("/api/v1/integrations/{id}");
    let set_status = "UPDATE integration.integrations SET status = 'connected' WHERE id = $1";
    sqlx::query(set_status)
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();

    // A rename leaves the connection as it is.
    let (status, renamed) = send_json("PUT", &path, obj!({"displayName": "Two"})).await;
    assert_eq!(status, StatusCode::OK, "{renamed}");
    let renamed = &renamed["integration"];
    assert_eq!(renamed["displayName"], "Two");
    assert_eq!(renamed["status"], "connected");
    assert_eq!(stored_config(&pool, &id).await, config);

    // Neither does it explain away why the last start failed.
    sqlx::query(
        "UPDATE integration.integrations SET status = 'error', error_message = 'refused'
         WHERE id = $1",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let (_, renamed) = send_json("PUT", &path, obj!({"displayName": "Three"})).await;
    let renamed = &renamed["integration"];
    assert_eq!(
        (&renamed["status"], &renamed["errorMessage"]),
        (&obj!("error"), &obj!("refused"))
    );

    // The config as read, with one setting changed: the credential survives,
    // and has to prove itself again.
    let mut edited = renamed["config"].clone();
    assert_eq!(edited["apiToken"], "[REDACTED]");
    edited["email"] = obj!("new@example.com");
    let (status, answer) = send_json("PUT", &path, obj!({"config": edited})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert!(!answer.to_string().contains("SECRET"), "{answer}");
    assert_eq!(answer["integration"]["status"], "disconnected");
    assert_eq!(answer["integration"]["errorMessage"], Value::Null);
    let stored = stored_config(&pool, &id).await;
    assert_eq!(stored["apiToken"], "SECRET");
    assert_eq!(stored["email"], "new@example.com");

    // A masked credential does not move to another server.
    let mut moved = edited.clone();
    moved["instanceUrl"] = obj!("https://elsewhere.example");
    let (status, _) = send_json("PUT", &path, obj!({"config": moved})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(stored_config(&pool, &id).await, stored);
    moved["apiToken"] = obj!("NEW");
    let (status, _) = send_json("PUT", &path, obj!({"config": moved})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(stored_config(&pool, &id).await, moved);

    // The list takes filters; `running` counts the connected ones.
    sqlx::query(set_status)
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
    let count = async |query: &str| {
        let (status, list) = call(
            &app,
            &admin,
            "GET",
            &format!("/api/v1/integrations{query}"),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{list}");
        let rows = list["integrations"].as_array().unwrap();
        assert_eq!(list["total"], rows.len());
        let running = rows
            .iter()
            .filter(|row| row["enabled"] == true && row["status"] == "connected")
            .count();
        assert_eq!(list["running"], running);
        rows.iter().filter(|row| row["id"] == id.as_str()).count()
    };
    assert_eq!(count("").await, 1);
    assert_eq!(count("?platform=jira&enabled=true").await, 1);
    assert_eq!(count("?platform=github").await, 0);
    assert_eq!(count("?enabled=false").await, 0);

    // Enabling through /status claims no connection of its own.
    let (status, _) = send_json("PUT", &path, obj!({"enabled": false})).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(count("?enabled=false").await, 1);
    let (status, _) = send_json("PUT", &format!("{path}/status"), obj!({"enabled": true})).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, one) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(one["integration"]["enabled"], true);
    assert_eq!(one["integration"]["status"], "disconnected");

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, path) in [("PUT", path.clone()), ("PUT", format!("{path}/status"))] {
        let (status, _) = send_json(method, &path, obj!({"enabled": true})).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
    let (status, _) = send_json("PUT", &path, obj!({"config": {}})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
