//! Twitter proxy routes — X API v2.
//!
//! Credentials: from the integration config `bearerToken` (app-only: search
//! and look-ups) and `oauth2AccessToken` (acts as the account), or from
//! `TWITTER_BEARER_TOKEN`, which is then used for everything. The OAuth 1.0a
//! keys a config may hold need signed requests, which this server cannot make.
//! Media upload is not ported and answers 501.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::integrations::access::{self, AccessMode, Account};
use crate::integrations::message::{Message, created_id};
use crate::integrations::upstream::{Refusal, Upstream, missing, refuse};
use crate::state::AppState;

const TWEET_FIELDS: &str = "author_id,created_at,public_metrics,text";
const AUTHOR_FIELDS: &str = "name,username,profile_image_url";
const PROFILE_FIELDS: &str = "description,public_metrics,profile_image_url,created_at,verified";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/twitter/profile", get(profile))
        .route("/api/v1/twitter/timeline", get(timeline))
        .route("/api/v1/twitter/mentions", get(mentions))
        .route("/api/v1/twitter/search", get(search))
        .route("/api/v1/twitter/tweets/{tweetId}", get(get_tweet))
        .route("/api/v1/twitter/users/{username}", get(get_user))
        .route("/api/v1/twitter/tweets", post(post_tweet))
        .route("/api/v1/twitter/tweets/{tweetId}/like", post(like_tweet))
        .route(
            "/api/v1/twitter/tweets/{tweetId}/retweet",
            post(retweet_tweet).delete(undo_retweet),
        )
        .route("/api/v1/twitter/media/upload", post(media_upload))
        // Path parameters go into upstream API paths.
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(token: &str) -> Upstream {
    Upstream::at("SY_TWITTER_API_URL", "https://api.x.com/2").bearer(token)
}

/// The API for search and look-ups, which take either token.
fn public_api(account: &Account) -> Result<Upstream, Refusal> {
    Ok(api(account.require(&["bearerToken", "oauth2AccessToken"])?))
}

/// The API acting as the account. X refuses app-only tokens there.
fn user_api(account: &Account) -> Result<Upstream, Refusal> {
    account
        .credential(&["oauth2AccessToken"])
        .map(api)
        .ok_or_else(|| {
            refuse(
                StatusCode::BAD_REQUEST,
                "This needs an OAuth 2.0 user access token (oauth2AccessToken) in the Twitter \
                 integration; an app-only bearer token or OAuth 1.0a keys are not enough",
            )
        })
}

/// Look at the account with the credentials it has. An app-only token has no
/// user, so it looks up X's own.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    match user_api(account) {
        Ok(x) => x.get(&["users", "me"], &[]).await,
        Err(_) => {
            public_api(account)?
                .get(&["users", "by", "username", "X"], &[])
                .await
        }
    }
    .map(drop)
}

/// Post the text, as a reply to the tweet `chat_id` if there is one.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    let mut tweet = json!({ "text": message.text });
    if !message.chat_id.is_empty() {
        tweet["reply"] = json!({ "in_reply_to_tweet_id": message.chat_id });
    }
    let posted = user_api(account)?.post(&["tweets"], &tweet).await?;
    created_id(&data(posted)?, "/id")
}

async fn self_id(x: &Upstream) -> Result<String, Refusal> {
    let me = data(x.get(&["users", "me"], &[]).await?)?;
    me["id"].as_str().map(String::from).ok_or_else(|| {
        refuse(
            StatusCode::BAD_GATEWAY,
            "X did not say which user the token belongs to",
        )
    })
}

/// The `data` of an X answer, as the TS routes returned single objects. X
/// reports a user or tweet that does not exist as a 200 with only `errors`.
fn data(mut answer: Value) -> Result<Value, Refusal> {
    match answer.get_mut("data").map(Value::take) {
        Some(data) if !data.is_null() => Ok(data),
        _ => Err(refuse(
            StatusCode::BAD_GATEWAY,
            answer["errors"][0]["detail"]
                .as_str()
                .unwrap_or("X sent an answer without data"),
        )),
    }
}

async fn profile(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let account = access::account(&state, "twitter").await?;
    let me = user_api(&account)?
        .get(&["users", "me"], &[("user.fields", Some(PROFILE_FIELDS))])
        .await?;
    Ok(Json(account.describe(data(me)?)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TimelineQuery {
    max_results: Option<u32>,
    since_id: Option<String>,
}

/// The home timeline: the tweets of the accounts this one follows.
async fn timeline(
    State(state): State<AppState>,
    Query(q): Query<TimelineQuery>,
) -> Result<Json<Value>, Refusal> {
    let x = user_api(&access::account(&state, "twitter").await?)?;
    let id = self_id(&x).await?;
    let max = q.max_results.unwrap_or(20).clamp(1, 100).to_string();
    let query = [
        ("tweet.fields", Some(TWEET_FIELDS)),
        ("expansions", Some("author_id")),
        ("user.fields", Some(AUTHOR_FIELDS)),
        ("max_results", Some(max.as_str())),
    ];
    let mut tweets = x
        .get(
            &["users", &id, "timelines", "reverse_chronological"],
            &query,
        )
        .await?;
    if let Some(tweets) = tweets.as_object_mut() {
        tweets.insert("selfId".into(), id.into());
    }
    Ok(Json(tweets))
}

async fn mentions(
    State(state): State<AppState>,
    Query(q): Query<TimelineQuery>,
) -> Result<Json<Value>, Refusal> {
    let x = user_api(&access::account(&state, "twitter").await?)?;
    let id = self_id(&x).await?;
    let max = q.max_results.unwrap_or(10).clamp(5, 100).to_string();
    let query = [
        ("tweet.fields", Some(TWEET_FIELDS)),
        ("expansions", Some("author_id")),
        ("user.fields", Some(AUTHOR_FIELDS)),
        ("max_results", Some(max.as_str())),
        ("since_id", q.since_id.as_deref()),
    ];
    x.get(&["users", &id, "mentions"], &query).await.map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SearchQuery {
    q: Option<String>,
    max_results: Option<u32>,
    next_token: Option<String>,
}

async fn search(
    State(state): State<AppState>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<Value>, Refusal> {
    let text = q.q.filter(|q| !q.is_empty()).ok_or_else(|| {
        refuse(
            StatusCode::BAD_REQUEST,
            "Query parameter \"q\" is required.",
        )
    })?;
    let max = q.max_results.unwrap_or(10).clamp(10, 100).to_string();
    let query = [
        ("query", Some(text.as_str())),
        (
            "tweet.fields",
            Some("author_id,created_at,public_metrics,text,lang"),
        ),
        ("expansions", Some("author_id")),
        ("user.fields", Some(AUTHOR_FIELDS)),
        ("max_results", Some(max.as_str())),
        ("next_token", q.next_token.as_deref()),
    ];
    public_api(&access::account(&state, "twitter").await?)?
        .get(&["tweets", "search", "recent"], &query)
        .await
        .map(Json)
}

async fn get_tweet(
    State(state): State<AppState>,
    Path(tweet_id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let query = [
        (
            "tweet.fields",
            Some("author_id,created_at,public_metrics,text,entities,referenced_tweets"),
        ),
        ("expansions", Some("author_id,referenced_tweets.id")),
        ("user.fields", Some(AUTHOR_FIELDS)),
    ];
    public_api(&access::account(&state, "twitter").await?)?
        .get(&["tweets", &tweet_id], &query)
        .await
        .map(Json)
}

async fn get_user(
    State(state): State<AppState>,
    Path(username): Path<String>,
) -> Result<Json<Value>, Refusal> {
    public_api(&access::account(&state, "twitter").await?)?
        .get(
            &["users", "by", "username", &username],
            &[("user.fields", Some(PROFILE_FIELDS))],
        )
        .await
        .and_then(data)
        .map(Json)
}

// ── Writes: as the account, in `auto` mode ───────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tweet {
    text: Option<String>,
    reply_to_tweet_id: Option<String>,
    quote_tweet_id: Option<String>,
    media_ids: Option<Vec<String>>,
}

async fn post_tweet(
    State(state): State<AppState>,
    Json(tweet): Json<Tweet>,
) -> Result<Response, Refusal> {
    let account = access::account(&state, "twitter").await?;
    let text = match account.mode {
        AccessMode::Suggest => {
            return Err(refuse(
                StatusCode::FORBIDDEN,
                "Twitter mode is 'suggest' — posting tweets is not permitted. The personality may \
                 only read.",
            ));
        }
        AccessMode::Draft => {
            return Ok(Json(json!({
                "draftMode": true,
                "preview": {
                    "text": tweet.text,
                    "replyToTweetId": tweet.reply_to_tweet_id,
                    "quoteTweetId": tweet.quote_tweet_id,
                    "mediaIds": tweet.media_ids,
                },
                "message": "Draft mode active — tweet NOT posted. Show this preview to the user and \
                            ask for confirmation before posting.",
            }))
            .into_response());
        }
        AccessMode::Auto => tweet.text.ok_or_else(|| missing("text"))?,
    };
    let mut body = json!({ "text": text });
    if let Some(id) = tweet.reply_to_tweet_id {
        body["reply"] = json!({ "in_reply_to_tweet_id": id });
    }
    if let Some(id) = tweet.quote_tweet_id {
        body["quote_tweet_id"] = id.into();
    }
    if let Some(ids) = tweet.media_ids.filter(|ids| !ids.is_empty()) {
        body["media"] = json!({ "media_ids": ids });
    }
    let posted = user_api(&account)?.post(&["tweets"], &body).await?;
    Ok((StatusCode::CREATED, Json(data(posted)?)).into_response())
}

/// The API for a write that only `auto` may make, `what` naming it.
async fn auto_api(state: &AppState, what: &str) -> Result<Upstream, Refusal> {
    let account = access::account(state, "twitter").await?;
    if account.mode != AccessMode::Auto {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            format!(
                "Twitter mode is '{}' — {what} requires 'auto' mode.",
                account.mode.as_str()
            ),
        ));
    }
    user_api(&account)
}

async fn like_tweet(
    State(state): State<AppState>,
    Path(tweet_id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let x = auto_api(&state, "liking tweets").await?;
    let id = self_id(&x).await?;
    x.post(&["users", &id, "likes"], &json!({ "tweet_id": tweet_id }))
        .await
        .and_then(data)
        .map(Json)
}

async fn retweet_tweet(
    State(state): State<AppState>,
    Path(tweet_id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let x = auto_api(&state, "retweeting").await?;
    let id = self_id(&x).await?;
    x.post(
        &["users", &id, "retweets"],
        &json!({ "tweet_id": tweet_id }),
    )
    .await
    .and_then(data)
    .map(Json)
}

async fn undo_retweet(
    State(state): State<AppState>,
    Path(tweet_id): Path<String>,
) -> Result<Json<Value>, Refusal> {
    let x = auto_api(&state, "undoing a retweet").await?;
    let id = self_id(&x).await?;
    x.send(
        Method::DELETE,
        &["users", &id, "retweets", &tweet_id],
        &[],
        None,
    )
    .await
    .and_then(data)
    .map(Json)
}

async fn media_upload() -> Refusal {
    refuse(
        StatusCode::NOT_IMPLEMENTED,
        "Uploading media to X is not implemented in this server",
    )
}
