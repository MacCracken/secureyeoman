//! What the integration routes send to the providers' APIs, checked on the
//! requests a local stand-in receives: path, method, headers, encoding and
//! body, and that a request which must not act sends nothing at all. No test
//! here reaches a real provider. Skipped unless `SY_TEST_DATABASE_URL` is set.

#[allow(dead_code)]
mod common;

use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

use axum::Router;
use axum::body::Bytes;
use axum::http::{HeaderMap, Method, StatusCode, Uri};
use axum::response::IntoResponse;
use base64::Engine;
use common::{authed_request as req, json, send};
use serde_json::{Value, json};
use sqlx::PgPool;
use sy_core::server::build_router;
use tokio::sync::MutexGuard;

/// The process environment and the active personality are shared, so the
/// tests take turns.
static TURN: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);

/// Every credential the routes read from the environment.
const CREDENTIALS: &[&str] = &[
    "GITHUB_TOKEN",
    "GMAIL_OAUTH_TOKEN",
    "GOOGLE_CALENDAR_OAUTH_TOKEN",
    "JIRA_BASE_URL",
    "JIRA_EMAIL",
    "JIRA_API_TOKEN",
    "LINEAR_API_KEY",
    "NOTION_API_KEY",
    "TODOIST_API_KEY",
    "TWITTER_BEARER_TOKEN",
    "ALPHAVANTAGE_API_KEY",
    "FINNHUB_API_KEY",
];

/// Every variable that moves a provider's API elsewhere.
const ADDRESSES: &[&str] = &[
    "SY_GITHUB_API_URL",
    "SY_GMAIL_API_URL",
    "SY_GCAL_API_URL",
    "SY_LINEAR_API_URL",
    "SY_NOTION_API_URL",
    "SY_TODOIST_API_URL",
    "SY_TWITTER_API_URL",
    "SY_ALPHAVANTAGE_API_URL",
    "SY_FINNHUB_API_URL",
    "BULLSHIFT_API_URL",
];

fn set_env(name: &str, value: Option<&str>) {
    // SAFETY: std serialises its own environment access, and the tests of
    // this binary take turns.
    unsafe {
        match value {
            Some(value) => std::env::set_var(name, value),
            None => std::env::remove_var(name),
        }
    }
}

/// A request the stand-in received.
struct Received {
    method: Method,
    /// Path and query exactly as sent.
    target: String,
    headers: HeaderMap,
    body: Value,
}

impl Received {
    fn line(&self) -> String {
        format!("{} {}", self.method, self.target)
    }

    fn header(&self, name: &str) -> &str {
        self.headers
            .get(name)
            .map_or("", |value| value.to_str().unwrap())
    }
}

/// A stand-in for the providers. It answers `{}` unless told otherwise.
#[derive(Clone, Default)]
struct Provider {
    url: String,
    received: Arc<Mutex<Vec<Received>>>,
    answers: Arc<Mutex<HashMap<String, (StatusCode, String)>>>,
}

impl Provider {
    async fn start() -> Self {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let provider = Self {
            url: format!("http://{}", listener.local_addr().unwrap()),
            ..Default::default()
        };
        let handler = provider.clone();
        let app = Router::new().fallback(
            move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| async move {
                handler.receive(method, uri, headers, body)
            },
        );
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        provider
    }

    fn receive(
        &self,
        method: Method,
        uri: Uri,
        headers: HeaderMap,
        body: Bytes,
    ) -> impl IntoResponse + use<> {
        let key = format!("{method} {}", uri.path());
        let answer = self.answers.lock().unwrap().get(&key).cloned();
        self.received.lock().unwrap().push(Received {
            method,
            target: uri.to_string(),
            headers,
            body: serde_json::from_slice(&body).unwrap_or_default(),
        });
        answer.unwrap_or((StatusCode::OK, "{}".into()))
    }

    fn answer(&self, request: &str, status: u16, body: impl ToString) {
        self.answers.lock().unwrap().insert(
            request.into(),
            (StatusCode::from_u16(status).unwrap(), body.to_string()),
        );
    }

    /// The requests received since the last call.
    fn take(&self) -> Vec<Received> {
        std::mem::take(&mut *self.received.lock().unwrap())
    }

    /// The only request received since the last call.
    fn one(&self) -> Received {
        let mut received = self.take();
        let lines: Vec<String> = received.iter().map(Received::line).collect();
        assert_eq!(received.len(), 1, "{lines:?}");
        received.remove(0)
    }
}

/// The server under test, with its own active personality and the providers'
/// addresses pointing at the stand-in.
struct World {
    app: Router,
    pool: PgPool,
    admin: String,
    provider: Provider,
    personality: String,
    previously_active: Vec<String>,
    created: Vec<String>,
    _turn: MutexGuard<'static, ()>,
}

impl World {
    async fn new() -> Option<Self> {
        let state = common::db_state().await?;
        let turn = TURN.lock().await;
        let pool = state.db().unwrap().clone();
        let provider = Provider::start().await;
        for name in CREDENTIALS {
            set_env(name, None);
        }
        for name in ADDRESSES {
            set_env(name, Some(&provider.url));
        }
        // What a failed test left behind.
        for leftovers in [
            "DELETE FROM integration.integrations WHERE display_name LIKE 'upstream-%'",
            "DELETE FROM soul.personalities WHERE id LIKE 'upstream-%'",
        ] {
            sqlx::query(leftovers).execute(&pool).await.unwrap();
        }
        let previously_active: Vec<String> = sqlx::query_scalar(
            "UPDATE soul.personalities SET is_active = false WHERE is_active = true RETURNING id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let personality = format!("upstream-{}", uuid::Uuid::now_v7());
        sqlx::query(
            "INSERT INTO soul.personalities (id, name, is_active, body, created_at, updated_at)
             VALUES ($1, $1, true, '{}', 0, 0)",
        )
        .bind(&personality)
        .execute(&pool)
        .await
        .unwrap();
        Some(Self {
            app: build_router(state),
            pool,
            admin: common::test_token("admin"),
            provider,
            personality,
            previously_active,
            created: Vec::new(),
            _turn: turn,
        })
    }

    async fn call(&self, method: &str, path: &str, body: Value) -> (StatusCode, Value) {
        let body = (!body.is_null()).then(|| body.to_string());
        let (status, bytes) = send(
            self.app.clone(),
            req(method, path, &self.admin, body.as_deref()),
        )
        .await;
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            json(&bytes)
        };
        (status, value)
    }

    async fn get(&self, path: &str) -> (StatusCode, Value) {
        self.call("GET", path, Value::Null).await
    }

    /// Connect an integration as the dashboard does.
    async fn connect(&mut self, platform: &str, config: Value) -> String {
        let body = json!({
            "platform": platform,
            "displayName": format!("upstream-{platform}"),
            "enabled": true,
            "config": config,
        });
        let (status, answer) = self.call("POST", "/api/v1/integrations", body).await;
        assert_eq!(status, StatusCode::CREATED, "{answer}");
        let id = answer["integration"]["id"].as_str().unwrap().to_string();
        self.created.push(id.clone());
        id
    }

    /// What the active personality may do, as its `integrationAccess` list.
    async fn allow(&self, access: Value) {
        sqlx::query(
            "UPDATE soul.personalities SET body = jsonb_build_object('integrationAccess', $2)
             WHERE id = $1",
        )
        .bind(&self.personality)
        .bind(access)
        .execute(&self.pool)
        .await
        .unwrap();
    }

    async fn connect_with(&mut self, platform: &str, config: Value, mode: &str) -> String {
        let id = self.connect(platform, config).await;
        self.allow(json!([{ "id": id, "mode": mode }])).await;
        id
    }

    async fn finish(self) {
        sqlx::query("DELETE FROM integration.integrations WHERE id = ANY($1)")
            .bind(&self.created)
            .execute(&self.pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM soul.personalities WHERE id = $1")
            .bind(&self.personality)
            .execute(&self.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE soul.personalities SET is_active = true WHERE id = ANY($1)")
            .bind(&self.previously_active)
            .execute(&self.pool)
            .await
            .unwrap();
        for name in CREDENTIALS.iter().chain(ADDRESSES) {
            set_env(name, None);
        }
    }
}

fn mail_text(message: &Value) -> String {
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(message["raw"].as_str().unwrap())
        .unwrap();
    String::from_utf8(raw).unwrap()
}

// ── Which account ────────────────────────────────────────────────────────

#[tokio::test]
async fn a_granted_mode_belongs_to_one_account_and_its_credentials() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let first = world
        .connect("github", json!({"accessToken": "first"}))
        .await;
    let second = world
        .connect("github", json!({"personalAccessToken": "second"}))
        .await;
    let issue = json!({"title": "t"});
    let issues = "/api/v1/github/repos/o/r/issues";

    // The second account may write, so the write uses the second's token.
    world.allow(json!([{"id": second, "mode": "auto"}])).await;
    let (status, _) = world.call("POST", issues, issue.clone()).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        world.provider.one().header("authorization"),
        "Bearer second"
    );
    let (_, profile) = world.get("/api/v1/github/profile").await;
    assert_eq!(profile["integrationId"], second.as_str());
    assert_eq!(profile["mode"], "auto");
    world.provider.take();

    // An environment token is another account: neither the grant for `second`
    // nor one for a stored account reaches it, and the other way round.
    set_env("GITHUB_TOKEN", Some("env"));
    world.call("POST", issues, issue.clone()).await;
    assert_eq!(
        world.provider.one().header("authorization"),
        "Bearer second"
    );
    world.allow(json!([{"id": "github", "mode": "auto"}])).await;
    world.call("POST", issues, issue.clone()).await;
    assert_eq!(world.provider.one().header("authorization"), "Bearer env");
    set_env("GITHUB_TOKEN", None);
    for access in [
        // The platform's name stands for the environment's account only.
        json!([{"id": "github", "mode": "auto"}]),
        // An OAuth token's id, whose token this server cannot use.
        json!([{"id": "0190-an-oauth-token", "mode": "auto"}]),
    ] {
        world.allow(access).await;
        let (status, answer) = world.call("POST", issues, issue.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
        assert!(world.provider.take().is_empty());
    }

    // A disabled account is no account.
    world.allow(json!([{"id": first, "mode": "auto"}])).await;
    let (status, _) = world
        .call(
            "PUT",
            &format!("/api/v1/integrations/{first}"),
            json!({"enabled": false}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = world.call("POST", issues, issue).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(world.provider.take().is_empty());
    world.finish().await;
}

/// Gmail, GitHub and Twitter have tests of their own.
#[tokio::test]
async fn an_account_listed_below_auto_mode_changes_nothing() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let jira = json!({
        "instanceUrl": world.provider.url, "email": "me@example.com", "apiToken": "t",
    });
    let event = json!({"summary": "s", "start": "2026-01-01", "end": "2026-01-02"});
    for (platform, config, read, writes) in [
        (
            "googlecalendar",
            json!({"accessToken": "t"}),
            "events",
            vec![
                ("POST", "events", event.clone()),
                ("POST", "events/quick", json!({"text": "Lunch"})),
                ("PUT", "events/1", event),
                ("DELETE", "events/1", Value::Null),
            ],
        ),
        (
            "jira",
            jira,
            "projects",
            vec![
                ("POST", "issues", json!({"projectKey": "A", "summary": "s"})),
                ("PUT", "issues/A-1", json!({"summary": "s"})),
                (
                    "POST",
                    "issues/A-1/transitions",
                    json!({"transitionId": "1"}),
                ),
                ("POST", "issues/A-1/comments", json!({"body": "b"})),
            ],
        ),
        (
            "linear",
            json!({"apiKey": "t"}),
            "teams",
            vec![
                ("POST", "issues", json!({"title": "t", "teamId": "x"})),
                ("PUT", "issues/A-1", json!({"title": "t"})),
                ("POST", "issues/A-1/comments", json!({"body": "b"})),
            ],
        ),
        (
            "notion",
            json!({"apiKey": "t"}),
            "pages/1",
            vec![
                (
                    "POST",
                    "pages",
                    json!({"parentDatabaseId": "d", "title": "t"}),
                ),
                ("PUT", "pages/1", json!({"properties": {}})),
                ("POST", "pages/1/blocks", json!({"children": []})),
            ],
        ),
        (
            "todoist",
            json!({"apiToken": "t"}),
            "tasks/1",
            vec![
                ("POST", "tasks", json!({"content": "c"})),
                ("PUT", "tasks/1", json!({"content": "c"})),
                ("POST", "tasks/1/close", json!({})),
            ],
        ),
    ] {
        let id = world.connect(platform, config).await;
        let base = format!("/api/v1/integrations/{platform}");
        for mode in ["suggest", "draft"] {
            world.allow(json!([{"id": id, "mode": mode}])).await;
            let (status, answer) = world.get(&format!("{base}/{read}")).await;
            assert_eq!(status, StatusCode::OK, "{platform}: {answer}");
            assert_eq!(world.provider.take().len(), 1);
            for (method, path, body) in &writes {
                let (status, answer) = world
                    .call(method, &format!("{base}/{path}"), body.clone())
                    .await;
                assert_eq!(status, StatusCode::FORBIDDEN, "{method} {platform} {path}");
                let error = answer["error"].as_str().unwrap();
                assert!(error.contains(&format!("is '{mode}'")), "{error}");
                assert!(world.provider.take().is_empty(), "{method} {path} acted");
            }
        }
        // As in TS, an account that is not listed is not limited. Then the
        // oldest is used: make that this one, whatever else the database holds.
        world.allow(json!([])).await;
        sqlx::query("UPDATE integration.integrations SET created_at = 0 WHERE id = $1")
            .bind(&id)
            .execute(&world.pool)
            .await
            .unwrap();
        for (method, path, body) in writes {
            world.call(method, &format!("{base}/{path}"), body).await;
            assert_eq!(world.provider.take().len(), 1, "{method} {platform} {path}");
        }
    }
    world.finish().await;
}

#[tokio::test]
async fn a_saved_or_deleted_secret_takes_effect_on_the_next_request() {
    let Some(world) = World::new().await else {
        return;
    };
    let secret = "/api/v1/secrets/GITHUB_TOKEN";
    world
        .allow(json!([{"id": "github", "mode": "suggest"}]))
        .await;
    for token in ["ghp_one", "ghp_two"] {
        let (status, _) = world.call("PUT", secret, json!({"value": token})).await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = world.get("/api/v1/github/repos").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            world.provider.one().header("authorization"),
            format!("Bearer {token}")
        );
    }
    let (status, _) = world.call("DELETE", secret, Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = world.get("/api/v1/github/repos").await;
    assert_ne!(status, StatusCode::OK);
    assert!(world.provider.take().is_empty());

    // A secret does not decide where credentials are sent. BullShift gets none.
    for name in ADDRESSES
        .iter()
        .filter(|name| **name != "BULLSHIFT_API_URL")
    {
        let (status, _) = world
            .call(
                "PUT",
                &format!("/api/v1/secrets/{name}"),
                json!({"value": "https://elsewhere.example"}),
            )
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{name}");
    }
    world.finish().await;
}

// ── GitHub ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn github_requests_carry_the_headers_and_encoding_github_wants() {
    let Some(mut world) = World::new().await else {
        return;
    };
    world
        .connect_with("github", json!({"personalAccessToken": "pat"}), "auto")
        .await;
    world
        .get("/api/v1/github/repos/o/r/issues?state=open&labels=bug,help%20wanted%26x&page=2")
        .await;
    let sent = world.provider.one();
    assert_eq!(
        sent.line(),
        "GET /repos/o/r/issues?state=open&labels=bug%2Chelp+wanted%26x&page=2"
    );
    // GitHub refuses requests without a user agent.
    assert!(sent.header("user-agent").starts_with("SecureYeoman/"));
    assert_eq!(sent.header("authorization"), "Bearer pat");
    assert_eq!(sent.header("accept"), "application/vnd.github+json");
    assert_eq!(sent.header("x-github-api-version"), "2022-11-28");

    let issue = json!({"title": "t", "labels": ["bug"], "assignees": ["octocat"]});
    world
        .provider
        .answer("POST /repos/o/r/issues", 201, json!({"number": 7}));
    let (status, answer) = world
        .call("POST", "/api/v1/github/repos/o/r/issues", issue.clone())
        .await;
    assert_eq!(
        (status, &answer["number"]),
        (StatusCode::CREATED, &json!(7))
    );
    assert_eq!(world.provider.one().body, issue);

    // GitHub's own refusal comes back with its status.
    world
        .provider
        .answer("GET /repos/o/gone", 404, json!({"message": "Not Found"}));
    let (status, answer) = world.get("/api/v1/github/repos/o/gone").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert!(answer["error"].as_str().unwrap().contains("Not Found"));
    world.finish().await;
}

#[tokio::test]
async fn github_forks_syncs_and_creates_repositories_only_in_auto_mode() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let id = world.connect("github", json!({"accessToken": "t"})).await;
    let writes = [
        (
            "/api/v1/github/repos/o/r/forks",
            json!({"organization": "org", "default_branch_only": true}),
            "POST /repos/o/r/forks",
            json!({"organization": "org", "default_branch_only": true}),
            StatusCode::ACCEPTED,
        ),
        (
            "/api/v1/github/repos/o/r/sync-fork",
            json!({"base": "main"}),
            "POST /repos/o/r/merge-upstream",
            json!({"branch": "main"}),
            StatusCode::OK,
        ),
        (
            "/api/v1/github/repos",
            json!({"name": "new", "description": "d", "private": true}),
            "POST /user/repos",
            json!({"name": "new", "description": "d", "private": true, "auto_init": false}),
            StatusCode::CREATED,
        ),
    ];
    for (path, body, line, sent_body, done) in writes {
        world.allow(json!([])).await;
        let (status, answer) = world.call("POST", path, body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path}: {answer}");
        assert!(
            answer["error"]
                .as_str()
                .unwrap()
                .contains("mode is 'suggest'")
        );

        world.allow(json!([{"id": id, "mode": "draft"}])).await;
        let (status, answer) = world.call("POST", path, body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{path}: {answer}");
        assert_eq!(answer["preview"], true);
        assert!(answer["message"].as_str().unwrap().contains("NOT been"));
        assert!(world.provider.take().is_empty(), "{path} acted in draft");

        world.allow(json!([{"id": id, "mode": "auto"}])).await;
        let (status, answer) = world.call("POST", path, body).await;
        assert_eq!(status, done, "{path}: {answer}");
        let sent = world.provider.one();
        assert_eq!(sent.line(), line);
        assert_eq!(sent.body, sent_body);
    }

    // GitHub's fork sync has no counterpart for these two.
    for body in [
        json!({"base": "main", "head": "upstream:dev"}),
        json!({"base": "main", "commit_message": "m"}),
        json!({}),
    ] {
        let (status, _) = world
            .call("POST", "/api/v1/github/repos/o/r/sync-fork", body.clone())
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
    }
    assert!(world.provider.take().is_empty());
    world.finish().await;
}

// ── Gmail ────────────────────────────────────────────────────────────────

#[tokio::test]
async fn gmail_sends_and_drafts_rfc_5322_messages() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let id = world
        .connect_with("gmail", json!({"accessToken": "ya29"}), "auto")
        .await;
    let mail = json!({
        "to": "a@example.com",
        "subject": "Hello",
        "body": "Hi there",
        "cc": "c@example.com",
        "threadId": "t-1",
        "inReplyTo": "<1@example.com>",
    });
    world
        .provider
        .answer("POST /messages/send", 200, json!({"id": "m-1"}));
    for path in ["/api/v1/gmail/send", "/api/v1/gmail/messages/send"] {
        let (status, answer) = world.call("POST", path, mail.clone()).await;
        assert_eq!(
            (status, &answer["id"]),
            (StatusCode::CREATED, &json!("m-1"))
        );
        let sent = world.provider.one();
        assert_eq!(sent.line(), "POST /messages/send");
        assert_eq!(sent.header("authorization"), "Bearer ya29");
        assert_eq!(sent.body["threadId"], "t-1");
        let text = mail_text(&sent.body);
        let (headers, body) = text.split_once("\r\n\r\n").unwrap();
        for header in [
            "To: a@example.com",
            "Cc: c@example.com",
            "Subject: Hello",
            "In-Reply-To: <1@example.com>",
        ] {
            assert!(headers.lines().any(|line| line == header), "{headers}");
        }
        assert_eq!(body, "Hi there");
    }

    // Draft mode composes, but does not send.
    world.allow(json!([{"id": id, "mode": "draft"}])).await;
    let (status, _) = world.call("POST", "/api/v1/gmail/send", mail.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(world.provider.take().is_empty());
    let (status, _) = world.call("POST", "/api/v1/gmail/drafts", mail).await;
    assert_eq!(status, StatusCode::CREATED);
    let sent = world.provider.one();
    assert_eq!(sent.line(), "POST /drafts");
    assert_eq!(sent.body["message"]["threadId"], "t-1");
    assert!(mail_text(&sent.body["message"]).starts_with("To: a@example.com\r\n"));

    // A header smuggled into the subject stops the mail.
    let (status, _) = world
        .call(
            "POST",
            "/api/v1/gmail/drafts",
            json!({"to": "a@example.com", "subject": "x\r\nBcc: spy@example.org", "body": "b"}),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(world.provider.take().is_empty());

    world
        .get("/api/v1/gmail/messages?q=from:a%26b%20is:unread&labelIds=INBOX,UNREAD&maxResults=5")
        .await;
    assert_eq!(
        world.provider.one().line(),
        "GET /messages?q=from%3Aa%26b+is%3Aunread&maxResults=5&labelIds=INBOX&labelIds=UNREAD"
    );
    world.provider.answer(
        "GET /profile",
        200,
        json!({"emailAddress": "me@example.com"}),
    );
    let (_, profile) = world.get("/api/v1/gmail/profile").await;
    assert_eq!(profile["email"], "me@example.com");
    assert_eq!(profile["mode"], "draft");
    world.finish().await;
}

// ── Google Calendar ──────────────────────────────────────────────────────

#[tokio::test]
async fn calendar_events_take_the_shape_google_wants() {
    let Some(mut world) = World::new().await else {
        return;
    };
    world
        .connect_with("googlecalendar", json!({"accessToken": "ya29"}), "auto")
        .await;
    let events = "/api/v1/integrations/googlecalendar/events";

    // A calendar's id may hold characters that would end the path.
    world
        .get(&format!(
            "{events}?calendarId=en.usa%23holiday@group.v.calendar.google.com&q=a%26b&timeMin=2026-01-01T00:00:00%2B01:00"
        ))
        .await;
    assert_eq!(
        world.provider.one().line(),
        "GET /calendars/en.usa%23holiday@group.v.calendar.google.com/events\
         ?timeMin=2026-01-01T00%3A00%3A00%2B01%3A00&maxResults=10&q=a%26b\
         &singleEvents=true&orderBy=startTime"
    );
    for bad in ["..", "."] {
        let (status, _) = world.get(&format!("{events}?calendarId={bad}")).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    let (status, _) = world
        .call(
            "POST",
            events,
            json!({
                "summary": "Lunch",
                "start": "2026-01-01T12:00:00Z",
                "end": {"dateTime": "2026-01-01T13:00:00", "timeZone": "Europe/Berlin"},
                "location": "Canteen",
                "calendarId": "team/1",
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let sent = world.provider.one();
    assert_eq!(sent.line(), "POST /calendars/team%2F1/events");
    assert_eq!(
        sent.body,
        json!({
            "summary": "Lunch",
            "start": {"dateTime": "2026-01-01T12:00:00Z"},
            "end": {"dateTime": "2026-01-01T13:00:00", "timeZone": "Europe/Berlin"},
            "location": "Canteen",
        })
    );
    let (status, _) = world.call("POST", events, json!({"summary": "x"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(world.provider.take().is_empty());

    // Only the given fields change.
    let (status, _) = world
        .call(
            "PUT",
            &format!("{events}/ev1"),
            json!({"start": "2026-01-02T12:00:00Z"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let sent = world.provider.one();
    assert_eq!(sent.line(), "PATCH /calendars/primary/events/ev1");
    assert_eq!(
        sent.body,
        json!({"start": {"dateTime": "2026-01-02T12:00:00Z"}})
    );

    let (status, _) = world
        .call(
            "POST",
            &format!("{events}/quick"),
            json!({"text": "Tea & cake at 3pm"}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let sent = world.provider.one();
    assert_eq!(
        sent.line(),
        "POST /calendars/primary/events/quickAdd?text=Tea+%26+cake+at+3pm"
    );
    // Google answers 411 to a POST that does not state its length.
    assert_eq!(sent.header("content-length"), "0");

    world
        .provider
        .answer("DELETE /calendars/team/events/ev1", 204, "");
    let (status, _) = world
        .call(
            "DELETE",
            &format!("{events}/ev1?calendarId=team"),
            Value::Null,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        world.provider.one().line(),
        "DELETE /calendars/team/events/ev1"
    );
    world.get(&format!("{events}/ev1?calendarId=team")).await;
    assert_eq!(
        world.provider.one().line(),
        "GET /calendars/team/events/ev1"
    );
    world.finish().await;
}

// ── Jira ─────────────────────────────────────────────────────────────────

#[tokio::test]
async fn jira_gets_wrapped_fields_and_documents() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let config = json!({
        "instanceUrl": format!("{}/", world.provider.url),
        "email": "me@example.com",
        "apiToken": "tok",
    });
    world.connect_with("jira", config, "auto").await;
    let issues = "/api/v1/integrations/jira/issues";
    let document = |text: &str| {
        json!({
            "type": "doc",
            "version": 1,
            "content": [{"type": "paragraph", "content": [{"type": "text", "text": text}]}],
        })
    };

    world
        .get(&format!(
            "{issues}/search?jql=project%20%3D%20A%20AND%20text%20~%20%22a%26b%23c%22&maxResults=5&nextPageToken=p2"
        ))
        .await;
    let sent = world.provider.one();
    assert_eq!(
        sent.line(),
        "GET /rest/api/3/search/jql?jql=project+%3D+A+AND+text+%7E+%22a%26b%23c%22\
         &maxResults=5&fields=*navigable&nextPageToken=p2"
    );
    // me@example.com:tok
    assert_eq!(
        sent.header("authorization"),
        "Basic bWVAZXhhbXBsZS5jb206dG9r"
    );
    let (status, _) = world.get(&format!("{issues}/search")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    world
        .provider
        .answer("POST /rest/api/3/issue", 201, json!({"key": "A-1"}));
    let (status, created) = world
        .call(
            "POST",
            issues,
            json!({
                "projectKey": "A", "summary": "s", "description": "text", "assignee": "acc",
                "priority": "High",
            }),
        )
        .await;
    assert_eq!(
        (status, &created["key"]),
        (StatusCode::CREATED, &json!("A-1"))
    );
    assert_eq!(
        world.provider.one().body,
        json!({"fields": {
            "project": {"key": "A"},
            "summary": "s",
            "issuetype": {"name": "Task"},
            "description": document("text"),
            "assignee": {"accountId": "acc"},
            "priority": {"name": "High"},
        }})
    );

    world.provider.answer("PUT /rest/api/3/issue/A-1", 204, "");
    let (status, _) = world
        .call(
            "PUT",
            &format!("{issues}/A-1"),
            json!({"issueKey": "A-1", "summary": "new"}),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        world.provider.one().body,
        json!({"fields": {"summary": "new"}})
    );

    world
        .provider
        .answer("POST /rest/api/3/issue/A-1/transitions", 204, "");
    let (status, _) = world
        .call(
            "POST",
            &format!("{issues}/A-1/transitions"),
            json!({"issueKey": "A-1", "transitionId": "31"}),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(
        world.provider.one().body,
        json!({"transition": {"id": "31"}})
    );

    let (status, _) = world
        .call(
            "POST",
            &format!("{issues}/A-1/comments"),
            json!({"body": "done"}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let sent = world.provider.one();
    assert_eq!(sent.line(), "POST /rest/api/3/issue/A-1/comment");
    assert_eq!(sent.body, json!({"body": document("done")}));

    // What Jira would refuse is refused here, saying what is missing.
    for (method, path, body) in [
        ("POST", issues.to_string(), json!({"summary": "s"})),
        ("PUT", format!("{issues}/A-1"), json!({"issueKey": "A-1"})),
        ("POST", format!("{issues}/A-1/transitions"), json!({})),
        (
            "POST",
            format!("{issues}/A-1/comments"),
            json!({"body": ""}),
        ),
    ] {
        let (status, _) = world.call(method, &path, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {path}");
    }
    assert!(world.provider.take().is_empty());

    world.get(&format!("{issues}/A-1")).await;
    assert_eq!(
        world.provider.one().line(),
        "GET /rest/api/3/issue/A-1?expand=renderedFields"
    );
    world.finish().await;
}

// ── Linear ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn linear_operations_send_the_plain_key_and_variables() {
    let Some(mut world) = World::new().await else {
        return;
    };
    world
        .connect_with("linear", json!({"apiKey": "lin_api_1"}), "auto")
        .await;
    let base = "/api/v1/integrations/linear";
    let quote = r#"a") { x } #"#;
    let encoded = "a%22)%20%7B%20x%20%7D%20%23";

    // (request, body, variables sent, Linear's answer, ours)
    let calls = [
        (
            "GET",
            "/teams".to_string(),
            Value::Null,
            json!({}),
            json!({"teams": {"nodes": [{"id": "t"}]}}),
            (StatusCode::OK, json!({"nodes": [{"id": "t"}]})),
        ),
        (
            "GET",
            format!("/issues?teamId={encoded}&status=Todo&assigneeId=u&limit=500"),
            Value::Null,
            json!({"first": 100, "filter": {
                "team": {"id": {"eq": quote}},
                "state": {"name": {"eq": "Todo"}},
                "assignee": {"id": {"eq": "u"}},
            }}),
            json!({"issues": {"nodes": []}}),
            (StatusCode::OK, json!({"nodes": []})),
        ),
        (
            "GET",
            "/issues?teamId=&status=&assigneeId=u".to_string(),
            Value::Null,
            json!({"first": 25, "filter": {"assignee": {"id": {"eq": "u"}}}}),
            json!({"issues": {"nodes": []}}),
            (StatusCode::OK, json!({"nodes": []})),
        ),
        (
            "GET",
            format!("/issues/search?query={encoded}"),
            Value::Null,
            json!({"term": quote, "first": 25}),
            json!({"searchIssues": {"nodes": []}}),
            (StatusCode::OK, json!({"nodes": []})),
        ),
        (
            "GET",
            "/issues/ENG-1".to_string(),
            Value::Null,
            json!({"id": "ENG-1"}),
            json!({"issue": {"id": "i"}}),
            (StatusCode::OK, json!({"id": "i"})),
        ),
        (
            "POST",
            "/issues".to_string(),
            json!({"title": "t", "teamId": "team", "priority": 2, "labelIds": ["l"]}),
            json!({"input": {"title": "t", "teamId": "team", "priority": 2, "labelIds": ["l"]}}),
            json!({"issueCreate": {"success": true, "issue": {"id": "i"}}}),
            (StatusCode::CREATED, json!({"id": "i"})),
        ),
        (
            "PUT",
            "/issues/ENG-1".to_string(),
            json!({"stateId": "s"}),
            json!({"id": "ENG-1", "input": {"stateId": "s"}}),
            json!({"issueUpdate": {"success": true, "issue": {"id": "i"}}}),
            (StatusCode::OK, json!({"id": "i"})),
        ),
        (
            "POST",
            "/issues/ENG-1/comments".to_string(),
            json!({"body": "hi"}),
            json!({"input": {"issueId": "ENG-1", "body": "hi"}}),
            json!({"commentCreate": {"success": true, "comment": {"id": "c"}}}),
            (StatusCode::CREATED, json!({"id": "c"})),
        ),
        (
            "PUT",
            "/issues/ENG-1".to_string(),
            json!({"title": "t"}),
            json!({"id": "ENG-1", "input": {"title": "t"}}),
            json!({"issueUpdate": {"success": false}}),
            (
                StatusCode::BAD_GATEWAY,
                json!({"error": "Linear issueUpdate reported failure."}),
            ),
        ),
    ];
    for (method, path, body, variables, data, answer) in calls {
        world.provider.answer(
            &format!("POST {}", "/"),
            200,
            json!({ "data": data.clone() }),
        );
        let given = world.call(method, &format!("{base}{path}"), body).await;
        assert_eq!(given, answer, "{method} {path}");
        let sent = world.provider.one();
        // A personal key goes in as it is, not as a bearer token.
        assert_eq!(sent.header("authorization"), "lin_api_1");
        assert_eq!(sent.body["variables"], variables, "{method} {path}");
        // The field asked for is the one the answer is read from.
        let field = data.as_object().unwrap().keys().next().unwrap();
        let operation = sent.body["query"].as_str().unwrap();
        assert!(operation.contains(field.as_str()), "{operation}");
        assert!(!operation.contains(quote), "{operation}");
    }

    // GraphQL reports errors in a 200.
    world.provider.answer(
        "POST /",
        200,
        json!({"errors": [{"message": "Entity not found"}]}),
    );
    let (status, answer) = world.get(&format!("{base}/issues/ENG-9")).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(answer["error"], "Linear API error: Entity not found");
    let (status, _) = world.get(&format!("{base}/issues/..%2Fx")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    world.finish().await;
}

// ── Notion ───────────────────────────────────────────────────────────────

#[tokio::test]
async fn notion_requests_use_notions_methods_and_names() {
    let Some(mut world) = World::new().await else {
        return;
    };
    world
        .connect_with("notion", json!({"apiKey": "ntn"}), "auto")
        .await;
    let base = "/api/v1/integrations/notion";
    let block = json!({"type": "divider", "divider": {}});
    for (method, path, body, line, sent_body, done) in [
        (
            "POST",
            "/search",
            json!({"query": "plan", "filter": "page", "pageSize": 10}),
            "POST /search",
            json!({
                "query": "plan",
                "filter": {"value": "page", "property": "object"},
                "page_size": 10,
            }),
            StatusCode::OK,
        ),
        (
            "POST",
            "/pages",
            json!({"parentDatabaseId": "db", "title": "T", "properties": {"Done": {"checkbox": true}}}),
            "POST /pages",
            json!({
                "parent": {"database_id": "db"},
                "properties": {
                    "title": {"title": [{"text": {"content": "T"}}]},
                    "Done": {"checkbox": true},
                },
            }),
            StatusCode::CREATED,
        ),
        (
            "PUT",
            "/pages/p1",
            json!({"properties": {"Done": {"checkbox": true}}}),
            "PATCH /pages/p1",
            json!({"properties": {"Done": {"checkbox": true}}}),
            StatusCode::OK,
        ),
        (
            "POST",
            "/pages/p1/blocks",
            json!({"children": [block]}),
            "PATCH /blocks/p1/children",
            json!({"children": [block]}),
            StatusCode::OK,
        ),
        (
            "POST",
            "/databases/db/query",
            json!({"filter": {"property": "x"}, "sorts": [], "pageSize": 5}),
            "POST /databases/db/query",
            json!({"filter": {"property": "x"}, "sorts": [], "page_size": 5}),
            StatusCode::OK,
        ),
    ] {
        let (status, answer) = world.call(method, &format!("{base}{path}"), body).await;
        assert_eq!(status, done, "{method} {path}: {answer}");
        let sent = world.provider.one();
        assert_eq!(sent.line(), line);
        assert_eq!(sent.body, sent_body);
        assert_eq!(sent.header("authorization"), "Bearer ntn");
        assert_eq!(sent.header("notion-version"), "2022-06-28");
    }
    for (method, path) in [
        ("POST", "/pages"),
        ("PUT", "/pages/p1"),
        ("POST", "/pages/p1/blocks"),
    ] {
        let (status, _) = world
            .call(method, &format!("{base}{path}"), json!({"title": "T"}))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {path}");
    }
    assert!(world.provider.take().is_empty());
    world.finish().await;
}

// ── Todoist ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn todoist_lists_are_complete_and_updates_use_todoists_names() {
    let Some(mut world) = World::new().await else {
        return;
    };
    world
        .connect_with("todoist", json!({"apiToken": "td"}), "auto")
        .await;
    let tasks = "/api/v1/integrations/todoist/tasks";
    let page = |id: &str, next: Value| json!({"results": [{"id": id}], "next_cursor": next});

    world
        .provider
        .answer("GET /tasks/filter", 200, page("1", Value::Null));
    let (status, answer) = world
        .get(&format!("{tasks}?filter=today%20%26%20%23Work&projectId=p"))
        .await;
    assert_eq!((status, answer), (StatusCode::OK, json!([{"id": "1"}])));
    let sent = world.provider.one();
    assert_eq!(
        sent.line(),
        "GET /tasks/filter?query=today+%26+%23Work&project_id=p&limit=200"
    );
    assert_eq!(sent.header("authorization"), "Bearer td");

    // Todoist pages its lists: the cursor is followed, here into an error.
    world
        .provider
        .answer("GET /projects", 200, page("1", json!("c 2")));
    let provider = world.provider.clone();
    let list = world.get("/api/v1/integrations/todoist/projects");
    let turn_the_page = async {
        while provider.received.lock().unwrap().is_empty() {
            tokio::task::yield_now().await;
        }
        provider.answer("GET /projects", 200, page("2", Value::Null));
    };
    let ((status, answer), ()) = tokio::join!(list, turn_the_page);
    assert_eq!(status, StatusCode::OK, "{answer}");
    let listed = answer.as_array().unwrap();
    assert_eq!(listed.last().unwrap()["id"], "2");
    let sent = world.provider.take();
    assert_eq!(sent.len(), listed.len());
    assert_eq!(sent[0].line(), "GET /projects?limit=200");
    assert_eq!(sent[1].line(), "GET /projects?limit=200&cursor=c+2");

    let (status, _) = world
        .call(
            "POST",
            tasks,
            json!({
                "content": "c", "description": "d", "projectId": "p", "dueString": "today",
                "priority": 4,
            }),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let sent = world.provider.one();
    assert_eq!(sent.line(), "POST /tasks");
    assert_eq!(
        sent.body,
        json!({
            "content": "c", "description": "d", "project_id": "p", "due_string": "today",
            "priority": 4,
        })
    );
    let (status, _) = world
        .call(
            "PUT",
            &format!("{tasks}/9"),
            json!({"taskId": "9", "dueString": "friday"}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let sent = world.provider.one();
    assert_eq!(sent.line(), "POST /tasks/9");
    assert_eq!(sent.body, json!({"due_string": "friday"}));
    let (status, _) = world.call("POST", tasks, json!({"description": "d"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    world.provider.answer("POST /tasks/9/close", 204, "");
    let (status, _) = world
        .call("POST", &format!("{tasks}/9/close"), json!({}))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    world.finish().await;
}

// ── Twitter ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn twitter_uses_the_token_each_operation_needs() {
    let Some(mut world) = World::new().await else {
        return;
    };
    world
        .connect_with(
            "twitter",
            json!({
                "bearerToken": "app", "oauth2AccessToken": "user",
                "accessToken": "an OAuth 1.0a token",
            }),
            "auto",
        )
        .await;
    world
        .provider
        .answer("GET /users/me", 200, json!({"data": {"id": "42"}}));

    world
        .get("/api/v1/twitter/search?q=from:a%20%23x%26y&maxResults=3&nextToken=n")
        .await;
    let sent = world.provider.one();
    assert_eq!(sent.header("authorization"), "Bearer app");
    let target = sent.target;
    assert!(
        target.starts_with("/tweets/search/recent?query=from%3Aa+%23x%26y&"),
        "{target}"
    );
    assert!(target.ends_with("&max_results=10&next_token=n"), "{target}");
    let (status, _) = world.get("/api/v1/twitter/search?query=x").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Reads of the account itself ask X who it is first, as the user.
    world
        .provider
        .answer("GET /users/42/mentions", 200, json!({"data": []}));
    for (path, target, parameters) in [
        (
            "/api/v1/twitter/mentions?sinceId=7",
            "/users/42/mentions?",
            "&max_results=10&since_id=7",
        ),
        (
            "/api/v1/twitter/timeline?maxResults=3",
            "/users/42/timelines/reverse_chronological?",
            "&max_results=3",
        ),
    ] {
        let (status, _) = world.get(path).await;
        assert_eq!(status, StatusCode::OK, "{path}");
        let sent = world.provider.take();
        assert_eq!(sent.len(), 2, "{path}");
        assert_eq!(sent[1].header("authorization"), "Bearer user");
        assert!(sent[1].target.starts_with(target), "{}", sent[1].target);
        assert!(sent[1].target.ends_with(parameters), "{}", sent[1].target);
    }
    let (_, profile) = world.get("/api/v1/twitter/profile").await;
    assert_eq!(
        (&profile["id"], &profile["mode"]),
        (&json!("42"), &json!("auto"))
    );
    world.provider.take();

    // Replies, quotes and media arrive at X as such.
    world.provider.answer(
        "POST /tweets",
        201,
        json!({"data": {"id": "1", "text": "hi"}}),
    );
    let (status, posted) = world
        .call(
            "POST",
            "/api/v1/twitter/tweets",
            json!({"text": "hi", "replyToTweetId": "5", "quoteTweetId": "6", "mediaIds": ["8"]}),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(posted, json!({"id": "1", "text": "hi"}));
    let sent = world.provider.one();
    assert_eq!(sent.header("authorization"), "Bearer user");
    assert_eq!(
        sent.body,
        json!({
            "text": "hi",
            "reply": {"in_reply_to_tweet_id": "5"},
            "quote_tweet_id": "6",
            "media": {"media_ids": ["8"]},
        })
    );

    for (method, path, line, body) in [
        (
            "POST",
            "9/like",
            "POST /users/42/likes",
            json!({"tweet_id": "9"}),
        ),
        (
            "POST",
            "9/retweet",
            "POST /users/42/retweets",
            json!({"tweet_id": "9"}),
        ),
        (
            "DELETE",
            "9/retweet",
            "DELETE /users/42/retweets/9",
            Value::Null,
        ),
    ] {
        world
            .provider
            .answer(line, 200, json!({"data": {"done": true}}));
        let (status, answer) = world
            .call(
                method,
                &format!("/api/v1/twitter/tweets/{path}"),
                Value::Null,
            )
            .await;
        assert_eq!((status, answer), (StatusCode::OK, json!({"done": true})));
        let sent = world.provider.take();
        assert_eq!((sent[1].line().as_str(), &sent[1].body), (line, &body));
    }

    // X reports what does not exist in a 200.
    world.provider.answer(
        "GET /users/by/username/nobody",
        200,
        json!({"errors": [{"detail": "Could not find user"}]}),
    );
    let (status, answer) = world.get("/api/v1/twitter/users/nobody").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(answer["error"], "Could not find user");
    let (status, _) = world
        .call("POST", "/api/v1/twitter/media/upload", json!({}))
        .await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    world.provider.take();

    // An app-only token (and an OAuth 1.0a one) cannot act as the account.
    world
        .connect_with(
            "twitter",
            json!({"bearerToken": "app", "accessToken": "1.0a"}),
            "auto",
        )
        .await;
    for (method, path) in [
        ("GET", "/api/v1/twitter/profile"),
        ("GET", "/api/v1/twitter/mentions"),
        ("GET", "/api/v1/twitter/timeline"),
        ("POST", "/api/v1/twitter/tweets"),
        ("POST", "/api/v1/twitter/tweets/9/like"),
    ] {
        let body = if method == "POST" {
            json!({"text": "hi"})
        } else {
            Value::Null
        };
        let (status, answer) = world.call(method, path, body).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{method} {path}: {answer}");
    }
    assert!(world.provider.take().is_empty());
    world.finish().await;
}

// ── Trading ──────────────────────────────────────────────────────────────

#[tokio::test]
async fn market_data_comes_from_the_endpoint_for_each_question() {
    let Some(world) = World::new().await else {
        return;
    };
    let (status, _) = world.get("/api/v1/trading/quote?symbol=AAPL").await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

    set_env("FINNHUB_API_KEY", Some("fh-key"));
    world.provider.answer("GET /quote", 200, json!({"c": 1.5}));
    let (status, answer) = world.get("/api/v1/trading/quote?symbol=aapl").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        answer,
        json!({"provider": "finnhub", "symbol": "aapl", "data": {"c": 1.5}})
    );
    let sent = world.provider.one();
    assert_eq!(sent.line(), "GET /quote?symbol=AAPL");
    assert_eq!(sent.header("x-finnhub-token"), "fh-key");

    world
        .provider
        .answer("GET /stock/candle", 200, json!({"s": "ok"}));
    for (path, resolution, days) in [
        ("historical?symbol=aapl&days=30", "D", 30),
        ("history?symbol=aapl", "D", 100),
        ("historical?symbol=aapl&interval=weekly&days=9999", "W", 365),
    ] {
        let (status, answer) = world.get(&format!("/api/v1/trading/{path}")).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(
            answer,
            json!({"provider": "finnhub", "symbol": "aapl", "data": {"s": "ok"}})
        );
        let target = world.provider.one().target;
        let (route, query) = target.split_once('?').unwrap();
        assert_eq!(route, "/stock/candle");
        let query: HashMap<&str, &str> = query
            .split('&')
            .map(|p| p.split_once('=').unwrap())
            .collect();
        assert_eq!((query["symbol"], query["resolution"]), ("AAPL", resolution));
        let (from, to): (i64, i64) = (query["from"].parse().unwrap(), query["to"].parse().unwrap());
        assert_eq!(to - from, days * 86_400);
        assert!((chrono::Utc::now().timestamp() - to).abs() < 60);
    }

    world
        .provider
        .answer("GET /search", 200, json!({"count": 0}));
    let (_, answer) = world.get("/api/v1/trading/search?keywords=a%26b").await;
    assert_eq!(answer, json!({"provider": "finnhub", "data": {"count": 0}}));
    assert_eq!(world.provider.one().line(), "GET /search?q=a%26b");

    // A refused key is the provider's 401, not the caller's.
    world.provider.answer("GET /quote", 401, "Invalid API key");
    let (status, answer) = world.get("/api/v1/trading/quote?symbol=A").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(answer["error"], "Market data error: Invalid API key");
    world.provider.take();

    // Alpha Vantage: one path, and errors in a 200 that quote the key.
    set_env("ALPHAVANTAGE_API_KEY", Some("av-key"));
    world.provider.answer("GET /query", 200, json!({"ok": 1}));
    let (_, answer) = world.get("/api/v1/trading/historical?symbol=AAPL").await;
    assert_eq!(
        answer,
        json!({"provider": "alphavantage", "symbol": "AAPL", "data": {"ok": 1}})
    );
    assert_eq!(
        world.provider.one().line(),
        "GET /query?function=TIME_SERIES_DAILY&symbol=AAPL&outputsize=compact&apikey=av-key"
    );
    world.provider.answer(
        "GET /query",
        200,
        json!({"Information": "We have detected your API key as av-key: 25 requests a day"}),
    );
    let (status, answer) = world.get("/api/v1/trading/quote?symbol=AAPL").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(!answer.to_string().contains("av-key"), "{answer}");
    world
        .provider
        .answer("GET /query", 403, "The key av-key is blocked");
    let (status, answer) = world.get("/api/v1/trading/quote?symbol=AAPL").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(
        answer["error"],
        "Market data error: The key [REDACTED] is blocked"
    );
    set_env("SY_ALPHAVANTAGE_API_URL", Some("http://127.0.0.1:1"));
    let (status, answer) = world.get("/api/v1/trading/quote?symbol=AAPL").await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(!answer.to_string().contains("av-key"), "{answer}");
    world.provider.take();

    set_env(
        "BULLSHIFT_API_URL",
        Some(&format!("{}/", world.provider.url)),
    );
    for (path, target) in [
        ("positions", "/v1/positions"),
        ("account", "/v1/account"),
        ("health", "/health"),
    ] {
        world.provider.answer(&format!("GET {target}"), 200, "[1]");
        let answer = world
            .get(&format!("/api/v1/trading/bullshift/{path}"))
            .await;
        assert_eq!(answer, (StatusCode::OK, json!([1])));
        assert_eq!(world.provider.one().target, target);

        // Its refusal does not look like the end of the caller's session.
        world.provider.answer(&format!("GET {target}"), 401, "no");
        let answer = world
            .get(&format!("/api/v1/trading/bullshift/{path}"))
            .await;
        assert_eq!(answer, (StatusCode::BAD_GATEWAY, json!({"error": "no"})));
        world.provider.take();
    }
    world.finish().await;
}

// ── Connecting ───────────────────────────────────────────────────────────

#[tokio::test]
async fn an_integration_is_connected_when_its_credentials_were_accepted() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let base = "/api/v1/integrations";
    let jira = json!({
        "instanceUrl": world.provider.url, "email": "me@example.com", "apiToken": "t",
    });
    // The request each platform's credentials are tried with.
    for (platform, config, line) in [
        ("github", json!({"personalAccessToken": "t"}), "GET /user"),
        ("gmail", json!({"accessToken": "t"}), "GET /profile"),
        (
            "googlecalendar",
            json!({"accessToken": "t"}),
            "GET /users/me/calendarList?maxResults=1",
        ),
        ("jira", jira, "GET /rest/api/3/myself"),
        ("linear", json!({"apiKey": "t"}), "POST /"),
        ("notion", json!({"apiKey": "t"}), "GET /users/me"),
        ("todoist", json!({"apiToken": "t"}), "GET /projects?limit=1"),
        (
            "twitter",
            json!({"oauth2AccessToken": "t"}),
            "GET /users/me",
        ),
        (
            "twitter",
            json!({"bearerToken": "t"}),
            "GET /users/by/username/X",
        ),
    ] {
        let id = world.connect(platform, config).await;
        let one = format!("{base}/{id}");
        let (_, before) = world.get(&one).await;
        assert_eq!(before["integration"]["enabled"], true);
        assert_eq!(before["integration"]["status"], "disconnected");
        assert_eq!(before["running"], false);

        let request = line.split('?').next().unwrap();
        world.provider.answer(request, 200, "{}");
        let (status, answer) = world
            .call("POST", &format!("{one}/start"), Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK, "{platform}: {answer}");
        assert!(answer["message"].is_string());
        assert_eq!(world.provider.one().line(), line, "{platform}");
        let (_, after) = world.get(&one).await;
        assert_eq!(after["integration"]["status"], "connected");
        assert_eq!(
            (&after["running"], &after["healthy"]),
            (&json!(true), &json!(true))
        );

        // Rejected credentials are not called connected, and the provider's
        // 401 does not look like the end of the caller's session.
        world.provider.answer(request, 401, "Bad credentials");
        let (status, answer) = world
            .call("POST", &format!("{one}/test"), Value::Null)
            .await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(answer, json!({"ok": false, "message": "Bad credentials"}));
        let (status, answer) = world
            .call("POST", &format!("{one}/start"), Value::Null)
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(answer["error"], "Bad credentials");
        let (_, after) = world.get(&one).await;
        assert_eq!(after["integration"]["status"], "error");
        assert_eq!(after["integration"]["errorMessage"], "Bad credentials");
        assert_eq!(after["running"], false);
        world.provider.answer(request, 200, "{}");
        let (_, answer) = world
            .call("POST", &format!("{one}/test"), Value::Null)
            .await;
        assert_eq!(answer["ok"], true);
        world.provider.take();
    }

    // The platforms offered are the ones that can be started.
    let (_, platforms) = world.get(&format!("{base}/platforms")).await;
    assert_eq!(
        platforms,
        json!({"platforms": [
            "github", "gmail", "googlecalendar", "jira", "linear", "notion", "todoist", "twitter",
        ]})
    );
    let id = world.connect("telegram", json!({"botToken": "t"})).await;
    for action in ["start", "test"] {
        let (status, answer) = world
            .call("POST", &format!("{base}/{id}/{action}"), Value::Null)
            .await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
        assert!(answer["error"].as_str().unwrap().contains("telegram"));
    }
    let (_, telegram) = world.get(&format!("{base}/{id}")).await;
    assert_eq!(telegram["integration"]["status"], "disconnected");
    for action in ["start", "stop", "test"] {
        let (status, _) = world
            .call("POST", &format!("{base}/no-such/{action}"), Value::Null)
            .await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{action}");
    }
    world.finish().await;
}

#[tokio::test]
async fn a_stopped_integration_serves_no_request_until_started_again() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let id = world
        .connect_with("github", json!({"accessToken": "mine"}), "auto")
        .await;
    let one = format!("/api/v1/integrations/{id}");
    let fork = "/api/v1/github/repos/o/r/forks";
    let (status, _) = world
        .call("POST", &format!("{one}/stop"), Value::Null)
        .await;
    assert_eq!(status, StatusCode::OK);
    let (_, stopped) = world.get(&one).await;
    assert_eq!(stopped["integration"]["enabled"], false);
    let (status, _) = world.call("POST", fork, json!({})).await;
    assert_ne!(status, StatusCode::ACCEPTED);
    assert!(world.provider.take().is_empty());

    let (status, _) = world
        .call("POST", &format!("{one}/start"), Value::Null)
        .await;
    assert_eq!(status, StatusCode::OK);
    world.provider.take();
    let (status, _) = world.call("POST", fork, json!({})).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert_eq!(world.provider.one().header("authorization"), "Bearer mine");
    world.finish().await;
}

#[tokio::test]
async fn a_message_goes_out_through_the_platforms_api() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let long = "ä".repeat(2100);
    // Platform, credentials, where to, what the platform answers, the id in it
    // and the request it got.
    let cases = [
        (
            "github",
            json!({"accessToken": "t"}),
            "o/r/pulls/7",
            json!({"id": 99}),
            "99",
            "POST /repos/o/r/issues/7/comments",
        ),
        (
            "googlecalendar",
            json!({"accessToken": "t", "calendarId": "team@example.org"}),
            "",
            json!({"id": "ev"}),
            "ev",
            "POST /calendars/team@example.org/events/quickAdd?text=Lunch+at+1",
        ),
        (
            "jira",
            json!({"instanceUrl": world.provider.url, "email": "a@example.org", "apiToken": "t"}),
            "PROJ-1",
            json!({"id": "10"}),
            "10",
            "POST /rest/api/3/issue/PROJ-1/comment",
        ),
        (
            "linear",
            json!({"apiKey": "t", "teamId": "team"}),
            "",
            json!({"data": {"issueCreate": {"success": true, "issue": {"identifier": "T-1"}}}}),
            "T-1",
            "POST /",
        ),
        (
            "notion",
            json!({"apiKey": "t"}),
            "db-1",
            json!({"id": "page"}),
            "page",
            "POST /pages",
        ),
        (
            "todoist",
            json!({"apiToken": "t"}),
            "42",
            json!({"id": "task"}),
            "task",
            "POST /tasks",
        ),
        (
            "twitter",
            json!({"oauth2AccessToken": "t"}),
            "123",
            json!({"data": {"id": "456"}}),
            "456",
            "POST /tweets",
        ),
        (
            "gmail",
            json!({"accessToken": "t", "enableSend": true}),
            "b@example.org",
            json!({"id": "mail"}),
            "mail",
            "POST /messages/send",
        ),
    ];
    for (platform, config, chat, answer, expected, line) in cases {
        let id = world.connect_with(platform, config, "auto").await;
        let path = line.split(['?', ' ']).nth(1).unwrap();
        world.provider.answer(&format!("POST {path}"), 200, &answer);
        let text = if platform == "notion" {
            long.as_str()
        } else {
            "Lunch at 1"
        };
        let (status, sent) = world
            .call(
                "POST",
                &format!("/api/v1/integrations/{id}/messages"),
                json!({"chatId": chat, "text": text}),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{platform}: {sent}");
        assert_eq!(sent, json!({"platformMessageId": expected}), "{platform}");
        let request = world.provider.one();
        assert_eq!(request.line(), line, "{platform}");
        match platform {
            "github" => assert_eq!(request.body, json!({"body": text})),
            "jira" => assert_eq!(
                request.body["body"]["content"][0]["content"][0]["text"],
                text
            ),
            "linear" => assert_eq!(
                request.body["variables"],
                json!({"input": {"title": text, "teamId": "team"}})
            ),
            "notion" => {
                assert_eq!(request.body["parent"]["database_id"], "db-1");
                let pieces = &request.body["children"][0]["paragraph"]["rich_text"];
                assert_eq!(pieces.as_array().unwrap().len(), 2, "2,000 characters each");
                let title = &request.body["properties"]["title"]["title"][0]["text"]["content"];
                assert_eq!(title.as_str().unwrap().chars().count(), 100);
            }
            "todoist" => {
                assert_eq!(request.body, json!({"content": text, "project_id": "42"}));
            }
            "twitter" => assert_eq!(
                request.body,
                json!({"text": text, "reply": {"in_reply_to_tweet_id": "123"}})
            ),
            _ => {}
        }

        // It is on record: in the group chat view, and counted.
        let recorded: (String, String, String) = sqlx::query_as(
            "SELECT direction, chat_id, platform_message_id FROM integration.messages
             WHERE integration_id = $1",
        )
        .bind(&id)
        .fetch_one(&world.pool)
        .await
        .unwrap();
        assert_eq!(
            recorded,
            ("outbound".into(), chat.into(), expected.into()),
            "{platform}"
        );
        let (_, row) = world.get(&format!("/api/v1/integrations/{id}")).await;
        assert_eq!(row["integration"]["messageCount"], 1);

        if platform == "github" {
            // A review is not a comment that says "approve".
            world
                .provider
                .answer("POST /repos/o/r/pulls/7/reviews", 200, json!({"id": 100}));
            let review = json!({"reviewEvent": "APPROVE", "commitId": "abc"});
            let body = json!({"chatId": chat, "text": "Good", "metadata": review});
            let path = format!("/api/v1/integrations/{id}/messages");
            let (status, sent) = world.call("POST", &path, body).await;
            assert_eq!(status, StatusCode::CREATED, "{sent}");
            assert_eq!(sent, json!({"platformMessageId": "100"}));
            let request = world.provider.one();
            assert_eq!(request.line(), "POST /repos/o/r/pulls/7/reviews");
            assert_eq!(
                request.body,
                json!({"body": "Good", "event": "APPROVE", "commit_id": "abc"})
            );
        }
    }
    world.finish().await;
}

#[tokio::test]
async fn a_message_that_cannot_be_sent_is_not_called_sent() {
    let Some(mut world) = World::new().await else {
        return;
    };
    let one = "/api/v1/integrations/message";
    let say = |platform: &str, channel: &str| json!({"platform": platform, "channelId": channel, "content": "Hello"});
    // No adapter, for the platform or for the integration.
    let (status, answer) = world.call("POST", one, say("telegram", "1")).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{answer}");
    let telegram = world.connect("telegram", json!({"botToken": "t"})).await;
    let through = |id: &str| format!("/api/v1/integrations/{id}/messages");
    let text = json!({"chatId": "1", "text": "Hello"});
    let (status, _) = world.call("POST", &through(&telegram), text.clone()).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    let (status, _) = world.call("POST", &through("nobody"), text.clone()).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    // An adapter, but no account.
    let (status, _) = world.call("POST", one, say("todoist", "1")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Two accounts: the message goes through the one it is for, if that may
    // act. Twitter needs a grant, Todoist only no lesser one.
    let mine = world
        .connect_with("twitter", json!({"oauth2AccessToken": "mine"}), "auto")
        .await;
    let other = world
        .connect("twitter", json!({"oauth2AccessToken": "other"}))
        .await;
    let (status, answer) = world.call("POST", &through(&other), text.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
    let todo = world.connect("todoist", json!({"apiToken": "t"})).await;
    world.allow(json!([{"id": todo, "mode": "suggest"}])).await;
    let (status, _) = world.call("POST", &through(&todo), text.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let gmail = world
        .connect_with(
            "gmail",
            json!({"accessToken": "t", "enableSend": false}),
            "auto",
        )
        .await;
    let (status, _) = world.call("POST", &through(&gmail), text.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert!(world.provider.take().is_empty(), "nothing was sent");

    // What the platform refuses is an error, and its 401 is not the caller's.
    world.allow(json!([{"id": mine, "mode": "auto"}])).await;
    world.provider.answer("POST /tweets", 401, "bad token");
    let (status, answer) = world.call("POST", &through(&mine), text.clone()).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(answer["error"], "bad token");
    assert_eq!(world.provider.one().header("authorization"), "Bearer mine");
    let on_record: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM integration.messages WHERE integration_id = ANY($1)",
    )
    .bind(&world.created)
    .fetch_one(&world.pool)
    .await
    .unwrap();
    assert_eq!(on_record, 0);

    // A batch says of every message what became of it.
    world
        .provider
        .answer("POST /tweets", 200, r#"{"data": {"id": "1"}}"#);
    let batch =
        json!({"messages": [say("twitter", ""), say("telegram", "1"), say("twitter", "9")]});
    let (status, answer) = world.call("POST", &format!("{one}/batch"), batch).await;
    assert_eq!(status, StatusCode::MULTI_STATUS);
    assert_eq!((&answer["total"], &answer["sent"]), (&json!(3), &json!(2)));
    assert_eq!(answer["results"][0]["status"], "sent");
    assert_eq!(answer["results"][0]["integrationId"], mine.as_str());
    assert_eq!(answer["results"][0]["platformMessageId"], "1");
    assert_eq!(answer["results"][1]["code"], 501);
    assert_eq!(world.provider.take().len(), 2);
    let (status, _) = world
        .call("POST", &format!("{one}/batch"), json!({"messages": []}))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // The group chat view sends the same way.
    let channel = format!("/api/v1/group-chat/channels/{mine}/77/messages");
    let (status, sent) = world.call("POST", &channel, json!({"text": " Hi "})).await;
    assert_eq!(status, StatusCode::CREATED, "{sent}");
    assert_eq!(
        sent,
        json!({"success": true, "integrationId": mine, "chatId": "77", "text": "Hi"})
    );
    assert_eq!(world.provider.one().body["text"], "Hi");
    let (_, thread) = world.get(&channel).await;
    assert_eq!(thread["messages"][0]["text"], "Hi");
    world.finish().await;
}

/// A credential of the environment is an account like a stored one, for every route,
/// not only for those that list.
#[tokio::test]
async fn credentials_of_the_environment_reach_every_route() {
    let Some(world) = World::new().await else {
        return;
    };
    let url = world.provider.url.clone();
    for name in CREDENTIALS {
        set_env(name, Some("env"));
    }
    set_env("JIRA_BASE_URL", Some(&url));
    // Writes to GitHub, Gmail and Twitter need a grant, which names the
    // environment's account by its platform.
    world
        .allow(json!([
            {"id": "github", "mode": "auto"},
            {"id": "gmail", "mode": "auto"},
            {"id": "twitter", "mode": "auto"},
        ]))
        .await;
    world
        .provider
        .answer("GET /users/me", 200, json!({"data": {"id": "1"}}));
    let repo = "github/repos/o/r";
    let calendar = "integrations/googlecalendar";
    let get = |path: &str| ("GET", path.to_string(), Value::Null);
    let post = |path: &str, body: Value| ("POST", path.to_string(), body);
    let put = |path: &str, body: Value| ("PUT", path.to_string(), body);
    let pull = json!({"title": "t", "head": "h", "base": "b"});
    let mail = json!({"to": "a@example.org", "subject": "s", "body": "b"});
    let when = json!({"timeMin": "2026-01-01T00:00:00Z", "timeMax": "2026-01-02T00:00:00Z"});
    for (method, path, body) in [
        get(&format!("{repo}/issues")),
        get(&format!("{repo}/issues/1")),
        post(&format!("{repo}/issues"), json!({"title": "t"})),
        post(&format!("{repo}/issues/1/comments"), json!({"body": "b"})),
        get(&format!("{repo}/pulls/1")),
        post(&format!("{repo}/pulls"), pull),
        get(&format!("{repo}/actions/runs")),
        post(&format!("{repo}/forks"), json!({})),
        post(&format!("{repo}/sync-fork"), json!({"base": "main"})),
        get("github/ssh-keys"),
        ("DELETE", "github/ssh-keys/1".into(), Value::Null),
        get("gmail/threads/1"),
        post("gmail/drafts", mail),
        get(&format!("{calendar}/events/1")),
        put(&format!("{calendar}/events/1"), json!({"summary": "s"})),
        post(&format!("{calendar}/freebusy"), when),
        put("integrations/jira/issues/A-1", json!({"summary": "s"})),
        get("integrations/linear/issues"),
        post(
            "integrations/notion/pages/1/blocks",
            json!({"children": []}),
        ),
        get("integrations/todoist/tasks/1"),
        get("twitter/timeline"),
        get("twitter/mentions"),
        get("twitter/tweets/1"),
        get("twitter/users/x"),
        post("twitter/tweets/1/like", json!({})),
        post("twitter/tweets/1/retweet", json!({})),
    ] {
        let (status, answer) = world.call(method, &format!("/api/v1/{path}"), body).await;
        assert_ne!(status, StatusCode::NOT_FOUND, "{method} {path}: {answer}");
        let requests = world.provider.take();
        assert!(!requests.is_empty(), "{method} {path}: {answer}");
        for request in requests {
            let credential = request.header("authorization").to_string();
            let expected = match path.split('/').nth(1) {
                Some("jira") => "Basic ZW52OmVudg==",
                Some("linear") => "env",
                _ => "Bearer env",
            };
            assert_eq!(credential, expected, "{method} {path}");
        }
    }
    for name in CREDENTIALS {
        set_env(name, None);
    }
    world.finish().await;
}
