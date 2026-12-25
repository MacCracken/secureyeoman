//! Database-backed tests of who may do what: custom roles and assignments,
//! users deactivated over SCIM, connected OAuth accounts and break-glass
//! access. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, StatusCode};
use common::{call, json, send};
use http_body_util::BodyExt;
use serde_json::{Value, json as js};
use sy_core::db::{audit, auth};
use sy_core::server::build_router;
use tokio::time::timeout;
use tower::ServiceExt;

const ROLES: &str = "/api/v1/auth/roles";
const ASSIGNMENTS: &str = "/api/v1/auth/assignments";
const API_KEYS: &str = "/api/v1/auth/api-keys";

fn unique(what: &str) -> String {
    format!("{what}-{}", uuid::Uuid::now_v7())
}

async fn status(app: &Router, token: &str, method: &str, path: &str) -> StatusCode {
    call(app, token, method, path, None).await.0
}

async fn with_key(app: &Router, key: &str, path: &str) -> StatusCode {
    let request = Request::get(path)
        .header("x-api-key", key)
        .body(Body::empty())
        .unwrap();
    send(app.clone(), request).await.0
}

/// A request without credentials.
async fn anonymous(app: &Router, path: &str, body: &Value) -> (StatusCode, Value) {
    let request = Request::post(path)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let (status, body) = send(app.clone(), request).await;
    (status, json(&body))
}

/// Open the event stream, up to its first event.
async fn open_stream(app: &Router, header: &str, credential: &str) -> Body {
    let request = Request::get("/api/v1/events/bridge/stream")
        .header(header, credential)
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let mut events = response.into_body();
    let first = events.frame().await.unwrap().unwrap().into_data().unwrap();
    assert!(first.starts_with(b"event: connected"), "{first:?}");
    // It waits for the next event, and its timers run.
    let more = timeout(Duration::from_millis(50), events.frame()).await;
    assert!(more.is_err(), "{more:?}");
    events
}

async fn assert_ends(events: &mut Body) {
    let rest = timeout(Duration::from_secs(5), events.collect()).await;
    assert!(rest.is_ok(), "the stream stayed open");
}

fn path_segment(id: &str) -> String {
    id.bytes().map(|b| format!("%{b:02X}")).collect()
}

/// What needs `auth:read`, `tasks:read` and `marketplace:read`. A viewer holds
/// the last two.
const USERS: &str = "/api/v1/auth/users";
const TASKS: &str = "/api/v1/tasks";
const MARKETPLACE: &str = "/api/v1/marketplace";

#[tokio::test]
async fn a_custom_role_decides_what_its_users_may_do() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let (name, user) = (unique("Help Desk"), unique("user"));
    let token = common::test_token_for(&user, "viewer");
    assert_eq!(
        status(&app, &token, "GET", USERS).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(&app, &token, "GET", MARKETPLACE).await,
        StatusCode::OK
    );

    // The dashboard sends one action per permission; the TS format lists them.
    let role = js!({
        "name": name,
        "description": "Looks after accounts",
        "permissions": [
            { "resource": "auth", "action": "read" },
            { "resource": "auth", "actions": ["write"] },
        ],
    });
    let (code, body) = call(&app, &admin, "POST", ROLES, Some(&role)).await;
    assert_eq!(code, StatusCode::CREATED, "{body}");
    let id = body["role"]["id"].as_str().unwrap().to_string();
    assert_eq!(
        body["role"],
        js!({
            "id": format!("role_{}", name.to_lowercase().replace([' ', '-'], "_")),
            "name": name,
            "description": "Looks after accounts",
            "permissions": [
                { "resource": "auth", "action": "read" },
                { "resource": "auth", "action": "write" },
            ],
            "inheritFrom": [],
            "isBuiltin": false,
        })
    );
    let (code, _) = call(&app, &admin, "POST", ROLES, Some(&role)).await;
    assert_eq!(code, StatusCode::CONFLICT);
    let path = format!("{ROLES}/{id}");

    // Assigned, it applies to the session the user already has, in place of
    // the role they signed in with.
    let assignment = js!({ "userId": user, "roleId": id });
    let (code, body) = call(&app, &admin, "POST", ASSIGNMENTS, Some(&assignment)).await;
    assert_eq!(code, StatusCode::CREATED, "{body}");
    assert_eq!(body["assignment"], assignment);
    let (code, body) = call(&app, &admin, "GET", ASSIGNMENTS, None).await;
    assert_eq!(code, StatusCode::OK);
    let listed = body["assignments"].as_array().unwrap();
    assert!(listed.contains(&assignment), "{body}");
    assert_eq!(status(&app, &token, "GET", USERS).await, StatusCode::OK);
    assert_eq!(
        status(&app, &token, "GET", MARKETPLACE).await,
        StatusCode::FORBIDDEN
    );
    let (_, me) = call(&app, &token, "GET", "/api/v1/auth/me", None).await;
    assert_eq!(me["role"], id.as_str());

    // The MCP service asks the same question about the same token.
    let ask = async |resource: &str| {
        let question = js!({ "token": token, "resource": resource, "action": "read" });
        let (code, body) = call(&app, &admin, "POST", "/api/v1/auth/verify", Some(&question)).await;
        assert_eq!(code, StatusCode::OK, "{body}");
        assert_eq!(body["role"], id.as_str());
        body["authorized"].as_bool().unwrap()
    };
    assert!(ask("auth").await);
    assert!(!ask("marketplace").await);

    // A token made with the role covers what it grants and no more...
    let federate = async |scope: &str| {
        let body = js!({ "instanceId": "i", "scopes": [scope] });
        let path = "/api/v1/auth/federation/token";
        call(&app, &token, "POST", path, Some(&body)).await
    };
    let (code, _) = federate("marketplace:read").await;
    assert_eq!(code, StatusCode::FORBIDDEN);
    let (code, body) = federate("auth:read").await;
    assert_eq!(code, StatusCode::OK, "{body}");
    let federated = body["token"].as_str().unwrap().to_string();
    assert_eq!(status(&app, &federated, "GET", USERS).await, StatusCode::OK);

    // `auth:write` manages keys, but not the roles: they would lead to admin.
    for (method, path, body) in [
        ("POST", ROLES, js!({ "name": "x", "permissions": [] })),
        (
            "PUT",
            &path,
            js!({ "permissions": [{ "resource": "*", "action": "*" }] }),
        ),
        ("DELETE", &path, js!({})),
        (
            "POST",
            ASSIGNMENTS,
            js!({ "userId": user, "roleId": "role_admin" }),
        ),
    ] {
        let (code, _) = call(&app, &token, method, path, Some(&body)).await;
        assert_eq!(code, StatusCode::FORBIDDEN, "{method} {path}");
    }

    // An inherited role adds its grants; a changed one applies at once.
    let change = js!({ "inheritFrom": ["viewer"] });
    let (code, body) = call(&app, &admin, "PUT", &path, Some(&change)).await;
    assert_eq!(code, StatusCode::OK, "{body}");
    assert_eq!(body["role"]["inheritFrom"], js!(["role_viewer"]));
    assert_eq!(body["role"]["name"], name.as_str(), "left out, so kept");
    assert_eq!(
        status(&app, &token, "GET", MARKETPLACE).await,
        StatusCode::OK
    );
    assert_eq!(status(&app, &token, "GET", USERS).await, StatusCode::OK);
    let change = js!({ "permissions": [], "inheritFrom": [id] });
    let (code, body) = call(&app, &admin, "PUT", &path, Some(&change)).await;
    assert_eq!(code, StatusCode::OK, "a cycle is harmless: {body}");
    for path in [USERS, MARKETPLACE] {
        assert_eq!(
            status(&app, &token, "GET", path).await,
            StatusCode::FORBIDDEN
        );
    }

    // A role in use stays; without its assignment the user is a viewer again.
    let change = js!({ "inheritFrom": [] });
    let (code, _) = call(&app, &admin, "PUT", &path, Some(&change)).await;
    assert_eq!(code, StatusCode::OK);
    assert_eq!(
        status(&app, &admin, "DELETE", &path).await,
        StatusCode::CONFLICT
    );
    let of_user = format!("{ASSIGNMENTS}/{}", path_segment(&user));
    assert_eq!(
        status(&app, &admin, "DELETE", &of_user).await,
        StatusCode::OK
    );
    assert_eq!(
        status(&app, &admin, "DELETE", &of_user).await,
        StatusCode::NOT_FOUND
    );
    // ...and loses it with the assignment, as the session does.
    let (_, me) = call(&app, &federated, "GET", "/api/v1/auth/me", None).await;
    assert_eq!(me["role"], "viewer", "{me}");
    assert_eq!(
        status(&app, &token, "GET", MARKETPLACE).await,
        StatusCode::OK
    );
    let (code, body) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(code, StatusCode::OK, "{body}");
    assert_eq!(body["message"], "Role deleted");
    assert_eq!(
        status(&app, &admin, "DELETE", &path).await,
        StatusCode::NOT_FOUND
    );
    common::audited_by(&pool, "role_deleted", "roleId", &id).await;
    // Who was given which rights is seen where the other security events are.
    for event in [
        "role_created",
        "role_updated",
        "role_assigned",
        "role_revoked",
        "role_deleted",
    ] {
        let feed = format!("/api/v1/security/events?type={event}&limit=100");
        let (_, body) = call(&app, &common::test_token("auditor"), "GET", &feed, None).await;
        let mut events = body["events"].as_array().unwrap().iter();
        // A revocation names the user alone.
        let ours = |e: &Value| {
            e["metadata"]["roleId"] == id.as_str() || e["metadata"]["userId"] == user.as_str()
        };
        assert!(events.any(ours), "{event}: {body}");
    }

    // A role that is gone grants nothing to whoever still names it.
    let orphan = common::test_token_for(&user, &id);
    assert_eq!(
        status(&app, &orphan, "GET", TASKS).await,
        StatusCode::FORBIDDEN
    );
    sqlx::query("DELETE FROM rbac.user_role_assignments WHERE user_id = $1")
        .bind(&user)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn a_role_that_could_not_be_enforced_is_refused() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let name = unique("Capturer");
    let limited = js!([{
        "resource": "capture.screen",
        "actions": ["capture"],
        "conditions": [{ "field": "duration", "operator": "lte", "value": 300 }],
    }]);
    for role in [
        js!({ "name": " ", "permissions": [] }),
        js!({ "name": name, "permissions": [{ "resource": "tasks" }] }),
        js!({ "name": name, "permissions": [{ "resource": "a:b", "action": "read" }] }),
        js!({ "name": name, "permissions": limited }),
        js!({ "name": name, "permissions": [], "inheritFrom": ["role_nobody_defined"] }),
    ] {
        let (code, body) = call(&app, &admin, "POST", ROLES, Some(&role)).await;
        assert_eq!(code, StatusCode::BAD_REQUEST, "{role}: {body}");
    }

    // One the TS gateway stored: its limit is not enforced here, so the grant
    // is not given either.
    let (id, user) = (
        format!("role_{}", uuid::Uuid::now_v7().simple()),
        unique("user"),
    );
    sqlx::query(
        "INSERT INTO rbac.role_definitions (id, name, permissions_json, created_at)
         VALUES ($1, 'Capturer', $2, 1)",
    )
    .bind(&id)
    .bind(js!([limited[0], { "resource": "tasks", "actions": ["read"] }]))
    .execute(&pool)
    .await
    .unwrap();
    let token = common::test_token_for(&user, &id);
    assert_eq!(status(&app, &token, "GET", TASKS).await, StatusCode::OK);
    assert_eq!(
        status(&app, &token, "GET", "/api/v1/desktop/status").await,
        StatusCode::FORBIDDEN
    );
    let (_, body) = call(&app, &admin, "GET", ROLES, None).await;
    let roles = body["roles"].as_array().unwrap();
    let find = |id: &str| roles.iter().find(|r| r["id"] == id).unwrap();
    assert_eq!(
        find(&id)["permissions"],
        js!([{ "resource": "tasks", "action": "read" }])
    );

    // The built-in roles are listed with what they grant, and are fixed.
    let builtin = find("role_admin");
    assert_eq!(builtin["isBuiltin"], true);
    assert_eq!(
        builtin["permissions"],
        js!([{ "resource": "*", "action": "*" }])
    );
    let change = js!({ "permissions": [] });
    for (method, path) in [("PUT", "role_viewer"), ("DELETE", "role_viewer")] {
        let path = format!("{ROLES}/{path}");
        let (code, _) = call(&app, &admin, method, &path, Some(&change)).await;
        assert_eq!(code, StatusCode::FORBIDDEN, "{method}");
    }
    let taken = js!({ "name": "Viewer", "permissions": [] });
    let (code, _) = call(&app, &admin, "POST", ROLES, Some(&taken)).await;
    assert_eq!(code, StatusCode::FORBIDDEN);
    let unknown = format!("{ROLES}/role_nobody_defined");
    let (code, _) = call(&app, &admin, "PUT", &unknown, Some(&change)).await;
    assert_eq!(code, StatusCode::NOT_FOUND);

    // Nobody can take the configured administrator's role away.
    for (user_id, role_id, want) in [
        ("admin", "role_viewer", StatusCode::BAD_REQUEST),
        ("break_glass", "role_viewer", StatusCode::BAD_REQUEST),
        ("  ", "role_viewer", StatusCode::BAD_REQUEST),
        (user.as_str(), "role_nobody_defined", StatusCode::NOT_FOUND),
    ] {
        let body = js!({ "userId": user_id, "roleId": role_id });
        let (code, _) = call(&app, &admin, "POST", ASSIGNMENTS, Some(&body)).await;
        assert_eq!(code, want, "{user_id} {role_id}");
    }
    sqlx::query("DELETE FROM rbac.role_definitions WHERE id = $1")
        .bind(&id)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn an_api_key_follows_its_role_and_its_owner() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let owner = unique("owner");
    let owner_token = common::test_token_for(&owner, "admin");
    let name = unique("Reader");
    let role = js!({ "name": name, "permissions": [{ "resource": "auth", "action": "read" }] });
    let (code, body) = call(&app, &admin, "POST", ROLES, Some(&role)).await;
    assert_eq!(code, StatusCode::CREATED, "{body}");
    let role_id = body["role"]["id"].as_str().unwrap().to_string();

    let new_key = async |role: &str| {
        let body = js!({ "name": "k", "role": role });
        call(&app, &owner_token, "POST", API_KEYS, Some(&body)).await
    };
    let (code, _) = new_key("role_nobody_defined").await;
    assert_eq!(code, StatusCode::FORBIDDEN);
    let (code, body) = new_key(&name).await;
    assert_eq!(code, StatusCode::CREATED, "{body}");
    assert_eq!(body["role"], role_id.as_str());
    let reader = body["key"].as_str().unwrap().to_string();
    assert_eq!(with_key(&app, &reader, USERS).await, StatusCode::OK);
    assert_eq!(with_key(&app, &reader, TASKS).await, StatusCode::FORBIDDEN);
    let (_, body) = new_key("operator").await;
    let operator = body["key"].as_str().unwrap().to_string();
    assert_eq!(with_key(&app, &operator, TASKS).await, StatusCode::OK);
    assert_eq!(
        with_key(&app, &operator, "/api/v1/mcp/servers").await,
        StatusCode::OK
    );
    let used = format!("{ROLES}/{role_id}");
    assert_eq!(
        status(&app, &admin, "DELETE", &used).await,
        StatusCode::CONFLICT
    );

    // A key cannot be exchanged for a session, which would act with the role
    // assigned to its owner instead of its own.
    let (_, body) = new_key("admin").await;
    let assertion = js!({
        "id": "AA", "rawId": "AA", "type": "public-key",
        "response": { "authenticatorData": "AA", "clientDataJSON": "AA", "signature": "AA" },
    });
    let request = Request::post("/api/v1/auth/webauthn/authenticate/verify")
        .header("x-api-key", body["key"].as_str().unwrap())
        .header("content-type", "application/json")
        .body(Body::from(assertion.to_string()))
        .unwrap();
    let (code, body) = send(app.clone(), request).await;
    assert_eq!(code, StatusCode::FORBIDDEN);
    assert_eq!(
        json(&body)["error"],
        "An API key cannot be exchanged for a session"
    );

    // The owner is made a viewer: the keys go no further than that.
    let assignment = js!({ "userId": owner, "roleId": "role_viewer" });
    let (code, _) = call(&app, &admin, "POST", ASSIGNMENTS, Some(&assignment)).await;
    assert_eq!(code, StatusCode::CREATED);
    assert_eq!(with_key(&app, &operator, TASKS).await, StatusCode::OK);
    assert_eq!(
        with_key(&app, &operator, "/api/v1/mcp/servers").await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(with_key(&app, &reader, USERS).await, StatusCode::FORBIDDEN);

    // A key made with an assigned role goes with it: nothing would limit it
    // then. Those from before are the owner's own.
    let assignment = js!({ "userId": owner, "roleId": "role_admin" });
    let (code, _) = call(&app, &admin, "POST", ASSIGNMENTS, Some(&assignment)).await;
    assert_eq!(code, StatusCode::CREATED);
    let (_, body) = new_key("operator").await;
    let late = body["key"].as_str().unwrap().to_string();
    assert_eq!(with_key(&app, &late, TASKS).await, StatusCode::OK);
    let of_owner = format!("{ASSIGNMENTS}/{owner}");
    let (code, body) = call(&app, &admin, "DELETE", &of_owner, None).await;
    assert_eq!(code, StatusCode::OK, "{body}");
    assert_eq!(body["revokedKeys"], 1);
    assert_eq!(with_key(&app, &late, TASKS).await, StatusCode::UNAUTHORIZED);
    assert_eq!(with_key(&app, &operator, TASKS).await, StatusCode::OK);
    assert_eq!(with_key(&app, &reader, USERS).await, StatusCode::OK);

    for sql in [
        "DELETE FROM auth.api_keys WHERE user_id = $1",
        "DELETE FROM rbac.user_role_assignments WHERE user_id = $1",
    ] {
        sqlx::query(sql).bind(&owner).execute(&pool).await.unwrap();
    }
    assert_eq!(status(&app, &admin, "DELETE", &used).await, StatusCode::OK);
}

#[tokio::test]
async fn a_user_deactivated_over_scim_keeps_no_session_and_no_key() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    const SCIM: &str = "/api/v1/scim/v2/Users";
    const ME: &str = "/api/v1/auth/me";
    let provision = async |user: Value| {
        let (code, body) = call(&app, &admin, "POST", SCIM, Some(&user)).await;
        assert_eq!(code, StatusCode::CREATED, "{body}");
        format!("{SCIM}/{}", body["id"].as_str().unwrap())
    };
    let activate = async |record: &str, active: bool| {
        let patch = js!({ "Operations": [{ "op": "replace", "path": "active", "value": active }] });
        let (code, body) = call(&app, &admin, "PATCH", record, Some(&patch)).await;
        assert_eq!(code, StatusCode::OK, "{body}");
    };

    // Known by the subject the provider gives both sides.
    let subject = unique("sub");
    let user = auth::oidc_user_id("https://idp.example.com", &subject);
    let access = common::test_token_for(&user, "admin");
    let refresh = js!({ "refreshToken": common::test_refresh_token_for(&user, "admin") });
    let body = js!({ "name": "k", "role": "viewer" });
    let (code, body) = call(&app, &access, "POST", API_KEYS, Some(&body)).await;
    assert_eq!(code, StatusCode::CREATED, "{body}");
    let key = body["key"].as_str().unwrap().to_string();
    let body = js!({ "name": "k", "role": "admin" });
    let (code, body) = call(&app, &access, "POST", API_KEYS, Some(&body)).await;
    assert_eq!(code, StatusCode::CREATED, "{body}");
    let admin_key = body["key"].as_str().unwrap().to_string();
    let record = provision(js!({ "userName": unique("dana"), "externalId": subject })).await;
    assert_eq!(status(&app, &access, "GET", ME).await, StatusCode::OK);
    let mut by_token = open_stream(&app, "authorization", &format!("Bearer {access}")).await;
    let mut by_key = open_stream(&app, "x-api-key", &admin_key).await;

    assert_eq!(
        status(&app, &admin, "DELETE", &record).await,
        StatusCode::NO_CONTENT
    );
    let (code, body) = call(&app, &access, "GET", ME, None).await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);
    assert_eq!(body["error"], "This account has been deactivated");
    assert_eq!(with_key(&app, &key, TASKS).await, StatusCode::UNAUTHORIZED);
    let (code, _) = anonymous(&app, "/api/v1/auth/refresh", &refresh).await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);
    let question = js!({ "token": access });
    let (code, body) = call(&app, &admin, "POST", "/api/v1/auth/verify", Some(&question)).await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);
    assert_eq!(body["valid"], false);

    // Nor does a connection that was open stay so.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(31)).await;
    tokio::time::resume();
    assert_ends(&mut by_token).await;
    assert_ends(&mut by_key).await;

    // Active again, the user goes on where they were.
    activate(&record, true).await;
    assert_eq!(status(&app, &access, "GET", ME).await, StatusCode::OK);
    assert_eq!(with_key(&app, &key, TASKS).await, StatusCode::OK);
    let (code, body) = anonymous(&app, "/api/v1/auth/refresh", &refresh).await;
    assert_eq!(code, StatusCode::OK, "{body}");

    // Known by a name: what the provider said at the sign-in, whatever its
    // case. A new, active record wins over the one it replaces.
    let subject = unique("sub");
    let user = auth::oidc_user_id("https://idp.example.com", &subject);
    let email = format!("{}@example.com", unique("lee"));
    auth::record_sso_identity(&pool, &user, std::slice::from_ref(&email))
        .await
        .unwrap();
    let access = common::test_token_for(&user, "viewer");
    let by_name = provision(js!({ "userName": email.to_uppercase() })).await;
    activate(&by_name, false).await;
    assert_eq!(
        status(&app, &access, "GET", ME).await,
        StatusCode::UNAUTHORIZED
    );
    let other = common::test_token_for(&auth::oidc_user_id("https://x", "y"), "viewer");
    assert_eq!(status(&app, &other, "GET", ME).await, StatusCode::OK);
    let new = js!({ "userName": unique("lee2"), "emails": [{ "value": email, "primary": true }] });
    let by_email = provision(new).await;
    assert_eq!(status(&app, &access, "GET", ME).await, StatusCode::OK);
    activate(&by_email, false).await;
    assert_eq!(
        status(&app, &access, "GET", ME).await,
        StatusCode::UNAUTHORIZED
    );

    // SCIM cannot lock the configured administrator out.
    let configured = common::test_token_for("admin", "admin");
    let taken = provision(js!({ "userName": "admin", "externalId": "admin" })).await;
    activate(&taken, false).await;
    assert_eq!(status(&app, &configured, "GET", ME).await, StatusCode::OK);

    for record in [record, by_name, by_email, taken] {
        sqlx::query("DELETE FROM scim.users WHERE id = $1")
            .bind(record.rsplit('/').next().unwrap())
            .execute(&pool)
            .await
            .unwrap();
    }
    sqlx::query(
        "DELETE FROM auth.api_keys WHERE user_id LIKE 'oidc:https://idp.example.com|sub-%'",
    )
    .execute(&pool)
    .await
    .unwrap();
}

#[tokio::test]
async fn connected_accounts_are_listed_and_removed_without_their_tokens() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    const TOKENS: &str = "/api/v1/auth/oauth/tokens";
    let provider = unique("provider");
    let ids: Vec<String> = (0..3).map(|n| format!("{provider}-{n}")).collect();
    for (n, id) in ids.iter().enumerate() {
        // As the TS gateway stored them: encrypted, or in the clear before it did.
        sqlx::query(
            "INSERT INTO public.oauth_tokens
               (id, provider, email, user_id, access_token, refresh_token, scopes, expires_at,
                created_at, updated_at, access_token_enc, token_enc_key_id)
             VALUES ($1, $2, $1 || '@example.com', 'ext-1', 'SECRET-access', 'SECRET-refresh',
                     'mail.read', 5, $3, $3, 'SECRET-enc'::bytea, 'v1')",
        )
        .bind(id)
        .bind(&provider)
        .bind(i64::MAX - 10 + n as i64)
        .execute(&pool)
        .await
        .unwrap();
    }

    let (code, body) = call(&app, &admin, "GET", TOKENS, None).await;
    assert_eq!(code, StatusCode::OK, "{body}");
    assert_eq!(body["total"], body["tokens"].as_array().unwrap().len());
    let newest = js!({
        "id": ids[2],
        "provider": provider,
        "email": format!("{}@example.com", ids[2]),
        "userId": "ext-1",
        "scopes": "mail.read",
        "expiresAt": 5,
        "createdAt": i64::MAX - 8,
        "updatedAt": i64::MAX - 8,
    });
    assert_eq!(body["tokens"][0], newest, "these fields and no others");
    assert!(!body.to_string().contains("SECRET"));
    let path = format!("{TOKENS}/{}", ids[2]);
    let (code, body) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!((code, &body), (StatusCode::OK, &js!({ "token": newest })));

    let viewer = common::test_token("viewer");
    assert_eq!(
        status(&app, &viewer, "GET", TOKENS).await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        status(&app, &viewer, "DELETE", &path).await,
        StatusCode::FORBIDDEN
    );
    let (code, body) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(code, StatusCode::OK, "{body}");
    assert_eq!(body["message"], "Token revoked");
    common::audited_by(&pool, "oauth_disconnected", "tokenId", &ids[2]).await;
    for method in ["GET", "DELETE"] {
        assert_eq!(
            status(&app, &admin, method, &path).await,
            StatusCode::NOT_FOUND
        );
    }

    const DISCONNECT: &str = "/api/v1/auth/oauth/disconnect";
    let body = js!({ "provider": provider });
    let (code, answer) = call(&app, &admin, "POST", DISCONNECT, Some(&body)).await;
    assert_eq!(code, StatusCode::OK, "{answer}");
    assert_eq!(
        answer,
        js!({ "message": format!("Disconnected from {provider}"), "disconnected": 2 })
    );
    let (code, _) = call(&app, &admin, "POST", DISCONNECT, Some(&body)).await;
    assert_eq!(code, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_recovery_key_opens_an_audited_session_that_can_be_revoked() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token_for("key-keeper", "admin");
    const ACTIVATE: &str = "/api/v1/auth/break-glass";
    const ADMIN: &str = "/api/v1/admin/break-glass";
    let rotate = async || {
        let path = format!("{ADMIN}/rotate");
        let (code, body) = call(&app, &admin, "POST", &path, None).await;
        assert_eq!(code, StatusCode::CREATED, "{body}");
        body["recoveryKey"].as_str().unwrap().to_string()
    };
    let old = rotate().await;
    let key = rotate().await;
    assert_ne!(old, key);

    // The key is worth full access, more than a role that may write under
    // /admin has.
    let role =
        js!({ "name": unique("Deputy"), "permissions": [{ "resource": "*", "action": "*" }] });
    let (code, body) = call(&app, &admin, "POST", ROLES, Some(&role)).await;
    assert_eq!(code, StatusCode::CREATED, "{body}");
    let deputy = body["role"]["id"].as_str().unwrap().to_string();
    let deputy_token = common::test_token_for("deputy", &deputy);
    let rotation = format!("{ADMIN}/rotate");
    assert_eq!(
        status(&app, &deputy_token, "GET", &format!("{ADMIN}/sessions")).await,
        StatusCode::OK
    );
    assert_eq!(
        status(&app, &deputy_token, "POST", &rotation).await,
        StatusCode::FORBIDDEN
    );
    let role = format!("{ROLES}/{deputy}");
    assert_eq!(status(&app, &admin, "DELETE", &role).await, StatusCode::OK);

    // Without an audit entry there is no new key, and the old one stays: it
    // is the only one that anybody knows.
    sqlx::raw_sql(
        "ALTER TABLE audit.entries DROP CONSTRAINT IF EXISTS test_unrecorded;
         ALTER TABLE audit.entries ADD CONSTRAINT test_unrecorded
           CHECK (user_id IS DISTINCT FROM 'unrecorded') NOT VALID",
    )
    .execute(&pool)
    .await
    .unwrap();
    let unrecorded = common::test_token_for("unrecorded", "admin");
    let refused = status(&app, &unrecorded, "POST", &rotation).await;
    sqlx::query("ALTER TABLE audit.entries DROP CONSTRAINT test_unrecorded")
        .execute(&pool)
        .await
        .unwrap();
    assert_eq!(refused, StatusCode::SERVICE_UNAVAILABLE);

    let stored: String = sqlx::query_scalar(
        "SELECT string_agg(key_hash, ',') FROM break_glass.recovery_keys WHERE rotated_at IS NULL",
    )
    .fetch_one(&pool)
    .await
    .unwrap();
    assert_eq!(
        stored,
        sy_core::crypto::sha256(key.as_bytes()),
        "one, hashed"
    );

    for (body, want) in [
        (js!({ "reason": "SSO is down" }), StatusCode::BAD_REQUEST),
        (js!({ "recoveryKey": "guess" }), StatusCode::UNAUTHORIZED),
        (js!({ "recoveryKey": old }), StatusCode::UNAUTHORIZED),
    ] {
        let (code, answer) = anonymous(&app, ACTIVATE, &body).await;
        assert_eq!(code, want, "{body}: {answer}");
        assert!(answer.get("token").is_none());
    }
    // A guess is seen where the other security events are.
    common::audited_by(
        &pool,
        "break_glass_activation_failed",
        "reason",
        "invalid_key",
    )
    .await;
    let auditor = common::test_token("auditor");
    let feed = "/api/v1/security/events?type=break_glass_activation_failed&limit=1";
    let (_, events) = call(&app, &auditor, "GET", feed, None).await;
    assert_eq!(events["events"][0]["metadata"]["reason"], "invalid_key");

    let before = chrono::Utc::now().timestamp_millis();
    let (code, body) = anonymous(&app, ACTIVATE, &js!({ "recoveryKey": key })).await;
    assert_eq!(code, StatusCode::OK, "{body}");
    assert_eq!(body["tokenType"], "Bearer");
    let lasts = body["expiresAt"].as_i64().unwrap() - before;
    assert!((3_590_000..=3_610_000).contains(&lasts), "{lasts}");
    let token = body["token"].as_str().unwrap().to_string();
    let session = body["sessionId"].as_str().unwrap().to_string();
    // The entry is there when the answer is, not some time later.
    let filter = audit::EntryFilter {
        user_id: Some("break_glass"),
        ..Default::default()
    };
    let (rows, _) = audit::list_entries(&pool, &filter, 1, 0).await.unwrap();
    assert_eq!(rows[0].event, "break_glass_activated");
    assert_eq!(rows[0].level, "warn");
    assert_eq!(
        rows[0].metadata.as_ref().unwrap()["sessionId"],
        session.as_str()
    );

    let feed = "/api/v1/security/events?type=break_glass_activated&limit=1";
    let (_, events) = call(&app, &auditor, "GET", feed, None).await;
    assert_eq!(events["events"][0]["id"], rows[0].id.as_str());

    let sessions = format!("{ADMIN}/sessions");
    let (code, body) = call(&app, &token, "GET", &sessions, None).await;
    assert_eq!(code, StatusCode::OK, "full access: {body}");
    let listed = &body["sessions"][0];
    assert_eq!(listed["id"], session.as_str());
    assert_eq!(listed["isActive"], true);
    assert_eq!(listed["revokedAt"], Value::Null);
    let operator = common::test_token("operator");
    let revoke = format!("{ADMIN}/revoke/{session}");
    for (method, path) in [("GET", &sessions), ("POST", &revoke)] {
        assert_eq!(
            status(&app, &operator, method, path).await,
            StatusCode::FORBIDDEN
        );
    }

    let (code, body) = call(&app, &admin, "POST", &revoke, None).await;
    assert_eq!(code, StatusCode::OK, "{body}");
    assert_eq!(body, js!({ "revoked": true, "sessionId": session }));
    assert_eq!(
        status(&app, &token, "GET", &sessions).await,
        StatusCode::UNAUTHORIZED,
        "the token outlived its session"
    );
    assert_eq!(
        status(&app, &admin, "POST", &revoke).await,
        StatusCode::NOT_FOUND
    );
    let (_, body) = call(&app, &admin, "GET", &sessions, None).await;
    assert_eq!(body["sessions"][0]["isActive"], false);
    common::audited_by(&pool, "break_glass_session_revoked", "sessionId", &session).await;
    for event in ["break_glass_key_generated", "break_glass_session_revoked"] {
        let feed = format!("/api/v1/security/events?type={event}&limit=1");
        let (_, events) = call(&app, &auditor, "GET", &feed, None).await;
        assert_eq!(events["events"][0]["event"], event, "{events}");
    }
}
