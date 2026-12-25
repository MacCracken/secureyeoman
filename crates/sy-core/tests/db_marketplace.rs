//! Database-backed marketplace tests: NULL JSON columns, the community status
//! derived from synced rows, community personalities read from what the sync
//! stored and installed into the soul, the git-fetch policy gate, the catalog's
//! filters and pages, installs per personality, and the community sync from
//! real git repositories. Skipped unless `SY_TEST_DATABASE_URL` is set (see
//! `common::db_state`).

#[allow(dead_code)]
mod common;

use axum::Router;
use axum::http::StatusCode;
use common::{authed_request as req, json, send};
use serde_json::Value;
use sy_core::server::build_router;

async fn call(
    app: &Router,
    token: &str,
    method: &str,
    path: &str,
    body: Option<&str>,
) -> (StatusCode, Value) {
    let (status, bytes) = send(app.clone(), req(method, path, token, body)).await;
    let value = if bytes.is_empty() {
        Value::Null
    } else {
        json(&bytes)
    };
    (status, value)
}

/// The tests that write community rows take turns: a sync removes the ones the
/// repository does not have.
static COMMUNITY: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

const PERSONALITY_MD: &str = "---\nname: Ares\ndescription: God of war\ntraits: [bold]\nsex: male\n---\nYou are Ares.\n\n- **humor**: dry\n";

#[tokio::test]
async fn community_content_reads_from_the_synced_rows() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = COMMUNITY.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");

    let tag = uuid::Uuid::now_v7();
    let (skill, persona) = (format!("skill-{tag}"), format!("persona-{tag}"));
    let far_future = 32_503_680_000_000_i64; // year 3000: the newest community row
    sqlx::query(
        "INSERT INTO marketplace.skills (id, name, source, category, tags, tools, published_at, updated_at)
         VALUES ($1, $1, 'community', 'general', NULL, NULL, 1, 2)",
    )
    .bind(&skill)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO marketplace.skills (id, name, description, author, version, source, category, instructions, published_at, updated_at)
         VALUES ($1, 'Ares', 'God of war', 'olympus', '2.0.0', 'community', 'personality:antagonist', $2, 1, $3)",
    )
    .bind(&persona)
    .bind(PERSONALITY_MD)
    .bind(far_future)
    .execute(&pool)
    .await
    .unwrap();

    // NULL tags/tools read as empty lists.
    let (status, got) = call(
        &app,
        &admin,
        "GET",
        &format!("/api/v1/marketplace/skills/{skill}"),
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{got}");
    assert_eq!(got["tags"], serde_json::json!([]));
    assert_eq!(got["tools"], serde_json::json!([]));

    // Status: community skills (not personalities), last synced = newest row.
    let (status, community) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/marketplace/community/status",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert!(community["skillCount"].as_i64().unwrap() >= 1);
    assert_eq!(community["lastSyncedAt"], far_future);
    assert!(community["communityRepoPath"].is_string());

    // Personalities in the dashboard's shape; `filename` names the row.
    let (status, list) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/marketplace/community/personalities",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let ares = list["personalities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p["filename"] == persona.as_str())
        .expect("synced personality listed")
        .clone();
    assert_eq!(ares["category"], "antagonist");
    assert_eq!(ares["systemPrompt"], "You are Ares.\n\n- **humor**: dry");
    assert_eq!(
        ares["traits"],
        serde_json::json!({ "humor": "dry", "bold": "bold" })
    );
    assert_eq!(ares["sex"], "male");
    assert_eq!(ares["version"], "2.0.0");

    // Install creates a soul personality from it.
    let body = serde_json::json!({ "filename": persona }).to_string();
    let (status, installed) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/marketplace/community/personalities/install",
        Some(&body),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{installed}");
    let personality = &installed["personality"];
    assert_eq!(personality["name"], "Ares");
    assert_eq!(
        personality["description"],
        "[community:antagonist] God of war"
    );
    assert_eq!(personality["sex"], "male");
    let personality_id = personality["id"].as_str().unwrap().to_string();
    for (bad, want) in [
        ("{}", StatusCode::BAD_REQUEST),
        (
            r#"{"filename":"no-such-personality"}"#,
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, _) = call(
            &app,
            &admin,
            "POST",
            "/api/v1/marketplace/community/personalities/install",
            Some(bad),
        )
        .await;
        assert_eq!(status, want, "{bad}");
    }
    let (status, _) = call(
        &app,
        &admin,
        "GET",
        "/api/v1/marketplace/community/personalities/avatar/ares.svg",
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // An empty repository is none: the configured one is taken, here one the
    // server refuses before it runs git.
    // SAFETY: only this test binary's own code reads the environment, through
    // std, which locks it.
    unsafe { std::env::set_var("COMMUNITY_GIT_URL", "ssh://example.invalid/repo") };
    let (status, refused) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/marketplace/community/sync",
        Some(r#"{"repoUrl":""}"#),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{refused}");
    unsafe { std::env::remove_var("COMMUNITY_GIT_URL") };

    // A caller-chosen repository needs the security policy's consent.
    let (status, denied) = call(
        &app,
        &admin,
        "POST",
        "/api/v1/marketplace/community/sync",
        Some(r#"{"repoUrl":"file:///etc"}"#),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN, "{denied}");
    // With the policy on, a local repository is still the admins' alone
    // (refused before any git command runs).
    let saved: Option<String> =
        sqlx::query_scalar("SELECT value FROM security.policy WHERE key = 'security_policy'")
            .fetch_optional(&pool)
            .await
            .unwrap();
    sqlx::query(
        "INSERT INTO security.policy (key, value, updated_at)
         VALUES ('security_policy', '{\"allowCommunityGitFetch\":true}', 1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
    )
    .execute(&pool)
    .await
    .unwrap();
    let operator = common::test_token("operator");
    let (status, local) = call(
        &app,
        &operator,
        "POST",
        "/api/v1/marketplace/community/sync",
        Some(r#"{"repoUrl":"file:///etc"}"#),
    )
    .await;
    match saved {
        Some(value) => {
            sqlx::query("UPDATE security.policy SET value = $1 WHERE key = 'security_policy'")
                .bind(value)
                .execute(&pool)
                .await
                .unwrap()
        }
        None => sqlx::query("DELETE FROM security.policy WHERE key = 'security_policy'")
            .execute(&pool)
            .await
            .unwrap(),
    };
    assert_eq!(status, StatusCode::FORBIDDEN, "{local}");
    assert!(
        local["error"].as_str().unwrap().contains("Only admins"),
        "{local}"
    );

    sqlx::query("DELETE FROM soul.personalities WHERE id = $1")
        .bind(&personality_id)
        .execute(&pool)
        .await
        .unwrap();
    sqlx::query("DELETE FROM marketplace.skills WHERE id = ANY($1)")
        .bind(vec![skill, persona])
        .execute(&pool)
        .await
        .unwrap();
}

/// Adds a catalog item called `{name}-{tag}`, which is also its id.
async fn add_item(pool: &sqlx::PgPool, tag: &str, name: &str, source: &str, category: &str) {
    sqlx::query(
        "INSERT INTO marketplace.skills
             (id, name, description, source, category, tags, instructions, tools,
              trigger_patterns, use_when, routing, autonomy_level, mcp_tools_allowed,
              published_at, updated_at)
         VALUES ($1, $1, $2, $3, $4, $5, 'Do it.', '[{\"name\":\"fetch\"}]',
                 '[\"when asked\"]', 'often', 'explicit', 'L3', '[\"web\"]', 1, 1)",
    )
    .bind(format!("{name}-{tag}"))
    .bind(format!("About {tag}, 100% sure_"))
    .bind(source)
    .bind(category)
    .bind(serde_json::json!([format!("tag{tag}")]))
    .execute(pool)
    .await
    .unwrap();
}

async fn remove_items(pool: &sqlx::PgPool, tag: &str) {
    for sql in [
        "DELETE FROM marketplace.skills WHERE name LIKE '%' || $1",
        "DELETE FROM brain.skills WHERE name LIKE '%' || $1",
        "DELETE FROM soul.personalities WHERE name LIKE '%' || $1",
    ] {
        sqlx::query(sql).bind(tag).execute(pool).await.unwrap();
    }
}

fn names(answer: &Value) -> Vec<&str> {
    let mut names: Vec<_> = answer["skills"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| s["name"].as_str().unwrap())
        .collect();
    names.sort_unstable();
    names
}

#[tokio::test]
async fn the_catalog_is_searched_filtered_and_paged_by_the_server() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = COMMUNITY.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().simple().to_string();
    for (name, source, category) in [
        ("own", "builtin", "general"),
        ("shared", "published", "security"),
        ("theirs", "community", "general"),
        ("dark", "community", "theme"),
        ("ares", "community", "personality:gods"),
    ] {
        add_item(&pool, &tag, name, source, category).await;
    }
    let named = |name: &str| format!("{name}-{tag}");
    let list = |query: String| {
        let (app, admin) = (app.clone(), admin.clone());
        async move {
            let path = format!("/api/v1/marketplace{query}");
            let (status, answer) = call(&app, &admin, "GET", &path, None).await;
            assert_eq!(status, StatusCode::OK, "{path} {answer}");
            answer
        }
    };

    // Name, description and tags, in any case; both paths answer alike.
    for (path, query) in [
        ("", tag.to_uppercase()),
        ("/skills", tag.clone()),
        ("", format!("tag{tag}")),
        ("", format!("about {tag}")),
    ] {
        let found = list(format!("{path}?query={}", query.replace(' ', "%20"))).await;
        assert_eq!(found["total"], 5, "{path} {query}");
        assert_eq!(found["skills"].as_array().unwrap().len(), 5);
    }
    // `%` and `_` are characters, not wildcards.
    assert_eq!(
        list(format!("?query={tag},%20100%25%20sure_")).await["total"],
        5
    );
    assert_eq!(list(format!("?query={tag}%25sure")).await["total"], 0);
    assert_eq!(
        list(format!("?query={tag},%20100%25%20sur__")).await["total"],
        0
    );

    // The total is of all matches; the pages do not overlap.
    let first = list(format!("?query={tag}&limit=2")).await;
    let second = list(format!("?query={tag}&limit=2&offset=2")).await;
    assert_eq!((&first["total"], &second["total"]), (&5.into(), &5.into()));
    assert_eq!(names(&first).len(), 2);
    assert!(names(&first).iter().all(|n| !names(&second).contains(n)));

    // The dashboard's lists.
    let theirs = list(format!("?query={tag}&source=community")).await;
    assert_eq!(names(&theirs), [named("theirs")], "skills, not themes");
    assert_eq!(theirs["skills"][0]["origin"], "community");
    let ours = list(format!("?query={tag}&origin=marketplace")).await;
    assert_eq!(names(&ours), [named("own"), named("shared")]);
    assert_eq!(ours["skills"][0]["origin"], "marketplace");
    let themes = list(format!("?query={tag}&source=community&category=theme")).await;
    assert_eq!(names(&themes), [named("dark")]);
    let gods = list(format!(
        "?query={tag}&source=community&category=personality"
    ))
    .await;
    assert_eq!(names(&gods), [named("ares")]);
    let secure = list(format!("?query={tag}&category=security")).await;
    assert_eq!(names(&secure), [named("shared")]);
    let all = list(format!("?query={tag}&category=&source=&origin=")).await;
    assert_eq!(all["total"], 5, "an empty filter is none");

    // `installed` filters by what the same answer says.
    for (skill, source, personality) in [
        ("own", "marketplace", Some("ann")),
        ("theirs", "community", None),
        // Not made from the catalog's item of that name.
        ("shared", "user", Some("ann")),
    ] {
        sqlx::query(
            "INSERT INTO brain.skills (id, name, source, personality_id, created_at, updated_at)
             VALUES ($1, $1, $2, $3, 0, 0)",
        )
        .bind(named(skill))
        .bind(source)
        .bind(personality)
        .execute(&pool)
        .await
        .unwrap();
    }
    sqlx::query("UPDATE marketplace.skills SET installed = true WHERE name = ANY($1)")
        .bind([named("own"), named("theirs"), named("dark")])
        .execute(&pool)
        .await
        .unwrap();
    for (who, installed) in [
        ("", vec!["dark", "own", "theirs"]),
        ("&personalityId=ann", vec!["dark", "own"]),
        ("&personalityId=bob", vec!["dark"]),
        ("&personalityId=", vec!["dark", "theirs"]),
    ] {
        let installed: Vec<String> = installed.into_iter().map(named).collect();
        let yes = list(format!("?query={tag}{who}&installed=true")).await;
        assert_eq!(names(&yes), installed, "{who}");
        assert_eq!(yes["total"], installed.len(), "{who}");
        let no = list(format!("?query={tag}{who}&installed=false")).await;
        assert_eq!(no["total"], 5 - installed.len(), "{who}");
        for (answer, want) in [(&yes, true), (&no, false)] {
            for item in answer["skills"].as_array().unwrap() {
                assert_eq!(item["installed"], want, "{who} {item}");
            }
        }
    }

    remove_items(&pool, &tag).await;
}

#[tokio::test]
async fn installing_gives_the_personality_the_skill() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = COMMUNITY.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().simple().to_string();
    add_item(&pool, &tag, "skill", "published", "general").await;
    add_item(&pool, &tag, "dark", "community", "theme").await;
    let post = |path: String, body: Value| {
        let (app, admin) = (app.clone(), admin.clone());
        async move { call(&app, &admin, "POST", &path, Some(&body.to_string())).await }
    };
    let mut owners = Vec::new();
    for name in ["ann", "bob"] {
        let body = serde_json::json!({ "name": format!("{name}-{tag}") });
        let (_, made) = post("/api/v1/soul/personalities".into(), body).await;
        owners.push(made["personality"]["id"].as_str().unwrap().to_string());
    }
    let (ann, bob) = (owners[0].as_str(), owners[1].as_str());
    let skill = format!("/api/v1/marketplace/skill-{tag}");
    let held = || async {
        sqlx::query_as::<_, (Option<String>, String)>(
            "SELECT personality_id, source FROM brain.skills WHERE name = $1
             ORDER BY personality_id NULLS FIRST",
        )
        .bind(format!("skill-{tag}"))
        .fetch_all(&pool)
        .await
        .unwrap()
    };
    let state_for = |who: String| {
        let (app, admin, tag) = (app.clone(), admin.clone(), tag.clone());
        async move {
            let path = format!("/api/v1/marketplace?query=skill-{tag}{who}");
            let (_, list) = call(&app, &admin, "GET", &path, None).await;
            let item = &list["skills"][0];
            (
                item["installed"].as_bool().unwrap(),
                item["installedGlobally"].as_bool().unwrap(),
            )
        }
    };

    // For one personality: a brain skill of hers, with the item's content.
    let body = serde_json::json!({ "personalityId": ann });
    for _ in 0..2 {
        let (status, answer) = post(format!("{skill}/install"), body.clone()).await;
        assert_eq!(status, StatusCode::OK, "{answer}");
        assert_eq!(answer["message"], "Skill installed");
    }
    let marketplace = "marketplace".to_string();
    assert_eq!(held().await, [(Some(ann.to_string()), marketplace.clone())]);
    let (_, skills) = call(&app, &admin, "GET", "/api/v1/soul/skills?limit=200", None).await;
    let copy = skills["skills"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["name"] == format!("skill-{tag}"))
        .expect("the soul's skills list has it");
    assert_eq!(copy["instructions"], "Do it.");
    assert_eq!(copy["enabled"], true);
    assert_eq!(copy["triggerPatterns"], serde_json::json!(["when asked"]));
    assert_eq!(copy["autonomyLevel"], "L3");
    assert_eq!(copy["routing"], "explicit");
    let copy_id = copy["id"].as_str().unwrap().to_string();
    assert_eq!(
        state_for(format!("&personalityId={ann}")).await,
        (true, false)
    );
    assert_eq!(
        state_for(format!("&personalityId={bob}")).await,
        (false, false)
    );
    assert_eq!(
        state_for(String::new()).await,
        (true, true),
        "someone has it"
    );

    // Deleting the skill where skills are managed uninstalls it here too.
    let path = format!("/api/v1/soul/skills/{copy_id}");
    let (status, _) = call(&app, &admin, "DELETE", &path, None).await;
    assert!(status.is_success());
    assert_eq!(state_for(String::new()).await, (false, false));

    // For everybody, then one more is not needed.
    post(format!("{skill}/install"), serde_json::json!({})).await;
    post(format!("{skill}/install"), body.clone()).await;
    assert_eq!(held().await, [(None, marketplace)]);
    assert_eq!(
        state_for(format!("&personalityId={bob}")).await,
        (false, true)
    );
    assert_eq!(state_for("&personalityId=".into()).await, (true, true));

    // Uninstalling hers leaves the global one; without a name it removes all.
    post(format!("{skill}/uninstall"), body).await;
    assert_eq!(held().await.len(), 1);
    let (status, answer) = post(format!("{skill}/uninstall"), serde_json::json!({})).await;
    assert_eq!(status, StatusCode::OK, "{answer}");
    assert_eq!(answer["message"], "Skill uninstalled");
    assert!(held().await.is_empty());
    assert_eq!(state_for(String::new()).await, (false, false));

    // A theme is only marked: it is no skill.
    let theme = format!("/api/v1/marketplace/dark-{tag}");
    post(format!("{theme}/install"), serde_json::json!({})).await;
    let (_, item) = call(&app, &admin, "GET", &theme, None).await;
    assert_eq!(item["installed"], true);
    let count = "SELECT COUNT(*) FROM brain.skills WHERE name = $1";
    let copies: i64 = sqlx::query_scalar(count)
        .bind(format!("dark-{tag}"))
        .fetch_one(&pool)
        .await
        .unwrap();
    assert_eq!(copies, 0);
    post(format!("{theme}/uninstall"), serde_json::json!({})).await;
    let (_, item) = call(&app, &admin, "GET", &theme, None).await;
    assert_eq!(item["installed"], false);

    let nobody = serde_json::json!({ "personalityId": "nobody" });
    let (status, _) = post(format!("{skill}/install"), nobody).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    for verb in ["install", "uninstall"] {
        let path = format!("/api/v1/marketplace/no-such/{verb}");
        let (status, _) = post(path, serde_json::json!({})).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{verb}");
    }

    remove_items(&pool, &tag).await;
}

#[tokio::test]
async fn a_theme_and_a_skill_of_one_name_are_installed_apart() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = COMMUNITY.lock().await;
    let pool = state.db().unwrap().clone();
    let app = build_router(state);
    let admin = common::test_token("admin");
    let tag = uuid::Uuid::now_v7().simple().to_string();
    let (skill, theme) = (format!("night-{tag}"), format!("theme-{tag}"));
    add_item(&pool, &tag, "night", "community", "general").await;
    add_item(&pool, &tag, "theme", "community", "theme").await;
    sqlx::query("UPDATE marketplace.skills SET name = $1 WHERE id = $2")
        .bind(&skill)
        .bind(&theme)
        .execute(&pool)
        .await
        .unwrap();
    let change = |id: &str, verb: &str| {
        let (app, admin) = (app.clone(), admin.clone());
        let path = format!("/api/v1/marketplace/{id}/{verb}");
        async move {
            let (status, answer) = call(&app, &admin, "POST", &path, Some("{}")).await;
            assert_eq!(status, StatusCode::OK, "{path} {answer}");
        }
    };
    // (the skill's flag, the theme's flag, how many brain skills)
    let state_now = || async {
        sqlx::query_as::<_, (bool, bool, i64)>(
            "SELECT (SELECT installed FROM marketplace.skills WHERE id = $1),
                    (SELECT installed FROM marketplace.skills WHERE id = $2),
                    (SELECT COUNT(*) FROM brain.skills WHERE name = $1)",
        )
        .bind(&skill)
        .bind(&theme)
        .fetch_one(&pool)
        .await
        .unwrap()
    };

    change(&skill, "install").await;
    change(&theme, "install").await;
    assert_eq!(state_now().await, (true, true, 1));
    change(&theme, "uninstall").await;
    assert_eq!(state_now().await, (true, false, 1), "the skill stays");
    change(&theme, "install").await;
    change(&skill, "uninstall").await;
    assert_eq!(state_now().await, (false, true, 0), "the theme stays");

    remove_items(&pool, &tag).await;
}

#[tokio::test]
async fn deleting_and_uninstalling_at_once_agree() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = COMMUNITY.lock().await;
    let pool = state.db().unwrap().clone();
    let tag = uuid::Uuid::now_v7().simple().to_string();
    add_item(&pool, &tag, "skill", "published", "general").await;
    let item = format!("skill-{tag}");
    // The dashboard's Installed tab sends both, and copies of two
    // personalities can go at the same time.
    for round in 0..40 {
        for personality in ["ann", "bob"] {
            sy_core::db::marketplace::install_item(&pool, &item, Some(personality))
                .await
                .unwrap();
        }
        let copies: Vec<String> =
            sqlx::query_scalar("SELECT id FROM brain.skills WHERE name = $1 ORDER BY id")
                .bind(&item)
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(copies.len(), 2);
        let uninstall = async {
            if round % 2 == 0 {
                sy_core::db::marketplace::uninstall_item(&pool, &item, Some("ann")).await
            } else {
                Ok(true)
            }
        };
        let (uninstalled, first, second) = tokio::join!(
            uninstall,
            sy_core::db::skills::delete_skill(&pool, &copies[0]),
            sy_core::db::skills::delete_skill(&pool, &copies[1]),
        );
        uninstalled.unwrap();
        first.unwrap();
        second.unwrap();
        let installed: bool =
            sqlx::query_scalar("SELECT installed FROM marketplace.skills WHERE id = $1")
                .bind(&item)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!installed, "round {round}: nobody has it any more");
    }
    remove_items(&pool, &tag).await;
}

/// Runs git in `dir`, without the configuration of whoever runs the tests.
fn git(dir: &std::path::Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_SYSTEM", "/dev/null")
        .args(["-c", "user.name=t", "-c", "user.email=t@example.invalid"])
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

fn write(root: &std::path::Path, path: &str, text: &str) {
    let path = root.join(path);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, text).unwrap();
}

fn commit(repo: &std::path::Path) -> String {
    git(repo, &["add", "-A"]);
    git(repo, &["commit", "-q", "-m", "c"]);
    format!("file://{}", repo.display())
}

#[tokio::test]
async fn a_sync_mirrors_the_repository_it_is_given() {
    let Some(state) = common::db_state().await else {
        return;
    };
    let _turn = COMMUNITY.lock().await;
    let pool = state.db().unwrap().clone();
    let tag = uuid::Uuid::now_v7().simple().to_string();
    let named = |name: &str| format!("{name}-{tag}");
    let stored = |table: &'static str| {
        let (pool, tag) = (pool.clone(), tag.clone());
        async move {
            let sql = match table {
                "catalog" => {
                    "SELECT name || '|' || category || '|' || version FROM marketplace.skills
                     WHERE source = 'community' AND name LIKE '%' || $1 ORDER BY 1"
                }
                "workflows" => {
                    "SELECT name FROM workflow.definitions WHERE name LIKE '%' || $1 ORDER BY 1"
                }
                "swarms" => {
                    "SELECT name || '|' || strategy FROM agents.swarm_templates
                     WHERE name LIKE '%' || $1 ORDER BY 1"
                }
                _ => {
                    "SELECT name FROM agents.council_templates WHERE name LIKE '%' || $1 ORDER BY 1"
                }
            };
            sqlx::query_scalar::<_, String>(sql)
                .bind(tag)
                .fetch_all(&pool)
                .await
                .unwrap()
        }
    };
    let skill = |name: &str, version: &str| {
        serde_json::json!({
            "name": named(name), "version": version, "instructions": "i",
            "author": {"name": "Ann", "github": "ann"}, "tags": ["t"], "autonomyLevel": "L9",
        })
        .to_string()
    };

    let work = tempfile::tempdir().unwrap();
    let (one, two) = (work.path().join("one"), work.path().join("two"));
    let clone = work.path().join("clone");
    for repo in [&one, &two] {
        std::fs::create_dir(repo).unwrap();
        git(repo, &["init", "-q"]);
    }
    write(&one, "skills/a.json", &skill("a", "1.0.0"));
    write(&one, "skills/deep/b.json", &skill("b", "1.0.0"));
    write(&one, "skills/broken.json", "{");
    write(
        &one,
        "themes/night.json",
        &serde_json::json!({"name": named("night"), "isDark": true}).to_string(),
    );
    write(
        &one,
        "personalities/gods/ares/personality.md",
        &PERSONALITY_MD.replace("name: Ares", &format!("name: {}", named("ares"))),
    );
    write(
        &one,
        "workflows/w.json",
        &serde_json::json!({"name": named("w"), "steps": []}).to_string(),
    );
    write(
        &one,
        "swarms/s.json",
        &serde_json::json!({"name": named("s"), "strategy": "sequential", "roles": []}).to_string(),
    );
    write(
        &one,
        "councils/c.json",
        &serde_json::json!({"name": named("c"), "members": []}).to_string(),
    );
    // A link to a file of the server: committed as a link, read by nobody.
    let secret = work.path().join("secret.json");
    std::fs::write(&secret, skill("secret", "1.0.0")).unwrap();
    std::os::unix::fs::symlink(&secret, one.join("skills/leak.json")).unwrap();
    std::os::unix::fs::symlink(".", one.join("skills/loop")).unwrap();
    let one_url = commit(&one);

    let report = sy_core::community::sync(&pool, &one_url, &clone).await;
    let counts = serde_json::to_value(&report).unwrap();
    for (field, want) in [
        ("added", 2),
        ("updated", 0),
        ("themesAdded", 1),
        ("personalitiesAdded", 1),
        ("workflowsAdded", 1),
        ("swarmsAdded", 1),
        ("councilsAdded", 1),
    ] {
        assert_eq!(counts[field], want, "{field}: {counts}");
    }
    assert!(
        report.errors.iter().any(|e| e.contains("broken.json")),
        "{counts}"
    );
    assert_eq!(
        stored("catalog").await,
        [
            format!("{}|general|1.0.0", named("a")),
            format!("{}|personality:gods|", named("ares")),
            format!("{}|general|1.0.0", named("b")),
            format!("{}|theme|1.0.0", named("night")),
        ]
    );
    assert_eq!(stored("workflows").await, [named("w")]);
    assert_eq!(
        stored("swarms").await,
        [format!("{}|sequential", named("s"))]
    );
    assert_eq!(stored("councils").await, [named("c")]);
    let (author, level): (String, String) =
        sqlx::query_as("SELECT author, autonomy_level FROM marketplace.skills WHERE name = $1")
            .bind(named("a"))
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((author.as_str(), level.as_str()), ("Ann", "L1"));

    // The next sync follows the repository: changed, and gone.
    sqlx::query("UPDATE marketplace.skills SET installed = true WHERE name = $1")
        .bind(named("a"))
        .execute(&pool)
        .await
        .unwrap();
    write(&one, "skills/a.json", &skill("a", "1.1.0"));
    std::fs::remove_file(one.join("skills/deep/b.json")).unwrap();
    std::fs::remove_file(one.join("workflows/w.json")).unwrap();
    commit(&one);
    let report = sy_core::community::sync(&pool, &one_url, &clone).await;
    assert_eq!((report.added, report.updated, report.removed), (0, 1, 2));
    assert_eq!(stored("catalog").await.len(), 3);
    assert!(stored("workflows").await.is_empty());
    let (version, installed): (String, bool) =
        sqlx::query_as("SELECT version, installed FROM marketplace.skills WHERE name = $1")
            .bind(named("a"))
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!((version.as_str(), installed), ("1.1.0", true));

    // Another repository, the same clone: its content, not the first one's.
    write(&two, "skills/other.json", &skill("other", "3.0.0"));
    let two_url = commit(&two);
    let report = sy_core::community::sync(&pool, &two_url, &clone).await;
    assert_eq!(
        (report.added, report.removed),
        (1, 3),
        "{:?}",
        report.errors
    );
    assert_eq!(
        stored("catalog").await,
        [format!("{}|general|3.0.0", named("other"))]
    );

    // A repository that is not there changes nothing.
    let gone = format!("file://{}/gone", work.path().display());
    let report = sy_core::community::sync(&pool, &gone, &clone).await;
    assert!(
        report.errors[0].contains("Git failed"),
        "{:?}",
        report.errors
    );
    assert_eq!(stored("catalog").await.len(), 1);

    remove_items(&pool, &tag).await;
    for sql in [
        "DELETE FROM agents.swarm_templates WHERE name LIKE '%' || $1",
        "DELETE FROM agents.council_templates WHERE name LIKE '%' || $1",
    ] {
        sqlx::query(sql).bind(&tag).execute(&pool).await.unwrap();
    }
}
