//! Todoist proxy routes — Todoist API v1.
//!
//! Credentials: a token from the integration config (`apiToken`) or from
//! `TODOIST_API_KEY`.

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
        .route(
            "/api/v1/integrations/todoist/tasks",
            get(list_tasks).post(create_task),
        )
        .route(
            "/api/v1/integrations/todoist/tasks/{taskId}",
            get(get_task).put(update_task),
        )
        .route(
            "/api/v1/integrations/todoist/tasks/{taskId}/close",
            post(close_task),
        )
        .route("/api/v1/integrations/todoist/projects", get(list_projects))
        // Path parameters go into upstream API paths.
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(account: &Account) -> Result<Upstream, Refusal> {
    let token = account.require(&["apiToken"])?;
    // Todoist has shut down the REST API v2 the TS gateway used.
    Ok(Upstream::at("SY_TODOIST_API_URL", "https://api.todoist.com/api/v1").bearer(token))
}

/// Read one of the account's projects.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    api(account)?
        .get(&["projects"], &[("limit", Some("1"))])
        .await
        .map(drop)
}

/// Add a task with the text, to the project `chat_id`.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    let mut task = json!({ "content": message.text });
    set(&mut task, "project_id", message.place(account, "projectId"));
    created_id(&api(account)?.post(&["tasks"], &task).await?, "/id")
}

async fn todoist(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account(state, "todoist").await?)
}

/// The API for a change.
async fn writable_todoist(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account_for_write(state, "todoist").await?)
}

/// Every item of a list, which Todoist hands out in pages.
async fn list_all(
    todoist: &Upstream,
    path: &[&str],
    query: &[(&str, Option<&str>)],
) -> Result<Json<Value>, Refusal> {
    let mut items = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let mut query = query.to_vec();
        query.extend([("limit", Some("200")), ("cursor", cursor.as_deref())]);
        let mut page = todoist.get(path, &query).await?;
        let Some(Value::Array(results)) = page.get_mut("results").map(Value::take) else {
            return Err(refuse(
                StatusCode::BAD_GATEWAY,
                "Todoist sent a list without results",
            ));
        };
        items.extend(results);
        cursor = page["next_cursor"].as_str().map(String::from);
        if cursor.is_none() {
            return Ok(Json(Value::Array(items)));
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TasksQuery {
    project_id: Option<String>,
    filter: Option<String>,
}

async fn list_tasks(
    State(state): State<AppState>,
    Query(q): Query<TasksQuery>,
) -> Result<Json<Value>, Refusal> {
    let todoist = todoist(&state).await?;
    let filter = q.filter.as_deref().filter(|f| !f.is_empty());
    let path: &[&str] = match filter {
        Some(_) => &["tasks", "filter"],
        None => &["tasks"],
    };
    let query = [("query", filter), ("project_id", q.project_id.as_deref())];
    list_all(&todoist, path, &query).await
}

async fn get_task(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let todoist = todoist(&state).await?;
    todoist.get(&["tasks", &id], &[]).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Task {
    content: Option<String>,
    description: Option<String>,
    due_string: Option<String>,
    priority: Option<u8>,
    /// Only for a new task: Todoist moves tasks another way.
    project_id: Option<String>,
}

impl Task {
    /// Todoist's names for the fields given.
    fn into_body(self) -> Value {
        let mut body = json!({});
        set(&mut body, "content", self.content);
        set(&mut body, "description", self.description);
        set(&mut body, "due_string", self.due_string);
        set(&mut body, "priority", self.priority);
        body
    }
}

async fn create_task(
    State(state): State<AppState>,
    Json(mut task): Json<Task>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    if task.content.as_deref().unwrap_or_default().is_empty() {
        return Err(missing("content"));
    }
    let project_id = task.project_id.take();
    let mut body = task.into_body();
    set(&mut body, "project_id", project_id);
    let created = writable_todoist(&state)
        .await?
        .post(&["tasks"], &body)
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn update_task(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(task): Json<Task>,
) -> Result<Json<Value>, Refusal> {
    let body = task.into_body();
    let todoist = writable_todoist(&state).await?;
    todoist.post(&["tasks", &id], &body).await.map(Json)
}

async fn close_task(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<StatusCode, Refusal> {
    let todoist = writable_todoist(&state).await?;
    todoist.post(&["tasks", &id, "close"], &json!({})).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn list_projects(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let todoist = todoist(&state).await?;
    list_all(&todoist, &["projects"], &[]).await
}
