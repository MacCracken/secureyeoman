//! Roles and who has them (TS `auth-routes.ts`). What a custom role stores
//! here decides access from the next request on, see `auth::principal`.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::middleware::AuthContext;
use crate::auth::permissions::{
    BUILTIN_ROLES, canonical_role, is_builtin_role, parse_permission, role_permissions,
};
use crate::auth::principal::has_fixed_role;
use crate::db::audit::NewAuditEntry;
use crate::db::auth::{self, RoleDefinition, RoleRow};
use crate::routes::respond::{bad_request, db_unavailable, error, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/auth/roles", get(list_roles).post(create_role))
        .route(
            "/api/v1/auth/roles/{id}",
            put(update_role).delete(delete_role),
        )
        .route(
            "/api/v1/auth/assignments",
            get(list_assignments).post(create_assignment),
        )
        .route(
            "/api/v1/auth/assignments/{userId}",
            delete(delete_assignment),
        )
}

const MAX_NAME_CHARS: usize = 100;
const MAX_USER_ID_CHARS: usize = 512;

/// `{resource, action}` for each action, which is what the clients read.
fn permission_pairs(resource: &str, actions: &[impl AsRef<str>]) -> Vec<Value> {
    actions
        .iter()
        .map(|action| json!({ "resource": resource, "action": action.as_ref() }))
        .collect()
}

fn role_json(role: &RoleRow) -> Value {
    let permissions: Vec<Value> = role
        .permissions_json
        .as_array()
        .into_iter()
        .flatten()
        // What cannot be enforced grants nothing, so it is not shown either.
        .filter_map(|p| parse_permission(p).ok())
        .flat_map(|(resource, actions)| permission_pairs(&resource, &actions))
        .collect();
    json!({
        "id": role.id,
        "name": role.name,
        "description": role.description.as_deref().unwrap_or_default(),
        "permissions": permissions,
        "inheritFrom": role.inherit_from_json.as_ref().filter(|i| i.is_array()).unwrap_or(&json!([])),
        "isBuiltin": false,
    })
}

fn builtin_role_json(role: &str, name: &str, description: &str) -> Value {
    let permissions: Vec<Value> = role_permissions(role)
        .iter()
        .flat_map(|(resource, actions)| permission_pairs(resource, actions))
        .collect();
    json!({
        "id": format!("role_{role}"),
        "name": name,
        "description": description,
        "permissions": permissions,
        "inheritFrom": [],
        "isBuiltin": true,
    })
}

/// GET /api/v1/auth/roles — `{ roles }`, the built-in ones first.
async fn list_roles(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match auth::list_roles(pool).await {
        Ok(rows) => {
            let mut roles: Vec<Value> = BUILTIN_ROLES
                .iter()
                .map(|(role, name, description)| builtin_role_json(role, name, description))
                .collect();
            roles.extend(rows.iter().map(role_json));
            Json(json!({ "roles": roles })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// Whoever may define or hand out roles can give themselves any of them, so
/// `auth:write` (which a custom role may hold) is not enough.
fn require_admin(auth: &AuthContext) -> Result<(), &'static str> {
    if auth.is_unlimited_admin() {
        Ok(())
    } else {
        Err("Only an administrator can change roles and who has them")
    }
}

fn forbidden(message: &str) -> Response {
    error(StatusCode::FORBIDDEN, message)
}

fn audit(state: &AppState, auth: &AuthContext, event: &str, message: &str, metadata: Value) {
    state.audit_event(
        NewAuditEntry::new(event, "info", message)
            .user(&auth.user_id)
            .metadata(metadata),
    );
}

fn check_name(name: &str) -> Result<&str, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
        return Err(format!("name must be 1-{MAX_NAME_CHARS} characters"));
    }
    Ok(name)
}

/// The permissions as they are stored: `[{resource, actions}]`.
fn check_permissions(permissions: &[Value]) -> Result<Value, String> {
    permissions
        .iter()
        .map(|p| {
            parse_permission(p)
                .map(|(resource, actions)| json!({ "resource": resource, "actions": actions }))
        })
        .collect::<Result<_, _>>()
        .map(Value::Array)
        .map_err(|e| format!("Invalid role definition: {e}"))
}

/// The ids of the roles to inherit from, all of which have to exist.
async fn check_parents(pool: &sqlx::PgPool, parents: &[String]) -> Result<Value, Response> {
    let mut ids = Vec::with_capacity(parents.len());
    for parent in parents {
        let Some(id) = existing_role_id(pool, parent).await? else {
            return Err(bad_request(format!(
                "Invalid role definition: role '{parent}' to inherit from not found"
            )));
        };
        ids.push(Value::String(id));
    }
    Ok(Value::Array(ids))
}

/// The id (`role_...`) of a role given by id or name, if there is one.
async fn existing_role_id(pool: &sqlx::PgPool, role: &str) -> Result<Option<String>, Response> {
    let role = canonical_role(role);
    if is_builtin_role(&role) {
        return Ok(Some(format!("role_{role}")));
    }
    let found = auth::get_role(pool, &role).await.map_err(internal_error)?;
    Ok(found.map(|r| r.id))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateRoleRequest {
    #[serde(default)]
    name: String,
    description: Option<String>,
    #[serde(default)]
    permissions: Vec<Value>,
    #[serde(default)]
    inherit_from: Vec<String>,
}

/// POST /api/v1/auth/roles — 201 `{ role }`; the id comes from the name.
async fn create_role(
    State(state): State<AppState>,
    Extension(auth_ctx): Extension<AuthContext>,
    Json(body): Json<CreateRoleRequest>,
) -> Result<Response, Response> {
    require_admin(&auth_ctx).map_err(forbidden)?;
    let name = check_name(&body.name).map_err(bad_request)?;
    let id = canonical_role(name);
    if is_builtin_role(&id) {
        return Err(forbidden(
            "Cannot create a role with the name of a built-in role",
        ));
    }
    let permissions = check_permissions(&body.permissions).map_err(bad_request)?;
    let pool = state.db().ok_or_else(db_unavailable)?;
    let role = RoleDefinition {
        name,
        description: body.description.as_deref(),
        permissions: &permissions,
        inherit_from: &check_parents(pool, &body.inherit_from).await?,
    };
    let Some(row) = auth::create_role(pool, &id, &role)
        .await
        .map_err(internal_error)?
    else {
        return Err(error(
            StatusCode::CONFLICT,
            format!("A role with the id {id} already exists"),
        ));
    };
    let role = role_json(&row);
    audit(
        &state,
        &auth_ctx,
        "role_created",
        &format!("Role created: {id}"),
        json!({ "roleId": id, "permissions": role["permissions"], "inheritFrom": role["inheritFrom"] }),
    );
    Ok((StatusCode::CREATED, Json(json!({ "role": role }))).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateRoleRequest {
    name: Option<String>,
    description: Option<String>,
    permissions: Option<Vec<Value>>,
    inherit_from: Option<Vec<String>>,
}

/// PUT /api/v1/auth/roles/{id} — `{ role }`; what is left out stays, and so
/// does the id when the name changes.
async fn update_role(
    State(state): State<AppState>,
    Extension(auth_ctx): Extension<AuthContext>,
    Path(id): Path<String>,
    Json(body): Json<UpdateRoleRequest>,
) -> Result<Response, Response> {
    require_admin(&auth_ctx).map_err(forbidden)?;
    let id = canonical_role(&id);
    if is_builtin_role(&id) {
        return Err(forbidden("Cannot modify built-in roles"));
    }
    let pool = state.db().ok_or_else(db_unavailable)?;
    let stored = auth::get_role(pool, &id)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| not_found("Role"))?;
    let permissions = match &body.permissions {
        Some(permissions) => check_permissions(permissions).map_err(bad_request)?,
        None => stored.permissions_json,
    };
    let inherit_from = match &body.inherit_from {
        Some(parents) => check_parents(pool, parents).await?,
        None => stored.inherit_from_json.unwrap_or_else(|| json!([])),
    };
    let role = RoleDefinition {
        name: match &body.name {
            Some(name) => check_name(name).map_err(bad_request)?,
            None => &stored.name,
        },
        description: body
            .description
            .as_deref()
            .or(stored.description.as_deref()),
        permissions: &permissions,
        inherit_from: &inherit_from,
    };
    let row = auth::update_role(pool, &id, &role)
        .await
        .map_err(internal_error)?
        .ok_or_else(|| not_found("Role"))?;
    let role = role_json(&row);
    audit(
        &state,
        &auth_ctx,
        "role_updated",
        &format!("Role updated: {id}"),
        json!({ "roleId": id, "permissions": role["permissions"], "inheritFrom": role["inheritFrom"] }),
    );
    Ok(Json(json!({ "role": role })).into_response())
}

/// DELETE /api/v1/auth/roles/{id} — `{ message }`. 409 while anything uses the
/// role: whoever has it would be left with no access, until somebody defines a
/// role of the same name.
async fn delete_role(
    State(state): State<AppState>,
    Extension(auth_ctx): Extension<AuthContext>,
    Path(id): Path<String>,
) -> Result<Response, Response> {
    require_admin(&auth_ctx).map_err(forbidden)?;
    let id = canonical_role(&id);
    if is_builtin_role(&id) {
        return Err(forbidden("Cannot delete built-in roles"));
    }
    let pool = state.db().ok_or_else(db_unavailable)?;
    let uses = auth::count_role_uses(pool, &id)
        .await
        .map_err(internal_error)?;
    if uses > 0 {
        return Err(error(
            StatusCode::CONFLICT,
            "This role is in use: revoke its assignments and API keys, and remove it from the roles that inherit it, first",
        ));
    }
    if !auth::delete_role(pool, &id).await.map_err(internal_error)? {
        return Err(not_found("Role"));
    }
    audit(
        &state,
        &auth_ctx,
        "role_deleted",
        &format!("Role deleted: {id}"),
        json!({ "roleId": id }),
    );
    Ok(Json(json!({ "message": "Role deleted" })).into_response())
}

/// GET /api/v1/auth/assignments — `{ assignments: [{userId, roleId}] }`.
async fn list_assignments(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match auth::list_role_assignments(pool).await {
        Ok(rows) => Json(json!({ "assignments": rows })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CreateAssignmentRequest {
    user_id: String,
    role_id: String,
}

/// POST /api/v1/auth/assignments — 201 `{ assignment }`. The role applies to
/// the user's sessions, open ones included, instead of the one they signed in
/// with. A user has one role; assigning another replaces it.
async fn create_assignment(
    State(state): State<AppState>,
    Extension(auth_ctx): Extension<AuthContext>,
    Json(body): Json<CreateAssignmentRequest>,
) -> Result<Response, Response> {
    require_admin(&auth_ctx).map_err(forbidden)?;
    let user_id = body.user_id.trim();
    if user_id.is_empty() || user_id.chars().count() > MAX_USER_ID_CHARS {
        return Err(bad_request("userId is required"));
    }
    if has_fixed_role(user_id) {
        return Err(bad_request(
            "The configured administrator always has the admin role",
        ));
    }
    let pool = state.db().ok_or_else(db_unavailable)?;
    let role_id = existing_role_id(pool, &body.role_id)
        .await?
        .ok_or_else(|| not_found(&format!("Role '{}'", body.role_id)))?;
    auth::assign_role(pool, user_id, &role_id, &auth_ctx.user_id)
        .await
        .map_err(internal_error)?;
    audit(
        &state,
        &auth_ctx,
        "role_assigned",
        &format!("Role {role_id} assigned"),
        json!({ "userId": user_id, "roleId": role_id }),
    );
    let assignment = json!({ "userId": user_id, "roleId": role_id });
    Ok((
        StatusCode::CREATED,
        Json(json!({ "assignment": assignment })),
    )
        .into_response())
}

/// DELETE /api/v1/auth/assignments/{userId} — `{ message, revokedKeys }`. The
/// user goes back to the role they sign in with, and the API keys they made
/// with the assigned one stop working.
async fn delete_assignment(
    State(state): State<AppState>,
    Extension(auth_ctx): Extension<AuthContext>,
    Path(user_id): Path<String>,
) -> Result<Response, Response> {
    require_admin(&auth_ctx).map_err(forbidden)?;
    let pool = state.db().ok_or_else(db_unavailable)?;
    let Some(revoked_keys) = auth::revoke_role(pool, &user_id)
        .await
        .map_err(internal_error)?
    else {
        return Err(error(
            StatusCode::NOT_FOUND,
            "No active assignment for this user",
        ));
    };
    audit(
        &state,
        &auth_ctx,
        "role_revoked",
        "Role assignment revoked",
        json!({ "userId": user_id, "revokedKeys": revoked_keys }),
    );
    Ok(Json(json!({
        "message": "Assignment revoked",
        "revokedKeys": revoked_keys,
    }))
    .into_response())
}
