//! Access review storage — the `access_review` schema: campaigns, the
//! entitlements each one took stock of, and the reviewers' decisions.

use serde::Serialize;
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct CampaignRow {
    pub id: String,
    pub name: String,
    /// `in_review`, `closed` or `expired`; `open` until its entitlements are
    /// recorded, which here is never seen.
    pub status: String,
    pub reviewer_ids: Vec<String>,
    pub scope: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub closed_at: Option<i64>,
    pub expires_at: i64,
}

impl CampaignRow {
    /// Whether it still takes decisions.
    pub fn is_open(&self) -> bool {
        matches!(self.status.as_str(), "open" | "in_review")
    }
}

/// Something a user has: a role, an API key, or a place in a tenant.
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct Entitlement {
    pub user_id: String,
    pub user_name: Option<String>,
    pub entitlement_type: String,
    pub entitlement_value: String,
    pub details: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct EntitlementRow {
    pub id: String,
    pub campaign_id: String,
    pub user_id: String,
    pub user_name: Option<String>,
    pub entitlement_type: String,
    pub entitlement_value: String,
    pub details: Option<serde_json::Value>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct DecisionRow {
    pub id: String,
    pub campaign_id: String,
    pub entitlement_id: String,
    pub reviewer_id: String,
    /// `approve`, `revoke` or `flag`.
    pub decision: String,
    pub justification: Option<String>,
    pub created_at: i64,
}

/// Who has access to what right now.
macro_rules! current_entitlements {
    () => {
        "(SELECT a.user_id, NULLIF(u.display_name, '') AS user_name, 'role' AS entitlement_type,
                 a.role_id AS entitlement_value,
                 CASE WHEN r.id IS NOT NULL THEN jsonb_build_object(
                   'roleName', r.name, 'description', r.description,
                   'permissionCount', CASE jsonb_typeof(r.permissions_json)
                     WHEN 'array' THEN jsonb_array_length(r.permissions_json) ELSE 0 END) END AS details
          FROM rbac.user_role_assignments a
          LEFT JOIN auth.users u ON u.id = a.user_id
          LEFT JOIN rbac.role_definitions r ON r.id = a.role_id
          WHERE a.revoked_at IS NULL
          UNION ALL
          SELECT k.user_id, NULLIF(u.display_name, ''), 'api_key', k.key_prefix,
                 jsonb_build_object('keyId', k.id, 'keyName', k.name, 'role', k.role,
                                    'expiresAt', k.expires_at)
          FROM auth.api_keys k LEFT JOIN auth.users u ON u.id = k.user_id
          WHERE k.revoked_at IS NULL
          UNION ALL
          SELECT u.id, NULLIF(u.display_name, ''), 'tenant', u.tenant_id,
                 jsonb_build_object('email', u.email)
          FROM auth.users u) current"
    };
}

pub async fn entitlement_report(pool: &PgPool) -> Result<Vec<Entitlement>, sqlx::Error> {
    sqlx::query_as::<_, Entitlement>(concat!(
        "SELECT * FROM ",
        current_entitlements!(),
        " ORDER BY user_id, entitlement_type, entitlement_value"
    ))
    .fetch_all(pool)
    .await
}

pub struct NewCampaign<'a> {
    pub name: &'a str,
    pub reviewer_ids: &'a [String],
    pub scope: Option<&'a str>,
    pub created_by: &'a str,
    pub expires_at: i64,
}

/// Start a campaign over what everyone has at this moment; also returns how
/// many entitlements that is.
pub async fn create_campaign(
    pool: &PgPool,
    new: &NewCampaign<'_>,
) -> Result<(CampaignRow, u64), sqlx::Error> {
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = pool.begin().await?;
    let campaign = sqlx::query_as::<_, CampaignRow>(
        "INSERT INTO access_review.campaigns
           (id, name, status, reviewer_ids, scope, created_by, created_at, expires_at)
         VALUES ($1, $2, 'in_review', $3, $4, $5, $6, $7) RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(new.name)
    .bind(new.reviewer_ids)
    .bind(new.scope)
    .bind(new.created_by)
    .bind(now)
    .bind(new.expires_at)
    .fetch_one(&mut *tx)
    .await?;
    let recorded = sqlx::query(concat!(
        "INSERT INTO access_review.entitlements
           (id, campaign_id, user_id, user_name, entitlement_type, entitlement_value, details,
            created_at)
         SELECT gen_random_uuid()::text, $1, user_id, user_name, entitlement_type,
                entitlement_value, details, $2 FROM ",
        current_entitlements!()
    ))
    .bind(&campaign.id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((campaign, recorded.rows_affected()))
}

/// Mark campaigns past their time as expired.
async fn expire_stale(pool: &PgPool) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE access_review.campaigns SET status = 'expired'
         WHERE status IN ('open', 'in_review') AND expires_at < $1",
    )
    .bind(chrono::Utc::now().timestamp_millis())
    .execute(pool)
    .await?;
    Ok(())
}

/// Newest first.
pub async fn list_campaigns(
    pool: &PgPool,
    status: Option<&str>,
) -> Result<Vec<CampaignRow>, sqlx::Error> {
    expire_stale(pool).await?;
    sqlx::query_as::<_, CampaignRow>(
        "SELECT * FROM access_review.campaigns WHERE $1::text IS NULL OR status = $1
         ORDER BY created_at DESC, id DESC",
    )
    .bind(status)
    .fetch_all(pool)
    .await
}

pub async fn get_campaign(pool: &PgPool, id: &str) -> Result<Option<CampaignRow>, sqlx::Error> {
    expire_stale(pool).await?;
    sqlx::query_as::<_, CampaignRow>("SELECT * FROM access_review.campaigns WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn list_entitlements(
    pool: &PgPool,
    campaign_id: &str,
) -> Result<Vec<EntitlementRow>, sqlx::Error> {
    sqlx::query_as::<_, EntitlementRow>(
        "SELECT * FROM access_review.entitlements WHERE campaign_id = $1
         ORDER BY user_id, entitlement_type, entitlement_value",
    )
    .bind(campaign_id)
    .fetch_all(pool)
    .await
}

pub async fn list_decisions(
    pool: &PgPool,
    campaign_id: &str,
) -> Result<Vec<DecisionRow>, sqlx::Error> {
    sqlx::query_as::<_, DecisionRow>(
        "SELECT * FROM access_review.decisions WHERE campaign_id = $1 ORDER BY created_at, id",
    )
    .bind(campaign_id)
    .fetch_all(pool)
    .await
}

/// Record what a reviewer decided, replacing an earlier decision on the same
/// entitlement; `None` when the campaign has no such entitlement or no longer
/// takes decisions.
pub async fn record_decision(
    pool: &PgPool,
    campaign_id: &str,
    entitlement_id: &str,
    reviewer_id: &str,
    decision: &str,
    justification: Option<&str>,
) -> Result<Option<DecisionRow>, sqlx::Error> {
    // The campaign's row is locked, so that no decision slips in while it is
    // being closed.
    sqlx::query_as::<_, DecisionRow>(
        "WITH entitlement AS (
           SELECT e.id FROM access_review.entitlements e
           JOIN access_review.campaigns c ON c.id = e.campaign_id
           WHERE e.campaign_id = $2 AND e.id = $3 AND c.status IN ('open', 'in_review')
           FOR SHARE OF c)
         INSERT INTO access_review.decisions
           (id, campaign_id, entitlement_id, reviewer_id, decision, justification, created_at)
         SELECT $1, $2, entitlement.id, $4, $5, $6, $7 FROM entitlement
         ON CONFLICT (campaign_id, entitlement_id) DO UPDATE SET
           reviewer_id = EXCLUDED.reviewer_id, decision = EXCLUDED.decision,
           justification = EXCLUDED.justification, created_at = EXCLUDED.created_at
         RETURNING *",
    )
    .bind(uuid::Uuid::now_v7().to_string())
    .bind(campaign_id)
    .bind(entitlement_id)
    .bind(reviewer_id)
    .bind(decision)
    .bind(justification)
    .bind(chrono::Utc::now().timestamp_millis())
    .fetch_optional(pool)
    .await
}

/// What closing a campaign did.
pub struct Closed {
    pub campaign: CampaignRow,
    /// Decisions to revoke, and those carried out. A tenant membership cannot
    /// be revoked, nor what is already gone.
    pub to_revoke: i64,
    pub revoked: u64,
}

/// Close a campaign and take away the roles and API keys its reviewers decided
/// to revoke; `None` when it is not open.
pub async fn close_campaign(pool: &PgPool, id: &str) -> Result<Option<Closed>, sqlx::Error> {
    let now = chrono::Utc::now().timestamp_millis();
    let mut tx = pool.begin().await?;
    let campaign = sqlx::query_as::<_, CampaignRow>(
        "UPDATE access_review.campaigns SET status = 'closed', closed_at = $2
         WHERE id = $1 AND status IN ('open', 'in_review') AND expires_at >= $2 RETURNING *",
    )
    .bind(id)
    .bind(now)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(campaign) = campaign else {
        return Ok(None);
    };
    let to_revoke: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM access_review.decisions
         WHERE campaign_id = $1 AND decision = 'revoke'",
    )
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    let roles = sqlx::query(
        "UPDATE rbac.user_role_assignments a SET revoked_at = $2
         FROM access_review.decisions d
         JOIN access_review.entitlements e ON e.id = d.entitlement_id
         WHERE d.campaign_id = $1 AND d.decision = 'revoke' AND e.entitlement_type = 'role'
           AND a.user_id = e.user_id AND a.role_id = e.entitlement_value AND a.revoked_at IS NULL",
    )
    .bind(id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    let keys = sqlx::query(
        "UPDATE auth.api_keys k SET revoked_at = $2
         FROM access_review.decisions d
         JOIN access_review.entitlements e ON e.id = d.entitlement_id
         WHERE d.campaign_id = $1 AND d.decision = 'revoke' AND e.entitlement_type = 'api_key'
           AND k.id = e.details ->> 'keyId' AND k.revoked_at IS NULL",
    )
    .bind(id)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(Closed {
        campaign,
        to_revoke,
        revoked: roles.rows_affected() + keys.rows_affected(),
    }))
}
