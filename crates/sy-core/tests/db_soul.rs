//! Database-backed soul tests: agent name, soul config, the skills API,
//! personalities, reasoning strategies and the spirit lists, against the
//! shipped schema. Skipped unless `SY_TEST_DATABASE_URL` is set
//! (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::{authed_request as req, json, send};
use serde_json::Value;
use sy_core::server::build_router;

fn unique(prefix: &str) -> String {
    format!("{prefix}-{}", uuid::Uuid::now_v7())
}

#[tokio::test]
async fn agent_name_round_trips_through_soul_meta() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");

    let (status, body) = send(
        app.clone(),
        req(
            "PUT",
            "/api/v1/soul/agent-name",
            &admin,
            Some(r#"{"agentName":"  Jarvis  "}"#),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(json(&body)["agentName"], "Jarvis");

    let (status, body) = send(
        app.clone(),
        req("GET", "/api/v1/soul/agent-name", &admin, None),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["agentName"], "Jarvis");

    let (status, _) = send(
        app,
        req(
            "PUT",
            "/api/v1/soul/agent-name",
            &admin,
            Some(r#"{"agentName":"  "}"#),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn soul_config_merges_validates_and_persists() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let patch = |body: &'static str| req("PATCH", "/api/v1/soul/config", &admin, Some(body));

    let (status, body) = send(
        app.clone(),
        patch(r#"{"maxSkills":150,"learningMode":["user_authored","ai_proposed"],"bogus":1}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let config = &json(&body)["config"];
    assert_eq!(config["maxSkills"], 150);
    assert_eq!(config["maxPromptTokens"], 64000); // default kept
    assert!(config.get("bogus").is_none(), "unknown keys are dropped");

    let (_, body) = send(app.clone(), req("GET", "/api/v1/soul/config", &admin, None)).await;
    assert_eq!(json(&body)["config"]["maxSkills"], 150);

    for invalid in [
        r#"{"maxSkills":500}"#,
        r#"{"learningMode":["telepathy"]}"#,
        r#"{"enabled":"yes"}"#,
    ] {
        let (status, _) = send(app.clone(), patch(invalid)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{invalid}");
    }
    let (_, body) = send(app.clone(), req("GET", "/api/v1/soul/config", &admin, None)).await;
    assert_eq!(
        json(&body)["config"]["maxSkills"],
        150,
        "a rejected patch changed nothing"
    );

    let (status, _) = send(
        app,
        patch(r#"{"maxSkills":100,"learningMode":["user_authored"]}"#),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn skills_lifecycle_matches_the_dashboard_contract() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");

    // A personality to own the skill.
    let owner = unique("Owner");
    let (status, body) = send(
        app.clone(),
        req(
            "POST",
            "/api/v1/soul/personalities",
            &admin,
            Some(&format!(r#"{{"name":"{owner}"}}"#)),
        ),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let owner_id = json(&body)["personality"]["id"]
        .as_str()
        .unwrap()
        .to_string();

    // Create (pending approval, owned by the personality).
    let name = unique("summarise");
    let create = format!(
        r#"{{"name":"{name}","instructions":"Summarise the text.","triggerPatterns":["summarise"],
            "tools":[{{"name":"fetch","description":"d","inputSchema":{{}}}}],
            "personalityId":"{owner_id}","status":"pending_approval","source":"ai_proposed"}}"#
    );
    let (status, body) = send(
        app.clone(),
        req("POST", "/api/v1/soul/skills", &admin, Some(&create)),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let skill = json(&body)["skill"].clone();
    let id = skill["id"].as_str().unwrap().to_string();
    assert_eq!(skill["name"], name.as_str());
    assert_eq!(skill["status"], "pending_approval");
    assert_eq!(skill["routing"], "fuzzy");
    assert_eq!(skill["autonomyLevel"], "L1");
    assert_eq!(skill["triggerPatterns"][0], "summarise");
    assert_eq!(skill["tools"][0]["name"], "fetch");
    assert_eq!(skill["usageCount"], 0);

    // List: filtered by status, with the owner's name attached.
    let (status, body) = send(
        app.clone(),
        req(
            "GET",
            "/api/v1/soul/skills?status=pending_approval",
            &admin,
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let list = json(&body);
    assert!(list["total"].as_i64().unwrap() >= 1);
    let listed = list["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id.as_str())
        .expect("pending skill listed")
        .clone();
    assert_eq!(listed["personalityName"], owner.as_str());
    // A page past the end is empty but still reports the total.
    let (_, body) = send(
        app.clone(),
        req(
            "GET",
            "/api/v1/soul/skills?status=pending_approval&offset=1000000",
            &admin,
            None,
        ),
    )
    .await;
    let past_end = json(&body);
    assert_eq!(past_end["skills"], serde_json::json!([]));
    assert!(past_end["total"].as_i64().unwrap() >= 1, "{past_end}");

    // Approve; a second approve is refused.
    let path = |suffix: &str| format!("/api/v1/soul/skills/{id}{suffix}");
    let (status, body) = send(app.clone(), req("POST", &path("/approve"), &admin, None)).await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(json(&body)["skill"]["status"], "active");
    let (status, _) = send(app.clone(), req("POST", &path("/approve"), &admin, None)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Partial update keeps untouched fields; outputSchema can be set and cleared.
    let (status, body) = send(
        app.clone(),
        req(
            "PUT",
            &path(""),
            &admin,
            Some(r#"{"autonomyLevel":"L2","outputSchema":{"type":"object"}}"#),
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let updated = json(&body)["skill"].clone();
    assert_eq!(updated["autonomyLevel"], "L2");
    assert_eq!(updated["outputSchema"]["type"], "object");
    assert_eq!(updated["name"], name.as_str());
    let (_, body) = send(
        app.clone(),
        req("PUT", &path(""), &admin, Some(r#"{"outputSchema":null}"#)),
    )
    .await;
    assert!(json(&body)["skill"]["outputSchema"].is_null());
    let (status, _) = send(
        app.clone(),
        req("PUT", &path(""), &admin, Some(r#"{"routing":"random"}"#)),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Disable / enable.
    let (status, body) = send(app.clone(), req("POST", &path("/disable"), &admin, None)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["success"], true);
    let (_, body) = send(
        app.clone(),
        req(
            "GET",
            &format!("/api/v1/soul/skills?personalityId={owner_id}"),
            &admin,
            None,
        ),
    )
    .await;
    let found = json(&body)["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["id"] == id.as_str())
        .cloned()
        .unwrap();
    assert_eq!(found["enabled"], false);
    let (status, _) = send(app.clone(), req("POST", &path("/enable"), &admin, None)).await;
    assert_eq!(status, StatusCode::OK);

    // Reject deletes a pending skill; a non-pending one cannot be rejected.
    let pending = format!(
        r#"{{"name":"{}","status":"pending_approval"}}"#,
        unique("draft")
    );
    let (_, body) = send(
        app.clone(),
        req("POST", "/api/v1/soul/skills", &admin, Some(&pending)),
    )
    .await;
    let draft = json(&body)["skill"]["id"].as_str().unwrap().to_string();
    let (status, body) = send(
        app.clone(),
        req(
            "POST",
            &format!("/api/v1/soul/skills/{draft}/reject"),
            &admin,
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["message"], "Skill rejected");
    let (status, _) = send(app.clone(), req("POST", &path("/reject"), &admin, None)).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "an active skill is not rejectable"
    );

    // Delete; then everything about it is a 404.
    let (status, _) = send(app.clone(), req("DELETE", &path(""), &admin, None)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, suffix) in [("DELETE", ""), ("POST", "/enable"), ("PUT", "")] {
        let body = (method == "PUT").then_some("{}");
        let (status, _) = send(app.clone(), req(method, &path(suffix), &admin, body)).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {suffix}");
    }

    // Creating without a name is a validation error, not a 500.
    let (status, _) = send(app, req("POST", "/api/v1/soul/skills", &admin, Some("{}"))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn personality_state_follows_the_ts_gateway() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let create = |name: String| {
        req(
            "POST",
            "/api/v1/soul/personalities",
            &admin,
            Some(&format!(r#"{{"name":"{name}"}}"#)),
        )
    };
    let (_, body) = send(app.clone(), create(unique("A"))).await;
    let a = json(&body)["personality"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let (_, body) = send(app.clone(), create(unique("B"))).await;
    let b = json(&body)["personality"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    let post = |path: String| req("POST", &path, &admin, None);
    let get = |id: &str| {
        req(
            "GET",
            &format!("/api/v1/soul/personalities/{id}"),
            &admin,
            None,
        )
    };

    // Activate (the dashboard POSTs): A becomes the default and only enabled one.
    let (status, _) = send(
        app.clone(),
        post(format!("/api/v1/soul/personalities/{b}/enable")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let (status, body) = send(
        app.clone(),
        post(format!("/api/v1/soul/personalities/{a}/activate")),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    assert_eq!(json(&body)["personality"]["id"], a.as_str());
    let (_, body) = send(app.clone(), get(&b)).await;
    let pb = json(&body);
    assert_eq!(pb["isActive"], false, "activation disables the others");
    assert_eq!(pb["isDefault"], false);

    // Activating an unknown id changes nothing (it used to disable everything).
    let (status, _) = send(
        app.clone(),
        post("/api/v1/soul/personalities/nope/activate".into()),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, body) = send(app.clone(), get(&a)).await;
    assert_eq!(json(&body)["isActive"], true);
    assert_eq!(json(&body)["isDefault"], true);

    // set-default moves the default without touching which are enabled.
    let (status, body) = send(
        app.clone(),
        post(format!("/api/v1/soul/personalities/{b}/set-default")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["personality"]["id"], b.as_str());
    let (_, body) = send(app.clone(), get(&a)).await;
    assert_eq!(json(&body)["isActive"], true);
    assert_eq!(json(&body)["isDefault"], false);

    // disable / clear-default.
    let (status, body) = send(
        app.clone(),
        post(format!("/api/v1/soul/personalities/{a}/disable")),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["success"], true);
    let (status, body) = send(
        app.clone(),
        post("/api/v1/soul/personalities/clear-default".into()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(json(&body)["success"], true);
    let (_, body) = send(app.clone(), get(&b)).await;
    assert_eq!(json(&body)["isDefault"], false);

    // The legacy PUT activate still works.
    let (status, _) = send(
        app,
        req(
            "PUT",
            &format!("/api/v1/soul/personalities/{a}/activate"),
            &admin,
            None,
        ),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
}

/// Send as admin and parse the answer (`null` when it has no body).
async fn call(
    app: &axum::Router,
    method: &str,
    path: &str,
    body: Option<Value>,
) -> (StatusCode, Value) {
    let admin = common::test_token("admin");
    let body = body.map(|b| b.to_string());
    let (status, bytes) = send(app.clone(), req(method, path, &admin, body.as_deref())).await;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        json(&bytes)
    };
    (status, value)
}

#[tokio::test]
async fn a_personality_keeps_every_field_it_is_given() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let all = "/api/v1/soul/personalities";
    let full = serde_json::json!({
        "name": unique("Full"),
        "description": "d",
        "systemPrompt": "You are thorough.",
        "traits": {"humor": "dry"},
        "sex": "non-binary",
        "voice": "alloy",
        "voiceProfileId": "vp-1",
        "preferredLanguage": "fr",
        "defaultModel": {"provider": "anthropic", "model": "m"},
        "modelFallbacks": [{"provider": "openai", "model": "n"}],
        "includeArchetypes": false,
        "injectDateTime": true,
        "empathyResonance": true,
        "avatarUrl": "/a.png",
        "body": {"enabled": true, "capabilities": ["vision"], "custom": {"deep": 1}},
        "brainConfig": {"exclusiveKnowledge": true},
    });
    let (status, created) = call(&app, "POST", all, Some(full.clone())).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    let id = created["personality"]["id"].as_str().unwrap().to_string();
    let one = format!("{all}/{id}");
    let (_, stored) = call(&app, "GET", &one, None).await;
    for (field, want) in full.as_object().unwrap() {
        assert_eq!(&created["personality"][field], want, "created {field}");
        assert_eq!(&stored[field], want, "stored {field}");
    }

    // An update changes what it names, whatever the field, and nothing else.
    let change = serde_json::json!({
        "traits": {"warmth": "very"},
        "voiceProfileId": "vp-2",
        "modelFallbacks": [],
        "injectDateTime": false,
        "body": {"enabled": false},
        "brainConfig": {},
        "voice": "",
    });
    let (status, updated) = call(&app, "PUT", &one, Some(change.clone())).await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    for (field, before) in full.as_object().unwrap() {
        let want = change.get(field).unwrap_or(before);
        assert_eq!(&updated["personality"][field], want, "{field}");
    }

    // `null` clears what can be empty.
    let clear =
        serde_json::json!({"defaultModel": null, "voiceProfileId": null, "avatarUrl": null});
    let (_, updated) = call(&app, "PUT", &one, Some(clear)).await;
    for field in ["defaultModel", "voiceProfileId", "avatarUrl"] {
        assert_eq!(updated["personality"][field], Value::Null, "{field}");
    }
    assert_eq!(updated["personality"]["preferredLanguage"], "fr");

    // What the schema does not allow is refused and changes nothing.
    for bad in [
        serde_json::json!({"name": " "}),
        serde_json::json!({"sex": "robot"}),
        serde_json::json!({"defaultModel": {"provider": "x"}}),
        serde_json::json!({"systemPrompt": "x".repeat(8001)}),
        serde_json::json!({"traits": {"a": 1}}),
    ] {
        let (status, _) = call(&app, "PUT", &one, Some(bad.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }
    let (status, _) = call(&app, "POST", all, Some(serde_json::json!({"voice": "x"}))).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a name is needed to create"
    );
    let (_, stored) = call(&app, "GET", &one, None).await;
    assert_eq!(stored["name"], full["name"]);
    assert_eq!(stored["sex"], "non-binary");
    let (status, _) = call(&app, "PUT", &format!("{all}/nope"), Some(change)).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // One with only a name gets the defaults, and no rights.
    let only = serde_json::json!({"name": unique("Bare")});
    let (_, bare) = call(&app, "POST", all, Some(only)).await;
    assert_eq!(bare["personality"]["includeArchetypes"], true);
    assert_eq!(bare["personality"]["body"]["enabled"], false);
    let bare = format!("{all}/{}", bare["personality"]["id"].as_str().unwrap());
    for path in [one, bare] {
        let (status, _) = call(&app, "DELETE", &path, None).await;
        assert!(status.is_success(), "{path}: {status}");
    }
}

#[tokio::test]
async fn strategies_are_stored_and_the_built_in_ones_fixed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let all = "/api/v1/soul/strategies";

    // The eight the migration seeds, before any custom one.
    let (status, list) = call(&app, "GET", all, None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    let items = list["items"].as_array().unwrap();
    assert!(items.len() >= 8 && list["total"].as_u64().unwrap() >= 8);
    assert!(items[..8].iter().all(|s| s["isBuiltin"] == true));
    let by_slug = format!("{all}/slug/chain-of-thought");
    let (status, builtin) = call(&app, "GET", &by_slug, None).await;
    assert_eq!(status, StatusCode::OK, "{builtin}");
    assert_eq!(builtin["category"], "chain_of_thought");
    assert!(!builtin["promptPrefix"].as_str().unwrap().is_empty());

    let slug = unique("mine");
    let mine = serde_json::json!({
        "name": "Mine", "slug": slug, "promptPrefix": "Think twice.", "category": "reflexion",
    });
    let (status, created) = call(&app, "POST", all, Some(mine.clone())).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    assert_eq!(created["isBuiltin"], false);
    assert_eq!(created["description"], "");
    let one = format!("{all}/{}", created["id"].as_str().unwrap());
    let (status, _) = call(&app, "POST", all, Some(mine)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (_, list) = call(
        &app,
        "GET",
        &format!("{all}?category=reflexion&limit=1"),
        None,
    )
    .await;
    assert_eq!(list["items"].as_array().unwrap().len(), 1);
    assert!(list["total"].as_u64().unwrap() >= 2, "{list}");

    let change = serde_json::json!({"name": "Renamed"});
    let (status, updated) = call(&app, "PUT", &one, Some(change.clone())).await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["name"], "Renamed");
    assert_eq!(updated["promptPrefix"], "Think twice.");

    for bad in [
        serde_json::json!({}),
        serde_json::json!({"name": "a", "slug": "Not A Slug", "promptPrefix": "", "category": "standard"}),
        serde_json::json!({"name": "a", "slug": "a", "promptPrefix": "", "category": "vibes"}),
    ] {
        let (status, _) = call(&app, "POST", all, Some(bad.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
    }

    let builtin = format!("{all}/{}", builtin["id"].as_str().unwrap());
    let (status, _) = call(&app, "PUT", &builtin, Some(change.clone())).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&app, "DELETE", &builtin, None).await;
    assert_eq!(status, StatusCode::FORBIDDEN);
    let (status, _) = call(&app, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, body) in [("GET", None), ("PUT", Some(change)), ("DELETE", None)] {
        let (status, _) = call(&app, method, &one, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method}");
    }
}

#[tokio::test]
async fn the_spirit_lists_can_be_edited() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    for (list, item, title, level) in [
        ("passions", "passion", "name", "intensity"),
        ("inspirations", "inspiration", "source", "impact"),
        ("pains", "pain", "trigger", "severity"),
    ] {
        let all = format!("/api/v1/spirit/{list}");
        let body = serde_json::json!({title: "Music", "description": "d", level: 0.25});
        let (status, created) = call(&app, "POST", &all, Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{list}: {created}");
        let entry = &created[item];
        assert_eq!(entry[title], "Music", "{created}");
        assert_eq!(entry[level], 0.25);
        assert_eq!(entry["isActive"], true);
        let id = entry["id"].as_str().unwrap().to_string();
        let one = format!("{all}/{id}");

        let change = serde_json::json!({level: 0.5, "isActive": false});
        let (status, updated) = call(&app, "PUT", &one, Some(change.clone())).await;
        assert_eq!(status, StatusCode::OK, "{list}: {updated}");
        assert_eq!(updated[item][level], 0.5);
        assert_eq!(updated[item]["isActive"], false);
        assert_eq!(updated[item][title], "Music", "untouched");
        let (_, listed) = call(&app, "GET", &all, None).await;
        let found = listed[list]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["id"] == id.as_str())
            .unwrap_or_else(|| panic!("{list}: {listed}"));
        assert_eq!(found[title], "Music");
        assert_eq!(found[level], 0.5);

        for bad in [
            serde_json::json!({"description": "no title"}),
            serde_json::json!({title: "x", level: 1.5}),
        ] {
            let (status, _) = call(&app, "POST", &all, Some(bad.clone())).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{list} {bad}");
        }
        let (status, _) = call(&app, "DELETE", &one, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        for (method, body) in [("PUT", Some(change)), ("DELETE", None)] {
            let (status, _) = call(&app, method, &one, body).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method} {list}");
        }
    }

    // Each list is bounded.
    let all = "/api/v1/spirit/passions";
    let (_, before) = call(&app, "GET", all, None).await;
    let held = before["passions"].as_array().unwrap().len();
    let mut added = Vec::new();
    for n in held..20 {
        let body = serde_json::json!({"name": format!("p{n}")});
        let (status, created) = call(&app, "POST", all, Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{n}: {created}");
        added.push(created["passion"]["id"].as_str().unwrap().to_string());
    }
    let (status, full) = call(&app, "POST", all, Some(serde_json::json!({"name": "p20"}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(full["error"], "Maximum passion limit reached (20)");
    for id in added {
        call(&app, "DELETE", &format!("{all}/{id}"), None).await;
    }
}

/// No database needed: nothing can read a bundle yet, and saying "queued"
/// made the dashboard report an import that never happened.
#[tokio::test]
async fn importing_a_personality_bundle_says_it_cannot() {
    let (status, body) = call(
        &common::test_app(),
        "POST",
        "/api/v1/federation/personalities/import",
        Some(serde_json::json!({"data": "AAAA", "passphrase": "p"})),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{body}");
    assert!(body["error"].as_str().unwrap().contains("not supported"));
}

#[tokio::test]
async fn saving_a_personality_without_a_database_says_why_it_cannot() {
    for (method, path) in [
        ("POST", "/api/v1/soul/personalities"),
        ("PUT", "/api/v1/soul/personalities/some-id"),
    ] {
        let body = serde_json::json!({"name": "N"});
        let (status, answer) = call(&common::test_app(), method, path, Some(body)).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{method}");
        assert_eq!(answer["error"], "Database not available", "{method}");
    }
}
