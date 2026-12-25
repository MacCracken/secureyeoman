//! Database-backed tests of what the server does for itself: migrations,
//! metrics, readiness, the MCP service key, backups, the audit file export and
//! tool-call records, and the security policy. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use std::net::SocketAddr;

use axum::Router;
use axum::body::Body;
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, Request, StatusCode};
use common::{authed_request as req, json, send};
use http_body_util::BodyExt;
use serde_json::{Value, json as js};
use sqlx::PgPool;
use sy_core::db::{audit, migrate};
use sy_core::server::build_router;
use tower::ServiceExt;

async fn call(
    app: &Router,
    token: &str,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let body = body.map(|b| b.to_string());
    let (status, bytes) = send(app.clone(), req(method, path, token, body.as_deref())).await;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        json(&bytes)
    };
    (status, value)
}

/// GET from a peer on a private network.
async fn get_as_peer(app: &Router, path: &str) -> (StatusCode, String) {
    let mut req = Request::get(path).body(Body::empty()).unwrap();
    let peer: SocketAddr = "172.18.0.9:40000".parse().unwrap();
    req.extensions_mut().insert(ConnectInfo(peer));
    let (status, body) = send(app.clone(), req).await;
    (status, String::from_utf8_lossy(&body).into_owned())
}

/// What `path` answers once the server finds its database up. Its probe has
/// little time, which a busy machine may exceed, and is repeated after a while.
async fn get_once_up(app: &Router, path: &str, says_so: &str) -> (StatusCode, String) {
    for _ in 0..60 {
        let (status, body) = get_as_peer(app, path).await;
        if body.contains(says_so) {
            return (status, body);
        }
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    }
    panic!("{path} never said {says_so:?}");
}

async fn recorded(pool: &PgPool, id: &str) -> bool {
    sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM schema_migrations WHERE id = $1)")
        .bind(id)
        .fetch_one(pool)
        .await
        .unwrap()
}

#[tokio::test]
async fn shipped_migrations_apply_and_are_recorded() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap();
    for (id, _) in migrate::MIGRATIONS {
        assert!(recorded(pool, id).await, "{id}");
    }
    // Two instances booting together: a file applied by both would fail.
    const TOGETHER: &str = "test_together";
    let clean_up = async || {
        sqlx::raw_sql(
            "DELETE FROM schema_migrations WHERE id = 'test_together';
             DROP TABLE IF EXISTS public.test_migration_together;",
        )
        .execute(pool)
        .await
        .unwrap();
    };
    clean_up().await;
    let file = [(TOGETHER, "CREATE TABLE public.test_migration_together ();")];
    let (one, other) = tokio::join!(migrate::run(pool, &file), migrate::run(pool, &file));
    assert_eq!(one.unwrap(), [""; 0]);
    assert_eq!(other.unwrap(), [""; 0]);
    assert!(recorded(pool, TOGETHER).await);
    clean_up().await;
}

#[tokio::test]
async fn a_failed_migration_is_reported_undone_and_tried_again() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap();
    const BROKEN: &str = "test_broken";
    const LATER: &str = "test_later";
    let clean_up = async || {
        sqlx::raw_sql(
            "DELETE FROM schema_migrations WHERE id IN ('test_broken', 'test_later');
             DROP TABLE IF EXISTS public.test_migration_half;
             DROP TABLE IF EXISTS public.test_migration_later;",
        )
        .execute(pool)
        .await
        .unwrap();
    };
    migrate::run(pool, &[]).await.unwrap(); // creates the table it records in
    clean_up().await;

    let migrations = [
        (
            BROKEN,
            "CREATE TABLE public.test_migration_half (); SELECT * FROM no_such_table;",
        ),
        (LATER, "CREATE TABLE public.test_migration_later ();"),
    ];
    assert_eq!(migrate::run(pool, &migrations).await.unwrap(), [BROKEN]);
    assert!(!recorded(pool, BROKEN).await);
    assert!(recorded(pool, LATER).await);
    let half: Option<String> =
        sqlx::query_scalar("SELECT to_regclass('public.test_migration_half')::text")
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(half, None, "half of a failed migration was kept");

    // The next boot, with the file repaired.
    let repaired = [
        (BROKEN, "CREATE TABLE public.test_migration_half ();"),
        migrations[1],
    ];
    assert_eq!(migrate::run(pool, &repaired).await.unwrap(), [""; 0]);
    assert!(recorded(pool, BROKEN).await);
    clean_up().await;
}

#[tokio::test]
async fn readiness_and_metrics_report_the_database() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let id = uuid::Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO task.tasks (id, type, name, input_hash, security_context_json, created_at)
         VALUES ($1, 'test', 'test', '', '{}', 0)",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let up = "\nsecureyeoman_database_up 1\n";
    let (status, body) = get_once_up(&app, "/metrics", up).await;
    assert_eq!(status, StatusCode::OK);
    let depth = body
        .lines()
        .find_map(|l| l.strip_prefix("secureyeoman_tasks_queue_depth "))
        .and_then(|n| n.parse::<i64>().ok());
    assert!(depth.is_some_and(|n| n >= 1), "{body}");
    sqlx::query("DELETE FROM task.tasks WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();

    for path in ["/health/ready", "/health"] {
        let (status, body) = get_once_up(&app, path, r#""database":true"#).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(json(body.as_bytes())["status"], "ok");
    }

    // The database goes away under a running server: alive, but not ready.
    pool.close().await;
    let state = common::db_state().await.unwrap();
    state.db().unwrap().close().await;
    let app = build_router(state);
    let (status, body) = get_as_peer(&app, "/health/ready").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
    let (status, body) = get_as_peer(&app, "/health").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(body.as_bytes())["status"], "degraded");
    assert_eq!(json(body.as_bytes())["checks"]["database"], false);
}

/// The figures the cost alert and the dashboards in `deploy/` read.
#[tokio::test]
async fn metrics_report_what_the_models_used_today() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let usage = async || {
        let (_, body) = get_once_up(&app, "/metrics", "secureyeoman_database_up 1\n").await;
        ["tokens_used_today", "cost_usd_today"].map(|name| {
            assert!(body.contains(&format!("# TYPE secureyeoman_{name} gauge\n")));
            body.lines()
                .find_map(|l| l.strip_prefix(&format!("secureyeoman_{name} ")))
                .and_then(|n| n.parse::<f64>().ok())
                .unwrap_or_else(|| panic!("no {name} in {body}"))
        })
    };
    let [tokens, cost] = usage().await;
    let model = format!("test-{}", uuid::Uuid::now_v7());
    sqlx::query(
        "INSERT INTO usage_records (provider, model, total_tokens, cost_usd, recorded_at)
         SELECT 'test', $1, tokens, cost, (EXTRACT(epoch FROM now() - age) * 1000)::bigint
         FROM (VALUES (300, 1.25, interval '0'), (200, 0.5, interval '0'),
                      (9000, 99.0, interval '1 day')) AS calls (tokens, cost, age)",
    )
    .bind(&model)
    .execute(&pool)
    .await
    .unwrap();
    let [tokens_now, cost_now] = usage().await;
    sqlx::query("DELETE FROM usage_records WHERE model = $1")
        .bind(&model)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(tokens_now - tokens, 500.0);
    assert!((cost_now - cost - 1.75).abs() < 1e-6, "{cost} {cost_now}");
}

#[tokio::test]
async fn keys_the_gateway_handed_out_are_revoked() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let (old, own) = (uuid::Uuid::now_v7(), uuid::Uuid::now_v7());
    for (key, name) in [
        (old, "MCP Service (auto-provisioned)"),
        (own, "MCP on the build server"),
    ] {
        sqlx::query(
            "INSERT INTO auth.api_keys (id, name, key_hash, key_prefix, role, user_id, created_at)
             VALUES ($1, $2, $3, 'sck_test', 'service', 'mcp-service', 1)",
        )
        .bind(key.to_string())
        .bind(name)
        .bind(sy_core::crypto::sha256(key.to_string().as_bytes()))
        .execute(&pool)
        .await
        .unwrap();
    }
    let status = async |key: uuid::Uuid| {
        let req = Request::get("/api/v1/mcp/servers")
            .header("x-api-key", key.to_string())
            .body(Body::empty())
            .unwrap();
        send(app.clone(), req).await.0
    };
    assert_eq!(status(old).await, StatusCode::OK);
    sqlx::raw_sql(common::migration_section("MCP service key"))
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(status(old).await, StatusCode::UNAUTHORIZED);
    assert_eq!(status(own).await, StatusCode::OK, "a key someone made");
    sqlx::query("DELETE FROM auth.api_keys WHERE id = ANY($1)")
        .bind([old, own].map(|k| k.to_string()))
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn backup_records_are_listed_and_deleted_under_the_path_clients_use() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id = uuid::Uuid::now_v7().to_string();
    let dump = tempfile::NamedTempFile::new().unwrap();
    sqlx::query(
        "INSERT INTO admin.backups (id, label, status, size_bytes, file_path, created_at)
         VALUES ($1, 'nightly', 'completed', 7, $2, $3)",
    )
    .bind(&id)
    .bind(dump.path().to_str().unwrap())
    .bind(i64::MAX)
    .execute(&pool)
    .await
    .unwrap();

    for base in ["/api/v1/admin/backups", "/api/v1/admin/backup/backups"] {
        let (status, body) = call(&app, &admin, "GET", &format!("{base}?limit=1"), None).await;
        assert_eq!(status, StatusCode::OK, "{base}: {body}");
        assert_eq!(body["backups"].as_array().unwrap().len(), 1);
        assert_eq!(body["backups"][0]["id"], id.as_str(), "newest first");
        assert_eq!(body["backups"][0]["sizeBytes"], 7);
        assert!(body["total"].as_i64().unwrap() >= 1);
        let (status, body) = call(&app, &admin, "GET", &format!("{base}/{id}"), None).await;
        assert_eq!(status, StatusCode::OK, "{base}: {body}");
        assert_eq!(body["backup"]["label"], "nightly");
    }
    let path = format!("/api/v1/admin/backups/{id}");
    let operator = common::test_token("operator");
    let (status, _) = call(&app, &operator, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!dump.path().exists(), "the dump outlived its record");
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// POST /api/v1/audit/export, raw.
async fn export(app: &Router, token: &str, body: Value) -> (StatusCode, HeaderMap, String) {
    let req = common::authed_post("/api/v1/audit/export", token, &body.to_string());
    let (parts, body) = app.clone().oneshot(req).await.unwrap().into_parts();
    let body = body.collect().await.unwrap().to_bytes();
    (
        parts.status,
        parts.headers,
        String::from_utf8_lossy(&body).into_owned(),
    )
}

#[tokio::test]
async fn tool_calls_are_recorded_and_exported_as_files() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let caller = format!("mcp-{}", uuid::Uuid::now_v7());
    let service = common::test_token_for(&caller, "service");
    let auditor = common::test_token("auditor");

    let record = |message: &str, level: &str| {
        js!({
            "event": "mcp_tool_call",
            "level": level,
            "message": message,
            "metadata": { "toolName": "web_search", "duration": 12, "success": level == "info" },
        })
    };
    for (message, level) in [("first, \"quoted\"", "info"), ("second", "error")] {
        let (status, body) = call(
            &app,
            &service,
            "POST",
            "/api/v1/audit",
            Some(record(message, level)),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        assert!(body["id"].is_string());
    }
    // Only the service's events, only known levels, only the service.
    let mut forged = record("x", "info");
    forged["event"] = "auth_success".into();
    let (status, _) = call(&app, &service, "POST", "/api/v1/audit", Some(forged)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(
        &app,
        &service,
        "POST",
        "/api/v1/audit",
        Some(record("x", "fatal")),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    for role in ["viewer", "operator", "auditor"] {
        let token = common::test_token(role);
        let (status, _) = call(
            &app,
            &token,
            "POST",
            "/api/v1/audit",
            Some(record("x", "info")),
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{role}");
    }
    let (status, _) = call(&app, &service, "GET", "/api/v1/audit", None).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "the service reads the log");

    // JSON Lines: one entry per line, the oldest first. The refusal above is on
    // record too, and another kind of event.
    let (status, headers, body) = export(
        &app,
        &auditor,
        js!({ "format": "jsonl", "userId": caller, "event": ["mcp_tool_call"] }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(headers["content-type"], "application/x-ndjson");
    assert_eq!(
        headers["content-disposition"],
        "attachment; filename=\"audit-export.jsonl\""
    );
    let lines: Vec<Value> = body.lines().map(|l| json(l.as_bytes())).collect();
    assert_eq!(lines.len(), 2, "{body}");
    assert_eq!(lines[0]["message"], "first, \"quoted\"");
    assert_eq!(lines[0]["metadata"]["toolName"], "web_search");
    assert_eq!(lines[0]["metadata"]["source"], "mcp");

    // CSV and syslog, and the level filter.
    let errors = |format: &str| js!({ "format": format, "userId": caller, "level": ["error"] });
    let (_, headers, body) = export(&app, &auditor, errors("csv")).await;
    assert_eq!(headers["content-type"], "text/csv; charset=utf-8");
    let lines: Vec<&str> = body.lines().collect();
    assert_eq!(lines.len(), 2, "a header and one entry: {body}");
    assert!(lines[1].contains("second"), "{body}");
    let (_, headers, body) = export(&app, &auditor, errors("syslog")).await;
    assert_eq!(headers["content-type"], "text/plain; charset=utf-8");
    assert_eq!(body.lines().count(), 1, "{body}");
    let (status, _, _) = export(&app, &auditor, js!({ "format": "xml" })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// The Twingate tools fail when their record is refused, and by then the key is
/// already made or revoked.
#[tokio::test]
async fn every_event_the_mcp_service_sends_is_recorded() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let service = common::test_token("service");
    for (event, level, stored_level) in [
        ("mcp_tool_call", "info", "info"),
        ("desktop_capture", "info", "info"),
        ("desktop_input", "warn", "warn"),
        ("desktop_clipboard", "info", "info"),
        ("diagnostic_call", "info", "info"),
        ("twingate_key_create", "warning", "warn"),
        ("twingate_key_revoke", "warning", "warn"),
        ("twingate_mcp_tool_call", "info", "info"),
        ("video_stream_start", "info", "info"),
        ("video_stream_stop", "info", "info"),
    ] {
        let record = js!({
            "event": event,
            "level": level,
            "message": "test",
            // Too large to keep: what was called must survive the cut.
            "metadata": { "tool": "some_tool", "args": "x".repeat(20_000) },
        });
        let (status, body) = call(&app, &service, "POST", "/api/v1/audit", Some(record)).await;
        assert_eq!(status, StatusCode::CREATED, "{event}: {body}");
        let row = audit::get_entry(&pool, body["id"].as_str().unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (row.event.as_str(), row.level.as_str()),
            (event, stored_level)
        );
        let metadata = row.metadata.unwrap();
        assert_eq!(metadata["tool"], "some_tool", "{event}");
        assert_eq!(metadata["source"], "mcp", "{event}");
        assert!(metadata.get("args").is_none(), "{event}");
    }
}

#[tokio::test]
async fn protections_that_do_not_exist_cannot_be_switched_on() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    const PATH: &str = "/api/v1/security/policy";
    for (field, value) in [
        ("promptGuardMode", js!("block")),
        ("responseGuardMode", js!("block")),
        ("jailbreakAction", js!("block")),
        ("jailbreakThreshold", js!(0.5)),
        ("abuseDetectionEnabled", js!(true)),
        ("contentGuardrailsToxicityEnabled", js!(true)),
        ("contentGuardrailsBlockedTopics", js!(["x"])),
        ("sandboxGvisor", js!(true)),
        ("allowAnomalyDetection", js!(true)),
    ] {
        // Together with a field that can be set: all or nothing.
        let body = js!({ "allowStorybook": true, field: value });
        let (status, body) = call(&app, &admin, "PATCH", PATH, Some(body)).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{field}: {body}");
        assert!(
            body["message"].as_str().unwrap().contains(field),
            "{field}: {body}"
        );
    }

    // Stored as "on" by an earlier version: reported as off all the same.
    let stored: Option<(String,)> =
        sqlx::query_as("SELECT value FROM security.policy WHERE key = 'security_policy'")
            .fetch_optional(&pool)
            .await
            .unwrap();
    let old = js!({
        "allowStorybook": true, "promptGuardMode": "block", "sandboxWasm": true,
        "contentGuardrailsToxicityEnabled": true, "contentGuardrailsBlockedTopics": ["x"],
        "contentGuardrailsPiiMode": "redact",
        "jailbreakAction": "block",
    });
    sqlx::query(
        "INSERT INTO security.policy (key, value, updated_at) VALUES ('security_policy', $1, 0)
         ON CONFLICT (key) DO UPDATE SET value = $1",
    )
    .bind(old.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let (status, policy) = call(&app, &admin, "GET", PATH, None).await;
    match stored {
        Some((value,)) => {
            sqlx::query("UPDATE security.policy SET value = $1 WHERE key = 'security_policy'")
                .bind(value)
        }
        None => sqlx::query("DELETE FROM security.policy WHERE key = 'security_policy'"),
    }
    .execute(&pool)
    .await
    .unwrap();
    assert_eq!(status, StatusCode::OK, "{policy}");
    for (field, value) in [
        ("allowStorybook", js!(true)),
        ("promptGuardMode", js!("disabled")),
        ("sandboxWasm", js!(false)),
        ("contentGuardrailsToxicityEnabled", js!(false)),
        ("contentGuardrailsBlockedTopics", js!([])),
        // Enforced, so as stored, and off where nothing is.
        ("contentGuardrailsPiiMode", js!("redact")),
        ("contentGuardrailsEnabled", js!(false)),
        ("contentGuardrailsBlockList", js!([])),
        ("jailbreakAction", Value::Null),
    ] {
        assert_eq!(policy[field], value, "{field}");
    }
    let not_enforced = policy["notEnforced"].as_array().unwrap();
    assert!(not_enforced.contains(&js!("promptGuardMode")));
    for enforced in [
        "allowStorybook",
        "contentGuardrailsEnabled",
        "contentGuardrailsPiiMode",
        "contentGuardrailsBlockList",
    ] {
        assert!(!not_enforced.contains(&js!(enforced)), "{enforced}");
    }

    // A list that could not be enforced is not taken.
    for bad in [js!(["regex:("]), js!([""]), js!(["regex:.*"])] {
        let body = js!({ "contentGuardrailsBlockList": bad });
        let (status, answer) = call(&app, &admin, "PATCH", PATH, Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{answer}");
        assert!(answer["error"].as_str().unwrap().contains("block list"));
    }
}

#[tokio::test]
async fn variables_that_steer_child_processes_are_not_secrets() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    for name in [
        "GIT_CONFIG_COUNT",
        "SSH_ASKPASS",
        "LD_PRELOAD",
        "NODE_OPTIONS",
    ] {
        let (status, body) = call(
            &app,
            &admin,
            "PUT",
            &format!("/api/v1/secrets/{name}"),
            Some(js!({ "value": "1" })),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}: {body}");
        assert!(std::env::var_os(name).is_none(), "{name} was set");
        let stored: bool =
            sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM security.policy WHERE key = $1)")
                .bind(format!("secret:{name}"))
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!stored, "{name} was stored");
    }
}

#[tokio::test]
async fn a_secret_whose_name_became_reserved_can_be_deleted() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let path = std::env::var_os("PATH").expect("the test runs with a PATH");
    sqlx::query(
        "INSERT INTO security.policy (key, value, updated_at) VALUES ('secret:PATH', 'x', 0)
         ON CONFLICT (key) DO NOTHING",
    )
    .execute(&pool)
    .await
    .unwrap();

    let (status, body) = call(&app, &admin, "DELETE", "/api/v1/secrets/PATH", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    let left: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM security.policy WHERE key = 'secret:PATH'")
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(left, 0);
    // The variable is the server's own, not the secret's.
    assert_eq!(std::env::var_os("PATH"), Some(path));
}

#[tokio::test]
async fn training_stats_count_what_an_export_would_draw_on() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let (status, before) = call(&app, &admin, "GET", "/api/v1/training/stats", None).await;
    assert_eq!(status, StatusCode::OK, "{before}");
    let id = uuid::Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO chat.conversations (id, title, created_at, updated_at)
         VALUES ($1, 'test', 0, 0)",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();
    let (_, after) = call(&app, &admin, "GET", "/api/v1/training/stats", None).await;
    sqlx::query("DELETE FROM chat.conversations WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(
        after["conversations"].as_i64().unwrap(),
        before["conversations"].as_i64().unwrap() + 1
    );
    assert!(after["memories"].is_i64() && after["knowledge"].is_i64());
}
