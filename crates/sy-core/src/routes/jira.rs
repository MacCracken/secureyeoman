//! Jira proxy routes — Jira Cloud REST API v3.
//!
//! Credentials: `instanceUrl`, `email` and `apiToken` from the integration
//! config, or `JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::integrations::access::{self, Account};
use crate::integrations::message::{Message, created_id};
use crate::integrations::upstream::{Refusal, Upstream, missing, refuse, set};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/integrations/jira/issues/search",
            get(search_issues),
        )
        .route("/api/v1/integrations/jira/issues", post(create_issue))
        .route(
            "/api/v1/integrations/jira/issues/{key}",
            get(get_issue).put(update_issue),
        )
        .route(
            "/api/v1/integrations/jira/issues/{issueKey}/transitions",
            get(list_transitions).post(execute_transition),
        )
        .route(
            "/api/v1/integrations/jira/issues/{issueKey}/comments",
            get(list_comments).post(add_comment),
        )
        .route("/api/v1/integrations/jira/projects", get(list_projects))
        // Path parameters go into upstream API paths.
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(account: &Account) -> Result<Upstream, Refusal> {
    let instance = account.require(&["instanceUrl"])?.trim_end_matches('/');
    let login = format!(
        "{}:{}",
        account.require(&["email"])?,
        account.require(&["apiToken"])?
    );
    let login = base64::engine::general_purpose::STANDARD.encode(login);
    Ok(Upstream::new(format!("{instance}/rest/api/3"))
        .header("authorization", format!("Basic {login}"))
        .header("accept", "application/json"))
}

/// Ask Jira who the credentials belong to.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    api(account)?.get(&["myself"], &[]).await.map(drop)
}

/// Comment on the issue `chat_id`.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    if !crate::net::is_safe_path_segment(message.chat_id) {
        return Err(refuse(
            StatusCode::BAD_REQUEST,
            "A Jira message goes to an issue: chatId is its key",
        ));
    }
    let created = post_comment(&api(account)?, message.chat_id, message.text.into()).await?;
    created_id(&created, "/id")
}

async fn post_comment(jira: &Upstream, issue: &str, text: Value) -> Result<Value, Refusal> {
    jira.post(
        &["issue", issue, "comment"],
        &json!({ "body": document(text) }),
    )
    .await
}

async fn jira(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account(state, "jira").await?)
}

/// The API for a change.
async fn writable_jira(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account_for_write(state, "jira").await?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
    jql: Option<String>,
    max_results: Option<String>,
    fields: Option<String>,
    next_page_token: Option<String>,
}

async fn search_issues(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Value>, Refusal> {
    let jql = q.jql.filter(|jql| !jql.is_empty()).ok_or_else(|| {
        refuse(
            StatusCode::BAD_REQUEST,
            "Missing required query parameter: jql",
        )
    })?;
    let query = [
        ("jql", Some(jql.as_str())),
        ("maxResults", Some(q.max_results.as_deref().unwrap_or("25"))),
        // Jira answers with bare ids unless fields are asked for. This is
        // the set its former search endpoint returned.
        ("fields", Some(q.fields.as_deref().unwrap_or("*navigable"))),
        ("nextPageToken", q.next_page_token.as_deref()),
    ];
    let jira = jira(&state).await?;
    jira.get(&["search", "jql"], &query).await.map(Json)
}

async fn get_issue(
    State(state): State<AppState>,
    Path(key): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let jira = jira(&state).await?;
    jira.get(&["issue", &key], &[("expand", Some("renderedFields"))])
        .await
        .map(Json)
}

/// The issue fields the MCP tools set, by the names they use.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Issue {
    project_key: Option<String>,
    issue_type: Option<String>,
    summary: Option<String>,
    description: Option<Value>,
    /// The assignee's account id.
    assignee: Option<String>,
    /// The priority's name.
    priority: Option<String>,
}

impl Issue {
    /// The part of Jira's `fields` an issue can be created and changed with.
    fn fields(&mut self) -> Value {
        let mut fields = json!({});
        set(&mut fields, "summary", self.summary.take());
        set(
            &mut fields,
            "description",
            self.description.take().map(document),
        );
        set(
            &mut fields,
            "assignee",
            self.assignee.take().map(|id| json!({ "accountId": id })),
        );
        set(
            &mut fields,
            "priority",
            self.priority.take().map(|name| json!({ "name": name })),
        );
        fields
    }
}

/// Plain text as an Atlassian document, a paragraph per line. Something that
/// is not text is taken for a document already.
fn document(text: Value) -> Value {
    let Value::String(text) = text else {
        return text;
    };
    let paragraphs: Vec<Value> = text
        .lines()
        .map(|line| {
            // An empty text node is not valid.
            if line.is_empty() {
                json!({ "type": "paragraph", "content": [] })
            } else {
                json!({ "type": "paragraph", "content": [{ "type": "text", "text": line }] })
            }
        })
        .collect();
    json!({ "type": "doc", "version": 1, "content": paragraphs })
}

async fn create_issue(
    State(state): State<AppState>,
    Json(mut issue): Json<Issue>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let mut fields = issue.fields();
    let (Some(project), true) = (issue.project_key, fields.get("summary").is_some()) else {
        return Err(missing("projectKey, summary"));
    };
    fields["project"] = json!({ "key": project });
    fields["issuetype"] = json!({ "name": issue.issue_type.as_deref().unwrap_or("Task") });
    let created = writable_jira(&state)
        .await?
        .post(&["issue"], &json!({ "fields": fields }))
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_issue(
    State(state): State<AppState>,
    Path(key): Path<String>,
    Json(mut issue): Json<Issue>,
) -> Result<StatusCode, Refusal> {
    let fields = issue.fields();
    if fields == json!({}) {
        return Err(refuse(
            StatusCode::BAD_REQUEST,
            "At least one field to update is required",
        ));
    }
    writable_jira(&state)
        .await?
        .send(
            Method::PUT,
            &["issue", &key],
            &[],
            Some(&json!({ "fields": fields })),
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_transitions(
    State(state): State<AppState>,
    Path(key): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let jira = jira(&state).await?;
    jira.get(&["issue", &key, "transitions"], &[])
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Transition {
    transition_id: Option<String>,
}

async fn execute_transition(
    State(state): State<AppState>,
    Path(key): Path<String>,
    Json(body): Json<Transition>,
) -> Result<StatusCode, Refusal> {
    let id = body.transition_id.ok_or_else(|| missing("transitionId"))?;
    writable_jira(&state)
        .await?
        .post(
            &["issue", &key, "transitions"],
            &json!({ "transition": { "id": id } }),
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_comments(
    State(state): State<AppState>,
    Path(key): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let jira = jira(&state).await?;
    jira.get(&["issue", &key, "comment"], &[]).await.map(Json)
}

#[derive(Deserialize)]
struct Comment {
    body: Option<Value>,
}

async fn add_comment(
    State(state): State<AppState>,
    Path(key): Path<String>,
    Json(comment): Json<Comment>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let body = comment
        .body
        .filter(|body| body != "")
        .ok_or_else(|| missing("body"))?;
    let created = post_comment(&writable_jira(&state).await?, &key, body).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn list_projects(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let jira = jira(&state).await?;
    jira.get(&["project"], &[]).await.map(Json)
}
