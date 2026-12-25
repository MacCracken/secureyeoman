//! Code forge adapters: the REST APIs of GitHub, GitLab, Bitbucket, Gitea and
//! Delta behind the one shape the dashboard reads (the TS `CodeForgeAdapter`).

use std::time::Duration;

use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use reqwest::Method;
use serde_json::{Value, json};

use crate::net::is_safe_path_segment;
use crate::routes::respond;

/// Bound on one upstream request; the shared client has no total timeout.
const TIMEOUT: Duration = Duration::from_secs(15);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(5);
/// Pages of a Bitbucket Cloud list that are followed.
const MAX_PAGES: usize = 10;

#[derive(Debug)]
pub enum ForgeError {
    NotFound,
    BadRequest(String),
    /// The provider has no such API.
    Unsupported(&'static str),
    Upstream(String),
}

impl IntoResponse for ForgeError {
    fn into_response(self) -> Response {
        match self {
            Self::NotFound => respond::not_found("Forge connection"),
            Self::BadRequest(message) => respond::bad_request(message),
            Self::Unsupported(what) => respond::not_implemented(what),
            // Never the upstream's own status: its 401 would sign the
            // dashboard's user out.
            Self::Upstream(message) => respond::error(StatusCode::BAD_GATEWAY, message),
        }
    }
}

pub type ForgeResult<T = Value> = Result<T, ForgeError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Provider {
    Delta,
    Github,
    Gitlab,
    BitbucketCloud,
    BitbucketServer,
    Gitea,
}

impl Provider {
    fn name(self) -> &'static str {
        match self {
            Self::Delta => "delta",
            Self::Github => "github",
            Self::Gitlab => "gitlab",
            Self::BitbucketCloud | Self::BitbucketServer => "bitbucket",
            Self::Gitea => "gitea",
        }
    }
}

/// A configured forge.
#[derive(Clone)]
pub struct Connection {
    pub key: String,
    provider: Provider,
    base_url: String,
    token: Option<String>,
}

/// A repository, its owner and name checked and ready for a URL path.
pub struct Repo {
    owner: String,
    name: String,
}

impl Repo {
    /// GitLab owners can be nested groups (`group/subgroup`).
    pub fn new(owner: String, name: String) -> ForgeResult<Self> {
        if !owner.split('/').all(is_safe_path_segment) || !is_safe_path_segment(&name) {
            return Err(ForgeError::BadRequest("Invalid repository".into()));
        }
        Ok(Self { owner, name })
    }
}

fn safe_id(id: &str) -> ForgeResult<&str> {
    if is_safe_path_segment(id) {
        Ok(id)
    } else {
        Err(ForgeError::BadRequest("Invalid id".into()))
    }
}

// ── Reading upstream bodies ──────────────────────────────────────────────

/// The value at a JSON pointer, null when absent.
fn at(v: &Value, pointer: &str) -> Value {
    v.pointer(pointer).cloned().unwrap_or(Value::Null)
}

/// A string or number at a JSON pointer as text, empty when absent.
fn text(v: &Value, pointer: &str) -> String {
    match v.pointer(pointer) {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

/// Text at a JSON pointer, null when absent or empty.
fn non_empty(v: &Value, pointer: &str) -> Value {
    Some(text(v, pointer)).filter(|s| !s.is_empty()).into()
}

/// Bitbucket Server dates are Unix milliseconds.
fn date_ms(v: &Value, pointer: &str) -> Value {
    v.pointer(pointer)
        .and_then(Value::as_i64)
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|t| t.to_rfc3339())
        .into()
}

/// The list in a body that is an array or wraps one under `key`.
fn list<'a>(body: &'a Value, key: &str) -> &'a [Value] {
    body.as_array()
        .or_else(|| body.get(key)?.as_array())
        .map_or(&[], Vec::as_slice)
}

fn pull_state(p: &Value) -> &'static str {
    let merged = p["merged"] == true || p.get("merged_at").is_some_and(|m| !m.is_null());
    match text(p, "/state").to_ascii_lowercase().as_str() {
        _ if merged => "merged",
        "merged" => "merged",
        "closed" | "declined" | "superseded" => "closed",
        _ => "open",
    }
}

fn run_status(raw: &str) -> &'static str {
    match raw.to_ascii_lowercase().as_str() {
        "queued"
        | "waiting"
        | "requested"
        | "pending"
        | "created"
        | "preparing"
        | "scheduled"
        | "waiting_for_resource" => "queued",
        "in_progress" | "running" | "building" => "running",
        "success" | "successful" | "passed" => "passed",
        "failure" | "failed" | "error" | "timed_out" | "startup_failure" => "failed",
        "cancelled" | "canceled" | "stopped" => "cancelled",
        _ => "unknown",
    }
}

impl Connection {
    /// `token` is optional: public repositories need none.
    pub fn new(provider: &str, base_url: &str, token: Option<String>) -> Result<Self, String> {
        let base_url = base_url.trim().trim_end_matches('/');
        // Credentials in it would be shown to every client.
        if !reqwest::Url::parse(base_url).is_ok_and(|u| {
            matches!(u.scheme(), "http" | "https")
                && u.username().is_empty()
                && u.password().is_none()
        }) {
            return Err("baseUrl must be an http or https URL without credentials".into());
        }
        let provider = match provider {
            "delta" => Provider::Delta,
            "github" => Provider::Github,
            "gitlab" => Provider::Gitlab,
            "bitbucket" if base_url == "https://bitbucket.org" => Provider::BitbucketCloud,
            "bitbucket" => Provider::BitbucketServer,
            "gitea" => Provider::Gitea,
            other => return Err(format!("Invalid provider: {other}")),
        };
        let host = base_url
            .trim_start_matches("https://")
            .trim_start_matches("http://");
        Ok(Self {
            key: format!("{}:{host}", provider.name()),
            provider,
            base_url: base_url.to_string(),
            token: token.filter(|t| !t.is_empty()),
        })
    }

    /// How clients see it: never with the token.
    pub fn to_json(&self) -> Value {
        json!({ "key": self.key, "provider": self.provider.name(), "baseUrl": self.base_url })
    }

    fn api(&self) -> String {
        let base = &self.base_url;
        match self.provider {
            Provider::Github
                if matches!(
                    base.as_str(),
                    "https://github.com" | "https://api.github.com"
                ) =>
            {
                "https://api.github.com".into()
            }
            // GitHub Enterprise
            Provider::Github => format!("{base}/api/v3"),
            Provider::Gitlab => format!("{base}/api/v4"),
            Provider::BitbucketCloud => "https://api.bitbucket.org/2.0".into(),
            Provider::BitbucketServer => format!("{base}/rest/api/1.0"),
            Provider::Gitea | Provider::Delta => format!("{base}/api/v1"),
        }
    }

    /// The API path of a repository.
    fn repo_path(&self, repo: &Repo) -> String {
        let Repo { owner, name } = repo;
        match self.provider {
            Provider::Gitlab => format!("/projects/{}%2F{name}", owner.replace('/', "%2F")),
            Provider::BitbucketCloud => format!("/repositories/{owner}/{name}"),
            Provider::BitbucketServer => format!("/projects/{owner}/repos/{name}"),
            _ => format!("/repos/{owner}/{name}"),
        }
    }

    fn request(&self, method: Method, url: &str) -> reqwest::RequestBuilder {
        let request = crate::net::client()
            .request(method, url)
            .timeout(TIMEOUT)
            .header("accept", "application/json")
            // GitHub refuses requests without one.
            .header("user-agent", "secureyeoman");
        match (&self.token, self.provider) {
            (None, _) => request,
            (Some(token), Provider::Gitlab) => request.header("private-token", token),
            (Some(token), Provider::Gitea) => {
                request.header("authorization", format!("token {token}"))
            }
            (Some(token), _) => request.bearer_auth(token),
        }
    }

    /// The upstream's JSON answer, null for an empty one.
    async fn send(&self, request: reqwest::RequestBuilder) -> ForgeResult {
        let name = self.provider.name();
        let failed = |e: reqwest::Error| {
            ForgeError::Upstream(format!("{name} request failed: {}", e.without_url()))
        };
        let response = request.send().await.map_err(failed)?;
        let status = response.status();
        let body = response.text().await.map_err(failed)?;
        if !status.is_success() {
            let excerpt: String = body.chars().take(200).collect();
            return Err(ForgeError::Upstream(format!(
                "{name} API {}: {excerpt}",
                status.as_u16()
            )));
        }
        if body.trim().is_empty() {
            return Ok(Value::Null);
        }
        serde_json::from_str(&body)
            .map_err(|_| ForgeError::Upstream(format!("{name} API did not answer with JSON")))
    }

    async fn get(&self, path: &str) -> ForgeResult {
        self.send(self.request(Method::GET, &format!("{}{path}", self.api())))
            .await
    }

    async fn post(&self, path: &str, body: &Value) -> ForgeResult {
        let url = format!("{}{path}", self.api());
        self.send(self.request(Method::POST, &url).json(body)).await
    }

    /// The items at `path`: an array, or one under `key`. Bitbucket Cloud's
    /// further pages are followed.
    async fn items(&self, path: &str, key: &str) -> ForgeResult<Vec<Value>> {
        let api = self.api();
        let mut url = format!("{api}{path}");
        let mut items = Vec::new();
        for _ in 0..MAX_PAGES {
            let body = self.send(self.request(Method::GET, &url)).await?;
            items.extend_from_slice(list(&body, key));
            // Only within the API: the token goes along.
            match body.get("next").and_then(Value::as_str) {
                Some(next) if next.starts_with(&format!("{api}/")) => url = next.to_string(),
                _ => break,
            }
        }
        Ok(items)
    }

    pub async fn health(&self) -> bool {
        let url = match self.provider {
            Provider::Github => format!("{}/rate_limit", self.api()),
            Provider::Gitlab | Provider::Gitea => format!("{}/version", self.api()),
            Provider::BitbucketCloud => format!("{}/user", self.api()),
            Provider::BitbucketServer => format!("{}/application-properties", self.api()),
            Provider::Delta => format!("{}/health", self.base_url),
        };
        self.request(Method::GET, &url)
            .timeout(HEALTH_TIMEOUT)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }

    // ── Repositories ─────────────────────────────────────────────────────

    pub async fn repos(&self) -> ForgeResult<Vec<Value>> {
        let (path, key) = match self.provider {
            Provider::Github => ("/user/repos?per_page=100&sort=updated".to_string(), ""),
            Provider::Gitlab => (
                "/projects?membership=true&per_page=100&order_by=updated_at".into(),
                "",
            ),
            Provider::BitbucketCloud => {
                let user = text(&self.get("/user").await?, "/username");
                let path = format!("/repositories/{}?pagelen=100", safe_id(&user)?);
                (path, "values")
            }
            Provider::BitbucketServer => ("/repos?limit=100".into(), "values"),
            Provider::Gitea => ("/repos/search?limit=50&sort=updated".into(), "data"),
            Provider::Delta => ("/repos".into(), ""),
        };
        let items = self.items(&path, key).await?;
        Ok(items.iter().map(|r| self.repo_json(r)).collect())
    }

    pub async fn repo(&self, repo: &Repo) -> ForgeResult {
        Ok(self.repo_json(&self.get(&self.repo_path(repo)).await?))
    }

    fn repo_json(&self, r: &Value) -> Value {
        match self.provider {
            Provider::Github | Provider::Gitea => json!({
                "id": text(r, "/id"),
                "owner": at(r, "/owner/login"),
                "name": at(r, "/name"),
                "fullName": at(r, "/full_name"),
                "description": non_empty(r, "/description"),
                "visibility": if r["private"] == true {
                    "private"
                } else if r["internal"] == true || r["visibility"] == "internal" {
                    "internal"
                } else {
                    "public"
                },
                "defaultBranch": at(r, "/default_branch"),
                "url": at(r, "/html_url"),
                "createdAt": at(r, "/created_at"),
                "updatedAt": at(r, "/updated_at"),
            }),
            Provider::Gitlab => {
                let full = text(r, "/path_with_namespace");
                let (owner, name) = full.rsplit_once('/').unwrap_or(("", &full));
                json!({
                    "id": text(r, "/id"),
                    "owner": owner,
                    "name": name,
                    "fullName": full,
                    "description": non_empty(r, "/description"),
                    "visibility": at(r, "/visibility"),
                    "defaultBranch": at(r, "/default_branch"),
                    "url": at(r, "/web_url"),
                    "createdAt": at(r, "/created_at"),
                    "updatedAt": at(r, "/last_activity_at"),
                })
            }
            Provider::BitbucketCloud => {
                let full = text(r, "/full_name");
                json!({
                    "id": at(r, "/uuid"),
                    "owner": full.split_once('/').map(|(workspace, _)| workspace),
                    "name": at(r, "/slug"),
                    "fullName": full,
                    "description": non_empty(r, "/description"),
                    "visibility": if r["is_private"] == true { "private" } else { "public" },
                    "defaultBranch": at(r, "/mainbranch/name"),
                    "url": at(r, "/links/html/href"),
                    "createdAt": at(r, "/created_on"),
                    "updatedAt": at(r, "/updated_on"),
                })
            }
            // Server's API names neither the default branch nor any date.
            Provider::BitbucketServer => json!({
                "id": text(r, "/id"),
                "owner": at(r, "/project/key"),
                "name": at(r, "/slug"),
                "fullName": format!("{}/{}", text(r, "/project/key"), text(r, "/slug")),
                "description": non_empty(r, "/description"),
                "visibility": if r["public"] == true { "public" } else { "private" },
                "defaultBranch": null,
                "url": at(r, "/links/self/0/href"),
                "createdAt": null,
                "updatedAt": null,
            }),
            Provider::Delta => {
                let full = format!("{}/{}", text(r, "/owner_id"), text(r, "/name"));
                json!({
                    "id": text(r, "/id"),
                    "owner": at(r, "/owner_id"),
                    "name": at(r, "/name"),
                    "url": format!("{}/{full}", self.base_url),
                    "fullName": full,
                    "description": at(r, "/description"),
                    "visibility": at(r, "/visibility"),
                    "defaultBranch": at(r, "/default_branch"),
                    "createdAt": at(r, "/created_at"),
                    "updatedAt": at(r, "/updated_at"),
                })
            }
        }
    }

    // ── Pull requests ────────────────────────────────────────────────────

    /// `state` is `open`, `closed` or `all`; without one, the provider's own
    /// default.
    pub async fn pulls(&self, repo: &Repo, state: Option<&str>) -> ForgeResult<Vec<Value>> {
        if state.is_some_and(|s| !["open", "closed", "all"].contains(&s)) {
            return Err(ForgeError::BadRequest(
                "state must be one of: open, closed, all".into(),
            ));
        }
        let base = self.repo_path(repo);
        let path = match self.provider {
            Provider::Github => {
                format!(
                    "{base}/pulls?per_page=100&state={}",
                    state.unwrap_or("open")
                )
            }
            Provider::Gitea => format!("{base}/pulls?limit=50&state={}", state.unwrap_or("open")),
            Provider::Gitlab => {
                let state = match state {
                    Some("open") => "opened",
                    other => other.unwrap_or("all"),
                };
                format!("{base}/merge_requests?per_page=100&state={state}")
            }
            Provider::BitbucketCloud => {
                let states = match state {
                    Some("all") => "state=OPEN&state=MERGED&state=DECLINED&state=SUPERSEDED",
                    Some("closed") => "state=MERGED&state=DECLINED&state=SUPERSEDED",
                    _ => "state=OPEN",
                };
                format!("{base}/pullrequests?pagelen=50&{states}")
            }
            // Server filters by one state only; the rest is dropped below.
            Provider::BitbucketServer => {
                let state = if matches!(state, Some("all" | "closed")) {
                    "ALL"
                } else {
                    "OPEN"
                };
                format!("{base}/pull-requests?limit=100&state={state}")
            }
            Provider::Delta => match state {
                Some(state) => format!("{base}/pulls?state={state}"),
                None => format!("{base}/pulls"),
            },
        };
        let mut pulls: Vec<Value> = self
            .items(&path, "values")
            .await?
            .iter()
            .map(|p| self.pull_json(repo, p))
            .collect();
        if state == Some("closed") {
            pulls.retain(|p| p["state"] != "open");
        }
        Ok(pulls)
    }

    pub async fn pull(&self, repo: &Repo, number: u64) -> ForgeResult {
        let kind = match self.provider {
            Provider::Gitlab => "merge_requests",
            Provider::BitbucketCloud => "pullrequests",
            Provider::BitbucketServer => "pull-requests",
            _ => "pulls",
        };
        let path = format!("{}/{kind}/{number}", self.repo_path(repo));
        Ok(self.pull_json(repo, &self.get(&path).await?))
    }

    fn pull_json(&self, repo: &Repo, p: &Value) -> Value {
        let state = pull_state(p);
        match self.provider {
            Provider::Github | Provider::Gitea => json!({
                "id": text(p, "/id"),
                "number": at(p, "/number"),
                "title": at(p, "/title"),
                "body": at(p, "/body"),
                "state": state,
                "sourceBranch": at(p, "/head/ref"),
                "targetBranch": at(p, "/base/ref"),
                "author": at(p, "/user/login"),
                "url": at(p, "/html_url"),
                "createdAt": at(p, "/created_at"),
                "updatedAt": at(p, "/updated_at"),
            }),
            Provider::Gitlab => json!({
                "id": text(p, "/id"),
                "number": at(p, "/iid"),
                "title": at(p, "/title"),
                "body": at(p, "/description"),
                "state": state,
                "sourceBranch": at(p, "/source_branch"),
                "targetBranch": at(p, "/target_branch"),
                "author": at(p, "/author/username"),
                "url": at(p, "/web_url"),
                "createdAt": at(p, "/created_at"),
                "updatedAt": at(p, "/updated_at"),
            }),
            Provider::BitbucketCloud => json!({
                "id": text(p, "/id"),
                "number": at(p, "/id"),
                "title": at(p, "/title"),
                "body": non_empty(p, "/description"),
                "state": state,
                "sourceBranch": at(p, "/source/branch/name"),
                "targetBranch": at(p, "/destination/branch/name"),
                "author": at(p, "/author/display_name"),
                "url": at(p, "/links/html/href"),
                "createdAt": at(p, "/created_on"),
                "updatedAt": at(p, "/updated_on"),
            }),
            Provider::BitbucketServer => json!({
                "id": text(p, "/id"),
                "number": at(p, "/id"),
                "title": at(p, "/title"),
                "body": at(p, "/description"),
                "state": state,
                "sourceBranch": at(p, "/fromRef/displayId"),
                "targetBranch": at(p, "/toRef/displayId"),
                "author": at(p, "/author/user/slug"),
                "url": at(p, "/links/self/0/href"),
                "createdAt": date_ms(p, "/createdDate"),
                "updatedAt": date_ms(p, "/updatedDate"),
            }),
            Provider::Delta => json!({
                "id": text(p, "/id"),
                "number": at(p, "/number"),
                "title": at(p, "/title"),
                "body": at(p, "/body"),
                "state": state,
                "sourceBranch": at(p, "/source_branch"),
                "targetBranch": at(p, "/target_branch"),
                "author": at(p, "/author_id"),
                "url": format!(
                    "{}/{}/{}/pulls/{}",
                    self.base_url, repo.owner, repo.name, text(p, "/number")
                ),
                "createdAt": at(p, "/created_at"),
                "updatedAt": at(p, "/updated_at"),
            }),
        }
    }

    // ── Pipelines ────────────────────────────────────────────────────────

    pub async fn pipelines(&self, repo: &Repo) -> ForgeResult<Vec<Value>> {
        let base = self.repo_path(repo);
        let (path, key) = match self.provider {
            Provider::Github => ("/actions/runs?per_page=30", "workflow_runs"),
            Provider::Gitea => ("/actions/runs?limit=30", "workflow_runs"),
            Provider::Gitlab => ("/pipelines?per_page=30", ""),
            Provider::BitbucketCloud => {
                // The newest page is enough; the history can be long.
                let path = format!("{base}/pipelines/?sort=-created_on&pagelen=30");
                let body = self.get(&path).await?;
                return Ok(self.pipelines_json(repo, list(&body, "values")));
            }
            Provider::BitbucketServer => return Ok(Vec::new()),
            Provider::Delta => ("/pipelines", ""),
        };
        let items = self.items(&format!("{base}{path}"), key).await?;
        Ok(self.pipelines_json(repo, &items))
    }

    fn pipelines_json(&self, repo: &Repo, items: &[Value]) -> Vec<Value> {
        items.iter().map(|p| self.pipeline_json(repo, p)).collect()
    }

    /// Run the pipeline of a branch or tag.
    pub async fn trigger(&self, repo: &Repo, git_ref: &str) -> ForgeResult {
        let base = self.repo_path(repo);
        match self.provider {
            // These dispatch a workflow, of which the first is taken, and
            // answer without naming the run.
            Provider::Github | Provider::Gitea => {
                let path = format!("{base}/actions/workflows");
                let workflows = self.get(&path).await?;
                let Some(workflow) = list(&workflows, "workflows").first() else {
                    return Err(ForgeError::Upstream(
                        "No workflows found in this repository".into(),
                    ));
                };
                let id = text(workflow, "/id");
                let path = format!("{path}/{}/dispatches", safe_id(&id)?);
                self.post(&path, &json!({ "ref": git_ref })).await?;
                Ok(json!({
                    "id": "pending",
                    "name": at(workflow, "/name"),
                    "status": "queued",
                    "ref": git_ref,
                    "sha": "",
                    "url": format!("{}/{}/{}/actions", self.base_url, repo.owner, repo.name),
                    "createdAt": chrono::Utc::now().to_rfc3339(),
                    "startedAt": null,
                    "finishedAt": null,
                }))
            }
            Provider::Gitlab => {
                let path = format!("{base}/pipeline");
                let run = self.post(&path, &json!({ "ref": git_ref })).await?;
                Ok(self.pipeline_json(repo, &run))
            }
            Provider::BitbucketCloud => {
                let target = json!({
                    "type": "pipeline_ref_target", "ref_type": "branch", "ref_name": git_ref,
                });
                let path = format!("{base}/pipelines/");
                let run = self.post(&path, &json!({ "target": target })).await?;
                Ok(self.pipeline_json(repo, &run))
            }
            Provider::BitbucketServer => Err(ForgeError::Unsupported(
                "Bitbucket Server does not have pipelines",
            )),
            Provider::Delta => {
                let path = format!("{base}/pipelines");
                let run = self.post(&path, &json!({ "ref": git_ref })).await?;
                Ok(self.pipeline_json(repo, &run))
            }
        }
    }

    pub async fn cancel(&self, repo: &Repo, id: &str) -> ForgeResult<()> {
        let (base, id) = (self.repo_path(repo), safe_id(id)?);
        let path = match self.provider {
            Provider::Github => format!("{base}/actions/runs/{id}/cancel"),
            Provider::Gitlab | Provider::Delta => format!("{base}/pipelines/{id}/cancel"),
            Provider::BitbucketCloud => format!("{base}/pipelines/%7B{id}%7D/stopPipeline"),
            Provider::BitbucketServer => {
                return Err(ForgeError::Unsupported(
                    "Bitbucket Server does not have pipelines",
                ));
            }
            // TS sent DELETE, which removes the run and its logs.
            Provider::Gitea => {
                return Err(ForgeError::Unsupported("Gitea's API cannot cancel a run"));
            }
        };
        self.post(&path, &json!({})).await.map(|_| ())
    }

    fn pipeline_json(&self, repo: &Repo, p: &Value) -> Value {
        match self.provider {
            Provider::Github | Provider::Gitea => {
                let done = !at(p, "/conclusion").is_null();
                json!({
                    "id": text(p, "/id"),
                    "name": at(p, "/name"),
                    "status": run_status(&text(p, if done { "/conclusion" } else { "/status" })),
                    "ref": at(p, "/head_branch"),
                    "sha": at(p, "/head_sha"),
                    "url": at(p, "/html_url"),
                    "createdAt": at(p, "/created_at"),
                    "startedAt": at(p, "/run_started_at"),
                    "finishedAt": if done { at(p, "/updated_at") } else { Value::Null },
                })
            }
            Provider::BitbucketCloud | Provider::BitbucketServer => {
                let done = p.pointer("/state/result/name").is_some();
                let state = if done {
                    "/state/result/name"
                } else {
                    "/state/name"
                };
                let number = text(p, "/build_number");
                json!({
                    // Without its braces, so it passes as a path parameter.
                    "id": text(p, "/uuid").trim_matches(['{', '}']),
                    "name": format!("Pipeline #{number}"),
                    "status": run_status(&text(p, state)),
                    "ref": at(p, "/target/ref_name"),
                    "sha": at(p, "/target/commit/hash"),
                    "url": format!(
                        "{}/{}/{}/pipelines/results/{number}",
                        self.base_url, repo.owner, repo.name
                    ),
                    "createdAt": at(p, "/created_on"),
                    "startedAt": at(p, "/started_on"),
                    "finishedAt": at(p, "/completed_on"),
                })
            }
            Provider::Gitlab => json!({
                "id": text(p, "/id"),
                "name": format!("Pipeline #{}", text(p, "/id")),
                "status": run_status(&text(p, "/status")),
                "ref": at(p, "/ref"),
                "sha": at(p, "/sha"),
                "url": at(p, "/web_url"),
                "createdAt": at(p, "/created_at"),
                "startedAt": at(p, "/started_at"),
                "finishedAt": at(p, "/finished_at"),
            }),
            Provider::Delta => json!({
                "id": text(p, "/id"),
                "name": at(p, "/workflow_name"),
                "status": run_status(&text(p, "/status")),
                "ref": at(p, "/trigger_type"),
                "sha": at(p, "/commit_sha"),
                "url": null,
                "createdAt": at(p, "/created_at"),
                "startedAt": at(p, "/started_at"),
                "finishedAt": at(p, "/finished_at"),
            }),
        }
    }

    // ── Branches and releases ────────────────────────────────────────────

    pub async fn branches(&self, repo: &Repo) -> ForgeResult<Vec<Value>> {
        let base = self.repo_path(repo);
        let (path, name, sha) = match self.provider {
            Provider::Github => ("/branches?per_page=100", "/name", "/commit/sha"),
            Provider::Gitea => ("/branches?limit=50", "/name", "/commit/id"),
            Provider::Gitlab => ("/repository/branches?per_page=100", "/name", "/commit/id"),
            Provider::BitbucketCloud => ("/refs/branches?pagelen=100", "/name", "/target/hash"),
            Provider::BitbucketServer => ("/branches?limit=100", "/displayId", "/latestCommit"),
            Provider::Delta => {
                return Err(ForgeError::Unsupported(
                    "Delta's API does not list branches",
                ));
            }
        };
        let items = self.items(&format!("{base}{path}"), "values").await?;
        Ok(items
            .iter()
            .map(|b| {
                json!({
                    "name": at(b, name),
                    "sha": at(b, sha),
                    "protected": b["protected"] == true,
                })
            })
            .collect())
    }

    pub async fn releases(&self, repo: &Repo) -> ForgeResult<Vec<Value>> {
        let base = self.repo_path(repo);
        let path = match self.provider {
            Provider::Github | Provider::Gitlab => "/releases?per_page=30",
            Provider::Gitea => "/releases?limit=30",
            // Bitbucket Cloud has downloads only, each shown as a release.
            Provider::BitbucketCloud => "/downloads?pagelen=100",
            Provider::BitbucketServer | Provider::Delta => {
                return Err(ForgeError::Unsupported("This forge's API has no releases"));
            }
        };
        let items = self.items(&format!("{base}{path}"), "values").await?;
        Ok(items.iter().map(|r| self.release_json(r)).collect())
    }

    fn release_json(&self, r: &Value) -> Value {
        match self.provider {
            Provider::Gitlab => {
                let date = at(r, "/released_at");
                let assets: Vec<Value> = list(&r["assets"], "links")
                    .iter()
                    .map(|l| {
                        json!({
                            "id": text(l, "/id"),
                            "name": at(l, "/name"),
                            "sizeBytes": null,
                            "downloadUrl": at(l, "/url"),
                            "createdAt": date,
                        })
                    })
                    .collect();
                json!({
                    "id": at(r, "/tag_name"),
                    "tag": at(r, "/tag_name"),
                    "name": or(at(r, "/name"), at(r, "/tag_name")),
                    "body": at(r, "/description"),
                    "draft": false,
                    "prerelease": false,
                    "createdAt": date,
                    "assets": assets,
                })
            }
            Provider::BitbucketCloud => json!({
                "id": at(r, "/name"),
                "tag": "",
                "name": at(r, "/name"),
                "body": null,
                "draft": false,
                "prerelease": false,
                "createdAt": at(r, "/created_on"),
                "assets": [{
                    "id": at(r, "/name"),
                    "name": at(r, "/name"),
                    "sizeBytes": at(r, "/size"),
                    "downloadUrl": at(r, "/links/self/href"),
                    "createdAt": at(r, "/created_on"),
                }],
            }),
            _ => {
                let assets: Vec<Value> = list(r, "assets")
                    .iter()
                    .map(|a| {
                        json!({
                            "id": text(a, "/id"),
                            "name": at(a, "/name"),
                            "sizeBytes": at(a, "/size"),
                            "downloadUrl": at(a, "/browser_download_url"),
                            "createdAt": at(a, "/created_at"),
                        })
                    })
                    .collect();
                json!({
                    "id": text(r, "/id"),
                    "tag": at(r, "/tag_name"),
                    "name": or(at(r, "/name"), at(r, "/tag_name")),
                    "body": at(r, "/body"),
                    "draft": r["draft"] == true,
                    "prerelease": r["prerelease"] == true,
                    "createdAt": at(r, "/created_at"),
                    "assets": assets,
                })
            }
        }
    }
}

fn or(value: Value, default: Value) -> Value {
    if value.is_null() { default } else { value }
}

/// `{ key: value }`, or the error.
pub fn wrap<T: serde::Serialize>(key: &str, result: ForgeResult<T>) -> Response {
    match result {
        Ok(value) => Json(json!({ key: value })).into_response(),
        Err(e) => e.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn connection(provider: &str, base_url: &str) -> Connection {
        Connection::new(provider, base_url, None).unwrap()
    }

    #[test]
    fn each_provider_has_its_api_base_and_repository_path() {
        let repo = Repo::new("octo".into(), "app".into()).unwrap();
        for (provider, base, api, path) in [
            (
                "github",
                "https://github.com/",
                "https://api.github.com",
                "/repos/octo/app",
            ),
            (
                "github",
                "https://api.github.com",
                "https://api.github.com",
                "/repos/octo/app",
            ),
            (
                "github",
                "https://ghe.example",
                "https://ghe.example/api/v3",
                "/repos/octo/app",
            ),
            (
                "gitlab",
                "https://gitlab.com",
                "https://gitlab.com/api/v4",
                "/projects/octo%2Fapp",
            ),
            (
                "bitbucket",
                "https://bitbucket.org",
                "https://api.bitbucket.org/2.0",
                "/repositories/octo/app",
            ),
            (
                "bitbucket",
                "https://bb.example",
                "https://bb.example/rest/api/1.0",
                "/projects/octo/repos/app",
            ),
            (
                "gitea",
                "http://git.lan:3000",
                "http://git.lan:3000/api/v1",
                "/repos/octo/app",
            ),
        ] {
            let c = connection(provider, base);
            assert_eq!((c.api().as_str(), c.repo_path(&repo).as_str()), (api, path));
        }
        assert_eq!(
            connection("gitea", "http://git.lan:3000").key,
            "gitea:git.lan:3000"
        );
        for (provider, base) in [
            ("svn", "https://x"),
            ("github", "github.com"),
            ("gitea", "file:///etc"),
            ("gitea", "https://ann:t0k@git.lan"),
        ] {
            assert!(Connection::new(provider, base, None).is_err());
        }
    }

    #[test]
    fn repository_names_cannot_leave_their_path() {
        assert!(Repo::new("group/sub".into(), "app".into()).is_ok());
        for (owner, name) in [("..", "app"), ("a/../b", "app"), ("a", "b/c"), ("a", "b?x")] {
            assert!(Repo::new(owner.into(), name.into()).is_err());
        }
    }

    #[test]
    fn pull_states_and_run_states_are_unified() {
        for (pull, state) in [
            (json!({ "state": "open", "merged_at": null }), "open"),
            (
                json!({ "state": "closed", "merged_at": "2026-01-01" }),
                "merged",
            ),
            (json!({ "state": "closed", "merged": true }), "merged"),
            (json!({ "state": "opened" }), "open"),
            (json!({ "state": "DECLINED" }), "closed"),
        ] {
            assert_eq!(pull_state(&pull), state, "{pull}");
        }
        for (raw, status) in [
            ("waiting_for_resource", "queued"),
            ("BUILDING", "running"),
            ("SUCCESSFUL", "passed"),
            ("canceled", "cancelled"),
            ("skipped", "unknown"),
        ] {
            assert_eq!(run_status(raw), status);
        }
    }

    #[test]
    fn bitbucket_pipelines_report_their_result() {
        let c = connection("bitbucket", "https://bitbucket.org");
        let repo = Repo::new("octo".into(), "app".into()).unwrap();
        let run = c.pipeline_json(
            &repo,
            &json!({
                "uuid": "{1a}", "build_number": 7, "created_on": "2026-01-01T00:00:00Z",
                "state": { "name": "COMPLETED", "result": { "name": "FAILED" } },
                "target": { "ref_name": "main", "commit": { "hash": "abc" } },
            }),
        );
        assert_eq!(run["id"], "1a");
        assert_eq!(run["status"], "failed");
        assert_eq!(
            run["url"],
            "https://bitbucket.org/octo/app/pipelines/results/7"
        );
    }
}
