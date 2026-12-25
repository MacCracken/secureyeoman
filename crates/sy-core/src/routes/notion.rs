//! Notion proxy routes — Notion API.
//!
//! Credentials: an integration token from the integration config (`apiKey`)
//! or from `NOTION_API_KEY`.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Map, Value, json};

use crate::integrations::access::{self, Account};
use crate::integrations::message::{Message, created_id};
use crate::integrations::upstream::{Refusal, Upstream, missing, set};
use crate::state::AppState;

/// The last version whose databases can be queried directly.
const NOTION_VERSION: &str = "2022-06-28";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/integrations/notion/search", post(search))
        .route("/api/v1/integrations/notion/pages", post(create_page))
        .route(
            "/api/v1/integrations/notion/pages/{id}",
            get(get_page).put(update_page),
        )
        .route(
            "/api/v1/integrations/notion/pages/{id}/blocks",
            get(get_page_blocks).post(append_blocks),
        )
        .route(
            "/api/v1/integrations/notion/databases/{id}",
            get(get_database),
        )
        .route(
            "/api/v1/integrations/notion/databases/{id}/query",
            post(query_database),
        )
        // Path parameters go into upstream API paths.
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(account: &Account) -> Result<Upstream, Refusal> {
    let token = account.require(&["apiKey"])?;
    Ok(
        Upstream::at("SY_NOTION_API_URL", "https://api.notion.com/v1")
            .bearer(token)
            .header("notion-version", NOTION_VERSION),
    )
}

/// Ask Notion which bot the token belongs to.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    api(account)?.get(&["users", "me"], &[]).await.map(drop)
}

/// Most characters of a page's title, and of one piece of text in it, which is
/// Notion's limit.
const TITLE_CHARS: usize = 100;
const TEXT_CHARS: usize = 2000;

/// Add a page with the text to the database `chat_id`.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    let database = message
        .place(account, "databaseId")
        .ok_or_else(|| missing("chatId"))?;
    let title: String = message.text.chars().take(TITLE_CHARS).collect();
    let characters: Vec<char> = message.text.chars().collect();
    let pieces: Vec<Value> = characters
        .chunks(TEXT_CHARS)
        .map(|piece| json!({ "text": { "content": piece.iter().collect::<String>() } }))
        .collect();
    let page = json!({
        "parent": { "database_id": database },
        "properties": { "title": { "title": [{ "text": { "content": title } }] } },
        "children": [{
            "object": "block",
            "type": "paragraph",
            "paragraph": { "rich_text": pieces },
        }],
    });
    created_id(&api(account)?.post(&["pages"], &page).await?, "/id")
}

async fn notion(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account(state, "notion").await?)
}

/// The API for a change.
async fn writable_notion(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account_for_write(state, "notion").await?)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Search {
    query: Option<String>,
    /// `page` or `database`.
    filter: Option<String>,
    page_size: Option<u32>,
}

async fn search(
    State(state): State<AppState>,
    Json(search): Json<Search>,
) -> Result<Json<Value>, Refusal> {
    let mut body = json!({});
    set(&mut body, "query", search.query);
    set(
        &mut body,
        "filter",
        search
            .filter
            .map(|kind| json!({ "value": kind, "property": "object" })),
    );
    set(&mut body, "page_size", search.page_size);
    let notion = notion(&state).await?;
    notion.post(&["search"], &body).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreatePage {
    parent_database_id: Option<String>,
    title: Option<String>,
    #[serde(default)]
    properties: Map<String, Value>,
}

async fn create_page(
    State(state): State<AppState>,
    Json(page): Json<CreatePage>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let (Some(database), Some(title)) = (page.parent_database_id, page.title) else {
        return Err(missing("parentDatabaseId, title"));
    };
    // Every database has one title property; `title` is its id whatever it is
    // called.
    let mut properties = json!({ "title": { "title": [{ "text": { "content": title } }] } });
    for (name, value) in page.properties {
        properties[name] = value;
    }
    let body = json!({ "parent": { "database_id": database }, "properties": properties });
    let created = writable_notion(&state)
        .await?
        .post(&["pages"], &body)
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn get_page(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let notion = notion(&state).await?;
    notion.get(&["pages", &id], &[]).await.map(Json)
}

#[derive(Deserialize)]
struct UpdatePage {
    properties: Option<Map<String, Value>>,
}

async fn update_page(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(page): Json<UpdatePage>,
) -> Result<Json<Value>, Refusal> {
    let properties = page.properties.ok_or_else(|| missing("properties"))?;
    let notion = writable_notion(&state).await?;
    notion
        .send(
            Method::PATCH,
            &["pages", &id],
            &[],
            Some(&json!({ "properties": properties })),
        )
        .await
        .map(Json)
}

async fn get_page_blocks(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let notion = notion(&state).await?;
    notion
        .get(&["blocks", &id, "children"], &[])
        .await
        .map(Json)
}

#[derive(Deserialize)]
struct AppendBlocks {
    children: Option<Vec<Value>>,
}

async fn append_blocks(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(blocks): Json<AppendBlocks>,
) -> Result<Json<Value>, Refusal> {
    let children = blocks.children.ok_or_else(|| missing("children"))?;
    let notion = writable_notion(&state).await?;
    notion
        .send(
            Method::PATCH,
            &["blocks", &id, "children"],
            &[],
            Some(&json!({ "children": children })),
        )
        .await
        .map(Json)
}

async fn get_database(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let notion = notion(&state).await?;
    notion.get(&["databases", &id], &[]).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct DatabaseQuery {
    filter: Option<Value>,
    sorts: Option<Vec<Value>>,
    page_size: Option<u32>,
}

async fn query_database(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(query): Json<DatabaseQuery>,
) -> Result<Json<Value>, Refusal> {
    let mut body = json!({});
    set(&mut body, "filter", query.filter);
    set(&mut body, "sorts", query.sorts);
    set(&mut body, "page_size", query.page_size);
    let notion = notion(&state).await?;
    notion
        .post(&["databases", &id, "query"], &body)
        .await
        .map(Json)
}
