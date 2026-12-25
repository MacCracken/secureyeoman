//! Who a token or an API key speaks for at the moment it is used.
//!
//! A token names the role its owner had when it was issued. Since then an
//! administrator may have assigned the owner another role, changed what a
//! custom role grants, or the identity provider may have deactivated the user
//! over SCIM. All of that applies from the next request on, so it is looked up
//! each time instead of being read from the token.

use std::time::Duration;

use axum::http::StatusCode;

use crate::auth::jwt::{TokenClaims, validate_token};
use crate::auth::middleware::{AuthContext, AuthMethod};
use crate::auth::permissions::{builtin_grants, canonical_role, is_builtin_role, parse_permission};
use crate::db::auth;
use crate::db::users::BUILTIN_ADMIN;
use crate::state::{AppState, MCP_SERVICE_USER};

/// The user of a break-glass session.
pub const BREAK_GLASS_USER: &str = "break_glass";

/// Whether a user's role is fixed. The configured administrator and emergency
/// access must not be able to lock themselves out.
pub fn has_fixed_role(user_id: &str) -> bool {
    [BUILTIN_ADMIN, BREAK_GLASS_USER].contains(&user_id)
}

/// The role a principal acts with.
#[derive(Debug, Clone)]
pub struct Principal {
    /// In its canonical spelling.
    pub role: String,
    /// What a custom role grants; empty for a built-in one.
    pub role_grants: Vec<String>,
}

/// Why a token or a user is refused.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Refusal {
    /// Not a valid access token.
    Invalid(&'static str),
    Revoked,
    /// The user was deactivated over SCIM.
    Deactivated,
    /// The database could not say. Refused all the same: a logged-out token or
    /// a deactivated user cannot be told apart from a live one.
    Unavailable(&'static str),
}

impl Refusal {
    pub fn status(self) -> StatusCode {
        match self {
            Self::Unavailable(_) => StatusCode::SERVICE_UNAVAILABLE,
            _ => StatusCode::UNAUTHORIZED,
        }
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::Invalid(why) | Self::Unavailable(why) => why,
            Self::Revoked => "Token has been revoked",
            Self::Deactivated => "This account has been deactivated",
        }
    }
}

/// Check a bearer token: a live, unrevoked access token of a user who may
/// still use the server.
pub async fn authenticate(
    state: &AppState,
    token: &str,
) -> Result<(TokenClaims, Principal), Refusal> {
    let claims = validate_token(state.jwt_config(), token)
        .map_err(|_| Refusal::Invalid("Invalid or expired token"))?;
    if claims.token_type != "access" {
        return Err(Refusal::Invalid("Not an access token"));
    }
    not_revoked(state, &claims.jti).await?;
    let principal = resolve(state, &claims.sub, &claims.role).await?;
    Ok((claims, principal))
}

async fn not_revoked(state: &AppState, jti: &str) -> Result<(), Refusal> {
    match state.is_token_revoked(jti).await {
        Ok(false) => Ok(()),
        Ok(true) => Err(Refusal::Revoked),
        Err(_) => Err(Refusal::Unavailable(
            "Token revocation status is unavailable",
        )),
    }
}

/// How often an open connection is held against what its user may do by now.
const RECHECK_EVERY: Duration = Duration::from_secs(30);

/// Completes when a connection opened with `auth` has to end, because the
/// token was revoked, or the user was deactivated or has other rights now. That
/// the token runs out is no reason: its user may well be signed in still, with
/// a newer one, and would be cut off in the middle of their work.
pub async fn access_lost(state: AppState, auth: AuthContext) {
    loop {
        tokio::time::sleep(RECHECK_EVERY).await;
        match is_unchanged(&state, &auth).await {
            // Nobody is cut off because the database is down for a moment.
            Ok(true) | Err(Refusal::Unavailable(_)) => {}
            Ok(false) | Err(_) => return,
        }
    }
}

async fn is_unchanged(state: &AppState, auth: &AuthContext) -> Result<bool, Refusal> {
    if auth.user_id == MCP_SERVICE_USER && auth.auth_method == AuthMethod::ApiKey {
        // Its key is configured, so nothing changes before the next start.
        return Ok(true);
    }
    if let Some(jti) = &auth.jti {
        not_revoked(state, jti).await?;
    }
    let (now, scope) = match state.db() {
        Some(pool) if auth.auth_method == AuthMethod::ApiKey => {
            resolve_api_key(pool, &auth.user_id, &auth.base_role).await?
        }
        _ => {
            let now = resolve(state, &auth.user_id, &auth.base_role).await?;
            (now, auth.permissions.clone())
        }
    };
    Ok(now.role == auth.role && now.role_grants == auth.role_grants && scope == auth.permissions)
}

/// The role a user acts with: the one an administrator assigned, else `role`.
pub async fn resolve(state: &AppState, user_id: &str, role: &str) -> Result<Principal, Refusal> {
    let Some(pool) = state.db() else {
        // Nobody can have been assigned or deactivated, and no role defined.
        return Ok(Principal {
            role: canonical_role(role),
            role_grants: Vec::new(),
        });
    };
    let assigned = assigned_role(pool, user_id).await?;
    let role = assigned.unwrap_or_else(|| canonical_role(role));
    let role_grants = custom_grants(pool, &role).await?;
    Ok(Principal { role, role_grants })
}

/// The role an API key acts with, which is the one it was made for, and its
/// scope: a key never grants more than the role its owner was assigned.
pub async fn resolve_api_key(
    pool: &sqlx::PgPool,
    owner: &str,
    role: &str,
) -> Result<(Principal, Vec<String>), Refusal> {
    let scope = match assigned_role(pool, owner).await? {
        None => Vec::new(),
        Some(role) => {
            let mut scope = builtin_grants(&role);
            scope.extend(custom_grants(pool, &role).await?);
            if scope.is_empty() {
                // An empty scope would mean "no limit".
                return Err(Refusal::Invalid("The owner of this key has no access"));
            }
            scope
        }
    };
    let role = canonical_role(role);
    let role_grants = custom_grants(pool, &role).await?;
    Ok((Principal { role, role_grants }, scope))
}

fn unavailable(e: sqlx::Error) -> Refusal {
    tracing::error!(error = %e, "could not look up an account; refusing it");
    Refusal::Unavailable("The account's status is unavailable")
}

/// The role assigned to a user, if any; a refusal when SCIM deactivated them.
async fn assigned_role(pool: &sqlx::PgPool, user_id: &str) -> Result<Option<String>, Refusal> {
    if has_fixed_role(user_id) {
        return Ok(None);
    }
    let standing = auth::user_standing(pool, user_id)
        .await
        .map_err(unavailable)?;
    if standing.scim_active == Some(false) {
        return Err(Refusal::Deactivated);
    }
    Ok(standing.assigned_role.as_deref().map(canonical_role))
}

/// What a custom role grants, inherited grants included. Nothing for a role
/// that does not exist, and nothing for a permission that cannot be enforced.
async fn custom_grants(pool: &sqlx::PgPool, role: &str) -> Result<Vec<String>, Refusal> {
    if is_builtin_role(role) {
        return Ok(Vec::new());
    }
    let mut grants = Vec::new();
    for (id, permissions) in auth::role_lineage(pool, role).await.map_err(unavailable)? {
        let role = canonical_role(&id);
        if is_builtin_role(&role) {
            grants.extend(builtin_grants(&role));
            continue;
        }
        let permissions = permissions.as_ref().and_then(|p| p.as_array());
        for (resource, actions) in permissions
            .into_iter()
            .flatten()
            .filter_map(|p| parse_permission(p).ok())
        {
            grants.push(format!("{resource}:{}", actions.join(",")));
        }
    }
    Ok(grants)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{Instant, timeout};

    #[tokio::test(start_paused = true)]
    async fn a_connection_ends_with_its_token_and_not_before() {
        let state = AppState::new(crate::types::CoreConfig::default());
        let auth = AuthContext {
            user_id: "u".into(),
            role: "viewer".into(),
            role_grants: vec![],
            base_role: "viewer".into(),
            permissions: vec!["tasks:read".into()],
            auth_method: AuthMethod::Jwt,
            jti: Some("j".into()),
            exp: Some(0),
        };
        let mut lost = Box::pin(access_lost(state.clone(), auth));
        let a_day = Duration::from_secs(86_400);
        assert!(timeout(a_day, &mut lost).await.is_err());
        state.revoke_token("j", "u", i64::MAX).await;
        let revoked = Instant::now();
        lost.await;
        assert!(revoked.elapsed() <= RECHECK_EVERY);
    }

    #[tokio::test]
    async fn the_mcp_service_keeps_its_connection() {
        let state = AppState::new(crate::types::CoreConfig::default()).with_mcp_api_key("key");
        let auth = state.validate_api_key("key").await.unwrap();
        assert_eq!(is_unchanged(&state, &auth).await, Ok(true));
    }
}
