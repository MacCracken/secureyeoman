//! Database-backed tests of the ATHI threat scenarios
//! (`security.athi_scenarios`) in the shapes the dashboard's ATHI tab reads,
//! and of the ML security summary. Skipped unless `SY_TEST_DATABASE_URL` is
//! set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::db::audit::{self, NewAuditEntry};
use sy_core::server::build_router;

const SCENARIOS: &str = "/api/v1/security/athi/scenarios";

#[tokio::test]
async fn scenarios_feed_the_matrix_and_the_summary() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let org = format!("org-{}", uuid::Uuid::now_v7());
    let scenario = |title: &str, techniques: Value, likelihood: i64, severity: i64| {
        json!({
            "title": title, "actor": "insider", "techniques": techniques,
            "harms": ["data_breach"], "impacts": ["ip_theft"],
            "likelihood": likelihood, "severity": severity,
        })
    };

    for (field, value) in [
        ("actor", json!("martian")),
        ("techniques", json!([])),
        ("harms", json!(["boredom"])),
        ("likelihood", json!(6)),
        ("status", json!("passing")),
        ("title", json!(null)),
    ] {
        let mut body = scenario("x", json!(["model_theft"]), 3, 3);
        body[field] = value;
        let (status, body) = call(&app, &admin, "POST", SCENARIOS, Some(&body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{field}: {body}");
    }

    let mut ids = Vec::new();
    for body in [
        scenario("Theft", json!(["model_theft", "supply_chain"]), 4, 5),
        scenario("Injection", json!(["supply_chain"]), 2, 3),
    ] {
        let (status, created) = call(&app, &admin, "POST", SCENARIOS, Some(&body)).await;
        assert_eq!(status, StatusCode::CREATED, "{created}");
        let created = &created["scenario"];
        assert_eq!(created["status"], "identified");
        assert_eq!(created["mitigations"], json!([]));
        assert_eq!(created["linkedEventIds"], json!([]));
        ids.push(created["id"].as_str().unwrap().to_string());
    }
    // An organisation of its own, so other rows do not count.
    sqlx::query("UPDATE security.athi_scenarios SET org_id = $1 WHERE id = ANY($2)")
        .bind(&org)
        .bind(&ids)
        .execute(&pool)
        .await
        .unwrap();

    let (_, list) = call(
        &app,
        &admin,
        "GET",
        &format!("{SCENARIOS}?orgId={org}"),
        None,
    )
    .await;
    assert_eq!(list["total"], 2);
    assert_eq!(list["items"][0]["title"], "Theft", "highest risk first");
    assert_eq!(list["items"][0]["riskScore"], 20);

    let (_, matrix) = call(
        &app,
        &admin,
        "GET",
        &format!("/api/v1/security/athi/matrix?orgId={org}"),
        None,
    )
    .await;
    let shared = matrix["matrix"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["technique"] == "supply_chain")
        .unwrap();
    assert_eq!(shared["actor"], "insider");
    assert_eq!(shared["count"], 2);
    assert_eq!(shared["avgRiskScore"], 13.0);
    assert_eq!(shared["maxRiskScore"], 20);
    assert_eq!(shared["scenarioIds"].as_array().unwrap().len(), 2);

    // An update keeps what it does not name; a mitigation counts as coverage
    // once it is in place.
    let path = format!("{SCENARIOS}/{}", ids[1]);
    let (status, updated) = call(
        &app,
        &admin,
        "PUT",
        &path,
        Some(&json!({
            "status": "mitigated",
            "mitigations": [{ "description": "Pin", "status": "verified" }],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["scenario"]["title"], "Injection");
    let summary = format!("/api/v1/security/athi/summary?orgId={org}");
    let (_, summary) = call(&app, &admin, "GET", &summary, None).await;
    assert_eq!(
        summary["summary"]["byStatus"],
        json!({ "identified": 1, "mitigated": 1 })
    );
    assert_eq!(summary["summary"]["byActor"], json!({ "insider": 2 }));
    assert_eq!(summary["summary"]["totalScenarios"], 2);
    assert_eq!(summary["summary"]["averageRiskScore"], 13.0);
    assert_eq!(summary["summary"]["mitigationCoverage"], 50);
    assert_eq!(summary["summary"]["topRisks"][0]["title"], "Theft");
    let (_, top) = call(
        &app,
        &admin,
        "GET",
        &format!("/api/v1/security/athi/top-risks?limit=1&orgId={org}"),
        None,
    )
    .await;
    assert_eq!(top["topRisks"].as_array().unwrap().len(), 1);

    // Linked events are stored, each once.
    let link = format!("{path}/link-events");
    for events in [json!(["e1", "e2"]), json!(["e2"])] {
        let body = json!({ "eventIds": events });
        let (status, _) = call(&app, &admin, "POST", &link, Some(&body)).await;
        assert_eq!(status, StatusCode::OK);
    }
    let (_, linked) = call(&app, &admin, "GET", &path, None).await;
    let mut events = linked["scenario"]["linkedEventIds"].clone();
    events
        .as_array_mut()
        .unwrap()
        .sort_by_key(|e| e.to_string());
    assert_eq!(events, json!(["e1", "e2"]));

    let (_, using) = call(
        &app,
        &admin,
        "GET",
        &format!("{SCENARIOS}/by-technique/model_theft"),
        None,
    )
    .await;
    let using = using["scenarios"].as_array().unwrap();
    assert!(using.iter().any(|s| s["id"] == ids[0].as_str()));
    assert!(using.iter().all(|s| s["id"] != ids[1].as_str()));
    for id in &ids {
        let path = format!("{SCENARIOS}/{id}");
        let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = call(&app, &admin, "PUT", &path, Some(&json!({}))).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn the_ml_summary_counts_detections_in_the_audit_log() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let trail = state.audit().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let path = "/api/v1/security/ml/summary?period=24h";
    let (status, before) = call(&app, &admin, "GET", path, None).await;
    assert_eq!(status, StatusCode::OK, "{before}");
    for event in ["injection_attempt", "injection_attempt", "auth_success"] {
        let entry = NewAuditEntry::new(event, "security", "test");
        audit::append(&pool, trail.signing_key(), &entry)
            .await
            .unwrap();
    }
    let (_, after) = call(&app, &admin, "GET", path, None).await;
    let count = |summary: &Value, kind: &str| summary["detections"][kind].as_i64().unwrap();
    assert_eq!(
        count(&after, "injectionAttempt"),
        count(&before, "injectionAttempt") + 2
    );
    assert_eq!(count(&after, "total"), count(&before, "total") + 2);
    assert!(after["riskScore"].as_i64().unwrap() >= 30);
    assert_eq!(after["period"], "24h");
    let trend = after["trend"].as_array().unwrap();
    assert_eq!(trend.len(), 24);
    assert!(trend[23]["count"].as_i64().unwrap() >= 2);

    // Nothing detects anomalies here, so it cannot be switched on.
    assert_eq!(after["enabled"], false);
    let policy = "/api/v1/security/policy";
    let body = json!({ "allowAnomalyDetection": true });
    let (status, _) = call(&app, &admin, "PATCH", policy, Some(&body)).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
}
