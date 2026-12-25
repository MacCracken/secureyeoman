//! Data loss prevention routes — classifying content, checking what goes out
//! against policies, watermarks, and how long classifications are kept (TS
//! `dlp-routes.ts`).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Extension, Json, Router};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::auth::middleware::AuthContext;
use crate::db::dlp::{self, EgressEvent, PolicyFields, PolicyRow, Rule};
use crate::privacy::watermark::{self, Algorithm, Payload};
use crate::privacy::{ClassificationLevel, ClassificationResult};
use crate::routes::Page;
use crate::routes::respond::{bad_request, db_unavailable, internal_error, not_found};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/security/dlp/classify", post(classify))
        .route(
            "/api/v1/security/dlp/classifications",
            get(list_classifications),
        )
        .route(
            "/api/v1/security/dlp/classifications/{contentId}",
            get(get_classification).put(override_classification),
        )
        .route("/api/v1/security/dlp/scan", post(scan))
        .route(
            "/api/v1/security/dlp/policies",
            get(list_policies).post(create_policy),
        )
        .route(
            "/api/v1/security/dlp/policies/{id}",
            get(get_policy).put(update_policy).delete(delete_policy),
        )
        .route("/api/v1/security/dlp/egress/stats", get(egress_stats))
        .route(
            "/api/v1/security/dlp/egress/anomalies",
            get(egress_anomalies),
        )
        .route(
            "/api/v1/security/dlp/egress/destinations",
            get(egress_destinations),
        )
        .route(
            "/api/v1/security/dlp/watermark/embed",
            post(embed_watermark),
        )
        .route(
            "/api/v1/security/dlp/watermark/extract",
            post(extract_watermark),
        )
        .route(
            "/api/v1/security/dlp/watermark/detect",
            post(detect_watermark),
        )
        .route(
            "/api/v1/security/dlp/retention",
            get(list_retention).post(create_retention),
        )
        .route(
            "/api/v1/security/dlp/retention/{id}",
            put(update_retention).delete(delete_retention),
        )
        .route(
            "/api/v1/security/dlp/retention/preview",
            post(preview_purge),
        )
}

const LEVELS: &[&str] = &["public", "internal", "confidential", "restricted"];
const CONTENT_TYPES: &[&str] = &["conversation", "document", "memory", "knowledge", "message"];
const HOUR_MS: i64 = 60 * 60 * 1000;
const DAY_MS: i64 = 24 * HOUR_MS;

fn level_name(level: ClassificationLevel) -> &'static str {
    LEVELS[level as usize]
}

/// 400 naming what `name` may be, unless `value` is one of those.
fn check_one_of(name: &str, value: &str, allowed: &[&str]) -> Result<(), Response> {
    if allowed.contains(&value) {
        Ok(())
    } else {
        Err(bad_request(format!(
            "{name} must be one of: {}",
            allowed.join(", ")
        )))
    }
}

fn user_id(auth: &Option<Extension<AuthContext>>) -> Option<&str> {
    auth.as_ref().map(|Extension(ctx)| ctx.user_id.as_str())
}

// ── Classification ───────────────────────────────────────────────────────────

/// The rules of `result` as the TS `ClassificationRule`: the engine names them
/// `pii:email`, `secret:jwt`, `keyword:restricted:top secret`, `custom:name`.
fn rules_of(result: &ClassificationResult) -> Value {
    result
        .rules_triggered
        .iter()
        .map(|rule| {
            let (kind, name) = rule.split_once(':').unwrap_or(("pattern", rule));
            match (kind, name.split_once(':')) {
                ("keyword", Some((level, keyword))) => {
                    json!({ "type": "keyword", "name": keyword, "level": level })
                }
                ("pii", _) => json!({ "type": "pii", "name": name, "level": "confidential" }),
                ("secret", _) => json!({ "type": "pii", "name": name, "level": "restricted" }),
                _ => json!({
                    "type": "pattern", "name": name, "level": level_name(result.level),
                }),
            }
        })
        .collect()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClassifyRequest {
    text: String,
    content_id: Option<String>,
    content_type: Option<String>,
}

/// POST /api/v1/security/dlp/classify — `{ classification }`, recorded when
/// the request says what the text is (`contentId` and `contentType`).
async fn classify(State(state): State<AppState>, Json(body): Json<ClassifyRequest>) -> Response {
    let result = state.pii_engine().classify(&body.text);
    let level = level_name(result.level);
    let rules = rules_of(&result);
    if let (Some(id), Some(content_type)) = (&body.content_id, &body.content_type) {
        if let Err(refusal) = check_one_of("contentType", content_type, CONTENT_TYPES) {
            return refusal;
        }
        let Some(pool) = state.db() else {
            return db_unavailable();
        };
        if let Err(e) = dlp::record_classification(pool, id, content_type, level, &rules).await {
            return internal_error(e);
        }
    }
    Json(json!({
        "classification": {
            "level": level,
            "autoLevel": level_name(result.auto_level),
            "rulesTriggered": rules,
            "piiFound": result.pii_found,
            "keywordsFound": result.keywords_found,
        }
    }))
    .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClassificationQuery {
    level: Option<String>,
    content_type: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/security/dlp/classifications — `{ records, total }`. The
/// dashboard counts the levels of up to 1000.
async fn list_classifications(
    State(state): State<AppState>,
    Query(q): Query<ClassificationQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let limit = q.limit.filter(|limit| *limit >= 1).unwrap_or(50).min(1000);
    let offset = q.offset.unwrap_or(0).max(0);
    let level = q.level.as_deref();
    let content_type = q.content_type.as_deref();
    match dlp::list_classifications(pool, level, content_type, limit, offset).await {
        Ok((records, total)) => Json(json!({ "records": records, "total": total })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// What content is when the request does not say.
const DEFAULT_CONTENT_TYPE: &str = "message";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContentTypeQuery {
    content_type: Option<String>,
}

/// GET /api/v1/security/dlp/classifications/{contentId} — `{ classification }`,
/// null when the content was never classified.
async fn get_classification(
    State(state): State<AppState>,
    Path(content_id): Path<String>,
    Query(q): Query<ContentTypeQuery>,
) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let content_type = q.content_type.as_deref().unwrap_or(DEFAULT_CONTENT_TYPE);
    match dlp::get_classification(pool, &content_id, content_type).await {
        Ok(record) => Json(json!({ "classification": record })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OverrideRequest {
    level: String,
    content_type: Option<String>,
}

/// PUT /api/v1/security/dlp/classifications/{contentId} — `{ updated }`.
async fn override_classification(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Path(content_id): Path<String>,
    Json(body): Json<OverrideRequest>,
) -> Response {
    if let Err(refusal) = check_one_of("level", &body.level, LEVELS) {
        return refusal;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let content_type = body.content_type.as_deref().unwrap_or(DEFAULT_CONTENT_TYPE);
    let updated =
        dlp::override_classification(pool, &content_id, content_type, &body.level, &auth.user_id);
    match updated.await {
        Ok(updated) => Json(json!({ "updated": updated })).into_response(),
        Err(e) => internal_error(e),
    }
}

// ── Outbound scans ───────────────────────────────────────────────────────────

/// Actions from the mildest to the strictest, what a scan answers for them,
/// and how severe their findings are.
const ACTIONS: &[(&str, &str, &str)] = &[
    ("log", "allowed", "low"),
    ("warn", "warned", "medium"),
    ("block", "blocked", "high"),
];

/// The longest pattern a rule may have.
const MAX_PATTERN: usize = 500;

fn compile(pattern: &str) -> Result<regex::Regex, regex::Error> {
    regex::RegexBuilder::new(pattern)
        .case_insensitive(true)
        .build()
}

/// What `rule` finds in content that was classified as `result`, if anything.
fn finding(rule: &Rule, content: &str, result: &ClassificationResult) -> Option<String> {
    let value = rule.value.as_str();
    match rule.kind.as_str() {
        "classification_level" => {
            let threshold = LEVELS.iter().position(|level| *level == value)?;
            (result.level as usize >= threshold).then(|| {
                format!(
                    "Content classified as '{}' meets or exceeds policy threshold '{value}'",
                    level_name(result.level)
                )
            })
        }
        "pii_type" => result
            .pii_found
            .iter()
            .any(|found| found == value)
            .then(|| format!("PII type '{value}' detected in content")),
        "keyword" => content
            .to_lowercase()
            .contains(&value.to_lowercase())
            .then(|| format!("Keyword '{value}' found in content")),
        "pattern" => match compile(value) {
            Ok(pattern) => pattern
                .is_match(content)
                .then(|| format!("Pattern '{value}' matched in content")),
            // Saved by the TS gateway, whose expressions had a wider syntax.
            Err(e) => {
                tracing::warn!(error = %e, "a DLP policy's pattern cannot be checked");
                None
            }
        },
        _ => None,
    }
}

/// What the policies make of the content: the strictest action, the policy
/// that asked for it, and everything found.
struct Verdict<'a> {
    action: &'static str,
    policy: Option<&'a PolicyRow>,
    findings: Vec<Value>,
}

fn judge<'a>(
    policies: &'a [PolicyRow],
    content: &str,
    result: &ClassificationResult,
) -> Verdict<'a> {
    let mut verdict = Verdict {
        action: "allowed",
        policy: None,
        findings: Vec::new(),
    };
    let mut strictest = None;
    for policy in policies {
        let Some(strictness) = ACTIONS.iter().position(|(name, ..)| *name == policy.action) else {
            continue;
        };
        let (_, action, severity) = ACTIONS[strictness];
        let found: Vec<Value> = policy
            .rules
            .iter()
            .filter_map(|rule| {
                let description = finding(rule, content, result)?;
                Some(json!({
                    "type": rule.kind, "description": description, "severity": severity,
                }))
            })
            .collect();
        if found.is_empty() {
            continue;
        }
        verdict.findings.extend(found);
        if strictest.is_none_or(|strictest| strictness > strictest) {
            strictest = Some(strictness);
            verdict.action = action;
            verdict.policy = Some(policy);
        }
    }
    verdict
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ScanRequest {
    content: String,
    destination: String,
    user_id: Option<String>,
    personality_id: Option<String>,
}

/// POST /api/v1/security/dlp/scan — check content on its way to a destination
/// against the policies that cover it, and log the attempt; `{ scan }`.
async fn scan(
    State(state): State<AppState>,
    auth: Option<Extension<AuthContext>>,
    Json(body): Json<ScanRequest>,
) -> Response {
    if body.content.is_empty() {
        return bad_request("Missing required field: content");
    }
    if body.destination.is_empty() {
        return bad_request("Missing required field: destination");
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let policies = match dlp::policies_for(pool, &body.destination).await {
        Ok(policies) => policies,
        Err(e) => return internal_error(e),
    };
    let result = state.pii_engine().classify(&body.content);
    let level = level_name(result.level);
    let verdict = judge(&policies, &body.content, &result);
    let findings = Value::Array(verdict.findings);
    let event = EgressEvent {
        destination: &body.destination,
        content_hash: &crate::crypto::sha256(body.content.as_bytes()),
        level,
        bytes: i32::try_from(body.content.len()).unwrap_or(i32::MAX),
        policy_id: verdict.policy.map(|policy| policy.id.as_str()),
        action: verdict.action,
        findings: &findings,
        user_id: body.user_id.as_deref().or(user_id(&auth)),
        personality_id: body.personality_id.as_deref(),
    };
    if let Err(e) = dlp::record_egress(pool, &event).await {
        return internal_error(e);
    }
    Json(json!({
        "scan": {
            "allowed": verdict.action != "blocked",
            "action": verdict.action,
            "policyId": verdict.policy.map(|policy| &policy.id),
            "policyName": verdict.policy.map(|policy| &policy.name),
            "findings": findings,
            "classificationLevel": level,
        }
    }))
    .into_response()
}

// ── Policies ─────────────────────────────────────────────────────────────────

const RULE_KINDS: &[&str] = &["classification_level", "pii_type", "keyword", "pattern"];

/// A rule that could never match, or would match everything, is refused.
fn check_policy(fields: &PolicyFields) -> Result<(), Response> {
    if fields.name.as_deref().is_some_and(str::is_empty) {
        return Err(bad_request("name must not be empty"));
    }
    if let Some(action) = &fields.action {
        check_one_of("action", action, &["block", "warn", "log"])?;
    }
    for level in fields.classification_levels.iter().flatten() {
        check_one_of("classificationLevels", level, LEVELS)?;
    }
    for rule in fields.rules.iter().flatten() {
        check_one_of("A rule's type", &rule.kind, RULE_KINDS)?;
        if rule.value.is_empty() {
            return Err(bad_request("A rule's value must not be empty"));
        }
        if rule.kind == "classification_level" {
            check_one_of("A classification_level rule's value", &rule.value, LEVELS)?;
        }
        if rule.kind == "pattern" {
            if rule.value.len() > MAX_PATTERN {
                return Err(bad_request(format!(
                    "A pattern may be at most {MAX_PATTERN} bytes long"
                )));
            }
            if let Err(e) = compile(&rule.value) {
                return Err(bad_request(format!("Invalid pattern: {e}")));
            }
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PolicyQuery {
    active: Option<bool>,
    applies_to: Option<String>,
    limit: Option<i64>,
    offset: Option<i64>,
}

/// GET /api/v1/security/dlp/policies — `{ policies, total }`.
async fn list_policies(State(state): State<AppState>, Query(q): Query<PolicyQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let page = Page {
        limit: q.limit,
        offset: q.offset,
    };
    let destination = q.applies_to.as_deref();
    match dlp::list_policies(pool, q.active, destination, page.limit(50), page.offset()).await {
        Ok((policies, total)) => {
            Json(json!({ "policies": policies, "total": total })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/security/dlp/policies — 201 `{ id }`.
async fn create_policy(
    State(state): State<AppState>,
    Json(fields): Json<PolicyFields>,
) -> Response {
    if fields.name.is_none() || fields.rules.is_none() || fields.action.is_none() {
        return bad_request("name, rules and action are required");
    }
    if let Err(refusal) = check_policy(&fields) {
        return refusal;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::create_policy(pool, &fields).await {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "id": id }))).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/security/dlp/policies/{id} — `{ policy }`.
async fn get_policy(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::get_policy(pool, &id).await {
        Ok(Some(policy)) => Json(json!({ "policy": policy })).into_response(),
        Ok(None) => not_found("Policy"),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/security/dlp/policies/{id} — `{ updated }`.
async fn update_policy(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(fields): Json<PolicyFields>,
) -> Response {
    if let Err(refusal) = check_policy(&fields) {
        return refusal;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::update_policy(pool, &id, &fields).await {
        Ok(updated) => Json(json!({ "updated": updated })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/security/dlp/policies/{id} — disables it; `{ deleted }`.
async fn delete_policy(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::disable_policy(pool, &id).await {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_error(e),
    }
}

// ── Egress ───────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
struct PeriodQuery {
    from: Option<i64>,
    to: Option<i64>,
}

/// GET /api/v1/security/dlp/egress/stats — the scans of a period, the last 24
/// hours by default.
async fn egress_stats(State(state): State<AppState>, Query(q): Query<PeriodQuery>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let now = chrono::Utc::now().timestamp_millis();
    let from = q.from.unwrap_or(now - DAY_MS);
    let to = q.to.unwrap_or(now);
    match dlp::egress_stats(pool, from, to).await {
        Ok(stats) => {
            let mut answer = json!(stats);
            answer["period"] = json!({ "from": from, "to": to });
            Json(answer).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// The hour `at` (Unix ms) falls in, UTC.
fn hour_of(at: i64) -> String {
    chrono::DateTime::from_timestamp_millis(at)
        .unwrap_or_default()
        .format("%Y-%m-%dT%H:00")
        .to_string()
}

/// The hours whose volume is over two standard deviations above the mean, of
/// `hours` as (hour, events). Fewer than three hours say nothing.
fn volume_spikes(hours: &[(i64, i64)]) -> Vec<Value> {
    if hours.len() < 3 {
        return Vec::new();
    }
    let count = hours.len() as f64;
    let mean = hours.iter().map(|&(_, n)| n as f64).sum::<f64>() / count;
    let variance = hours
        .iter()
        .map(|&(_, n)| (n as f64 - mean).powi(2))
        .sum::<f64>()
        / count;
    let stddev = variance.sqrt();
    if stddev == 0.0 {
        return Vec::new();
    }
    let round = |value: f64| (value * 100.0).round() / 100.0;
    hours
        .iter()
        .filter_map(|&(hour, volume)| {
            let z = (volume as f64 - mean) / stddev;
            (z > 2.0).then(|| {
                json!({
                    "hour": hour_of(hour), "volume": volume, "mean": round(mean),
                    "stddev": round(stddev), "zScore": round(z), "type": "volume_spike",
                })
            })
        })
        .collect()
}

/// GET /api/v1/security/dlp/egress/anomalies — `{ anomalies }`: hours of the
/// last week with unusually many scans; destinations first seen, and
/// restricted content let out, in the last day.
async fn egress_anomalies(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let now = chrono::Utc::now().timestamp_millis();
    let yesterday = now - DAY_MS;
    let single = |at: i64, kind: &str| {
        json!({
            "hour": hour_of(at), "volume": 1, "mean": 0, "stddev": 0, "zScore": 0, "type": kind,
        })
    };
    let found = async {
        let mut anomalies = volume_spikes(&dlp::egress_per_hour(pool, now - 7 * DAY_MS).await?);
        for destination in dlp::egress_destinations(pool).await? {
            if destination.first_seen >= yesterday {
                let mut anomaly = single(destination.first_seen, "new_destination");
                anomaly["destination"] = destination.destination.into();
                anomalies.push(anomaly);
            }
        }
        if let Some(at) = dlp::last_restricted_egress(pool, yesterday).await? {
            anomalies.push(single(at, "restricted_egress"));
        }
        Ok(anomalies)
    };
    match found.await {
        Ok(anomalies) => Json(json!({ "anomalies": anomalies })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// GET /api/v1/security/dlp/egress/destinations — `{ destinations }`.
async fn egress_destinations(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::egress_destinations(pool).await {
        Ok(destinations) => Json(json!({ "destinations": destinations })).into_response(),
        Err(e) => internal_error(e),
    }
}

// ── Watermarks ───────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct EmbedRequest {
    text: String,
    content_id: String,
    user_id: Option<String>,
    #[serde(default)]
    algorithm: Algorithm,
}

/// POST /api/v1/security/dlp/watermark/embed —
/// `{ watermarked, contentId, algorithm }`.
async fn embed_watermark(
    State(state): State<AppState>,
    Extension(auth): Extension<AuthContext>,
    Json(body): Json<EmbedRequest>,
) -> Response {
    if body.content_id.is_empty() {
        return bad_request("Missing required field: contentId");
    }
    let payload = Payload {
        tenant_id: "default".into(),
        user_id: body.user_id.unwrap_or(auth.user_id),
        content_id: body.content_id,
        timestamp: chrono::Utc::now().timestamp_millis(),
    };
    let algorithm = body.algorithm.as_str();
    let Some(watermarked) = watermark::embed(&body.text, &payload, body.algorithm) else {
        return bad_request(format!(
            "This text has no room for a {algorithm} watermark: use another algorithm"
        ));
    };
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::record_watermark(pool, &payload, algorithm).await {
        Ok(()) => Json(json!({
            "watermarked": watermarked,
            "contentId": payload.content_id,
            "algorithm": algorithm,
        }))
        .into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
struct WatermarkedText {
    text: String,
    #[serde(default)]
    algorithm: Algorithm,
}

/// POST /api/v1/security/dlp/watermark/extract — `{ found, payload }`.
async fn extract_watermark(Json(body): Json<WatermarkedText>) -> Response {
    let payload = watermark::extract(&body.text, body.algorithm).map(|payload| {
        json!({
            "tenantId": payload.tenant_id,
            "userId": payload.user_id,
            "contentId": payload.content_id,
            "timestamp": payload.timestamp,
        })
    });
    Json(json!({ "found": payload.is_some(), "payload": payload })).into_response()
}

/// POST /api/v1/security/dlp/watermark/detect — `{ detected }`.
async fn detect_watermark(Json(body): Json<WatermarkedText>) -> Response {
    let detected = watermark::detect(&body.text, body.algorithm);
    Json(json!({ "detected": detected })).into_response()
}

// ── Retention ────────────────────────────────────────────────────────────────

/// What a retention policy can be about: what is classified, as far as the
/// table takes it.
const RETAINED_TYPES: &[&str] = &["conversation", "document", "memory", "knowledge"];

/// GET /api/v1/security/dlp/retention — `{ policies }`.
async fn list_retention(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::list_retention(pool).await {
        Ok(policies) => Json(json!({ "policies": policies })).into_response(),
        Err(e) => internal_error(e),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RetentionRequest {
    content_type: Option<String>,
    retention_days: Option<i32>,
    classification_level: Option<String>,
    enabled: Option<bool>,
}

fn check_retention(body: &RetentionRequest) -> Result<(), Response> {
    if body.retention_days.is_some_and(|days| days <= 0) {
        return Err(bad_request("retentionDays must be a positive number"));
    }
    match &body.classification_level {
        Some(level) => check_one_of("classificationLevel", level, LEVELS),
        None => Ok(()),
    }
}

/// POST /api/v1/security/dlp/retention — 201 `{ id }`.
async fn create_retention(
    State(state): State<AppState>,
    Json(body): Json<RetentionRequest>,
) -> Response {
    let (Some(content_type), Some(days)) = (&body.content_type, body.retention_days) else {
        return bad_request("contentType and retentionDays are required");
    };
    if let Err(refusal) = check_one_of("contentType", content_type, RETAINED_TYPES)
        .and_then(|()| check_retention(&body))
    {
        return refusal;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let level = body.classification_level.as_deref();
    let enabled = body.enabled.unwrap_or(true);
    match dlp::create_retention(pool, content_type, days, level, enabled).await {
        Ok(id) => (StatusCode::CREATED, Json(json!({ "id": id }))).into_response(),
        Err(e) => internal_error(e),
    }
}

/// PUT /api/v1/security/dlp/retention/{id} — `{ updated }`.
async fn update_retention(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(body): Json<RetentionRequest>,
) -> Response {
    if let Err(refusal) = check_retention(&body) {
        return refusal;
    }
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    let level = body.classification_level.as_deref();
    match dlp::update_retention(pool, &id, body.retention_days, level, body.enabled).await {
        Ok(updated) => Json(json!({ "updated": updated })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// DELETE /api/v1/security/dlp/retention/{id} — `{ deleted }`.
async fn delete_retention(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::delete_retention(pool, &id).await {
        Ok(deleted) => Json(json!({ "deleted": deleted })).into_response(),
        Err(e) => internal_error(e),
    }
}

/// POST /api/v1/security/dlp/retention/preview — what the next purge would
/// remove; `{ totalEligible, details }`.
async fn preview_purge(State(state): State<AppState>) -> Response {
    let Some(pool) = state.db() else {
        return db_unavailable();
    };
    match dlp::preview_purge(pool).await {
        Ok(details) => {
            let total: i64 = details.iter().map(|policy| policy.eligible_count).sum();
            Json(json!({ "totalEligible": total, "details": details })).into_response()
        }
        Err(e) => internal_error(e),
    }
}

/// Apply the retention policies once a day, for as long as the server runs.
pub async fn purge_daily(pool: sqlx::PgPool) {
    let mut daily = tokio::time::interval(std::time::Duration::from_secs(24 * 60 * 60));
    loop {
        daily.tick().await;
        match dlp::purge(&pool).await {
            Ok(0) => {}
            Ok(removed) => tracing::info!(removed, "expired DLP classifications removed"),
            Err(e) => tracing::error!(error = %e, "could not apply the DLP retention policies"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rules_are_reported_as_the_ts_gateway_named_them() {
        let engine = crate::privacy::ClassificationEngine::new();
        let result = engine.classify("TOP SECRET: mail joe@example.com");
        assert_eq!(
            rules_of(&result),
            json!([
                { "type": "pii", "name": "email", "level": "confidential" },
                { "type": "keyword", "name": "top secret", "level": "restricted" },
            ])
        );
    }

    #[test]
    fn only_an_hour_far_above_the_others_is_a_spike() {
        let steady: Vec<(i64, i64)> = (0..10).map(|hour| (hour * HOUR_MS, 5)).collect();
        assert!(volume_spikes(&steady).is_empty());
        let mut busy = steady.clone();
        busy[4].1 = 100;
        let spikes = volume_spikes(&busy);
        assert_eq!(spikes.len(), 1);
        assert_eq!(spikes[0]["hour"], "1970-01-01T04:00");
        assert_eq!(spikes[0]["volume"], 100);
        assert_eq!(spikes[0]["mean"], 14.5);
        assert!(volume_spikes(&busy[3..5]).is_empty(), "too few hours");
    }
}
