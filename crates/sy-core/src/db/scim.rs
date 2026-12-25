//! SCIM storage — users and groups an identity provider provisions
//! (`scim.users`, `scim.groups`), as the TS `ScimStorage` kept them.

use sqlx::{PgConnection, PgPool};

#[derive(Debug, Clone, Default, sqlx::FromRow)]
pub struct ScimUser {
    pub id: String,
    pub external_id: Option<String>,
    pub user_name: String,
    pub display_name: Option<String>,
    pub email: Option<String>,
    pub active: bool,
    pub roles: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, sqlx::FromRow)]
pub struct ScimGroup {
    pub id: String,
    pub external_id: Option<String>,
    pub display_name: String,
    pub members: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// An `attribute eq "value"` filter. `attribute` is lower case and one of the
/// names the queries below know; any other matches nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Filter {
    pub attribute: String,
    pub value: String,
}

/// Every read of a user or a group selects these columns.
macro_rules! user_columns {
    () => {
        "id, external_id, user_name, display_name, email, active,
         COALESCE(roles, '{}') AS roles, created_at, updated_at"
    };
}
macro_rules! group_columns {
    () => {
        "id, external_id, display_name, COALESCE(members, '{}') AS members, created_at, updated_at"
    };
}
/// Per RFC 7643, all these attributes but the ids compare without case.
macro_rules! users_matching {
    () => {
        " FROM scim.users WHERE CASE COALESCE($1, '')
            WHEN '' THEN true
            WHEN 'id' THEN id = $2
            WHEN 'externalid' THEN external_id = $2
            WHEN 'username' THEN lower(user_name) = lower($2)
            WHEN 'displayname' THEN lower(display_name) = lower($2)
            WHEN 'email' THEN lower(email) = lower($2)
            WHEN 'active' THEN active::text = lower($2)
            ELSE false END "
    };
}
macro_rules! groups_matching {
    () => {
        " FROM scim.groups WHERE CASE COALESCE($1, '')
            WHEN '' THEN true
            WHEN 'id' THEN id = $2
            WHEN 'externalid' THEN external_id = $2
            WHEN 'displayname' THEN lower(display_name) = lower($2)
            ELSE false END "
    };
}

// ── Users ────────────────────────────────────────────────────────────────

/// Matching users, oldest first, and how many match in all.
pub async fn list_users(
    pool: &PgPool,
    filter: Option<&Filter>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ScimUser>, i64), sqlx::Error> {
    let attribute = filter.map(|f| f.attribute.as_str());
    let value = filter.map(|f| f.value.as_str());
    let total: i64 = sqlx::query_scalar(concat!("SELECT COUNT(*)", users_matching!()))
        .bind(attribute)
        .bind(value)
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, ScimUser>(concat!(
        "SELECT ",
        user_columns!(),
        users_matching!(),
        "ORDER BY created_at ASC, id ASC LIMIT $3 OFFSET $4"
    ))
    .bind(attribute)
    .bind(value)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_user(pool: &PgPool, id: &str) -> Result<Option<ScimUser>, sqlx::Error> {
    sqlx::query_as::<_, ScimUser>(concat!(
        "SELECT ",
        user_columns!(),
        " FROM scim.users WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Read a user to change it: locked until the transaction ends.
pub async fn lock_user(tx: &mut PgConnection, id: &str) -> Result<Option<ScimUser>, sqlx::Error> {
    sqlx::query_as::<_, ScimUser>(concat!(
        "SELECT ",
        user_columns!(),
        " FROM scim.users WHERE id = $1 FOR UPDATE"
    ))
    .bind(id)
    .fetch_optional(tx)
    .await
}

/// Store a new user under a new id; the ids and times of `user` are ignored.
pub async fn insert_user(pool: &PgPool, user: &ScimUser) -> Result<ScimUser, sqlx::Error> {
    sqlx::query_as::<_, ScimUser>(concat!(
        "INSERT INTO scim.users
           (id, external_id, user_name, display_name, email, active, roles, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8) RETURNING ",
        user_columns!()
    ))
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(user.external_id.as_deref())
    .bind(&user.user_name)
    .bind(user.display_name.as_deref())
    .bind(user.email.as_deref())
    .bind(user.active)
    .bind(&user.roles)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Write back every attribute of an existing user.
pub async fn update_user(tx: &mut PgConnection, user: &ScimUser) -> Result<ScimUser, sqlx::Error> {
    sqlx::query_as::<_, ScimUser>(concat!(
        "UPDATE scim.users SET external_id = $2, user_name = $3, display_name = $4, email = $5,
           active = $6, roles = $7, updated_at = $8
         WHERE id = $1 RETURNING ",
        user_columns!()
    ))
    .bind(&user.id)
    .bind(user.external_id.as_deref())
    .bind(&user.user_name)
    .bind(user.display_name.as_deref())
    .bind(user.email.as_deref())
    .bind(user.active)
    .bind(&user.roles)
    .bind(now_ms())
    .fetch_one(tx)
    .await
}

/// Deprovision a user: the record stays, inactive (as in TS).
pub async fn deactivate_user(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("UPDATE scim.users SET active = false, updated_at = $2 WHERE id = $1")
        .bind(id)
        .bind(now_ms())
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

// ── Groups ───────────────────────────────────────────────────────────────

/// Matching groups, oldest first, and how many match in all.
pub async fn list_groups(
    pool: &PgPool,
    filter: Option<&Filter>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<ScimGroup>, i64), sqlx::Error> {
    let attribute = filter.map(|f| f.attribute.as_str());
    let value = filter.map(|f| f.value.as_str());
    let total: i64 = sqlx::query_scalar(concat!("SELECT COUNT(*)", groups_matching!()))
        .bind(attribute)
        .bind(value)
        .fetch_one(pool)
        .await?;
    let rows = sqlx::query_as::<_, ScimGroup>(concat!(
        "SELECT ",
        group_columns!(),
        groups_matching!(),
        "ORDER BY created_at ASC, id ASC LIMIT $3 OFFSET $4"
    ))
    .bind(attribute)
    .bind(value)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    Ok((rows, total))
}

pub async fn get_group(pool: &PgPool, id: &str) -> Result<Option<ScimGroup>, sqlx::Error> {
    sqlx::query_as::<_, ScimGroup>(concat!(
        "SELECT ",
        group_columns!(),
        " FROM scim.groups WHERE id = $1"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// Read a group to change it: locked until the transaction ends.
pub async fn lock_group(tx: &mut PgConnection, id: &str) -> Result<Option<ScimGroup>, sqlx::Error> {
    sqlx::query_as::<_, ScimGroup>(concat!(
        "SELECT ",
        group_columns!(),
        " FROM scim.groups WHERE id = $1 FOR UPDATE"
    ))
    .bind(id)
    .fetch_optional(tx)
    .await
}

/// Store a new group under a new id; the ids and times of `group` are ignored.
pub async fn insert_group(pool: &PgPool, group: &ScimGroup) -> Result<ScimGroup, sqlx::Error> {
    sqlx::query_as::<_, ScimGroup>(concat!(
        "INSERT INTO scim.groups (id, external_id, display_name, members, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING ",
        group_columns!()
    ))
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(group.external_id.as_deref())
    .bind(&group.display_name)
    .bind(&group.members)
    .bind(now_ms())
    .fetch_one(pool)
    .await
}

/// Write back every attribute of an existing group.
pub async fn update_group(
    tx: &mut PgConnection,
    group: &ScimGroup,
) -> Result<ScimGroup, sqlx::Error> {
    sqlx::query_as::<_, ScimGroup>(concat!(
        "UPDATE scim.groups SET external_id = $2, display_name = $3, members = $4, updated_at = $5
         WHERE id = $1 RETURNING ",
        group_columns!()
    ))
    .bind(&group.id)
    .bind(group.external_id.as_deref())
    .bind(&group.display_name)
    .bind(&group.members)
    .bind(now_ms())
    .fetch_one(tx)
    .await
}

pub async fn delete_group(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM scim.groups WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
