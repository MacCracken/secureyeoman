//! Group chat routes — the channels and messages of every integration in one
//! view (TS `group-chat-routes.ts`). Reading works on the stored messages,
//! sending on the integrations that have an adapter here.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::{group_chat, integrations};
use crate::integrations::message::Message;
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/group-chat/channels", get(list_channels))
        .route(
            "/api/v1/group-chat/channels/{integrationId}/{chatId}/messages",
            get(list_messages).post(send_message),
        )
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChannelQuery {
    platform: Option<String>,
    integration_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/group-chat/channels — most recently active first;
/// `{ channels, total }`.
async fn list_channels(State(state): State<AppState>, Query(q): Query<ChannelQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match group_chat::list_channels(
        pool,
        q.platform.as_deref(),
        q.integration_id.as_deref(),
        page.limit(20),
        page.offset(),
    )
    .await
    {
        Ok((channels, total)) => {
            Json(serde_json::json!({ "channels": channels, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct MessageQuery {
    /// Unix ms: only older messages.
    before: Option<i64>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/group-chat/channels/{integrationId}/{chatId}/messages — newest
/// first; `{ messages, total }`.
async fn list_messages(
    State(state): State<AppState>,
    Path((integration_id, chat_id)): Path<(String, String)>,
    Query(q): Query<MessageQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match group_chat::integration_exists(pool, &integration_id).await {
        Ok(true) => {}
        Ok(false) => {
            return error(
                StatusCode::NOT_FOUND,
                format!("Integration not found: {integration_id}"),
            );
        }
        Err(e) => return internal_error(e),
    }
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    match group_chat::list_messages(
        pool,
        &integration_id,
        &chat_id,
        q.before,
        page.limit(20),
        page.offset(),
    )
    .await
    {
        Ok((messages, total)) => {
            Json(serde_json::json!({ "messages": messages, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct SendRequest {
    #[serde(default)]
    text: String,
}

/// POST /api/v1/group-chat/channels/{integrationId}/{chatId}/messages — send a
/// text to the channel; 201 `{ success, integrationId, chatId, text }`.
async fn send_message(
    State(state): State<AppState>,
    Path((integration_id, chat_id)): Path<(String, String)>,
    Json(body): Json<SendRequest>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let platform = match integrations::get_integration(pool, &integration_id).await {
        Ok(Some(integration)) => integration.platform,
        Ok(None) => {
            return error(
                StatusCode::NOT_FOUND,
                format!("Integration not found: {integration_id}"),
            );
        }
        Err(e) => return internal_error(e),
    };
    let text = body.text.trim();
    let message = Message {
        chat_id: &chat_id,
        text,
        metadata: &serde_json::json!({ "source": "group_chat_dashboard" }),
    };
    match super::integrations::send_message(&state, &platform, Some(&integration_id), &message)
        .await
    {
        Ok(_) => (
            StatusCode::CREATED,
            Json(serde_json::json!({
                "success": true,
                "integrationId": integration_id,
                "chatId": chat_id,
                "text": text,
            })),
        )
            .into_response(),
        Err(refusal) => refusal.into_response(),
    }
}
