//! MCP routes — server, tool, resource, health, credential and config
//! management.

use std::sync::LazyLock;
use std::time::{Duration, Instant};

use axum::extract::{Extension, Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use base64::Engine;
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use super::not_implemented;
use super::respond::{bad_request, db_unavailable, error, internal_error, not_found};
use crate::auth::middleware::AuthContext;
use crate::crypto;
use crate::db::mcp;
use crate::privacy::redact::REDACTED;
use crate::state::AppState;

/// The name the bundled MCP service registers under. Only its tools have
/// switches, and only that service (or an administrator) may take the name.
const LOCAL_MCP_NAME: &str = "YEOMAN MCP";

/// The operator's switches over the tools of the bundled service: the first
/// two columns of `TOOL_SWITCHES` in packages/core/src/mcp/tool-switches.ts,
/// row by row (a test compares them). A tool needs every switch whose pattern
/// it matches, and one that matches none is always offered. The third column,
/// a personality's switches, is left out: no code here offers a tool to a
/// personality or runs one.
const TOOL_SWITCHES: &[(&str, &str)] = &[
    (r"^(git|github_(pr|issue|repo))_", "exposeGit"),
    (r"^github_(?!(pr|issue|repo)_)", "exposeGithub"),
    (r"^fs_", "exposeFilesystem"),
    (r"^web_", "exposeWeb"),
    (
        r"^web_(scrape_|extract_structured$|fetch_markdown$)",
        "exposeWebScraping",
    ),
    (r"^web_search", "exposeWebSearch"),
    (r"^browser_", "exposeBrowser"),
    (r"^desktop_", "exposeDesktopControl"),
    (
        r"^(network|netbox|nvd|subnet|wildcard|pcap)_",
        "exposeNetworkTools",
    ),
    (
        r"^network_(device|show|config|health|ping|traceroute)",
        "exposeNetworkTools",
    ),
    (
        r"^network_(discovery|topology|arp|mac|routing|ospf|bgp|interface|vlan)",
        "exposeNetworkTools",
    ),
    (
        r"^network_(acl|aaa|port|stp|software)",
        "exposeNetworkTools",
    ),
    (r"^netbox_", ALLOW_NETBOX),
    (r"^nvd_", "exposeNetworkTools"),
    (r"^(subnet|wildcard|pcap)_", "exposeNetworkTools"),
    (r"^twingate_", "exposeTwingateTools"),
    (r"^gmail_", "exposeGmail"),
    (r"^twitter_", "exposeTwitter"),
    (r"^intent_", "exposeOrgIntentTools"),
    (r"^kb_", "exposeKnowledgeBase"),
    (r"^docker_", "exposeDockerTools"),
    (r"^gha_", "exposeGithubActions"),
    (r"^jenkins_", "exposeJenkins"),
    (r"^gitlab_", "exposeGitlabCi"),
    (r"^northflank_", "exposeNorthflank"),
    (r"^agnostic_", "exposeAgnosticTools"),
    (r"^agnos_", "exposeAgnosTools"),
    (r"^(bullshift|trading|market)_", "exposeBullshiftTools"),
    (r"^photisnadi_", "exposePhotisnadiTools"),
    (r"^ifran_", "exposeIfranTools"),
    (r"^delta_", "exposeDeltaTools"),
    (r"^edge_", "exposeEdgeTools"),
    (r"^voice_", "exposeVoiceTools"),
    (r"^shruti_", "exposeShrutiTools"),
    (r"^sec_", "exposeSecurityTools"),
    (r"^terminal_", "exposeTerminal"),
];

/// The one switch that is a flag of the security policy, not an MCP setting.
const ALLOW_NETBOX: &str = "allowNetBoxWrite";

struct SwitchRule {
    tools: Regex,
    except: Option<Regex>,
    switch: &'static str,
}

static SWITCH_RULES: LazyLock<Vec<SwitchRule>> = LazyLock::new(|| {
    let compile = |pattern: &str| Regex::new(pattern).expect("a valid tool pattern");
    TOOL_SWITCHES
        .iter()
        .map(|&(pattern, switch)| {
            // `regex` has no lookahead. The row that has one ends with it, so
            // what it excludes is a second pattern with the same beginning.
            let (tools, except) = match pattern.split_once("(?!") {
                Some((start, excluded)) => {
                    let excluded = excluded.strip_suffix(')').unwrap_or(excluded);
                    (start, Some(compile(&format!("{start}{excluded}"))))
                }
                None => (pattern, None),
            };
            SwitchRule {
                tools: compile(tools),
                except,
                switch,
            }
        })
        .collect()
});

/// Whether the operator has a tool of the bundled MCP server switched on.
fn is_exposed(tool: &str, switches: &Map<String, Value>) -> bool {
    SWITCH_RULES.iter().all(|rule| {
        let held =
            rule.tools.is_match(tool) && !rule.except.as_ref().is_some_and(|r| r.is_match(tool));
        !held || switches.get(rule.switch).and_then(Value::as_bool) == Some(true)
    })
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/mcp/servers", get(list_servers))
        .route("/api/v1/mcp/servers", post(upsert_server))
        .route("/api/v1/mcp/servers/{id}", get(get_server))
        .route("/api/v1/mcp/servers/{id}", patch(patch_server))
        .route("/api/v1/mcp/servers/{id}", delete(delete_server))
        .route("/api/v1/mcp/servers/{id}/health", get(server_health))
        .route("/api/v1/mcp/tools", get(list_tools))
        .route("/api/v1/mcp/tools/list", get(list_tools))
        .route("/api/v1/mcp/tools/call", post(call_tool))
        .route("/api/v1/mcp/config", get(mcp_config))
        .route("/api/v1/mcp/config", patch(patch_mcp_config))
        .route("/api/v1/mcp/health", get(mcp_health))
        .route("/api/v1/mcp/resources", get(list_resources))
        .route(
            "/api/v1/mcp/servers/{id}/credentials",
            get(list_server_credentials),
        )
        .route(
            "/api/v1/mcp/servers/{id}/credentials/{key}",
            delete(delete_server_credential).put(store_server_credential),
        )
        .route(
            "/api/v1/mcp/servers/{id}/health/check",
            post(check_server_health),
        )
}

/// GET /api/v1/mcp/servers — `{ servers, total }`. An entry's `env` has the
/// names of its variables, never their values.
async fn list_servers(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match mcp::list_servers(pool).await {
        Ok(rows) => Json(serde_json::json!({"servers": rows, "total": rows.len()})).into_response(),
        Err(e) => internal_error(e),
    }
}

async fn get_server(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match mcp::get_server(pool, &id).await {
        Ok(Some(row)) => Json(row).into_response(),
        Ok(None) => not_found("Server"),
        Err(e) => internal_error(e),
    }
}

/// The tools of the enabled servers, those of the bundled one only as far as
/// the operator has them switched on.
async fn switched_on_tools(pool: &sqlx::PgPool) -> Result<Vec<mcp::McpToolRow>, sqlx::Error> {
    let mut switches = load_mcp_config(pool).await?;
    let netbox = crate::db::security::policy_allows(pool, ALLOW_NETBOX).await;
    switches.insert(ALLOW_NETBOX.into(), netbox.into());
    let mut tools = mcp::list_tools(pool, None).await?;
    tools.retain(|tool| {
        tool.server_name.as_deref() != Some(LOCAL_MCP_NAME) || is_exposed(&tool.name, &switches)
    });
    Ok(tools)
}

/// GET /api/v1/mcp/tools, and the catalog at `/tools/list` — `{ tools, total }`.
async fn list_tools(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match switched_on_tools(pool).await {
        Ok(tools) => {
            Json(serde_json::json!({"tools": tools, "total": tools.len()})).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/mcp/tools/call — this server has no connection to the MCP
/// servers' tools, so nothing runs whatever the body names.
async fn call_tool() -> impl IntoResponse {
    not_implemented("Running MCP tools through the gateway")
}

async fn mcp_config(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match load_mcp_config(pool).await {
        Ok(config) => Json(config).into_response(),
        Err(e) => internal_error(e),
    }
}

/// PATCH /api/v1/mcp/config — set some MCP feature flags. Only the known
/// settings (the TS `McpFeatureConfig`), each with its default's JSON type;
/// other keys are ignored, as TS ignored them.
async fn patch_mcp_config(State(state): State<AppState>, Json(body): Json<Value>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let Some(obj) = body.as_object() else {
        return bad_request("Body must be a JSON object");
    };
    let defaults = default_mcp_config();
    let mut changes = Vec::new();
    for (key, value) in obj {
        let Some(default) = defaults.get(key) else {
            continue;
        };
        if std::mem::discriminant(value) != std::mem::discriminant(default) {
            return bad_request(format!("Invalid value for {key}"));
        }
        changes.push((key, value.to_string()));
    }

    let saved: Result<_, sqlx::Error> = async {
        let mut tx = pool.begin().await?;
        for (key, value) in &changes {
            sqlx::query(
                "INSERT INTO mcp.config (key, value) VALUES ($1, $2)
                 ON CONFLICT (key) DO UPDATE SET value = $2",
            )
            .bind(key)
            .bind(value)
            .execute(&mut *tx)
            .await?;
        }
        let config = load_mcp_config(&mut *tx).await?;
        tx.commit().await?;
        Ok(config)
    }
    .await;
    match saved {
        Ok(config) => Json(config).into_response(),
        Err(e) => internal_error(e),
    }
}

/// The MCP feature config: the defaults, overlaid with the stored values of
/// the same settings. Other rows in `mcp.config` (credentials among them)
/// are never part of it — TS copied only `MCP_CONFIG_DEFAULTS` keys.
///
/// A failed read is an error, never the defaults: they would show switches
/// as they are not, some of them on.
pub(crate) async fn load_mcp_config(
    db: impl sqlx::PgExecutor<'_>,
) -> Result<Map<String, Value>, sqlx::Error> {
    let mut config = default_mcp_config();
    for row in mcp::get_config(db).await? {
        let Some(default) = config.get(&row.key) else {
            continue;
        };
        let parsed: Value = serde_json::from_str(&row.value).unwrap_or(Value::String(row.value));
        if std::mem::discriminant(&parsed) == std::mem::discriminant(default) {
            config.insert(row.key, parsed);
        }
    }
    Ok(config)
}

/// Default MCP config — matches TS MCP_CONFIG_DEFAULTS exactly.
/// Most expose flags default to false (security-first).
fn default_mcp_config() -> Map<String, Value> {
    let mut m = Map::new();

    // Expose flags — defaults from TS packages/core/src/mcp/storage.ts
    m.insert("exposeGit".into(), serde_json::json!(false));
    m.insert("exposeFilesystem".into(), serde_json::json!(false));
    m.insert("exposeWeb".into(), serde_json::json!(false));
    m.insert("exposeWebScraping".into(), serde_json::json!(true));
    m.insert("exposeWebSearch".into(), serde_json::json!(true));
    m.insert("exposeBrowser".into(), serde_json::json!(false));
    m.insert("exposeDesktopControl".into(), serde_json::json!(false));
    m.insert("allowedUrls".into(), serde_json::json!([]));
    m.insert("webRateLimitPerMinute".into(), serde_json::json!(10));
    m.insert("proxyEnabled".into(), serde_json::json!(false));
    m.insert("proxyProviders".into(), serde_json::json!([]));
    m.insert("proxyStrategy".into(), serde_json::json!("round-robin"));
    m.insert("proxyDefaultCountry".into(), serde_json::json!(""));
    m.insert("exposeNetworkTools".into(), serde_json::json!(false));
    m.insert("allowedNetworkTargets".into(), serde_json::json!([]));
    m.insert("exposeTwingateTools".into(), serde_json::json!(false));
    m.insert("respectContentSignal".into(), serde_json::json!(true));
    m.insert("exposeSecurityTools".into(), serde_json::json!(false));
    m.insert("allowedTargets".into(), serde_json::json!([]));
    m.insert("exposeGmail".into(), serde_json::json!(false));
    m.insert("exposeTwitter".into(), serde_json::json!(false));
    m.insert("exposeGithub".into(), serde_json::json!(false));
    m.insert("alwaysSendFullSchemas".into(), serde_json::json!(false));
    m.insert("exposeOrgIntentTools".into(), serde_json::json!(false));
    m.insert("exposeKnowledgeBase".into(), serde_json::json!(false));
    m.insert("exposeDockerTools".into(), serde_json::json!(false));
    m.insert("exposeGithubActions".into(), serde_json::json!(false));
    m.insert("exposeJenkins".into(), serde_json::json!(false));
    m.insert("exposeGitlabCi".into(), serde_json::json!(false));
    m.insert("exposeNorthflank".into(), serde_json::json!(false));
    m.insert("exposeTerminal".into(), serde_json::json!(false));
    m.insert("terminalAllowedCommands".into(), serde_json::json!([]));
    m.insert("exposeAgnosticTools".into(), serde_json::json!(false));
    m.insert("exposeAgnosTools".into(), serde_json::json!(false));
    m.insert("exposeBullshiftTools".into(), serde_json::json!(false));
    m.insert("exposePhotisnadiTools".into(), serde_json::json!(false));
    m.insert("exposeIfranTools".into(), serde_json::json!(false));
    m.insert("exposeDeltaTools".into(), serde_json::json!(false));
    m.insert("exposeEdgeTools".into(), serde_json::json!(false));
    m.insert("exposeVoiceTools".into(), serde_json::json!(true));
    m.insert("exposeShrutiTools".into(), serde_json::json!(false));

    m
}

// ── Health ───────────────────────────────────────────────────────────────────

/// GET /api/v1/mcp/health — `{ health }`, the last check of every server.
async fn mcp_health(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match mcp::list_health(pool, None).await {
        Ok(health) => Json(serde_json::json!({ "health": health })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/mcp/servers/{id}/health — the last check of one server.
async fn server_health(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match mcp::list_health(pool, Some(&id)).await {
        Ok(health) => match health.into_iter().next() {
            Some(health) => Json(health).into_response(),
            None => not_found("Server"),
        },
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/mcp/servers/{id}/health/check — ask the server now, and record
/// what came of it. One that cannot be asked is `unknown`, with the reason in
/// `lastError`. A failed check does not switch a server off: TS left that to
/// a monitor which it never started.
async fn check_server_health(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let server = match mcp::get_server(pool, &id).await {
        Ok(Some(server)) => server,
        Ok(None) => return not_found("Server"),
        Err(e) => return internal_error(e),
    };
    let (url, client) = match health_url(&server) {
        Ok(found) => found,
        Err(reason) => return Json(mcp::McpHealthRow::unknown(id, reason)).into_response(),
    };
    match mcp::record_health(pool, &id, &ask(&url, client).await, now_ms()).await {
        Ok(health) => Json(health).into_response(),
        // Deleted while it was being asked.
        Err(sqlx::Error::Database(db)) if db.is_foreign_key_violation() => not_found("Server"),
        Err(e) => internal_error(e),
    }
}

/// Where to ask a server for a sign of life and with which client, or why it
/// is not asked.
fn health_url(
    server: &mcp::McpServerRow,
) -> Result<(String, Option<reqwest::Client>), &'static str> {
    let Some(url) = server.url.as_deref().filter(|url| !url.is_empty()) else {
        return Err("Not checked: this server has no URL");
    };
    if server.name == LOCAL_MCP_NAME {
        // It has an endpoint for this, and may be on a private address: nobody
        // but the service or an administrator can have entered this one.
        let url = format!("{}/health", url.trim_end_matches('/'));
        return Ok((url, crate::net::no_redirect_client()));
    }
    if crate::net::is_public_http_url(url) {
        Ok((url.to_string(), crate::net::public_client()))
    } else {
        Err("Not checked: the URL is not an http(s) URL with a public address")
    }
}

/// How long a server may take to answer a health check.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(10);

/// The milliseconds until `url` answered, or what went wrong.
async fn ask(url: &str, client: Option<reqwest::Client>) -> Result<i32, String> {
    let client = client.ok_or("No HTTP client")?;
    let started = Instant::now();
    let response = client
        .get(url)
        .header("user-agent", "SecureYeoman-HealthCheck/1.0")
        .timeout(HEALTH_TIMEOUT)
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format!("No answer within {} seconds", HEALTH_TIMEOUT.as_secs())
            } else if e.is_connect() {
                "Could not connect".to_string()
            } else {
                // A URL can have a key in it.
                e.without_url().to_string()
            }
        })?;
    let status = response.status();
    // 405 is what an MCP endpoint without a server stream answers to a GET.
    if status.is_success() || status == StatusCode::METHOD_NOT_ALLOWED {
        Ok(started.elapsed().as_millis() as i32)
    } else {
        Err(format!("HTTP {}", status.as_u16()))
    }
}

// ── Credentials ──────────────────────────────────────────────────────────────

/// GET /api/v1/mcp/servers/{id}/credentials — `{ keys }`, never the values.
async fn list_server_credentials(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let keys: Result<_, sqlx::Error> = async {
        if mcp::get_server(pool, &id).await?.is_none() {
            return Ok(None);
        }
        mcp::list_credential_keys(pool, &id).await.map(Some)
    }
    .await;
    match keys {
        Ok(Some(keys)) => Json(serde_json::json!({ "keys": keys })).into_response(),
        Ok(None) => not_found("Server"),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct StoreCredentialRequest {
    value: String,
}

/// PUT /api/v1/mcp/servers/{id}/credentials/{key} — store or replace a
/// credential, encrypted; `{ message }`.
async fn store_server_credential(
    State(state): State<AppState>,
    Path((id, key)): Path<(String, String)>,
    Json(body): Json<StoreCredentialRequest>,
) -> Response {
    // The key is the name of an environment variable.
    if key.len() > 256 || key.contains(|c: char| c == '=' || c.is_control()) {
        return bad_request("Invalid credential name");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let encrypted = match encrypt_credential(&body.value, &state.jwt_config().secret) {
        Ok(encrypted) => encrypted,
        Err(e) => {
            tracing::error!(error = %e, "encrypting an MCP credential failed");
            return error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error");
        }
    };
    match mcp::save_credential(pool, &id, &key, &encrypted, now_ms()).await {
        Ok(()) => {
            tracing::info!(server = %id, %key, "stored MCP credential");
            Json(serde_json::json!({ "message": "Credential stored" })).into_response()
        }
        Err(sqlx::Error::Database(db)) if db.is_foreign_key_violation() => not_found("Server"),
        Err(e) => internal_error(e),
    }
}

/// As the TS gateway stored them, so that either can read the other's:
/// AES-256-GCM under SHA-256 of the token secret and a salt; base64 of iv (12
/// bytes), tag (16 bytes) and ciphertext.
fn encrypt_credential(value: &str, token_secret: &str) -> Result<String, String> {
    let key = Sha256::digest(format!("{token_secret}secureyeoman-mcp-credentials"));
    let iv = crypto::random_bytes(12);
    let sealed = crypto::aes_256_gcm_encrypt(value.as_bytes(), &key, &iv)?;
    // Ours appends the tag; the stored format has it in front.
    let (ciphertext, tag) = sealed.split_at(sealed.len() - 16);
    Ok(base64::engine::general_purpose::STANDARD.encode([iv.as_slice(), tag, ciphertext].concat()))
}

async fn delete_server_credential(
    State(state): State<AppState>,
    Path((id, key)): Path<(String, String)>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match mcp::delete_server_credential(pool, &id, &key).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found("Credential"),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/mcp/resources — `{ resources, total }`. Resources are what
/// live MCP client connections discover (the TS `McpClient`), never stored;
/// the Rust core holds no MCP client connections yet, so there are none.
async fn list_resources() -> impl IntoResponse {
    Json(serde_json::json!({ "resources": [], "total": 0 }))
}

// ── Server CRUD (upsert, patch, delete) ──────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertServerRequest {
    name: String,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    transport: Option<String>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    args: Option<Vec<String>>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    env: Option<serde_json::Value>,
    #[serde(default)]
    enabled: Option<bool>,
    #[serde(default)]
    tools: Vec<mcp::McpToolManifest>,
}

/// POST /api/v1/mcp/servers — add a server, or update the one of that name
/// (the MCP service registers itself at each start). `{ server }`.
async fn upsert_server(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<UpsertServerRequest>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if body.name.trim().is_empty() {
        return bad_request("name is required");
    }
    // This server calls the URL behind that name also on a private address.
    if body.name == LOCAL_MCP_NAME && !matches!(auth.role.as_str(), "service" | "admin") {
        return error(
            StatusCode::FORBIDDEN,
            format!("Only the MCP service itself registers as {LOCAL_MCP_NAME}"),
        );
    }
    match save_server(pool, body).await {
        Ok(Some((server, created))) => {
            let status = if created {
                StatusCode::CREATED
            } else {
                StatusCode::OK
            };
            (status, Json(serde_json::json!({"server": server}))).into_response()
        }
        Ok(None) => bad_request(format!(
            "{REDACTED} stands for a value that is not shown; a new server needs the env values themselves"
        )),
        Err(e) => internal_error(e),
    }
}

/// Whether a client sent back an `env` as it reads it, without the values.
fn has_masked_value(env: &Option<Value>) -> bool {
    let vars = env.as_ref().and_then(Value::as_object);
    vars.is_some_and(|vars| vars.values().any(|value| value == REDACTED))
}

/// The stored server, and whether it is new. `None` for a new one that came
/// without its `env` values; those of a stored one are not changed here.
async fn save_server(
    pool: &sqlx::PgPool,
    body: UpsertServerRequest,
) -> Result<Option<(mcp::McpServerRow, bool)>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let existing: Option<String> =
        sqlx::query_scalar("SELECT id FROM mcp.servers WHERE name = $1 FOR UPDATE")
            .bind(&body.name)
            .fetch_optional(&mut *tx)
            .await?;
    let created = existing.is_none();
    if created && has_masked_value(&body.env) {
        return Ok(None);
    }
    let id = existing.unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
    if created {
        sqlx::query(
            "INSERT INTO mcp.servers (id, name, description, transport, command, args, url, env, enabled, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)"
        )
        .bind(&id).bind(&body.name).bind(body.description.unwrap_or_default())
        .bind(body.transport.unwrap_or_else(|| "stdio".into()))
        .bind(&body.command).bind(serde_json::json!(body.args.unwrap_or_default()))
        .bind(&body.url).bind(body.env.unwrap_or(serde_json::json!({})))
        .bind(body.enabled.unwrap_or(true)).bind(now_ms())
        .execute(&mut *tx).await?;
    } else {
        // What a check found is about the URL that was asked.
        sqlx::query(
            "DELETE FROM mcp.server_health h USING mcp.servers s
             WHERE s.id = $1 AND h.server_id = s.id AND s.url IS DISTINCT FROM COALESCE($2, s.url)",
        )
        .bind(&id)
        .bind(&body.url)
        .execute(&mut *tx)
        .await?;
        // `enabled` stays as it is: a server that an admin switched off must
        // not come back on because it registered again.
        sqlx::query(
            "UPDATE mcp.servers SET description = COALESCE($2, description), transport = COALESCE($3, transport), url = COALESCE($4, url), updated_at = $5 WHERE id = $1"
        )
        .bind(&id).bind(&body.description).bind(&body.transport).bind(&body.url)
        .bind(now_ms())
        .execute(&mut *tx).await?;
    }
    // Without a manifest the stored one stays; this server cannot ask an MCP
    // server for its tools.
    if !body.tools.is_empty() {
        mcp::replace_tools(&mut tx, &id, body.tools).await?;
    }
    let server = mcp::get_server(&mut *tx, &id)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    tx.commit().await?;
    Ok(Some((server, created)))
}

#[derive(Deserialize)]
struct PatchServerRequest {
    enabled: bool,
}

/// PATCH /api/v1/mcp/servers/{id} — switch a server on or off:
/// `{ server, tools }`, with no tools while it is off.
async fn patch_server(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<PatchServerRequest>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let updated: Result<_, sqlx::Error> = async {
        sqlx::query("UPDATE mcp.servers SET enabled = $1, updated_at = $2 WHERE id = $3")
            .bind(body.enabled)
            .bind(now_ms())
            .bind(&id)
            .execute(pool)
            .await?;
        let server = mcp::get_server(pool, &id).await?;
        Ok((server, mcp::list_tools(pool, Some(&id)).await?))
    }
    .await;
    match updated {
        Ok((Some(server), tools)) => {
            Json(serde_json::json!({"server": server, "tools": tools})).into_response()
        }
        Ok((None, _)) => not_found("Server"),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/mcp/servers/{id} — its tools, credentials and health go with
/// it (ON DELETE CASCADE).
async fn delete_server(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let deleted = sqlx::query("DELETE FROM mcp.servers WHERE id = $1")
        .bind(&id)
        .execute(pool)
        .await;
    match deleted {
        Ok(r) if r.rows_affected() > 0 => StatusCode::NO_CONTENT.into_response(),
        Ok(_) => not_found("Server"),
        Err(e) => internal_error(e),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn regex_captures<'t>(pattern: &str, text: &'t str) -> Vec<regex::Captures<'t>> {
        Regex::new(pattern).unwrap().captures_iter(text).collect()
    }

    /// The part of a TypeScript source from `start` up to a line with `end`.
    fn block<'t>(source: &'t str, start: &str, end: &str) -> &'t str {
        let (_, rest) = source.split_once(start).expect(start);
        rest.split_once(&format!("\n{end}")).expect(end).0
    }

    #[test]
    fn the_switch_table_is_that_of_the_gateway() {
        let source = include_str!("../../../../packages/core/src/mcp/tool-switches.ts");
        let table = block(source, "const TOOL_SWITCHES: SwitchRow[] = [", "];");
        let rows = regex_captures(r"\[\s*/(\^.+)/,\s*'(\w+)'(?:,\s*'\w+')?,?\s*\]", table);
        // Every row was understood.
        assert_eq!(rows.len(), table.matches("/^").count());
        let rows: Vec<(&str, &str)> = rows
            .iter()
            .map(|row| (row.get(1).unwrap().as_str(), row.get(2).unwrap().as_str()))
            .collect();
        assert_eq!(rows, TOOL_SWITCHES);
        let name = regex_captures(r"LOCAL_MCP_NAME = '(.+)'", source);
        assert_eq!(&name[0][1], LOCAL_MCP_NAME);
    }

    #[test]
    fn the_settings_are_those_of_the_gateway() {
        let source = include_str!("../../../../packages/core/src/mcp/storage.ts");
        let defaults = block(
            source,
            "const MCP_CONFIG_DEFAULTS: McpFeatureConfig = {",
            "};",
        );
        let settings: Map<String, Value> = regex_captures(r"(?m)^  (\w+): (.+),$", defaults)
            .iter()
            .map(|setting| {
                let value = setting[2].replace('\'', "\"");
                (
                    setting[1].to_string(),
                    serde_json::from_str(&value).unwrap(),
                )
            })
            .collect();
        assert_eq!(default_mcp_config(), settings);
        // A switch that is no setting could never be on.
        for (_, switch) in TOOL_SWITCHES {
            assert!(
                *switch == ALLOW_NETBOX || settings.contains_key(*switch),
                "{switch}"
            );
        }
    }

    #[test]
    fn a_tool_needs_every_switch_that_holds_it() {
        for (tool, switches) in [
            ("git_log", &["exposeGit"][..]),
            ("github_pr_list", &["exposeGit"]),
            ("github_issue_create", &["exposeGit"]),
            ("github_repo_view", &["exposeGit"]),
            ("github_profile", &["exposeGithub"]),
            ("github_list_repos", &["exposeGithub"]),
            ("web_scrape_html", &["exposeWeb", "exposeWebScraping"]),
            ("web_fetch_markdown", &["exposeWeb", "exposeWebScraping"]),
            ("web_search_multi", &["exposeWeb", "exposeWebSearch"]),
            ("network_ping", &["exposeNetworkTools"]),
            ("netbox_devices", &["exposeNetworkTools", ALLOW_NETBOX]),
            ("trading_submit_order", &["exposeBullshiftTools"]),
            ("sec_nmap", &["exposeSecurityTools"]),
            ("terminal_execute", &["exposeTerminal"]),
            ("memory_recall", &[]),
        ] {
            // Every other switch being on does not help.
            for missing in switches {
                let on = TOOL_SWITCHES.iter().filter(|(_, s)| s != missing);
                let on = on.map(|(_, s)| (s.to_string(), true.into())).collect();
                assert!(!is_exposed(tool, &on), "{tool} without {missing}");
            }
            let on = switches.iter().map(|s| (s.to_string(), true.into()));
            assert!(is_exposed(tool, &on.collect()), "{tool}");
        }
    }

    #[tokio::test]
    async fn a_server_is_well_when_it_answers() {
        let ok = || async { "ok" };
        let app: Router = Router::new()
            .route("/ok", get(ok))
            .route("/post-only", post(ok))
            .route("/broken", get(|| async { StatusCode::BAD_GATEWAY }))
            .route(
                "/moved",
                get(|| async { axum::response::Redirect::to("/ok") }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move { axum::serve(listener, app).await });

        let ask = async |path: &str| {
            super::ask(&format!("{base}{path}"), crate::net::no_redirect_client()).await
        };
        assert!(ask("/ok").await.is_ok());
        assert!(ask("/post-only").await.is_ok());
        for (path, error) in [("/broken", "HTTP 502"), ("/moved", "HTTP 303")] {
            assert_eq!(ask(path).await, Err(error.to_string()));
        }
        server.abort();
        let _ = server.await;
        let gone = ask("/ok?key=s3cret").await.unwrap_err();
        assert_eq!(gone, "Could not connect");
    }
}
