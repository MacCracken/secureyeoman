//! Database-backed MCP tests: server rows with NULL `args`/`env` read as the
//! TS storage mapped them, resources are live-connection state, never a
//! table, the MCP service registers with its tools, and environment values and
//! credentials go in but never come out. Skipped unless `SY_TEST_DATABASE_URL`
//! is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::{authed_request as req, call, json, send};
use serde_json::{Value, json as js};
use sy_core::server::build_router;

#[tokio::test]
async fn servers_with_null_json_columns_decode_and_resources_are_empty() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");

    let id = format!("mcp-{}", uuid::Uuid::now_v7());
    sqlx::query(
        "INSERT INTO mcp.servers (id, name, args, env, created_at, updated_at)
         VALUES ($1, $1, NULL, NULL, 1, 1)",
    )
    .bind(&id)
    .execute(&pool)
    .await
    .unwrap();

    let (status, body) = send(app.clone(), req("GET", "/api/v1/mcp/servers", &admin, None)).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let list = json(&body);
    let server = list["servers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id.as_str())
        .expect("server listed")
        .clone();
    assert_eq!(server["args"], serde_json::json!([]));
    assert_eq!(server["env"], serde_json::json!({}));

    let (status, body) = send(
        app.clone(),
        req("GET", &format!("/api/v1/mcp/servers/{id}"), &admin, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body), server);
    let (status, body) = send(
        app.clone(),
        req("GET", "/api/v1/mcp/resources", &admin, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        json(&body),
        serde_json::json!({ "resources": [], "total": 0 })
    );

    sqlx::query("DELETE FROM mcp.servers WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
}

/// Held by the tests that register the bundled server: there is one of it.
static BUNDLED: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const MCP_KEY: &str = "mcp-key-0123456789abcdef0123456789abcdef";

/// A POST as the MCP service sends it, with its key.
async fn as_service(app: &Router, path: &str, body: &Value) -> (StatusCode, Value) {
    let request = Request::post(path)
        .header("x-api-key", MCP_KEY)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let (status, body) = send(app.clone(), request).await;
    (status, json(&body))
}

#[tokio::test]
async fn the_mcp_service_registers_its_tools_and_the_switches_hide_them() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _bundled = BUNDLED.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state.with_mcp_api_key(MCP_KEY));
    let admin = common::test_token("admin");
    let external = format!("ext-{}", uuid::Uuid::now_v7());
    let clean = async || {
        sqlx::query("DELETE FROM mcp.servers WHERE name = ANY($1)")
            .bind(["YEOMAN MCP".to_string(), external.clone()])
            .execute(&pool)
            .await
            .unwrap();
    };
    clean().await;
    let before: Vec<(String, String)> = sqlx::query_as("SELECT key, value FROM mcp.config")
        .fetch_all(&pool)
        .await
        .unwrap();
    let policy_before: Option<String> =
        sqlx::query_scalar("SELECT value FROM security.policy WHERE key = 'security_policy'")
            .fetch_optional(&pool)
            .await
            .unwrap();
    let allow_netbox = async |on: bool| {
        let change = js!({ "allowNetBoxWrite": on });
        let path = "/api/v1/security/policy";
        let (status, body) = call(&app, &admin, "PATCH", path, Some(&change)).await;
        assert_eq!(status, StatusCode::OK, "{body}");
    };
    allow_netbox(false).await;
    let flags = js!({
        "exposeGit": false, "exposeWeb": true, "exposeWebScraping": true, "exposeWebSearch": false,
        "exposeNetworkTools": true,
    });
    let (status, _) = call(&app, &admin, "PATCH", "/api/v1/mcp/config", Some(&flags)).await;
    assert_eq!(status, StatusCode::OK);

    let tool = |name: &str| js!({ "name": name, "description": format!("Runs {name}"), "inputSchema": { "type": "object" } });
    let registration = |names: &[&str]| {
        js!({
            "name": "YEOMAN MCP",
            "transport": "streamable-http",
            "url": "http://mcp:3001",
            "enabled": true,
            "tools": names.iter().map(|n| tool(n)).collect::<Vec<_>>(),
        })
    };
    let (status, body) = as_service(
        &app,
        "/api/v1/mcp/servers",
        &registration(&[
            "git_log",
            "web_search",
            "web_scrape_html",
            "memory_recall",
            "netbox_sites",
            "git_log",
        ]),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let id = body["server"]["id"].as_str().unwrap().to_string();
    let (status, body) = as_service(
        &app,
        "/api/v1/mcp/servers",
        &js!({ "name": external, "tools": [tool("git_blame"), tool("netbox_x")] }),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    let listed = async |server: &str| {
        let (status, body) = call(&app, &admin, "GET", "/api/v1/mcp/tools", None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let tools = body["tools"].as_array().unwrap().clone();
        assert_eq!(body["total"], tools.len());
        tools
            .into_iter()
            .filter(|t| t["serverName"] == server)
            .collect::<Vec<_>>()
    };
    let names = |tools: &[Value]| -> Vec<String> {
        tools
            .iter()
            .map(|t| t["name"].as_str().unwrap().to_string())
            .collect()
    };

    let own = listed("YEOMAN MCP").await;
    assert_eq!(names(&own), ["memory_recall", "web_scrape_html"]);
    assert_eq!(
        own[0],
        js!({
            "name": "memory_recall",
            "serverId": id,
            "serverName": "YEOMAN MCP",
            "description": "Runs memory_recall",
            "inputSchema": { "type": "object" },
        })
    );
    // The flags and the policy are about this server's own tools only.
    assert_eq!(names(&listed(&external).await), ["git_blame", "netbox_x"]);
    allow_netbox(true).await;
    let flags = js!({ "exposeGit": true, "exposeWebScraping": false, "exposeWebSearch": true });
    let (status, _) = call(&app, &admin, "PATCH", "/api/v1/mcp/config", Some(&flags)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        names(&listed("YEOMAN MCP").await),
        ["git_log", "memory_recall", "netbox_sites", "web_search"]
    );
    // The catalog goes by the same switches.
    let (_, catalog) = call(&app, &admin, "GET", "/api/v1/mcp/tools/list", None).await;
    let (_, tools) = call(&app, &admin, "GET", "/api/v1/mcp/tools", None).await;
    assert_eq!(catalog, tools);

    // Switched off, a server shows no tools, and registering again neither
    // switches it on nor keeps the tools it no longer has.
    let server = format!("/api/v1/mcp/servers/{id}");
    let (status, body) = call(
        &app,
        &admin,
        "PATCH",
        &server,
        Some(&js!({"enabled": false})),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["tools"], js!([]));
    assert!(listed("YEOMAN MCP").await.is_empty());
    let (status, body) = as_service(
        &app,
        "/api/v1/mcp/servers",
        &registration(&["memory_recall", "memory_store"]),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["server"]["id"], id.as_str());
    assert_eq!(body["server"]["enabled"], false);
    assert!(listed("YEOMAN MCP").await.is_empty());
    let (_, body) = call(
        &app,
        &admin,
        "PATCH",
        &server,
        Some(&js!({"enabled": true})),
    )
    .await;
    assert_eq!(
        names(body["tools"].as_array().unwrap()),
        ["memory_recall", "memory_store"]
    );
    assert_eq!(body["tools"][0]["serverId"], id.as_str());

    let (status, _) = call(&app, &admin, "DELETE", &server, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "DELETE", &server, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    clean().await;
    sqlx::query("DELETE FROM security.policy WHERE key = 'security_policy'")
        .execute(&pool)
        .await
        .unwrap();
    if let Some(policy) = policy_before {
        sqlx::query(
            "INSERT INTO security.policy (key, value, updated_at)
             VALUES ('security_policy', $1, 1)",
        )
        .bind(policy)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query("DELETE FROM mcp.config")
        .execute(&pool)
        .await
        .unwrap();
    for (key, value) in before {
        sqlx::query("INSERT INTO mcp.config (key, value) VALUES ($1, $2)")
            .bind(key)
            .bind(value)
            .execute(&pool)
            .await
            .unwrap();
    }
}

/// What packages/mcp/src/middleware/audit-logger.ts sends, with the key it
/// sends it with. Who acted and where it came from are not the client's to say.
#[tokio::test]
async fn the_mcp_service_key_appends_tool_calls_to_the_audit_log() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state.with_mcp_api_key(MCP_KEY));
    let record = js!({
        "event": "mcp_tool_call",
        "level": "error",
        "message": "MCP tool call failed: web_search",
        "userId": "admin",
        "metadata": {
            "toolName": "web_search",
            "args": { "query": "x" },
            "duration": 12,
            "success": false,
            "error": "timeout",
            "source": "sy-core",
        },
    });
    let (status, body) = as_service(&app, "/api/v1/audit", &record).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let entry = sy_core::db::audit::get_entry(&pool, body["id"].as_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(entry.event, "mcp_tool_call");
    assert_eq!(entry.level, "error");
    assert_eq!(entry.user_id.as_deref(), Some("mcp-service"));
    let metadata = entry.metadata.unwrap();
    assert_eq!(metadata["source"], "mcp");
    assert_eq!(metadata["toolName"], "web_search");
    assert_eq!(metadata["args"]["query"], "x");

    let mut forged = record;
    forged["event"] = "auth_success".into();
    let (status, _) = as_service(&app, "/api/v1/audit", &forged).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

/// A pool that answers every query with an error.
async fn dead_pool() -> sqlx::PgPool {
    let pool = sqlx::postgres::PgPoolOptions::new()
        .connect_lazy("postgres://127.0.0.1/none")
        .unwrap();
    pool.close().await;
    pool
}

/// Defaults in place of the settings would show switches as they are not, and
/// saving the page would then store them.
#[tokio::test]
async fn settings_that_cannot_be_read_are_an_error() {
    let state = common::test_state().with_mcp_api_key(MCP_KEY);
    let app = build_router(state.with_db(dead_pool().await));
    for (method, path) in [
        ("GET", "/api/v1/mcp/config"),
        ("PATCH", "/api/v1/mcp/config"),
        ("GET", "/api/v1/mcp/tools"),
        ("GET", "/api/v1/mcp/tools/list"),
    ] {
        // The service's key is known without the database.
        let request = Request::builder()
            .method(method)
            .uri(path)
            .header("x-api-key", MCP_KEY)
            .header("content-type", "application/json")
            .body(Body::from("{}"))
            .unwrap();
        let (status, body) = send(app.clone(), request).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{method} {path}");
        assert_eq!(
            json(&body),
            js!({ "error": "Internal server error" }),
            "{method} {path}"
        );
    }
}

#[tokio::test]
async fn env_values_are_stored_and_never_shown() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let name = format!("env-{}", uuid::Uuid::now_v7());
    let env = js!({ "EXA_API_KEY": "s3cret-value", "REGION": "eu" });
    let shown = js!({ "EXA_API_KEY": "[REDACTED]", "REGION": "[REDACTED]" });
    const SERVERS: &str = "/api/v1/mcp/servers";

    let body = js!({ "name": name, "command": "npx", "env": env });
    let (status, created) = call(&app, &admin, "POST", SERVERS, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["server"]["env"], shown);
    let id = created["server"]["id"].as_str().unwrap().to_string();
    let server = format!("{SERVERS}/{id}");

    let (_, one) = call(&app, &admin, "GET", &server, None).await;
    assert_eq!(one["env"], shown);
    let (_, list) = call(&app, &admin, "GET", SERVERS, None).await;
    assert!(!list.to_string().contains("s3cret-value"));
    let off = js!({ "enabled": false });
    let (_, patched) = call(&app, &admin, "PATCH", &server, Some(&off)).await;
    assert_eq!(patched["server"]["env"], shown);

    // What a client has read, it can save without loss.
    let (status, saved) = call(&app, &admin, "POST", SERVERS, Some(&one)).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let stored: Value = sqlx::query_scalar("SELECT env FROM mcp.servers WHERE id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(stored, env);

    // But not as another server, whose values would be the placeholders.
    let mut copy = one;
    copy["name"] = format!("{name}-copy").into();
    let (status, body) = call(&app, &admin, "POST", SERVERS, Some(&copy)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    let (status, _) = call(&app, &admin, "DELETE", &server, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn credentials_are_stored_encrypted_and_listed_by_name() {
    use base64::Engine;
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let id = format!("cred-{}", uuid::Uuid::now_v7());
    sqlx::query("INSERT INTO mcp.servers (id, name, created_at, updated_at) VALUES ($1, $1, 1, 1)")
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
    let credentials = format!("/api/v1/mcp/servers/{id}/credentials");
    let api_key = format!("{credentials}/API_KEY");

    let (status, body) = call(&app, &admin, "GET", &credentials, None).await;
    assert_eq!((status, body), (StatusCode::OK, js!({ "keys": [] })));
    let put = async |path: &str, value: &str| {
        call(&app, &admin, "PUT", path, Some(&js!({ "value": value }))).await
    };
    for value in ["first", "pässword 2"] {
        let (status, body) = put(&api_key, value).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body, js!({ "message": "Credential stored" }));
    }
    let (status, _) = put(&format!("{credentials}/ANOTHER"), "x").await;
    assert_eq!(status, StatusCode::OK);
    let (_, body) = call(&app, &admin, "GET", &credentials, None).await;
    assert_eq!(body, js!({ "keys": ["ANOTHER", "API_KEY"] }));

    // The format of packages/core/src/mcp/credential-manager.ts.
    let stored: String = sqlx::query_scalar(
        "SELECT encrypted_value FROM mcp.server_credentials WHERE server_id = $1 AND key = 'API_KEY'",
    )
    .bind(&id)
    .fetch_one(&pool)
    .await
    .unwrap();
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(stored)
        .unwrap();
    let (iv, rest) = bytes.split_at(12);
    let (tag, ciphertext) = rest.split_at(16);
    let secret = format!("{}secureyeoman-mcp-credentials", common::TEST_JWT_SECRET);
    let key: Vec<u8> = {
        let hex = sy_core::crypto::sha256(secret.as_bytes());
        let byte = |i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap();
        (0..64).step_by(2).map(byte).collect()
    };
    let plain =
        sy_core::crypto::aes_256_gcm_decrypt(&[ciphertext, tag].concat(), &key, iv).unwrap();
    assert_eq!(plain, "pässword 2".as_bytes());

    let (status, _) = put(&format!("{credentials}/A%3DB"), "x").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let nowhere = "/api/v1/mcp/servers/no-such-server/credentials";
    let (status, _) = put(&format!("{nowhere}/API_KEY"), "x").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(&app, &admin, "GET", nowhere, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = call(&app, &admin, "DELETE", &api_key, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "DELETE", &api_key, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    sqlx::query("DELETE FROM mcp.servers WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
}

/// The bundled service on a private address is asked; any other server there
/// is not, and is not said to be well either.
#[tokio::test]
async fn health_is_what_a_check_found() {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    let Some(state) = common::db_state().await else {
        return;
    };
    let _bundled = BUNDLED.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state.with_mcp_api_key(MCP_KEY));
    let admin = common::test_token("admin");
    let external = format!("ext-{}", uuid::Uuid::now_v7());
    let clean = async || {
        sqlx::query("DELETE FROM mcp.servers WHERE name = ANY($1)")
            .bind(["YEOMAN MCP".to_string(), external.clone()])
            .execute(&pool)
            .await
            .unwrap();
    };
    clean().await;

    // Like the MCP service, it has nothing at its root.
    let up = Arc::new(AtomicBool::new(true));
    let requests = Arc::new(AtomicUsize::new(0));
    let (is_up, counter) = (up.clone(), requests.clone());
    let service: Router = Router::new()
        .route(
            "/health",
            axum::routing::get(async move || {
                if is_up.load(Ordering::SeqCst) {
                    StatusCode::OK
                } else {
                    StatusCode::INTERNAL_SERVER_ERROR
                }
            }),
        )
        .layer(axum::middleware::from_fn(
            move |request, next: axum::middleware::Next| {
                counter.fetch_add(1, Ordering::SeqCst);
                next.run(request)
            },
        ));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, service).await });

    let bundled = js!({ "name": "YEOMAN MCP", "transport": "streamable-http", "url": url });
    let operator = common::test_token("operator");
    let servers = "/api/v1/mcp/servers";
    let (status, _) = call(&app, &operator, "POST", servers, Some(&bundled)).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "not the operator's name");
    let (status, body) = as_service(&app, servers, &bundled).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let own = body["server"]["id"].as_str().unwrap().to_string();
    let body = js!({ "name": external, "transport": "streamable-http", "url": url });
    let (status, body) = call(&app, &operator, "POST", servers, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let other = body["server"]["id"].as_str().unwrap().to_string();

    let check = async |id: &str| {
        let path = format!("{servers}/{id}/health/check");
        let (status, body) = call(&app, &operator, "POST", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    };
    let last = async |id: &str| {
        let path = format!("{servers}/{id}/health");
        let (status, body) = call(&app, &operator, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let (_, all) = call(&app, &operator, "GET", "/api/v1/mcp/health", None).await;
        let listed = all["health"].as_array().unwrap().iter();
        let listed = listed.filter(|h| h["serverId"] == id).collect::<Vec<_>>();
        assert_eq!(listed, [&body]);
        body
    };

    // Enabled, and nobody has asked yet.
    let unknown = js!({
        "serverId": own, "status": "unknown", "latencyMs": null, "consecutiveFailures": 0,
        "lastCheckedAt": null, "lastSuccessAt": null, "lastError": null,
    });
    assert_eq!(last(&own).await, unknown);
    let well = check(&own).await;
    assert_eq!(well["status"], "healthy", "{well}");
    assert!(well["latencyMs"].is_u64(), "{well}");
    assert!(well["lastSuccessAt"].as_i64().unwrap() > 1_700_000_000_000);
    assert_eq!(last(&own).await, well);

    up.store(false, Ordering::SeqCst);
    for failures in 1..=5 {
        let ill = check(&own).await;
        let status = if failures < 5 {
            "degraded"
        } else {
            "unhealthy"
        };
        assert_eq!(ill["status"], status);
        assert_eq!(ill["consecutiveFailures"], failures);
        assert_eq!(ill["lastError"], "HTTP 500");
        assert_eq!(ill["latencyMs"], Value::Null);
        assert_eq!(ill["lastSuccessAt"], well["lastSuccessAt"]);
        assert_eq!(last(&own).await, ill);
    }
    let (_, server) = call(&app, &admin, "GET", &format!("{servers}/{own}"), None).await;
    assert_eq!(server["enabled"], true);
    up.store(true, Ordering::SeqCst);
    let again = check(&own).await;
    assert_eq!(again["status"], "healthy");
    assert_eq!(again["consecutiveFailures"], 0);
    assert_eq!(again["lastError"], Value::Null);
    // Registering again says nothing about its health, unless it moved.
    let (status, _) = as_service(&app, servers, &bundled).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(last(&own).await, again);
    let moved = js!({ "name": "YEOMAN MCP", "url": format!("{url}/elsewhere") });
    let (status, _) = as_service(&app, servers, &moved).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(last(&own).await, unknown);

    let asked = requests.load(Ordering::SeqCst);
    assert_eq!(asked, 7);
    let unasked = check(&other).await;
    assert_eq!(unasked["status"], "unknown");
    assert_eq!(unasked["lastCheckedAt"], Value::Null);
    let reason = unasked["lastError"].as_str().unwrap();
    assert!(reason.starts_with("Not checked"), "{reason}");
    assert_eq!(requests.load(Ordering::SeqCst), asked);
    assert_eq!(last(&other).await["status"], "unknown");

    for (method, path) in [("GET", "health"), ("POST", "health/check")] {
        let path = format!("{servers}/no-such-server/{path}");
        let (status, _) = call(&app, &admin, method, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
    clean().await;
}
