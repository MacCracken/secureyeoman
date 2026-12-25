//! Database-backed tests of the tenant registry, in the shapes the dashboard
//! reads. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json as js;
use sy_core::server::build_router;

const TENANTS: &str = "/api/v1/admin/tenants";

#[tokio::test]
async fn tenants_are_created_listed_changed_and_deleted() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token_for("tenant-admin", "admin");
    let slug = format!("t-{}", uuid::Uuid::now_v7());

    for bad in [
        js!({ "name": "Acme" }),
        js!({ "name": " ", "slug": slug }),
        js!({ "name": "Acme", "slug": "-acme" }),
        js!({ "name": "Acme", "slug": "acme-" }),
        js!({ "name": "Acme", "slug": "Acme" }),
        js!({ "name": "Acme", "slug": "a".repeat(64) }),
    ] {
        let (status, body) = call(&app, &admin, "POST", TENANTS, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}: {body}");
    }

    let new = js!({ "name": "Acme", "slug": slug });
    let (status, body) = call(&app, &admin, "POST", TENANTS, Some(&new)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let tenant = body["tenant"].clone();
    assert_eq!(tenant["slug"], slug.as_str());
    assert_eq!(tenant["plan"], "free");
    assert_eq!(tenant["metadata"], js!({}));
    assert!(tenant["createdAt"].is_i64() && tenant["updatedAt"].is_i64());
    let id = tenant["id"].as_str().unwrap();
    let by = common::audited_by(&pool, "tenant_created", "tenantId", id).await;
    assert_eq!(by, "tenant-admin");
    let (status, body) = call(&app, &admin, "POST", TENANTS, Some(&new)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "a slug is unique: {body}");

    let (status, body) = call(&app, &admin, "GET", TENANTS, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!((&body["limit"], &body["offset"]), (&js!(50), &js!(0)));
    let total = body["total"].as_i64().unwrap();
    // The newest is on the last page.
    let last = format!("{TENANTS}?limit=1&offset={}", total - 1);
    let (_, body) = call(&app, &admin, "GET", &last, None).await;
    assert_eq!(body["tenants"], js!([tenant]));
    assert_eq!(body["total"], total, "counts every page");

    let path = format!("{TENANTS}/{id}");
    let (status, body) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!((status, &body["tenant"]), (StatusCode::OK, &tenant));
    let (status, body) = call(&app, &admin, "PUT", &path, Some(&js!({ "plan": "pro" }))).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["tenant"]["plan"], "pro");
    assert_eq!(body["tenant"]["name"], "Acme", "left out, so kept");
    let change = js!({ "name": "Acme Ltd", "metadata": { "region": "eu" } });
    let (_, body) = call(&app, &admin, "PUT", &path, Some(&change)).await;
    assert_eq!(body["tenant"]["name"], "Acme Ltd");
    assert_eq!(body["tenant"]["plan"], "pro");
    assert_eq!(body["tenant"]["metadata"], js!({ "region": "eu" }));

    let operator = common::test_token("operator");
    let (status, _) = call(&app, &operator, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let default = format!("{TENANTS}/default");
    let (status, _) = call(&app, &admin, "DELETE", &default, None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    common::audited_by(&pool, "tenant_deleted", "tenantId", id).await;
    for method in ["GET", "DELETE"] {
        let (status, _) = call(&app, &admin, method, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
    let (status, _) = call(&app, &admin, "PUT", &path, Some(&change)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}
