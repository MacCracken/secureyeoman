//! Database-backed workspace tests: CRUD with members in the TS shape, and
//! who may see and change a workspace. Skipped unless `SY_TEST_DATABASE_URL`
//! is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::json;
use sy_core::server::build_router;

const WORKSPACES: &str = "/api/v1/workspaces";

#[tokio::test]
async fn workspaces_and_members_round_trip() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7();
    let (owner, member) = (format!("owner-{tag}"), format!("member-{tag}"));

    for bad in [json!({}), json!({ "name": "  " })] {
        let (status, _) = call(&app, &admin, "POST", WORKSPACES, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, created) = call(
        &app,
        &admin,
        "POST",
        WORKSPACES,
        Some(&json!({ "name": "Research", "description": "the lab" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let ws = &created["workspace"];
    assert_eq!(ws["description"], "the lab");
    assert_eq!(ws["members"], json!([]));
    assert_eq!(ws["settings"], json!({}));
    let path = format!("{WORKSPACES}/{}", ws["id"].as_str().unwrap());
    let members = format!("{path}/members");

    // Members: role defaults to member; adding again changes the role.
    let (status, added) = call(
        &app,
        &admin,
        "POST",
        &members,
        Some(&json!({ "userId": owner, "role": "owner" })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{added}");
    assert_eq!(added["member"]["role"], "owner");
    assert!(added["member"]["joinedAt"].as_i64().unwrap() > 0);
    let (_, added) = call(
        &app,
        &admin,
        "POST",
        &members,
        Some(&json!({ "userId": member })),
    )
    .await;
    assert_eq!(added["member"]["role"], "member");
    for bad in [
        json!({ "userId": "x", "role": "boss" }),
        json!({ "role": "member" }),
    ] {
        let (status, _) = call(&app, &admin, "POST", &members, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }

    // The list carries each workspace's members, as the settings page reads.
    let (status, list) = call(&app, &admin, "GET", WORKSPACES, None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let listed = list["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["id"] == ws["id"])
        .expect("listed, newest first");
    assert_eq!(listed["members"].as_array().unwrap().len(), 2);
    assert_eq!(listed["members"][0]["userId"], owner.as_str());
    assert!(list["total"].as_i64().unwrap() >= 1);
    let (_, page) = call(&app, &admin, "GET", &format!("{members}?limit=1"), None).await;
    assert_eq!(page["members"].as_array().unwrap().len(), 1);
    assert_eq!(page["total"], 2);

    // Only members (and global admins) open it; only its admins change it.
    let owner_token = common::test_token_for(&owner, "operator");
    let member_token = common::test_token_for(&member, "operator");
    let outsider = common::test_token_for(&format!("outsider-{tag}"), "operator");
    for (token, expected) in [
        (&admin, StatusCode::OK),
        (&member_token, StatusCode::OK),
        (&outsider, StatusCode::FORBIDDEN),
    ] {
        let (status, _) = call(&app, token, "GET", &path, None).await;
        assert_eq!(status, expected);
    }
    let one = format!("{members}/{member}");
    for token in [&member_token, &outsider] {
        for (method, path, body) in [
            ("PUT", &path, Some(json!({ "name": "Mine" }))),
            ("DELETE", &path, None),
            ("POST", &members, Some(json!({ "userId": "me" }))),
            ("PUT", &one, Some(json!({ "role": "admin" }))),
        ] {
            let (status, _) = call(&app, token, method, path, body.as_ref()).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{method} {path}");
        }
    }

    // Partial update by the workspace's owner.
    let (status, updated) = call(
        &app,
        &owner_token,
        "PUT",
        &path,
        Some(&json!({ "name": "Lab", "settings": { "color": "blue" } })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["workspace"]["name"], "Lab");
    assert_eq!(updated["workspace"]["description"], "the lab");
    assert_eq!(updated["workspace"]["settings"]["color"], "blue");

    // The last owner cannot be demoted, neither by PUT nor by adding again.
    let owner_path = format!("{members}/{owner}");
    let demote = json!({ "role": "viewer" });
    let (status, _) = call(&app, &owner_token, "PUT", &owner_path, Some(&demote)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = call(
        &app,
        &owner_token,
        "POST",
        &members,
        Some(&json!({ "userId": owner, "role": "viewer" })),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    // Once somebody else administers the workspace, they can.
    let (status, promoted) = call(
        &app,
        &owner_token,
        "PUT",
        &one,
        Some(&json!({ "role": "admin" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{promoted}");
    assert_eq!(promoted["member"]["role"], "admin");
    let (status, _) = call(&app, &owner_token, "PUT", &owner_path, Some(&demote)).await;
    assert_eq!(status, StatusCode::OK);
    let (status, _) = call(
        &app,
        &admin,
        "PUT",
        &format!("{members}/nobody"),
        Some(&demote),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, path, body) in [
        ("GET", &path, None),
        ("GET", &members, None),
        ("DELETE", &path, None),
        ("PUT", &path, Some(json!({ "name": "x" }))),
        ("POST", &members, Some(json!({ "userId": "x" }))),
    ] {
        let (status, _) = call(&app, &admin, method, path, body.as_ref()).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
}
