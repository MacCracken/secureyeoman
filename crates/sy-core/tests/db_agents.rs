//! Database-backed agent tests: profiles, the skills given to them, and
//! delegations that really run with their profile, against a stand-in for the
//! LLM gateway. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use std::sync::LazyLock;
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use axum::{Json, Router};
use common::{authed_request as req, json, send};
use serde_json::{Value, json as j};
use sy_core::orchestration::delegation::{
    AgentDelegate, DelegationError, DelegationParams, DelegationResult, PolicyGatedDelegate,
};
use sy_core::server::build_router;

async fn call(app: &Router, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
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

/// Turns `allowSubAgents` on or off and returns what it was.
async fn allow_sub_agents(app: &Router, allowed: bool) -> bool {
    let (_, policy) = call(app, "GET", "/api/v1/security/policy", None).await;
    let (status, _) = call(
        app,
        "PATCH",
        "/api/v1/security/policy",
        Some(j!({ "allowSubAgents": allowed })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    policy["allowSubAgents"].as_bool().unwrap_or(false)
}

/// The tests that need the policy one way or the other take turns.
static POLICY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The gateway's stand-in: replies with the request it got, after a minute for
/// a task named "slow"; "boom" is an upstream error.
async fn complete(Json(request): Json<Value>) -> (StatusCode, Json<Value>) {
    let task = request["messages"][1]["content"].as_str().unwrap();
    if task == "boom" {
        return (StatusCode::BAD_GATEWAY, Json(j!({"error": "no model"})));
    }
    if task == "slow" {
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
    let reply = j!({
        "choices": [{"message": {"content": request.to_string()}}],
        "usage": {"prompt_tokens": 7, "completion_tokens": 3, "total_tokens": 10},
    });
    (StatusCode::OK, Json(reply))
}

/// Starts the stand-in, on a thread of its own because each test has its own
/// runtime, and points the server at it.
static GATEWAY: LazyLock<()> = LazyLock::new(|| {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async move {
                let listener = tokio::net::TcpListener::from_std(listener).unwrap();
                // The server's client is shared by all tests, and a connection it
                // kept would die with the runtime of the test that opened it.
                let close = tower::util::MapResponseLayer::new(|mut response: Response| {
                    let headers = response.headers_mut();
                    headers.insert("connection", "close".parse().unwrap());
                    response
                });
                let app = Router::new()
                    .route("/v1/chat/completions", axum::routing::post(complete))
                    .layer(close);
                axum::serve(listener, app).await.unwrap();
            });
    });
    // SAFETY: only this test binary's own code reads the environment, through
    // std, which locks it.
    unsafe { std::env::set_var("HOOSH_URL", url) };
});

async fn create_profile(app: &Router, body: Value) -> Value {
    let (status, created) = call(app, "POST", "/api/v1/agents/profiles", Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{created}");
    created["profile"].clone()
}

#[tokio::test]
async fn profiles_keep_their_budget_and_can_drop_their_model() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let app = build_router(state);
    let name = format!("profile-{}", uuid::Uuid::now_v7());
    let profile = create_profile(
        &app,
        j!({"name": name, "systemPrompt": "p", "maxTokenBudget": 1234, "defaultModel": "m-1"}),
    )
    .await;
    assert_eq!(profile["maxTokenBudget"], 1234);
    assert_eq!(profile["defaultModel"], "m-1");
    assert!(profile["createdAt"].is_i64() && profile["updatedAt"].is_i64());
    let path = format!(
        "/api/v1/agents/profiles/{}",
        profile["id"].as_str().unwrap()
    );

    // Reading one gives the row itself.
    let (status, read) = call(&app, "GET", &path, None).await;
    assert_eq!((status, &read), (StatusCode::OK, &profile));

    // Absent keeps, null clears.
    let (status, updated) = call(&app, "PUT", &path, Some(j!({"description": "d"}))).await;
    assert_eq!(status, StatusCode::OK, "{updated}");
    assert_eq!(updated["profile"]["defaultModel"], "m-1");
    assert_eq!(updated["profile"]["maxTokenBudget"], 1234);
    let change = j!({"defaultModel": null, "maxTokenBudget": 99});
    let (_, updated) = call(&app, "PUT", &path, Some(change)).await;
    assert_eq!(updated["profile"]["defaultModel"], Value::Null);
    assert_eq!(updated["profile"]["maxTokenBudget"], 99);
    assert_eq!(updated["profile"]["description"], "d");

    for budget in [0, 500_001] {
        let (status, _) = call(&app, "PUT", &path, Some(j!({"maxTokenBudget": budget}))).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{budget}");
        let body = j!({"name": "x", "systemPrompt": "p", "maxTokenBudget": budget});
        let (status, _) = call(&app, "POST", "/api/v1/agents/profiles", Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{budget}");
    }

    // Names are unique.
    let taken = j!({"name": name, "systemPrompt": "p"});
    let (status, answer) = call(&app, "POST", "/api/v1/agents/profiles", Some(taken)).await;
    assert_eq!(status, StatusCode::CONFLICT, "{answer}");
    let (status, answer) = call(&app, "PUT", &path, Some(j!({"name": "Reviewer"}))).await;
    assert_eq!(status, StatusCode::CONFLICT, "{answer}");

    let (status, _) = call(&app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn profile_skills_are_the_catalog_items() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let tag = uuid::Uuid::now_v7();
    let profile = create_profile(
        &app,
        j!({"name": format!("profile-{tag}"), "systemPrompt": "p"}),
    )
    .await;
    let profile_path = format!(
        "/api/v1/agents/profiles/{}",
        profile["id"].as_str().unwrap()
    );
    let skills = format!("{profile_path}/skills");
    let skill = format!("skill-{tag}");
    sqlx::query(
        "INSERT INTO marketplace.skills (id, name, source, published_at, updated_at)
         VALUES ($1, 'Summariser', 'builtin', 1, 1)",
    )
    .bind(&skill)
    .execute(&pool)
    .await
    .unwrap();

    let (status, listed) = call(&app, "GET", &skills, None).await;
    assert_eq!((status, listed), (StatusCode::OK, j!({"skills": []})));
    // Adding a skill twice is no error and gives it once.
    for _ in 0..2 {
        let (status, added) = call(&app, "POST", &skills, Some(j!({"skillId": skill}))).await;
        assert_eq!(status, StatusCode::CREATED, "{added}");
        assert_eq!(added["skill"]["name"], "Summariser");
    }
    let (_, listed) = call(&app, "GET", &skills, None).await;
    assert_eq!(listed["skills"].as_array().unwrap().len(), 1, "{listed}");
    assert_eq!(listed["skills"][0]["id"], skill.as_str());
    assert_eq!(listed["skills"][0]["name"], "Summariser");

    let (status, _) = call(&app, "POST", &skills, Some(j!({"skillId": "no-such"}))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = call(&app, "GET", "/api/v1/agents/profiles/no-such/skills", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let one = format!("{skills}/{skill}");
    let (status, _) = call(&app, "DELETE", &one, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, listed) = call(&app, "GET", &skills, None).await;
    assert_eq!(listed, j!({"skills": []}));

    call(&app, "DELETE", &profile_path, None).await;
    sqlx::query("DELETE FROM marketplace.skills WHERE id = $1")
        .bind(&skill)
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn an_agent_gets_the_skills_of_its_profile() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = POLICY.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let before = allow_sub_agents(&app, true).await;
    let tag = uuid::Uuid::now_v7();
    let name = format!("skilled-{tag}");
    let profile = create_profile(&app, j!({"name": name, "systemPrompt": "You write."})).await;
    let path = format!(
        "/api/v1/agents/profiles/{}",
        profile["id"].as_str().unwrap()
    );
    sqlx::query(
        "INSERT INTO marketplace.skills (id, name, description, instructions, use_when,
             do_not_use_when, success_criteria, source, published_at, updated_at)
         VALUES ('a-' || $1, 'Haiku', 'Short poems', 'Count the syllables.', 'asked for a poem',
                 'asked for code', 'Three lines', 'builtin', 1, 1),
                ('b-' || $1, 'Epic', 'Long poems', repeat('x', 64001), '', '', '', 'builtin', 1, 1)",
    )
    .bind(tag.to_string())
    .execute(&pool)
    .await
    .unwrap();
    let gate = PolicyGatedDelegate::new(Capture, pool.clone());
    let prompt = async || {
        let asked = gate
            .delegate(DelegationParams {
                profile: name.clone(),
                task: "t".into(),
                context: None,
                max_token_budget: None,
                model_override: None,
                system_prompt: None,
            })
            .await
            .unwrap();
        let seen: Value = serde_json::from_str(&asked.result).unwrap();
        seen["system"].as_str().unwrap().to_string()
    };
    assert_eq!(prompt().await, "You write.");
    for skill in ["a", "b"] {
        let body = j!({"skillId": format!("{skill}-{tag}")});
        let (status, added) = call(&app, "POST", &format!("{path}/skills"), Some(body)).await;
        assert_eq!(status, StatusCode::CREATED, "{added}");
    }
    let skilled = prompt().await;
    assert!(
        skilled.starts_with("You write.\n\n## Skills\n"),
        "{skilled}"
    );
    let haiku = "### Haiku\nShort poems\nUse when: asked for a poem\n\
                 Don't use when: asked for code\n\nCount the syllables.\n\n\
                 Success criteria: Three lines";
    assert!(skilled.contains(haiku), "{skilled}");
    assert!(
        skilled.ends_with("### Epic\nLong poems"),
        "one that is too long is only described"
    );
    let taken = format!("{path}/skills/a-{tag}");
    call(&app, "DELETE", &taken, None).await;
    assert!(!prompt().await.contains("Haiku"));

    allow_sub_agents(&app, before).await;
    call(&app, "DELETE", &path, None).await;
    sqlx::query("DELETE FROM marketplace.skills WHERE id LIKE '%-' || $1")
        .bind(tag.to_string())
        .execute(&pool)
        .await
        .unwrap();
}

#[tokio::test]
async fn the_delegation_switch_is_kept_and_the_policy_reported() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = POLICY.lock().await;
    let app = build_router(state);
    let path = "/api/v1/agents/config";
    let switch = |body| call(&app, "PATCH", path, Some(body));
    let (_, original) = call(&app, "GET", path, None).await;
    let allowed_before = allow_sub_agents(&app, false).await;
    for enabled in [true, false, true] {
        let (status, set) = switch(j!({ "enabled": enabled })).await;
        assert_eq!(status, StatusCode::OK, "{set}");
        let (_, read) = call(&app, "GET", path, None).await;
        assert_eq!(set, read);
        assert_eq!(
            read,
            j!({
                "config": {
                    "enabled": enabled, "maxDepth": 3, "defaultTimeout": 300_000,
                    "maxConcurrent": 5, "tokenBudget": {"default": 50_000, "max": 500_000},
                },
                "allowedBySecurityPolicy": false,
            })
        );
    }
    let (_, unchanged) = switch(j!({})).await;
    assert_eq!(unchanged["config"]["enabled"], true);
    allow_sub_agents(&app, true).await;
    let (_, read) = call(&app, "GET", path, None).await;
    assert_eq!(read["allowedBySecurityPolicy"], true);
    allow_sub_agents(&app, allowed_before).await;
    switch(j!({"enabled": original["config"]["enabled"]})).await;
}

#[tokio::test]
async fn a_delegation_runs_with_its_profile_and_is_recorded() {
    let Some(state) = common::db_state().await else {
        return;
    };
    LazyLock::force(&GATEWAY);
    let _turn = POLICY.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let name = format!("Reviewer {}", uuid::Uuid::now_v7());
    let profile = create_profile(
        &app,
        j!({"name": name, "systemPrompt": "You review.", "maxTokenBudget": 900,
            "defaultModel": "m-review"}),
    )
    .await;
    let profile_id = profile["id"].as_str().unwrap().to_string();
    let delegate = |body: Value| {
        let app = app.clone();
        async move { call(&app, "POST", "/api/v1/agents/delegate", Some(body)).await }
    };

    // The kill switch, and requests that mean nothing.
    let before = allow_sub_agents(&app, false).await;
    let (status, refused) = delegate(j!({"profile": name, "task": "x"})).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    allow_sub_agents(&app, true).await;
    let (status, refused) = delegate(j!({"profile": "no-such-agent", "task": "x"})).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    for bad in [
        j!({"profile": name, "task": ""}),
        j!({"profile": name, "task": "x", "maxTokenBudget": 0}),
        j!({"profile": name, "task": "x", "maxDepth": 11}),
        j!({"profile": name, "task": "x", "timeout": 600_001}),
    ] {
        let (status, answer) = delegate(bad.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad} {answer}");
    }

    // As the dashboard asks: the profile by name.
    let (status, done) = delegate(j!({
        "profile": name, "task": "Check it", "context": "A diff", "maxTokenBudget": 5000,
    }))
    .await;
    assert_eq!(status, StatusCode::CREATED, "{done}");
    assert_eq!(done["status"], "completed", "{done}");
    assert_eq!(done["profile"], name.as_str());
    assert_eq!(done["error"], Value::Null);
    assert_eq!(done["subDelegations"], j!([]));
    assert_eq!(
        done["tokenUsage"],
        j!({"prompt": 7, "completion": 3, "total": 10})
    );
    assert!(done["durationMs"].as_i64().unwrap() >= 0);
    let sent: Value = serde_json::from_str(done["result"].as_str().unwrap()).unwrap();
    assert_eq!(sent["model"], "m-review");
    assert_eq!(sent["max_tokens"], 900, "the profile's budget is the limit");
    assert_eq!(sent["messages"][0]["content"], "You review.");
    assert_eq!(
        sent["messages"][1]["content"],
        "Context:\nA diff\n\nTask:\nCheck it"
    );

    let id = done["delegationId"].as_str().unwrap();
    let (_, detail) = call(
        &app,
        "GET",
        &format!("/api/v1/agents/delegations/{id}"),
        None,
    )
    .await;
    assert_eq!(detail["delegation"]["status"], "completed", "{detail}");
    assert_eq!(detail["tree"].as_array().unwrap().len(), 1);
    assert_eq!(detail["tree"][0]["id"], id);
    let (start, end) = (
        &detail["delegation"]["startedAt"],
        &detail["delegation"]["completedAt"],
    );
    assert!(end.as_i64().unwrap() >= start.as_i64().unwrap(), "ms");
    let (status, _) = call(&app, "GET", "/api/v1/agents/delegations/no-such", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // What the model cannot do is a result too, not a success.
    let (status, failed) = delegate(j!({"profile": profile_id, "task": "boom"})).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(failed["status"], "failed", "{failed}");
    assert_eq!(failed["result"], Value::Null);
    assert!(
        failed["error"].as_str().unwrap().contains("502"),
        "{failed}"
    );
    let (_, late) = delegate(j!({"profile": name, "task": "slow", "timeout": 100})).await;
    assert_eq!(late["status"], "timeout", "{late}");

    // While they run they are on the active list, and no more than five do.
    let running: Vec<_> = (0..5)
        .map(|_| tokio::spawn(delegate(j!({"profile": name, "task": "slow"}))))
        .collect();
    let listed = {
        let mut found = Vec::new();
        for _ in 0..400 {
            let (_, active) = call(
                &app,
                "GET",
                "/api/v1/agents/delegations/active?limit=100",
                None,
            )
            .await;
            found = active["delegations"].as_array().unwrap().clone();
            found.retain(|d| d["profileId"] == profile_id.as_str());
            if found.len() == 5 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        found
    };
    assert_eq!(listed.len(), 5, "the running delegations are listed");
    let (status, refused) = delegate(j!({"profile": name, "task": "x"})).await;
    assert_eq!(status, StatusCode::TOO_MANY_REQUESTS, "{refused}");
    let active = &listed[0];
    assert_eq!(active["profileName"], name.as_str());
    assert_eq!(active["task"], "slow");
    assert_eq!(active["status"], "running");
    assert_eq!(active["depth"], 0);
    assert_eq!(active["tokensUsed"], 0);
    assert_eq!(active["tokenBudget"], 900);
    assert!(active["startedAt"].is_i64() && active["elapsedMs"].is_i64());

    // Cancelling one ends it at once, not when the model is done.
    for delegation in &listed {
        let running_id = delegation["delegationId"].as_str().unwrap();
        let cancel = format!("/api/v1/agents/delegations/{running_id}/cancel");
        let (status, _) = call(&app, "POST", &cancel, None).await;
        assert_eq!(status, StatusCode::NO_CONTENT);
        let (status, _) = call(&app, "POST", &cancel, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "it is over");
    }
    for run in running {
        let (status, cancelled) = tokio::time::timeout(Duration::from_secs(30), run)
            .await
            .expect("a cancelled delegation answers")
            .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(cancelled["status"], "cancelled");
        assert_eq!(cancelled["result"], Value::Null);
    }
    // Which makes room for the next one.
    let (status, _) = delegate(j!({"profile": name, "task": "x"})).await;
    assert_eq!(status, StatusCode::CREATED);

    // One the TS gateway left waiting is on the active list too, so it can be
    // cancelled as well.
    let waiting = format!("waiting-{profile_id}");
    sqlx::query(
        "INSERT INTO agents.delegations (id, profile_id, task, status, token_budget, timeout_ms)
         VALUES ($1, $2, 't', 'pending', 1, 1)",
    )
    .bind(&waiting)
    .bind(&profile_id)
    .execute(&pool)
    .await
    .unwrap();
    let cancel = format!("/api/v1/agents/delegations/{waiting}/cancel");
    let (status, _) = call(&app, "POST", &cancel, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // What the TS gateway recorded of a conversation can still be read.
    sqlx::query(
        "INSERT INTO agents.delegation_messages (id, delegation_id, role, content, token_count)
         VALUES ($1, $1, 'assistant', 'hello', 3)",
    )
    .bind(&waiting)
    .execute(&pool)
    .await
    .unwrap();
    let messages = format!("/api/v1/agents/delegations/{waiting}/messages");
    let (_, conversation) = call(&app, "GET", &messages, None).await;
    let message = &conversation["messages"][0];
    assert_eq!(
        (&message["role"], &message["content"]),
        (&j!("assistant"), &j!("hello"))
    );
    assert_eq!(
        (&message["delegationId"], &message["tokenCount"]),
        (&j!(waiting), &j!(3))
    );
    assert!(message["createdAt"].is_i64());

    // The history: this profile's ten, a page at a time.
    let history = format!("/api/v1/agents/delegations?profileId={profile_id}&limit=3");
    let (_, page) = call(&app, "GET", &history, None).await;
    assert_eq!(page["delegations"].as_array().unwrap().len(), 3);
    assert_eq!(page["total"], 10, "all that match, not the page");
    let (_, page) = call(&app, "GET", &format!("{history}&status=failed"), None).await;
    assert_eq!(page["total"], 1);

    // The history needs its profile.
    let path = format!("/api/v1/agents/profiles/{profile_id}");
    let (status, answer) = call(&app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::CONFLICT, "{answer}");
    assert!(answer["error"].as_str().unwrap().contains("on record"));

    allow_sub_agents(&app, before).await;
    for sql in [
        "DELETE FROM agents.delegations WHERE profile_id = $1",
        "DELETE FROM agents.profiles WHERE id = $1",
    ] {
        sqlx::query(sql)
            .bind(&profile_id)
            .execute(&pool)
            .await
            .unwrap();
    }
}

/// Answers with what it was asked to do.
struct Capture;

impl AgentDelegate for Capture {
    async fn delegate(
        &self,
        params: DelegationParams,
    ) -> Result<DelegationResult, DelegationError> {
        Ok(DelegationResult {
            id: String::new(),
            result: j!({
                "system": params.system_prompt,
                "model": params.model_override,
                "budget": params.max_token_budget,
            })
            .to_string(),
            tokens_used: 0,
            prompt_tokens: 0,
            success: true,
            error: None,
        })
    }
}

#[tokio::test]
async fn an_agent_is_the_profile_its_name_means() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = POLICY.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let before = allow_sub_agents(&app, true).await;
    let tag = uuid::Uuid::now_v7();
    // As the server seeds its own: the id has the short name.
    let builtin = format!("builtin-{tag}-engineer");
    let binary = format!("binary-{tag}");
    sqlx::query(
        "INSERT INTO agents.profiles
             (id, name, system_prompt, max_token_budget, default_model, is_builtin, type, command)
         VALUES ($1, $2, 'Be exact.', 700, 'm-1', true, 'llm', NULL),
                ($3, $3, '', 1, NULL, false, 'binary', '/bin/true')",
    )
    .bind(&builtin)
    .bind(format!("{tag} Engineer"))
    .bind(&binary)
    .execute(&pool)
    .await
    .unwrap();

    let gate = PolicyGatedDelegate::new(Capture, pool.clone());
    let ask = |profile: &str, model: Option<&str>, budget: Option<u32>| {
        gate.delegate(DelegationParams {
            profile: profile.to_string(),
            task: "t".into(),
            context: None,
            max_token_budget: budget,
            model_override: model.map(str::to_string),
            system_prompt: None,
        })
    };
    let seen = |result: Result<DelegationResult, DelegationError>| -> Value {
        serde_json::from_str(&result.unwrap().result).unwrap()
    };
    let profile = j!({"system": "Be exact.", "model": "m-1", "budget": 700});
    for name in [
        builtin.clone(),
        format!("{tag}-engineer"),
        format!("{tag} ENGINEER"),
    ] {
        assert_eq!(seen(ask(&name, None, None).await), profile, "{name}");
    }
    // The caller may ask for another model and for less, not for more.
    assert_eq!(
        seen(ask(&builtin, Some("m-2"), Some(50)).await),
        j!({"system": "Be exact.", "model": "m-2", "budget": 50})
    );
    assert_eq!(seen(ask(&builtin, None, Some(9000)).await)["budget"], 700);

    // The orchestrators' generic agents need no profile; a typo is an error.
    for generic in ["assistant", "default", "facilitator", "coordinator"] {
        assert_eq!(
            seen(ask(generic, None, Some(50)).await),
            j!({"system": null, "model": null, "budget": 50}),
            "{generic}"
        );
    }
    let missing = format!("{tag}-enginer");
    let error = ask(&missing, None, None).await.unwrap_err();
    assert!(
        matches!(&error, DelegationError::ProfileNotFound(name) if *name == missing),
        "{error}"
    );
    // A profile that is a program is not something a model can pretend to be.
    let error = ask(&binary, None, None).await.unwrap_err().to_string();
    assert!(error.contains("binary"), "{error}");

    allow_sub_agents(&app, before).await;
    sqlx::query("DELETE FROM agents.profiles WHERE id = $1 OR id = $2")
        .bind(&builtin)
        .bind(&binary)
        .execute(&pool)
        .await
        .unwrap();
}
