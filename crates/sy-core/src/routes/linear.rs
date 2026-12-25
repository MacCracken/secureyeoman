//! Linear proxy routes — GraphQL API.
//!
//! Credentials: a personal API key from the integration config (`apiKey`) or
//! from `LINEAR_API_KEY`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::integrations::access::{self, Account};
use crate::integrations::message::{Message, created_id};
use crate::integrations::upstream::{Refusal, Upstream, missing, refuse, set};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/integrations/linear/teams", get(list_teams))
        .route(
            "/api/v1/integrations/linear/issues",
            get(list_issues).post(create_issue),
        )
        .route(
            "/api/v1/integrations/linear/issues/search",
            get(search_issues),
        )
        .route(
            "/api/v1/integrations/linear/issues/{issueId}",
            get(get_issue).put(update_issue),
        )
        .route(
            "/api/v1/integrations/linear/issues/{issueId}/comments",
            post(add_comment),
        )
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(account: &Account) -> Result<Upstream, Refusal> {
    let key = account.require(&["apiKey"])?;
    // Linear takes a personal API key as it is; `Bearer` is for OAuth tokens.
    Ok(
        Upstream::at("SY_LINEAR_API_URL", "https://api.linear.app/graphql")
            .header("authorization", key),
    )
}

/// Ask Linear who the key belongs to.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    run(account, "query { viewer { id } }", json!({}), "viewer")
        .await
        .map(drop)
}

const CREATE_ISSUE: &str = "mutation CreateIssue($input: IssueCreateInput!) {
       issueCreate(input: $input) { success issue { id identifier title url } }
     }";

/// Open an issue with the text as its title, in the team the message or the
/// integration names (`teamId`), else the team `chat_id`.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    let team = message
        .detail("teamId")
        .or_else(|| account.credential(&["teamId"]))
        .or(Some(message.chat_id).filter(|id| !id.is_empty()))
        .ok_or_else(|| missing("teamId"))?;
    let input = json!({ "input": { "title": message.text, "teamId": team } });
    let created = change(account, CREATE_ISSUE, input, "issueCreate", "issue").await?;
    created_id(&created, "/identifier")
}

/// Run an operation and return its field `root`. GraphQL reports errors in a
/// 200 answer. Values only ever go in as variables.
async fn run(
    account: &Account,
    operation: &str,
    variables: Value,
    root: &str,
) -> Result<Value, Refusal> {
    let body = json!({ "query": operation, "variables": variables });
    let mut answer = api(account)?.post(&[], &body).await?;
    if let Some(error) = answer["errors"].get(0) {
        let message = error["message"].as_str().unwrap_or("Unknown error");
        return Err(refuse(
            StatusCode::BAD_GATEWAY,
            format!("Linear API error: {message}"),
        ));
    }
    Ok(take(&mut answer, &format!("/data/{root}")))
}

/// The value at `pointer`, `null` when the answer has none.
fn take(answer: &mut Value, pointer: &str) -> Value {
    answer
        .pointer_mut(pointer)
        .map(Value::take)
        .unwrap_or_default()
}

async fn query(
    state: &AppState,
    operation: &str,
    variables: Value,
    root: &str,
) -> Result<Json<Value>, Refusal> {
    let account = access::account(state, "linear").await?;
    run(&account, operation, variables, root).await.map(Json)
}

/// Run a mutation and return the `object` it created or changed.
async fn mutate(
    state: &AppState,
    operation: &str,
    variables: Value,
    root: &str,
    object: &str,
) -> Result<Json<Value>, Refusal> {
    let account = access::account_for_write(state, "linear").await?;
    change(&account, operation, variables, root, object)
        .await
        .map(Json)
}

async fn change(
    account: &Account,
    operation: &str,
    variables: Value,
    root: &str,
    object: &str,
) -> Result<Value, Refusal> {
    let mut result = run(account, operation, variables, root).await?;
    if result["success"] != true {
        return Err(refuse(
            StatusCode::BAD_GATEWAY,
            format!("Linear {root} reported failure."),
        ));
    }
    Ok(take(&mut result, &format!("/{object}")))
}

async fn list_teams(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    query(
        &state,
        "query { teams { nodes { id name key } } }",
        json!({}),
        "teams",
    )
    .await
}

/// How many issues to return.
fn limit(requested: Option<u32>) -> u32 {
    requested.unwrap_or(25).clamp(1, 100)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IssuesQuery {
    team_id: Option<String>,
    /// The name of a workflow state.
    status: Option<String>,
    assignee_id: Option<String>,
    limit: Option<u32>,
}

async fn list_issues(
    State(state): State<AppState>,
    Query(q): Query<IssuesQuery>,
) -> Result<Json<Value>, Refusal> {
    let is = |field: &str, value: Option<String>| {
        let value = value.filter(|value| !value.is_empty())?;
        Some(json!({ field: { "eq": value } }))
    };
    let mut filter = json!({});
    set(&mut filter, "team", is("id", q.team_id));
    set(&mut filter, "assignee", is("id", q.assignee_id));
    set(&mut filter, "state", is("name", q.status));
    query(
        &state,
        "query ListIssues($first: Int!, $filter: IssueFilter) {
           issues(first: $first, filter: $filter) {
             nodes {
               id identifier title state { name } priority assignee { id name }
               labels { nodes { name } } createdAt updatedAt
             }
           }
         }",
        json!({ "first": limit(q.limit), "filter": filter }),
        "issues",
    )
    .await
}

#[derive(Deserialize)]
struct SearchQuery {
    query: Option<String>,
    limit: Option<u32>,
}

async fn search_issues(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Value>, Refusal> {
    let term = q.query.filter(|q| !q.is_empty()).ok_or_else(|| {
        refuse(
            StatusCode::BAD_REQUEST,
            "Query parameter \"query\" is required.",
        )
    })?;
    query(
        &state,
        "query SearchIssues($term: String!, $first: Int!) {
           searchIssues(term: $term, first: $first) {
             nodes { id identifier title state { name } priority assignee { name } }
           }
         }",
        json!({ "term": term, "first": limit(q.limit) }),
        "searchIssues",
    )
    .await
}

async fn get_issue(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    query(
        &state,
        "query GetIssue($id: String!) {
           issue(id: $id) {
             id identifier title description state { id name } priority priorityLabel
             assignee { id name email } labels { nodes { id name color } }
             createdAt updatedAt url
           }
         }",
        json!({ "id": id }),
        "issue",
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateIssue {
    title: Option<String>,
    team_id: Option<String>,
    description: Option<String>,
    priority: Option<u8>,
    assignee_id: Option<String>,
    label_ids: Option<Vec<String>>,
}

async fn create_issue(
    State(state): State<AppState>,
    Json(body): Json<CreateIssue>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let (Some(title), Some(team_id)) = (body.title, body.team_id) else {
        return Err(missing("title and teamId"));
    };
    let mut input = json!({ "title": title, "teamId": team_id });
    set(&mut input, "description", body.description);
    set(&mut input, "priority", body.priority);
    set(&mut input, "assigneeId", body.assignee_id);
    set(&mut input, "labelIds", body.label_ids);
    let issue = mutate(
        &state,
        CREATE_ISSUE,
        json!({ "input": input }),
        "issueCreate",
        "issue",
    )
    .await?;
    Ok((StatusCode::CREATED, issue))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateIssue {
    title: Option<String>,
    description: Option<String>,
    state_id: Option<String>,
    priority: Option<u8>,
    assignee_id: Option<String>,
}

async fn update_issue(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<UpdateIssue>,
) -> Result<Json<Value>, Refusal> {
    let mut input = json!({});
    set(&mut input, "title", body.title);
    set(&mut input, "description", body.description);
    set(&mut input, "stateId", body.state_id);
    set(&mut input, "priority", body.priority);
    set(&mut input, "assigneeId", body.assignee_id);
    if input == json!({}) {
        return Err(refuse(
            StatusCode::BAD_REQUEST,
            "At least one field to update is required.",
        ));
    }
    mutate(
        &state,
        "mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) {
           issueUpdate(id: $id, input: $input) {
             success issue { id identifier title state { name } }
           }
         }",
        json!({ "id": id, "input": input }),
        "issueUpdate",
        "issue",
    )
    .await
}

#[derive(Deserialize)]
struct Comment {
    body: Option<String>,
}

async fn add_comment(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(comment): Json<Comment>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let body = comment
        .body
        .filter(|body| !body.is_empty())
        .ok_or_else(|| missing("body"))?;
    let comment = mutate(
        &state,
        "mutation CreateComment($input: CommentCreateInput!) {
           commentCreate(input: $input) {
             success comment { id body createdAt user { name } }
           }
         }",
        json!({ "input": { "issueId": id, "body": body } }),
        "commentCreate",
        "comment",
    )
    .await?;
    Ok((StatusCode::CREATED, comment))
}
