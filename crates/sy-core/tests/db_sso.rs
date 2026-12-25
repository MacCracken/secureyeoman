//! The whole OIDC sign-in against an identity provider on this machine, and
//! what SCIM says about the user who signs in. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::http::{Request, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use common::{call, json, send};
use serde_json::{Value, json as js};
use sy_core::server::build_router;

const CLIENT_SECRET: &str = "an-oidc-client-secret-of-some-length";

/// A provider that signs in whoever `claims` describes, with the client secret
/// as the signing key (HS256).
async fn identity_provider(claims: Arc<Mutex<Value>>) -> String {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let issuer = format!("http://{}", listener.local_addr().unwrap());
    let metadata = js!({
        "issuer": issuer,
        "authorization_endpoint": format!("{issuer}/authorize"),
        "token_endpoint": format!("{issuer}/token"),
        "jwks_uri": format!("{issuer}/jwks"),
        "response_types_supported": ["code"],
        "subject_types_supported": ["public"],
        "id_token_signing_alg_values_supported": ["HS256"],
    });
    let token = async move || {
        let key = jsonwebtoken::EncodingKey::from_secret(CLIENT_SECRET.as_bytes()).unwrap();
        let claims = claims.lock().unwrap().clone();
        let id_token = jsonwebtoken::encode(&Default::default(), &claims, &key).unwrap();
        Json(js!({ "access_token": "x", "token_type": "Bearer", "id_token": id_token }))
    };
    let app = Router::new()
        .route(
            "/.well-known/openid-configuration",
            get(async move || Json(metadata)),
        )
        .route("/jwks", get(async || Json(js!({ "keys": [] }))))
        .route("/token", post(token));
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    issuer
}

#[tokio::test]
async fn a_deactivated_user_cannot_sign_in() {
    if std::env::var("SY_TEST_DATABASE_URL").is_err() {
        return;
    }
    let claims = Arc::new(Mutex::new(js!({})));
    let issuer = identity_provider(claims.clone()).await;
    for (name, value) in [
        ("OIDC_ISSUER_URL", issuer.as_str()),
        ("OIDC_CLIENT_ID", "sy"),
        ("OIDC_CLIENT_SECRET", CLIENT_SECRET),
        ("OIDC_REDIRECT_URI", "http://localhost/callback"),
    ] {
        // SAFETY: the only test of this binary, before anything reads them.
        unsafe { std::env::set_var(name, value) };
    }
    let state = common::db_state().await.unwrap();
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");

    // The provider in the environment is the one that is offered.
    let (status, body) = call(&app, &admin, "GET", "/api/v1/auth/sso/providers", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["total"], 1);
    assert_eq!(body["providers"][0]["issuerUrl"], issuer.as_str());
    assert!(!body.to_string().contains(CLIENT_SECRET));
    let provider = body["providers"][0]["id"].as_str().unwrap().to_string();
    let path = format!("/api/v1/auth/sso/providers/{provider}");
    let (status, one) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(
        (status, &one["provider"]),
        (StatusCode::OK, &body["providers"][0])
    );

    let user_name = format!("Kim-{}@example.com", uuid::Uuid::now_v7());
    let sign_in = async || {
        let request = Request::get(format!("/api/v1/auth/sso/authorize/{provider}"))
            .body(Body::empty())
            .unwrap();
        let (status, body) = send(app.clone(), request).await;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let started = json(&body);
        let url = started["redirectUrl"].as_str().unwrap();
        let nonce = url
            .split("nonce=")
            .nth(1)
            .unwrap()
            .split('&')
            .next()
            .unwrap();
        let now = chrono::Utc::now().timestamp();
        *claims.lock().unwrap() = js!({
            "iss": issuer, "aud": "sy", "sub": "kim-at-the-idp", "nonce": nonce,
            "iat": now, "exp": now + 300,
            // Not verified, and still good enough to recognise the user by.
            "preferred_username": user_name,
        });
        let body = js!({ "providerId": provider, "code": "c", "state": started["state"] });
        let request = Request::post("/api/v1/auth/sso/exchange")
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let (status, body) = send(app.clone(), request).await;
        (status, json(&body))
    };

    let (status, session) = sign_in().await;
    assert_eq!(status, StatusCode::OK, "{session}");
    let access = session["accessToken"].as_str().unwrap().to_string();
    let (status, me) = call(&app, &access, "GET", "/api/v1/auth/me", None).await;
    assert_eq!(status, StatusCode::OK, "{me}");
    assert_eq!(me["userId"], format!("oidc:{issuer}|kim-at-the-idp"));
    assert_eq!(me["role"], "viewer");

    const SCIM: &str = "/api/v1/scim/v2/Users";
    let record = js!({ "userName": user_name.to_lowercase(), "active": false });
    let (status, body) = call(&app, &admin, "POST", SCIM, Some(&record)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let id = body["id"].as_str().unwrap();
    let (status, _) = call(&app, &access, "GET", "/api/v1/auth/me", None).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "the open session goes on");
    let (status, body) = sign_in().await;
    assert_eq!(status, StatusCode::UNAUTHORIZED, "{body}");
    assert!(body.get("accessToken").is_none() && body.get("refreshToken").is_none());

    sqlx::query("DELETE FROM scim.users WHERE id = $1")
        .bind(id)
        .execute(&pool)
        .await
        .unwrap();
    let (status, _) = call(&app, &access, "GET", "/api/v1/auth/me", None).await;
    assert_eq!(status, StatusCode::OK, "nothing bars the user any more");
}
