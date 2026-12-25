//! Database-backed tests of experiments, simulations, policy bundles, the
//! multimodal job log and swarm template import. Skipped unless
//! `SY_TEST_DATABASE_URL` is set.

#[allow(dead_code)]
mod common;

use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sy_core::server::build_router;

#[tokio::test]
async fn experiments_run_from_draft_to_completed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let admin = common::test_token("admin");
    let all = "/api/v1/experiments";

    // What ExperimentsPage posts: variants without ids.
    let body = json!({
        "name": "Tone", "description": "Formal or not",
        "variants": [
            { "name": "Control", "config": {}, "trafficPercent": 50 },
            { "name": "Variant A", "config": { "tone": "casual" }, "trafficPercent": 50 },
        ],
    });
    let (status, made) = call(&app, &admin, "POST", all, Some(&body.clone())).await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let made = &made["experiment"];
    assert_eq!(made["status"], "draft");
    assert_eq!(made["description"], "Formal or not");
    assert_eq!(made["variants"][1]["config"]["tone"], "casual");
    assert!(made["variants"][0]["id"].is_string());
    assert_ne!(made["variants"][0]["id"], made["variants"][1]["id"]);
    assert_eq!(made["startedAt"], Value::Null);
    let id = made["id"].as_str().unwrap();
    let path = format!("{all}/{id}");

    let (status, list) = call(&app, &admin, "GET", &format!("{all}?limit=100"), None).await;
    assert_eq!(status, StatusCode::OK, "{list}");
    assert!(list["total"].as_i64().unwrap() >= 1);
    let listed = list["experiments"].as_array().unwrap();
    assert!(listed.iter().any(|e| e["id"] == id));

    // Stopping what does not run changes nothing.
    let (_, idle) = call(&app, &admin, "POST", &format!("{path}/stop"), None).await;
    assert_eq!(idle["experiment"]["status"], "draft");
    let (status, running) = call(&app, &admin, "POST", &format!("{path}/start"), None).await;
    assert_eq!(status, StatusCode::OK, "{running}");
    assert_eq!(running["experiment"]["status"], "running");
    let started = running["experiment"]["startedAt"].as_i64().unwrap();
    let (_, again) = call(&app, &admin, "POST", &format!("{path}/start"), None).await;
    assert_eq!(again["experiment"]["startedAt"], started);
    let (_, done) = call(&app, &admin, "POST", &format!("{path}/stop"), None).await;
    assert_eq!(done["experiment"]["status"], "completed");
    assert!(done["experiment"]["completedAt"].as_i64().unwrap() >= started);

    for (what, value) in [
        ("name", json!("")),
        ("variants", json!([{ "name": "Alone" }])),
        (
            "variants",
            json!([{ "name": "A", "trafficPercent": 101 }, { "name": "B" }]),
        ),
        (
            "variants",
            json!([{ "id": "x", "name": "A" }, { "id": "x", "name": "B" }]),
        ),
    ] {
        let mut bad = body.clone();
        bad[what] = value;
        let (status, refused) = call(&app, &admin, "POST", all, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    }

    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for (method, path) in [
        ("GET", path.clone()),
        ("DELETE", path.clone()),
        ("POST", format!("{path}/start")),
    ] {
        let (status, _) = call(&app, &admin, method, &path, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {path}");
    }
}

#[tokio::test]
async fn a_stored_simulation_can_be_read_paused_and_removed() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let who = uuid::Uuid::now_v7().to_string();
    for sql in [
        "INSERT INTO simulation.tick_configs (id, personality_id, mode, current_tick, created_at, updated_at)
         VALUES ($1, $1, 'realtime', 42, 1, 1)",
        "INSERT INTO simulation.entity_locations (id, personality_id, entity_id, entity_type, x, y, updated_at)
         VALUES ($1, $1, 'npc', 'person', 1.5, 2, 1)",
        "INSERT INTO simulation.spatial_zones (id, personality_id, zone_id, name, min_x, min_y, max_x, max_y, created_at)
         VALUES ($1, $1, 'hall', 'Hall', 0, 0, 10, 10, 1)",
        "INSERT INTO simulation.entity_relationships
           (id, personality_id, source_entity_id, target_entity_id, type, affinity, created_at, updated_at)
         VALUES ($1, $1, 'npc', 'cat', 'friend', 0.5, 1, 1)",
        "INSERT INTO simulation.entity_groups (id, personality_id, group_id, name, members, created_at)
         VALUES ($1, $1, 'g', 'Household', ARRAY['npc', 'cat'], 1)",
    ] {
        sqlx::query(sql).bind(&who).execute(&pool).await.unwrap();
    }

    for (path, field, value) in [
        (format!("spatial/{who}/entities"), "x", json!(1.5)),
        (format!("spatial/{who}/zones"), "maxX", json!(10.0)),
        (format!("relationships/{who}"), "type", json!("friend")),
        (format!("groups/{who}"), "members", json!(["npc", "cat"])),
    ] {
        let path = format!("/api/v1/simulation/{path}");
        let (status, list) = call(&app, &admin, "GET", &path, None).await;
        assert_eq!(status, StatusCode::OK, "{path}: {list}");
        assert_eq!(list["items"].as_array().unwrap().len(), 1, "{path}");
        assert_eq!(list["items"][0][field], value, "{path}");
    }

    let tick = format!("/api/v1/simulation/tick/{who}");
    let (_, config) = call(&app, &admin, "GET", &tick, None).await;
    assert_eq!(config["currentTick"], 42);
    // Its row says running, but nothing here runs it.
    assert_eq!(config["paused"], true);
    for (path, body) in [
        (tick.clone(), Some(&json!({ "mode": "realtime" }))),
        (format!("{tick}/resume"), None),
        (format!("{tick}/advance"), None),
    ] {
        let (status, refused) = call(&app, &admin, "POST", &path, body).await;
        assert_eq!(status, StatusCode::NOT_IMPLEMENTED, "{path}");
        assert!(refused["message"].is_string());
    }
    let (status, _) = call(&app, &admin, "POST", &format!("{tick}/pause"), None).await;
    assert_eq!(status, StatusCode::OK);
    let paused: bool =
        sqlx::query_scalar("SELECT paused FROM simulation.tick_configs WHERE personality_id = $1")
            .bind(&who)
            .fetch_one(&pool)
            .await
            .unwrap();
    assert!(paused);
    let (status, _) = call(&app, &admin, "DELETE", &tick, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "GET", &tick, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn policy_bundles_and_multimodal_jobs_are_read_from_the_shipped_tables() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO policy_as_code.bundles (id, metadata, files, ref, compiled_at, valid)
         VALUES ($1, jsonb_build_object('name', $1, 'version', '2'), '[{\"path\":\"a.rego\"}]',
                 'main', 5, true)",
    )
    .bind(&tag)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO policy_as_code.deployments
           (id, bundle_id, bundle_name, bundle_version, status, policy_count, deployed_at)
         VALUES ($1, $1, $1, '2', 'deployed', 3, 6)",
    )
    .bind(&tag)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO multimodal.jobs (id, type, status, input, output, duration_ms)
         VALUES ($1, 'tts', 'completed', '{}', '{\"format\":\"mp3\"}', 80)",
    )
    .bind(&tag)
    .execute(&pool)
    .await
    .unwrap();

    let base = "/api/v1/policy-as-code";
    let (_, list) = call(
        &app,
        &admin,
        "GET",
        &format!("{base}/bundles?name={tag}"),
        None,
    )
    .await;
    assert_eq!(list["total"], 1, "{list}");
    assert_eq!(list["items"][0]["metadata"]["version"], "2");
    assert_eq!(list["items"][0]["ref"], "main");
    assert_eq!(list["items"][0]["files"], json!([]));
    let bundle = format!("{base}/bundles/{tag}");
    let (_, one) = call(&app, &admin, "GET", &bundle, None).await;
    assert_eq!(one["files"][0]["path"], "a.rego");
    let path = format!("{base}/deployments?bundleName={tag}");
    let (_, deployed) = call(&app, &admin, "GET", &path, None).await;
    assert_eq!(deployed["deployments"][0]["policyCount"], 3, "{deployed}");
    let (status, _) = call(&app, &admin, "DELETE", &bundle, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&app, &admin, "GET", &bundle, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let path = "/api/v1/multimodal/jobs?type=tts&status=completed&limit=100";
    let (_, jobs) = call(&app, &admin, "GET", path, None).await;
    assert!(jobs["total"].as_i64().unwrap() >= 1, "{jobs}");
    let job = jobs["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|j| j["id"] == tag.as_str())
        .expect("job listed");
    assert_eq!(job["type"], "tts");
    assert_eq!(job["output"]["format"], "mp3");
    assert_eq!(job["durationMs"], 80);
}

#[tokio::test]
async fn an_exported_swarm_template_can_be_imported() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().to_string();
    let known = format!("writer-{tag}");
    sqlx::query("INSERT INTO agents.profiles (id, name, system_prompt) VALUES ($1, $1, '')")
        .bind(&known)
        .execute(&pool)
        .await
        .unwrap();

    let all = "/api/v1/agents/swarms/templates";
    let name = format!("Newsroom {tag}");
    let (status, made) = call(
        &app,
        &admin,
        "POST",
        all,
        Some(&json!({
            "name": name, "description": "Write and check", "strategy": "sequential",
            "roles": [
                { "role": "author", "profileName": known, "description": "" },
                { "role": "checker", "profileName": "checker-nobody-has", "description": "" },
            ],
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{made}");
    let id = made["template"]["id"].as_str().unwrap();
    let (status, export) = call(&app, &admin, "GET", &format!("{all}/{id}/export"), None).await;
    assert_eq!(status, StatusCode::OK, "{export}");
    assert_eq!(
        export["requires"]["profileRoles"],
        json!([known, "checker-nobody-has"])
    );

    // The dashboard posts `{ template: <the export> }`.
    let import = format!("{all}/import");
    let payload = json!({ "template": export });
    let (status, taken) = call(&app, &admin, "POST", &import, Some(&payload.clone())).await;
    assert_eq!(status, StatusCode::CONFLICT, "{taken}");
    let (status, _) = call(&app, &admin, "DELETE", &format!("{all}/{id}"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, imported) = call(&app, &admin, "POST", &import, Some(&payload.clone())).await;
    assert_eq!(status, StatusCode::CREATED, "{imported}");
    assert_eq!(imported["template"]["name"], name.as_str());
    assert_eq!(imported["template"]["roles"][0]["role"], "author");
    assert_eq!(
        imported["compatibility"],
        json!({ "compatible": false, "gaps": { "profileRoles": ["checker-nobody-has"] } })
    );

    for (pointer, value) in [
        ("/template/template/name", json!("")),
        ("/template/template/roles", json!([])),
        ("/template/template/strategy", json!("chaotic")),
    ] {
        let mut bad = payload.clone();
        *bad.pointer_mut(pointer).unwrap() = value;
        let (status, refused) = call(&app, &admin, "POST", &import, Some(&bad)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{pointer}: {refused}");
    }
}
