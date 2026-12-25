//! Security policy storage — `security.policy`.

use sqlx::PgPool;

/// The stored security policy (`security.policy`, key `security_policy`);
/// `None` when there is none, an error when it is not an object.
pub async fn stored_policy(pool: &PgPool) -> Result<Option<serde_json::Value>, sqlx::Error> {
    let stored: Option<(String,)> =
        sqlx::query_as("SELECT value FROM security.policy WHERE key = 'security_policy'")
            .fetch_optional(pool)
            .await?;
    stored
        .map(|(json,)| serde_json::from_str::<serde_json::Map<_, _>>(&json).map(Into::into))
        .transpose()
        .map_err(|e| sqlx::Error::Decode(e.into()))
}

/// One field of the stored security policy; `None` when it is not set or the
/// policy is missing or unreadable.
pub async fn policy_value(pool: &PgPool, field: &str) -> Option<serde_json::Value> {
    let policy = stored_policy(pool).await.unwrap_or(None)?;
    policy.get(field).cloned()
}

/// Whether the stored security policy turns `flag` on. Flags default to off,
/// including when the policy is missing or unreadable.
pub async fn policy_allows(pool: &PgPool, flag: &str) -> bool {
    policy_value(pool, flag)
        .await
        .and_then(|value| value.as_bool())
        .unwrap_or(false)
}
