//! Google Calendar proxy routes — Calendar API v3.
//!
//! Credentials: an OAuth access token from the integration config
//! (`accessToken`) or from `GOOGLE_CALENDAR_OAUTH_TOKEN`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use reqwest::Method;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::integrations::access::{self, Account};
use crate::integrations::message::{Message, created_id};
use crate::integrations::upstream::{Refusal, Upstream, missing, set};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/integrations/googlecalendar/calendars",
            get(list_calendars),
        )
        .route(
            "/api/v1/integrations/googlecalendar/events",
            get(list_events).post(create_event),
        )
        .route(
            "/api/v1/integrations/googlecalendar/events/quick",
            post(quick_add),
        )
        .route(
            "/api/v1/integrations/googlecalendar/events/{eventId}",
            get(get_event).put(update_event).delete(delete_event),
        )
        .route(
            "/api/v1/integrations/googlecalendar/freebusy",
            post(freebusy),
        )
        // Path parameters go into upstream API paths.
        .route_layer(axum::middleware::from_fn(
            crate::net::reject_unsafe_path_params,
        ))
}

fn api(account: &Account) -> Result<Upstream, Refusal> {
    let token = account.require(&["accessToken"])?;
    Ok(Upstream::at("SY_GCAL_API_URL", "https://www.googleapis.com/calendar/v3").bearer(token))
}

/// Read one entry of the account's calendar list.
pub(crate) async fn check(account: &Account) -> Result<(), Refusal> {
    api(account)?
        .get(
            &["users", "me", "calendarList"],
            &[("maxResults", Some("1"))],
        )
        .await
        .map(drop)
}

/// Have Google make an event of the text, in the calendar `chat_id`.
pub(crate) async fn send(account: &Account, message: &Message<'_>) -> Result<String, Refusal> {
    let calendar = message.place(account, "calendarId").unwrap_or("primary");
    let created = quick_event(&api(account)?, calendar, message.text).await?;
    created_id(&created, "/id")
}

/// Google takes the text as a query parameter of a POST without a body.
async fn quick_event(google: &Upstream, calendar: &str, text: &str) -> Result<Value, Refusal> {
    google
        .send(
            Method::POST,
            &["calendars", calendar, "events", "quickAdd"],
            &[("text", Some(text))],
            None,
        )
        .await
}

async fn calendar(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account(state, "googlecalendar").await?)
}

/// The API for a change.
async fn writable_calendar(state: &AppState) -> Result<Upstream, Refusal> {
    api(&access::account_for_write(state, "googlecalendar").await?)
}

async fn list_calendars(State(state): State<AppState>) -> Result<Json<Value>, Refusal> {
    let google = calendar(&state).await?;
    google
        .get(&["users", "me", "calendarList"], &[])
        .await
        .map(Json)
}

/// The calendar an event is in when the request names none.
fn primary() -> String {
    "primary".to_string()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventsQuery {
    #[serde(default = "primary")]
    calendar_id: String,
    time_min: Option<String>,
    time_max: Option<String>,
    max_results: Option<String>,
    q: Option<String>,
}

async fn list_events(
    State(state): State<AppState>,
    Query(q): Query<EventsQuery>,
) -> Result<Json<Value>, Refusal> {
    let query = [
        ("timeMin", q.time_min.as_deref()),
        ("timeMax", q.time_max.as_deref()),
        ("maxResults", Some(q.max_results.as_deref().unwrap_or("10"))),
        ("q", q.q.as_deref()),
        // Single occurrences in order, which Google only sorts together.
        ("singleEvents", Some("true")),
        ("orderBy", Some("startTime")),
    ];
    let google = calendar(&state).await?;
    google
        .get(&["calendars", &q.calendar_id, "events"], &query)
        .await
        .map(Json)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EventQuery {
    #[serde(default = "primary")]
    calendar_id: String,
}

async fn get_event(
    State(state): State<AppState>,
    Path(event_id): Path<String>,
    Query(q): Query<EventQuery>,
) -> Result<Json<Value>, Refusal> {
    let google = calendar(&state).await?;
    google
        .get(&["calendars", &q.calendar_id, "events", &event_id], &[])
        .await
        .map(Json)
}

/// When an event starts or ends.
#[derive(Deserialize)]
#[serde(untagged)]
enum Time {
    /// An ISO 8601 date and time, as the MCP tools send it.
    DateTime(String),
    /// Google's own `{dateTime | date, timeZone}`.
    Google(serde_json::Map<String, Value>),
}

impl From<Time> for Value {
    fn from(time: Time) -> Self {
        match time {
            Time::DateTime(at) => json!({ "dateTime": at }),
            Time::Google(time) => Value::Object(time),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Event {
    #[serde(default = "primary")]
    calendar_id: String,
    summary: Option<String>,
    start: Option<Time>,
    end: Option<Time>,
    description: Option<String>,
    location: Option<String>,
}

impl Event {
    /// The calendar and Google's event resource with the fields given.
    fn into_resource(self) -> (String, Value) {
        let mut event = json!({});
        set(&mut event, "summary", self.summary);
        set(&mut event, "start", self.start);
        set(&mut event, "end", self.end);
        set(&mut event, "description", self.description);
        set(&mut event, "location", self.location);
        (self.calendar_id, event)
    }
}

async fn create_event(
    State(state): State<AppState>,
    Json(event): Json<Event>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    if event.summary.is_none() || event.start.is_none() || event.end.is_none() {
        return Err(missing("summary, start and end"));
    }
    let (calendar_id, event) = event.into_resource();
    let google = writable_calendar(&state).await?;
    let created = google
        .post(&["calendars", &calendar_id, "events"], &event)
        .await?;
    Ok((StatusCode::CREATED, Json(created)))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuickAdd {
    text: Option<String>,
    #[serde(default = "primary")]
    calendar_id: String,
}

async fn quick_add(
    State(state): State<AppState>,
    Json(body): Json<QuickAdd>,
) -> Result<(StatusCode, Json<Value>), Refusal> {
    let text = body
        .text
        .filter(|text| !text.is_empty())
        .ok_or_else(|| missing("text"))?;
    let google = writable_calendar(&state).await?;
    let created = quick_event(&google, &body.calendar_id, &text).await?;
    Ok((StatusCode::CREATED, Json(created)))
}

/// Change only the fields given: Google's `PATCH`, where its `PUT` would
/// clear the rest.
async fn update_event(
    State(state): State<AppState>,
    Path(event_id): Path<String>,
    Json(event): Json<Event>,
) -> Result<Json<Value>, Refusal> {
    let (calendar_id, event) = event.into_resource();
    let google = writable_calendar(&state).await?;
    google
        .send(
            Method::PATCH,
            &["calendars", &calendar_id, "events", &event_id],
            &[],
            Some(&event),
        )
        .await
        .map(Json)
}

async fn delete_event(
    State(state): State<AppState>,
    Path(event_id): Path<String>,
    Query(q): Query<EventQuery>,
) -> Result<StatusCode, Refusal> {
    let google = writable_calendar(&state).await?;
    google
        .send(
            Method::DELETE,
            &["calendars", &q.calendar_id, "events", &event_id],
            &[],
            None,
        )
        .await?;
    Ok(StatusCode::NO_CONTENT)
}

/// Google's `freeBusy` query: `{timeMin, timeMax, items: [{id}]}`.
async fn freebusy(
    State(state): State<AppState>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, Refusal> {
    let google = calendar(&state).await?;
    google.post(&["freeBusy"], &body).await.map(Json)
}
