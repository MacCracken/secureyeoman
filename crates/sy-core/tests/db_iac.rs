//! Database-backed tests of the IaC template library and deployment log over
//! the shipped `iac` tables. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{call, test_token};
use serde_json::json;
use sy_core::server::build_router;

#[tokio::test]
async fn templates_are_found_by_tool_and_control() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    let id = format!("tpl-{}", uuid::Uuid::now_v7());
    let control = format!("ctl-{id}");
    sqlx::query(
        "INSERT INTO iac.templates (id, name, tool, cloud_provider, files, sra_control_ids,
            compiled_at, valid)
         VALUES ($1, 'S3 baseline', 'terraform', 'aws',
            '[{\"path\": \"main.tf\", \"content\": \"x\"}]', jsonb_build_array($2::text), 5, true)",
    )
    .bind(&id)
    .bind(&control)
    .execute(&pool)
    .await
    .unwrap();

    for list in [
        format!("/api/v1/iac/sra/{control}/templates"),
        format!("/api/v1/iac/templates?sraControlId={control}&tool=terraform&cloudProvider=aws"),
    ] {
        let (status, found) = call(&app, &admin, "GET", &list, None).await;
        assert_eq!(status, StatusCode::OK, "{found}");
        assert_eq!(found["total"], 1);
        assert_eq!(found["items"][0]["id"], id.as_str());
        assert_eq!(found["items"][0]["sraControlIds"], json!([control]));
        assert_eq!(found["items"][0]["files"], json!([]), "left out of lists");
    }
    let other = format!("/api/v1/iac/templates?sraControlId={control}&tool=pulumi");
    let (_, none) = call(&app, &admin, "GET", &other, None).await;
    assert_eq!(none["total"], 0);

    let path = format!("/api/v1/iac/templates/{id}");
    let (_, template) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(template["cloudProvider"], "aws");
    assert_eq!(template["files"][0]["path"], "main.tf");
    assert_eq!(template["ref"], "main");

    let (status, _) = call(&app, &test_token("operator"), "GET", &path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, gone) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!((status, &gone["ok"]), (StatusCode::OK, &json!(true)));
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn deployments_are_recorded_with_what_they_did() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = test_token("admin");
    let all = "/api/v1/iac/deployments";
    let template = format!("tpl-{}", uuid::Uuid::now_v7());
    for bad in [
        json!({ "templateId": "t" }),
        json!({ "templateId": "t", "templateName": template, "status": "splendid" }),
    ] {
        let (status, _) = call(&app, &admin, "POST", all, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let report = json!({
        "templateId": "t", "templateName": template, "templateVersion": "1.2.0",
        "status": "applied", "variables": { "region": "eu-west-1", "password": "hunter2" },
        "applyOutput": "done", "resourcesCreated": 3,
    });
    let (status, made) = call(&app, &admin, "POST", all, Some(&report)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let id = made["deployment"]["id"].as_str().unwrap();

    let list = format!("{all}?templateName={template}");
    let (_, listed) = call(&app, &admin, "GET", &list, None).await;
    assert_eq!(listed["deployments"].as_array().unwrap().len(), 1);
    let (_, one) = call(&app, &admin, "GET", &format!("{all}/{id}"), None).await;
    for deployment in [&listed["deployments"][0], &one] {
        assert_eq!(deployment["id"], id);
        assert_eq!(deployment["status"], "applied");
        assert_eq!(deployment["templateVersion"], "1.2.0");
        assert_eq!(deployment["resourcesCreated"], 3);
        assert_eq!(deployment["deployedBy"], "test-user-1");
        assert!(deployment["deployedAt"].as_i64().unwrap() > 1_700_000_000_000);
        assert_eq!(deployment["variables"]["region"], "eu-west-1");
        assert_eq!(deployment["variables"]["password"], "[REDACTED]");
    }
    let (status, _) = call(&app, &admin, "GET", &format!("{all}/none"), None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn only_the_newest_deployments_of_a_template_are_kept() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = test_token("admin");
    let busy = format!("busy-{}", uuid::Uuid::now_v7());
    let quiet = format!("quiet-{}", uuid::Uuid::now_v7());
    // A hundred of one template, and an older one of another.
    sqlx::query(
        "INSERT INTO iac.deployments
           (id, template_id, template_name, template_version, status, deployed_by, deployed_at)
         SELECT $1 || n, 't', $1, '1', 'applied', 'ci', n FROM generate_series(1, 100) n
         UNION ALL SELECT $2, 't', $2, '1', 'applied', 'ci', 0",
    )
    .bind(&busy)
    .bind(&quiet)
    .execute(&pool)
    .await
    .unwrap();

    let all = "/api/v1/iac/deployments";
    let report = json!({ "templateId": "t", "templateName": busy, "status": "applied" });
    let (status, made) = call(&app, &admin, "POST", all, Some(&report)).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");

    let kept: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM iac.deployments WHERE template_name IN ($1, $2) ORDER BY deployed_at DESC",
    )
    .bind(&busy)
    .bind(&quiet)
    .fetch_all(&pool)
    .await
    .unwrap();
    assert_eq!(kept.len(), 101);
    assert_eq!(kept[0], made["deployment"]["id"].as_str().unwrap());
    assert_eq!(kept[99], format!("{busy}2"), "the oldest made room");
    assert_eq!(kept[100], quiet);
}
