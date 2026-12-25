//! Database-backed training tests: what is stored can be exported, read,
//! edited and deployed, and what has no engine says so. Skipped unless
//! `SY_TEST_DATABASE_URL` is set (see `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::call;
use serde_json::{Value, json};
use sqlx::PgPool;
use sy_core::server::build_router;
use uuid::Uuid;

const BASE: &str = "/api/v1/training";

struct Fixture {
    app: Router,
    pool: PgPool,
    admin: String,
}

impl Fixture {
    async fn new() -> Option<Self> {
        let state = common::db_state().await?;
        let pool = state.db().unwrap().clone();
        let admin = common::test_token("admin");
        let app = build_router(state);
        let policy = json!({ "allowTrainingExport": true });
        let (status, answer) = call(
            &app,
            &admin,
            "PATCH",
            "/api/v1/security/policy",
            Some(&policy),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        Some(Self { app, pool, admin })
    }

    /// Call `BASE` + `path`, expect `status`, and return the body.
    async fn expect(
        &self,
        status: StatusCode,
        method: &str,
        path: &str,
        body: Option<Value>,
    ) -> Value {
        let path = format!("{BASE}{path}");
        let (got, answer) = call(&self.app, &self.admin, method, &path, body.as_ref()).await;
        assert_eq!(got, status, "{method} {path}: {answer}");
        answer
    }

    async fn get(&self, path: &str) -> Value {
        self.expect(StatusCode::OK, "GET", path, None).await
    }

    /// Download a file: its `Content-Disposition` and its text.
    async fn file(&self, path: &str, body: Value) -> (String, String) {
        use http_body_util::BodyExt;
        use tower::ServiceExt;
        let request = common::authed_post(&format!("{BASE}{path}"), &self.admin, &body.to_string());
        let response = self.app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let name = response.headers()["content-disposition"]
            .to_str()
            .unwrap()
            .to_string();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (name, String::from_utf8(bytes.to_vec()).unwrap())
    }

    async fn personality(&self, default_model: Option<Value>) -> Uuid {
        let id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO soul.personalities (id, name, default_model, created_at, updated_at, tenant_id)
             VALUES ($1, 'Trainee', $2, 1, 1, 'default')",
        )
        .bind(id.to_string())
        .bind(default_model)
        .execute(&self.pool)
        .await
        .unwrap();
        id
    }

    /// A conversation as old as possible, so that scoring takes it first.
    async fn conversation(&self, personality: Uuid, messages: &[(&str, &str)]) -> String {
        let id = Uuid::now_v7().to_string();
        sqlx::query(
            "INSERT INTO chat.conversations (id, title, personality_id, created_at, updated_at, tenant_id)
             VALUES ($1, 'Talk', $2, 1000, 1000, 'default')",
        )
        .bind(&id)
        .bind(personality.to_string())
        .execute(&self.pool)
        .await
        .unwrap();
        for (n, (role, content)) in messages.iter().enumerate() {
            sqlx::query(
                "INSERT INTO chat.messages (id, conversation_id, role, content, created_at)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(format!("{id}-{n}"))
            .bind(&id)
            .bind(role)
            .bind(content)
            .bind(n as i64)
            .execute(&self.pool)
            .await
            .unwrap();
        }
        id
    }

    /// The scoring test may have got to the conversation first.
    async fn score(&self, conversation: &str, score: f32) {
        sqlx::query(
            "INSERT INTO training.conversation_quality (conversation_id, quality_score)
             VALUES ($1, $2)
             ON CONFLICT (conversation_id) DO UPDATE SET quality_score = $2, scored_at = now()",
        )
        .bind(conversation)
        .bind(score)
        .execute(&self.pool)
        .await
        .unwrap();
    }
}

fn with_id<'a>(rows: &'a Value, key: &str, id: &str) -> &'a Value {
    rows.as_array()
        .unwrap()
        .iter()
        .find(|row| row[key] == id)
        .unwrap_or_else(|| panic!("no {key} {id} in {rows}"))
}

#[tokio::test]
async fn conversations_are_exported_in_each_format() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let personality = Uuid::now_v7();
    let first = t
        .conversation(
            personality,
            &[
                ("user", "Why?"),
                ("assistant", "Because."),
                ("user", "Thanks"),
            ],
        )
        .await;
    t.conversation(personality, &[("user", "Alone")]).await;
    let only = json!([personality.to_string()]);

    let (name, text) = t.file("/export", json!({ "personalityIds": only })).await;
    assert!(
        name.starts_with("attachment; filename=\"training-export-") && name.ends_with(".jsonl\"")
    );
    let lines: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(
        lines,
        [json!({
            "id": first, "personality_id": personality.to_string(),
            "conversations": [
                { "from": "human", "value": "Why?" },
                { "from": "gpt", "value": "Because." },
                { "from": "human", "value": "Thanks" },
            ],
        })]
    );
    let body = json!({ "format": "instruction", "personalityIds": only });
    let (_, text) = t.file("/export", body).await;
    assert_eq!(
        serde_json::from_str::<Value>(text.trim()).unwrap(),
        json!({ "instruction": "Why?", "output": "Because.", "personality_id": personality.to_string() })
    );
    let body = json!({ "format": "raw", "personalityIds": only });
    let (name, text) = t.file("/export", body).await;
    assert!(name.ends_with(".txt\""), "{name}");
    assert_eq!(
        text,
        format!(
            "=== Conversation {first} ===\n[USER]: Why?\n[ASSISTANT]: Because.\n[USER]: Thanks\n\n"
        )
    );
    // Created at 1000 ms.
    let body = json!({ "personalityIds": only, "from": 1001 });
    assert_eq!(t.file("/export", body).await.1, "");
    let body = json!({ "personalityIds": only, "from": 1000, "to": 1000, "limit": 1 });
    assert_eq!(t.file("/export", body).await.1.lines().count(), 1);
    let body = json!({ "format": "parquet" });
    t.expect(StatusCode::BAD_REQUEST, "POST", "/export", Some(body))
        .await;
    assert!(t.get("/stats").await["conversations"].as_i64() >= Some(2));

    // Another tenant's conversations are not exported.
    let elsewhere = Uuid::now_v7();
    let foreign = t
        .conversation(elsewhere, &[("user", "Hi"), ("assistant", "Hello")])
        .await;
    sqlx::query("UPDATE chat.conversations SET tenant_id = $1 WHERE id = $2")
        .bind(elsewhere.to_string())
        .bind(&foreign)
        .execute(&t.pool)
        .await
        .unwrap();
    let body = json!({ "personalityIds": [elsewhere.to_string()] });
    assert_eq!(t.file("/export", body).await.1, "");
}

#[tokio::test]
async fn an_export_reads_past_its_first_page() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let personality = Uuid::now_v7();
    let pair = [("user", "Hi"), ("assistant", "Hello")];
    for _ in 0..201 {
        t.conversation(personality, &pair).await;
    }
    let body = json!({ "personalityIds": [personality.to_string()] });
    let (_, text) = t.file("/export", body.clone()).await;
    let ids: std::collections::HashSet<String> = text
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap()["id"].to_string())
        .collect();
    sqlx::query("DELETE FROM chat.conversations WHERE personality_id = $1")
        .bind(personality.to_string())
        .execute(&t.pool)
        .await
        .unwrap();
    assert_eq!(ids.len(), 201);
}

#[tokio::test]
async fn stored_jobs_are_read_and_deleted() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let id = Uuid::now_v7().to_string();
    sqlx::query(
        "INSERT INTO training.distillation_jobs
           (id, name, teacher_provider, teacher_model, export_format, max_samples,
            personality_ids, output_path, status, samples_generated)
         VALUES ($1, 'Distil', 'anthropic', 'claude', 'sharegpt', 50, NULL, '/out', 'running', 7)",
    )
    .bind(&id)
    .execute(&t.pool)
    .await
    .unwrap();
    let jobs = t.get("/distillation/jobs").await;
    let job = with_id(&jobs["jobs"], "id", &id);
    assert_eq!(job["teacherProvider"], "anthropic");
    assert_eq!(job["maxSamples"], 50);
    assert_eq!(job["samplesGenerated"], 7);
    assert_eq!(job["personalityIds"], json!([]));
    // Unix ms, as the dashboard reads it.
    assert!(job["createdAt"].as_i64().unwrap() > 1_600_000_000_000);
    assert_eq!(job["completedAt"], Value::Null);
    let one = format!("/distillation/jobs/{id}");
    assert_eq!(t.get(&one).await["name"], "Distil");
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "GET", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "DELETE", &one, None).await;

    let parent = Uuid::now_v7().to_string();
    let child = Uuid::now_v7().to_string();
    for (id, parent) in [(&parent, None), (&child, Some(&parent))] {
        sqlx::query(
            "INSERT INTO training.finetune_jobs
               (id, name, base_model, adapter_name, dataset_path, image, status, parent_job_id)
             VALUES ($1, 'Tune', 'llama3', 'mine', '/data', 'trainer', 'complete', $2)",
        )
        .bind(id)
        .bind(parent)
        .execute(&t.pool)
        .await
        .unwrap();
    }
    for (step, loss) in [(200, 0.5), (100, 0.9)] {
        sqlx::query(
            "INSERT INTO training.checkpoints (finetune_job_id, step, path, loss)
             VALUES ($1, $2, '/ckpt', $3)",
        )
        .bind(&parent)
        .bind(step)
        .bind(loss)
        .execute(&t.pool)
        .await
        .unwrap();
    }
    let jobs = t.get("/finetune/jobs").await;
    let job = with_id(&jobs["jobs"], "id", &child);
    assert_eq!(job["baseModel"], "llama3");
    assert_eq!(job["adapterName"], "mine");
    assert_eq!(job["parentJobId"], parent.as_str());
    let checkpoints = t.get(&format!("/finetune/jobs/{parent}/checkpoints")).await;
    assert_eq!(checkpoints[0]["step"], 100);
    assert_eq!(checkpoints[1]["loss"], 0.5);
    // The child still names its parent.
    let one = format!("/finetune/jobs/{parent}");
    t.expect(StatusCode::CONFLICT, "DELETE", &one, None).await;
    let other = format!("/finetune/jobs/{child}");
    t.expect(StatusCode::NO_CONTENT, "DELETE", &other, None)
        .await;
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "DELETE", &one, None).await;

    let search: Uuid = sqlx::query_scalar(
        "INSERT INTO training.hyperparam_searches
           (name, base_config, search_strategy, param_space, status)
         VALUES ('Sweep', '{\"epochs\": 1}', 'grid', '{\"lr\": [1, 2]}', 'running') RETURNING id",
    )
    .fetch_one(&t.pool)
    .await
    .unwrap();
    let one = format!("/hyperparam/searches/{search}");
    let searches = t.get("/hyperparam/searches").await;
    let listed = with_id(&searches, "id", &search.to_string());
    assert_eq!(listed["paramSpace"]["lr"], json!([1, 2]));
    assert_eq!(listed["maxTrials"], 10);
    let cancelled = t.expect(StatusCode::OK, "DELETE", &one, None).await;
    assert_eq!(cancelled["ok"], true);
    assert_eq!(t.get(&one).await["status"], "cancelled");
    t.expect(StatusCode::NOT_FOUND, "DELETE", &one, None).await;
}

#[tokio::test]
async fn pretraining_jobs_take_progress_and_can_be_cancelled() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let id = format!("pt-{}", Uuid::now_v7());
    sqlx::query("INSERT INTO training.pretrain_jobs (id, name, status, created_at) VALUES ($1, 'Base', 'training', 5)")
        .bind(&id)
        .execute(&t.pool)
        .await
        .unwrap();
    let list = t.get("/pretrain/jobs?status=training").await;
    assert_eq!(with_id(&list["items"], "id", &id)["createdAt"], 5);
    assert_eq!(
        list["total"].as_u64().unwrap() as usize,
        list["items"].as_array().unwrap().len()
    );
    let one = format!("/pretrain/jobs/{id}");
    assert!(t.get(&one).await.get("trainingLoss").is_none());
    let progress = Some(json!({ "currentStep": 40, "trainingLoss": 2.5 }));
    let job = t
        .expect(StatusCode::OK, "POST", &format!("{one}/progress"), progress)
        .await;
    assert_eq!(
        (job["currentStep"].as_i64(), job["trainingLoss"].as_f64()),
        (Some(40), Some(2.5))
    );
    assert_eq!(job["status"], "training");
    let progress = Some(json!({ "status": "done" }));
    t.expect(
        StatusCode::BAD_REQUEST,
        "POST",
        &format!("{one}/progress"),
        progress,
    )
    .await;
    let cancel = format!("{one}/cancel");
    let answer = t.expect(StatusCode::OK, "POST", &cancel, None).await;
    assert_eq!(answer["ok"], true);
    let job = t.get(&one).await;
    assert_eq!(job["status"], "cancelled");
    assert!(job["completedAt"].as_i64().unwrap() > 0);
    t.expect(StatusCode::NOT_FOUND, "POST", &cancel, None).await;
    t.expect(StatusCode::OK, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "GET", &one, None).await;
}

#[tokio::test]
async fn experiments_are_edited_and_compared() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let new = json!({ "name": "First", "hyperparameters": { "lr": 0.1, "epochs": 3 } });
    let a = t
        .expect(StatusCode::CREATED, "POST", "/experiments", Some(new))
        .await;
    assert_eq!(a["status"], "draft");
    assert_eq!(a["lossCurve"], json!([]));
    assert!(a["createdAt"].is_string());
    let new = json!({ "name": "Second", "hyperparameters": { "lr": 0.2, "epochs": 3 }, "status": "running" });
    let b = t
        .expect(StatusCode::CREATED, "POST", "/experiments", Some(new))
        .await;
    let (a, b) = (a["id"].as_str().unwrap(), b["id"].as_str().unwrap());
    for refused in [
        json!({}),
        json!({ "name": "x", "status": "paused" }),
        json!({ "name": "x", "finetuneJobId": "nowhere" }),
    ] {
        t.expect(
            StatusCode::BAD_REQUEST,
            "POST",
            "/experiments",
            Some(refused),
        )
        .await;
    }
    let one = format!("/experiments/{a}");
    let patch = Some(json!({ "status": "archived", "notes": "done" }));
    let patched = t.expect(StatusCode::OK, "PATCH", &one, patch).await;
    assert_eq!(patched["notes"], "done");
    assert_eq!(patched["hyperparameters"]["lr"], 0.1);
    let patch = Some(json!({ "status": "paused" }));
    t.expect(StatusCode::BAD_REQUEST, "PATCH", &one, patch)
        .await;
    let archived = t.get("/experiments?status=archived&limit=100").await;
    assert_eq!(with_id(&archived["experiments"], "id", a)["name"], "First");
    assert!(
        archived["experiments"]
            .as_array()
            .unwrap()
            .iter()
            .all(|e| e["status"] == "archived")
    );

    let diff = t.get(&format!("/experiments/diff?idA={a}&idB={b}")).await;
    assert_eq!(
        diff["hyperparamDiffs"],
        json!({ "lr": { "a": 0.1, "b": 0.2 } })
    );
    assert_eq!(diff["metricDiffs"], json!({}));
    let missing = format!("/experiments/diff?idA={a}&idB={}", Uuid::now_v7());
    t.expect(StatusCode::NOT_FOUND, "GET", &missing, None).await;
    let half = format!("/experiments/diff?idA={a}");
    t.expect(StatusCode::BAD_REQUEST, "GET", &half, None).await;
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "GET", &one, None).await;
}

#[tokio::test]
async fn a_deployed_model_becomes_the_default_and_can_be_rolled_back() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let before = json!({ "provider": "anthropic", "model": "claude-opus-5-6" });
    let personality = t.personality(Some(before.clone())).await;
    let default_model = || async {
        sqlx::query_scalar::<_, Value>("SELECT default_model FROM soul.personalities WHERE id = $1")
            .bind(personality.to_string())
            .fetch_one(&t.pool)
            .await
            .unwrap()
    };
    let who = json!({ "personalityId": personality });
    t.expect(
        StatusCode::NOT_FOUND,
        "POST",
        "/deploy/rollback",
        Some(who.clone()),
    )
    .await;

    let body = json!({ "personalityId": personality, "modelName": "mine:7b" });
    let version = t
        .expect(StatusCode::CREATED, "POST", "/deploy", Some(body))
        .await;
    assert_eq!(version["previousModel"], "claude-opus-5-6");
    assert_eq!(version["isActive"], true);
    assert_eq!(
        default_model().await,
        json!({ "provider": "ollama", "model": "mine:7b" })
    );
    let restored = t
        .expect(StatusCode::OK, "POST", "/deploy/rollback", Some(who))
        .await;
    assert_eq!(restored["modelName"], "claude-opus-5-6");
    // The provider comes back too: Ollama does not serve this model.
    assert_eq!(default_model().await, before);

    let versions = t
        .get(&format!("/model-versions?personalityId={personality}"))
        .await;
    let versions = versions["versions"].as_array().unwrap();
    assert_eq!(versions.len(), 2);
    assert_eq!(versions[0]["id"], restored["id"]);
    assert_eq!(versions[1]["isActive"], false);
    assert!(versions[1]["rolledBackAt"].is_string());
    let one = format!("/model-versions/{}", version["id"].as_str().unwrap());
    assert_eq!(t.get(&one).await["modelName"], "mine:7b");

    t.expect(StatusCode::BAD_REQUEST, "GET", "/model-versions", None)
        .await;
    let nobody = json!({ "personalityId": Uuid::now_v7(), "modelName": "m" });
    t.expect(StatusCode::NOT_FOUND, "POST", "/deploy", Some(nobody))
        .await;
    let unknown =
        json!({ "personalityId": personality, "modelName": "m", "experimentId": Uuid::now_v7() });
    t.expect(StatusCode::BAD_REQUEST, "POST", "/deploy", Some(unknown))
        .await;
    // The refused deployment left nothing behind.
    assert_eq!(default_model().await, before);
}

/// The TypeScript gateway recorded the model a version replaced, but not who
/// serves it.
#[tokio::test]
async fn rolling_back_an_old_version_finds_the_provider() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    for (model, provider) in [("claude-opus-5-6", "anthropic"), ("mine:7b", "ollama")] {
        let current = json!({ "provider": "ollama", "model": "mine:8b" });
        let personality = t.personality(Some(current)).await;
        sqlx::query(
            "INSERT INTO training.model_versions (personality_id, model_name, previous_model)
             VALUES ($1, 'mine:8b', $2)",
        )
        .bind(personality)
        .bind(model)
        .execute(&t.pool)
        .await
        .unwrap();
        let who = Some(json!({ "personalityId": personality }));
        t.expect(StatusCode::OK, "POST", "/deploy/rollback", who)
            .await;
        let restored: Value =
            sqlx::query_scalar("SELECT default_model FROM soul.personalities WHERE id = $1")
                .bind(personality.to_string())
                .fetch_one(&t.pool)
                .await
                .unwrap();
        assert_eq!(restored, json!({ "provider": provider, "model": model }));
    }
}

/// A deployment and a rollback at the same time take their turns.
#[tokio::test]
async fn a_rollback_waits_for_a_deployment() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let before = json!({ "provider": "ollama", "model": "old" });
    let personality = t.personality(Some(before)).await;
    let body = json!({ "personalityId": personality, "modelName": "new" });
    t.expect(StatusCode::CREATED, "POST", "/deploy", Some(body))
        .await;

    // A deployment that has got as far as locking the personality.
    let mut deploying = t.pool.begin().await.unwrap();
    sqlx::query("SELECT 1 FROM soul.personalities WHERE id = $1 FOR UPDATE")
        .bind(personality.to_string())
        .execute(&mut *deploying)
        .await
        .unwrap();
    let rollback = {
        let (app, admin) = (t.app.clone(), t.admin.clone());
        let who = json!({ "personalityId": personality });
        tokio::spawn(async move {
            let path = format!("{BASE}/deploy/rollback");
            call(&app, &admin, "POST", &path, Some(&who)).await
        })
    };
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!rollback.is_finished());
    // The rollback must not hold the versions that the deployment needs next.
    sqlx::query("SET LOCAL lock_timeout = '1s'")
        .execute(&mut *deploying)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE training.model_versions SET is_active = is_active WHERE personality_id = $1",
    )
    .bind(personality)
    .execute(&mut *deploying)
    .await
    .unwrap();
    deploying.commit().await.unwrap();
    let (status, version) = rollback.await.unwrap();
    assert_eq!(status, StatusCode::OK, "{version}");
    assert_eq!(version["modelName"], "old");
}

#[tokio::test]
async fn ab_tests_are_evaluated_and_ended() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let personality = Uuid::now_v7();
    let mut tests = Vec::new();
    for name in ["Kept", "Dropped"] {
        let id: Uuid = sqlx::query_scalar(
            "INSERT INTO training.ab_tests
               (personality_id, name, model_a, model_b, traffic_pct_b, min_conversations,
                conversations_a, conversations_b)
             VALUES ($1, $2, 'old', 'new', 50, 3, 2, 1) RETURNING id",
        )
        .bind(personality)
        .bind(name)
        .fetch_one(&t.pool)
        .await
        .unwrap();
        tests.push(id);
    }
    let one = format!("/ab-tests/{}", tests[0]);
    let evaluate = format!("{one}/evaluate");
    let undecided = t.expect(StatusCode::OK, "POST", &evaluate, None).await;
    assert_eq!(undecided["winner"], Value::Null);
    for (model, score) in [("a", 0.25_f32), ("a", 0.75), ("b", 0.75)] {
        sqlx::query(
            "INSERT INTO training.ab_test_assignments
               (ab_test_id, conversation_id, assigned_model, quality_score) VALUES ($1, $2, $3, $4)",
        )
        .bind(tests[0])
        .bind(Uuid::now_v7())
        .bind(model)
        .bind(score)
        .execute(&t.pool)
        .await
        .unwrap();
    }
    let evaluated = t.expect(StatusCode::OK, "POST", &evaluate, None).await;
    assert_eq!(
        evaluated,
        json!({ "winner": "b", "avgQualityA": 0.5, "avgQualityB": 0.75, "totalA": 2, "totalB": 1 })
    );
    assert_eq!(t.get(&one).await["status"], "running");

    let complete = format!("{one}/complete");
    for refused in [json!({}), json!({ "winner": "new" })] {
        t.expect(StatusCode::BAD_REQUEST, "POST", &complete, Some(refused))
            .await;
    }
    let winner = Some(json!({ "winner": "b" }));
    let done = t
        .expect(StatusCode::OK, "POST", &complete, winner.clone())
        .await;
    assert_eq!(
        (&done["status"], &done["winner"]),
        (&json!("completed"), &json!("b"))
    );
    t.expect(StatusCode::NOT_FOUND, "POST", &complete, winner)
        .await;
    let cancel = format!("/ab-tests/{}/cancel", tests[1]);
    let cancelled = t.expect(StatusCode::OK, "POST", &cancel, None).await;
    assert_eq!(cancelled["status"], "cancelled");
    let list = t
        .get(&format!(
            "/ab-tests?personalityId={personality}&status=cancelled"
        ))
        .await;
    assert_eq!(list["tests"].as_array().unwrap().len(), 1);
    assert_eq!(list["tests"][0]["name"], "Dropped");
}

#[tokio::test]
async fn evaluation_data_is_kept_and_summarised() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let personality = Uuid::now_v7();
    let unique = Uuid::now_v7().to_string();
    let samples = json!([{ "prompt": unique }, { "prompt": "2+2", "gold": "4" }]);
    let new = json!({ "name": "Sums", "personalityId": personality, "samples": samples });
    let dataset = t
        .expect(StatusCode::CREATED, "POST", "/judge/datasets", Some(new))
        .await;
    assert_eq!(dataset["sampleCount"], 2);
    assert_eq!(dataset["samples"], samples);
    assert!(dataset["createdAt"].is_i64());
    // The same samples in another order are the same dataset.
    let again = json!({ "name": "Other", "samples": [samples[1], samples[0]] });
    let same = t
        .expect(StatusCode::CREATED, "POST", "/judge/datasets", Some(again))
        .await;
    assert_eq!(same["id"], dataset["id"]);
    // So is what the TypeScript gateway stored: it hashed this text.
    let stored = format!(r#"[{{"prompt":"{unique}"}},{{"prompt":"2+2","gold":"4"}}]"#);
    assert_eq!(
        dataset["contentHash"],
        sy_core::crypto::sha256(stored.as_bytes())
    );
    let empty = Some(json!({ "name": "None", "samples": [] }));
    t.expect(StatusCode::BAD_REQUEST, "POST", "/judge/datasets", empty)
        .await;
    let list = t
        .get(&format!("/judge/datasets?personalityId={personality}"))
        .await;
    assert_eq!(list["datasets"].as_array().unwrap().len(), 1);
    let id = dataset["id"].as_str().unwrap();
    let one = format!("/judge/datasets/{id}");
    assert_eq!(t.get(&one).await["name"], "Sums");

    let run = Uuid::now_v7();
    for (n, groundedness) in [4, 5].into_iter().enumerate() {
        sqlx::query(
            "INSERT INTO training.eval_scores
               (eval_run_id, dataset_id, model_name, sample_index, prompt, response,
                groundedness, coherence, relevance, fluency, harmlessness)
             VALUES ($1, $2, 'llama', $3, 'p', 'r', $4, 3, 3, 3, 5)",
        )
        .bind(run)
        .bind(Uuid::parse_str(id).unwrap())
        .bind(n as i32)
        .bind(groundedness)
        .execute(&t.pool)
        .await
        .unwrap();
    }
    let runs = t.get("/judge/runs").await;
    let summary = with_id(&runs["runs"], "evalRunId", &run.to_string());
    assert_eq!(summary["avgGroundedness"], 4.5);
    assert_eq!(summary["sampleCount"], 2);
    let one_run = format!("/judge/runs/{run}");
    assert_eq!(t.get(&one_run).await["scores"][1]["groundedness"], 5);
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one_run, None)
        .await;
    t.expect(StatusCode::NOT_FOUND, "DELETE", &one_run, None)
        .await;

    let comparison = Uuid::now_v7();
    for (n, winner) in ["a", "a", "b", "tie"].into_iter().enumerate() {
        sqlx::query(
            "INSERT INTO training.pairwise_results
               (comparison_id, dataset_id, model_a, model_b, sample_index, prompt, response_a,
                response_b, winner, reason)
             VALUES ($1, $2, 'old', 'new', $3, 'p', 'x', 'y', $4, 'because')",
        )
        .bind(comparison)
        .bind(Uuid::parse_str(id).unwrap())
        .bind(n as i32)
        .bind(winner)
        .execute(&t.pool)
        .await
        .unwrap();
    }
    let comparisons = t.get("/judge/comparisons").await;
    let summary = with_id(
        &comparisons["comparisons"],
        "comparisonId",
        &comparison.to_string(),
    );
    assert_eq!(
        (
            &summary["winsA"],
            &summary["ties"],
            &summary["winRateA"],
            &summary["winRateB"]
        ),
        (&json!(2), &json!(1), &json!(0.5), &json!(0.25))
    );
    let results = t.get(&format!("/judge/comparisons/{comparison}")).await;
    assert_eq!(results["results"][3]["winner"], "tie");
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "GET", &one, None).await;
}

#[tokio::test]
async fn preference_pairs_are_collected_and_exported() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let personality = Uuid::now_v7();
    let new = json!({
        "prompt": "Q", "chosen": "good", "rejected": "bad", "source": "annotation",
        "personalityId": personality, "metadata": { "by": "hand" },
    });
    let pair = t
        .expect(StatusCode::CREATED, "POST", "/preferences", Some(new))
        .await;
    assert_eq!(pair["metadata"]["by"], "hand");
    let rating = json!({
        "prompt": "Q2", "responseA": "one", "responseB": "two", "winner": "b",
        "personalityId": personality, "annotatorId": "me",
    });
    let rated = t
        .expect(
            StatusCode::CREATED,
            "POST",
            "/side-by-side/rate",
            Some(rating),
        )
        .await;
    assert_eq!(
        (&rated["chosen"], &rated["rejected"], &rated["source"]),
        (&json!("two"), &json!("one"), &json!("comparison"))
    );
    for (path, refused) in [
        (
            "/preferences",
            json!({ "prompt": "Q", "chosen": "a", "source": "annotation" }),
        ),
        (
            "/preferences",
            json!({ "prompt": "Q", "chosen": "a", "rejected": "b", "source": "guess" }),
        ),
        (
            "/side-by-side/rate",
            json!({ "prompt": "Q", "responseA": "a", "responseB": "b", "winner": "tie" }),
        ),
    ] {
        t.expect(StatusCode::BAD_REQUEST, "POST", path, Some(refused))
            .await;
    }
    let list = t
        .get(&format!(
            "/preferences?personalityId={personality}&limit=1&offset=1"
        ))
        .await;
    assert_eq!(list["pairs"].as_array().unwrap().len(), 1);
    assert_eq!(list["pairs"][0]["prompt"], "Q");
    let (name, text) = t
        .file(
            "/preferences/export",
            json!({ "personalityId": personality }),
        )
        .await;
    assert!(
        name.starts_with("attachment; filename=\"dpo-export-"),
        "{name}"
    );
    let lines: Vec<Value> = text
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(
        lines,
        [
            json!({ "prompt": "Q", "chosen": "good", "rejected": "bad" }),
            json!({ "prompt": "Q2", "chosen": "two", "rejected": "one" }),
        ]
    );
    let filter = json!({ "personalityId": personality, "source": "comparison" });
    assert_eq!(
        t.file("/preferences/export", filter)
            .await
            .1
            .lines()
            .count(),
        1
    );
    let one = format!("/preferences/{}", pair["id"].as_str().unwrap());
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "DELETE", &one, None).await;
}

#[tokio::test]
async fn curated_datasets_are_previewed_and_managed() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let personality = Uuid::now_v7();
    let long = "x".repeat(400);
    let good = t
        .conversation(personality, &[("user", &long), ("assistant", &long)])
        .await;
    let poor = t.conversation(personality, &[("user", "short talk")]).await;
    t.score(&good, 0.9).await;
    t.score(&poor, 0.1).await;
    let preview = |rules: Value| {
        let mut rules = rules;
        rules["personalityIds"] = json!([personality.to_string()]);
        t.expect(
            StatusCode::OK,
            "POST",
            "/curated-datasets/preview",
            Some(rules),
        )
    };
    assert_eq!(
        preview(json!({})).await,
        json!({ "sampleCount": 2, "totalTokens": 202 })
    );
    for (rules, tokens) in [
        (json!({ "qualityThreshold": 0.5 }), 200),
        (json!({ "minTokens": 100 }), 200),
        (json!({ "maxTokens": 100 }), 2),
        // The best scored one is taken first.
        (json!({ "maxSamples": 1 }), 200),
    ] {
        assert_eq!(
            preview(rules).await,
            json!({ "sampleCount": 1, "totalTokens": tokens })
        );
    }
    assert_eq!(
        preview(json!({ "fromTs": "2020-01-01T00:00:00Z" })).await["sampleCount"],
        0
    );
    let rules = Some(json!({ "excludeToolErrors": true }));
    t.expect(
        StatusCode::NOT_IMPLEMENTED,
        "POST",
        "/curated-datasets/preview",
        rules,
    )
    .await;

    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO training.curated_datasets (name, dataset_hash, sample_count, total_tokens, status, path)
         VALUES ('Best', 'h', 3, 900, 'committed', '/data/best.jsonl') RETURNING id",
    )
    .fetch_one(&t.pool)
    .await
    .unwrap();
    let list = t.get("/curated-datasets?status=committed&limit=100").await;
    assert_eq!(
        with_id(&list["datasets"], "id", &id.to_string())["totalTokens"],
        900
    );
    let job: Uuid = sqlx::query_scalar(
        "INSERT INTO training.dataset_refresh_jobs (name, target_dataset_id, curation_rules)
         VALUES ('Nightly', $1, '{\"minTokens\": 5}') RETURNING id",
    )
    .bind(id)
    .fetch_one(&t.pool)
    .await
    .unwrap();
    let one = format!("/curated-datasets/{id}");
    assert_eq!(t.get(&one).await["name"], "Best");
    // The refresh job still targets it.
    t.expect(StatusCode::CONFLICT, "DELETE", &one, None).await;
    let jobs = t.get("/dataset-refresh/jobs").await;
    let listed = with_id(&jobs, "id", &job.to_string());
    assert_eq!(listed["targetDatasetId"], id.to_string());
    assert_eq!(listed["curationRules"]["minTokens"], 5);
    let job = format!("/dataset-refresh/jobs/{job}");
    t.expect(StatusCode::OK, "DELETE", &job, None).await;
    t.expect(StatusCode::NOT_FOUND, "DELETE", &job, None).await;
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "GET", &one, None).await;
}

#[tokio::test]
async fn conversations_are_scored_and_their_drift_measured() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let personality = Uuid::now_v7();
    let baseline = Some(json!({ "personalityId": personality }));
    // Nothing scored yet, so there is no normal quality to record.
    t.expect(
        StatusCode::CONFLICT,
        "POST",
        "/drift/baselines",
        baseline.clone(),
    )
    .await;
    let fine = t
        .conversation(
            personality,
            &[("user", "Thanks!"), ("assistant", "no, wait")],
        )
        .await;
    let corrected = t
        .conversation(
            personality,
            &[("user", "That's WRONG, try again"), ("user", "Incorrect")],
        )
        .await;
    let sad = t.conversation(personality, &[("user", "hm")]).await;
    sqlx::query("UPDATE chat.messages SET injection_score = 0.9 WHERE conversation_id = $1")
        .bind(&sad)
        .execute(&t.pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO analytics.turn_sentiments (conversation_id, message_id, sentiment, score)
         VALUES ($1, $1, 'negative', 0.1)",
    )
    .bind(&sad)
    .execute(&t.pool)
    .await
    .unwrap();
    // At most 200 a call, oldest first: other tests' conversations may be ahead.
    loop {
        let scored = t
            .expect(StatusCode::OK, "POST", "/quality/score", None)
            .await;
        if scored["scored"].as_i64().unwrap() < 200 {
            break;
        }
    }
    let quality = |id: String| {
        let pool = t.pool.clone();
        async move {
            sqlx::query_scalar::<_, f32>(
                "SELECT quality_score FROM training.conversation_quality WHERE conversation_id = $1",
            )
            .bind(id)
            .fetch_one(&pool)
            .await
            .unwrap()
        }
    };
    assert_eq!(quality(fine).await, 0.5);
    // One penalty for each message that corrects, not for each phrase.
    assert!((quality(corrected.clone()).await - 0.2).abs() < 1e-6);
    // 0.1 * (0.9 - 0.5) for the injection, 0.1 * (0.4 - 0.1) for the mood.
    assert!((quality(sad).await - 0.43).abs() < 1e-6);
    let list = t.get("/quality?limit=1000").await;
    let rows = list["conversations"].as_array().unwrap();
    assert!(rows.is_sorted_by_key(|r| r["qualityScore"].as_f64().unwrap()));
    let row = with_id(&list["conversations"], "conversationId", &corrected);
    assert_eq!(row["signalSource"], "auto");

    let baseline = t
        .expect(StatusCode::CREATED, "POST", "/drift/baselines", baseline)
        .await;
    assert_eq!(baseline["sampleCount"], 3);
    assert_eq!(baseline["threshold"], 0.15);
    let id = baseline["id"].as_str().unwrap();
    let baselines = t.get("/drift/baselines").await;
    assert_eq!(
        with_id(&baselines, "id", id)["personalityId"],
        personality.to_string()
    );
    let snapshots = format!("/drift/baselines/{id}/snapshots");
    for n in 0..5 {
        let conversation = t.conversation(personality, &[]).await;
        t.score(&conversation, 1.0).await;
        if n == 3 {
            // Four are too few to compare.
            t.expect(StatusCode::OK, "POST", "/drift/check", None).await;
            assert_eq!(t.get(&snapshots).await, json!([]));
        }
    }
    let check = t.expect(StatusCode::OK, "POST", "/drift/check", None).await;
    let snapshot = with_id(&check["snapshots"], "baselineId", id);
    assert_eq!(snapshot["sampleCount"], 5);
    assert_eq!(snapshot["currentMean"], 1.0);
    assert_eq!(snapshot["alertTriggered"], true);
    let expected = (1.0 - baseline["baselineMean"].as_f64().unwrap())
        / baseline["baselineStddev"].as_f64().unwrap();
    assert!((snapshot["driftMagnitude"].as_f64().unwrap() - expected).abs() < 1e-9);
    assert_eq!(t.get(&snapshots).await[0]["id"], snapshot["id"]);
}

#[tokio::test]
async fn computer_use_episodes_are_recorded_and_summarised() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let skill = format!("skill-{}", Uuid::now_v7());
    let mut ids = Vec::new();
    for (reward, done) in [(1.0, true), (0.5, false)] {
        let episode = json!({
            "sessionId": "s1", "skillName": skill, "actionType": "click",
            "actionTarget": "#go", "stateEncoding": { "url": "x" }, "reward": reward, "done": done,
        });
        let episode = t
            .expect(
                StatusCode::CREATED,
                "POST",
                "/computer-use/episodes",
                Some(episode),
            )
            .await;
        assert_eq!(episode["actionTarget"], "#go");
        ids.push(episode["id"].as_str().unwrap().to_string());
    }
    let refused = Some(json!({ "sessionId": "s1", "skillName": skill }));
    t.expect(
        StatusCode::BAD_REQUEST,
        "POST",
        "/computer-use/episodes",
        refused,
    )
    .await;
    let list = t
        .get(&format!(
            "/computer-use/episodes?skillName={skill}&sessionId=s1&limit=1"
        ))
        .await;
    assert_eq!(list["episodes"].as_array().unwrap().len(), 1);
    let stats = t.get("/computer-use/stats").await;
    let of_skill = with_id(&stats["skillBreakdown"], "skillName", &skill);
    assert_eq!(
        (
            &of_skill["episodeCount"],
            &of_skill["successRate"],
            &of_skill["avgReward"]
        ),
        (&json!(2), &json!(0.5), &json!(0.75))
    );
    assert!(stats["totals"]["totalEpisodes"].as_i64() >= Some(2));
    assert!(stats["totals"]["avgReward"].is_f64());
    let (name, text) = t.file("/export", json!({ "format": "computer_use" })).await;
    assert!(name.contains("computer-use-export-"), "{name}");
    let line = text
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).unwrap())
        .find(|l| l["id"] == ids[0].as_str())
        .unwrap();
    assert_eq!(
        line["action"],
        json!({ "type": "click", "target": "#go", "value": "" })
    );
    assert_eq!(line["done"], true);
    let one = format!("/computer-use/episodes/{}", ids[0]);
    t.expect(StatusCode::NO_CONTENT, "DELETE", &one, None).await;
    t.expect(StatusCode::NOT_FOUND, "DELETE", &one, None).await;
}

#[tokio::test]
async fn approvals_are_decided_once_and_lineage_is_read() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let run = Uuid::now_v7().to_string();
    for id in ["yes", "no"] {
        sqlx::query(
            "INSERT INTO training.approval_requests (id, workflow_run_id, step_id, report, expires_at)
             VALUES ($1 || '-' || $2, $1, 'gate', '{\"score\": 1}', now() + interval '1 day')",
        )
        .bind(&run)
        .bind(id)
        .execute(&t.pool)
        .await
        .unwrap();
    }
    let pending = format!("/approvals?status=pending&runId={run}");
    let requests = t.get(&pending).await;
    assert_eq!(requests["requests"].as_array().unwrap().len(), 2);
    assert_eq!(requests["requests"][0]["report"]["score"], 1);
    let approve = format!("/approvals/{run}-yes/approve");
    let reason = Some(json!({ "reason": "fine", "reviewedBy": "someone else" }));
    let answer = t
        .expect(StatusCode::OK, "POST", &approve, reason.clone())
        .await;
    assert_eq!(answer, json!({ "approved": true }));
    let request = t.get(&format!("/approvals/{run}-yes")).await;
    assert_eq!(request["status"], "approved");
    assert_eq!(request["decisionReason"], "fine");
    // The signed-in user decided, whatever the body says.
    assert_eq!(request["decidedBy"], "test-user-1");
    let reject = format!("/approvals/{run}-no/reject");
    let answer = t.expect(StatusCode::OK, "POST", &reject, None).await;
    assert_eq!(answer, json!({ "rejected": true }));
    t.expect(StatusCode::NOT_FOUND, "POST", &approve, reason)
        .await;
    assert_eq!(t.get(&pending).await["requests"], json!([]));

    sqlx::query(
        "INSERT INTO training.pipeline_lineage
           (id, workflow_run_id, workflow_id, dataset_id, dataset_path, dataset_sample_count,
            dataset_snapshotted_at)
         VALUES ($1, $1, 'wf', 'd1', '/data', 12, to_timestamp(5))",
    )
    .bind(&run)
    .execute(&t.pool)
    .await
    .unwrap();
    let lineage = t.get(&format!("/lineage/{run}")).await;
    assert_eq!(lineage["dataset"]["sampleCount"], 12);
    assert_eq!(lineage["dataset"]["snapshotAt"], 5000);
    assert_eq!(lineage["trainingJob"], Value::Null);
    let records = t.get("/lineage").await;
    assert_eq!(
        with_id(&records["records"], "workflowRunId", &run),
        &lineage
    );
    t.expect(StatusCode::NOT_FOUND, "GET", "/lineage/nowhere", None)
        .await;
}

#[tokio::test]
async fn online_updates_are_read() {
    let Some(t) = Fixture::new().await else {
        return;
    };
    let id: Uuid = sqlx::query_scalar(
        "INSERT INTO training.online_update_jobs (personality_id, adapter_name, conversation_ids)
         VALUES ($1, 'live', ARRAY['c1', 'c2']) RETURNING id",
    )
    .bind(Uuid::now_v7())
    .fetch_one(&t.pool)
    .await
    .unwrap();
    let jobs = t.get("/online-updates").await;
    let job = with_id(&jobs, "id", &id.to_string());
    assert_eq!(job["conversationIds"], json!(["c1", "c2"]));
    assert_eq!(&t.get(&format!("/online-updates/{id}")).await, job);
}

/// What needs an engine this server does not have, whoever asks.
#[tokio::test]
async fn what_needs_an_engine_answers_501() {
    let app = common::test_app();
    let admin = common::test_token("admin");
    let id = Uuid::now_v7();
    for (method, path) in [
        ("GET", "/stream".to_string()),
        ("POST", "/distillation/jobs".into()),
        ("POST", "/distillation/jobs/1/run".into()),
        ("POST", "/finetune/jobs".into()),
        ("GET", "/finetune/jobs/1/logs".into()),
        ("POST", "/finetune/jobs/1/register".into()),
        ("POST", "/finetune/jobs/1/resume".into()),
        ("POST", "/hyperparam/searches".into()),
        ("POST", format!("/hyperparam/searches/{id}/start")),
        ("POST", "/pretrain/jobs".into()),
        ("GET", "/pretrain/corpus".into()),
        ("POST", "/pretrain/corpus/validate".into()),
        ("GET", "/pretrain/corpus/stats".into()),
        ("POST", "/judge/pointwise".into()),
        ("POST", "/judge/pairwise".into()),
        ("POST", "/judge/auto-eval".into()),
        ("POST", "/ab-tests".into()),
        ("POST", "/curated-datasets".into()),
        ("POST", "/preference-pairs/export-file".into()),
        ("POST", "/dataset-refresh/jobs".into()),
        ("POST", format!("/dataset-refresh/jobs/{id}/run")),
        ("POST", "/online-updates".into()),
    ] {
        let body = (method == "POST").then(|| json!({}));
        let path = format!("{BASE}{path}");
        let (status, answer) = call(&app, &admin, method, &path, body.as_ref()).await;
        assert_eq!(
            status,
            StatusCode::NOT_IMPLEMENTED,
            "{method} {path}: {answer}"
        );
        let message = answer["message"].as_str().unwrap();
        assert!(message.contains("This server"), "{path}: {message}");
    }
}
