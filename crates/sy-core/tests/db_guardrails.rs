//! Database-backed tests of what every model call goes through: the content
//! guardrails of the security policy, on what is asked and on what is
//! answered, and the record of what the call used. The providers are one local
//! server that answers as the test told it to. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::sync::{LazyLock, Mutex, OnceLock};

use axum::Router;
use axum::body::Body;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use common::{audited_by, call, json, send};
use futures::FutureExt;
use http_body_util::BodyExt;
use serde_json::{Value, json as j};
use sqlx::PgPool;
use sy_core::orchestration::delegation::{
    AgentDelegate, DelegationError, DelegationParams, DelegationResult, PolicyGatedDelegate,
};
use sy_core::orchestration::hoosh::HooshDelegate;
use sy_core::server::build_router;

// ── The providers ───────────────────────────────────────────────────────

/// By model: the pieces of its answer, and the messages it was sent.
static ANSWERS: LazyLock<Mutex<HashMap<String, Vec<String>>>> = LazyLock::new(Mutex::default);
static ASKED: LazyLock<Mutex<HashMap<String, Value>>> = LazyLock::new(Mutex::default);

/// A model of its own that answers in these pieces.
fn model(pieces: &[&str]) -> String {
    let name = unique("m");
    let pieces = pieces.iter().map(|p| p.to_string()).collect();
    ANSWERS.lock().unwrap().insert(name.clone(), pieces);
    name
}

/// What a model was sent, and nothing if it was not asked.
fn asked(model: &str) -> Value {
    ASKED
        .lock()
        .unwrap()
        .get(model)
        .cloned()
        .unwrap_or_default()
}

const ANTHROPIC_USAGE: [&str; 2] = [
    r#"{"input_tokens":1000,"cache_creation_input_tokens":200,"cache_read_input_tokens":8000,"output_tokens":1}"#,
    r#"{"output_tokens":500}"#,
];
const OPENAI_USAGE: &str = r#"{"prompt_tokens":70,"completion_tokens":30,"total_tokens":100,"prompt_tokens_details":{"cached_tokens":20}}"#;

async fn answer(request: Request) -> Response {
    let anthropic = request.uri().path().starts_with("/anthropic");
    let bytes = request.into_body().collect().await.unwrap().to_bytes();
    let body: Value = serde_json::from_slice(&bytes).unwrap();
    let model = body["model"].as_str().unwrap().to_string();
    let mut sent = body["messages"].clone();
    if let Some(system) = body.get("system") {
        let system = j!({ "role": "system", "content": system });
        sent.as_array_mut().unwrap().insert(0, system);
    }
    ASKED.lock().unwrap().insert(model.clone(), sent);
    let pieces = ANSWERS.lock().unwrap().get(&model).cloned();
    let pieces = pieces.unwrap_or_else(|| vec!["ok".into()]);
    if pieces.is_empty() {
        return (StatusCode::TOO_MANY_REQUESTS, "slow down").into_response();
    }
    if pieces == ["(no completion)"] {
        return axum::Json(j!({ "error": { "message": "model not loaded" } })).into_response();
    }
    let usage: Value = serde_json::from_str(OPENAI_USAGE).unwrap();
    if body["stream"] != true {
        let text = pieces.concat();
        return axum::Json(if anthropic {
            j!({ "id": "msg_1", "model": model, "content": [{ "type": "text", "text": text }] })
        } else {
            j!({
                "id": "chatcmpl-5551234567", "model": model, "usage": usage,
                "choices": [{ "message": { "role": "assistant", "content": text } }],
            })
        })
        .into_response();
    }
    let mut events: Vec<Value> = Vec::new();
    if anthropic {
        let [first, last] = ANTHROPIC_USAGE.map(|u| serde_json::from_str::<Value>(u).unwrap());
        events.push(j!({ "type": "message_start", "message": { "model": model, "usage": first } }));
        events.extend(pieces.iter().map(|text| {
            j!({ "type": "content_block_delta", "delta": { "type": "text_delta", "text": text } })
        }));
        events.push(j!({
            "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": last,
        }));
        events.push(j!({ "type": "message_stop" }));
    } else {
        events.extend(
            pieces
                .iter()
                .map(|text| j!({ "model": model, "choices": [{ "delta": { "content": text } }] })),
        );
        events.push(j!({ "choices": [{ "delta": {}, "finish_reason": "stop" }] }));
        events.push(j!({ "choices": [], "usage": usage }));
    }
    let mut events: Vec<String> = events.iter().map(|e| format!("data: {e}\n\n")).collect();
    if !anthropic {
        events.push("data: [DONE]\n\n".into());
    }
    let stream = futures::stream::iter(events.into_iter().map(Ok::<_, std::io::Error>));
    Response::new(Body::from_stream(stream))
}

/// Start the providers, once, and point the environment at them.
fn start_providers() {
    static STARTED: OnceLock<()> = OnceLock::new();
    STARTED.get_or_init(|| {
        common::forget_providers();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        // A thread of its own: a test's runtime ends with the test.
        std::thread::spawn(move || {
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                // A connection the shared client kept would die with the
                // runtime of the test that opened it.
                let close = tower::util::MapResponseLayer::new(|mut response: Response| {
                    let headers = response.headers_mut();
                    headers.insert("connection", "close".parse().unwrap());
                    response
                });
                axum::serve(listener, Router::new().fallback(answer).layer(close))
                    .await
                    .unwrap();
            });
        });
        for (name, value) in [
            ("ANTHROPIC_BASE_URL", format!("{url}/anthropic")),
            ("ANTHROPIC_API_KEY", "test-key".into()),
            ("OLLAMA_HOST", format!("{url}/ollama")),
            ("HOOSH_URL", format!("{url}/hoosh")),
        ] {
            // SAFETY: before anything in this process reads the environment;
            // the other tests wait for this.
            unsafe { std::env::set_var(name, value) };
        }
    });
}

// ── The server ──────────────────────────────────────────────────────────

fn unique(prefix: &str) -> String {
    format!("{prefix}{}", uuid::Uuid::now_v7().simple())
}

struct Api {
    app: Router,
    pool: PgPool,
    token: String,
}

impl Api {
    async fn new() -> Option<Self> {
        start_providers();
        let state = common::db_state().await?;
        Some(Self {
            pool: state.db().unwrap().clone(),
            app: build_router(state),
            token: common::test_token("admin"),
        })
    }

    async fn call(&self, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
        call(&self.app, &self.token, method, path, Some(&body)).await
    }

    /// The events of a streamed chat.
    async fn stream(&self, body: Value) -> Vec<Value> {
        let body = body.to_string();
        let request =
            common::authed_request("POST", "/api/v1/chat/stream", &self.token, Some(&body));
        let (status, bytes) = send(self.app.clone(), request).await;
        assert_eq!(status, StatusCode::OK);
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        text.lines()
            .filter_map(|line| line.strip_prefix("data: "))
            .map(|data| json(data.as_bytes()))
            .collect()
    }

    async fn personality(&self, body: Value) -> String {
        let id = unique("p");
        sqlx::query(
            "INSERT INTO soul.personalities (id, name, system_prompt, body, created_at, updated_at)
             VALUES ($1, 'Mira', 'You keep the garden. Mail: mira@example.org', $2, 0, 0)",
        )
        .bind(&id)
        .bind(body)
        .execute(&self.pool)
        .await
        .unwrap();
        id
    }

    /// Run `test` with these fields of the security policy set over the API.
    /// The policy is the server's: the tests take turns, and leave it as it was.
    async fn with_policy(&self, policy: Value, test: impl Future<Output = ()>) {
        static POLICY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _turn = POLICY.lock().await;
        let read = "SELECT value FROM security.policy WHERE key = 'security_policy'";
        let before: Option<String> = sqlx::query_scalar(read)
            .fetch_optional(&self.pool)
            .await
            .unwrap();
        let set = self.call("PATCH", "/api/v1/security/policy", policy).await;
        let ended = AssertUnwindSafe(test).catch_unwind().await;
        match before {
            Some(value) => {
                sqlx::query("UPDATE security.policy SET value = $1 WHERE key = 'security_policy'")
                    .bind(value)
            }
            None => sqlx::query("DELETE FROM security.policy WHERE key = 'security_policy'"),
        }
        .execute(&self.pool)
        .await
        .unwrap();
        assert_eq!(set.0, StatusCode::OK, "{}", set.1);
        if let Err(panic) = ended {
            std::panic::resume_unwind(panic);
        }
    }

    async fn delegate(&self, model: &str, task: &str) -> Result<DelegationResult, DelegationError> {
        PolicyGatedDelegate::new(HooshDelegate::from_env(), self.pool.clone())
            .delegate(DelegationParams {
                profile: "assistant".into(),
                task: task.into(),
                context: None,
                max_token_budget: None,
                model_override: Some(model.into()),
                system_prompt: None,
            })
            .await
    }
}

fn text_of(events: &[Value]) -> String {
    let deltas = events.iter().filter(|e| e["type"] == "content_delta");
    deltas.map(|e| e["content"].as_str().unwrap()).collect()
}

/// Personal data split over the pieces, and what becomes of it.
const PIECES: &[&str] = &[
    "Call 555-1",
    "23-45",
    "67, or mail ann",
    ".lee@exa",
    "mple.org. ",
    "Bye",
];
const REDACTED: &str = "Call [PHONE REDACTED], or mail [EMAIL REDACTED]. Bye";

#[tokio::test]
async fn personal_data_goes_neither_to_the_model_nor_to_the_client() {
    let Some(api) = Api::new().await else { return };
    let policy = j!({ "contentGuardrailsEnabled": true, "contentGuardrailsPiiMode": "redact" });
    api.with_policy(policy, async {
        let personality = api.personality(j!({})).await;
        let (_, conversation) = api.call("POST", "/api/v1/conversations", j!({})).await;
        let conversation = conversation["id"].as_str().unwrap();
        for provider in ["ollama", "anthropic"] {
            let model = model(PIECES);
            let body = j!({
                "message": "My card is 4111 1111 1111 1111.",
                "history": [
                    { "role": "user", "content": "I am bob@example.org" },
                    { "role": "assistant", "content": "Hello" },
                ],
                "model": format!("{provider}/{model}"),
                "personalityId": personality, "conversationId": conversation,
            });
            let events = api.stream(body.clone()).await;
            assert_eq!(text_of(&events), REDACTED, "{provider}");
            let done = events.last().unwrap();
            assert_eq!((&done["type"], &done["content"]), (&j!("done"), &j!(REDACTED)));

            let sent = asked(&model);
            let sent = sent.as_array().unwrap();
            let system = sent[0]["content"].as_str().unwrap();
            assert!(system.contains("garden. Mail: [EMAIL REDACTED]"), "{system}");
            assert_eq!(sent[1]["content"], "I am [EMAIL REDACTED]");
            assert_eq!(sent.last().unwrap()["content"], "My card is [CARD REDACTED].");

            let (status, reply) = api.call("POST", "/api/v1/chat", body).await;
            assert_eq!((status, &reply["content"]), (StatusCode::OK, &j!(REDACTED)));
        }
        let stored: Vec<String> = sqlx::query_scalar(
            "SELECT content FROM chat.messages WHERE conversation_id = $1 AND role = 'assistant'",
        )
        .bind(conversation)
        .fetch_all(&api.pool)
        .await
        .unwrap();
        assert_eq!(stored, [REDACTED; 4]);
        audited_by(&api.pool, "content_guardrail_sync", "personalityId", &personality).await;
        let kinds: Vec<Value> = sqlx::query_scalar(
            "SELECT DISTINCT jsonb_build_array(metadata->'part', metadata->'pii')
             FROM audit.entries
             WHERE event = 'content_guardrail_sync' AND metadata->>'personalityId' = $1",
        )
        .bind(&personality)
        .fetch_all(&api.pool)
        .await
        .unwrap();
        assert!(kinds.contains(&j!(["prompt", ["credit_card", "email"]])), "{kinds:?}");

        // The provider's own answer: its text, and nothing else of it.
        for (provider, text) in [
            ("ollama", "/choices/0/message/content"),
            ("anthropic", "/content/0/text"),
        ] {
            let model = model(PIECES);
            let body = j!({
                "messages": [{ "role": "user", "content": [{ "type": "text", "text": "10.0.0.1?" }] }],
                "model": format!("{provider}/{model}"),
            });
            let (status, answer) = api.call("POST", "/api/v1/gateway", body).await;
            assert_eq!(status, StatusCode::OK, "{answer}");
            assert_eq!(answer.pointer(text).unwrap(), REDACTED);
            assert_ne!(answer["id"], Value::Null);
            assert!(!answer["id"].as_str().unwrap().contains("REDACTED"));
            assert_eq!(asked(&model)[0]["content"][0]["text"], "[IP REDACTED]?");
        }
    })
    .await;

    // Found only: nothing is changed, but it is on record.
    let policy =
        j!({ "contentGuardrailsEnabled": true, "contentGuardrailsPiiMode": "detect_only" });
    api.with_policy(policy, async {
        let personality = api.personality(j!({})).await;
        let model = model(PIECES);
        let body = j!({
            "message": "Hi", "model": format!("ollama/{model}"), "personalityId": personality,
        });
        let events = api.stream(body).await;
        assert_eq!(text_of(&events), PIECES.concat());
        assert_eq!(events.len(), PIECES.len() + 1, "nothing is held back");
        audited_by(&api.pool, "content_guardrail_sync", "part", "reply").await;
    })
    .await;
}

#[tokio::test]
async fn a_blocked_phrase_gets_neither_in_nor_out() {
    let Some(api) = Api::new().await else { return };
    let policy = j!({
        "contentGuardrailsEnabled": true,
        "contentGuardrailsBlockList": ["Project Falcon"],
    });
    api.with_policy(policy, async {
        let blocked = model(&["The name is Pro", "ject fal", "con, but ", "do not tell."]);
        let personality = api.personality(j!({})).await;
        let (_, conversation) = api.call("POST", "/api/v1/conversations", j!({})).await;
        let body = j!({
            "message": "What is it called?", "model": format!("ollama/{blocked}"),
            "personalityId": personality, "conversationId": conversation["id"],
        });
        let events = api.stream(body.clone()).await;
        assert!("The name is ".starts_with(&text_of(&events)), "{events:?}");
        let end = events.last().unwrap();
        assert_eq!(end["type"], "error");
        assert!(
            end["message"]
                .as_str()
                .unwrap()
                .starts_with("Response blocked")
        );
        assert_eq!(end.get("content"), None);
        let (status, answer) = api.call("POST", "/api/v1/chat", body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(
            answer["error"],
            "Response blocked: content policy violation"
        );
        let replies: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM chat.messages WHERE conversation_id = $1 AND role = 'assistant'",
        )
        .bind(conversation["id"].as_str())
        .fetch_one(&api.pool)
        .await
        .unwrap();
        assert_eq!(replies, 0);
        audited_by(
            &api.pool,
            "content_guardrail_sync",
            "personalityId",
            &personality,
        )
        .await;

        let messages = j!([{ "role": "user", "content": "Its name?" }]);
        let body = j!({ "messages": messages, "model": format!("ollama/{blocked}") });
        let (status, _) = api.call("POST", "/api/v1/gateway", body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);

        // Asked for by name, the model is not even asked.
        let open = model(&["Fine"]);
        let body =
            j!({ "message": "tell me of PROJECT FALCON", "model": format!("ollama/{open}") });
        let events = api.stream(body.clone()).await;
        assert_eq!(events.len(), 1);
        assert!(
            events[0]["message"]
                .as_str()
                .unwrap()
                .starts_with("Message blocked")
        );
        let (status, _) = api.call("POST", "/api/v1/chat", body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(asked(&open), Value::Null);
        // An earlier mention does not end the conversation.
        let body = j!({
            "message": "And now?", "model": format!("ollama/{open}"),
            "history": [
                { "role": "user", "content": "project falcon" },
                { "role": "assistant", "content": "No." },
            ],
        });
        let (status, _) = api.call("POST", "/api/v1/chat", body).await;
        assert_eq!(status, StatusCode::OK);
        assert!(!asked(&open).to_string().to_lowercase().contains("falcon"));
    })
    .await;
}

#[tokio::test]
async fn agents_are_under_the_same_rules() {
    let Some(api) = Api::new().await else { return };
    let policy = j!({
        "allowSubAgents": true, "contentGuardrailsEnabled": true,
        "contentGuardrailsPiiMode": "redact", "contentGuardrailsBlockList": ["falcon"],
    });
    api.with_policy(policy, async {
        let open = model(PIECES);
        let done = api
            .delegate(&open, "Write to bob@example.org")
            .await
            .unwrap();
        assert_eq!(done.result, REDACTED);
        assert_eq!((done.tokens_used, done.prompt_tokens), (100, 70));
        assert_eq!(asked(&open)[1]["content"], "Write to [EMAIL REDACTED]");

        let telling = model(&["the falcon"]);
        let refused = api.delegate(&telling, "Name it").await.unwrap_err();
        assert!(
            refused.to_string().contains("Response blocked"),
            "{refused}"
        );
        let unasked = model(&["ok"]);
        let refused = api.delegate(&unasked, "The falcon?").await.unwrap_err();
        assert!(refused.to_string().contains("Message blocked"), "{refused}");
        assert_eq!(asked(&unasked), Value::Null);
    })
    .await;
}

#[tokio::test]
async fn a_personality_can_be_stricter_and_the_switch_turns_all_off() {
    let Some(api) = Api::new().await else { return };
    let strict =
        j!({ "contentGuardrails": { "piiMode": "redact", "blockListAdditions": ["eagle"] } });
    let personality = api.personality(strict).await;
    let ask = async |pieces: &[&str]| {
        let body = j!({
            "message": "Hi", "personalityId": personality,
            "model": format!("ollama/{}", model(pieces)),
        });
        api.call("POST", "/api/v1/chat", body).await
    };
    api.with_policy(j!({ "contentGuardrailsEnabled": true }), async {
        assert_eq!(ask(PIECES).await.1["content"], REDACTED);
        assert_eq!(ask(&["an eagle"]).await.0, StatusCode::BAD_REQUEST);
    })
    .await;
    let off = j!({ "contentGuardrailsEnabled": false, "contentGuardrailsBlockList": ["eagle"] });
    api.with_policy(off, async {
        assert_eq!(ask(PIECES).await.1["content"], PIECES.concat());
        assert_eq!(ask(&["an eagle"]).await.0, StatusCode::OK);
    })
    .await;

    // Neither a policy that cannot be read nor a list from the time of the TS
    // gateway that this server cannot match lets anything out unchecked.
    api.with_policy(j!({ "contentGuardrailsEnabled": true }), async {
        sqlx::query("UPDATE security.policy SET value = '{\"' WHERE key = 'security_policy'")
            .execute(&api.pool)
            .await
            .unwrap();
        assert_eq!(ask(&["fine"]).await.0, StatusCode::INTERNAL_SERVER_ERROR);
    })
    .await;
    api.with_policy(j!({ "contentGuardrailsEnabled": true }), async {
        sqlx::query(
            r#"UPDATE security.policy SET value = jsonb_set(value::jsonb,
                   '{contentGuardrailsBlockList}', '["regex:(?=x)y"]')::text
               WHERE key = 'security_policy'"#,
        )
        .execute(&api.pool)
        .await
        .unwrap();
        let (status, answer) = ask(&["fine"]).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert!(
            answer["error"].as_str().unwrap().contains("(?=x)y"),
            "{answer}"
        );
    })
    .await;
}

// ── Usage ───────────────────────────────────────────────────────────────

type Record = (String, i32, i32, i32, i32, f64, Option<String>, i32);

/// The record of the one call of a model; it is written in the background.
async fn recorded(pool: &PgPool, model: &str) -> Record {
    for _ in 0..100 {
        let rows: Vec<Record> = sqlx::query_as(
            "SELECT provider, input_tokens, output_tokens, cached_tokens, total_tokens, cost_usd,
                    personality_id, latency_ms
             FROM usage_records WHERE model = $1 AND recorded_at > 0",
        )
        .bind(model)
        .fetch_all(pool)
        .await
        .unwrap();
        assert!(rows.len() < 2, "recorded twice");
        if let Some(row) = rows.into_iter().next() {
            return row;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    panic!("the call of {model} is not on record");
}

#[tokio::test]
async fn every_completed_call_is_on_record() {
    let Some(api) = Api::new().await else { return };
    let personality = api.personality(j!({})).await;
    let ask = async |path: &str, provider: &str, model: &str| {
        let body = j!({
            "message": "Hi", "messages": [{ "role": "user", "content": "Hi" }],
            "personalityId": personality, "model": format!("{provider}/{model}"),
        });
        if path == "/api/v1/chat/stream" {
            api.stream(body).await;
        } else {
            api.call("POST", path, body).await;
        }
    };
    // In turn with the tests that store a policy no call gets past.
    let policy = j!({ "allowSubAgents": true, "contentGuardrailsEnabled": false });
    api.with_policy(policy, async {
        for path in ["/api/v1/chat/stream", "/api/v1/chat", "/api/v1/gateway"] {
            let model = model(&["ok"]);
            ask(path, "ollama", &model).await;
            let (provider, input, output, cached, total, cost, whose, latency) =
                recorded(&api.pool, &model).await;
            assert_eq!(provider, "ollama", "{path}");
            assert_eq!((input, output, cached, total), (70, 30, 20, 100), "{path}");
            assert_eq!(cost, 0.0);
            assert_eq!(whose.as_deref(), Some(personality.as_str()));
            assert!((0..60_000).contains(&latency));
        }

        let by_agent = model(&["ok"]);
        api.delegate(&by_agent, "Work").await.unwrap();
        let record = recorded(&api.pool, &by_agent).await;
        assert_eq!((record.0.as_str(), record.4), ("hoosh", 100));

        // An answer without a completion is not an agent with nothing to say.
        let broken = model(&["(no completion)"]);
        let error = api.delegate(&broken, "Work").await.unwrap_err();
        assert!(error.to_string().contains("model not loaded"), "{error}");
        failed_once(&api.pool, "hoosh", &broken).await;

        let failing = model(&[]);
        ask("/api/v1/chat", "ollama", &failing).await;
        failed_once(&api.pool, "ollama", &failing).await;
    })
    .await;
}

/// The one call of a model is on record as failed, and not as a call.
async fn failed_once(pool: &PgPool, provider: &str, model: &str) {
    let mut failures = 0;
    for _ in 0..100 {
        failures = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM usage_error_records WHERE model = $1 AND provider = $2",
        )
        .bind(model)
        .bind(provider)
        .fetch_one(pool)
        .await
        .unwrap();
        if failures > 0 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert_eq!(failures, 1, "{model}");
    let calls: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM usage_records WHERE model = $1")
        .bind(model)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(calls, 0, "{model}");
}

#[tokio::test]
async fn a_priced_call_costs_its_account() {
    let Some(api) = Api::new().await else { return };
    // The dated name is this test's own; the price is that of claude-sonnet-4-6.
    let model = format!(
        "claude-sonnet-4-6-{:08}",
        uuid::Uuid::now_v7().as_u128() % 100_000_000
    );
    let accounts = [unique("a"), unique("a")];
    let personality = api.personality(j!({})).await;
    let mut tx = api.pool.begin().await.unwrap();
    for (account, secret, default) in [
        (&accounts[0], "provider_account_x", true),
        (&accounts[1], "ANTHROPIC_API_KEY", false),
    ] {
        sqlx::query(
            "INSERT INTO ai.provider_accounts
                 (id, provider, label, secret_name, is_default, tenant_id)
             VALUES ($1, 'anthropic', 'test', $2, $3, $1)",
        )
        .bind(account)
        .bind(secret)
        .bind(default)
        .execute(&mut *tx)
        .await
        .unwrap();
    }
    tx.commit().await.unwrap();

    let body = j!({
        "message": "Hi", "model": format!("anthropic/{model}"), "personalityId": personality,
    });
    api.with_policy(j!({ "contentGuardrailsEnabled": false }), async {
        let events = api.stream(body).await;
        assert_eq!(events.last().unwrap()["tokensUsed"], 9_700);
    })
    .await;
    let (provider, input, output, cached, total, cost, ..) = recorded(&api.pool, &model).await;
    assert_eq!(provider, "anthropic");
    assert_eq!((input, output, cached, total), (9_200, 500, 8_000, 9_700));
    // 1,200 at 3, 8,000 at 0.3 and 500 at 15 dollars a million.
    assert!((cost - 0.0135).abs() < 1e-9, "{cost}");

    // The account of the key in use, though another is the default.
    let mut billed = Vec::new();
    for _ in 0..100 {
        billed = sqlx::query_as::<_, (String, i32, i32, i32, f64, Option<String>)>(
            "SELECT account_id, input_tokens, output_tokens, total_tokens, cost_usd::float8,
                    personality_id
             FROM ai.account_cost_records WHERE model = $1",
        )
        .bind(&model)
        .fetch_all(&api.pool)
        .await
        .unwrap();
        if !billed.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    sqlx::query("DELETE FROM ai.provider_accounts WHERE id = ANY($1)")
        .bind(&accounts[..])
        .execute(&api.pool)
        .await
        .unwrap();
    assert_eq!(
        billed,
        [(
            accounts[1].clone(),
            9_200,
            500,
            9_700,
            0.0135,
            Some(personality)
        )]
    );
}

#[tokio::test]
async fn old_records_are_forgotten() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap();
    let model = unique("m");
    let now = chrono::Utc::now().timestamp_millis();
    const DAY: i64 = 86_400_000;
    for at in [now - 91 * DAY, now - 89 * DAY] {
        sqlx::query(
            "INSERT INTO usage_records (provider, model, recorded_at) VALUES ('x', $1, $2)",
        )
        .bind(&model)
        .bind(at)
        .execute(pool)
        .await
        .unwrap();
    }
    assert!(sy_core::db::models::prune_usage(pool).await.unwrap() >= 1);
    let left: Vec<i64> =
        sqlx::query_scalar("SELECT recorded_at FROM usage_records WHERE model = $1")
            .bind(&model)
            .fetch_all(pool)
            .await
            .unwrap();
    assert_eq!(left, [now - 89 * DAY]);
}

#[tokio::test]
async fn training_data_leaves_only_when_the_policy_allows_it() {
    let Some(t) = Api::new().await else {
        return;
    };
    let exports = [
        ("/api/v1/training/export", j!({})),
        ("/api/v1/training/export", j!({ "format": "computer_use" })),
        ("/api/v1/training/preferences/export", j!({})),
    ];
    t.with_policy(j!({ "allowTrainingExport": false }), async {
        for (path, body) in exports {
            let (status, answer) = t.call("POST", path, body).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {answer}");
            let message = answer["error"].as_str().unwrap();
            assert!(message.contains("allowTrainingExport"), "{message}");
        }
    })
    .await;
}
