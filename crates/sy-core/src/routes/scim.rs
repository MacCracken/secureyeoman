//! SCIM routes — SCIM v2 provisioning (RFC 7644): users, groups and discovery
//! (TS `scim-routes.ts` / `scim.ts`). Lists filter with `attribute eq "value"`
//! and PATCH takes the add, replace and remove operations that identity
//! providers send.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value};
use sqlx::PgPool;

use crate::db::scim::{self, Filter, ScimGroup, ScimUser};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        // Discovery
        .route("/api/v1/scim/v2", get(service_provider_config))
        .route(
            "/api/v1/scim/v2/ServiceProviderConfig",
            get(service_provider_config),
        )
        .route("/api/v1/scim/v2/ResourceTypes", get(resource_types))
        .route("/api/v1/scim/v2/Schemas", get(schemas))
        .route("/api/v1/scim/v2/Users", get(list_users).post(create_user))
        .route(
            "/api/v1/scim/v2/Users/{id}",
            get(get_user)
                .put(replace_user)
                .patch(patch_user)
                .delete(delete_user),
        )
        .route(
            "/api/v1/scim/v2/Groups",
            get(list_groups).post(create_group),
        )
        .route(
            "/api/v1/scim/v2/Groups/{id}",
            get(get_group)
                .put(replace_group)
                .patch(patch_group)
                .delete(delete_group),
        )
}

// ── Errors ───────────────────────────────────────────────────────────────

/// A SCIM error response (RFC 7644 section 3.12).
#[derive(Debug)]
struct ScimError {
    status: StatusCode,
    /// The `scimType` keyword of a 400 or 409.
    kind: Option<&'static str>,
    detail: String,
}

impl ScimError {
    fn new(status: StatusCode, detail: impl Into<String>) -> Self {
        Self {
            status,
            kind: None,
            detail: detail.into(),
        }
    }

    fn bad_request(kind: &'static str, detail: impl Into<String>) -> Self {
        Self {
            kind: Some(kind),
            ..Self::new(StatusCode::BAD_REQUEST, detail)
        }
    }

    fn not_found(resource: &str) -> Self {
        Self::new(StatusCode::NOT_FOUND, format!("{resource} not found"))
    }

    /// A failed write: a name that is taken is a conflict.
    fn write(resource: &str, e: sqlx::Error) -> Self {
        match &e {
            sqlx::Error::Database(db) if db.is_unique_violation() => Self {
                kind: Some("uniqueness"),
                ..Self::new(StatusCode::CONFLICT, format!("{resource} already exists"))
            },
            _ => e.into(),
        }
    }
}

impl From<sqlx::Error> for ScimError {
    fn from(e: sqlx::Error) -> Self {
        tracing::error!(error = %e, "SCIM query failed");
        Self::new(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
    }
}

impl IntoResponse for ScimError {
    fn into_response(self) -> Response {
        let mut body = serde_json::json!({
            "schemas": ["urn:ietf:params:scim:api:messages:2.0:Error"],
            "detail": self.detail,
            "status": self.status.as_u16(),
        });
        if let Some(kind) = self.kind {
            body["scimType"] = kind.into();
        }
        (self.status, Json(body)).into_response()
    }
}

type ScimResult = Result<Response, ScimError>;

fn db(state: &AppState) -> Result<&PgPool, ScimError> {
    state
        .db()
        .ok_or_else(|| ScimError::new(StatusCode::SERVICE_UNAVAILABLE, "Database not available"))
}

// ── Discovery ─────────────────────────────────────────────────────────────────

/// SCIM v2 Service Provider Configuration (RFC 7643 Section 5).
async fn service_provider_config() -> impl IntoResponse {
    Json(serde_json::json!({
        "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
        "documentationUri": "https://secureyeoman.com/docs/scim",
        "patch": {"supported": true},
        "bulk": {"supported": false, "maxOperations": 0, "maxPayloadSize": 0},
        "filter": {"supported": true, "maxResults": 200},
        "changePassword": {"supported": false},
        "sort": {"supported": false},
        "etag": {"supported": false},
        "authenticationSchemes": [
            {
                "type": "oauthbearertoken",
                "name": "OAuth Bearer Token",
                "description": "Authentication via OAuth 2.0 Bearer Token",
                "specUri": "https://tools.ietf.org/html/rfc6750",
                "primary": true,
            }
        ],
    }))
}

async fn resource_types() -> impl IntoResponse {
    Json(serde_json::json!({
        "schemas": ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
        "totalResults": 2,
        "Resources": [
            {
                "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
                "id": "User",
                "name": "User",
                "endpoint": "/Users",
                "schema": "urn:ietf:params:scim:schemas:core:2.0:User",
            },
            {
                "schemas": ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"],
                "id": "Group",
                "name": "Group",
                "endpoint": "/Groups",
                "schema": "urn:ietf:params:scim:schemas:core:2.0:Group",
            },
        ]
    }))
}

async fn schemas() -> impl IntoResponse {
    Json(serde_json::json!({
        "schemas": ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
        "totalResults": 2,
        "Resources": [
            {
                "id": "urn:ietf:params:scim:schemas:core:2.0:User",
                "name": "User",
                "description": "User Account",
                "attributes": [
                    {"name": "userName", "type": "string", "required": true},
                    {"name": "displayName", "type": "string", "required": false},
                    {"name": "active", "type": "boolean", "required": false},
                    {"name": "emails", "type": "complex", "multiValued": true, "required": false},
                ]
            },
            {
                "id": "urn:ietf:params:scim:schemas:core:2.0:Group",
                "name": "Group",
                "description": "Group",
                "attributes": [
                    {"name": "displayName", "type": "string", "required": true},
                    {"name": "members", "type": "complex", "multiValued": true, "required": false},
                ]
            },
        ]
    }))
}

// ── Lists ────────────────────────────────────────────────────────────────

/// The most resources one page holds, as ServiceProviderConfig says.
const MAX_RESULTS: i64 = 200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ListQuery {
    filter: Option<String>,
    start_index: Option<i64>,
    count: Option<i64>,
}

impl ListQuery {
    fn start(&self) -> i64 {
        self.start_index.unwrap_or(1).max(1)
    }

    /// The page size; `count=0` asks for the total alone.
    fn count(&self) -> i64 {
        self.count.unwrap_or(100).clamp(0, MAX_RESULTS)
    }

    /// The filter over one of `attributes`, or an `invalidFilter` error. A
    /// filter must never be dropped: the identity provider would take the
    /// whole list for its answer.
    fn filter(&self, attributes: &[&str]) -> Result<Option<Filter>, ScimError> {
        let Some(text) = self.filter.as_deref().map(str::trim) else {
            return Ok(None);
        };
        let filter = parse_filter(text).filter(|f| {
            attributes
                .iter()
                .any(|a| a.eq_ignore_ascii_case(&f.attribute))
        });
        match filter {
            Some(filter) => Ok(Some(filter)),
            None => Err(ScimError::bad_request(
                "invalidFilter",
                format!(
                    "Only `attribute eq \"value\"` filters over {} are supported",
                    attributes.join(", ")
                ),
            )),
        }
    }
}

/// The attribute that `name` means, in lower case. The core schema's URN may
/// stand in front of it (RFC 7644 section 3.10); an extension's is kept, so
/// that its attributes are not taken for core ones.
fn attribute_name(name: &str) -> String {
    let name = name.to_ascii_lowercase();
    ["user:", "group:"]
        .iter()
        .find_map(|resource| {
            name.strip_prefix("urn:ietf:params:scim:schemas:core:2.0:")?
                .strip_prefix(resource)
        })
        .map(str::to_string)
        .unwrap_or(name)
}

/// `attribute eq "value"`, where a boolean may stand without quotes.
fn parse_filter(text: &str) -> Option<Filter> {
    let (attribute, rest) = text.split_once(char::is_whitespace)?;
    let (op, value) = rest.trim_start().split_once(char::is_whitespace)?;
    if !op.eq_ignore_ascii_case("eq") {
        return None;
    }
    let value = match serde_json::from_str(value.trim()).ok()? {
        Value::String(s) => s,
        Value::Bool(b) => b.to_string(),
        _ => return None,
    };
    let attribute = match attribute_name(attribute) {
        name if name == "emails" || name == "emails.value" => "email".to_string(),
        name => name,
    };
    Some(Filter { attribute, value })
}

fn list_response(resources: Vec<Value>, total: i64, query: &ListQuery) -> Response {
    Json(serde_json::json!({
        "schemas": ["urn:ietf:params:scim:api:messages:2.0:ListResponse"],
        "totalResults": total,
        "startIndex": query.start(),
        "itemsPerPage": resources.len(),
        "Resources": resources,
    }))
    .into_response()
}

fn meta(resource: &str, id: &str, created_at: i64, updated_at: i64) -> Value {
    let iso = |ms| {
        chrono::DateTime::from_timestamp_millis(ms)
            .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
    };
    serde_json::json!({
        "resourceType": resource,
        "created": iso(created_at),
        "lastModified": iso(updated_at),
        "location": format!("/api/v1/scim/v2/{resource}s/{id}"),
    })
}

// ── Attribute values ─────────────────────────────────────────────────────

fn invalid_value(attribute: &str, expected: &str) -> ScimError {
    ScimError::bad_request("invalidValue", format!("{attribute} must be {expected}"))
}

fn required_text(attribute: &str, value: &Value) -> Result<String, ScimError> {
    match value.as_str().map(str::trim) {
        Some(s) if !s.is_empty() => Ok(s.to_string()),
        _ => Err(invalid_value(attribute, "a non-empty string")),
    }
}

/// `null` and a blank string clear an optional attribute.
fn optional_text(attribute: &str, value: &Value) -> Result<Option<String>, ScimError> {
    match value {
        Value::Null => Ok(None),
        Value::String(s) => Ok(Some(s.trim().to_string()).filter(|s| !s.is_empty())),
        _ => Err(invalid_value(attribute, "a string")),
    }
}

/// Azure AD sends booleans as "True" and "False".
fn boolean(attribute: &str, value: &Value) -> Result<bool, ScimError> {
    match value {
        Value::Bool(b) => Ok(*b),
        Value::String(s) if s.eq_ignore_ascii_case("true") => Ok(true),
        Value::String(s) if s.eq_ignore_ascii_case("false") => Ok(false),
        _ => Err(invalid_value(attribute, "a boolean")),
    }
}

/// The values of a multi-valued attribute: `[{ "value": x }]`, `["x"]`, or a
/// single one of either.
fn values(attribute: &str, value: &Value) -> Result<Vec<String>, ScimError> {
    let items = match value {
        Value::Null => &[],
        Value::Array(items) => items.as_slice(),
        single => std::slice::from_ref(single),
    };
    let mut out: Vec<String> = Vec::new();
    for item in items {
        match item.get("value").unwrap_or(item).as_str() {
            Some(v) if !v.is_empty() => {
                if !out.iter().any(|seen| seen == v) {
                    out.push(v.to_string());
                }
            }
            _ => return Err(invalid_value(attribute, "a list of { value }")),
        }
    }
    Ok(out)
}

/// One email address is kept per user: the primary one, else the first.
fn primary_email(value: &Value) -> Result<Option<String>, ScimError> {
    let primary = value
        .as_array()
        .and_then(|items| items.iter().find(|e| e["primary"] == true));
    Ok(values("emails", primary.unwrap_or(value))?
        .into_iter()
        .next())
}

// ── PATCH ────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct PatchBody {
    #[serde(rename = "Operations", default)]
    operations: Vec<PatchOp>,
}

#[derive(Deserialize)]
struct PatchOp {
    op: String,
    path: Option<String>,
    #[serde(default)]
    value: Value,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Op {
    Add,
    Replace,
    Remove,
}

/// A resource whose attributes a request can write. Attribute names compare
/// without case; ones this server does not store are ignored, and the
/// response shows what is stored.
trait Attributes {
    fn apply(&mut self, op: Op, attribute: &str, value: &Value) -> Result<(), ScimError>;

    /// The attributes of a POST or PUT body.
    fn set_all(&mut self, body: &Map<String, Value>) -> Result<(), ScimError> {
        body.iter()
            .try_for_each(|(name, value)| self.apply(Op::Replace, name, value))
    }

    fn patch(&mut self, body: &PatchBody) -> Result<(), ScimError> {
        if body.operations.is_empty() {
            return Err(ScimError::bad_request(
                "invalidSyntax",
                "Operations must not be empty",
            ));
        }
        for PatchOp { op, path, value } in &body.operations {
            let op = match op.to_ascii_lowercase().as_str() {
                "add" => Op::Add,
                "replace" => Op::Replace,
                "remove" => Op::Remove,
                _ => {
                    return Err(ScimError::bad_request(
                        "invalidSyntax",
                        "op must be one of: add, replace, remove",
                    ));
                }
            };
            match (path.as_deref().map(str::trim), value) {
                (Some(path), value) if !path.is_empty() => self.apply(op, path, value)?,
                (_, Value::Object(attributes)) if op != Op::Remove => {
                    for (name, value) in attributes {
                        self.apply(op, name, value)?;
                    }
                }
                _ => return Err(ScimError::bad_request("noTarget", "path is required")),
            }
        }
        Ok(())
    }
}

fn invalid_path(path: &str) -> ScimError {
    ScimError::bad_request("invalidPath", format!("Unsupported path: {path}"))
}

/// The attribute that a path names, and its filter if it has one:
/// `members[value eq "u1"]`.
fn split_path(path: &str) -> Result<(String, Option<Filter>), ScimError> {
    let Some((attribute, filter)) = path.split_once('[') else {
        return Ok((attribute_name(path), None));
    };
    let selected = filter
        .split_once(']')
        .and_then(|(filter, _)| parse_filter(filter))
        .ok_or_else(|| invalid_path(path))?;
    Ok((attribute_name(attribute), Some(selected)))
}

/// Add to, replace or remove from the stored values of `attribute`. A filter
/// only selects one value to remove.
fn apply_list(
    list: &mut Vec<String>,
    op: Op,
    attribute: &str,
    selected: Option<Filter>,
    value: &Value,
) -> Result<(), ScimError> {
    if let Some(filter) = selected {
        if op != Op::Remove || filter.attribute != "value" {
            return Err(invalid_path(&format!(
                "{attribute}[{} ...]",
                filter.attribute
            )));
        }
        list.retain(|v| *v != filter.value);
        return Ok(());
    }
    let given = values(attribute, value)?;
    match op {
        Op::Replace => *list = given,
        Op::Add => {
            for v in given {
                if !list.contains(&v) {
                    list.push(v);
                }
            }
        }
        // Without a value, the whole attribute goes (RFC 7644 section 3.5.2.2).
        Op::Remove if value.is_null() => list.clear(),
        Op::Remove => list.retain(|v| !given.contains(v)),
    }
    Ok(())
}

impl Attributes for ScimUser {
    fn apply(&mut self, op: Op, path: &str, value: &Value) -> Result<(), ScimError> {
        let (attribute, selected) = split_path(path)?;
        let value = if op == Op::Remove && attribute != "roles" {
            &Value::Null
        } else {
            value
        };
        match attribute.as_str() {
            "username" => self.user_name = required_text("userName", value)?,
            "displayname" => self.display_name = optional_text("displayName", value)?,
            "externalid" => self.external_id = optional_text("externalId", value)?,
            "active" => self.active = boolean("active", value)?,
            "emails" | "emails.value" => self.email = primary_email(value)?,
            "roles" => apply_list(&mut self.roles, op, "roles", selected, value)?,
            _ => {}
        }
        Ok(())
    }
}

impl Attributes for ScimGroup {
    fn apply(&mut self, op: Op, path: &str, value: &Value) -> Result<(), ScimError> {
        let (attribute, selected) = split_path(path)?;
        match attribute.as_str() {
            "displayname" if op == Op::Remove => {
                return Err(invalid_value("displayName", "a non-empty string"));
            }
            "displayname" => self.display_name = required_text("displayName", value)?,
            "externalid" if op == Op::Remove => self.external_id = None,
            "externalid" => self.external_id = optional_text("externalId", value)?,
            "members" => apply_list(&mut self.members, op, "members", selected, value)?,
            _ => {}
        }
        Ok(())
    }
}

// ── Users ────────────────────────────────────────────────────────────────

const USER_FILTERS: &[&str] = &[
    "id",
    "userName",
    "externalId",
    "displayName",
    "email",
    "active",
];

fn user_json(user: &ScimUser) -> Value {
    let mut out = serde_json::json!({
        "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
        "id": user.id,
        "userName": user.user_name,
        "active": user.active,
        "meta": meta("User", &user.id, user.created_at, user.updated_at),
    });
    if let Some(id) = &user.external_id {
        out["externalId"] = id.as_str().into();
    }
    if let Some(name) = &user.display_name {
        out["displayName"] = name.as_str().into();
    }
    if let Some(email) = &user.email {
        out["emails"] = serde_json::json!([{ "value": email, "primary": true }]);
    }
    if !user.roles.is_empty() {
        out["roles"] = serde_json::json!(user.roles);
    }
    out
}

async fn list_users(State(state): State<AppState>, Query(q): Query<ListQuery>) -> ScimResult {
    let filter = q.filter(USER_FILTERS)?;
    let pool = db(&state)?;
    let (users, total) = scim::list_users(pool, filter.as_ref(), q.count(), q.start() - 1).await?;
    Ok(list_response(
        users.iter().map(user_json).collect(),
        total,
        &q,
    ))
}

async fn create_user(
    State(state): State<AppState>,
    Json(body): Json<Map<String, Value>>,
) -> ScimResult {
    let mut user = ScimUser {
        active: true,
        ..Default::default()
    };
    user.set_all(&body)?;
    if user.user_name.is_empty() {
        return Err(ScimError::bad_request(
            "invalidValue",
            "userName is required",
        ));
    }
    let stored = scim::insert_user(db(&state)?, &user)
        .await
        .map_err(|e| ScimError::write("User", e))?;
    Ok((StatusCode::CREATED, Json(user_json(&stored))).into_response())
}

async fn get_user(State(state): State<AppState>, Path(id): Path<String>) -> ScimResult {
    match scim::get_user(db(&state)?, &id).await? {
        Some(user) => Ok(Json(user_json(&user)).into_response()),
        None => Err(ScimError::not_found("User")),
    }
}

/// Change a user under a row lock, so concurrent changes do not undo each
/// other, and answer with what is stored.
async fn change_user(
    state: &AppState,
    id: &str,
    change: impl FnOnce(&mut ScimUser) -> Result<(), ScimError>,
) -> ScimResult {
    let mut tx = db(state)?.begin().await?;
    let mut user = scim::lock_user(&mut tx, id)
        .await?
        .ok_or_else(|| ScimError::not_found("User"))?;
    change(&mut user)?;
    let stored = scim::update_user(&mut tx, &user)
        .await
        .map_err(|e| ScimError::write("User", e))?;
    tx.commit().await?;
    Ok(Json(user_json(&stored)).into_response())
}

/// PUT /api/v1/scim/v2/Users/{id} — attributes left out keep their value, as
/// in TS (RFC 7644 section 3.5.1 lets the server decide).
async fn replace_user(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Map<String, Value>>,
) -> ScimResult {
    change_user(&state, &id, |user| user.set_all(&body)).await
}

async fn patch_user(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<PatchBody>,
) -> ScimResult {
    change_user(&state, &id, |user| user.patch(&body)).await
}

/// DELETE /api/v1/scim/v2/Users/{id} — the user becomes inactive; the record
/// stays.
async fn delete_user(State(state): State<AppState>, Path(id): Path<String>) -> ScimResult {
    if !scim::deactivate_user(db(&state)?, &id).await? {
        return Err(ScimError::not_found("User"));
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

// ── Groups ───────────────────────────────────────────────────────────────

const GROUP_FILTERS: &[&str] = &["id", "displayName", "externalId"];

fn group_json(group: &ScimGroup) -> Value {
    let members: Vec<Value> = group
        .members
        .iter()
        .map(|id| serde_json::json!({ "value": id }))
        .collect();
    let mut out = serde_json::json!({
        "schemas": ["urn:ietf:params:scim:schemas:core:2.0:Group"],
        "id": group.id,
        "displayName": group.display_name,
        "members": members,
        "meta": meta("Group", &group.id, group.created_at, group.updated_at),
    });
    if let Some(id) = &group.external_id {
        out["externalId"] = id.as_str().into();
    }
    out
}

async fn list_groups(State(state): State<AppState>, Query(q): Query<ListQuery>) -> ScimResult {
    let filter = q.filter(GROUP_FILTERS)?;
    let pool = db(&state)?;
    let (groups, total) =
        scim::list_groups(pool, filter.as_ref(), q.count(), q.start() - 1).await?;
    Ok(list_response(
        groups.iter().map(group_json).collect(),
        total,
        &q,
    ))
}

async fn create_group(
    State(state): State<AppState>,
    Json(body): Json<Map<String, Value>>,
) -> ScimResult {
    let mut group = ScimGroup::default();
    group.set_all(&body)?;
    if group.display_name.is_empty() {
        return Err(ScimError::bad_request(
            "invalidValue",
            "displayName is required",
        ));
    }
    let stored = scim::insert_group(db(&state)?, &group)
        .await
        .map_err(|e| ScimError::write("Group", e))?;
    Ok((StatusCode::CREATED, Json(group_json(&stored))).into_response())
}

async fn get_group(State(state): State<AppState>, Path(id): Path<String>) -> ScimResult {
    match scim::get_group(db(&state)?, &id).await? {
        Some(group) => Ok(Json(group_json(&group)).into_response()),
        None => Err(ScimError::not_found("Group")),
    }
}

/// As [`change_user`], for a group.
async fn change_group(
    state: &AppState,
    id: &str,
    change: impl FnOnce(&mut ScimGroup) -> Result<(), ScimError>,
) -> ScimResult {
    let mut tx = db(state)?.begin().await?;
    let mut group = scim::lock_group(&mut tx, id)
        .await?
        .ok_or_else(|| ScimError::not_found("Group"))?;
    change(&mut group)?;
    let stored = scim::update_group(&mut tx, &group)
        .await
        .map_err(|e| ScimError::write("Group", e))?;
    tx.commit().await?;
    Ok(Json(group_json(&stored)).into_response())
}

/// PUT /api/v1/scim/v2/Groups/{id} — attributes left out keep their value.
async fn replace_group(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<Map<String, Value>>,
) -> ScimResult {
    change_group(&state, &id, |group| group.set_all(&body)).await
}

async fn patch_group(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<PatchBody>,
) -> ScimResult {
    change_group(&state, &id, |group| group.patch(&body)).await
}

async fn delete_group(State(state): State<AppState>, Path(id): Path<String>) -> ScimResult {
    if !scim::delete_group(db(&state)?, &id).await? {
        return Err(ScimError::not_found("Group"));
    }
    Ok(StatusCode::NO_CONTENT.into_response())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn patched(group: &[&str], operations: Value) -> Result<Vec<String>, ScimError> {
        let mut group = ScimGroup {
            members: group.iter().map(|m| m.to_string()).collect(),
            ..Default::default()
        };
        let body = serde_json::json!({ "Operations": operations });
        group.patch(&serde_json::from_value(body).unwrap())?;
        Ok(group.members)
    }

    #[test]
    fn members_are_added_removed_and_replaced() {
        let ok = |ops| patched(&["a", "b"], ops).unwrap().join(",");
        let add = serde_json::json!([{ "op": "Add", "path": "members", "value": [{ "value": "c" }, { "value": "a" }] }]);
        assert_eq!(ok(add), "a,b,c");
        let remove = serde_json::json!([{ "op": "remove", "path": "members[value eq \"a\"]" }]);
        assert_eq!(ok(remove), "b");
        let listed =
            serde_json::json!([{ "op": "remove", "path": "members", "value": [{ "value": "b" }] }]);
        assert_eq!(ok(listed), "a");
        // An empty list removes nobody; no value at all removes everybody.
        let nobody = serde_json::json!([{ "op": "remove", "path": "members", "value": [] }]);
        assert_eq!(ok(nobody), "a,b");
        let everybody = serde_json::json!([{ "op": "remove", "path": "members" }]);
        assert_eq!(ok(everybody), "");
        let replace =
            serde_json::json!([{ "op": "replace", "value": { "members": [{ "value": "z" }] } }]);
        assert_eq!(ok(replace), "z");
        // The schema's URN may stand in front of the attribute.
        let path = "urn:ietf:params:scim:schemas:core:2.0:Group:members[value eq \"a\"]";
        let qualified = serde_json::json!([{ "op": "remove", "path": path }]);
        assert_eq!(ok(qualified), "b");
    }

    #[test]
    fn paths_that_select_nothing_known_are_refused() {
        // Taken for "members", this would have removed everybody.
        for path in ["members[display eq \"x\"]", "members[value"] {
            let ops = serde_json::json!([{ "op": "remove", "path": path }]);
            assert_eq!(patched(&["a"], ops).unwrap_err().kind, Some("invalidPath"));
        }
        let ops = serde_json::json!([{ "op": "remove" }]);
        assert_eq!(patched(&["a"], ops).unwrap_err().kind, Some("noTarget"));
        let ops = serde_json::json!([{ "op": "move", "path": "members" }]);
        assert!(patched(&["a"], ops).is_err());
        assert!(patched(&["a"], serde_json::json!([])).is_err());
    }

    #[test]
    fn filters_are_one_equality() {
        let filter = parse_filter(r#"userName EQ "a \"b\"""#).unwrap();
        assert_eq!(filter.attribute, "username");
        assert_eq!(filter.value, r#"a "b""#);
        assert_eq!(parse_filter("active eq true").unwrap().value, "true");
        assert_eq!(
            parse_filter(r#"emails.value eq "x""#).unwrap().attribute,
            "email"
        );
        let core = parse_filter(r#"urn:ietf:params:scim:schemas:core:2.0:User:userName eq "x""#);
        assert_eq!(core.unwrap().attribute, "username");
        // An extension's attribute is another one, whatever its last name is.
        let other = r#"urn:ietf:params:scim:schemas:extension:x:2.0:User:userName eq "x""#;
        assert_ne!(parse_filter(other).unwrap().attribute, "username");
        for bad in [
            "",
            "userName",
            r#"userName co "x""#,
            "userName eq x",
            r#"userName eq "x" and active eq true"#,
        ] {
            assert_eq!(parse_filter(bad), None, "{bad}");
        }
    }
}
