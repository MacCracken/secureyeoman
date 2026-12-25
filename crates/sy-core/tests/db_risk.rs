//! Database-backed risk tests: assessments and departments read from the
//! shipped `risk` schema, at the TS paths and in its wire shapes. Skipped
//! unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::{authed_request as req, call, send};
use serde_json::{Value, json};
use sy_core::server::build_router;

async fn get(app: &Router, token: &str, path: &str) -> (StatusCode, Value) {
    call(app, token, "GET", path, None).await
}

fn find<'a>(list: &'a Value, id: &str) -> Option<&'a Value> {
    list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["id"] == id)
}

#[tokio::test]
async fn assessments_and_departments_follow_the_ts_contract() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().to_string();

    let (root, child) = (format!("root-{tag}"), format!("child-{tag}"));
    for (id, parent) in [(&root, None), (&child, Some(&root))] {
        sqlx::query("INSERT INTO risk.departments (id, name, parent_id, objectives) VALUES ($1, $1, $2, NULL)")
            .bind(id)
            .bind(parent)
            .execute(&pool)
            .await
            .unwrap();
    }
    let (done, pending) = (format!("done-{tag}"), format!("pending-{tag}"));
    sqlx::query(
        "INSERT INTO risk.assessments
           (id, name, status, composite_score, risk_level, findings_count, department_id, created_at, completed_at)
         VALUES ($1, 'Q3 review', 'completed', 72, 'high', 3, $2, 1000, 2000),
                ($3, 'Q4 review', 'pending', NULL, NULL, 0, NULL, 3000, NULL)",
    )
    .bind(&done)
    .bind(&root)
    .bind(&pending)
    .execute(&pool)
    .await
    .unwrap();

    // Assessments: `{ items, total }`, filtered by status, unset optionals omitted.
    let (status, list) = get(
        &app,
        &admin,
        "/api/v1/risk/assessments?status=completed&limit=100",
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert!(list["total"].as_i64().unwrap() >= 1);
    let completed = find(&list, &done).expect("completed assessment listed");
    assert_eq!(completed["compositeScore"], 72);
    assert_eq!(completed["riskLevel"], "high");
    assert_eq!(completed["findingsCount"], 3);
    assert_eq!(completed["departmentId"], root.as_str());
    assert_eq!(completed["completedAt"], 2000);
    assert_eq!(completed["assessmentTypes"], json!([]));
    assert!(find(&list, &pending).is_none());

    let (status, one) = get(&app, &admin, &format!("/api/v1/risk/assessments/{pending}")).await;
    assert_eq!(status, StatusCode::OK);
    let assessment = &one["assessment"];
    assert_eq!(assessment["status"], "pending");
    for absent in [
        "compositeScore",
        "riskLevel",
        "completedAt",
        "departmentId",
        "error",
    ] {
        assert!(
            assessment.get(absent).is_none(),
            "{absent} should be omitted: {assessment}"
        );
    }
    let (status, _) = get(&app, &admin, "/api/v1/risk/assessments/no-such-assessment").await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Departments: top level with `parentId=null`, children by parent id.
    let (status, roots) = get(
        &app,
        &admin,
        "/api/v1/risk/departments?parentId=null&limit=100",
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let root_dept = find(&roots, &root).expect("root department listed");
    assert_eq!(root_dept["objectives"], json!([]));
    assert_eq!(root_dept["riskAppetite"]["compliance"], 50);
    assert!(find(&roots, &child).is_none());
    let (_, children) = get(
        &app,
        &admin,
        &format!("/api/v1/risk/departments?parentId={root}"),
    )
    .await;
    assert_eq!(children["total"], 1);
    assert_eq!(children["items"][0]["parentId"], root.as_str());

    // Running an assessment is not ported: an explicit 501, not a 500.
    let (status, _) = send(
        app.clone(),
        req(
            "POST",
            "/api/v1/risk/assessments",
            &admin,
            Some(r#"{"name":"x"}"#),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);

    // Delete: 204, then 404.
    for id in [&done, &pending] {
        let path = format!("/api/v1/risk/assessments/{id}");
        let (status, _) = send(app.clone(), req("DELETE", &path, &admin, None)).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = send(app.clone(), req("DELETE", &path, &admin, None)).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    sqlx::query("DELETE FROM risk.departments WHERE id = ANY($1)")
        .bind(vec![child, root])
        .execute(&pool)
        .await
        .unwrap();
}

/// Create a department and return its id.
async fn department(app: &Router, admin: &str, body: Value) -> String {
    let (status, created) = call(app, admin, "POST", "/api/v1/risk/departments", Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    created["department"]["id"].as_str().unwrap().to_string()
}

#[tokio::test]
async fn the_summary_counts_open_risks_and_breaches_per_department() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().to_string();
    let dept = department(
        &app,
        &admin,
        json!({
            "name": format!("Finance {tag}"),
            "objectives": [{ "title": "Close on time" }],
            "riskAppetite": { "security": 40 },
        }),
    )
    .await;
    let base = format!("/api/v1/risk/departments/{dept}");

    let (_, one) = call(&app, &admin, "GET", &base, None).await;
    assert_eq!(one["department"]["riskAppetite"]["security"], 40.0);
    assert_eq!(one["department"]["riskAppetite"]["financial"], 50.0);
    assert_eq!(one["department"]["objectives"][0]["priority"], "medium");

    // 5 × 4 = 20 of 25 in security, 1 × 2 in compliance; a closed one is out.
    for (title, category, severity, likelihood, impact, status, due) in [
        ("Leak", "security", "critical", 5, 4, "open", "2020-01-31"),
        ("Late filing", "compliance", "low", 1, 2, "in_progress", ""),
        ("Old", "security", "critical", 5, 5, "closed", "2020-01-31"),
    ] {
        let (status, entry) = call(
            &app,
            &admin,
            "POST",
            "/api/v1/risk/register",
            Some(&json!({
                "departmentId": dept, "title": title, "category": category,
                "severity": severity, "likelihood": likelihood, "impact": impact,
                "status": status, "dueDate": due,
            })),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{entry}");
        assert_eq!(entry["entry"]["riskScore"], likelihood * impact);
    }

    let (status, snapshot) = call(&app, &admin, "POST", &format!("{base}/snapshot"), None).await;
    assert_eq!(status, StatusCode::CREATED, "{snapshot}");
    let score = &snapshot["score"];
    assert_eq!(score["domainScores"]["security"], 80.0);
    assert_eq!(score["domainScores"]["compliance"], 8.0);
    assert_eq!(score["overallScore"], 44.0);
    assert_eq!(score["openRisks"], 2);
    assert_eq!(score["overdueRisks"], 1);
    assert_eq!(
        score["appetiteBreaches"],
        json!([{ "domain": "security", "score": 80.0, "threshold": 40.0 }])
    );

    // What DepartmentalRiskTab reads on load.
    let (status, summary) = call(&app, &admin, "GET", "/api/v1/risk/summary", None).await;
    assert_eq!(status, StatusCode::OK, "{summary}");
    let summary = &summary["summary"];
    for total in [
        "totalDepartments",
        "totalOpenRisks",
        "totalOverdueRisks",
        "totalCriticalRisks",
        "appetiteBreaches",
    ] {
        assert!(summary[total].as_i64().unwrap() >= 1, "{total}: {summary}");
    }
    assert!(summary["averageScore"].is_number());
    let row = summary["departments"]
        .as_array()
        .unwrap()
        .iter()
        .find(|d| d["id"] == dept.as_str())
        .expect("department in the summary");
    assert_eq!(row["overallScore"], 44.0);
    assert_eq!(row["openRisks"], 2);
    assert_eq!(row["criticalRisks"], 1);
    assert_eq!(row["appetiteBreaches"], 1);
    assert_eq!(row["breached"], true);

    let (_, cells) = call(&app, &admin, "GET", "/api/v1/risk/heatmap", None).await;
    let cell = cells["cells"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["departmentId"] == dept.as_str() && c["domain"] == "security")
        .expect("security cell");
    assert_eq!(cell["score"], 80.0);
    assert_eq!(cell["breached"], true);

    let (_, card) = call(&app, &admin, "GET", &format!("{base}/scorecard"), None).await;
    let card = &card["scorecard"];
    assert_eq!(card["department"]["id"], dept.as_str());
    assert_eq!(card["openRisks"], 2);
    // Any status, highest score first, as TS listed them.
    assert_eq!(card["topRisks"][0]["title"], "Old");
    assert_eq!(card["topRisks"][1]["title"], "Leak");
    let (_, trend) = call(&app, &admin, "GET", &format!("{base}/trend?days=7"), None).await;
    assert_eq!(trend["points"][0]["overallScore"], 44.0);
    assert_eq!(trend["trend"], trend["points"]);

    // Reports in each format; the register's are CSV and JSON only.
    for (path, needle) in [
        (format!("department/{dept}?format=md"), "| Leak |"),
        (format!("department/{dept}?format=html"), "<td>Leak</td>"),
        (format!("department/{dept}?format=csv"), "overall_score,44"),
        (format!("department/{dept}"), "\"title\": \"Leak\""),
        ("executive?format=html".into(), "<table>"),
        ("register?format=csv".into(), "Leak,"),
    ] {
        let path = format!("/api/v1/risk/reports/{path}");
        let (status, bytes) = send(app.clone(), req("GET", &path, &admin, None)).await;
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert_eq!(status, StatusCode::OK, "{path}: {text}");
        assert!(text.contains(needle), "{path} lacks {needle}: {text}");
    }
    for path in ["executive?format=csv", "register?format=html"] {
        let path = format!("/api/v1/risk/reports/{path}");
        let (status, _) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{path}");
    }

    // Open risks keep a department from being deleted by accident.
    let (status, refused) = call(&app, &admin, "DELETE", &base, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    let (status, _) = call(&app, &admin, "DELETE", &format!("{base}?force=true"), None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(&app, &admin, "GET", &base, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn register_entries_are_validated_filtered_and_updated() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().to_string();
    let dept = department(&app, &admin, json!({ "name": format!("Ops {tag}") })).await;
    let entry = |extra: Value| {
        let mut body = json!({
            "departmentId": dept, "title": "Outage", "category": "operational",
            "severity": "high", "likelihood": 3, "impact": 3,
        });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        body
    };
    let register = "/api/v1/risk/register";
    for bad in [
        json!({ "title": "" }),
        json!({ "severity": "dire" }),
        json!({ "likelihood": 6 }),
        json!({ "dueDate": "soon" }),
        json!({ "mitigations": [{ "description": "Patch", "effectiveness": "total" }] }),
        json!({ "departmentId": "no-such-department" }),
    ] {
        let (status, body) = call(&app, &admin, "POST", register, Some(&entry(bad.clone()))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body}");
        assert!(body["error"].is_string());
    }
    let (status, created) = call(
        &app,
        &admin,
        "POST",
        register,
        Some(&entry(json!({ "owner": "ana", "dueDate": "2020-02-01" }))),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let id = created["entry"]["id"].as_str().unwrap();

    let filtered = |query: &str| format!("{register}?departmentId={dept}&{query}");
    for (query, total) in [
        ("overdue=true", 1),
        ("owner=ana&severity=high", 1),
        ("status=closed", 0),
        ("category=security", 0),
    ] {
        let (_, list) = call(&app, &admin, "GET", &filtered(query), None).await;
        assert_eq!(list["total"], total, "{query}: {list}");
    }

    let path = format!("{register}/{id}");
    let (status, updated) = call(
        &app,
        &admin,
        "PUT",
        &path,
        Some(&json!({ "status": "mitigated", "impact": 5 })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["entry"]["riskScore"], 15);
    assert_eq!(updated["entry"]["owner"], "ana", "absent fields are kept");
    let close = format!("{path}/close");
    let (status, closed) = call(&app, &admin, "PATCH", &close, None).await;
    assert_eq!(status, StatusCode::OK, "{closed}");
    assert_eq!(closed["entry"]["status"], "closed");
    assert!(closed["entry"]["closedAt"].is_i64(), "{closed}");
    let reopen = Some(&json!({ "status": "open" }));
    let (_, reopened) = call(&app, &admin, "PUT", &path, reopen).await;
    assert_eq!(reopened["entry"]["closedAt"], Value::Null);

    // Risk is read by auditors and written by admins only.
    let auditor = common::test_token("auditor");
    let (status, _) = call(&app, &auditor, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(&app, &auditor, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::OK);
    for (method, path) in [("GET", &path), ("PATCH", &close)] {
        let (status, _) = call(&app, &admin, method, path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
    let dept = format!("/api/v1/risk/departments/{dept}");
    let (status, _) = call(&app, &admin, "DELETE", &dept, None).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn feeds_ingest_findings_once_and_all_or_none() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let (status, feed) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/risk/feeds",
        Some(&json!({ "name": "Scanner", "sourceType": "upload", "category": "cyber" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{feed}");
    assert_eq!(feed["feed"]["enabled"], true);
    let id = feed["feed"]["id"].as_str().unwrap();
    let ingest = format!("/api/v1/risk/feeds/{id}/ingest");
    let finding = |source_ref: &str, severity: &str| json!({ "sourceRef": source_ref, "category": "cyber", "severity": severity, "title": "CVE" });

    let batch = json!([finding("a", "high"), finding("b", "no-such-severity")]);
    let (status, _) = call(&app, &admin, "POST", &ingest, Some(&batch)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let batch = json!([finding("a", "high"), finding("b", "low")]);
    let (status, first) = call(&app, &admin, "POST", &ingest, Some(&batch)).await;
    assert_eq!(status, StatusCode::OK, "{first}");
    assert_eq!(first, json!({ "created": 2, "skipped": 0 }));
    let (_, again) = call(&app, &admin, "POST", &ingest, Some(&batch)).await;
    assert_eq!(again, json!({ "created": 0, "skipped": 2 }));
    let (status, _) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/risk/feeds/no-such-feed/ingest",
        Some(&json!([])),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let findings = format!("/api/v1/risk/findings?feedId={id}");
    let (_, list) = call(
        &app,
        &admin,
        "GET",
        &format!("{findings}&severity=high"),
        None,
    )
    .await;
    assert_eq!(list["total"], 1);
    let first = list["items"][0]["id"].as_str().unwrap();
    for (action, status) in [("acknowledge", "acknowledged"), ("resolve", "resolved")] {
        let path = format!("/api/v1/risk/findings/{first}/{action}");
        let (code, body) = call(&app, &admin, "PATCH", &path, None).await;
        assert_eq!(code, StatusCode::OK, "{body}");
        assert_eq!(body["finding"]["status"], status);
    }
    let (_, open) = call(
        &app,
        &admin,
        "GET",
        &format!("{findings}&status=open"),
        None,
    )
    .await;
    assert_eq!(open["total"], 1);

    let (_, feeds) = call(&app, &admin, "GET", "/api/v1/risk/feeds", None).await;
    let listed = feeds["feeds"].as_array().unwrap();
    let listed = listed.iter().find(|f| f["id"] == id).unwrap();
    assert_eq!(listed["recordCount"], 2);
    let path = format!("/api/v1/risk/feeds/{id}");
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_completed_assessment_serves_its_stored_report() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().to_string();
    let (done, running) = (format!("rep-{tag}"), format!("run-{tag}"));
    sqlx::query(
        "INSERT INTO risk.assessments (id, name, status, created_at, report_csv)
         VALUES ($1, 'Done', 'completed', 1, 'a,b'), ($2, 'Running', 'running', 1, NULL)",
    )
    .bind(&done)
    .bind(&running)
    .execute(&pool)
    .await
    .unwrap();
    let path = |id: &str, format: &str| format!("/api/v1/risk/assessments/{id}/report/{format}");
    let (status, bytes) = send(app.clone(), req("GET", &path(&done, "csv"), &admin, None)).await;
    assert_eq!((status, &bytes[..]), (StatusCode::OK, &b"a,b"[..]));
    for (id, format, want) in [
        (&done, "html", StatusCode::NOT_FOUND),
        (&done, "pdf", StatusCode::BAD_REQUEST),
        (&running, "csv", StatusCode::CONFLICT),
        (&tag, "csv", StatusCode::NOT_FOUND),
    ] {
        let (status, _) = call(&app, &admin, "GET", &path(id, format), None).await;
        assert_eq!(status, want, "{format}");
    }
    sqlx::query("DELETE FROM risk.assessments WHERE id = ANY($1)")
        .bind(vec![done, running])
        .execute(&pool)
        .await
        .unwrap();
}
