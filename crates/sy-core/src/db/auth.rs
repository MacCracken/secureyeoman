//! Auth storage — API keys, roles and assignments, OAuth tokens, break-glass,
//! WebAuthn and token revocation via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgPool};

/// API key row from auth.api_keys table.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyRow {
    pub id: String,
    pub name: String,
    #[serde(skip_serializing)]
    pub key_hash: String,
    pub key_prefix: String,
    pub role: String,
    pub user_id: String,
    pub created_at: i64,
    pub expires_at: Option<i64>,
    pub revoked_at: Option<i64>,
    pub last_used_at: Option<i64>,
    pub tenant_id: String,
    pub personality_id: Option<String>,
    pub rate_limit_rpm: Option<i32>,
    pub rate_limit_tpd: Option<i32>,
    pub is_gateway_key: bool,
}

/// One recorded API key request (auth.api_key_usage).
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyUsageRow {
    pub id: String,
    pub key_id: String,
    pub timestamp: i64,
    pub tokens_used: i32,
    pub latency_ms: Option<i32>,
    pub personality_id: Option<String>,
    pub status_code: i32,
    pub error_message: Option<String>,
}

/// Per-key usage aggregated over the last 24 hours.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct ApiKeyUsageSummaryRow {
    pub key_id: String,
    pub key_prefix: String,
    pub personality_id: Option<String>,
    pub requests24h: i64,
    pub tokens24h: i64,
    pub errors24h: i64,
    pub p50_latency_ms: i64,
    pub p95_latency_ms: i64,
}

/// WebAuthn credential row from the `webauthn_credentials` table. `public_key`
/// holds the serialized webauthn-rs `Passkey` (JSON), `counter` the signature
/// counter, `transports` the Postgres `text[]` hints.
#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct WebAuthnCredentialRow {
    pub id: String,
    pub user_id: String,
    pub credential_id: String,
    pub public_key: String,
    pub counter: i64,
    pub transports: Option<Vec<String>>,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
}

// ── API Keys ─────────────────────────────────────────────────────────────

/// List a tenant's active (unrevoked) API keys.
pub async fn list_api_keys(pool: &PgPool, tenant_id: &str) -> Result<Vec<ApiKeyRow>, sqlx::Error> {
    sqlx::query_as::<_, ApiKeyRow>(
        "SELECT * FROM auth.api_keys WHERE tenant_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC",
    )
    .bind(tenant_id)
    .fetch_all(pool)
    .await
}

/// Find an API key by its SHA-256 hash (for validation).
/// Returns None if not found, revoked, or expired.
pub async fn find_api_key_by_hash(
    pool: &PgPool,
    key_hash: &str,
) -> Result<Option<ApiKeyRow>, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, ApiKeyRow>(
        "SELECT * FROM auth.api_keys
         WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)",
    )
    .bind(key_hash)
    .bind(now)
    .fetch_optional(pool)
    .await
}

/// Update the last_used_at timestamp for an API key.
pub async fn touch_api_key(pool: &PgPool, id: &str) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE auth.api_keys SET last_used_at = $1 WHERE id = $2")
        .bind(now_ms())
        .bind(id)
        .execute(pool)
        .await?;
    Ok(())
}

/// A new API key to store. Only the hash of the secret is persisted.
pub struct NewApiKey<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub key_hash: &'a str,
    pub key_prefix: &'a str,
    pub role: &'a str,
    pub user_id: &'a str,
    pub expires_at: Option<i64>,
    pub tenant_id: &'a str,
}

/// Create an API key.
pub async fn create_api_key(pool: &PgPool, key: &NewApiKey<'_>) -> Result<ApiKeyRow, sqlx::Error> {
    sqlx::query_as::<_, ApiKeyRow>(
        "INSERT INTO auth.api_keys (id, name, key_hash, key_prefix, role, user_id, created_at, expires_at, tenant_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING *",
    )
    .bind(key.id)
    .bind(key.name)
    .bind(key.key_hash)
    .bind(key.key_prefix)
    .bind(key.role)
    .bind(key.user_id)
    .bind(now_ms())
    .bind(key.expires_at)
    .bind(key.tenant_id)
    .fetch_one(pool)
    .await
}

/// Revoke an API key by ID. The row is kept (revoked_at set) so its usage
/// history stays attributable. Returns false if it is unknown or already revoked.
pub async fn revoke_api_key(pool: &PgPool, id: &str, tenant_id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE auth.api_keys SET revoked_at = $1
         WHERE id = $2 AND tenant_id = $3 AND revoked_at IS NULL",
    )
    .bind(now_ms())
    .bind(id)
    .bind(tenant_id)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() > 0)
}

/// Recorded requests for one API key, newest first (at most 1000), optionally
/// bounded by a `[from, to]` millisecond window.
pub async fn get_api_key_usage(
    pool: &PgPool,
    key_id: &str,
    tenant_id: &str,
    from: Option<i64>,
    to: Option<i64>,
) -> Result<Vec<ApiKeyUsageRow>, sqlx::Error> {
    sqlx::query_as::<_, ApiKeyUsageRow>(
        "SELECT * FROM auth.api_key_usage
         WHERE key_id = $1
           AND key_id IN (SELECT id FROM auth.api_keys WHERE tenant_id = $2)
           AND ($3::bigint IS NULL OR timestamp >= $3)
           AND ($4::bigint IS NULL OR timestamp <= $4)
         ORDER BY timestamp DESC
         LIMIT 1000",
    )
    .bind(key_id)
    .bind(tenant_id)
    .bind(from)
    .bind(to)
    .fetch_all(pool)
    .await
}

/// Per-key usage over the last 24 hours for a tenant.
pub async fn get_usage_summary(
    pool: &PgPool,
    tenant_id: &str,
) -> Result<Vec<ApiKeyUsageSummaryRow>, sqlx::Error> {
    sqlx::query_as::<_, ApiKeyUsageSummaryRow>(
        "SELECT u.key_id, k.key_prefix, k.personality_id,
                COUNT(*) AS requests24h,
                COALESCE(SUM(u.tokens_used), 0)::bigint AS tokens24h,
                COUNT(*) FILTER (WHERE u.status_code >= 400) AS errors24h,
                COALESCE(ROUND(PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY u.latency_ms)), 0)::bigint AS p50_latency_ms,
                COALESCE(ROUND(PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY u.latency_ms)), 0)::bigint AS p95_latency_ms
         FROM auth.api_key_usage u
         JOIN auth.api_keys k ON k.id = u.key_id
         WHERE u.timestamp >= $1 AND k.tenant_id = $2
         GROUP BY u.key_id, k.key_prefix, k.personality_id
         ORDER BY requests24h DESC",
    )
    .bind(now_ms() - 86_400_000)
    .bind(tenant_id)
    .fetch_all(pool)
    .await
}

// ── Roles ────────────────────────────────────────────────────────────────

/// A custom role (rbac.role_definitions). The built-in ones are not stored.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct RoleRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub permissions_json: serde_json::Value,
    pub inherit_from_json: Option<serde_json::Value>,
}

/// What a role is to be, as [`create_role`] and [`update_role`] store it.
pub struct RoleDefinition<'a> {
    pub name: &'a str,
    pub description: Option<&'a str>,
    /// `[{resource, actions}]`, the format of the TS gateway.
    pub permissions: &'a serde_json::Value,
    /// Role ids; a JSON array.
    pub inherit_from: &'a serde_json::Value,
}

pub async fn list_roles(pool: &PgPool) -> Result<Vec<RoleRow>, sqlx::Error> {
    sqlx::query_as::<_, RoleRow>(
        "SELECT id, name, description, permissions_json, inherit_from_json
         FROM rbac.role_definitions ORDER BY name ASC, id ASC",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_role(pool: &PgPool, id: &str) -> Result<Option<RoleRow>, sqlx::Error> {
    sqlx::query_as::<_, RoleRow>(
        "SELECT id, name, description, permissions_json, inherit_from_json
         FROM rbac.role_definitions WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// `None` when the id is taken.
pub async fn create_role(
    pool: &PgPool,
    id: &str,
    role: &RoleDefinition<'_>,
) -> Result<Option<RoleRow>, sqlx::Error> {
    sqlx::query_as::<_, RoleRow>(
        "INSERT INTO rbac.role_definitions
           (id, name, description, permissions_json, inherit_from_json, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         ON CONFLICT (id) DO NOTHING
         RETURNING id, name, description, permissions_json, inherit_from_json",
    )
    .bind(id)
    .bind(role.name)
    .bind(role.description)
    .bind(role.permissions)
    .bind(role.inherit_from)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

pub async fn update_role(
    pool: &PgPool,
    id: &str,
    role: &RoleDefinition<'_>,
) -> Result<Option<RoleRow>, sqlx::Error> {
    sqlx::query_as::<_, RoleRow>(
        "UPDATE rbac.role_definitions
         SET name = $2, description = $3, permissions_json = $4, inherit_from_json = $5,
             updated_at = $6
         WHERE id = $1
         RETURNING id, name, description, permissions_json, inherit_from_json",
    )
    .bind(id)
    .bind(role.name)
    .bind(role.description)
    .bind(role.permissions)
    .bind(role.inherit_from)
    .bind(now_ms())
    .fetch_optional(pool)
    .await
}

pub async fn delete_role(pool: &PgPool, id: &str) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM rbac.role_definitions WHERE id = $1")
        .bind(id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

/// How many users, API keys and other roles still use a role.
pub async fn count_role_uses(pool: &PgPool, id: &str) -> Result<i64, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT (SELECT COUNT(*) FROM rbac.user_role_assignments
                 WHERE role_id = $1 AND revoked_at IS NULL)
              + (SELECT COUNT(*) FROM auth.api_keys WHERE role = $1 AND revoked_at IS NULL)
              + (SELECT COUNT(*) FROM rbac.role_definitions WHERE inherit_from_json ? $1)",
    )
    .bind(id)
    .fetch_one(pool)
    .await
}

/// A role and every role it inherits from, with the permissions stored for
/// each: none for a built-in role or one that does not exist. A cycle ends
/// where it closes, as `UNION` keeps each id once.
pub async fn role_lineage(
    pool: &PgPool,
    id: &str,
) -> Result<Vec<(String, Option<serde_json::Value>)>, sqlx::Error> {
    sqlx::query_as(
        "WITH RECURSIVE lineage (id) AS (
           SELECT $1::text
           UNION
           SELECT parent.id
           FROM lineage l
           JOIN rbac.role_definitions d ON d.id = l.id
           CROSS JOIN LATERAL jsonb_array_elements_text(
             CASE jsonb_typeof(d.inherit_from_json)
               WHEN 'array' THEN d.inherit_from_json ELSE '[]' END
           ) AS parent (id)
         )
         SELECT l.id, d.permissions_json
         FROM lineage l LEFT JOIN rbac.role_definitions d ON d.id = l.id
         ORDER BY l.id",
    )
    .bind(id)
    .fetch_all(pool)
    .await
}

// ── Role Assignments ─────────────────────────────────────────────────────

/// The role a user currently has by assignment (rbac.user_role_assignments).
/// A user has at most one; revoked ones stay as history.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct RoleAssignmentRow {
    pub user_id: String,
    pub role_id: String,
}

pub async fn list_role_assignments(pool: &PgPool) -> Result<Vec<RoleAssignmentRow>, sqlx::Error> {
    sqlx::query_as::<_, RoleAssignmentRow>(
        "SELECT user_id, role_id FROM rbac.user_role_assignments
         WHERE revoked_at IS NULL ORDER BY assigned_at DESC, id DESC",
    )
    .fetch_all(pool)
    .await
}

/// Give a user a role in place of the one assigned before.
pub async fn assign_role(
    pool: &PgPool,
    user_id: &str,
    role_id: &str,
    assigned_by: &str,
) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    // Two assignments at once would both insert, and one of them would fail
    // on the index that allows one active role.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('rbac.assign:' || $1, 0))")
        .bind(user_id)
        .execute(&mut *tx)
        .await?;
    let now = now_ms();
    sqlx::query(
        "UPDATE rbac.user_role_assignments SET revoked_at = $2
         WHERE user_id = $1 AND revoked_at IS NULL",
    )
    .bind(user_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO rbac.user_role_assignments (user_id, role_id, assigned_by, assigned_at)
         VALUES ($1, $2, $3, $4)",
    )
    .bind(user_id)
    .bind(role_id)
    .bind(assigned_by)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// Take the assigned role from a user, and with it the API keys they made while
/// they had one: a key keeps its role, and nothing limits it to its owner's
/// once no role is assigned. The number of keys revoked, or `None` when the
/// user has no assigned role.
pub async fn revoke_role(pool: &PgPool, user_id: &str) -> Result<Option<u64>, sqlx::Error> {
    let now = now_ms();
    let mut tx = pool.begin().await?;
    let ended = sqlx::query(
        "UPDATE rbac.user_role_assignments SET revoked_at = $2
         WHERE user_id = $1 AND revoked_at IS NULL",
    )
    .bind(user_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    if ended.rows_affected() == 0 {
        return Ok(None);
    }
    let keys = sqlx::query(
        "UPDATE auth.api_keys k SET revoked_at = $2
         WHERE k.user_id = $1 AND k.revoked_at IS NULL
           AND EXISTS (SELECT 1 FROM rbac.user_role_assignments a
                       WHERE a.user_id = k.user_id
                         AND k.created_at BETWEEN a.assigned_at AND a.revoked_at)",
    )
    .bind(user_id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(keys.rows_affected()))
}

// ── Standing of a user ───────────────────────────────────────────────────

/// The id of a user who signs in through OIDC. The subject is only unique per
/// issuer.
pub fn oidc_user_id(issuer: &str, subject: &str) -> String {
    format!("oidc:{issuer}|{subject}")
}

fn oidc_subject(user_id: &str) -> Option<&str> {
    let (_, subject) = user_id.strip_prefix("oidc:")?.split_once('|')?;
    Some(subject)
}

/// Remember what the identity provider calls a user (lower-case email and
/// user name), which is how a SCIM record is matched to them.
pub async fn record_sso_identity(
    pool: &PgPool,
    user_id: &str,
    names: &[String],
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO auth.sso_identities (user_id, names, last_login_at) VALUES ($1, $2, $3)
         ON CONFLICT (user_id) DO UPDATE SET names = $2, last_login_at = $3",
    )
    .bind(user_id)
    .bind(names)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok(())
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct UserStanding {
    /// Whether SCIM has the user active; `None` when it does not know them.
    pub scim_active: Option<bool>,
    pub assigned_role: Option<String>,
}

/// What an administrator and the identity provider last said about a user.
///
/// A SCIM record is the user's when its `externalId` is their OIDC subject, or
/// else when it has a name or email of theirs. Of several by name an active
/// one counts: a person who comes back may get a new record beside the old.
pub async fn user_standing(pool: &PgPool, user_id: &str) -> Result<UserStanding, sqlx::Error> {
    sqlx::query_as::<_, UserStanding>(
        "WITH names AS (
           SELECT unnest(names) AS name FROM auth.sso_identities WHERE user_id = $1
           UNION ALL SELECT lower(email) FROM auth.users WHERE id = $1
         )
         SELECT
           (SELECT s.active FROM scim.users s
            WHERE s.external_id = $2
               OR lower(s.user_name) = ANY (ARRAY(SELECT name FROM names))
               OR lower(s.email) = ANY (ARRAY(SELECT name FROM names))
            ORDER BY COALESCE(s.external_id = $2, false) DESC, s.active DESC
            LIMIT 1) AS scim_active,
           (SELECT a.role_id FROM rbac.user_role_assignments a
            WHERE a.user_id = $1 AND a.revoked_at IS NULL) AS assigned_role",
    )
    .bind(user_id)
    .bind(oidc_subject(user_id))
    .fetch_one(pool)
    .await
}

// ── OAuth Tokens ─────────────────────────────────────────────────────────

/// A connected account (public.oauth_tokens), without its tokens: nothing
/// that lists or removes one needs them.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct OAuthTokenRow {
    pub id: String,
    pub provider: String,
    pub email: String,
    /// The user's id at the provider.
    pub user_id: String,
    pub scopes: String,
    pub expires_at: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

/// Newest first, at most 1000.
pub async fn list_oauth_tokens(pool: &PgPool) -> Result<Vec<OAuthTokenRow>, sqlx::Error> {
    sqlx::query_as::<_, OAuthTokenRow>(
        "SELECT id, provider, email, user_id, scopes, expires_at, created_at, updated_at
         FROM public.oauth_tokens ORDER BY created_at DESC LIMIT 1000",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_oauth_token(
    pool: &PgPool,
    id: &str,
) -> Result<Option<OAuthTokenRow>, sqlx::Error> {
    sqlx::query_as::<_, OAuthTokenRow>(
        "SELECT id, provider, email, user_id, scopes, expires_at, created_at, updated_at
         FROM public.oauth_tokens WHERE id = $1",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

/// The provider and email of the account that was removed.
pub async fn delete_oauth_token(
    pool: &PgPool,
    id: &str,
) -> Result<Option<(String, String)>, sqlx::Error> {
    sqlx::query_as("DELETE FROM public.oauth_tokens WHERE id = $1 RETURNING provider, email")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Remove every account of a provider; how many there were.
pub async fn delete_provider_oauth_tokens(
    pool: &PgPool,
    provider: &str,
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query("DELETE FROM public.oauth_tokens WHERE provider = $1")
        .bind(provider)
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

// ── Break-glass ──────────────────────────────────────────────────────────

/// Replace the recovery key; only its hash is stored.
pub async fn rotate_recovery_key(
    pool: &PgPool,
    id: &str,
    key_hash: &str,
) -> Result<(), sqlx::Error> {
    let now = now_ms();
    let mut tx = pool.begin().await?;
    // One rotation at a time, or two keys would be left valid.
    sqlx::query("LOCK TABLE break_glass.recovery_keys IN SHARE ROW EXCLUSIVE MODE")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE break_glass.recovery_keys SET rotated_at = $1 WHERE rotated_at IS NULL")
        .bind(now)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO break_glass.recovery_keys (id, key_hash, created_at) VALUES ($1, $2, $3)",
    )
    .bind(id)
    .bind(key_hash)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

/// The id and hash of the recovery key in force.
pub async fn active_recovery_key(pool: &PgPool) -> Result<Option<(String, String)>, sqlx::Error> {
    sqlx::query_as(
        "SELECT id, key_hash FROM break_glass.recovery_keys
         WHERE rotated_at IS NULL ORDER BY created_at DESC LIMIT 1",
    )
    .fetch_optional(pool)
    .await
}

#[derive(Debug, Clone, sqlx::FromRow)]
pub struct BreakGlassSessionRow {
    /// Also the id (`jti`) of the session's token.
    pub id: String,
    pub recovery_key_id: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub ip_address: Option<String>,
    pub revoked_at: Option<i64>,
}

pub async fn create_break_glass_session(
    pool: &PgPool,
    session: &BreakGlassSessionRow,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO break_glass.sessions
           (id, recovery_key_id, created_at, expires_at, ip_address, revoked_at)
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(&session.id)
    .bind(&session.recovery_key_id)
    .bind(session.created_at)
    .bind(session.expires_at)
    .bind(&session.ip_address)
    .bind(session.revoked_at)
    .execute(pool)
    .await?;
    Ok(())
}

/// Newest first.
pub async fn list_break_glass_sessions(
    pool: &PgPool,
) -> Result<Vec<BreakGlassSessionRow>, sqlx::Error> {
    sqlx::query_as::<_, BreakGlassSessionRow>(
        "SELECT id, recovery_key_id, created_at, expires_at, ip_address, revoked_at
         FROM break_glass.sessions ORDER BY created_at DESC LIMIT 1000",
    )
    .fetch_all(pool)
    .await
}

/// End a session and with it its token. `false` when there is no such session
/// or it was revoked before.
pub async fn revoke_break_glass_session(
    pool: &PgPool,
    id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let ended: Option<String> = sqlx::query_scalar(
        "WITH ended AS (
           UPDATE break_glass.sessions SET revoked_at = $3
           WHERE id = $1 AND revoked_at IS NULL
           RETURNING id, expires_at
         ), dead_token AS (
           INSERT INTO auth.revoked_tokens (jti, user_id, revoked_at, expires_at)
           SELECT id, $2, $3, expires_at FROM ended
           ON CONFLICT (jti) DO NOTHING
         )
         SELECT id FROM ended",
    )
    .bind(id)
    .bind(user_id)
    .bind(now_ms())
    .fetch_optional(pool)
    .await?;
    Ok(ended.is_some())
}

// ── WebAuthn Credentials ─────────────────────────────────────────────────

const WEBAUTHN_COLS: &str =
    "id, user_id, credential_id, public_key, counter, transports, created_at, last_used_at";

/// List WebAuthn credentials for a user.
pub async fn list_webauthn_credentials(
    pool: &PgPool,
    user_id: &str,
) -> Result<Vec<WebAuthnCredentialRow>, sqlx::Error> {
    sqlx::query_as::<_, WebAuthnCredentialRow>(AssertSqlSafe(format!(
        "SELECT {WEBAUTHN_COLS} FROM webauthn_credentials WHERE user_id = $1 ORDER BY created_at DESC"
    )))
    .bind(user_id)
    .fetch_all(pool)
    .await
}

/// Create a WebAuthn credential. `public_key` is the serialized `Passkey` JSON.
#[allow(clippy::too_many_arguments)]
pub async fn create_webauthn_credential(
    pool: &PgPool,
    id: &str,
    user_id: &str,
    credential_id: &str,
    public_key: &str,
    counter: i64,
    transports: &[String],
) -> Result<WebAuthnCredentialRow, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, WebAuthnCredentialRow>(AssertSqlSafe(format!(
        "INSERT INTO webauthn_credentials (id, user_id, credential_id, public_key, counter, transports, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING {WEBAUTHN_COLS}"
    )))
    .bind(id)
    .bind(user_id)
    .bind(credential_id)
    .bind(public_key)
    .bind(counter)
    .bind(transports)
    .bind(now)
    .fetch_one(pool)
    .await
}

/// Update a credential's signature counter + serialized state after a successful
/// authentication (counter can advance / backup flags can change).
pub async fn update_webauthn_credential(
    pool: &PgPool,
    credential_id: &str,
    counter: i64,
    public_key: &str,
) -> Result<(), sqlx::Error> {
    let now = now_ms();
    sqlx::query(
        "UPDATE webauthn_credentials SET counter = $1, public_key = $2, last_used_at = $3 WHERE credential_id = $4",
    )
    .bind(counter)
    .bind(public_key)
    .bind(now)
    .bind(credential_id)
    .execute(pool)
    .await?;
    Ok(())
}

/// Delete a WebAuthn credential.
pub async fn delete_webauthn_credential(
    pool: &PgPool,
    id: &str,
    user_id: &str,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("DELETE FROM webauthn_credentials WHERE id = $1 AND user_id = $2")
        .bind(id)
        .bind(user_id)
        .execute(pool)
        .await?;
    Ok(result.rows_affected() > 0)
}

// ── OIDC / OAuth login state ───────────────────────────────────────────────

/// Transient OIDC/OAuth authorization state (PKCE verifier + nonce live in
/// `code_verifier` as JSON), stored between the redirect and the callback.
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct OAuthStateRow {
    pub state: String,
    pub provider: String,
    pub redirect_uri: String,
    pub code_verifier: Option<String>,
    pub expires_at: i64,
}

/// Delete expired authorization-request state rows (bounds unbounded growth from
/// abandoned login flows). Cheap thanks to the `expires_at` index.
pub async fn prune_expired_oauth_state(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let res = sqlx::query("DELETE FROM auth.oauth_state WHERE expires_at < $1")
        .bind(now_ms())
        .execute(pool)
        .await?;
    Ok(res.rows_affected())
}

/// Persist an authorization-request state row (single-use, short TTL). Expired
/// rows are pruned opportunistically on each write so the table stays bounded.
pub async fn store_oauth_state(
    pool: &PgPool,
    state: &str,
    provider: &str,
    redirect_uri: &str,
    code_verifier: &str,
    expires_at: i64,
) -> Result<(), sqlx::Error> {
    let now = now_ms();
    let _ = prune_expired_oauth_state(pool).await;
    sqlx::query(
        "INSERT INTO auth.oauth_state (state, provider, redirect_uri, code_verifier, created_at, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (state) DO NOTHING",
    )
    .bind(state)
    .bind(provider)
    .bind(redirect_uri)
    .bind(code_verifier)
    .bind(now)
    .bind(expires_at)
    .execute(pool)
    .await?;
    Ok(())
}

/// Atomically fetch-and-delete an authorization-request state row (single-use).
/// Returns `None` if the state is unknown or already consumed.
pub async fn take_oauth_state(
    pool: &PgPool,
    state: &str,
) -> Result<Option<OAuthStateRow>, sqlx::Error> {
    sqlx::query_as::<_, OAuthStateRow>(
        "DELETE FROM auth.oauth_state WHERE state = $1
         RETURNING state, provider, redirect_uri, code_verifier, expires_at",
    )
    .bind(state)
    .fetch_optional(pool)
    .await
}

// ── Token Revocation ───────────────────────────────────────────────────

/// Revoke a token by JTI. Idempotent (ON CONFLICT DO NOTHING).
pub async fn revoke_token(
    pool: &PgPool,
    jti: &str,
    user_id: &str,
    expires_at: i64,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO auth.revoked_tokens (jti, user_id, revoked_at, expires_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT (jti) DO NOTHING",
    )
    .bind(jti)
    .bind(user_id)
    .bind(now_ms())
    .bind(expires_at)
    .execute(pool)
    .await?;
    // Opportunistically drop already-expired revocations so the table stays bounded.
    let _ = cleanup_expired_revocations(pool).await;
    Ok(())
}

/// Revoke a token JTI unless it already is; `true` only for the call that
/// revoked it (atomic, so two concurrent redemptions cannot both succeed).
pub async fn revoke_token_once(
    pool: &PgPool,
    jti: &str,
    user_id: &str,
    expires_at: i64,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let row: Option<(String,)> = sqlx::query_as(
        "INSERT INTO auth.revoked_tokens (jti, user_id, revoked_at, expires_at)
         VALUES ($1, $2, $3, $4) ON CONFLICT (jti) DO NOTHING
         RETURNING jti",
    )
    .bind(jti)
    .bind(user_id)
    .bind(now_ms())
    .bind(expires_at)
    .fetch_optional(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(row.is_some())
}

/// If a token JTI has been revoked, when the revocation lapses (the token's own
/// expiry, Unix ms).
pub async fn token_revocation_expiry(pool: &PgPool, jti: &str) -> Result<Option<i64>, sqlx::Error> {
    let row: Option<(i64,)> =
        sqlx::query_as("SELECT expires_at FROM auth.revoked_tokens WHERE jti = $1")
            .bind(jti)
            .fetch_optional(pool)
            .await?;
    Ok(row.map(|(exp,)| exp))
}

/// Clean up expired revocation entries (tokens that have already expired).
pub async fn cleanup_expired_revocations(pool: &PgPool) -> Result<u64, sqlx::Error> {
    let result = sqlx::query("DELETE FROM auth.revoked_tokens WHERE expires_at < $1")
        .bind(now_ms())
        .execute(pool)
        .await?;
    Ok(result.rows_affected())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
