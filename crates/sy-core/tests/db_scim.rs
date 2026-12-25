//! Database-backed SCIM tests: provisioning users and groups the way identity
//! providers do — look up by filter, create, PATCH, deprovision. Skipped
//! unless `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;

const USERS: &str = "/api/v1/scim/v2/Users";
const GROUPS: &str = "/api/v1/scim/v2/Groups";

#[tokio::test]
async fn users_are_provisioned_filtered_patched_and_deactivated() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let name = format!("scim-{}@example.com", uuid::Uuid::now_v7());

    let by_name = format!("{USERS}?filter=userName%20eq%20%22{name}%22");
    let (status, none) = call(&app, &admin, "GET", &by_name, None).await;
    assert_eq!(status, StatusCode::OK, "{none}");
    assert_eq!(none["totalResults"], 0);
    assert_eq!(none["itemsPerPage"], 0);

    let (status, refused) = call(&app, &admin, "POST", USERS, Some(&json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(refused["detail"], "userName is required");
    let body = json!({
        "schemas": ["urn:ietf:params:scim:schemas:core:2.0:User"],
        "userName": name, "externalId": "ext-1", "displayName": "Dana",
        "name": { "givenName": "Dana" },
        "emails": [{ "value": "home@example.com" }, { "value": "work@example.com", "primary": true }],
        "roles": ["operator"],
    });
    let (status, user) = call(&app, &admin, "POST", USERS, Some(&body)).await;
    assert_eq!(status, StatusCode::CREATED, "{user}");
    assert_eq!(user["userName"], name.as_str());
    assert_eq!(user["active"], true);
    assert_eq!(user["roles"], json!(["operator"]));
    assert_eq!(
        user["emails"],
        json!([{ "value": "work@example.com", "primary": true }])
    );
    let created = user["meta"]["created"].as_str().unwrap();
    assert!(
        chrono::DateTime::parse_from_rfc3339(created).is_ok(),
        "{created}"
    );
    let (status, taken) = call(&app, &admin, "POST", USERS, Some(&body)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(taken["scimType"], "uniqueness");

    // The filter finds that user alone, whatever the case of the name.
    let shout = format!(
        "{USERS}?filter=userName%20eq%20%22{}%22",
        name.to_uppercase()
    );
    for query in [&by_name, &shout] {
        let (_, found) = call(&app, &admin, "GET", query, None).await;
        assert_eq!(found["totalResults"], 1, "{query}");
        assert_eq!(found["Resources"][0]["id"], user["id"]);
    }
    // One it cannot evaluate is refused, not dropped.
    for filter in [
        "userName%20sw%20%22a%22",
        "nickName%20eq%20%22a%22",
        "nonsense",
    ] {
        let path = format!("{USERS}?filter={filter}");
        let (status, refused) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{filter}");
        assert_eq!(refused["scimType"], "invalidFilter");
    }

    // PATCH: Okta's shape without a path, Azure's with "Replace" and "False".
    let path = format!("{USERS}/{}", user["id"].as_str().unwrap());
    let patch = |ops: Value| json!({ "Operations": ops });
    let okta = patch(json!([{ "op": "replace", "value": { "active": false } }]));
    let (status, patched) = call(&app, &admin, "PATCH", &path, Some(&okta)).await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["active"], false);
    assert_eq!(patched["displayName"], "Dana");
    let azure = patch(json!([
        { "op": "Replace", "path": "active", "value": "True" },
        { "op": "Add", "path": "emails[type eq \"work\"].value", "value": "new@example.com" },
        { "op": "Remove", "path": "displayName" },
    ]));
    let (status, patched) = call(&app, &admin, "PATCH", &path, Some(&azure)).await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(patched["active"], true);
    assert_eq!(patched["emails"][0]["value"], "new@example.com");
    assert!(patched.get("displayName").is_none());
    // Azure may qualify a name with its schema; ignored, this would have
    // answered 200 for a user who stays active.
    let qualified = "urn:ietf:params:scim:schemas:core:2.0:User:active";
    for (ops, active) in [
        (
            json!([{ "op": "Replace", "path": qualified, "value": false }]),
            false,
        ),
        (
            json!([{ "op": "Replace", "value": { qualified: true } }]),
            true,
        ),
    ] {
        let (status, patched) = call(&app, &admin, "PATCH", &path, Some(&patch(ops))).await;
        assert_eq!(status, StatusCode::OK, "{patched}");
        assert_eq!(patched["active"], active);
    }
    // A refused operation changes nothing, the ones before it included.
    let half = patch(json!([
        { "op": "replace", "path": "active", "value": false },
        { "op": "remove", "path": "userName" },
    ]));
    let (status, _) = call(&app, &admin, "PATCH", &path, Some(&half)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (_, stored) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(stored["active"], true);

    let (status, replaced) = call(
        &app,
        &admin,
        "PUT",
        &path,
        Some(&json!({ "userName": name, "displayName": "Dana B" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{replaced}");
    assert_eq!(replaced["displayName"], "Dana B");

    // Deleting deprovisions: the record stays, inactive.
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, gone) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(gone["active"], false);
    let nobody = format!("{USERS}/nobody");
    for (method, body) in [
        ("GET", None),
        ("DELETE", None),
        ("PUT", Some(&body)),
        ("PATCH", Some(&okta)),
    ] {
        let (status, missing) = call(&app, &admin, method, &nobody, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
        assert_eq!(missing["detail"], "User not found");
    }
}

#[tokio::test]
async fn groups_keep_their_members() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let name = format!("Group-{}", uuid::Uuid::now_v7());

    let (status, group) = call(
        &app,
        &admin,
        "POST",
        GROUPS,
        Some(&json!({ "displayName": name, "members": [{ "value": "u1", "display": "U 1" }] })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{group}");
    assert_eq!(group["members"], json!([{ "value": "u1" }]));
    let (status, _) = call(
        &app,
        &admin,
        "POST",
        GROUPS,
        Some(&json!({ "displayName": name })),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, found) = call(
        &app,
        &admin,
        "GET",
        &format!("{GROUPS}?filter=displayName%20eq%20%22{name}%22"),
        None,
    )
    .await;
    assert_eq!(found["totalResults"], 1);
    assert_eq!(found["Resources"][0]["id"], group["id"]);

    let path = format!("{GROUPS}/{}", group["id"].as_str().unwrap());
    let ops = json!({ "Operations": [
        { "op": "add", "path": "members", "value": [{ "value": "u2" }, { "value": "u3" }] },
        { "op": "remove", "path": "members[value eq \"u1\"]" },
        { "op": "replace", "path": "externalId", "value": "ext-g" },
    ] });
    let (status, patched) = call(&app, &admin, "PATCH", &path, Some(&ops)).await;
    assert_eq!(status, StatusCode::OK, "{patched}");
    assert_eq!(
        patched["members"],
        json!([{ "value": "u2" }, { "value": "u3" }])
    );
    assert_eq!(patched["externalId"], "ext-g");
    let (status, replaced) = call(
        &app,
        &admin,
        "PUT",
        &path,
        Some(&json!({ "displayName": name, "members": [] })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(replaced["members"], json!([]));

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

/// The standard discovery path, and an outage reported as one: a failed
/// lookup must not read as "no such user".
#[tokio::test]
async fn discovery_and_outages() {
    let app = common::test_app();
    let admin = common::test_token("admin");
    let (status, config) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/scim/v2/ServiceProviderConfig",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(config["patch"]["supported"], true);
    let (status, down) = call(&app, &admin, "GET", USERS, None).await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(down["status"], 503);

    let Ok(url) = std::env::var("SY_TEST_DATABASE_URL") else {
        return;
    };
    let pool = sqlx::PgPool::connect(&url).await.unwrap();
    pool.close().await;
    // The routes alone: the auth middleware needs the database as well.
    let app = sy_core::routes::scim::router().with_state(common::test_state().with_db(pool));
    for path in [USERS, GROUPS] {
        let (status, failed) = call(&app, &admin, "GET", path, None).await;
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{failed}");
        assert!(failed.get("Resources").is_none());
    }
}
