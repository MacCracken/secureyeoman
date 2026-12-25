//! Database-backed auth tests. They need a PostgreSQL database with the
//! shipped migrations applied (`packages/core/src/storage/migrations/*.sql`)
//! and are skipped unless `SY_TEST_DATABASE_URL` points at one, e.g.
//! `postgres:///sy?host=/var/run/postgresql&user=postgres`.

#[allow(dead_code)]
mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode};
use sy_core::auth::jwt::{JwtConfig, validate_token};
use sy_core::server::build_router;

fn with_api_key(path: &str, key: &str) -> Request<Body> {
    Request::get(path)
        .header("x-api-key", key)
        .body(Body::empty())
        .unwrap()
}

fn refresh_with(token: &str) -> Request<Body> {
    Request::post("/api/v1/auth/refresh")
        .header("content-type", "application/json")
        .body(Body::from(format!(r#"{{"refreshToken":"{token}"}}"#)))
        .unwrap()
}

fn json(body: &[u8]) -> serde_json::Value {
    serde_json::from_slice(body).unwrap()
}

#[tokio::test]
async fn api_key_lifecycle_against_the_shipped_schema() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token_for("admin-1", "admin");

    // Create: the raw key comes back exactly once; the hash never does.
    let (status, body) = common::send(
        app.clone(),
        common::authed_post(
            "/api/v1/auth/api-keys",
            &admin,
            r#"{"name":"lifecycle","role":"viewer","expiresInDays":1}"#,
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let created = json(&body);
    let raw = created["rawKey"].as_str().unwrap().to_string();
    let id = created["id"].as_str().unwrap().to_string();
    assert!(raw.starts_with("sck_"));
    assert_eq!(created["prefix"], raw[..8]);
    assert_eq!(created["role"], "viewer");
    assert!(created.get("keyHash").is_none());
    assert!(created["expiresAt"].as_str().unwrap().ends_with('Z'));

    // Authenticate with it: the key acts as its creator, with the key's role.
    let (status, body) = common::send(app.clone(), with_api_key("/api/v1/auth/me", &raw)).await;
    assert_eq!(status, StatusCode::OK);
    let me = json(&body);
    assert_eq!(me["userId"], "admin-1");
    assert_eq!(me["role"], "viewer");
    // ...and the role binds: a viewer key cannot manage keys.
    let (status, _) = common::send(app.clone(), with_api_key("/api/v1/auth/api-keys", &raw)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    // List (dashboard shape) and usage endpoints.
    let (status, body) = common::send(
        app.clone(),
        common::authed_get("/api/v1/auth/api-keys", &admin),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let keys = json(&body)["keys"].as_array().unwrap().clone();
    let listed = keys.iter().find(|k| k["id"] == id.as_str()).unwrap();
    assert_eq!(listed["prefix"], raw[..8]);
    assert!(listed.get("keyHash").is_none());
    let (status, body) = common::send(
        app.clone(),
        common::authed_get(&format!("/api/v1/auth/api-keys/{id}/usage?from=0"), &admin),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(json(&body)["usage"].is_array());
    let (status, body) = common::send(
        app.clone(),
        common::authed_get("/api/v1/auth/api-keys/usage/summary", &admin),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(json(&body)["summary"].is_array());

    // Revoke: immediately unusable, and a second revoke is a 404.
    let revoke = || {
        Request::delete(format!("/api/v1/auth/api-keys/{id}"))
            .header("authorization", format!("Bearer {admin}"))
            .body(Body::empty())
            .unwrap()
    };
    let (status, body) = common::send(app.clone(), revoke()).await;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let (status, body) = common::send(app.clone(), revoke()).await;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let (status, _) = common::send(app, with_api_key("/api/v1/auth/me", &raw)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn refresh_tokens_are_single_use_across_instances() {
    // Two app instances share only the database (fresh in-memory caches), as
    // behind a load balancer: a token redeemed on one is refused by the other.
    let (Some(a), Some(b)) = (common::db_state().await, common::db_state().await) else {
        return;
    };
    let token = common::test_refresh_token_for("u-db", "operator");
    let (status, _) = common::send(build_router(a), refresh_with(&token)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = common::send(build_router(b), refresh_with(&token)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_refresh_that_cannot_be_recorded_costs_nobody_their_session() {
    let Some(healthy) = common::db_state().await else {
        return;
    };
    // The database still answers, but takes no writes: a failover, a full disk.
    let options: sqlx::postgres::PgConnectOptions = std::env::var("SY_TEST_DATABASE_URL")
        .unwrap()
        .parse()
        .unwrap();
    let read_only =
        sqlx::PgPool::connect_with(options.options([("default_transaction_read_only", "on")]))
            .await
            .unwrap();
    let failing = build_router(common::test_state().with_db(read_only));

    let token = common::test_refresh_token_for("u-readonly", "operator");
    // A 401 would sign the user out. The second try is a 503 too: the first
    // one did not use the token up on this instance.
    for _ in 0..2 {
        let (status, body) = common::send(failing.clone(), refresh_with(&token)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(json(&body)["error"].as_str().unwrap().contains("database"));
    }
    let healthy = build_router(healthy);
    let (status, _) = common::send(healthy.clone(), refresh_with(&token)).await;
    assert_eq!(status, StatusCode::OK);
    // Once, all the same.
    let (status, _) = common::send(healthy, refresh_with(&token)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_refresh_the_client_gave_up_on_can_be_tried_again() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let token = common::test_refresh_token_for("u-impatient", "operator");
    let config = JwtConfig {
        secret: common::TEST_JWT_SECRET.to_string(),
        ..Default::default()
    };
    let jti = validate_token(&config, &token).unwrap().jti;

    // The database is slow to record the redemption, here because another
    // transaction holds the row.
    let mut slow = pool.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO auth.revoked_tokens (jti, user_id, revoked_at, expires_at)
         VALUES ($1, 'u-impatient', 0, 0)",
    )
    .bind(&jti)
    .execute(&mut *slow)
    .await
    .unwrap();
    let holder: String = sqlx::query_scalar("SELECT pg_current_xact_id()::xid::text")
        .fetch_one(&mut *slow)
        .await
        .unwrap();
    let redeeming = async {
        let waits = "SELECT EXISTS (SELECT 1 FROM pg_locks
                                    WHERE transactionid::text = $1 AND NOT granted)";
        while !sqlx::query_scalar::<_, bool>(waits)
            .bind(&holder)
            .fetch_one(&pool)
            .await
            .unwrap()
        {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    };
    // A client that hangs up ends the request, as dropping it does here.
    tokio::select! {
        (status, _) = common::send(app.clone(), refresh_with(&token)) => {
            panic!("answered {status} without waiting for the row")
        }
        waiting = tokio::time::timeout(std::time::Duration::from_secs(60), redeeming) => {
            waiting.expect("the token was never redeemed")
        }
    }
    slow.rollback().await.unwrap();

    // The abandoned request handed out no tokens, so it used none up.
    let (status, _) = common::send(app, refresh_with(&token)).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn logout_survives_a_restart() {
    let Some(a) = common::db_state().await else {
        return;
    };
    let token = common::test_token_for("u-restart", "viewer");
    let (status, _) = common::send(
        build_router(a),
        common::authed_post("/api/v1/auth/logout", &token, "{}"),
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    // A fresh instance (empty cache) still refuses it, from the DB record.
    let b = common::db_state().await.unwrap();
    let (status, _) = common::send(
        build_router(b),
        common::authed_get("/api/v1/auth/me", &token),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn a_key_that_cannot_be_looked_up_is_not_called_wrong() {
    const SERVICE_KEY: &str = "the key of the MCP service, which needs no database";
    let Some(state) = common::db_state().await else {
        return;
    };
    let state = state.with_mcp_api_key(SERVICE_KEY);
    let app = build_router(state.clone());
    let me = || with_api_key("/api/v1/auth/me", "sck_unknown");
    let verify = || {
        Request::post("/api/v1/auth/verify")
            .header("x-api-key", SERVICE_KEY)
            .header("content-type", "application/json")
            .body(Body::from(r#"{"token":"sck_unknown"}"#))
            .unwrap()
    };
    let (status, _) = common::send(app.clone(), me()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = common::send(app.clone(), verify()).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    state.db().unwrap().close().await;
    let (status, _) = common::send(app.clone(), me()).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    let (status, _) = common::send(app, verify()).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
}
