//! Workspace routes — workspace CRUD and member management (TS
//! `workspace-routes.ts`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Map, Value};
use sqlx::PgPool;

use crate::auth::middleware::AuthContext;
use crate::db::workspace::{self, MemberChange};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/workspaces",
            get(list_workspaces).post(create_workspace),
        )
        .route(
            "/api/v1/workspaces/{id}",
            get(get_workspace)
                .put(update_workspace)
                .delete(delete_workspace),
        )
        .route(
            "/api/v1/workspaces/{id}/members",
            get(list_members).post(add_member),
        )
        .route(
            "/api/v1/workspaces/{id}/members/{userId}",
            put(update_member).delete(remove_member),
        )
}

/// sy-core serves one tenant.
const TENANT: &str = "default";
const ROLES: &[&str] = &["owner", "admin", "member", "viewer"];

fn workspace_not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Workspace not found")
}

/// Pass for global admins and the workspace's own owners and admins (TS
/// `requireWorkspaceAdmin`); `Some` is the refusal to send.
async fn refuse_unless_admin(
    pool: &PgPool,
    auth: Option<Extension<AuthContext>>,
    workspace_id: &str,
) -> Option<Response> {
    let Some(Extension(caller)) = auth else {
        return Some(error(StatusCode::UNAUTHORIZED, "Not authenticated"));
    };
    if caller.role == "admin" {
        return None;
    }
    match workspace::member_role(pool, workspace_id, &caller.user_id).await {
        Ok(Some(role)) if workspace::is_workspace_admin(&role) => None,
        Ok(_) => Some(error(
            StatusCode::FORBIDDEN,
            "Only workspace admins can perform this action",
        )),
        Err(e) => Some(internal_error(e)),
    }
}

/// `{ workspace }` with `status`, as every single-workspace route answers.
async fn respond_with(pool: &PgPool, id: &str, status: StatusCode) -> Response {
    match workspace::get_workspace(pool, id, TENANT).await {
        Ok(Some(ws)) => (status, Json(serde_json::json!({ "workspace": ws }))).into_response(),
        Ok(None) => workspace_not_found(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/workspaces — newest first, each with its members;
/// `{ workspaces, total }`.
async fn list_workspaces(State(state): State<AppState>, Query(page): Query<Page>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match workspace::list_workspaces(pool, TENANT, page.limit(20), page.offset()).await {
        Ok((workspaces, total)) => {
            Json(serde_json::json!({ "workspaces": workspaces, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct WorkspaceBody {
    name: Option<String>,
    description: Option<String>,
    settings: Option<Map<String, Value>>,
}

/// POST /api/v1/workspaces — 201 `{ workspace }`.
async fn create_workspace(
    State(state): State<AppState>,
    Json(body): Json<WorkspaceBody>,
) -> Response {
    let name = body.name.as_deref().map(str::trim).unwrap_or_default();
    if name.is_empty() {
        return error(StatusCode::BAD_REQUEST, "name is required");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let id = uuid::Uuid::now_v7().to_string();
    let settings = Value::Object(body.settings.unwrap_or_default());
    let description = body.description.as_deref().unwrap_or_default();
    match workspace::create_workspace(pool, &id, TENANT, name, description, &settings).await {
        Ok(()) => respond_with(pool, &id, StatusCode::CREATED).await,
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/workspaces/{id} — `{ workspace }`, for its members and global
/// admins.
async fn get_workspace(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let Some(Extension(caller)) = auth else {
        return error(StatusCode::UNAUTHORIZED, "Not authenticated");
    };
    match workspace::get_workspace(pool, &id, TENANT).await {
        Ok(Some(ws))
            if caller.role == "admin" || ws.members.iter().any(|m| m.user_id == caller.user_id) =>
        {
            Json(serde_json::json!({ "workspace": ws })).into_response()
        }
        Ok(Some(_)) => error(StatusCode::FORBIDDEN, "Not a member of this workspace"),
        Ok(None) => workspace_not_found(),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/workspaces/{id} — partial update by a workspace admin;
/// `{ workspace }`.
async fn update_workspace(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
    Json(body): Json<WorkspaceBody>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Some(refusal) = refuse_unless_admin(pool, auth, &id).await {
        return refusal;
    }
    let name = body.name.as_deref().map(str::trim);
    if name == Some("") {
        return error(StatusCode::BAD_REQUEST, "name must not be empty");
    }
    let settings = body.settings.map(Value::Object);
    match workspace::update_workspace(
        pool,
        &id,
        TENANT,
        name,
        body.description.as_deref(),
        settings.as_ref(),
    )
    .await
    {
        Ok(true) => respond_with(pool, &id, StatusCode::OK).await,
        Ok(false) => workspace_not_found(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/workspaces/{id} — by a workspace admin; its memberships go
/// with it.
async fn delete_workspace(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Some(refusal) = refuse_unless_admin(pool, auth, &id).await {
        return refusal;
    }
    match workspace::delete_workspace(pool, &id, TENANT).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => workspace_not_found(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/workspaces/{id}/members — `{ members, total }`.
async fn list_members(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Query(page): Query<Page>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match workspace::get_workspace(pool, &id, TENANT).await {
        Ok(Some(_)) => {}
        Ok(None) => return workspace_not_found(),
        Err(e) => return internal_error(e),
    }
    match workspace::list_members(pool, &id, page.limit(20), page.offset()).await {
        Ok((members, total)) => {
            Json(serde_json::json!({ "members": members, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

fn invalid_role() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        format!("Invalid role. Must be one of: {}", ROLES.join(", ")),
    )
}

fn member_not_found() -> Response {
    error(StatusCode::NOT_FOUND, "Member not found")
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct AddMember {
    user_id: String,
    role: String,
}

impl Default for AddMember {
    fn default() -> Self {
        Self {
            user_id: String::new(),
            role: "member".to_string(),
        }
    }
}

/// POST /api/v1/workspaces/{id}/members — add a user, or change the role of
/// one who is a member already; 201 `{ member }`.
async fn add_member(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path(id): Path<String>,
    Json(body): Json<AddMember>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match workspace::get_workspace(pool, &id, TENANT).await {
        Ok(Some(_)) => {}
        Ok(None) => return workspace_not_found(),
        Err(e) => return internal_error(e),
    }
    if let Some(refusal) = refuse_unless_admin(pool, auth, &id).await {
        return refusal;
    }
    let user_id = body.user_id.trim();
    if user_id.is_empty() {
        return error(StatusCode::BAD_REQUEST, "userId is required");
    }
    if !ROLES.contains(&body.role.as_str()) {
        return invalid_role();
    }
    match workspace::set_member_role(pool, &id, user_id, &body.role, true).await {
        Ok(MemberChange::Done(member)) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "member": member })),
        )
            .into_response(),
        Ok(MemberChange::NotFound) => member_not_found(),
        Ok(MemberChange::LastAdmin) => last_admin_keeps_role(),
        Err(e) => internal_error(e),
    }
}

fn last_admin_keeps_role() -> Response {
    error(
        StatusCode::BAD_REQUEST,
        "Cannot demote the last admin/owner of a workspace",
    )
}

#[derive(Deserialize)]
struct MemberRole {
    #[serde(default)]
    role: String,
}

/// PUT /api/v1/workspaces/{id}/members/{userId} — `{ member }`.
async fn update_member(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path((id, user_id)): Path<(String, String)>,
    Json(body): Json<MemberRole>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Some(refusal) = refuse_unless_admin(pool, auth, &id).await {
        return refusal;
    }
    if !ROLES.contains(&body.role.as_str()) {
        return invalid_role();
    }
    match workspace::set_member_role(pool, &id, &user_id, &body.role, false).await {
        Ok(MemberChange::Done(member)) => {
            Json(serde_json::json!({ "member": member })).into_response()
        }
        Ok(MemberChange::NotFound) => member_not_found(),
        Ok(MemberChange::LastAdmin) => last_admin_keeps_role(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/workspaces/{id}/members/{userId} — for global admins and
/// the workspace's own owners/admins; never the last owner/admin.
async fn remove_member(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Path((id, user_id)): Path<(String, String)>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    if let Some(refusal) = refuse_unless_admin(pool, auth, &id).await {
        return refusal;
    }
    match workspace::remove_member(pool, &id, &user_id).await {
        Ok(MemberChange::Done(())) => StatusCode::NO_CONTENT.into_response(),
        Ok(MemberChange::NotFound) => member_not_found(),
        Ok(MemberChange::LastAdmin) => error(
            StatusCode::BAD_REQUEST,
            "Cannot remove the last admin/owner from a workspace",
        ),
        Err(e) => internal_error(e),
    }
}
