//! Database-backed tests of swarms, councils and teams: their templates in the
//! dashboard's shapes, and runs that are really executed, against a stand-in
//! for the LLM gateway. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use axum::response::Response;
use axum::{Json, Router};
use common::{authed_request as req, json, send};
use serde_json::{Value, json as j};
use sqlx::PgPool;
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

/// Held for writing by the test that turns the agents off.
static POLICY: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

async fn allow(app: &Router, agents: bool, swarms: bool) {
    let policy = j!({ "allowSubAgents": agents, "allowSwarms": swarms });
    let (status, answer) = call(app, "PATCH", "/api/v1/security/policy", Some(policy)).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
}

/// The text between two others.
fn between<'a>(text: &'a str, start: &str, end: &str) -> &'a str {
    let rest = text.split_once(start).unwrap().1;
    rest.split_once(end).map_or(rest, |(found, _)| found)
}

/// What the slow agents were asked whose request is still open.
static AT_WORK: Mutex<Vec<String>> = Mutex::new(Vec::new());

/// An entry of [`AT_WORK`]; it goes when the server hangs up.
struct AtWork(String);

impl AtWork {
    fn new(message: &str) -> Self {
        AT_WORK.lock().unwrap().push(message.to_string());
        Self(message.to_string())
    }
}

impl Drop for AtWork {
    fn drop(&mut self) {
        AT_WORK.lock().unwrap().retain(|m| *m != self.0);
    }
}

/// The gateway's stand-in. An agent answers `<prompt> got <message>`, except
/// one whose prompt is "broken", which is an upstream error, or "slow", which
/// takes a minute. The orchestrators' questions get the JSON they ask for.
async fn complete(Json(request): Json<Value>) -> (StatusCode, Json<Value>) {
    let system = request["messages"][0]["content"].as_str().unwrap();
    let message = request["messages"][1]["content"].as_str().unwrap();
    if system == "broken" {
        return (StatusCode::BAD_GATEWAY, Json(j!({"error": "no model"})));
    }
    if system == "slow" {
        let _at_work = AtWork::new(message);
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
    let content = if message.contains("Have the members converged") {
        j!({"converged": message.contains("agreeable"), "reasoning": "r"}).to_string()
    } else if message.contains("Synthesize a final decision") {
        j!({
            "decision": format!("Decided on: {message}"), "consensus": "majority",
            "dissents": ["Critic"], "reasoning": "votes", "confidence": 0.8,
        })
        .to_string()
    } else if message.contains("on a council") {
        let round = if message.contains("round 2") { 2 } else { 1 };
        format!(
            "Here it is:\n{}",
            j!({
                "position": format!("{system} in round {round}"), "confidence": 0.9,
                "keyPoints": [between(message, "Topic: ", "\n")], "agreements": ["all"],
            })
        )
    } else if message.contains("You are a team manager") {
        let profiles: Vec<&str> = message
            .lines()
            .filter(|line| line.starts_with("- ") && !line.contains("Bystander"))
            .map(|line| between(line, "(profile: ", ")"))
            .collect();
        j!({"assignTo": profiles, "reasoning": "they can"}).to_string()
    } else {
        format!("{system} got {message}")
    };
    let reply = j!({
        "choices": [{"message": {"content": content}}],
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

/// A server, its database and agents to work with. What a test makes has the
/// tag in its name.
struct Setup {
    app: Router,
    pool: PgPool,
    tag: String,
}

impl Setup {
    async fn new() -> Option<Self> {
        let state = common::db_state().await?;
        LazyLock::force(&GATEWAY);
        Some(Self {
            pool: state.db().unwrap().clone(),
            app: build_router(state),
            tag: uuid::Uuid::now_v7().simple().to_string(),
        })
    }

    /// The name of the agent with this prompt.
    async fn agent(&self, prompt: &str) -> String {
        let name = format!("{prompt} {}", self.tag);
        let body = j!({"name": name, "systemPrompt": prompt, "maxTokenBudget": 5000});
        let (status, answer) = self.post("/api/v1/agents/profiles", body).await;
        assert_eq!(status, StatusCode::CREATED, "{answer}");
        name
    }

    async fn get(&self, path: &str) -> (StatusCode, Value) {
        call(&self.app, "GET", path, None).await
    }

    async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        call(&self.app, "POST", path, Some(body)).await
    }

    /// Creates something at `path` and returns the `what` of the answer.
    async fn create(&self, path: &str, what: &str, body: Value) -> Value {
        let (status, answer) = self.post(path, body).await;
        assert_eq!(status, StatusCode::CREATED, "{answer}");
        answer[what].clone()
    }

    /// The run at `path` once it is over.
    async fn over(&self, path: &str) -> Value {
        for _ in 0..1200 {
            let (status, answer) = self.get(path).await;
            assert_eq!(status, StatusCode::OK, "{answer}");
            let run = &answer["run"];
            if !["pending", "running"].contains(&run["status"].as_str().unwrap()) {
                return run.clone();
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the run at {path} did not end");
    }

    /// The statuses of the agent calls of a run.
    async fn calls(&self, run: &str) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT status FROM agents.delegations WHERE correlation_id = $1 ORDER BY id",
        )
        .bind(run)
        .fetch_all(&self.pool)
        .await
        .unwrap()
    }

    /// Whether an agent working on this task is at work, or not, soon.
    async fn at_work(&self, task: &str, expected: bool) {
        for _ in 0..200 {
            let found = AT_WORK.lock().unwrap().iter().any(|m| m.contains(task));
            if found == expected {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the agent of {task} is at work: {}", !expected);
    }

    async fn clean_up(&self) {
        let ends = format!("%{}", self.tag);
        for sql in [
            "DELETE FROM agents.swarm_runs WHERE template_name LIKE $1",
            "DELETE FROM agents.swarm_templates WHERE name LIKE $1",
            "DELETE FROM agents.council_runs WHERE template_name LIKE $1",
            "DELETE FROM agents.council_templates WHERE name LIKE $1",
            "DELETE FROM agents.teams WHERE name LIKE $1",
            "DELETE FROM agents.delegations WHERE profile_id IN
                 (SELECT id FROM agents.profiles WHERE name LIKE $1)",
            "DELETE FROM agents.profiles WHERE name LIKE $1",
        ] {
            sqlx::query(sql)
                .bind(&ends)
                .execute(&self.pool)
                .await
                .unwrap();
        }
    }
}

fn id(row: &Value) -> &str {
    row["id"].as_str().unwrap()
}

const SWARMS: &str = "/api/v1/agents/swarms";
const SWARM_TEMPLATES: &str = "/api/v1/agents/swarms/templates";
const COUNCILS: &str = "/api/v1/agents/councils";
const COUNCIL_TEMPLATES: &str = "/api/v1/agents/councils/templates";
const TEAMS: &str = "/api/v1/agents/teams";

#[tokio::test]
async fn swarm_templates_follow_the_dashboard_contract() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let name = format!("swarm {}", t.tag);
    let roles = j!([{"role": "reader", "profileName": "researcher", "description": "Reads"},
                    {"role": "writer", "profileName": "no-such-profile"}]);
    let template = t
        .create(
            SWARM_TEMPLATES,
            "template",
            j!({"name": name, "strategy": "parallel", "roles": roles, "coordinatorProfile": ""}),
        )
        .await;
    let created_at = template["createdAt"].as_i64().unwrap();
    assert!(created_at > 1_700_000_000_000, "ms: {created_at}");
    assert_eq!(
        template,
        j!({
            "id": template["id"], "name": name, "description": "", "strategy": "parallel",
            "roles": [{"role": "reader", "profileName": "researcher", "description": "Reads"},
                      {"role": "writer", "profileName": "no-such-profile", "description": ""}],
            "coordinatorProfile": null, "isBuiltin": false, "createdAt": created_at,
        })
    );
    let path = format!("{SWARM_TEMPLATES}/{}", id(&template));
    let (status, read) = t.get(&path).await;
    assert_eq!((status, &read["template"]), (StatusCode::OK, &template));

    // The built-in ones are there and come first.
    let (_, list) = t.get(&format!("{SWARM_TEMPLATES}?limit=100")).await;
    let templates = list["templates"].as_array().unwrap();
    assert!(templates.contains(&template));
    assert_eq!(templates[0]["id"], "analyze-and-summarize");
    assert_eq!(templates[0]["isBuiltin"], true);
    let (_, page) = t.get(&format!("{SWARM_TEMPLATES}?limit=1")).await;
    assert_eq!(page["templates"].as_array().unwrap().len(), 1);
    let total = page["total"].as_i64().unwrap();
    assert!(total >= 6, "all there are, not the page: {total}");

    // Absent keeps, null clears.
    let change = |body| call(&t.app, "PATCH", &path, Some(body));
    let (status, changed) =
        change(j!({"strategy": "dynamic", "coordinatorProfile": "analyst"})).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["template"]["strategy"], "dynamic");
    assert_eq!(changed["template"]["coordinatorProfile"], "analyst");
    let (_, changed) = change(j!({"description": "d"})).await;
    assert_eq!(changed["template"]["coordinatorProfile"], "analyst");
    assert_eq!(changed["template"]["roles"], template["roles"]);
    let (_, changed) = change(j!({"coordinatorProfile": null})).await;
    assert_eq!(changed["template"]["coordinatorProfile"], Value::Null);
    assert_eq!(changed["template"]["description"], "d");

    // What cannot be.
    let (status, _) = change(j!({"strategy": "anarchy"})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, taken) = change(j!({"name": "code-review"})).await;
    assert_eq!(status, StatusCode::CONFLICT, "{taken}");
    for bad in [
        j!({"name": "", "roles": roles}),
        j!({"name": "n", "strategy": "anarchy"}),
        j!({"name": "n", "roles": [{"role": "", "profileName": "p"}]}),
    ] {
        let (status, answer) = t.post(SWARM_TEMPLATES, bad.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad} {answer}");
    }
    let (status, _) = t.post(SWARM_TEMPLATES, j!({"name": name})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let builtin = format!("{SWARM_TEMPLATES}/code-review");
    for (method, body) in [("PATCH", Some(j!({"name": "x"}))), ("DELETE", None)] {
        let (status, answer) = call(&t.app, method, &builtin, body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{answer}");
        let missing = format!("{SWARM_TEMPLATES}/no-such");
        let (status, _) = call(&t.app, method, &missing, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }

    // Out and in again, as the dashboard does it.
    let (_, export) = t.get(&format!("{path}/export")).await;
    assert!(export["exportedAt"].is_i64());
    assert_eq!(
        export["requires"],
        j!({"profileRoles": ["researcher", "no-such-profile"]})
    );
    let import = format!("{SWARM_TEMPLATES}/import");
    let (status, _) = t.post(&import, j!({"template": export})).await;
    assert_eq!(status, StatusCode::CONFLICT, "it is still here");
    let (status, _) = call(&t.app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let agent = t.agent("importer").await;
    let mut export = export;
    export["template"]["roles"][0]["profileName"] = j!(agent);
    let (status, imported) = t.post(&import, j!({"template": export})).await;
    assert_eq!(status, StatusCode::CREATED, "{imported}");
    assert_eq!(imported["template"]["name"], name.as_str());
    assert_eq!(
        imported["compatibility"],
        j!({"compatible": false, "gaps": {"profileRoles": ["no-such-profile"]}}),
        "only what is missing here"
    );
    export["template"]["roles"] = j!([]);
    let (status, _) = t.post(&import, j!({"template": export})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    t.clean_up().await;
}

#[tokio::test]
async fn swarm_runs_are_executed_and_recorded() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let _on = POLICY.read().await;
    allow(&t.app, true, true).await;
    let (first, second, broken) = (
        t.agent("first").await,
        t.agent("second").await,
        t.agent("broken").await,
    );
    let start = async |strategy: &str, profiles: &[&str], coordinator: Option<&str>| {
        let roles: Vec<Value> = profiles
            .iter()
            .enumerate()
            .map(|(i, name)| j!({"role": format!("role-{i}"), "profileName": name}))
            .collect();
        let name = format!("{strategy} {} {}", profiles.len(), t.tag);
        let template = j!({"name": format!("{} {name}", uuid::Uuid::now_v7()),
                           "strategy": strategy, "roles": roles,
                           "coordinatorProfile": coordinator});
        let template = t.create(SWARM_TEMPLATES, "template", template).await;
        let body = j!({"templateId": template["id"], "task": "Do it", "context": "Some context",
                       "tokenBudget": 6000});
        let run = t.create(SWARMS, "run", body).await;
        assert_eq!(run["status"], "pending");
        assert_eq!(run["templateName"], template["name"]);
        assert_eq!(run["strategy"], strategy);
        assert_eq!(run["tokenBudget"], 6000);
        t.over(&format!("{SWARMS}/{}", id(&run))).await
    };

    // One after the other, each with what the ones before it made.
    let run = start("sequential", &[&first, &second], None).await;
    assert_eq!(run["status"], "completed", "{run}");
    let made = "first got Context:\nSome context\n\nTask:\nDo it";
    assert_eq!(
        run["result"],
        format!("second got Context:\nSome context\n\n[role-0 result]:\n{made}\n\nTask:\nDo it")
    );
    assert_eq!(run["error"], Value::Null);
    assert_eq!(
        (&run["tokensUsedPrompt"], &run["tokensUsedCompletion"]),
        (&j!(14), &j!(6))
    );
    let (created, started, completed) = (&run["createdAt"], &run["startedAt"], &run["completedAt"]);
    assert!(created.as_i64().unwrap() <= started.as_i64().unwrap());
    assert!(started.as_i64().unwrap() <= completed.as_i64().unwrap());
    let members = run["members"].as_array().unwrap();
    assert_eq!(members.len(), 2);
    assert_eq!(members[0]["role"], "role-0");
    assert_eq!(members[0]["profileName"], first.as_str());
    assert_eq!(members[0]["status"], "completed");
    assert_eq!(members[0]["result"], made);
    assert_eq!(members[1]["seqOrder"], 1);
    assert_eq!(members[1]["swarmRunId"], run["id"]);
    // Each member's work is a delegation on record.
    let work = members[0]["delegationId"].as_str().unwrap();
    let (_, work) = t.get(&format!("/api/v1/agents/delegations/{work}")).await;
    assert_eq!(work["delegation"]["correlationId"], run["id"]);
    assert_eq!(work["delegation"]["result"], made);
    assert_eq!(work["delegation"]["tokenBudget"], 3000, "its share");

    // At the same time, and put together by the coordinator. One that fails
    // is noted; the others' work is not lost.
    let run = start("parallel", &[&first, &broken], Some(&second)).await;
    assert_eq!(run["status"], "completed", "{run}");
    let result = run["result"].as_str().unwrap();
    assert!(result.starts_with("second got Context:\n[role-0 result]:\nfirst got"));
    assert!(result.contains("[role-1 result]:\nError: "), "{result}");
    let members = run["members"].as_array().unwrap();
    let seen: Vec<_> = members.iter().map(|m| (&m["role"], &m["status"])).collect();
    assert_eq!(
        j!(seen),
        j!([
            ["role-0", "completed"],
            ["role-1", "failed"],
            ["coordinator", "completed"]
        ])
    );
    assert!(members[1]["result"].as_str().unwrap().contains("502"));
    assert!(members[1]["delegationId"].is_string());

    // The coordinator alone.
    let run = start("dynamic", &[], Some(&second)).await;
    assert_eq!(run["result"], made.replace("first", "second"));

    // A failure is one: it ends the pipeline, and is no result.
    let run = start("sequential", &[&broken, &second], None).await;
    assert_eq!(run["status"], "failed", "{run}");
    assert_eq!(run["result"], Value::Null);
    let error = run["error"].as_str().unwrap();
    assert!(error.starts_with("role-0: ") && error.contains("502"));
    assert_eq!(run["members"].as_array().unwrap().len(), 1);
    let run = start("parallel", &["no such agent"], None).await;
    assert_eq!(run["status"], "failed", "{run}");
    assert!(run["error"].as_str().unwrap().contains("no such agent"));
    assert_eq!(run["members"][0]["delegationId"], Value::Null);

    let (_, list) = t.get(&format!("{SWARMS}?limit=100")).await;
    let ours: Vec<_> = list["runs"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|r| r["templateName"].as_str().unwrap().ends_with(&t.tag))
        .collect();
    assert_eq!(ours.len(), 5);
    assert!(list["total"].as_i64().unwrap() >= 5);
    assert_eq!(ours[0]["id"], run["id"], "newest first");
    let (_, list) = t.get(&format!("{SWARMS}?status=failed&limit=1")).await;
    assert_eq!(list["runs"][0]["status"], "failed");

    // What cannot run.
    let template = j!("code-review");
    for (status, body) in [
        (
            StatusCode::NOT_FOUND,
            j!({"templateId": "no-such", "task": "x"}),
        ),
        (
            StatusCode::BAD_REQUEST,
            j!({"templateId": template, "task": ""}),
        ),
        (
            StatusCode::BAD_REQUEST,
            j!({"templateId": template, "task": "x", "tokenBudget": 0}),
        ),
        (
            StatusCode::BAD_REQUEST,
            j!({"templateId": template, "task": "x", "tokenBudget": 2_000_001}),
        ),
    ] {
        let (answered, answer) = t.post(SWARMS, body).await;
        assert_eq!(answered, status, "{answer}");
    }
    let (status, _) = t.get(&format!("{SWARMS}/no-such")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    t.clean_up().await;
}

#[tokio::test]
async fn a_cancelled_run_stops_with_its_agents() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let _on = POLICY.read().await;
    allow(&t.app, true, true).await;
    let slow = t.agent("slow").await;
    let [first, second, third] = [1, 2, 3].map(|n| format!("{n} of {}", t.tag));

    let name = format!("swarm {}", t.tag);
    let roles = j!([{"role": "a", "profileName": slow}, {"role": "b", "profileName": slow}]);
    let template = j!({"name": name, "strategy": "sequential", "roles": roles});
    let swarm = t.create(SWARM_TEMPLATES, "template", template).await;
    let body = j!({"templateId": swarm["id"], "task": first});
    let run = t.create(SWARMS, "run", body).await;
    t.at_work(&first, true).await;
    let path = format!("{SWARMS}/{}", id(&run));
    let (status, answer) = t.post(&format!("{path}/cancel"), j!({})).await;
    assert_eq!((status, answer), (StatusCode::OK, j!({"success": true})));
    let (status, _) = t.post(&format!("{path}/cancel"), j!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "it is over");
    t.at_work(&first, false).await;
    assert_eq!(t.calls(id(&run)).await, ["cancelled"]);
    let cancelled = t.over(&path).await;
    assert_eq!(cancelled["status"], "cancelled");
    assert_eq!(cancelled["members"].as_array().unwrap().len(), 1);
    assert_eq!(cancelled["members"][0]["status"], "cancelled");

    let member = j!({"role": "a", "profileName": slow});
    let council = j!({"name": name, "members": [member], "facilitatorProfile": slow});
    let council = t.create(COUNCIL_TEMPLATES, "template", council).await;
    let topic = j!({"templateId": council["id"], "topic": second});
    let run = t.create(COUNCILS, "run", topic).await;
    t.at_work(&second, true).await;
    let path = format!("{COUNCILS}/runs/{}", id(&run));
    let (status, answer) = t.post(&format!("{path}/cancel"), j!({})).await;
    assert_eq!((status, answer), (StatusCode::OK, j!({"success": true})));
    t.at_work(&second, false).await;
    assert_eq!(t.over(&path).await["status"], "cancelled");
    assert_eq!(t.calls(id(&run)).await, ["cancelled"]);

    // A run whose template is deleted goes with it, and stops.
    let body = j!({"templateId": swarm["id"], "task": third});
    let run = t.create(SWARMS, "run", body).await;
    t.at_work(&third, true).await;
    let path = format!("{SWARM_TEMPLATES}/{}", id(&swarm));
    let (status, _) = call(&t.app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = t.get(&format!("{SWARMS}/{}", id(&run))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    t.at_work(&third, false).await;
    for _ in 0..200 {
        if t.calls(id(&run)).await != ["running"] {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(t.calls(id(&run)).await, ["cancelled"]);
    t.clean_up().await;
}

#[tokio::test]
async fn council_templates_come_from_the_catalog_or_the_user() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let (status, catalog) = t.get(&format!("{COUNCILS}/catalog")).await;
    assert_eq!(status, StatusCode::OK);
    let offered = &catalog["templates"][1];
    assert_eq!(offered["name"], "Architecture Review Board");
    assert_eq!(offered.get("id"), None, "it is not installed");
    sqlx::query("DELETE FROM agents.council_templates WHERE name = 'Architecture Review Board'")
        .execute(&t.pool)
        .await
        .unwrap();
    let install = format!("{COUNCILS}/catalog/Architecture%20Review%20Board/install");
    let installed = t.create(&install, "template", j!({})).await;
    for (field, value) in offered.as_object().unwrap() {
        assert_eq!(installed[field], *value, "{field}");
    }
    let (status, _) = t.post(&install, j!({})).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let missing = format!("{COUNCILS}/catalog/Nobody/install");
    let (status, _) = t.post(&missing, j!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let path = format!("{COUNCIL_TEMPLATES}/{}", id(&installed));
    let (status, _) = call(&t.app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let name = format!("council {}", t.tag);
    let members = j!([{"role": "CFO", "profileName": "analyst"}]);
    let body = j!({"name": name, "members": members, "facilitatorProfile": "summarizer"});
    let template = t.create(COUNCIL_TEMPLATES, "template", body.clone()).await;
    assert_eq!(
        template,
        j!({
            "id": template["id"], "name": name, "description": "",
            "members": [{"role": "CFO", "profileName": "analyst", "description": "",
                         "weight": 1.0}],
            "facilitatorProfile": "summarizer", "deliberationStrategy": "rounds",
            "maxRounds": 3, "votingStrategy": "facilitator_judgment", "isBuiltin": false,
            "createdAt": template["createdAt"],
        })
    );
    assert!(template["createdAt"].is_i64());
    let (_, list) = t.get(&format!("{COUNCIL_TEMPLATES}?limit=100")).await;
    assert!(list["templates"].as_array().unwrap().contains(&template));
    assert!(list["total"].as_i64().unwrap() >= 1);

    let path = format!("{COUNCIL_TEMPLATES}/{}", id(&template));
    let change = |body| call(&t.app, "PUT", &path, Some(body));
    let changes = j!({"facilitatorProfile": "analyst", "maxRounds": 5,
                      "votingStrategy": "weighted"});
    let (status, changed) = change(changes).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    let (_, read) = t.get(&path).await;
    assert_eq!(read, changed);
    assert_eq!(read["template"]["facilitatorProfile"], "analyst");
    assert_eq!(read["template"]["maxRounds"], 5);
    assert_eq!(read["template"]["members"], template["members"]);
    for bad in [
        j!({"maxRounds": 11}),
        j!({"votingStrategy": "dice"}),
        j!({"deliberationStrategy": "shouting"}),
        j!({"members": []}),
        j!({"facilitatorProfile": ""}),
    ] {
        let (status, answer) = change(bad.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad} {answer}");
    }
    let (status, _) = t.post(COUNCIL_TEMPLATES, body).await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, _) = call(&t.app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call(&t.app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    t.clean_up().await;
}

#[tokio::test]
async fn councils_deliberate_and_decide() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let _on = POLICY.read().await;
    allow(&t.app, true, true).await;
    let (first, second, broken) = (
        t.agent("first").await,
        t.agent("second").await,
        t.agent("broken").await,
    );
    let convene =
        async |members: &[&str], facilitator: &str, how: &str, topic: &str, body: Value| {
            let members: Vec<Value> = members
                .iter()
                .map(|name| j!({"role": format!("Role {name}"), "profileName": name}))
                .collect();
            let template = j!({"name": format!("{} {}", uuid::Uuid::now_v7(), t.tag),
                           "members": members, "facilitatorProfile": facilitator,
                           "deliberationStrategy": how, "maxRounds": 2});
            let template = t.create(COUNCIL_TEMPLATES, "template", template).await;
            let mut request = j!({"templateId": template["id"], "topic": topic});
            for (field, value) in body.as_object().unwrap() {
                request[field] = value.clone();
            }
            let run = t.create(COUNCILS, "run", request).await;
            assert_eq!(run["status"], "pending");
            assert_eq!(run["templateName"], template["name"]);
            t.over(&format!("{COUNCILS}/runs/{}", id(&run))).await
        };

    // Two rounds; in the second each has read the first.
    let run = convene(&[&first, &second], &second, "rounds", "Rewrite?", j!({})).await;
    assert_eq!(run["status"], "completed", "{run}");
    assert_eq!(
        (&run["maxRounds"], &run["completedRounds"]),
        (&j!(2), &j!(2))
    );
    assert_eq!(run["consensus"], "majority");
    assert_eq!(run["dissents"], j!(["Critic"]));
    assert_eq!(run["reasoning"], "votes");
    assert_eq!(run["confidence"], 0.8);
    assert_eq!(run["tokensUsed"], 50, "four positions and the decision");
    let decision = run["decision"].as_str().unwrap();
    assert!(decision.contains("--- Round 2 ---") && decision.contains("first in round 2"));
    let positions = run["positions"].as_array().unwrap();
    assert_eq!(positions.len(), 4);
    let position = &positions[0];
    assert_eq!(position["councilRunId"], run["id"]);
    assert_eq!(position["memberRole"], format!("Role {first}"));
    assert_eq!(position["position"], "first in round 1");
    assert_eq!(position["confidence"], 0.9, "what it said, not a constant");
    assert_eq!(position["keyPoints"], j!(["Rewrite?"]));
    assert_eq!(positions[3]["round"], 2);
    let asked: String = sqlx::query_scalar(
        "SELECT task FROM agents.delegations WHERE correlation_id = $1 AND task LIKE '%round 2%'
         ORDER BY id LIMIT 1",
    )
    .bind(id(&run))
    .fetch_one(&t.pool)
    .await
    .unwrap();
    assert!(asked.contains("second in round 1"), "{asked}");

    // Agreement ends it early, and only when that is how it deliberates.
    let ask = "an agreeable topic";
    let run = convene(
        &[&first],
        &second,
        "until_consensus",
        ask,
        j!({"maxRounds": 9}),
    )
    .await;
    assert_eq!(
        (&run["maxRounds"], &run["completedRounds"]),
        (&j!(9), &j!(1))
    );
    let run = convene(&[&first], &second, "single_pass", "x", j!({})).await;
    assert_eq!(
        (&run["status"], &run["completedRounds"]),
        (&j!("completed"), &j!(1))
    );

    // A member that fails has said so; without any there is no council.
    let run = convene(&[&first, &broken], &second, "single_pass", "x", j!({})).await;
    assert_eq!(run["status"], "completed", "{run}");
    let silent = &run["positions"][1];
    assert!(silent["position"].as_str().unwrap().starts_with("Error: "));
    assert_eq!(silent["confidence"], 0.0);
    for (member, facilitator) in [(&broken, &second), (&first, &broken)] {
        let run = convene(&[member], facilitator, "rounds", "x", j!({})).await;
        assert_eq!(run["status"], "failed", "{run}");
        let why = run["decision"].as_str().unwrap();
        assert!(why.starts_with("Error: ") && why.contains("502"), "{why}");
        assert_eq!(run["consensus"], Value::Null);
        assert!(run["completedAt"].is_i64());
    }

    let (_, list) = t
        .get(&format!("{COUNCILS}/runs?status=failed&limit=100"))
        .await;
    let runs = list["runs"].as_array().unwrap();
    assert!(runs.len() >= 2 && runs.iter().all(|r| r["status"] == "failed"));
    for (status, body) in [
        (
            StatusCode::NOT_FOUND,
            j!({"templateId": "no-such", "topic": "x"}),
        ),
        (
            StatusCode::BAD_REQUEST,
            j!({"templateId": "no-such", "topic": "x", "maxRounds": 11}),
        ),
        (
            StatusCode::BAD_REQUEST,
            j!({"templateId": "no-such", "topic": ""}),
        ),
    ] {
        let (answered, answer) = t.post(COUNCILS, body).await;
        assert_eq!(answered, status, "{answer}");
    }
    let (status, _) = t.get(&format!("{COUNCILS}/runs/no-such")).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    t.clean_up().await;
}

#[tokio::test]
async fn teams_are_kept_and_work() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let _on = POLICY.read().await;
    allow(&t.app, true, true).await;
    let (first, second, broken) = (
        t.agent("first").await,
        t.agent("second").await,
        t.agent("broken").await,
    );
    let name = format!("team {}", t.tag);
    let members = j!([
        {"role": "Doer", "profileName": first, "description": "Does"},
        {"role": "Bystander", "profileName": broken},
    ]);
    let team = t
        .create(TEAMS, "team", j!({"name": name, "members": members}))
        .await;
    assert_eq!(
        team,
        j!({
            "id": team["id"], "name": name, "members": members, "isBuiltin": false,
            "createdAt": team["createdAt"], "updatedAt": team["createdAt"],
        })
    );
    assert!(team["createdAt"].is_i64());
    let (_, list) = t.get(TEAMS).await;
    let teams = list["teams"].as_array().unwrap();
    assert!(teams.contains(&team));
    assert!(list["total"].as_i64().unwrap() >= 4);
    assert!(teams.iter().any(|x| x["name"] == "Research Team"));
    let path = format!("{TEAMS}/{}", id(&team));
    let change = |body| call(&t.app, "PUT", &path, Some(body));

    // The one member the coordinator picked does it. The team names no
    // coordinator, so an agent without a profile is it.
    let work = async |status: &str| {
        let body = j!({"task": "Do it", "context": "Now", "tokenBudget": 9000});
        let (accepted, answer) = t.post(&format!("{path}/run"), body).await;
        assert_eq!(accepted, StatusCode::ACCEPTED, "{answer}");
        assert_eq!(answer["run"]["status"], "pending");
        assert_eq!(answer["run"]["teamName"], name.as_str());
        assert_eq!(answer["run"]["initiatedBy"], "api");
        let run = t
            .over(&format!("{TEAMS}/runs/{}", id(&answer["run"])))
            .await;
        assert_eq!(run["status"], status, "{run}");
        run
    };
    let run = work("completed").await;
    assert_eq!(run["result"], "first got Context:\nNow\n\nTask:\nDo it");
    assert_eq!(run["assignedMembers"], j!([first]));
    assert_eq!(run["coordinatorReasoning"], "they can");
    assert_eq!(run["tokensUsed"], 20);

    // Two of them, put together by the coordinator the team names.
    let members = j!([{"role": "A", "profileName": first}, {"role": "B", "profileName": second}]);
    let body = j!({"members": members, "coordinatorProfileName": second});
    let (status, changed) = change(body).await;
    assert_eq!(status, StatusCode::OK, "{changed}");
    assert_eq!(changed["team"]["name"], name.as_str());
    assert_eq!(changed["team"]["coordinatorProfileName"], second.as_str());
    let run = work("completed").await;
    assert_eq!(run["assignedMembers"], j!([first, second]));
    let result = run["result"].as_str().unwrap();
    assert!(result.starts_with("second got You are a synthesis"));
    assert!(result.contains(&format!("--- {first} ---\nfirst got")));
    assert_eq!(t.calls(id(&run)).await, ["completed"; 4]);

    // Absent keeps the coordinator, no name leaves the team without one.
    let (_, changed) = change(j!({"description": "d"})).await;
    assert_eq!(changed["team"]["coordinatorProfileName"], second.as_str());
    assert_eq!(changed["team"]["description"], "d");
    for none in [j!(""), Value::Null] {
        let (status, changed) = change(j!({ "coordinatorProfileName": none })).await;
        assert_eq!(status, StatusCode::OK, "{changed}");
        assert_eq!(changed["team"].get("coordinatorProfileName"), None);
        change(j!({ "coordinatorProfileName": second })).await;
    }

    // Nobody who could do it is a failure, not an empty result.
    let (status, _) = change(j!({"members": [{"role": "A", "profileName": broken}]})).await;
    assert_eq!(status, StatusCode::OK);
    let run = work("failed").await;
    assert_eq!(run["result"], Value::Null);
    assert!(run["error"].as_str().unwrap().contains("502"), "{run}");
    assert_eq!(run["assignedMembers"], j!([broken]));

    let (_, runs) = t.get(&format!("{path}/runs?limit=2")).await;
    assert_eq!(runs["total"], 3);
    assert_eq!(runs["runs"].as_array().unwrap().len(), 2);
    assert_eq!(runs["runs"][0], run);

    for bad in [
        j!({"name": "", "members": members}),
        j!({"name": "n", "members": []}),
    ] {
        let (status, answer) = t.post(TEAMS, bad.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad} {answer}");
    }
    let (status, _) = t.post(&format!("{path}/run"), j!({"task": ""})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let nobody = format!("{TEAMS}/no-such");
    let (status, _) = t.post(&format!("{nobody}/run"), j!({"task": "x"})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let builtin = format!("{TEAMS}/builtin-research");
    for (method, body) in [("PUT", Some(j!({"name": "x"}))), ("DELETE", None)] {
        let (status, _) = call(&t.app, method, &builtin, body.clone()).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let (status, _) = call(&t.app, method, &nobody, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
    }
    let (status, _) = call(&t.app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = t.get(&format!("{TEAMS}/runs/{}", id(&run))).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "its runs went with it");
    t.clean_up().await;
}

#[tokio::test]
async fn the_security_policy_keeps_agents_from_working_together() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let _off = POLICY.write().await;
    let body = j!({"name": format!("t {}", t.tag), "facilitatorProfile": "analyst",
                   "members": [{"role": "a", "profileName": "analyst"}]});
    let council = t.create(COUNCIL_TEMPLATES, "template", body).await;
    let runs = async || -> i64 {
        sqlx::query_scalar(
            "SELECT (SELECT COUNT(*) FROM agents.swarm_runs WHERE task = $1)
                  + (SELECT COUNT(*) FROM agents.council_runs WHERE topic = $1)
                  + (SELECT COUNT(*) FROM agents.team_runs WHERE task = $1)",
        )
        .bind(&t.tag)
        .fetch_one(&t.pool)
        .await
        .unwrap()
    };
    let swarm = j!({"templateId": "code-review", "task": t.tag});
    allow(&t.app, true, false).await;
    let (status, refused) = t.post(SWARMS, swarm.clone()).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    allow(&t.app, false, true).await;
    for (path, body) in [
        (SWARMS.to_string(), swarm),
        (
            COUNCILS.to_string(),
            j!({"templateId": council["id"], "topic": t.tag}),
        ),
        (format!("{TEAMS}/builtin-research/run"), j!({"task": t.tag})),
    ] {
        let (status, refused) = t.post(&path, body).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{path} {refused}");
    }
    assert_eq!(runs().await, 0, "nothing that nobody will execute");
    t.clean_up().await;
}

#[tokio::test]
async fn runs_nobody_executes_any_more_are_failed() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let agent = t.agent("first").await;
    let profile: String = sqlx::query_scalar("SELECT id FROM agents.profiles WHERE name = $1")
        .bind(&agent)
        .fetch_one(&t.pool)
        .await
        .unwrap();
    let name = format!("council {}", t.tag);
    let member = j!({"role": "a", "profileName": agent});
    let council = j!({"name": name, "members": [member], "facilitatorProfile": agent});
    let council = t.create(COUNCIL_TEMPLATES, "template", council).await;
    let swarm = j!({"name": format!("swarm {}", t.tag)});
    let swarm = t.create(SWARM_TEMPLATES, "template", swarm).await;
    let team = j!({"name": format!("team {}", t.tag), "members": [member]});
    let team = t.create(TEAMS, "team", team).await;
    let steps = j!([{"id": "s", "type": "transform", "name": "S", "config": {},
                     "dependsOn": [], "onError": "fail"}]);
    let workflow = j!({"name": format!("workflow {}", t.tag), "steps": steps});
    let workflow = t.create("/api/v1/workflows", "definition", workflow).await;

    // Runs of each kind: one whose server renewed its lease a moment ago, one
    // whose server stopped, one that never got a lease and one that is about
    // to. The times are the database's.
    let cases = [
        ("alive", Some("1 minute"), "1 hour"),
        ("stopped", Some("-1 second"), "1 minute"),
        ("orphan", None, "11 minutes"),
        ("new", None, "1 second"),
    ];
    let mut leased = Vec::new();
    for (case, lease, age) in cases {
        let ms = "(EXTRACT(epoch FROM now() - $1::interval) * 1000)::bigint";
        let row = |kind: &str| format!("{case}-{kind}-{}", t.tag);
        let workflow_run = uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, row("w").as_bytes());
        for (sql, id, parent) in [
            (
                "INSERT INTO agents.delegations
                     (id, profile_id, task, status, token_budget, timeout_ms, started_at)
                 VALUES ($2, $3, 't', 'running', 1, 1, now() - $1::interval)"
                    .to_string(),
                row("delegation"),
                profile.as_str(),
            ),
            (
                format!(
                    "INSERT INTO agents.swarm_runs
                         (id, template_id, template_name, task, strategy, status, created_at)
                     VALUES ($2, $3, 'x', 't', 'parallel', 'running', {ms})"
                ),
                row("swarm"),
                id(&swarm),
            ),
            (
                "INSERT INTO agents.swarm_members
                     (id, swarm_run_id, role, profile_name, status, created_at)
                 VALUES ($2 || $1, $3, 'a', 'x', 'running', 1)"
                    .to_string(),
                row("member"),
                &row("swarm"),
            ),
            (
                format!(
                    "INSERT INTO agents.council_runs
                         (id, template_id, template_name, topic, deliberation_strategy, status,
                          created_at)
                     VALUES ($2, $3, 'x', 't', 'rounds', 'pending', {ms})"
                ),
                row("council"),
                id(&council),
            ),
            (
                format!(
                    "INSERT INTO agents.team_runs (id, team_id, team_name, task, status, created_at)
                     VALUES ($2, $3, 'x', 't', 'running', {ms})"
                ),
                row("team"),
                id(&team),
            ),
            (
                format!(
                    "INSERT INTO workflow.runs (id, workflow_id, workflow_name, status, created_at)
                     VALUES ($2::uuid, $3::uuid, 'x', 'running', {ms})"
                ),
                workflow_run.to_string(),
                id(&workflow),
            ),
        ] {
            sqlx::query(sqlx::AssertSqlSafe(sql))
                .bind(age)
                .bind(&id)
                .bind(parent)
                .execute(&t.pool)
                .await
                .unwrap();
            if let Some(lease) = lease {
                sqlx::query(
                    "INSERT INTO agents.run_leases VALUES ($1, now() + $2::text::interval)",
                )
                .bind(&id)
                .bind(lease)
                .execute(&t.pool)
                .await
                .unwrap();
                leased.push(id);
            }
        }
    }

    // What a run was waiting for ends with it, whatever its own lease says.
    let call_id = format!("call-{}", t.tag);
    sqlx::query(
        "INSERT INTO agents.delegations
             (id, profile_id, task, status, token_budget, timeout_ms, started_at, correlation_id)
         VALUES ($1, $2, 't', 'running', 1, 1, now(), $3)",
    )
    .bind(&call_id)
    .bind(&profile)
    .bind(format!("stopped-swarm-{}", t.tag))
    .execute(&t.pool)
    .await
    .unwrap();

    // A minute later, as far as this test is concerned, a server starts.
    let failed = sy_core::db::runs::fail_abandoned(&t.pool).await.unwrap();
    assert!(failed >= 10, "{failed}");
    let interrupted = sy_core::db::runs::INTERRUPTED;
    let (_, answer) = t
        .get(&format!("/api/v1/agents/delegations/{call_id}"))
        .await;
    let ended = &answer["delegation"];
    assert_eq!(
        (&ended["status"], &ended["error"]),
        (&j!("failed"), &j!(interrupted))
    );
    for (case, _, _) in cases {
        let gone = ["stopped", "orphan"].contains(&case);
        let row = |kind: &str| format!("{case}-{kind}-{}", t.tag);
        let workflow_run = uuid::Uuid::new_v5(&uuid::Uuid::NAMESPACE_OID, row("w").as_bytes());
        for (path, what) in [
            (
                format!("/api/v1/agents/delegations/{}", row("delegation")),
                "delegation",
            ),
            (format!("{SWARMS}/{}", row("swarm")), "run"),
            (format!("{COUNCILS}/runs/{}", row("council")), "run"),
            (format!("{TEAMS}/runs/{}", row("team")), "run"),
            (format!("/api/v1/workflows/runs/{workflow_run}"), "run"),
        ] {
            let (_, answer) = t.get(&path).await;
            let run = &answer[what];
            assert_eq!(run["status"] == "failed", gone, "{path}: {run}");
            assert_eq!(run["completedAt"].is_i64(), gone, "{path}: {run}");
            if gone {
                let told = [&run["error"], &run["decision"]];
                assert!(
                    told.iter()
                        .any(|text| text.as_str().is_some_and(|e| e.contains(interrupted))),
                    "{path}: {run}"
                );
            }
            if let Some(members) = run["members"].as_array() {
                let status = if gone { "failed" } else { "running" };
                assert_eq!(members[0]["status"], status);
                let why = gone.then(|| format!("Error: {interrupted}"));
                assert_eq!(members[0]["result"], j!(why));
            }
        }
    }
    let path = format!("/api/v1/workflows/{}", id(&workflow));
    let (status, _) = call(&t.app, "DELETE", &path, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    sqlx::query("DELETE FROM agents.run_leases WHERE run_id = ANY($1)")
        .bind(&leased)
        .execute(&t.pool)
        .await
        .unwrap();
    for sql in [
        "DELETE FROM agents.swarm_runs WHERE template_id = $1",
        "DELETE FROM agents.council_runs WHERE template_id = $1",
    ] {
        for template in [&swarm, &council] {
            sqlx::query(sql)
                .bind(id(template))
                .execute(&t.pool)
                .await
                .unwrap();
        }
    }
    t.clean_up().await;
}

/// Deletes a template or team while a run of it is being created, and returns
/// the runs to stop.
async fn deleted_during<F>(
    pool: &PgPool,
    new_run: &'static str,
    run: &str,
    of: &str,
    deletion: F,
) -> Vec<String>
where
    F: Future<Output = Result<Option<Vec<String>>, sqlx::Error>> + Send + 'static,
{
    let mut starting = pool.begin().await.unwrap();
    sqlx::query(new_run)
        .bind(run)
        .bind(of)
        .execute(&mut *starting)
        .await
        .unwrap();
    let starter: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *starting)
        .await
        .unwrap();
    let deletion = tokio::spawn(deletion);
    let mut waits = false;
    for _ in 0..600 {
        waits = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid)))",
        )
        .bind(starter)
        .fetch_one(pool)
        .await
        .unwrap();
        if waits {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(waits, "the deletion did not wait for the new run");
    starting.commit().await.unwrap();
    deletion.await.unwrap().unwrap().expect("it was there")
}

#[tokio::test]
async fn a_run_that_starts_during_a_deletion_is_stopped() {
    use sy_core::db::agents;
    let Some(t) = Setup::new().await else {
        return;
    };
    let name = format!("x {}", t.tag);
    let member = j!({"role": "a", "profileName": "x"});
    let swarm = j!({"name": name, "roles": [member]});
    let swarm = t.create(SWARM_TEMPLATES, "template", swarm).await;
    let council = j!({"name": name, "members": [member], "facilitatorProfile": "x"});
    let council = t.create(COUNCIL_TEMPLATES, "template", council).await;
    let team = j!({"name": name, "members": [member]});
    let team = t.create(TEAMS, "team", team).await;

    let run = format!("run-{}", t.tag);
    let (pool, of) = (t.pool.clone(), id(&swarm).to_string());
    let stopped = deleted_during(
        &t.pool,
        "INSERT INTO agents.swarm_runs (id, template_id, template_name, task, strategy)
         VALUES ($1, $2, 'x', 't', 'parallel')",
        &run,
        id(&swarm),
        async move { agents::delete_swarm_template(&pool, &of).await },
    )
    .await;
    assert_eq!(stopped, [run.as_str()]);
    let (pool, of) = (t.pool.clone(), id(&council).to_string());
    let stopped = deleted_during(
        &t.pool,
        "INSERT INTO agents.council_runs
             (id, template_id, template_name, topic, deliberation_strategy)
         VALUES ($1, $2, 'x', 't', 'rounds')",
        &run,
        id(&council),
        async move { agents::delete_council_template(&pool, &of).await },
    )
    .await;
    assert_eq!(stopped, [run.as_str()]);
    let (pool, of) = (t.pool.clone(), id(&team).to_string());
    let stopped = deleted_during(
        &t.pool,
        "INSERT INTO agents.team_runs (id, team_id, team_name, task, created_at)
         VALUES ($1, $2, 'x', 't', 1)",
        &run,
        id(&team),
        async move { agents::delete_team(&pool, &of).await },
    )
    .await;
    assert_eq!(stopped, [run.as_str()]);
}

#[tokio::test]
async fn a_server_stops_a_run_another_one_ended() {
    let Some(t) = Setup::new().await else {
        return;
    };
    let _on = POLICY.read().await;
    allow(&t.app, true, true).await;
    let slow = t.agent("slow").await;
    let roles = j!([{"role": "a", "profileName": slow}]);
    let template = j!({"name": format!("swarm {}", t.tag), "roles": roles});
    let swarm = t.create(SWARM_TEMPLATES, "template", template).await;
    let body = j!({"templateId": swarm["id"], "task": "x"});
    let run = t.create(SWARMS, "run", body).await;
    for _ in 0..600 {
        if t.calls(id(&run)).await == ["running"] {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    // While it works, it holds the lease of the run and of the agent call.
    let leases = async || -> i64 {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM agents.run_leases WHERE expires_at > now() AND run_id IN
                 (SELECT $1 UNION SELECT id FROM agents.delegations WHERE correlation_id = $1)",
        )
        .bind(id(&run))
        .fetch_one(&t.pool)
        .await
        .unwrap()
    };
    for _ in 0..200 {
        if leases().await == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(leases().await, 2);

    // As another server does it: this one learns of it from the lease.
    assert!(
        sy_core::db::agents::cancel_swarm_run(&t.pool, id(&run))
            .await
            .unwrap()
    );
    sy_core::db::runs::drop_lease(&t.pool, id(&run))
        .await
        .unwrap();
    for _ in 0..500 {
        if t.calls(id(&run)).await == ["cancelled"] {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(t.calls(id(&run)).await, ["cancelled"]);
    let run = t.over(&format!("{SWARMS}/{}", id(&run))).await;
    assert_eq!(run["status"], "cancelled");
    assert_eq!(run["members"][0]["status"], "cancelled");
    t.clean_up().await;
}
