//! Which account an integration request uses, and what the active personality
//! may do with it (TS `integrationAccess`):
//!
//! - `suggest` — read only (the default, as in TS and the dashboard);
//! - `draft` — prepare work a human then sends (Gmail drafts, GitHub
//!   issues); other writes answer with a preview of what would be done;
//! - `auto` — act.
//!
//! The accounts of a platform are the one configured through the environment,
//! which goes by the platform's name, and the enabled integrations by their
//! ids. The first entry of the personality's `body.integrationAccess` that
//! names one of them picks the account and its mode together, so a mode never
//! applies to another account's credentials. Without such an entry the first
//! account is used, read only.
//!
//! That is how Gmail, GitHub and Twitter work. The TS gateway did not limit
//! writes to the other platforms: there an account that the list does not name
//! may write, and one that it names needs `auto` ([`account_for_write`]).

use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::PgPool;

use super::upstream::{Refusal, env_value, refuse};
use crate::db::integrations;
use crate::state::AppState;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessMode {
    Suggest,
    Draft,
    Auto,
}

impl AccessMode {
    fn parse(s: &str) -> Option<Self> {
        match s {
            "suggest" => Some(Self::Suggest),
            "draft" => Some(Self::Draft),
            "auto" => Some(Self::Auto),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Suggest => "suggest",
            Self::Draft => "draft",
            Self::Auto => "auto",
        }
    }
}

/// The credentials a request uses. No `Debug`: `config` holds secrets.
pub struct Account {
    /// The integration's id, or the platform's name for environment credentials.
    pub id: String,
    pub config: Value,
    pub mode: AccessMode,
    /// Whether the access list names this account.
    pub listed: bool,
}

impl Account {
    /// The first of `fields` that is set.
    pub fn credential(&self, fields: &[&str]) -> Option<&str> {
        fields
            .iter()
            .filter_map(|field| self.config.get(field)?.as_str())
            .find(|value| !value.is_empty())
    }

    /// As [`Self::credential`], refusing the request when none is set.
    pub fn require(&self, fields: &[&str]) -> Result<&str, Refusal> {
        self.credential(fields).ok_or_else(|| {
            refuse(
                StatusCode::BAD_REQUEST,
                format!("Integration {} has no {} configured", self.id, fields[0]),
            )
        })
    }

    /// Add to a provider's profile which account it is and what may be done
    /// with it.
    pub fn describe(&self, mut profile: Value) -> Value {
        if let Some(profile) = profile.as_object_mut() {
            profile.insert("mode".into(), self.mode.as_str().into());
            profile.insert("integrationId".into(), self.id.as_str().into());
        }
        profile
    }
}

/// The platforms whose writes TS limited to what an access list grants.
const READ_ONLY_UNLESS_GRANTED: &[&str] = &["github", "gmail", "twitter"];

/// The account a request to `platform` uses.
pub async fn account(state: &AppState, platform: &str) -> Result<Account, Refusal> {
    find(state, platform, None).await
}

/// The account of the platform, or the one with this id.
async fn find(state: &AppState, platform: &str, id: Option<&str>) -> Result<Account, Refusal> {
    let mut candidates: Vec<(String, Value)> = env_config(platform)
        .map(|config| (platform.to_string(), config))
        .into_iter()
        .collect();
    let mut access = Value::Null;
    if let Some(pool) = state.db() {
        let failed = |e: sqlx::Error| refuse(StatusCode::INTERNAL_SERVER_ERROR, e.to_string());
        candidates.extend(
            integrations::list_enabled_by_platform(pool, platform)
                .await
                .map_err(failed)?
                .into_iter()
                .map(|row| (row.id, row.config)),
        );
        access = active_access_list(pool).await.map_err(failed)?;
    } else if candidates.is_empty() {
        return Err(refuse(
            StatusCode::SERVICE_UNAVAILABLE,
            "Database not available",
        ));
    }
    if let Some(id) = id {
        candidates.retain(|(candidate, _)| candidate == id);
    }
    select(candidates, &access).ok_or_else(|| {
        refuse(
            StatusCode::NOT_FOUND,
            format!("No enabled {platform} integration found"),
        )
    })
}

/// The account for a write to a platform whose writes TS did not limit: refused
/// when the access list names the account with a mode other than `auto`, which
/// the dashboard describes as never acting, or not without approval.
pub async fn account_for_write(state: &AppState, platform: &str) -> Result<Account, Refusal> {
    account_for_sending(state, platform, None).await
}

/// The account of the platform, or the one with this id, for a message, on any
/// platform: Gmail, GitHub and Twitter need the access list to say `auto`.
pub async fn account_for_sending(
    state: &AppState,
    platform: &str,
    id: Option<&str>,
) -> Result<Account, Refusal> {
    let account = find(state, platform, id).await?;
    let limited = account.listed || READ_ONLY_UNLESS_GRANTED.contains(&platform);
    if limited && account.mode != AccessMode::Auto {
        return Err(refuse(
            StatusCode::FORBIDDEN,
            format!(
                "The access mode of this {platform} account is '{}' — changing anything with it \
                 requires 'auto' mode.",
                account.mode.as_str()
            ),
        ));
    }
    Ok(account)
}

/// The access list of the active personality, `null` when there is none.
async fn active_access_list(pool: &PgPool) -> Result<Value, sqlx::Error> {
    let access: Option<Option<Value>> = sqlx::query_scalar(
        "SELECT body->'integrationAccess' FROM soul.personalities
         WHERE is_active = true ORDER BY updated_at DESC LIMIT 1",
    )
    .fetch_optional(pool)
    .await?;
    Ok(access.flatten().unwrap_or_default())
}

fn select(mut candidates: Vec<(String, Value)>, access: &Value) -> Option<Account> {
    let named = access.as_array().into_iter().flatten().find_map(|entry| {
        let id = entry.get("id")?.as_str()?;
        let index = candidates
            .iter()
            .position(|(candidate, _)| candidate == id)?;
        let mode = entry.get("mode").and_then(Value::as_str);
        Some((
            index,
            mode.and_then(AccessMode::parse)
                .unwrap_or(AccessMode::Suggest),
        ))
    });
    let (index, mode) = named.unwrap_or((0, AccessMode::Suggest));
    if index >= candidates.len() {
        return None;
    }
    let (id, config) = candidates.swap_remove(index);
    Some(Account {
        id,
        config,
        mode,
        listed: named.is_some(),
    })
}

/// The credentials the environment holds for `platform`, under the keys a
/// stored integration uses. Read for every request: the secrets API changes
/// the environment of the running server.
fn env_config(platform: &str) -> Option<Value> {
    let single = |field: &str, var: &str| Some(json!({ field: env_value(var)? }));
    match platform {
        "github" => single("accessToken", "GITHUB_TOKEN"),
        "gmail" => single("accessToken", "GMAIL_OAUTH_TOKEN"),
        "googlecalendar" => single("accessToken", "GOOGLE_CALENDAR_OAUTH_TOKEN"),
        "linear" => single("apiKey", "LINEAR_API_KEY"),
        "notion" => single("apiKey", "NOTION_API_KEY"),
        "todoist" => single("apiToken", "TODOIST_API_KEY"),
        // Used for every operation, so it goes in as the token that may write.
        "twitter" => single("oauth2AccessToken", "TWITTER_BEARER_TOKEN"),
        "jira" => Some(json!({
            "instanceUrl": env_value("JIRA_BASE_URL")?,
            "email": env_value("JIRA_EMAIL")?,
            "apiToken": env_value("JIRA_API_TOKEN")?,
        })),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The account `access` picks among the environment's and two stored ones.
    fn picked(access: Value) -> (String, AccessMode) {
        let candidates = ["gmail", "int-1", "int-2"]
            .map(|id| {
                (
                    id.to_string(),
                    json!({ "accessToken": format!("{id}-token") }),
                )
            })
            .to_vec();
        let account = select(candidates, &access).unwrap();
        // The credentials are those of the account that was named.
        assert_eq!(
            account.credential(&["accessToken"]),
            Some(format!("{}-token", account.id).as_str())
        );
        (account.id, account.mode)
    }

    #[test]
    fn an_access_entry_picks_the_account_and_its_mode_together() {
        let pick = |id: &str, mode| (id.to_string(), mode);
        for nothing in [
            json!(null),
            json!([]),
            json!([{"id": "other", "mode": "auto"}]),
        ] {
            assert_eq!(picked(nothing), pick("gmail", AccessMode::Suggest));
        }
        assert_eq!(
            picked(json!([{"id": "int-2", "mode": "auto"}])),
            pick("int-2", AccessMode::Auto)
        );
        assert_eq!(
            picked(json!([{"id": "gmail", "mode": "draft"}])),
            pick("gmail", AccessMode::Draft)
        );
        // An entry for an account this server cannot use (an OAuth token id)
        // grants nothing to another one; the next entry that fits decides.
        assert_eq!(
            picked(json!([
                {"id": "oauth-token", "mode": "auto"},
                {"id": "int-1", "mode": "draft"},
                {"id": "int-2", "mode": "auto"},
            ])),
            pick("int-1", AccessMode::Draft)
        );
        // An unknown mode grants nothing.
        assert_eq!(
            picked(json!([{"id": "int-1", "mode": "yolo"}])),
            pick("int-1", AccessMode::Suggest)
        );
        assert!(select(Vec::new(), &json!([{"id": "gmail", "mode": "auto"}])).is_none());
    }

    #[test]
    fn a_credential_is_the_first_field_with_a_value() {
        let account = Account {
            id: "int-1".into(),
            config: json!({"accessToken": "", "personalAccessToken": "ghp"}),
            mode: AccessMode::Suggest,
            listed: false,
        };
        assert_eq!(
            account.credential(&["accessToken", "personalAccessToken"]),
            Some("ghp")
        );
        let (status, body) = account.require(&["apiKey"]).unwrap_err();
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(body["error"], "Integration int-1 has no apiKey configured");
    }
}
