//! Code forge connections against a stand-in upstream: each provider's paths,
//! credentials and answers, and a hung forge that blocks nobody else.

#[allow(dead_code)]
mod common;

use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Json;
use axum::extract::Request;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use common::{call, test_app, test_token};
use serde_json::{Value, json};

/// `METHOD path?query [credential] body` of each request the upstream saw.
type Log = Arc<Mutex<Vec<String>>>;

/// An upstream that answers `GET`s from `routes` and logs every request.
async fn upstream(routes: Vec<(&'static str, Value)>) -> (String, Log) {
    let log = Log::default();
    let seen = log.clone();
    let app = axum::Router::new().fallback(move |request: Request| {
        let (routes, seen) = (routes.clone(), seen.clone());
        async move {
            let (parts, body) = request.into_parts();
            let credential = ["authorization", "private-token"]
                .iter()
                .find_map(|h| parts.headers.get(*h))
                .map_or("none", |v| v.to_str().unwrap())
                .to_string();
            let body = axum::body::to_bytes(body, 1 << 16).await.unwrap();
            let body = String::from_utf8_lossy(&body).to_string();
            let (method, path) = (parts.method, parts.uri.path().to_string());
            seen.lock()
                .unwrap()
                .push(format!("{method} {} [{credential}] {body}", parts.uri));
            answer(&routes, &path)
        }
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, log)
}

fn answer(routes: &[(&'static str, Value)], path: &str) -> Response {
    match routes.iter().find(|(p, _)| *p == path) {
        Some((_, body)) => Json(body.clone()).into_response(),
        None => (StatusCode::UNAUTHORIZED, "bad credentials").into_response(),
    }
}

struct Forge {
    app: axum::Router,
    admin: String,
    path: String,
}

impl Forge {
    async fn connect(provider: &str, base: &str, token: Option<&str>) -> Self {
        let (app, admin) = (test_app(), test_token("admin"));
        let (status, made) = call(
            &app,
            &admin,
            "POST",
            "/api/v1/forge/connections",
            Some(&json!({ "provider": provider, "baseUrl": base, "token": token })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        assert!(!made.to_string().contains("t0k"), "{made}");
        let path = format!("/api/v1/forge/{}", made["key"].as_str().unwrap());
        Self { app, admin, path }
    }

    async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        let path = format!("{}{path}", self.path);
        call(&self.app, &self.admin, method, &path, body.as_ref()).await
    }

    async fn get(&self, path: &str) -> Value {
        let (status, body) = self.call("GET", path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {body}");
        body
    }
}

#[tokio::test]
async fn github_answers_in_the_shape_the_dashboard_reads() {
    let (base, log) = upstream(vec![
        (
            "/api/v3/user/repos",
            json!([{
                "id": 7, "name": "app", "full_name": "octo/app", "private": true,
                "owner": { "login": "octo" }, "default_branch": "main",
                "html_url": "https://x/octo/app", "description": null,
            }]),
        ),
        (
            "/api/v3/repos/octo/app/pulls",
            json!([{
                "id": 1, "number": 12, "title": "Fix", "state": "closed", "merged_at": "2026-01-01",
                "user": { "login": "ann" }, "head": { "ref": "fix" }, "base": { "ref": "main" },
            }]),
        ),
        (
            "/api/v3/repos/octo/app/actions/runs",
            json!({ "workflow_runs": [{
                "id": 99, "name": "CI", "status": "completed", "conclusion": "failure",
                "head_branch": "main", "head_sha": "abc",
            }] }),
        ),
        (
            "/api/v3/repos/octo/app/branches",
            json!([{ "name": "main", "commit": { "sha": "abc" }, "protected": true }]),
        ),
    ])
    .await;
    let forge = Forge::connect("github", &base, Some("t0k-gh")).await;

    let repo = &forge.get("/repos").await["repos"][0];
    assert_eq!(repo["id"], "7");
    assert_eq!(repo["owner"], "octo");
    assert_eq!(repo["fullName"], "octo/app");
    assert_eq!(repo["visibility"], "private");
    let pulls = forge.get("/repos/octo/app/pulls?state=all").await;
    assert_eq!(pulls["pulls"][0]["state"], "merged");
    assert_eq!(pulls["pulls"][0]["sourceBranch"], "fix");
    let runs = forge.get("/repos/octo/app/pipelines").await;
    assert_eq!(runs["pipelines"][0]["status"], "failed");
    assert_eq!(runs["pipelines"][0]["ref"], "main");
    let branches = forge.get("/repos/octo/app/branches").await;
    assert_eq!(
        branches["branches"][0],
        json!({ "name": "main", "sha": "abc", "protected": true })
    );
    assert!(
        log.lock()
            .unwrap()
            .iter()
            .all(|r| r.contains("[Bearer t0k-gh]"))
    );
    assert!(log.lock().unwrap()[1].contains("state=all"));

    // The forge refusing us is not our user's session expiring.
    let (status, failed) = forge.call("GET", "/repos/octo/app/releases", None).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert!(
        failed["error"].as_str().unwrap().contains("401"),
        "{failed}"
    );
    let (status, _) = forge.call("GET", "/repos/..%2Fx/app/pulls", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn gitlab_and_gitea_use_their_own_paths_and_credentials() {
    let (base, log) = upstream(vec![
        (
            "/api/v4/projects/group%2Fapp/merge_requests",
            json!([{ "id": 5, "iid": 3, "title": "MR", "state": "opened", "source_branch": "b",
                     "target_branch": "main", "author": { "username": "ann" } }]),
        ),
        (
            "/api/v4/projects/group%2Fapp/pipelines",
            json!([{ "id": 8, "status": "success", "ref": "main", "sha": "abc" }]),
        ),
    ])
    .await;
    let forge = Forge::connect("gitlab", &base, Some("t0k-gl")).await;
    let pulls = forge.get("/repos/group/app/pulls?state=open").await;
    assert_eq!(pulls["pulls"][0]["number"], 3);
    assert_eq!(pulls["pulls"][0]["state"], "open");
    let runs = forge.get("/repos/group/app/pipelines").await;
    assert_eq!(runs["pipelines"][0]["status"], "passed");
    assert!(log.lock().unwrap()[0].contains("state=opened"));
    assert!(log.lock().unwrap()[0].contains("[t0k-gl]"));

    // Public repositories need no token.
    let (base, log) = upstream(vec![(
        "/api/v1/repos/search",
        json!({ "ok": true, "data": [{ "id": 1, "name": "app", "full_name": "me/app",
                "owner": { "login": "me" }, "private": false }] }),
    )])
    .await;
    let forge = Forge::connect("gitea", &base, None).await;
    let repos = forge.get("/repos").await;
    assert_eq!(repos["repos"][0]["visibility"], "public", "{repos}");
    assert!(log.lock().unwrap()[0].contains("[none]"));
}

#[tokio::test]
async fn delta_pipelines_are_triggered_and_cancelled() {
    let (base, log) = upstream(vec![
        ("/health", json!({ "status": "ok" })),
        (
            "/api/v1/repos/me/app/pipelines",
            json!({ "id": "p1", "workflow_name": "build", "status": "queued", "commit_sha": "abc" }),
        ),
        ("/api/v1/repos/me/app/pipelines/p1/cancel", Value::Null),
    ])
    .await;
    let forge = Forge::connect("delta", &base, Some("t0k-d")).await;
    assert_eq!(forge.get("/health").await["healthy"], true);
    let trigger = "/repos/me/app/pipelines/trigger";
    let (status, run) = forge
        .call("POST", trigger, Some(json!({ "ref": "main" })))
        .await;
    assert_eq!(status, StatusCode::OK, "{run}");
    assert_eq!(run["id"], "p1");
    assert_eq!(run["status"], "queued");
    let last = log.lock().unwrap().last().unwrap().clone();
    assert_eq!(
        last,
        "POST /api/v1/repos/me/app/pipelines [Bearer t0k-d] {\"ref\":\"main\"}"
    );
    let (status, _) = forge.call("POST", trigger, Some(json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let cancel = "/repos/me/app/pipelines/p1/cancel";
    let (status, _) = forge.call("POST", cancel, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    // Delta has neither.
    for path in ["/repos/me/app/branches", "/repos/me/app/releases"] {
        let (status, _) = forge.call("GET", path, None).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}");
    }
}

#[tokio::test]
async fn a_hung_forge_does_not_block_the_connections() {
    // Accepts the connection and never answers.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let forge = Forge::connect("gitea", &base, None).await;
    let hung = {
        let (app, admin, path) = (forge.app.clone(), forge.admin.clone(), forge.path.clone());
        tokio::spawn(async move { call(&app, &admin, "GET", &format!("{path}/repos"), None).await })
    };
    // The request is under way once the upstream has it.
    let (_held, _) = listener.accept().await.unwrap();

    let others = async {
        let all = "/api/v1/forge/connections";
        let body = json!({ "provider": "gitea", "baseUrl": "http://other.example" });
        let (status, _) = call(&forge.app, &forge.admin, "POST", all, Some(&body.clone())).await;
        assert_eq!(status, StatusCode::CREATED);
        let (status, _) = call(&forge.app, &forge.admin, "POST", all, Some(&body)).await;
        assert_eq!(status, StatusCode::CONFLICT);
        let (_, list) = call(&forge.app, &forge.admin, "GET", all, None).await;
        let keys: Vec<_> = list["connections"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["key"].clone())
            .collect();
        assert!(keys.contains(&json!("gitea:other.example")), "{list}");
        let gone = format!("{all}/gitea:other.example");
        let (status, _) = call(&forge.app, &forge.admin, "DELETE", &gone, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
    };
    tokio::time::timeout(Duration::from_secs(5), others)
        .await
        .expect("connections wait for the hung forge");
    assert!(!hung.is_finished());
    hung.abort();
}

/// The second forge module, whose requests carried no credentials and whose
/// state was its own, is gone.
#[tokio::test]
async fn there_is_one_forge() {
    let (app, admin) = (test_app(), test_token("admin"));
    for (method, path) in [
        ("GET", "/api/v1/integrations/forge/connections"),
        ("GET", "/api/v1/integrations/forge/github/repos"),
        ("GET", "/api/v1/forge/unknown/repos"),
    ] {
        let (status, _) = call(&app, &admin, method, path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
    for body in [
        json!({ "provider": "svn", "baseUrl": "https://x.example" }),
        json!({ "provider": "github", "baseUrl": "github.com" }),
    ] {
        let path = "/api/v1/forge/connections";
        let (status, _) = call(&app, &admin, "POST", path, Some(&body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
}
