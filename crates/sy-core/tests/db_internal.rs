//! What the MCP service fetches at its start: the copies of its SSH keys and
//! the secrets stored for its tools. For that service only, and on the record.
//! Skipped unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::{call, json, send};
use serde_json::{Value, json as js};
use sy_core::server::build_router;

const MCP_KEY: &str = "mcp-key-0123456789abcdef0123456789abcdef";
const SSH_KEYS: &str = "/api/v1/internal/ssh-keys";
const RESOLVE: &str = "/api/v1/internal/secrets/resolve";

/// A request as the MCP service sends it, with its key.
async fn as_service(app: &Router, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method(method)
        .uri(path)
        .header("x-api-key", MCP_KEY)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let (status, body) = send(app.clone(), request).await;
    let body = if body.is_empty() {
        Value::Null
    } else {
        json(&body)
    };
    (status, body)
}

/// Wait for the audit entry that names `secret` among the secrets read.
async fn read_by(pool: &sqlx::PgPool, secret: &str) -> String {
    for _ in 0..100 {
        let user: Option<String> = sqlx::query_scalar(
            "SELECT COALESCE(user_id, '') FROM audit.entries
             WHERE event = 'secret_access' AND metadata->>'action' = 'read'
               AND metadata->'secrets' ? $1",
        )
        .bind(secret)
        .fetch_optional(pool)
        .await
        .unwrap();
        if let Some(user) = user {
            return user;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no audit entry for reading {secret}");
}

/// Wait for the audit entry of a request that `user` was refused.
async fn refused(pool: &sqlx::PgPool, user: &str, key: &str, value: &str) {
    for _ in 0..100 {
        let found: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM audit.entries
             WHERE event = 'permission_denied' AND user_id = $1 AND metadata->>$2 = $3)",
        )
        .bind(user)
        .bind(key)
        .bind(value)
        .fetch_one(pool)
        .await
        .unwrap();
        if found {
            return;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("no audit entry for refusing {user}");
}

/// `github_setup_ssh` stores a copy, a restart fetches it, and
/// `github_rotate_ssh_key` replaces it (packages/mcp/src/tools/github-api-tools.ts).
#[tokio::test]
async fn the_mcp_service_keeps_its_ssh_keys_here() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state.with_mcp_api_key(MCP_KEY));
    let id = uuid::Uuid::now_v7().simple().to_string().to_uppercase();
    // Stored in this order; by name the first would come last.
    let (first, second) = (format!("GITHUB_SSH_Z{id}"), format!("GITHUB_SSH_A{id}"));
    for (name, ciphertext) in [(&first, "b64-one"), (&second, "b64-two")] {
        let path = format!("/api/v1/secrets/{name}");
        let (status, body) = as_service(&app, "PUT", &path, js!({ "value": ciphertext })).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }

    let stored = async || {
        let (status, body) = as_service(&app, "GET", SSH_KEYS, Value::Null).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let mut keys = body["keys"].as_array().unwrap().clone();
        keys.retain(|key| key["name"].as_str().unwrap().contains(&id));
        keys
    };
    let one = js!({ "name": first, "ciphertext": "b64-one" });
    let two = js!({ "name": second, "ciphertext": "b64-two" });
    assert_eq!(stored().await, [one, two.clone()]);
    assert_eq!(read_by(&pool, &first).await, "mcp-service");

    let (status, _) = as_service(
        &app,
        "DELETE",
        &format!("/api/v1/secrets/{first}"),
        Value::Null,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(stored().await, [two]);
    for role in ["admin", "service", "operator", "viewer"] {
        let token = common::test_token(role);
        let (status, body) = call(&app, &token, "GET", SSH_KEYS, None).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{role}: {body}");
    }
    // An administrator passes the RBAC, so the handler records the attempt.
    let curious = format!("curious-{id}");
    let token = common::test_token_for(&curious, "admin");
    let (status, _) = call(&app, &token, "GET", SSH_KEYS, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    refused(&pool, &curious, "resource", "internal").await;
    // The role does not bring the right to store them: a user can have it too.
    let path = format!("/api/v1/secrets/{second}");
    let forged = js!({ "value": "x" });
    let token = common::test_token("service");
    for (method, body) in [("PUT", Some(&forged)), ("DELETE", None)] {
        let (status, body) = call(&app, &token, method, &path, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method}: {body}");
    }

    // The service can write no other secret, nor see which there are.
    let other = format!("OTHER_{id}");
    let other_path = format!("/api/v1/secrets/{other}");
    for (method, path) in [
        ("PUT", other_path.as_str()),
        ("PUT", "/api/v1/secrets/SHODAN_API_KEY"),
        ("DELETE", "/api/v1/secrets/OPENAI_API_KEY"),
        ("GET", "/api/v1/secrets"),
        ("GET", "/api/v1/secrets/OPENAI_API_KEY"),
    ] {
        let (status, body) = as_service(&app, method, path, js!({ "value": "x" })).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}: {body}");
    }
    refused(&pool, "mcp-service", "secret", &other).await;
    sqlx::query("DELETE FROM security.policy WHERE key = $1")
        .bind(format!("secret:{second}"))
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn the_mcp_service_gets_the_secrets_of_its_tools_and_no_others() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state.with_mcp_api_key(MCP_KEY));
    // Written past the API, which would put them into this process's environment.
    let store = async |name: &str, value: &str| {
        sqlx::query(
            "INSERT INTO security.policy (key, value, updated_at) VALUES ($1, $2, 1)
             ON CONFLICT (key) DO UPDATE SET value = $2",
        )
        .bind(format!("secret:{name}"))
        .bind(value)
        .execute(&pool)
        .await
        .unwrap();
    };
    store("EXA_API_KEY", "exa-value").await;
    store("PERPLEXITY_API_KEY", "for the model provider").await;
    store("SEARXNG_URL", "").await;

    let names = js!({ "names": [
        "EXA_API_KEY", "SEARXNG_URL", "PERPLEXITY_API_KEY", "PATH", "SECUREYEOMAN_JWT_SECRET", "x=y",
    ] });
    let (status, body) = as_service(&app, "POST", RESOLVE, names.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, js!({ "secrets": { "EXA_API_KEY": "exa-value" } }));
    assert_eq!(read_by(&pool, "EXA_API_KEY").await, "mcp-service");

    // What is only in the server's environment counts as well. The API puts a
    // secret there; without its row it is as if the operator had set it.
    let admin = common::test_token("admin");
    let path = "/api/v1/secrets/SHRUTI_API_KEY";
    let value = js!({ "value": "from the environment" });
    let (status, body) = call(&app, &admin, "PUT", path, Some(&value)).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    sqlx::query("DELETE FROM security.policy WHERE key = 'secret:SHRUTI_API_KEY'")
        .execute(&pool)
        .await
        .unwrap();
    let shruti = js!({ "names": ["SHRUTI_API_KEY"] });
    let (_, body) = as_service(&app, "POST", RESOLVE, shruti.clone()).await;
    let secrets = js!({ "SHRUTI_API_KEY": "from the environment" });
    assert_eq!(body, js!({ "secrets": secrets }));
    let (status, _) = call(&app, &admin, "DELETE", path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, body) = as_service(&app, "POST", RESOLVE, shruti).await;
    assert_eq!(body, js!({ "secrets": {} }));

    let too_many = js!({ "names": vec!["EXA_API_KEY"; 101] });
    for bad in [js!({}), js!({ "names": [] }), too_many] {
        let (status, _) = as_service(&app, "POST", RESOLVE, bad).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    for role in ["admin", "service", "operator", "viewer"] {
        let token = common::test_token(role);
        let (status, body) = call(&app, &token, "POST", RESOLVE, Some(&names)).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{role}: {body}");
        assert!(!body.to_string().contains("exa-value"), "{body}");
    }
    sqlx::query("DELETE FROM security.policy WHERE key = ANY($1)")
        .bind(["EXA_API_KEY", "PERPLEXITY_API_KEY", "SEARXNG_URL"].map(|n| format!("secret:{n}")))
        .execute(&pool)
        .await
        .unwrap();
}
