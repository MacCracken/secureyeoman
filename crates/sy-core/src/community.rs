//! The community repository: a git clone of skills, workflows, swarm and
//! council templates, themes and personalities that anyone may have written.
//! [`sync`] updates the clone and mirrors its content into the database.
//!
//! The content is untrusted, so the scan follows no symbolic link and is
//! bounded in depth, file count and size.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::{Value, json};
use sqlx::PgPool;

use crate::db::marketplace::{self, CommunityItem};
use crate::db::workflow;
use crate::types::config::env_value;

/// The repository synced when nothing else is configured.
const DEFAULT_GIT_URL: &str = "https://github.com/MacCracken/secureyeoman-community-repo";

/// How long one git command may take (the TS gateway's limit).
const GIT_TIMEOUT: Duration = Duration::from_secs(60);

const MAX_DEPTH: usize = 8;
const MAX_FILES: usize = 10_000;
const MAX_FILE_BYTES: u64 = 1024 * 1024;
/// All files together: they are held in memory until they are stored.
const MAX_TOTAL_BYTES: u64 = 64 * 1024 * 1024;

/// Where the community repository is checked out.
pub fn repo_path() -> String {
    env_value("COMMUNITY_REPO_PATH")
        .unwrap_or_else(|| "/usr/share/secureyeoman/community-repo".to_string())
}

/// The repository to sync: the requested one, else the security policy's
/// `communityGitUrl`, else `COMMUNITY_GIT_URL`, else the default. The caller
/// passes the first two only when the policy allows them.
pub fn resolve_url(requested: Option<String>, policy: Option<String>) -> String {
    [requested, policy, std::env::var("COMMUNITY_GIT_URL").ok()]
        .into_iter()
        .flatten()
        .find(|url| !url.is_empty())
        .unwrap_or_else(|| DEFAULT_GIT_URL.to_string())
}

/// What a sync did; the dashboard shows the counts and the errors.
#[derive(Debug, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    /// Skills.
    pub added: u32,
    pub updated: u32,
    /// Files that hold no usable item.
    pub skipped: u32,
    /// Catalog items and workflows the repository no longer has.
    pub removed: u64,
    pub errors: Vec<String>,
    pub workflows_added: u32,
    pub workflows_updated: u32,
    pub swarms_added: u32,
    pub swarms_updated: u32,
    pub councils_added: u32,
    pub councils_updated: u32,
    pub themes_added: u32,
    pub themes_updated: u32,
    pub personalities_added: u32,
    pub personalities_updated: u32,
}

/// One sync at a time: they share the clone.
static SYNCING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Bring the clone at `repo` to the current state of `url`, then the database
/// to the state of the clone. Problems are reported, not returned as errors.
pub async fn sync(pool: &PgPool, url: &str, repo: &Path) -> SyncReport {
    let _guard = SYNCING.lock().await;
    let failed = |message: String| SyncReport {
        errors: vec![message],
        ..SyncReport::default()
    };
    if let Err(e) = update_clone(url, repo).await {
        tracing::warn!(repo = %repo.display(), error = %e, "community repository update failed");
        return failed(format!("Git failed: {e}"));
    }
    let root = repo.to_path_buf();
    // Blocking file work, off the async workers.
    match tokio::task::spawn_blocking(move || Content::read(&root)).await {
        Ok(Ok(content)) => store(pool, content).await,
        Ok(Err(e)) => failed(e),
        Err(e) => failed(format!("Reading the repository failed: {e}")),
    }
}

// ── Git ──────────────────────────────────────────────────────────────────

/// `git`, told nothing by a variable of this process, and able to use only the
/// two transports a repository URL may name.
fn git_command<A: AsRef<std::ffi::OsStr>>(args: &[A]) -> tokio::process::Command {
    let mut command = tokio::process::Command::new("git");
    command
        .args(args)
        .env_clear()
        .envs(crate::child_env::child_env())
        .env("GIT_ALLOW_PROTOCOL", "https:file")
        // A private repository fails instead of waiting for a password.
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .kill_on_drop(true);
    command
}

async fn git(args: &[&std::ffi::OsStr]) -> Result<(), String> {
    let output = git_command(args).output();
    match tokio::time::timeout(GIT_TIMEOUT, output).await {
        Ok(Ok(output)) if output.status.success() => Ok(()),
        Ok(Ok(output)) => Err(String::from_utf8_lossy(&output.stderr).trim().to_string()),
        Ok(Err(e)) => Err(format!("cannot run git: {e}")),
        Err(_) => Err(format!(
            "no answer within {} seconds",
            GIT_TIMEOUT.as_secs()
        )),
    }
}

/// Clone `url` to `repo`, or move an existing clone to its current state. The
/// clone follows `url`, not the origin it was first made from: the sources
/// are configurable, and a one-time repository must not become the default.
async fn update_clone(url: &str, repo: &Path) -> Result<(), String> {
    // Links in the repository are checked out as plain text files.
    let no_symlinks: [&std::ffi::OsStr; 2] = ["-c".as_ref(), "core.symlinks=false".as_ref()];
    if !repo.join(".git").exists() {
        let clone = ["clone".as_ref(), "--depth=1".as_ref(), url.as_ref()];
        // After `clone`, `-c` is also written to the new clone's config.
        let args = [&clone[..1], &no_symlinks, &clone[1..], &[repo.as_os_str()]].concat();
        return git(&args).await;
    }
    let here = [&no_symlinks[..], &["-C".as_ref(), repo.as_os_str()]].concat();
    let fetch = ["fetch".as_ref(), "--depth=1".as_ref(), url.as_ref()];
    git(&[&here[..], &fetch].concat()).await?;
    let reset = ["reset".as_ref(), "--hard".as_ref(), "FETCH_HEAD".as_ref()];
    git(&[&here[..], &reset].concat()).await
}

// ── Reading ──────────────────────────────────────────────────────────────

/// A file of the repository: its path below its directory, and its text.
#[derive(Debug)]
struct RepoFile {
    path: PathBuf,
    text: Result<String, String>,
}

/// The files the sync reads, by directory of the repository.
#[derive(Debug, Default)]
struct Content {
    skills: Vec<RepoFile>,
    workflows: Vec<RepoFile>,
    swarms: Vec<RepoFile>,
    councils: Vec<RepoFile>,
    themes: Vec<RepoFile>,
    personalities: Vec<RepoFile>,
}

impl Content {
    fn read(repo: &Path) -> Result<Self, String> {
        let is_json = |path: &Path| path.extension().is_some_and(|e| e == "json");
        let is_personality = |path: &Path| path.file_name().is_some_and(|n| n == "personality.md");
        let mut budget = MAX_FILES;
        let mut bytes = MAX_TOTAL_BYTES;
        let mut dir = |name: &str, wanted: &dyn Fn(&Path) -> bool| {
            let root = repo.join(name);
            // `symlink_metadata`, because the directory itself could be a
            // link to anywhere on the server.
            match std::fs::symlink_metadata(&root) {
                Ok(meta) if meta.is_dir() => {}
                _ => return Ok(None),
            }
            let mut paths = Vec::new();
            find_files(&root, wanted, MAX_DEPTH, &mut budget, &mut paths)?;
            paths.sort();
            let mut files = Vec::with_capacity(paths.len());
            for path in paths {
                let text = read_file(&path);
                let size = text.as_ref().map_or(0, String::len) as u64;
                bytes = bytes.checked_sub(size).ok_or_else(|| {
                    format!("the repository's files are larger than {MAX_TOTAL_BYTES} bytes")
                })?;
                files.push(RepoFile {
                    text,
                    path: path.strip_prefix(&root).unwrap_or(&path).to_path_buf(),
                });
            }
            Ok::<_, String>(Some(files))
        };
        Ok(Self {
            skills: dir("skills", &is_json)?
                .ok_or_else(|| format!("No skills/ directory at {}", repo.display()))?,
            workflows: dir("workflows", &is_json)?.unwrap_or_default(),
            swarms: dir("swarms", &is_json)?.unwrap_or_default(),
            councils: dir("councils", &is_json)?.unwrap_or_default(),
            themes: dir("themes", &is_json)?.unwrap_or_default(),
            personalities: dir("personalities", &is_personality)?.unwrap_or_default(),
        })
    }
}

/// Collect the wanted plain files below `dir`. An entry's own type decides:
/// a link is neither a directory nor a file, so none is followed.
fn find_files(
    dir: &Path,
    wanted: &dyn Fn(&Path) -> bool,
    depth: usize,
    budget: &mut usize,
    found: &mut Vec<PathBuf>,
) -> Result<(), String> {
    let entries =
        std::fs::read_dir(dir).map_err(|e| format!("cannot read {}: {e}", dir.display()))?;
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if kind.is_dir() {
            if depth == 0 {
                return Err(format!(
                    "the repository nests deeper than {MAX_DEPTH} directories"
                ));
            }
            find_files(&path, wanted, depth - 1, budget, found)?;
        } else if kind.is_file() && wanted(&path) {
            *budget = budget
                .checked_sub(1)
                .ok_or_else(|| format!("the repository has more than {MAX_FILES} files"))?;
            found.push(path);
        }
    }
    Ok(())
}

fn read_file(path: &Path) -> Result<String, String> {
    let size = std::fs::symlink_metadata(path)
        .map_err(|e| e.to_string())?
        .len();
    if size > MAX_FILE_BYTES {
        return Err(format!("larger than {MAX_FILE_BYTES} bytes"));
    }
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

// ── Storing ──────────────────────────────────────────────────────────────

fn text<'a>(data: &'a Value, key: &str) -> &'a str {
    data.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn list(data: &Value, key: &str) -> Value {
    data.get(key)
        .filter(|v| v.is_array())
        .cloned()
        .unwrap_or_else(|| json!([]))
}

fn or<'a>(value: &'a str, default: &'a str) -> &'a str {
    if value.is_empty() { default } else { value }
}

/// `author` is a name or an object with a `name`; the object is kept whole.
fn author(data: &Value) -> (String, Option<Value>) {
    match data.get("author") {
        Some(Value::String(name)) => (name.clone(), None),
        Some(info @ Value::Object(_)) => (
            or(text(info, "name"), "Community").to_string(),
            Some(info.clone()),
        ),
        _ => ("Community".to_string(), None),
    }
}

/// Parse the JSON files of one kind; the ones without a name are skipped.
fn named_json(files: Vec<RepoFile>, kind: &str, report: &mut SyncReport) -> Vec<(Value, String)> {
    let mut items = Vec::new();
    for file in files {
        let parsed = file.text.and_then(|text| {
            let data: Value =
                serde_json::from_str(&text).map_err(|e| format!("invalid JSON: {e}"))?;
            match data.get("name").and_then(Value::as_str) {
                Some(name) if !name.is_empty() => Ok((data, text)),
                _ => Err("missing name".to_string()),
            }
        });
        match parsed {
            Ok(item) => items.push(item),
            Err(e) => {
                report.skipped += 1;
                report
                    .errors
                    .push(format!("Skipped {kind} {}: {e}", file.path.display()));
            }
        }
    }
    items
}

fn skill(data: &Value) -> CommunityItem {
    let (author, author_info) = author(data);
    let level = text(data, "autonomyLevel");
    CommunityItem {
        name: text(data, "name").to_string(),
        description: text(data, "description").to_string(),
        version: or(text(data, "version"), "1.0.0").to_string(),
        author,
        author_info,
        category: or(text(data, "category"), "general").to_string(),
        tags: list(data, "tags"),
        instructions: text(data, "instructions").to_string(),
        tools: list(data, "tools"),
        trigger_patterns: list(data, "triggerPatterns"),
        use_when: text(data, "useWhen").to_string(),
        do_not_use_when: text(data, "doNotUseWhen").to_string(),
        success_criteria: text(data, "successCriteria").to_string(),
        mcp_tools_allowed: list(data, "mcpToolsAllowed"),
        routing: if text(data, "routing") == "explicit" {
            "explicit"
        } else {
            "fuzzy"
        },
        autonomy_level: ["L1", "L2", "L3", "L4", "L5"]
            .into_iter()
            .find(|l| *l == level)
            .unwrap_or("L1"),
    }
}

/// A theme is a catalog item whose instructions hold the theme's JSON.
fn theme(data: &Value, source: String) -> CommunityItem {
    let (author, author_info) = author(data);
    let dark = data.get("isDark").and_then(Value::as_bool).unwrap_or(true);
    CommunityItem {
        name: text(data, "name").to_string(),
        description: text(data, "description").to_string(),
        version: or(text(data, "version"), "1.0.0").to_string(),
        author,
        author_info,
        category: "theme".to_string(),
        tags: json!([
            "theme",
            "community-theme",
            if dark { "dark" } else { "light" }
        ]),
        instructions: source,
        ..CommunityItem::default()
    }
}

/// A personality is a catalog item in the category `personality:{directory}`
/// whose instructions hold the markdown file. `None` without a name.
fn personality(path: &Path, markdown: String) -> Option<CommunityItem> {
    let mut parts = markdown.splitn(3, "---").skip(1);
    let (frontmatter, _body) = (parts.next()?, parts.next()?);
    let field = |key: &str| {
        frontmatter
            .lines()
            .find_map(|line| line.trim().strip_prefix(key)?.strip_prefix(':'))
            .map(|value| value.trim().trim_matches('"').to_string())
            .unwrap_or_default()
    };
    let name = field("name");
    if name.is_empty() {
        return None;
    }
    // personalities/{category}/{name}/personality.md
    let category = path
        .parent()
        .and_then(Path::parent)
        .and_then(Path::file_name)
        .and_then(|n| n.to_str())
        .unwrap_or("personalities")
        .to_string();
    Some(CommunityItem {
        name,
        description: field("description"),
        version: field("version"),
        author: field("author"),
        category: format!("personality:{category}"),
        tags: json!(["personality", "community-personality", category]),
        instructions: markdown,
        ..CommunityItem::default()
    })
}

/// Mirror the content into the database: add what is new, update what is
/// known by name, and remove the catalog items and workflows a former sync
/// brought that the repository no longer has.
async fn store(pool: &PgPool, content: Content) -> SyncReport {
    let mut report = SyncReport::default();

    let skills = named_json(content.skills, "skill", &mut report);
    let themes = named_json(content.themes, "theme", &mut report);
    let mut personalities = Vec::new();
    for file in content.personalities {
        match file.text.map(|text| personality(&file.path, text)) {
            Ok(Some(item)) => personalities.push(item),
            Ok(None) => report.skipped += 1,
            Err(e) => report
                .errors
                .push(format!("personality {}: {e}", file.path.display())),
        }
    }

    // Items the database refused are neither new nor stale: with one of
    // those, nothing is removed.
    let mut refused = false;
    let mut kept: Vec<String> = Vec::new();
    for (items, added, updated) in [
        (
            skills.iter().map(|(data, _)| skill(data)).collect(),
            &mut report.added,
            &mut report.updated,
        ),
        (
            themes
                .into_iter()
                .map(|(data, source)| theme(&data, source))
                .collect(),
            &mut report.themes_added,
            &mut report.themes_updated,
        ),
        (
            personalities,
            &mut report.personalities_added,
            &mut report.personalities_updated,
        ),
    ] {
        let items: Vec<CommunityItem> = items;
        for item in items {
            match marketplace::upsert_community_item(pool, &item, &kept).await {
                Ok((id, is_new)) => {
                    *(if is_new { &mut *added } else { &mut *updated }) += 1;
                    kept.push(id);
                }
                Err(e) => {
                    refused = true;
                    report.errors.push(format!("{}: {e}", item.name));
                }
            }
        }
    }
    if !refused {
        match marketplace::delete_community_items_except(pool, &kept).await {
            Ok(removed) => report.removed += removed,
            Err(e) => report.errors.push(format!("removing old items: {e}")),
        }
    }

    store_workflows(pool, content.workflows, &mut report).await;
    store_swarms(pool, content.swarms, &mut report).await;
    store_councils(pool, content.councils, &mut report).await;
    report
}

/// Store the workflows and remove the community ones the repository dropped,
/// stopping their runs first.
async fn store_workflows(pool: &PgPool, files: Vec<RepoFile>, report: &mut SyncReport) {
    let mut names = Vec::new();
    for (data, _) in named_json(files, "workflow", report) {
        let name = text(&data, "name").to_string();
        let stored: Result<Option<bool>, sqlx::Error> = sqlx::query_scalar(
            "INSERT INTO workflow.definitions (id, name, description, steps_json, edges_json,
                 triggers_json, is_enabled, version, created_by, source, created_at, updated_at,
                 autonomy_level)
             VALUES ($1, $2, $3, $4, $5, $6, true, 1, 'community', 'community', $7, $7, 'L2')
             ON CONFLICT (name) DO UPDATE SET
                 description = EXCLUDED.description, steps_json = EXCLUDED.steps_json,
                 edges_json = EXCLUDED.edges_json, triggers_json = EXCLUDED.triggers_json,
                 updated_at = EXCLUDED.updated_at
             WHERE definitions.created_by = 'community'
             RETURNING xmax = 0",
        )
        .bind(uuid::Uuid::now_v7())
        .bind(&name)
        .bind(text(&data, "description"))
        .bind(list(&data, "steps"))
        .bind(list(&data, "edges"))
        .bind(list(&data, "triggers"))
        .bind(now_ms())
        .fetch_optional(pool)
        .await;
        count(
            stored,
            &format!("workflow {name}"),
            &mut report.workflows_added,
            &mut report.workflows_updated,
            &mut report.errors,
        );
        names.push(name);
    }
    if let Err(e) = remove_stale_workflows(pool, &names, &mut report.removed).await {
        report.errors.push(format!("removing old workflows: {e}"));
    }
}

async fn remove_stale_workflows(
    pool: &PgPool,
    names: &[String],
    removed: &mut u64,
) -> Result<(), sqlx::Error> {
    let stale: Vec<uuid::Uuid> = sqlx::query_scalar(
        "SELECT id FROM workflow.definitions WHERE created_by = 'community' AND NOT (name = ANY($1))",
    )
    .bind(names)
    .fetch_all(pool)
    .await?;
    for id in stale {
        crate::routes::workflow::emergency_stop_workflow(pool, id).await?;
        if workflow::delete_workflow(pool, id).await? {
            *removed += 1;
        }
    }
    Ok(())
}

async fn store_swarms(pool: &PgPool, files: Vec<RepoFile>, report: &mut SyncReport) {
    for (data, _) in named_json(files, "swarm", report) {
        let name = text(&data, "name");
        let stored = sqlx::query_scalar(
            "INSERT INTO agents.swarm_templates (id, name, description, strategy, roles, is_builtin, created_at)
             VALUES ($1, $2, $3, $4, $5, false, $6)
             ON CONFLICT (name) DO UPDATE SET
                 description = EXCLUDED.description, strategy = EXCLUDED.strategy,
                 roles = EXCLUDED.roles
             WHERE NOT swarm_templates.is_builtin
             RETURNING xmax = 0",
        )
        .bind(uuid::Uuid::now_v7().to_string())
        .bind(name)
        .bind(text(&data, "description"))
        .bind(or(text(&data, "strategy"), "parallel"))
        .bind(list(&data, "roles"))
        .bind(now_ms())
        .fetch_optional(pool)
        .await;
        count(
            stored,
            &format!("swarm {name}"),
            &mut report.swarms_added,
            &mut report.swarms_updated,
            &mut report.errors,
        );
    }
}

async fn store_councils(pool: &PgPool, files: Vec<RepoFile>, report: &mut SyncReport) {
    for (data, _) in named_json(files, "council", report) {
        let name = text(&data, "name");
        let stored = sqlx::query_scalar(
            "INSERT INTO agents.council_templates (id, name, description, members,
                 facilitator_profile, deliberation_strategy, voting_strategy, max_rounds,
                 is_builtin, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false, $9)
             ON CONFLICT (name) DO UPDATE SET
                 description = EXCLUDED.description, members = EXCLUDED.members,
                 facilitator_profile = EXCLUDED.facilitator_profile,
                 deliberation_strategy = EXCLUDED.deliberation_strategy,
                 voting_strategy = EXCLUDED.voting_strategy, max_rounds = EXCLUDED.max_rounds
             WHERE NOT council_templates.is_builtin
             RETURNING xmax = 0",
        )
        .bind(uuid::Uuid::now_v7().to_string())
        .bind(name)
        .bind(text(&data, "description"))
        .bind(list(&data, "members"))
        .bind(or(text(&data, "facilitatorProfile"), "facilitator"))
        .bind(or(text(&data, "deliberationStrategy"), "rounds"))
        .bind(or(text(&data, "votingStrategy"), "facilitator_judgment"))
        .bind(
            data.get("maxRounds")
                .and_then(Value::as_i64)
                .and_then(|n| i32::try_from(n).ok())
                .unwrap_or(3),
        )
        .bind(now_ms())
        .fetch_optional(pool)
        .await;
        count(
            stored,
            &format!("council {name}"),
            &mut report.councils_added,
            &mut report.councils_updated,
            &mut report.errors,
        );
    }
}

/// Count one stored item: `Some(true)` is a new row, `Some(false)` an updated
/// one, `None` a name that belongs to something the sync did not bring.
fn count(
    stored: Result<Option<bool>, sqlx::Error>,
    what: &str,
    added: &mut u32,
    updated: &mut u32,
    errors: &mut Vec<String>,
) {
    match stored {
        Ok(Some(true)) => *added += 1,
        Ok(Some(false)) => *updated += 1,
        Ok(None) => errors.push(format!("{what}: the name is already in use")),
        Err(e) => errors.push(format!("{what}: {e}")),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, path: &str, text: &str) {
        let path = root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }

    fn paths(files: &[RepoFile]) -> Vec<String> {
        files.iter().map(|f| f.path.display().to_string()).collect()
    }

    #[test]
    fn a_requested_repository_comes_before_the_configured_ones() {
        let url = |s: &str| Some(s.to_string());
        assert_eq!(resolve_url(url("https://a"), url("https://b")), "https://a");
        assert_eq!(resolve_url(None, url("https://b")), "https://b");
        // An empty setting is no setting.
        assert_eq!(resolve_url(url(""), url("https://b")), "https://b");
        assert!(!resolve_url(url(""), None).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn links_are_not_followed() {
        use std::os::unix::fs::symlink;
        let outside = tempfile::tempdir().unwrap();
        write(outside.path(), "secret.json", r#"{"name":"secret"}"#);
        write(outside.path(), "a/b/personality.md", "secret");
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        write(root, "skills/tools/one.json", r#"{"name":"one"}"#);
        write(root, "skills/readme.md", "not a skill");
        // Out of the repository, by file and by directory, and loops that
        // doubled the walk at every level.
        symlink(
            outside.path().join("secret.json"),
            root.join("skills/leak.json"),
        )
        .unwrap();
        symlink(outside.path(), root.join("skills/out")).unwrap();
        symlink(".", root.join("skills/x")).unwrap();
        symlink("..", root.join("skills/tools/y")).unwrap();
        symlink(outside.path(), root.join("personalities")).unwrap();

        let content = Content::read(root).unwrap();
        assert_eq!(paths(&content.skills), ["tools/one.json"]);
        assert!(content.personalities.is_empty());

        // Not even the directory of the skills themselves.
        std::fs::rename(root.join("skills"), root.join("moved")).unwrap();
        symlink(outside.path(), root.join("skills")).unwrap();
        assert!(Content::read(root).unwrap_err().contains("skills"));
    }

    #[test]
    fn the_scan_is_bounded() {
        let repo = tempfile::tempdir().unwrap();
        let root = repo.path();
        let huge = " ".repeat(usize::try_from(MAX_FILE_BYTES).unwrap() + 1);
        write(root, "skills/huge.json", &huge);
        write(root, "skills/ok.json", "{}");
        let content = Content::read(root).unwrap();
        assert_eq!(paths(&content.skills), ["huge.json", "ok.json"]);
        assert!(content.skills[0].text.is_err());
        assert!(content.skills[1].text.is_ok());

        let deep = format!("themes/{}t.json", "d/".repeat(MAX_DEPTH + 1));
        write(root, &deep, "{}");
        assert!(Content::read(root).unwrap_err().contains("deeper"));
        std::fs::remove_dir_all(root.join("themes")).unwrap();

        // Each file within the limit, all of them together not; they count
        // across the directories.
        let large = " ".repeat(usize::try_from(MAX_FILE_BYTES).unwrap());
        let half = MAX_TOTAL_BYTES / MAX_FILE_BYTES / 2;
        for i in 0..half {
            write(root, &format!("skills/large{i}.json"), &large);
            write(root, &format!("councils/large{i}.json"), &large);
        }
        assert!(Content::read(root).unwrap_err().contains("larger"));
        std::fs::remove_file(root.join("councils/large0.json")).unwrap();
        assert!(Content::read(root).is_ok());
    }

    #[test]
    fn a_personality_file_becomes_a_catalog_item() {
        let markdown = "---\nname: \"Ares\"\ndescription: God of war\nversion: 2.0.0\n---\nYou.";
        let item = personality(Path::new("gods/ares/personality.md"), markdown.into()).unwrap();
        assert_eq!(item.name, "Ares");
        assert_eq!(item.version, "2.0.0");
        assert_eq!(item.category, "personality:gods");
        assert_eq!(item.instructions, markdown);
        assert!(personality(Path::new("personality.md"), "no frontmatter".into()).is_none());
    }

    #[tokio::test]
    async fn git_gets_no_secrets_and_no_transport_that_runs_commands() {
        // An alias lets git show the environment it was given. Cargo sets
        // CARGO_MANIFEST_DIR for this process; it stands for a provider key.
        assert!(std::env::var_os("CARGO_MANIFEST_DIR").is_some());
        let output = git_command(&["-c", "alias.showenv=!env", "showenv"])
            .output()
            .await
            .unwrap();
        let env = String::from_utf8_lossy(&output.stdout);
        assert!(env.contains("GIT_ALLOW_PROTOCOL=https:file"), "{env}");
        assert!(!env.contains("CARGO_MANIFEST_DIR"), "{env}");

        let output = git_command(&["ls-remote", "ext::sh -c true"])
            .output()
            .await
            .unwrap();
        let error = String::from_utf8_lossy(&output.stderr);
        assert!(error.contains("'ext' not allowed"), "{error}");
    }
}
