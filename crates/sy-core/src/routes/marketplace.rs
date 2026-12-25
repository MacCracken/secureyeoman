//! Marketplace routes — skill browsing, publishing, and the community repo sync.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::marketplace;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/marketplace/skills", get(list_marketplace))
        .route("/api/v1/marketplace/skills/{id}", get(get_skill))
        .route("/api/v1/marketplace/{id}", get(get_marketplace_item))
        .route("/api/v1/marketplace/{id}/install", post(install_item))
        .route("/api/v1/marketplace/{id}/uninstall", post(uninstall_item))
        .route("/api/v1/marketplace/publish", post(publish_item))
        .route(
            "/api/v1/marketplace/community/status",
            get(community_status),
        )
        .route("/api/v1/marketplace/community/sync", post(community_sync))
        .route("/api/v1/marketplace", get(list_marketplace))
        .route(
            "/api/v1/marketplace/community/personalities",
            get(list_community_personalities),
        )
        .route(
            "/api/v1/marketplace/community/personalities/install",
            post(install_community_personality),
        )
        .route(
            "/api/v1/marketplace/community/personalities/avatar/{path}",
            get(community_personality_avatar),
        )
}

/// Largest page: the dashboard asks for the whole community list at once.
const MAX_PAGE: i64 = 1000;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CatalogQuery {
    query: Option<String>,
    category: Option<String>,
    installed: Option<bool>,
    /// `community` or `marketplace`; wins over `source`.
    origin: Option<String>,
    source: Option<String>,
    /// Whose install state to report; empty for the global one.
    personality_id: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// A filter's value; an empty one does not filter, as in the TS gateway.
fn given(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

/// GET /api/v1/marketplace — a page of the catalog; `{ skills, total }`.
async fn list_marketplace(
    State(state): State<AppState>,
    Query(q): Query<CatalogQuery>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let filter = marketplace::CatalogFilter {
        query: given(&q.query),
        category: given(&q.category),
        source: match q.origin.as_deref() {
            Some(origin @ ("community" | "marketplace")) => Some(origin),
            _ => given(&q.source),
        },
        installed: q.installed,
    };
    let limit = q.limit.unwrap_or(20).clamp(1, MAX_PAGE);
    let offset = q.offset.unwrap_or(0).max(0);
    match marketplace::list_items(pool, &filter, q.personality_id.as_deref(), limit, offset).await {
        Ok((items, total)) => {
            Json(serde_json::json!({ "skills": items, "total": total })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "marketplace query failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": "Internal server error"})),
            )
                .into_response()
        }
    }
}

async fn get_skill(State(state): State<AppState>, Path(id): Path<String>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match marketplace::get_skill(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::to_value(row).unwrap()).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Skill not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

async fn get_marketplace_item(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match marketplace::get_marketplace_item(pool, &id).await {
        Ok(Some(row)) => Json(serde_json::to_value(row).unwrap()).into_response(),
        Ok(None) => (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Item not found"})),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct InstallRequest {
    /// The personality to install for or remove from; absent or empty for
    /// all of them.
    personality_id: Option<String>,
}

/// Install or uninstall, then `{ message }`; 404 for an unknown item or
/// personality.
async fn change_install(
    state: &AppState,
    id: &str,
    body: Option<Json<InstallRequest>>,
    install: bool,
) -> axum::response::Response {
    let error = |status: StatusCode, message: &str| {
        (status, Json(serde_json::json!({ "error": message }))).into_response()
    };
    let internal = |e: sqlx::Error| {
        tracing::error!(error = %e, "marketplace install change failed");
        error(StatusCode::INTERNAL_SERVER_ERROR, "Internal server error")
    };
    let Some(pool) = state.db() else {
        return error(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };
    let personality_id = body
        .and_then(|Json(b)| b.personality_id)
        .filter(|id| !id.is_empty());
    let (done, message) = if install {
        if let Some(personality) = &personality_id {
            match crate::db::soul::get_personality(pool, personality, "default").await {
                Ok(Some(_)) => {}
                Ok(None) => return error(StatusCode::NOT_FOUND, "Personality not found"),
                Err(e) => return internal(e),
            }
        }
        (
            marketplace::install_item(pool, id, personality_id.as_deref()).await,
            "Skill installed",
        )
    } else {
        (
            marketplace::uninstall_item(pool, id, personality_id.as_deref()).await,
            "Skill uninstalled",
        )
    };
    match done {
        Ok(true) => Json(serde_json::json!({ "message": message })).into_response(),
        Ok(false) => error(StatusCode::NOT_FOUND, "Item not found"),
        Err(e) => internal(e),
    }
}

/// POST /api/v1/marketplace/{id}/install — `{ message }`.
async fn install_item(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Option<Json<InstallRequest>>,
) -> impl IntoResponse {
    change_install(&state, &id, body, true).await
}

/// POST /api/v1/marketplace/{id}/uninstall — `{ message }`.
async fn uninstall_item(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Option<Json<InstallRequest>>,
) -> impl IntoResponse {
    change_install(&state, &id, body, false).await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PublishRequest {
    name: String,
    description: Option<String>,
    version: Option<String>,
    category: Option<String>,
    #[serde(default = "empty_tools")]
    tools: serde_json::Value,
    instructions: Option<String>,
}
fn empty_tools() -> serde_json::Value {
    serde_json::json!([])
}

async fn publish_item(
    State(state): State<AppState>,
    Json(body): Json<PublishRequest>,
) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let id = uuid::Uuid::now_v7().to_string();
    match marketplace::publish_item(
        pool,
        &id,
        &body.name,
        body.description.as_deref(),
        body.version.as_deref(),
        body.category.as_deref(),
        &body.tools,
        body.instructions.as_deref(),
    )
    .await
    {
        Ok(row) => (
            StatusCode::CREATED,
            Json(serde_json::to_value(row).unwrap()),
        )
            .into_response(),
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": e.to_string()})),
        )
            .into_response(),
    }
}

/// GET /api/v1/marketplace/community/status — the TS shape:
/// `{ communityRepoPath, skillCount, lastSyncedAt }`.
async fn community_status(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match marketplace::community_status(pool).await {
        Ok((skill_count, last_synced_at)) => Json(serde_json::json!({
            "communityRepoPath": crate::community::repo_path(),
            "skillCount": skill_count,
            "lastSyncedAt": last_synced_at,
        }))
        .into_response(),
        Err(e) => {
            tracing::error!(error = %e, "community status query failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": "Internal server error"})),
            )
                .into_response()
        }
    }
}

/// Personality sexes the soul accepts (the TS `PersonalitySchema`).
const PERSONALITY_SEXES: &[&str] = &["male", "female", "non-binary", "unspecified"];

/// Split a personality markdown file into its frontmatter and body.
fn split_frontmatter(content: &str) -> Option<(&str, &str)> {
    let rest = content.strip_prefix("---")?;
    let rest = rest
        .strip_prefix("\r\n")
        .or_else(|| rest.strip_prefix('\n'))?;
    let end = rest.find("\n---")?;
    let frontmatter = rest[..end].trim_end_matches('\r');
    let after = &rest[end + "\n---".len()..];
    let body = after.split_once('\n').map_or("", |(_, body)| body);
    Some((frontmatter, body))
}

/// A frontmatter value, unquoted (the TS `parseFrontmatter` for one key).
fn frontmatter_value<'a>(frontmatter: &'a str, key: &str) -> Option<&'a str> {
    frontmatter.lines().find_map(|line| {
        let line = line.trim();
        if line.starts_with('#') {
            return None;
        }
        let (k, v) = line.split_once(':')?;
        (k.trim() == key).then(|| unquote(v.trim()))
    })
}

fn unquote(value: &str) -> &str {
    ['"', '\'']
        .iter()
        .find_map(|q| value.strip_prefix(*q)?.strip_suffix(*q))
        .unwrap_or(value)
}

/// Traits as the TS `parseTraits` read them: `- **Key**: value` lines, then
/// any frontmatter `traits` keys without a value, mapped to themselves.
fn community_traits(
    content: &str,
    frontmatter: &str,
) -> serde_json::Map<String, serde_json::Value> {
    let mut traits = serde_json::Map::new();
    for line in content.lines() {
        let Some(rest) = line.strip_prefix('-') else {
            continue;
        };
        if !rest.starts_with(char::is_whitespace) {
            continue;
        }
        let Some((key, value)) = rest
            .trim_start()
            .strip_prefix("**")
            .and_then(|r| r.split_once("**:"))
        else {
            continue;
        };
        let value = value.trim();
        if key.is_empty() || key.contains('*') || value.is_empty() {
            continue;
        }
        traits.insert(
            key.trim().to_string(),
            serde_json::Value::String(value.to_string()),
        );
    }
    let keys = frontmatter_value(frontmatter, "traits").unwrap_or_default();
    let keys = keys.trim_start_matches('[').trim_end_matches(']');
    for key in keys
        .split(',')
        .map(|k| unquote(k.trim()))
        .filter(|k| !k.is_empty())
    {
        traits
            .entry(key.to_string())
            .or_insert_with(|| serde_json::Value::String(key.to_string()));
    }
    traits
}

/// A synced personality in the dashboard's `CommunityPersonality` shape; its
/// `filename` is the opaque id the install endpoint takes back.
fn community_personality_json(row: &marketplace::CommunityPersonalityRow) -> serde_json::Value {
    let content = row.instructions.as_deref().unwrap_or_default();
    let (frontmatter, body) = split_frontmatter(content).unwrap_or(("", content));
    let category = row.category.as_deref().unwrap_or_default();
    let mut personality = serde_json::json!({
        "name": row.name,
        "description": row.description.as_deref().unwrap_or_default(),
        "category": category.strip_prefix("personality:").unwrap_or(category),
        "author": row.author.as_deref().unwrap_or_default(),
        "version": row.version.as_deref().unwrap_or_default(),
        "traits": community_traits(content, frontmatter),
        "filename": row.id,
        "systemPrompt": body.trim(),
    });
    if let Some(sex) = frontmatter_value(frontmatter, "sex") {
        personality["sex"] = serde_json::Value::String(sex.to_string());
    }
    personality
}

/// GET /api/v1/marketplace/community/personalities — the personalities the
/// community sync stored; `{ personalities }`.
async fn list_community_personalities(State(state): State<AppState>) -> impl IntoResponse {
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    match marketplace::list_community_personalities(pool).await {
        Ok(rows) => {
            let personalities: Vec<_> = rows.iter().map(community_personality_json).collect();
            Json(serde_json::json!({ "personalities": personalities })).into_response()
        }
        Err(e) => {
            tracing::error!(error = %e, "community personalities query failed");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(serde_json::json!({"error": "Internal server error"})),
            )
                .into_response()
        }
    }
}

#[derive(Deserialize)]
struct InstallPersonalityRequest {
    #[serde(default)]
    filename: String,
}

/// POST /api/v1/marketplace/community/personalities/install — create a soul
/// personality from a synced community one; 201 `{ personality }`.
async fn install_community_personality(
    State(state): State<AppState>,
    Json(body): Json<InstallPersonalityRequest>,
) -> impl IntoResponse {
    if body.filename.is_empty() {
        return (
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({"error": "filename is required"})),
        )
            .into_response();
    }
    let Some(pool) = state.db() else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "Database not available"})),
        )
            .into_response();
    };
    let internal = |e: sqlx::Error| {
        tracing::error!(error = %e, "community personality install failed");
        (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(serde_json::json!({"error": "Internal server error"})),
        )
            .into_response()
    };
    let row = match marketplace::get_community_personality(pool, &body.filename).await {
        Ok(Some(row)) => row,
        Ok(None) => {
            return (
                StatusCode::NOT_FOUND,
                Json(serde_json::json!({"error": "Community personality not found"})),
            )
                .into_response();
        }
        Err(e) => return internal(e),
    };
    let community = community_personality_json(&row);
    let sex = community["sex"]
        .as_str()
        .filter(|s| PERSONALITY_SEXES.contains(s))
        .unwrap_or("unspecified");
    let description = format!(
        "[community:{}] {}",
        community["category"].as_str().unwrap_or_default(),
        community["description"].as_str().unwrap_or_default()
    );
    let input = crate::db::soul::PersonalityInput {
        name: Some(row.name.clone()),
        description: Some(description),
        system_prompt: community["systemPrompt"].as_str().map(str::to_string),
        traits: community["traits"].as_object().cloned(),
        sex: Some(sex.to_string()),
        ..Default::default()
    };
    let id = uuid::Uuid::now_v7().to_string();
    match crate::db::soul::create_personality(pool, &id, &input, "default").await {
        Ok(personality) => (
            StatusCode::CREATED,
            Json(serde_json::json!({ "personality": personality })),
        )
            .into_response(),
        Err(e) => internal(e),
    }
}

/// GET /api/v1/marketplace/community/personalities/avatar/{path} — the sync
/// stores no avatars, so there are none to serve.
async fn community_personality_avatar(Path(_path): Path<String>) -> impl IntoResponse {
    (
        StatusCode::NOT_FOUND,
        Json(serde_json::json!({"error": "Avatar not found"})),
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SyncRequest {
    #[serde(default)]
    repo_url: Option<String>,
}

/// POST /api/v1/marketplace/community/sync — mirror the community repository
/// into the catalog; answers with the counts and the errors.
async fn community_sync(
    State(state): State<AppState>,
    auth: Option<axum::Extension<crate::auth::middleware::AuthContext>>,
    body: Option<Json<SyncRequest>>,
) -> impl IntoResponse {
    let refuse = |status: StatusCode, message: &str| {
        (status, Json(serde_json::json!({ "error": message }))).into_response()
    };
    let Some(pool) = state.db() else {
        return refuse(StatusCode::SERVICE_UNAVAILABLE, "Database not available");
    };

    // A repository chosen at run time makes the server fetch arbitrary git
    // URLs: only when the security policy allows it (as in the TS gateway).
    let requested = body
        .and_then(|Json(b)| b.repo_url)
        .filter(|url| !url.is_empty());
    let allowed = crate::routes::security::policy_allows(pool, "allowCommunityGitFetch").await;
    if requested.is_some() && !allowed {
        return refuse(
            StatusCode::FORBIDDEN,
            "Community git fetch is disabled by security policy",
        );
    }
    // A local repository is the server's own filesystem: admins only.
    let is_admin = auth.is_some_and(|axum::Extension(a)| a.role == "admin");
    if requested
        .as_deref()
        .is_some_and(|url| url.starts_with("file://"))
        && !is_admin
    {
        return refuse(
            StatusCode::FORBIDDEN,
            "Only admins may sync from a local repository",
        );
    }
    let policy = if allowed {
        crate::db::security::policy_value(pool, "communityGitUrl")
            .await
            .and_then(|url| url.as_str().map(str::to_string))
    } else {
        None
    };
    let url = crate::community::resolve_url(requested, policy);
    if !url.starts_with("https://") && !url.starts_with("file://") {
        return refuse(
            StatusCode::BAD_REQUEST,
            "Git URL must use https:// or file:// protocol",
        );
    }
    let repo = crate::community::repo_path();
    Json(crate::community::sync(pool, &url, std::path::Path::new(&repo)).await).into_response()
}

#[cfg(test)]
mod tests {
    use super::{community_traits, frontmatter_value, split_frontmatter};

    const PERSONALITY: &str = "---\nname: \"Ares\"\ntraits: [warm, \"direct\"]\nsex: female\n# a comment: ignored\n---\nYou are Ares.\n\n- **humor**: dry\n- **warm**: very\n-**bad**: no space\n";

    #[test]
    fn frontmatter_splits_from_the_system_prompt() {
        let (frontmatter, body) = split_frontmatter(PERSONALITY).unwrap();
        assert_eq!(frontmatter_value(frontmatter, "name"), Some("Ares"));
        assert_eq!(frontmatter_value(frontmatter, "sex"), Some("female"));
        assert_eq!(frontmatter_value(frontmatter, "a comment"), None);
        assert!(body.starts_with("You are Ares."));
        let crlf = PERSONALITY.replace('\n', "\r\n");
        let (frontmatter, _) = split_frontmatter(&crlf).unwrap();
        assert_eq!(frontmatter_value(frontmatter, "sex"), Some("female"));
        assert!(split_frontmatter("no frontmatter").is_none());
    }

    #[test]
    fn traits_come_from_the_body_then_the_frontmatter() {
        let (frontmatter, _) = split_frontmatter(PERSONALITY).unwrap();
        let traits = community_traits(PERSONALITY, frontmatter);
        assert_eq!(traits["humor"], "dry");
        assert_eq!(traits["warm"], "very", "a body value wins");
        assert_eq!(traits["direct"], "direct", "a bare key maps to itself");
        assert!(!traits.contains_key("bad"));
    }
}
