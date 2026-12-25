//! Database-backed tests of data loss prevention, the security reference
//! architecture and access reviews over the shipped tables, in the TS wire
//! shapes. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{call, test_app, test_token, test_token_for};
use serde_json::{Value, json};
use sy_core::db::{dlp, iac, sra};
use sy_core::server::build_router;

const DLP: &str = "/api/v1/security/dlp";
const SRA: &str = "/api/v1/security/sra";
const REVIEW: &str = "/api/v1/security/access-review";

fn unique(name: &str) -> String {
    format!("{name}-{}", uuid::Uuid::now_v7())
}

// ── Data loss prevention ─────────────────────────────────────────────────────

/// `DlpWidget` counts `records`; the MCP tool `dlp_classify` sends the rest.
#[tokio::test]
async fn content_is_classified_and_overridden() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = test_token("admin");
    let id = unique("doc");
    let body = json!({
        "text": "Top secret, for joe@example.com", "contentId": id, "contentType": "document",
    });
    let classify = format!("{DLP}/classify");
    let (status, made) = call(&app, &admin, "POST", &classify, Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    let made = &made["classification"];
    assert_eq!(made["level"], "restricted");
    assert_eq!(made["piiFound"], json!(["email"]));
    assert_eq!(made["keywordsFound"], json!(["top secret"]));

    let one = format!("{DLP}/classifications/{id}?contentType=document");
    let (_, read) = call(&app, &admin, "GET", &one, None).await;
    let record = &read["classification"];
    assert_eq!(record["classificationLevel"], "restricted");
    assert_eq!(record["rulesTriggered"], made["rulesTriggered"]);
    assert_eq!(record["manualOverride"], false);

    let set = json!({ "level": "internal", "contentType": "document" });
    let path = format!("{DLP}/classifications/{id}");
    let (status, answer) = call(&app, &admin, "PUT", &path, Some(&set)).await;
    assert_eq!((status, &answer["updated"]), (StatusCode::OK, &json!(true)));
    let (_, read) = call(&app, &admin, "GET", &one, None).await;
    assert_eq!(read["classification"]["classificationLevel"], "internal");
    assert_eq!(read["classification"]["autoLevel"], "restricted");
    assert_eq!(read["classification"]["overriddenBy"], "test-user-1");
    // Another content type is other content.
    let (_, message) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(message["classification"], Value::Null);

    let list = format!("{DLP}/classifications?limit=1000&contentType=document&level=internal");
    let (status, list) = call(&app, &admin, "GET", &list, None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let records = list["records"].as_array().unwrap();
    assert!(records.iter().any(|r| r["contentId"] == id.as_str()));
    assert!(list["total"].as_u64().unwrap() >= records.len() as u64);

    let bad = json!({ "text": "x", "contentId": id, "contentType": "song" });
    let (status, _) = call(&app, &admin, "POST", &classify, Some(&bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let bad = json!({ "level": "secretive" });
    let (status, _) = call(&app, &admin, "PUT", &path, Some(&bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let operator = test_token("operator");
    let (status, _) = call(&app, &operator, "POST", &classify, Some(&body)).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[tokio::test]
async fn what_goes_out_is_checked_against_the_policies() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = test_token("admin");
    let policies = format!("{DLP}/policies");
    // A destination of its own, so that no other policy covers it.
    let to = unique("fax");
    let add = async |name: &str, action: &str, kind: &str, value: &str| {
        let body = json!({
            "name": name, "action": action, "appliesTo": [to],
            "rules": [{ "type": kind, "value": value }],
        });
        let (status, made) = call(&app, &admin, "POST", &policies, Some(&body)).await;
        assert_eq!(status, StatusCode::CREATED, "{made}");
        made["id"].as_str().unwrap().to_owned()
    };
    let scan = async |content: &str| {
        let body = json!({ "content": content, "destination": to });
        let (status, answer) =
            call(&app, &admin, "POST", &format!("{DLP}/scan"), Some(&body)).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        answer["scan"].clone()
    };

    let free = scan("Mail joe@example.com").await;
    assert_eq!(free["allowed"], true, "no policy covers it");
    assert_eq!(free["classificationLevel"], "confidential");

    let logged = add("Watch", "log", "pattern", r"project-\d+").await;
    let warned = add("Careful", "warn", "pii_type", "email").await;
    let blocked = add("Never", "block", "classification_level", "restricted").await;
    let quiet = scan("See PROJECT-42").await;
    assert_eq!(
        (&quiet["action"], &quiet["policyId"]),
        (&json!("allowed"), &json!(logged))
    );
    assert_eq!(quiet["findings"][0]["severity"], "low");
    let warning = scan("Project-42: joe@example.com").await;
    assert_eq!(warning["action"], "warned");
    assert_eq!(warning["allowed"], true);
    assert_eq!(
        warning["policyName"], "Careful",
        "the strictest one decides"
    );
    assert_eq!(warning["findings"].as_array().unwrap().len(), 2);
    let refused = scan("Top secret").await;
    assert_eq!(
        (&refused["allowed"], &refused["action"]),
        (&json!(false), &json!("blocked"))
    );
    assert_eq!(refused["policyId"], blocked.as_str());

    // What `DlpWidget` and `dlp_policies` list.
    let mine = format!("{policies}?appliesTo={to}");
    let (_, list) = call(&app, &admin, "GET", &mine, None).await;
    assert_eq!(list["total"], 3);
    assert_eq!(list["policies"][0]["name"], "Never");
    assert_eq!(list["policies"][0]["enabled"], true);

    // Deleting one only turns it off.
    let one = format!("{policies}/{blocked}");
    let (_, gone) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(gone["deleted"], true);
    assert_eq!(scan("Top secret").await["allowed"], true);
    let (_, active) = call(&app, &admin, "GET", &format!("{mine}&active=true"), None).await;
    assert_eq!(active["total"], 2);
    let change = json!({ "action": "block" });
    let path = format!("{policies}/{warned}");
    let (_, answer) = call(&app, &admin, "PUT", &path, Some(&change)).await;
    assert_eq!(answer["updated"], true);
    let (_, read) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(read["policy"]["action"], "block");
    assert_eq!(read["policy"]["name"], "Careful");
    assert_eq!(scan("joe@example.com").await["action"], "blocked");
    let (_, answer) = call(&app, &admin, "PUT", &format!("{policies}/x"), Some(&change)).await;
    assert_eq!(answer["updated"], false);
    let (status, _) = call(&app, &admin, "GET", &format!("{policies}/x"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    for rule in [
        json!({ "type": "pattern", "value": "(unclosed" }),
        json!({ "type": "keyword", "value": "" }),
        json!({ "type": "classification_level", "value": "cosmic" }),
        json!({ "type": "smell", "value": "x" }),
    ] {
        let body = json!({ "name": "Bad", "action": "warn", "rules": [rule] });
        let (status, _) = call(&app, &admin, "POST", &policies, Some(&body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{rule}");
    }

    // Every scan was logged.
    let (status, stats) = call(&app, &admin, "GET", &format!("{DLP}/egress/stats"), None).await;
    assert_eq!(status, StatusCode::OK, "{stats}");
    assert_eq!(stats["byDestination"][&to], 6);
    assert!(stats["byAction"]["blocked"].as_i64().unwrap() >= 2);
    assert!(stats["byClassification"]["restricted"].as_i64().unwrap() >= 2);
    assert!(stats["totalEvents"].as_i64().unwrap() >= 6);
    let (_, none) = call(
        &app,
        &admin,
        "GET",
        &format!("{DLP}/egress/stats?from=0&to=1"),
        None,
    )
    .await;
    assert_eq!(none["totalEvents"], 0);
    assert_eq!(none["byAction"], json!({}));
    assert_eq!(none["period"], json!({ "from": 0, "to": 1 }));
    let (_, list) = call(
        &app,
        &admin,
        "GET",
        &format!("{DLP}/egress/destinations"),
        None,
    )
    .await;
    let list = list["destinations"].as_array().unwrap();
    let fax = list
        .iter()
        .find(|d| d["destination"] == to.as_str())
        .unwrap();
    assert_eq!(fax["eventCount"], 6);
    let (_, found) = call(
        &app,
        &admin,
        "GET",
        &format!("{DLP}/egress/anomalies"),
        None,
    )
    .await;
    let found = found["anomalies"].as_array().unwrap();
    assert!(
        found
            .iter()
            .any(|a| a["destination"] == to.as_str() && a["type"] == "new_destination")
    );
    assert!(found.iter().any(|a| a["type"] == "restricted_egress"));
}

#[tokio::test]
async fn a_watermark_says_who_a_text_went_to() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    let id = unique("memo");
    let body = json!({ "text": "Hello there", "contentId": id });
    let embed = format!("{DLP}/watermark/embed");
    let (status, made) = call(&app, &admin, "POST", &embed, Some(&body)).await;
    assert_eq!(status, StatusCode::OK, "{made}");
    assert_eq!(made["algorithm"], "unicode-steganography");
    let text = json!({ "text": made["watermarked"] });
    let (_, read) = call(
        &app,
        &admin,
        "POST",
        &format!("{DLP}/watermark/extract"),
        Some(&text),
    )
    .await;
    assert_eq!(read["found"], true);
    assert_eq!(read["payload"]["userId"], "test-user-1");
    assert_eq!(read["payload"]["contentId"], id.as_str());
    let (_, seen) = call(
        &app,
        &admin,
        "POST",
        &format!("{DLP}/watermark/detect"),
        Some(&text),
    )
    .await;
    assert_eq!(seen["detected"], true);
    let plain = json!({ "text": "Hello there" });
    let (_, none) = call(
        &app,
        &admin,
        "POST",
        &format!("{DLP}/watermark/extract"),
        Some(&plain),
    )
    .await;
    assert_eq!(none, json!({ "found": false, "payload": null }));

    let short = json!({ "text": "Hello there", "contentId": id, "algorithm": "homoglyph" });
    let (status, _) = call(&app, &admin, "POST", &embed, Some(&short)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let kept: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM dlp.watermarks WHERE content_id = $1")
        .bind(&id)
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(kept, 1);
}

/// One test, as a purge applies every policy there is.
#[tokio::test]
async fn old_classifications_are_removed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    let all = format!("{DLP}/retention");
    // A purge that starts at zero, whatever earlier runs left behind.
    sqlx::query("DELETE FROM dlp.retention_policies")
        .execute(&pool)
        .await
        .unwrap();

    let id = unique("note");
    for (level, days) in [("public", 40), ("restricted", 40), ("public", 1)] {
        sqlx::query(
            "INSERT INTO dlp.classifications
               (id, content_id, content_type, classification_level, classified_at)
             VALUES (gen_random_uuid()::text, $1, 'knowledge', $2,
                     (EXTRACT(EPOCH FROM now() - make_interval(days => $3)) * 1000)::bigint)",
        )
        .bind(&id)
        .bind(level)
        .bind(days)
        .execute(&pool)
        .await
        .unwrap();
    }
    let left = async || -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM dlp.classifications WHERE content_id = $1")
            .bind(&id)
            .fetch_one(&pool)
            .await
            .unwrap()
    };

    let body = json!({
        "contentType": "knowledge", "retentionDays": 30, "classificationLevel": "public",
        "enabled": false,
    });
    let (status, made) = call(&app, &admin, "POST", &all, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let policy = made["id"].as_str().unwrap();
    dlp::purge(&pool).await.unwrap();
    assert_eq!(left().await, 3, "a disabled policy removes nothing");

    let one = format!("{all}/{policy}");
    let (_, answer) = call(&app, &admin, "PUT", &one, Some(&json!({ "enabled": true }))).await;
    assert_eq!(answer["updated"], true);
    let (_, preview) = call(&app, &admin, "POST", &format!("{all}/preview"), None).await;
    assert_eq!(preview["details"][0]["policyId"], policy);
    assert_eq!(
        preview["details"][0]["eligibleCount"],
        preview["totalEligible"]
    );
    assert!(preview["totalEligible"].as_i64().unwrap() >= 1);
    assert_eq!(left().await, 3, "a preview removes nothing");
    assert!(dlp::purge(&pool).await.unwrap() >= 1);
    assert_eq!(left().await, 2, "the old public one is gone");
    let (_, list) = call(&app, &admin, "GET", &all, None).await;
    assert_eq!(list["policies"][0]["retentionDays"], 30);
    assert!(list["policies"][0]["lastPurgeAt"].is_i64());

    for bad in [
        json!({ "contentType": "knowledge" }),
        json!({ "contentType": "knowledge", "retentionDays": 0 }),
        // The audit log is not classified content: this would remove nothing.
        json!({ "contentType": "audit_log", "retentionDays": 30 }),
    ] {
        let (status, _) = call(&app, &admin, "POST", &all, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (_, answer) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(answer["deleted"], true);
    let (_, answer) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(answer["deleted"], false);
}

// ── Security reference architecture ──────────────────────────────────────────

/// The MCP tools `sra_*`.
#[tokio::test]
async fn an_infrastructure_is_assessed_against_a_blueprint() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = test_token("admin");
    let blueprints = format!("{SRA}/blueprints");
    let assessments = format!("{SRA}/assessments");
    let control = |id: &str, priority: &str| {
        json!({
            "id": id, "domain": "identity_access", "title": id, "description": "d",
            "priority": priority,
        })
    };
    let body = json!({
        "name": "Ours", "provider": "on_premises", "framework": "custom",
        "controls": [control("mfa", "critical"), control("sso", "high")],
    });
    let (status, made) = call(&app, &admin, "POST", &blueprints, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let blueprint = &made["blueprint"];
    assert_eq!(blueprint["status"], "draft");
    assert_eq!(blueprint["isBuiltin"], false);
    assert_eq!(blueprint["createdBy"], "test-user-1");
    assert_eq!(
        blueprint["controls"][0]["tags"],
        json!([]),
        "defaults are filled in"
    );
    let id = blueprint["id"].as_str().unwrap();
    let one = format!("{blueprints}/{id}");
    let (_, read) = call(
        &app,
        &admin,
        "PUT",
        &one,
        Some(&json!({ "status": "active" })),
    )
    .await;
    assert_eq!(read["blueprint"]["status"], "active");
    assert_eq!(read["blueprint"]["name"], "Ours");
    let list = format!("{blueprints}?provider=on_premises&framework=custom&status=active");
    let (_, list) = call(&app, &admin, "GET", &list, None).await;
    assert_eq!(list["items"][0]["id"], id);

    let body = json!({
        "blueprintId": id, "name": "Q4",
        "controlResults": [{ "controlId": "sso", "status": "not_implemented" }],
    });
    let (status, made) = call(&app, &admin, "POST", &assessments, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["assessment"]["status"], "in_progress");
    assert!(made["assessment"].get("summary").is_none());
    let assessment = format!(
        "{assessments}/{}",
        made["assessment"]["id"].as_str().unwrap()
    );
    let results = json!({ "controlResults": [
        { "controlId": "mfa", "status": "fully_implemented" },
        { "controlId": "sso", "status": "not_implemented" },
    ] });
    let (status, _) = call(&app, &admin, "PUT", &assessment, Some(&results)).await;
    assert_eq!(status, StatusCode::OK);
    let generate = format!("{assessment}/generate");
    let (status, scored) = call(&app, &admin, "POST", &generate, None).await;
    assert_eq!(status, StatusCode::OK, "{scored}");
    let (_, read) = call(&app, &admin, "GET", &assessment, None).await;
    assert_eq!(read, scored, "the score is kept");
    assert_eq!(read["assessment"]["status"], "completed");
    assert_eq!(read["assessment"]["summary"]["complianceScore"], 50.0);
    assert_eq!(
        read["assessment"]["summary"]["topGaps"],
        json!(["sso (identity_access)"])
    );

    let (_, summary) = call(&app, &admin, "GET", &format!("{SRA}/summary"), None).await;
    let summary = &summary["summary"];
    assert!(summary["totalAssessments"].as_i64().unwrap() >= 1);
    assert!(summary["byProvider"]["on_premises"].as_i64().unwrap() >= 1);
    assert!(summary["avgComplianceScore"].is_number());
    assert!(!summary["recentAssessments"].as_array().unwrap().is_empty());

    for (path, bad) in [
        (
            &blueprints,
            json!({ "name": "x", "provider": "moon", "framework": "custom" }),
        ),
        (
            &blueprints,
            json!({ "provider": "aws", "framework": "custom" }),
        ),
        (
            &assessments,
            json!({ "blueprintId": id, "name": "x", "status": "draft" }),
        ),
    ] {
        let (status, _) = call(&app, &admin, "POST", path, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let orphan = json!({ "blueprintId": "none", "name": "x" });
    let (status, _) = call(&app, &admin, "POST", &assessments, Some(&orphan)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = call(&app, &admin, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for path in [&one, &assessment, &generate] {
        let method = if path.ends_with("generate") {
            "POST"
        } else {
            "GET"
        };
        let (status, _) = call(&app, &admin, method, path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{path}");
    }
}

/// What the server brings along at every start.
#[tokio::test]
async fn the_built_in_blueprints_mappings_and_templates_are_there() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    sqlx::query("UPDATE iac.templates SET name = 'Mine' WHERE id = 'builtin-aws-cloudtrail'")
        .execute(&pool)
        .await
        .unwrap();
    for _ in 0..2 {
        sra::seed_builtins(&pool).await.unwrap();
        iac::seed_builtins(&pool).await.unwrap();
    }

    let path = format!("{SRA}/blueprints/sra-builtin-aws-sra");
    let (status, aws) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK, "{aws}");
    assert_eq!(aws["blueprint"]["isBuiltin"], true);
    assert_eq!(aws["blueprint"]["controls"].as_array().unwrap().len(), 25);
    for id in ["sra-builtin-cisa-tra", "sra-builtin-mcra"] {
        let (status, _) = call(&app, &admin, "GET", &format!("{SRA}/blueprints/{id}"), None).await;
        assert_eq!(status, StatusCode::OK, "{id}");
    }
    let path = format!("{SRA}/compliance-mappings?domain=identity_access&framework=NIST%20CSF");
    let (_, found) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(found["mappings"][0]["controlId"], "PR.AC", "{found}");
    assert_eq!(found["mappings"].as_array().unwrap().len(), 1);
    // The Terraform for a control of the AWS blueprint.
    let path = "/api/v1/iac/sra/aws-sra-002/templates";
    let (_, found) = call(&app, &admin, "GET", path, None).await;
    let found = found["items"].as_array().unwrap();
    assert!(
        found
            .iter()
            .any(|t| t["id"] == "builtin-aws-guardduty" && t["isBuiltin"] == true)
    );
    let path = "/api/v1/iac/templates/builtin-aws-guardduty";
    let (_, template) = call(&app, &admin, "GET", path, None).await;
    assert!(
        template["files"][0]["content"]
            .as_str()
            .unwrap()
            .contains("aws_guardduty_detector")
    );
}

// ── Access reviews ───────────────────────────────────────────────────────────

#[tokio::test]
async fn an_access_review_takes_away_what_it_decided_to() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let user = unique("leaver");
    let key = unique("key");
    let role = unique("role");
    sqlx::query(
        "WITH u AS (INSERT INTO auth.users (id, email, display_name, created_at, updated_at)
                    VALUES ($1, $1 || '@example.com', 'Lee Ver', 1, 1)),
              r AS (INSERT INTO rbac.role_definitions (id, name, permissions_json, created_at)
                    VALUES ($3, 'Keeper', '[{\"resource\": \"x\", \"actions\": [\"y\"]}]', 1)),
              a AS (INSERT INTO rbac.user_role_assignments (user_id, role_id, assigned_by, assigned_at)
                    VALUES ($1, $3, 'test', 1))
         INSERT INTO auth.api_keys (id, name, key_hash, key_prefix, role, user_id, created_at)
         VALUES ($2, 'CI', $2, 'sck_abc', 'viewer', $1, 1)",
    )
    .bind(&user)
    .bind(&key)
    .bind(&role)
    .execute(&pool)
    .await
    .unwrap();

    let reviewer = test_token_for("reviewer-1", "admin");
    let other = test_token_for("other-admin", "admin");
    let (status, report) = call(
        &app,
        &reviewer,
        "GET",
        &format!("{REVIEW}/entitlements"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{report}");
    let mine: Vec<&Value> = report["entitlements"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["userId"] == user.as_str())
        .collect();
    let kinds: Vec<&Value> = mine.iter().map(|e| &e["entitlementType"]).collect();
    assert_eq!(kinds, ["api_key", "role", "tenant"]);
    assert_eq!(mine[1]["details"]["permissionCount"], 1);
    assert_eq!(mine[1]["userName"], "Lee Ver");
    assert!(!report.to_string().contains("keyHash"));

    let campaigns = format!("{REVIEW}/campaigns");
    let body = json!({ "name": "Q4", "reviewerIds": ["reviewer-1"], "expiryDays": 7 });
    let (status, made) = call(&app, &other, "POST", &campaigns, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["campaign"]["status"], "in_review");
    assert_eq!(made["campaign"]["createdBy"], "other-admin");
    let id = made["campaign"]["id"].as_str().unwrap();
    let one = format!("{campaigns}/{id}");
    let (_, read) = call(&app, &other, "GET", &one, None).await;
    let entitlements = read["campaign"]["entitlements"].as_array().unwrap();
    let entitlement = |kind: &str| {
        entitlements
            .iter()
            .find(|e| e["userId"] == user.as_str() && e["entitlementType"] == kind)
            .unwrap()["id"]
            .as_str()
            .unwrap()
    };

    let decide = async |token: &str, entitlement: &str, decision: &str| {
        let body = json!({ "entitlementId": entitlement, "decision": decision });
        call(
            &app,
            token,
            "POST",
            &format!("{one}/decisions"),
            Some(&body),
        )
        .await
    };
    let (status, _) = decide(&other, entitlement("role"), "revoke").await;
    assert_eq!(status, StatusCode::CONFLICT, "not one of its reviewers");
    let (status, _) = decide(&reviewer, "none", "revoke").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = decide(&reviewer, entitlement("role"), "shrug").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, made) = decide(&reviewer, entitlement("role"), "revoke").await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    assert_eq!(made["decision"]["reviewerId"], "reviewer-1");
    decide(&reviewer, entitlement("api_key"), "approve").await;
    decide(&reviewer, entitlement("api_key"), "revoke").await;
    let (_, read) = call(&app, &other, "GET", &one, None).await;
    assert_eq!(
        read["campaign"]["decisions"].as_array().unwrap().len(),
        2,
        "the last one counts"
    );

    let held = async || -> (bool, bool) {
        sqlx::query_as(
            "SELECT EXISTS (SELECT 1 FROM rbac.user_role_assignments
                            WHERE user_id = $1 AND revoked_at IS NULL),
                    EXISTS (SELECT 1 FROM auth.api_keys WHERE id = $2 AND revoked_at IS NULL)",
        )
        .bind(&user)
        .bind(&key)
        .fetch_one(&pool)
        .await
        .unwrap()
    };
    assert_eq!(
        held().await,
        (true, true),
        "nothing is taken away before it closes"
    );
    let close = format!("{one}/close");
    let (status, closed) = call(&app, &other, "POST", &close, None).await;
    assert_eq!(status, StatusCode::OK, "{closed}");
    assert_eq!(closed["campaign"]["status"], "closed");
    assert_eq!(held().await, (false, false));
    let who = common::audited_by(&pool, "access_review.campaign_closed", "campaignId", id).await;
    assert_eq!(who, "other-admin");
    let (status, _) = call(&app, &other, "POST", &close, None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = decide(&reviewer, entitlement("tenant"), "flag").await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, list) = call(
        &app,
        &other,
        "GET",
        &format!("{campaigns}?status=closed"),
        None,
    )
    .await;
    let list = list["campaigns"].as_array().unwrap();
    assert!(list.iter().any(|c| c["id"] == id));

    // One nobody closed in time.
    let (_, late) = call(&app, &other, "POST", &campaigns, Some(&body)).await;
    let late = late["campaign"]["id"].as_str().unwrap();
    sqlx::query("UPDATE access_review.campaigns SET expires_at = 1 WHERE id = $1")
        .bind(late)
        .execute(&pool)
        .await
        .unwrap();
    let path = format!("{campaigns}/{late}/close");
    let (status, answer) = call(&app, &other, "POST", &path, None).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(answer["error"], "The campaign is expired");

    for bad in [
        json!({ "reviewerIds": ["r"] }),
        json!({ "name": "x", "reviewerIds": [] }),
    ] {
        let (status, _) = call(&app, &other, "POST", &campaigns, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, _) = call(&app, &other, "GET", &format!("{campaigns}/none"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let operator = test_token("operator");
    let (status, _) = call(&app, &operator, "GET", &campaigns, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

/// SecurityOverviewTab offers to make a certificate.
#[tokio::test]
async fn no_certificate_is_claimed_to_be_generated() {
    let app = test_app();
    let admin = test_token("admin");
    let (status, tls) = call(&app, &admin, "GET", "/api/v1/security/tls", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(tls["autoGenerated"], false);
    let path = "/api/v1/security/tls/generate";
    let (status, answer) = call(&app, &admin, "POST", path, None).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert!(answer["message"].is_string());
}

/// A list that could not be read is not an empty one: the settings page would
/// offer to set keys that are stored.
#[tokio::test]
async fn secrets_that_cannot_be_read_are_an_error() {
    let Some(state) = common::db_state().await else {
        return;
    };
    state.db().unwrap().close().await;
    let app = sy_core::server::build_router(state);
    let admin = common::test_token("admin");
    for (method, path, body) in [
        ("GET", "/api/v1/secrets", None),
        ("GET", "/api/v1/secrets/SOME_KEY", None),
        ("PUT", "/api/v1/secrets/SOME_KEY", Some(r#"{"value":"x"}"#)),
        ("DELETE", "/api/v1/secrets/SOME_KEY", None),
    ] {
        let request = common::authed_request(method, path, &admin, body);
        let (status, answer) = common::send(app.clone(), request).await;
        assert!(status.is_server_error(), "{method} {path}: {status}");
        assert!(
            common::json(&answer)["error"].is_string(),
            "{method} {path}"
        );
    }
}
