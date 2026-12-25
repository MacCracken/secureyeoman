//! GitHub proxy routes — GitHub REST API v3.
//!
//! Credentials: a token from the integration config (`accessToken`, or the
//! `personalAccessToken` the dashboard stores) or from `GITHUB_TOKEN`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::integrations::access::{self, AccessMode, Account};
use crate::integrations::message::{Message, created_id};
use crate::integrations::upstream::{Refusal, Upstream, missing, refuse, set};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/github/profile", get(profile))
        .route("/api/v1/github/repos", get(list_repos).post(create_repo))
        .route("/api/v1/github/repos/{owner}/{repo}", get(get_repo))
        .route(
            "/api/v1/github/repos/{owner}/{repo}/issues",
            get(list_issues).post(create_issue),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/issues/{number}",
            get(get_issue),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/issues/{number}/comments",
            post(create_comment),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/pulls",
            get(list_pulls).post(create_pull),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/pulls/{number}",
            get(get_pull),
        )
        .route(
            "/api/v1/github/ssh-keys",
            get(list_ssh_keys).post(create_ssh_key),
        )
        .route("/api/v1/github/ssh-keys/{key_id}", delete(delete_ssh_key))
        .route(
            "/api/v1/github/repos/{owner}/{repo}/actions/runs",
            get(list_workflow_runs),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/branches",
            get(list_branches),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/commits",
            get(list_commits),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/forks",
            post(create_fork),
        )
        .route(
            "/api/v1/github/repos/{owner}/{repo}/sync-fork",
            post(sync_fork),
        )
        // Path parameters go into upstream API paths.
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(account: &Account) -> Result<Upstream, Refusal> {
    let token = account.require(&["accessToken", "personalAccessToken"])?;
    Ok(Upstream::at("SY_GITHUB_API_URL", "https://api.github.com")
        .bearer(token)
        .header("accept", "application/vnd.github+json")
        .header("x-github-api-version", "2022-11-28"))
}

/// Ask GitHub who the account belongs to.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    api(account)?.get(&["user"], &[]).await.map(drop)
}

/// Comment on an issue or a pull request, `owner/repo/issues|pulls/number`. With
/// `reviewEvent` in the metadata it is a review of the pull request, as in TS.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    let place: Vec<&str> = message.chat_id.split('/').collect();
    let (owner, repo, kind, number) = match place[..] {
        [owner, repo, kind @ ("issues" | "pulls"), number] if number.parse::<u64>().is_ok() => {
            (owner, repo, kind, number)
        }
        _ => {
            return Err(refuse(
                StatusCode::BAD_REQUEST,
                "A GitHub message goes to owner/repo/issues/number or owner/repo/pulls/number",
            ));
        }
    };
    let github = api(account)?;
    let mut post = json!({ "body": message.text });
    let created = match message.detail("reviewEvent") {
        Some(event) if kind == "pulls" => {
            post["event"] = event.into();
            set(&mut post, "commit_id", message.detail("commitId"));
            set(
                &mut post,
                "comments",
                message.metadata["reviewComments"].as_array().cloned(),
            );
            let path = ["repos", owner, repo, "pulls", number, "reviews"];
            github.post(&path, &post).await?
        }
        _ => {
            let path = ["repos", owner, repo, "issues", number, "comments"];
            github.post(&path, &post).await?
        }
    };
    created_id(&created, "/id")
}

/// The API for a read.
async fn reader(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account(state, "github").await?)
}

/// The mode and the API for a write that `suggest` refuses, `what` saying what
/// is refused.
async fn writer(state: &AppState, what: &str) -> Result<(AccessMode, Upstream), Refusal> {
    let account = access::account(state, "github").await?;
    if account.mode == AccessMode::Suggest {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            format!("GitHub mode is 'suggest' — {what}"),
        ));
    }
    Ok((account.mode, api(&account)?))
}

async fn profile(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let account = access::account(&state, "github").await?;
    let user = api(&account)?.get(&["user"], &[]).await?;
    Ok(Json(account.describe(user)))
}

#[derive(Deserialize)]
struct RepoQuery {
    r#type: Option<String>,
    sort: Option<String>,
    per_page: Option<String>,
    page: Option<String>,
}

async fn list_repos(
    State(state): State<AppState>,
    Query(q): Query<RepoQuery>,
) -> Result<Json<Value>, Refusal> {
    let query = [
        ("type", q.r#type.as_deref()),
        ("sort", q.sort.as_deref()),
        ("per_page", q.per_page.as_deref()),
        ("page", q.page.as_deref()),
    ];
    let repos = reader(&state).await?.get(&["user", "repos"], &query).await;
    repos.map(Json)
}

async fn get_repo(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
) -> Result<Json<Value>, Refusal> {
    let github = reader(&state).await?;
    github.get(&["repos", &owner, &repo], &[]).await.map(Json)
}

#[derive(Deserialize)]
struct ListQuery {
    state: Option<String>,
    labels: Option<String>,
    per_page: Option<String>,
    page: Option<String>,
}

async fn list_issues(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>, Refusal> {
    let query = [
        ("state", q.state.as_deref()),
        ("labels", q.labels.as_deref()),
        ("per_page", q.per_page.as_deref()),
        ("page", q.page.as_deref()),
    ];
    let github = reader(&state).await?;
    github
        .get(&["repos", &owner, &repo, "issues"], &query)
        .await
        .map(Json)
}

async fn get_issue(
    State(state): State<AppState>,
    Path((owner, repo, number)): Path<(String, String, String)>,
) -> Result<Json<Value>, Refusal> {
    let github = reader(&state).await?;
    github
        .get(&["repos", &owner, &repo, "issues", &number], &[])
        .await
        .map(Json)
}

async fn list_pulls(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>, Refusal> {
    let query = [
        ("state", q.state.as_deref()),
        ("per_page", q.per_page.as_deref()),
        ("page", q.page.as_deref()),
    ];
    let github = reader(&state).await?;
    github
        .get(&["repos", &owner, &repo, "pulls"], &query)
        .await
        .map(Json)
}

async fn get_pull(
    State(state): State<AppState>,
    Path((owner, repo, number)): Path<(String, String, String)>,
) -> Result<Json<Value>, Refusal> {
    let github = reader(&state).await?;
    github
        .get(&["repos", &owner, &repo, "pulls", &number], &[])
        .await
        .map(Json)
}

async fn list_ssh_keys(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let github = reader(&state).await?;
    github.get(&["user", "keys"], &[]).await.map(Json)
}

async fn list_workflow_runs(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
) -> Result<Json<Value>, Refusal> {
    let github = reader(&state).await?;
    github
        .get(
            &["repos", &owner, &repo, "actions", "runs"],
            &[("per_page", Some("10"))],
        )
        .await
        .map(Json)
}

async fn list_branches(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
) -> Result<Json<Value>, Refusal> {
    let github = reader(&state).await?;
    github
        .get(&["repos", &owner, &repo, "branches"], &[])
        .await
        .map(Json)
}

async fn list_commits(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>, Refusal> {
    let query = [
        ("per_page", q.per_page.as_deref()),
        ("page", q.page.as_deref()),
    ];
    let github = reader(&state).await?;
    github
        .get(&["repos", &owner, &repo, "commits"], &query)
        .await
        .map(Json)
}

// ── Writes: `auto` acts, `draft` answers with a preview ──────────────────

#[derive(Deserialize)]
struct CreateRepo {
    name: Option<String>,
    description: Option<String>,
    #[serde(default)]
    private: bool,
    #[serde(default)]
    auto_init: bool,
}

async fn create_repo(
    State(state): State<AppState>,
    Json(body): Json<CreateRepo>,
) -> Result<Response, Refusal> {
    let (mode, github) = writer(
        &state,
        "creating repositories is not permitted. The personality may only read repository data.",
    )
    .await?;
    let name = body.name.ok_or_else(|| missing("name"))?;
    if mode == AccessMode::Draft {
        return Ok(Json(json!({
            "preview": true,
            "message": "GitHub mode is \"draft\" — this repository has NOT been created. Review the \
                        details below and create it manually if approved.",
            "name": name,
            "description": body.description,
            "private": body.private,
            "auto_init": body.auto_init,
        }))
        .into_response());
    }
    let mut repo = json!({
        "name": name,
        "private": body.private,
        "auto_init": body.auto_init,
    });
    set(&mut repo, "description", body.description);
    let created = github.post(&["user", "repos"], &repo).await?;
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

#[derive(Deserialize)]
struct CreateIssue {
    title: Option<String>,
    body: Option<String>,
    labels: Option<Vec<String>>,
    assignees: Option<Vec<String>>,
}

/// Issues are the one write `draft` makes: an issue asks for a decision.
async fn create_issue(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
    Json(body): Json<CreateIssue>,
) -> Result<Response, Refusal> {
    let (_, github) = writer(
        &state,
        "creating issues is not permitted in suggest mode. The personality may only read \
         repository data.",
    )
    .await?;
    let mut issue = json!({ "title": body.title.ok_or_else(|| missing("title"))? });
    set(&mut issue, "body", body.body);
    set(&mut issue, "labels", body.labels);
    set(&mut issue, "assignees", body.assignees);
    let created = github
        .post(&["repos", &owner, &repo, "issues"], &issue)
        .await?;
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

#[derive(Deserialize)]
struct CreateComment {
    body: Option<String>,
}

async fn create_comment(
    State(state): State<AppState>,
    Path((owner, repo, number)): Path<(String, String, String)>,
    Json(body): Json<CreateComment>,
) -> Result<Response, Refusal> {
    let (mode, github) = writer(
        &state,
        "commenting is not permitted. The personality may only read repository data.",
    )
    .await?;
    let text = body.body.ok_or_else(|| missing("body"))?;
    if mode == AccessMode::Draft {
        return Ok(Json(json!({
            "preview": true,
            "message": "GitHub mode is \"draft\" — this comment has NOT been posted. Review it and \
                        post it manually if approved.",
            "owner": owner,
            "repo": repo,
            "number": number,
            "body": text,
        }))
        .into_response());
    }
    let created = github
        .post(
            &["repos", &owner, &repo, "issues", &number, "comments"],
            &json!({ "body": text }),
        )
        .await?;
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

#[derive(Deserialize)]
struct CreatePull {
    title: Option<String>,
    head: Option<String>,
    base: Option<String>,
    body: Option<String>,
    draft: Option<bool>,
}

async fn create_pull(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
    Json(body): Json<CreatePull>,
) -> Result<Response, Refusal> {
    let (mode, github) = writer(
        &state,
        "creating pull requests is not permitted. The personality may only read repository data.",
    )
    .await?;
    let (Some(title), Some(head), Some(base)) = (body.title, body.head, body.base) else {
        return Err(missing("title, head and base"));
    };
    if mode == AccessMode::Draft {
        return Ok(Json(json!({
            "preview": true,
            "message": "GitHub mode is \"draft\" — this pull request has NOT been created. Review \
                        the details below and create it manually if approved.",
            "owner": owner,
            "repo": repo,
            "title": title,
            "head": head,
            "base": base,
            "body": body.body,
            "draft": body.draft,
        }))
        .into_response());
    }
    let mut pull = json!({ "title": title, "head": head, "base": base });
    set(&mut pull, "body", body.body);
    set(&mut pull, "draft", body.draft);
    let created = github
        .post(&["repos", &owner, &repo, "pulls"], &pull)
        .await?;
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

#[derive(Deserialize)]
struct CreateSshKey {
    title: Option<String>,
    key: Option<String>,
}

async fn create_ssh_key(
    State(state): State<AppState>,
    Json(body): Json<CreateSshKey>,
) -> Result<Response, Refusal> {
    let (mode, github) = writer(
        &state,
        "adding SSH keys is not permitted. The personality may only read account data.",
    )
    .await?;
    let (Some(title), Some(key)) = (body.title, body.key) else {
        return Err(missing("title and key"));
    };
    if mode == AccessMode::Draft {
        return Ok(Json(json!({
            "preview": true,
            "message": "GitHub mode is \"draft\" — this SSH key has NOT been added. Review the \
                        details below and add it manually via GitHub Settings > SSH Keys if approved.",
            "title": title,
            "key": key,
        }))
        .into_response());
    }
    let created = github
        .post(&["user", "keys"], &json!({ "title": title, "key": key }))
        .await?;
    Ok((StatusCode::CREATED, Json(created)).into_response())
}

async fn delete_ssh_key(
    State(state): State<AppState>,
    Path(key_id): Path<String>,
) -> Result<StatusCode, Refusal> {
    let account = access::account(&state, "github").await?;
    if account.mode != AccessMode::Auto {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            format!(
                "GitHub mode is '{}' — deleting SSH keys requires 'auto' mode.",
                account.mode.as_str()
            ),
        ));
    }
    api(&account)?
        .send(Method::DELETE, &["user", "keys", &key_id], &[], None)
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
struct CreateFork {
    organization: Option<String>,
    name: Option<String>,
    default_branch_only: Option<bool>,
}

async fn create_fork(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
    Json(body): Json<CreateFork>,
) -> Result<Response, Refusal> {
    let (mode, github) = writer(
        &state,
        "forking repositories is not permitted. The personality may only read repository data.",
    )
    .await?;
    if mode == AccessMode::Draft {
        return Ok(Json(json!({
            "preview": true,
            "message": "GitHub mode is \"draft\" — this repository has NOT been forked. Review the \
                        details below and fork it manually if approved.",
            "source_owner": owner,
            "source_repo": repo,
            "organization": body.organization,
            "name": body.name,
            "default_branch_only": body.default_branch_only.unwrap_or(false),
        }))
        .into_response());
    }
    let mut fork = json!({});
    set(&mut fork, "organization", body.organization);
    set(&mut fork, "name", body.name);
    set(&mut fork, "default_branch_only", body.default_branch_only);
    let forked = github
        .post(&["repos", &owner, &repo, "forks"], &fork)
        .await?;
    // GitHub forks in the background.
    Ok((StatusCode::ACCEPTED, Json(forked)).into_response())
}

#[derive(Deserialize)]
struct SyncFork {
    base: Option<String>,
    head: Option<String>,
    commit_message: Option<String>,
}

async fn sync_fork(
    State(state): State<AppState>,
    Path((owner, repo)): Path<(String, String)>,
    Json(body): Json<SyncFork>,
) -> Result<Json<Value>, Refusal> {
    let (mode, github) = writer(
        &state,
        "syncing a fork is not permitted. The personality may only read repository data.",
    )
    .await?;
    let base = body.base.ok_or_else(|| missing("base"))?;
    // GitHub takes the same branch of the upstream repository and words the
    // merge itself, so doing the sync anyway would not be what was asked.
    if body.head.is_some() || body.commit_message.is_some() {
        return Err(refuse(
            StatusCode::BAD_REQUEST,
            "Syncing a fork takes only `base`: GitHub merges the upstream branch of the same name \
             and does not accept `head` or `commit_message`",
        ));
    }
    if mode == AccessMode::Draft {
        return Ok(Json(json!({
            "preview": true,
            "message": "GitHub mode is \"draft\" — the fork sync has NOT been performed. Review the \
                        details below and sync manually if approved.",
            "owner": owner,
            "repo": repo,
            "base": base,
        })));
    }
    github
        .post(
            &["repos", &owner, &repo, "merge-upstream"],
            &json!({ "branch": base }),
        )
        .await
        .map(Json)
}
