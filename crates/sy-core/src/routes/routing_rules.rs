//! Routing rules routes — rule CRUD and the dry run (TS
//! `routing-rules-routes.ts`). Nothing in sy-core applies rules to messages
//! yet: `/test` evaluates one rule against the message in the request.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::Deserialize;

use crate::db::routing_rules::{self, RoutingRuleRow, RulePatch};
use crate::routes::Page;
use crate::routes::respond::{db_unavailable, error, internal_error};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/routing-rules", get(list_rules).post(create_rule))
        .route(
            "/api/v1/routing-rules/{id}",
            get(get_rule).put(update_rule).delete(delete_rule),
        )
        .route("/api/v1/routing-rules/{id}/test", post(test_rule))
        // /api/v1/integrations/routing-rules aliases
        .route(
            "/api/v1/integrations/routing-rules",
            get(list_rules).post(create_rule),
        )
        .route(
            "/api/v1/integrations/routing-rules/{id}",
            get(get_rule).put(update_rule).delete(delete_rule),
        )
}

const DIRECTIONS: &[&str] = &["inbound", "outbound", "both"];
const ACTIONS: &[&str] = &["forward", "reply", "personality", "notify"];

fn not_found(id: &str) -> Response {
    error(
        StatusCode::NOT_FOUND,
        format!("Routing rule not found: {id}"),
    )
}

/// The fields that must hold for a rule to be evaluated at all.
fn validate(rule: &RulePatch) -> Result<(), String> {
    if rule.name.as_deref().is_some_and(|n| n.trim().is_empty()) {
        return Err("name is required".to_string());
    }
    for (field, value, allowed) in [
        ("actionType", &rule.action_type, ACTIONS),
        ("triggerDirection", &rule.trigger_direction, DIRECTIONS),
    ] {
        if let Some(v) = value
            && !allowed.contains(&v.as_str())
        {
            return Err(format!("{field} must be one of: {}", allowed.join(", ")));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct ListQuery {
    enabled: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/routing-rules — in evaluation order; `{ rules, total }`.
async fn list_rules(State(state): State<AppState>, Query(q): Query<ListQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    let enabled = q.enabled.map(|e| e == "true");
    match routing_rules::list_rules(pool, enabled, page.limit(20), page.offset()).await {
        Ok((rules, total)) => {
            Json(serde_json::json!({ "rules": rules, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

async fn get_rule(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match routing_rules::get_rule(pool, &id).await {
        Ok(Some(rule)) => Json(rule).into_response(),
        Ok(None) => not_found(&id),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/routing-rules — 201 with the rule.
async fn create_rule(State(state): State<AppState>, Json(body): Json<RulePatch>) -> Response {
    if body.action_type.is_none() {
        return error(StatusCode::BAD_REQUEST, "actionType is required");
    }
    if body.name.is_none() {
        return error(StatusCode::BAD_REQUEST, "name is required");
    }
    if let Err(message) = validate(&body) {
        return error(StatusCode::BAD_REQUEST, &message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let id = uuid::Uuid::now_v7().to_string();
    match routing_rules::create_rule(pool, &id, &body).await {
        Ok(rule) => (StatusCode::CREATED, Json(rule)).into_response(),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/routing-rules/{id} — partial update; the updated rule.
async fn update_rule(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RulePatch>,
) -> Response {
    if let Err(message) = validate(&body) {
        return error(StatusCode::BAD_REQUEST, &message);
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match routing_rules::update_rule(pool, &id, &body).await {
        Ok(Some(rule)) => Json(rule).into_response(),
        Ok(None) => not_found(&id),
        Err(e) => internal_error(e),
    }
}

async fn delete_rule(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match routing_rules::delete_rule(pool, &id).await {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => not_found(&id),
        Err(e) => internal_error(e),
    }
}

/// The message to evaluate a rule against.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct DryRun {
    platform: String,
    integration_id: Option<String>,
    chat_id: Option<String>,
    sender_id: Option<String>,
    text: String,
    direction: Option<String>,
}

/// Longest pattern compiled as a regex, and how much of a value it sees.
const MAX_PATTERN_CHARS: usize = 500;
const MAX_VALUE_CHARS: usize = 10_000;

/// A null pattern matches everything; one that is too long or not a valid
/// regex is matched as a literal substring.
fn matches_pattern(pattern: Option<&str>, value: &str) -> bool {
    let Some(pattern) = pattern else {
        return true;
    };
    if pattern.chars().count() > MAX_PATTERN_CHARS {
        return value.contains(pattern);
    }
    let end = value
        .char_indices()
        .nth(MAX_VALUE_CHARS)
        .map_or(value.len(), |(i, _)| i);
    match regex::RegexBuilder::new(pattern)
        .case_insensitive(true)
        .build()
    {
        Ok(re) => re.is_match(&value[..end]),
        Err(_) => value.contains(pattern),
    }
}

/// Why `rule` does not match the message, or `None` when it does (TS
/// `evaluateRule`). Ids that the message lacks are not checked.
fn mismatch(rule: &RoutingRuleRow, msg: &DryRun) -> Option<String> {
    let allows = |list: &[String], value: &str| list.is_empty() || list.iter().any(|v| v == value);
    let given = |id: &Option<String>| id.clone().filter(|v| !v.is_empty());
    if !rule.enabled {
        return Some("rule is disabled".to_string());
    }
    let direction = msg.direction.as_deref().unwrap_or("inbound");
    if rule.trigger_direction != "both" && rule.trigger_direction != direction {
        return Some(format!(
            "direction mismatch: rule={}",
            rule.trigger_direction
        ));
    }
    if !allows(&rule.trigger_platforms, &msg.platform) {
        return Some("platform not in allowlist".to_string());
    }
    if given(&msg.integration_id).is_some_and(|id| !allows(&rule.trigger_integration_ids, &id)) {
        return Some("integrationId not in allowlist".to_string());
    }
    if given(&msg.chat_id)
        .is_some_and(|id| !matches_pattern(rule.trigger_chat_id_pattern.as_deref(), &id))
    {
        return Some("chatId pattern did not match".to_string());
    }
    if given(&msg.sender_id)
        .is_some_and(|id| !matches_pattern(rule.trigger_sender_id_pattern.as_deref(), &id))
    {
        return Some("senderId pattern did not match".to_string());
    }
    if !matches_pattern(rule.trigger_keyword_pattern.as_deref(), &msg.text) {
        return Some("keyword pattern did not match".to_string());
    }
    None
}

/// POST /api/v1/routing-rules/{id}/test — would the rule match this message?
/// `{ rule, matched, reason? }`; nothing is sent.
async fn test_rule(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<DryRun>,
) -> Response {
    if body.platform.is_empty() {
        return error(
            StatusCode::BAD_REQUEST,
            "platform is required for a dry run",
        );
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match routing_rules::get_rule(pool, &id).await {
        Ok(Some(rule)) => {
            let reason = mismatch(&rule, &body);
            let mut out = serde_json::json!({ "rule": rule, "matched": reason.is_none() });
            if let Some(reason) = reason {
                out["reason"] = reason.into();
            }
            Json(out).into_response()
        }
        Ok(None) => not_found(&id),
        Err(e) => internal_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::matches_pattern;

    #[test]
    fn patterns_are_case_insensitive_regexes_or_literals() {
        assert!(matches_pattern(None, "anything"));
        assert!(matches_pattern(Some("^urgent"), "URGENT: disk full"));
        assert!(!matches_pattern(Some("^urgent"), "not urgent"));
        // Not a regex, or too long for one: a literal substring.
        assert!(matches_pattern(Some("a(b"), "xa(by"));
        let long = "x".repeat(501);
        assert!(matches_pattern(Some(&long), &long));
        // Only the start of a long message is searched, on a char boundary.
        let text = format!("{}needle", "é".repeat(10_000));
        assert!(!matches_pattern(Some("needle"), &text));
    }
}
