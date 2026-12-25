//! Workspace storage — workspaces and their members via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::types::Json;
use sqlx::{PgPool, Postgres, Transaction};

/// A workspace with its members, serialized as the TS `Workspace`.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRow {
    pub id: String,
    pub name: String,
    pub description: String,
    pub members: Json<Vec<WorkspaceMember>>,
    pub settings: serde_json::Value,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMember {
    pub user_id: String,
    pub role: String,
    pub joined_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
}

/// Every read of a workspace selects these columns of `workspaces w`.
macro_rules! select_workspace {
    ($rest:literal) => {
        concat!(
            "SELECT w.id, w.name, COALESCE(w.description, '') AS description,
                COALESCE(w.settings, '{}'::jsonb) AS settings, w.created_at, w.updated_at,
                COALESCE((SELECT jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                    'userId', m.user_id, 'role', COALESCE(m.role, 'member'),
                    'joinedAt', m.joined_at, 'displayName', NULLIF(m.display_name, '')))
                    ORDER BY m.joined_at, m.user_id)
                  FROM workspace.members m WHERE m.workspace_id = w.id), '[]'::jsonb) AS members
             FROM workspace.workspaces w ",
            $rest
        )
    };
}

/// Workspaces of a tenant, newest first, and the total.
pub async fn list_workspaces(
    pool: &PgPool,
    tenant_id: &str,
    limit: i64,
    offset: i64,
) -> Result<(Vec<WorkspaceRow>, i64), sqlx::Error> {
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM workspace.workspaces WHERE tenant_id = $1")
            .bind(tenant_id)
            .fetch_one(pool)
            .await?;
    let rows = sqlx::query_as::<_, WorkspaceRow>(select_workspace!(
        "WHERE w.tenant_id = $1 ORDER BY w.created_at DESC, w.id DESC LIMIT $2 OFFSET $3"
    ))
    .bind(tenant_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_workspace(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<Option<WorkspaceRow>, sqlx::Error> {
    sqlx::query_as::<_, WorkspaceRow>(select_workspace!("WHERE w.id = $1 AND w.tenant_id = $2"))
        .bind(id)
        .bind(tenant_id)
        .fetch_optional(pool)
        .await
}

pub async fn create_workspace(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
    name: &str,
    description: &str,
    settings: &serde_json::Value,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO workspace.workspaces
           (id, name, description, settings, created_at, updated_at, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $5, $6)",
    )
    .bind(id)
    .bind(name)
    .bind(description)
    .bind(settings)
    .bind(now_ms())
    .bind(tenant_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Update the given fields; false when the tenant has no such workspace.
pub async fn update_workspace(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
    name: Option<&str>,
    description: Option<&str>,
    settings: Option<&serde_json::Value>,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE workspace.workspaces SET
           name = COALESCE($3, name),
           description = COALESCE($4, description),
           settings = COALESCE($5, settings),
           updated_at = $6
         WHERE id = $1 AND tenant_id = $2",
    )
    .bind(id)
    .bind(tenant_id)
    .bind(name)
    .bind(description)
    .bind(settings)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Delete a workspace; its members go with it (FK cascade).
pub async fn delete_workspace(
    pool: &PgPool,
    id: &str,
    tenant_id: &str,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM workspace.workspaces WHERE id = $1 AND tenant_id = $2")
        .bind(id)
        .bind(tenant_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// A workspace's members, longest-standing first, and the total.
pub async fn list_members(
    pool: &PgPool,
    workspace_id: &str,
    limit: i64,
    offset: i64,
) -> Result<(Vec<WorkspaceMember>, i64), sqlx::Error> {
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM workspace.members WHERE workspace_id = $1")
            .bind(workspace_id)
            .fetch_one(pool)
            .await?;
    let rows = sqlx::query_as::<_, WorkspaceMember>(
        "SELECT user_id, COALESCE(role, 'member') AS role, joined_at,
                NULLIF(display_name, '') AS display_name
         FROM workspace.members WHERE workspace_id = $1
         ORDER BY joined_at ASC, user_id ASC LIMIT $2 OFFSET $3",
    )
    .bind(workspace_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

/// A member's role in a workspace, if they are one.
pub async fn member_role(
    pool: &PgPool,
    workspace_id: &str,
    user_id: &str,
) -> Result<Option<String>, sqlx::Error> {
    let row: Option<(Option<String>,)> = sqlx::query_as(
        "SELECT role FROM workspace.members WHERE workspace_id = $1 AND user_id = $2",
    )
    .bind(workspace_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    Ok(row.map(|(role,)| role.unwrap_or_else(|| "member".to_string())))
}

/// Whether a workspace role administers the workspace.
pub fn is_workspace_admin(role: &str) -> bool {
    matches!(role, "owner" | "admin")
}

/// The outcome of a membership change.
#[derive(Debug, PartialEq, Eq)]
pub enum MemberChange<T> {
    Done(T),
    NotFound,
    /// It would leave the workspace without an owner or admin.
    LastAdmin,
}

/// Whether the member is the workspace's only owner or admin; `None` when
/// they are not a member. The workspace's member rows stay locked until the
/// transaction ends, so two admins cannot remove or demote each other at once
/// and leave nobody in charge.
async fn is_last_admin(
    tx: &mut Transaction<'_, Postgres>,
    workspace_id: &str,
    user_id: &str,
) -> Result<Option<bool>, sqlx::Error> {
    let members: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT user_id, role FROM workspace.members WHERE workspace_id = $1 FOR UPDATE",
    )
    .bind(workspace_id)
    .fetch_all(&mut **tx)
    .await?;
    let admin = |role: &Option<String>| role.as_deref().is_some_and(is_workspace_admin);
    Ok(members
        .iter()
        .find(|(id, _)| id == user_id)
        .map(|(_, role)| admin(role) && members.iter().filter(|(_, r)| admin(r)).count() <= 1))
}

/// Remove a member, unless they are the workspace's last owner or admin.
pub async fn remove_member(
    pool: &PgPool,
    workspace_id: &str,
    user_id: &str,
) -> Result<MemberChange<()>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    match is_last_admin(&mut tx, workspace_id, user_id).await? {
        None => return Ok(MemberChange::NotFound),
        Some(true) => return Ok(MemberChange::LastAdmin),
        Some(false) => {}
    }
    sqlx::query("DELETE FROM workspace.members WHERE workspace_id = $1 AND user_id = $2")
        .bind(workspace_id)
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(MemberChange::Done(()))
}

/// Give a user `role` in the workspace. Someone who is not a member joins
/// when `join` is set. The last owner or admin keeps an administering role.
pub async fn set_member_role(
    pool: &PgPool,
    workspace_id: &str,
    user_id: &str,
    role: &str,
    join: bool,
) -> Result<MemberChange<WorkspaceMember>, sqlx::Error> {
    let mut tx = pool.begin().await?;
    match is_last_admin(&mut tx, workspace_id, user_id).await? {
        None if !join => return Ok(MemberChange::NotFound),
        Some(true) if !is_workspace_admin(role) => return Ok(MemberChange::LastAdmin),
        _ => {}
    }
    let member = sqlx::query_as::<_, WorkspaceMember>(
        "INSERT INTO workspace.members (workspace_id, user_id, role, joined_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, user_id) DO UPDATE SET role = EXCLUDED.role
         RETURNING user_id, COALESCE(role, 'member') AS role, joined_at,
                   NULLIF(display_name, '') AS display_name",
    )
    .bind(workspace_id)
    .bind(user_id)
    .bind(role)
    .bind(now_ms())
    .fetch_one(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(MemberChange::Done(member))
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
