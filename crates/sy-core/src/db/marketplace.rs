//! Marketplace storage — community skills via PostgreSQL.

use serde::{Deserialize, Serialize};
use sqlx::PgPool;

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceSkillRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub version: Option<String>,
    pub author: Option<String>,
    pub category: Option<String>,
    #[serde(serialize_with = "empty_if_null")]
    pub tags: Option<serde_json::Value>,
    pub download_count: Option<i32>,
    pub rating: Option<f64>,
    pub instructions: Option<String>,
    #[serde(serialize_with = "empty_if_null")]
    pub tools: Option<serde_json::Value>,
    pub installed: Option<bool>,
    pub published_at: i64,
    pub updated_at: i64,
    pub source: String,
    pub author_info: Option<serde_json::Value>,
    #[serde(serialize_with = "empty_if_null")]
    pub trigger_patterns: Option<serde_json::Value>,
    pub use_when: String,
    pub do_not_use_when: String,
    pub success_criteria: String,
    pub routing: String,
    pub autonomy_level: String,
    pub mcp_tools_allowed: serde_json::Value,
    pub output_schema: Option<serde_json::Value>,
}

/// The `source` of the brain skills made from items of this catalog source.
fn brain_source(source: &str) -> &'static str {
    if source == "community" {
        "community"
    } else {
        "marketplace"
    }
}

/// A theme is only a flag in the catalog: it has nothing a personality could
/// use as a skill.
const THEME: &str = "theme";

/// A catalog item as the dashboard's `CatalogSkill`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogItem {
    #[serde(flatten)]
    pub item: MarketplaceSkillRow,
    /// `community` or `marketplace`.
    pub origin: &'static str,
    pub installed_globally: bool,
}

impl From<MarketplaceSkillRow> for CatalogItem {
    fn from(item: MarketplaceSkillRow) -> Self {
        Self {
            origin: brain_source(&item.source),
            installed_globally: item.installed.unwrap_or(false),
            item,
        }
    }
}

/// A NULL `tags` or `tools` column reads as an empty list, as the TS storage
/// mapped it.
fn empty_if_null<S: serde::Serializer>(
    value: &Option<serde_json::Value>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    match value {
        Some(value) => value.serialize(serializer),
        None => [(); 0].serialize(serializer),
    }
}

/// Filters for [`list_items`]; `None` does not filter.
#[derive(Debug, Default)]
pub struct CatalogFilter<'a> {
    /// Part of the name, the description or a tag, in any case.
    pub query: Option<&'a str>,
    /// `personality` includes the community's `personality:{directory}`.
    pub category: Option<&'a str>,
    /// `marketplace` is everything that is not `community`.
    pub source: Option<&'a str>,
    /// Compared with the `installed` that [`list_items`] reports.
    pub installed: Option<bool>,
}

/// The condition [`list_items`] counts and pages by. The community's skills,
/// themes and personalities are three lists in the dashboard, and the last
/// two are asked for by category, so its list without one holds the skills.
macro_rules! catalog_filter {
    () => {
        " WHERE ($1::text IS NULL OR name ILIKE $1 OR description ILIKE $1
                 OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
                                CASE WHEN jsonb_typeof(tags) = 'array' THEN tags ELSE '[]' END) AS tag
                            WHERE tag ILIKE $1))
            AND ($2::text IS NULL OR category = $2
                 OR ($2 = 'personality' AND starts_with(category, 'personality:')))
            AND ($3::text IS NULL OR source = $3 OR ($3 = 'marketplace' AND source <> 'community'))
            AND ($4::boolean IS NULL OR $4 = CASE
                 WHEN $5::text IS NULL OR category = 'theme' THEN COALESCE(installed, false)
                 ELSE EXISTS (SELECT 1 FROM brain.skills b
                              WHERE b.name = skills.name
                                AND b.source = CASE skills.source WHEN 'community'
                                               THEN 'community' ELSE 'marketplace' END
                                AND COALESCE(b.personality_id, '') = $5) END)
            AND ($2 IS NOT NULL OR $3 IS DISTINCT FROM 'community'
                 OR NOT (COALESCE(category, '') = 'theme'
                         OR starts_with(COALESCE(category, ''), 'personality')))"
    };
}

/// A page of the catalog, most downloaded first, and the total match count.
///
/// With a `personality_id`, `installed` says whether that personality has the
/// item and `installed_globally` whether every personality has; the empty id
/// asks about the global one alone (as in the TS gateway). Without one,
/// `installed` is the catalog's flag: someone has it.
pub async fn list_items(
    pool: &PgPool,
    filter: &CatalogFilter<'_>,
    personality_id: Option<&str>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<CatalogItem>, i64), sqlx::Error> {
    let pattern = filter.query.map(|q| {
        let literal = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        format!("%{literal}%")
    });
    let total = sqlx::query_scalar(concat!(
        "SELECT COUNT(*) FROM marketplace.skills",
        catalog_filter!()
    ))
    .bind(&pattern)
    .bind(filter.category)
    .bind(filter.source)
    .bind(filter.installed)
    .bind(personality_id)
    .fetch_one(pool)
    .await?;
    let rows: Vec<MarketplaceSkillRow> = sqlx::query_as(concat!(
        "SELECT * FROM marketplace.skills",
        catalog_filter!(),
        " ORDER BY COALESCE(download_count, 0) DESC, name ASC, id ASC LIMIT $6 OFFSET $7"
    ))
    .bind(&pattern)
    .bind(filter.category)
    .bind(filter.source)
    .bind(filter.installed)
    .bind(personality_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(pool)
    .await?;
    let mut items: Vec<CatalogItem> = rows.into_iter().map(CatalogItem::from).collect();
    if let Some(personality_id) = personality_id {
        set_install_state(pool, &mut items, personality_id).await?;
    }
    Ok((items, total))
}

/// Set the install state of the items from the skills one personality has.
async fn set_install_state(
    pool: &PgPool,
    items: &mut [CatalogItem],
    personality_id: &str,
) -> Result<(), sqlx::Error> {
    let names: Vec<&str> = items.iter().map(|i| i.item.name.as_str()).collect();
    let held: std::collections::HashSet<(String, String, bool)> = sqlx::query_as(
        "SELECT DISTINCT name, source, personality_id IS NULL
         FROM brain.skills
         WHERE source IN ('marketplace', 'community') AND name = ANY($1)
           AND (personality_id IS NULL OR personality_id = $2)",
    )
    .bind(&names)
    .bind(personality_id)
    .fetch_all(pool)
    .await?
    .into_iter()
    .collect();
    for entry in items {
        if entry.item.category.as_deref() == Some(THEME) {
            continue;
        }
        let has =
            |global| held.contains(&(entry.item.name.clone(), entry.origin.to_string(), global));
        entry.installed_globally = has(true);
        entry.item.installed = Some(has(personality_id.is_empty()));
    }
    Ok(())
}

pub async fn get_skill(
    pool: &PgPool,
    id: &str,
) -> Result<Option<MarketplaceSkillRow>, sqlx::Error> {
    sqlx::query_as::<_, MarketplaceSkillRow>("SELECT * FROM marketplace.skills WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

pub async fn get_marketplace_item(
    pool: &PgPool,
    id: &str,
) -> Result<Option<MarketplaceSkillRow>, sqlx::Error> {
    sqlx::query_as::<_, MarketplaceSkillRow>("SELECT * FROM marketplace.skills WHERE id = $1")
        .bind(id)
        .fetch_optional(pool)
        .await
}

/// Install an item: create the brain skill for the personality (`None`: for
/// all of them), unless it already has one or a global one covers it, and set
/// the catalog's flag. `false` if there is no such item.
pub async fn install_item(
    pool: &PgPool,
    id: &str,
    personality_id: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    // This also locks the item, so two installs at once make one skill.
    let item: Option<(String, Option<String>)> = sqlx::query_as(
        "UPDATE marketplace.skills SET installed = true WHERE id = $1 RETURNING source, category",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((source, category)) = item else {
        return Ok(false);
    };
    if category.as_deref() != Some(THEME) {
        sqlx::query(
            "INSERT INTO brain.skills (id, name, description, instructions, tools,
                 trigger_patterns, use_when, do_not_use_when, success_criteria,
                 mcp_tools_allowed, routing, autonomy_level, output_schema, enabled, source,
                 status, personality_id, usage_count, created_at, updated_at)
             SELECT $2, m.name, COALESCE(m.description, ''), COALESCE(m.instructions, ''),
                    COALESCE(m.tools, '[]'), COALESCE(m.trigger_patterns, '[]'), m.use_when,
                    m.do_not_use_when, m.success_criteria, m.mcp_tools_allowed, m.routing,
                    m.autonomy_level, m.output_schema, true, $3, 'active', $4, 0, $5, $5
             FROM marketplace.skills m
             WHERE m.id = $1
               AND NOT EXISTS (SELECT 1 FROM brain.skills b
                               WHERE b.name = m.name AND b.source = $3
                                 AND (b.personality_id IS NULL OR b.personality_id = $4))",
        )
        .bind(id)
        .bind(uuid::Uuid::now_v7().to_string())
        .bind(brain_source(&source))
        .bind(personality_id)
        .bind(now_ms())
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(true)
}

/// Uninstall an item: remove the brain skill of the personality (`None`: all
/// of them), and clear the catalog's flag when nobody has it any more.
/// `false` if there is no such item.
pub async fn uninstall_item(
    pool: &PgPool,
    id: &str,
    personality_id: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let item: Option<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT name, source, category FROM marketplace.skills WHERE id = $1 FOR UPDATE",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some((name, source, category)) = item else {
        return Ok(false);
    };
    if category.as_deref() == Some(THEME) {
        // The brain skills of that name belong to another item.
        sqlx::query("UPDATE marketplace.skills SET installed = false WHERE id = $1")
            .bind(id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        return Ok(true);
    }
    let source = brain_source(&source);
    sqlx::query(
        "DELETE FROM brain.skills
         WHERE name = $1 AND source = $2 AND ($3::text IS NULL OR personality_id = $3)",
    )
    .bind(&name)
    .bind(source)
    .bind(personality_id)
    .execute(&mut *tx)
    .await?;
    clear_flag_if_unused(&mut tx, &name, source).await?;
    tx.commit().await?;
    Ok(true)
}

/// Lock the catalog items the brain skill `id` can have come from. Whoever
/// changes both tables starts with the catalog, so none waits for the other in
/// a circle, and the last copy to go sees that it is the last.
pub(super) async fn lock_items_of_skill(
    conn: &mut sqlx::PgConnection,
    id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "SELECT m.id FROM marketplace.skills m JOIN brain.skills b ON b.name = m.name
         WHERE b.id = $1 AND b.source IN ('marketplace', 'community')
         ORDER BY m.id FOR UPDATE OF m",
    )
    .bind(id)
    .execute(conn)
    .await?;
    Ok(())
}

/// Clear the installed flag of the items named `name` when no brain skill
/// made from them is left. `source` is the brain skill's. A theme keeps its
/// flag: no brain skill is made from one.
pub(super) async fn clear_flag_if_unused(
    conn: &mut sqlx::PgConnection,
    name: &str,
    source: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "UPDATE marketplace.skills SET installed = false
         WHERE name = $1 AND installed AND (source = 'community') = ($2 = 'community')
           AND category IS DISTINCT FROM 'theme'
           AND NOT EXISTS (SELECT 1 FROM brain.skills WHERE name = $1 AND source = $2)",
    )
    .bind(name)
    .bind(source)
    .execute(conn)
    .await?;
    Ok(())
}

/// A catalog item as the community repository describes it.
#[derive(Debug)]
pub struct CommunityItem {
    pub name: String,
    pub description: String,
    pub version: String,
    pub author: String,
    pub author_info: Option<serde_json::Value>,
    pub category: String,
    pub tags: serde_json::Value,
    pub instructions: String,
    pub tools: serde_json::Value,
    pub trigger_patterns: serde_json::Value,
    pub use_when: String,
    pub do_not_use_when: String,
    pub success_criteria: String,
    pub mcp_tools_allowed: serde_json::Value,
    pub routing: &'static str,
    pub autonomy_level: &'static str,
}

impl Default for CommunityItem {
    fn default() -> Self {
        let empty = || serde_json::json!([]);
        Self {
            name: String::new(),
            description: String::new(),
            version: String::new(),
            author: String::new(),
            author_info: None,
            category: String::new(),
            tags: empty(),
            instructions: String::new(),
            tools: empty(),
            trigger_patterns: empty(),
            use_when: String::new(),
            do_not_use_when: String::new(),
            success_criteria: String::new(),
            mcp_tools_allowed: empty(),
            routing: "fuzzy",
            autonomy_level: "L1",
        }
    }
}

/// Add a community item or bring the known one of that name up to date (it
/// keeps its id and installed flag). A skill, a theme and a personality may
/// share a name: the row of the same category is taken first, and never one
/// of `taken`, the rows this sync already wrote. Returns the row's id and
/// whether it is new.
pub async fn upsert_community_item(
    pool: &PgPool,
    item: &CommunityItem,
    taken: &[String],
) -> Result<(String, bool), sqlx::Error> {
    let known: Option<String> = sqlx::query_scalar(
        "SELECT id FROM marketplace.skills
         WHERE name = $1 AND source = 'community' AND NOT (id = ANY($2))
         ORDER BY (category IS NOT DISTINCT FROM $3) DESC, id LIMIT 1",
    )
    .bind(&item.name)
    .bind(taken)
    .bind(&item.category)
    .fetch_optional(pool)
    .await?;
    let is_new = known.is_none();
    let id = known.unwrap_or_else(|| uuid::Uuid::now_v7().to_string());
    sqlx::query(
        "INSERT INTO marketplace.skills (id, name, description, version, author, author_info,
             category, tags, instructions, tools, trigger_patterns, use_when, do_not_use_when,
             success_criteria, mcp_tools_allowed, routing, autonomy_level, source, installed,
             download_count, published_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
                 'community', false, 0, $18, $18)
         ON CONFLICT (id) DO UPDATE SET
             description = EXCLUDED.description, version = EXCLUDED.version,
             author = EXCLUDED.author, author_info = EXCLUDED.author_info,
             category = EXCLUDED.category, tags = EXCLUDED.tags,
             instructions = EXCLUDED.instructions, tools = EXCLUDED.tools,
             trigger_patterns = EXCLUDED.trigger_patterns, use_when = EXCLUDED.use_when,
             do_not_use_when = EXCLUDED.do_not_use_when,
             success_criteria = EXCLUDED.success_criteria,
             mcp_tools_allowed = EXCLUDED.mcp_tools_allowed, routing = EXCLUDED.routing,
             autonomy_level = EXCLUDED.autonomy_level, updated_at = EXCLUDED.updated_at",
    )
    .bind(&id)
    .bind(&item.name)
    .bind(&item.description)
    .bind(&item.version)
    .bind(&item.author)
    .bind(&item.author_info)
    .bind(&item.category)
    .bind(&item.tags)
    .bind(&item.instructions)
    .bind(&item.tools)
    .bind(&item.trigger_patterns)
    .bind(&item.use_when)
    .bind(&item.do_not_use_when)
    .bind(&item.success_criteria)
    .bind(&item.mcp_tools_allowed)
    .bind(item.routing)
    .bind(item.autonomy_level)
    .bind(now_ms())
    .execute(pool)
    .await?;
    Ok((id, is_new))
}

/// Remove the community items that are not among `keep`; the brain skills
/// installed from them stay. Returns how many there were.
pub async fn delete_community_items_except(
    pool: &PgPool,
    keep: &[String],
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "DELETE FROM marketplace.skills WHERE source = 'community' AND NOT (id = ANY($1))",
    )
    .bind(keep)
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}

#[allow(clippy::too_many_arguments)]
pub async fn publish_item(
    pool: &PgPool,
    id: &str,
    name: &str,
    description: Option<&str>,
    version: Option<&str>,
    category: Option<&str>,
    tools: &serde_json::Value,
    instructions: Option<&str>,
) -> Result<MarketplaceSkillRow, sqlx::Error> {
    let now = now_ms();
    sqlx::query_as::<_, MarketplaceSkillRow>(
        "INSERT INTO marketplace.skills (id, name, description, version, category, tags, tools, instructions, source, published_at, updated_at) VALUES ($1, $2, $3, $4, $5, '[]', $6, $7, 'local', $8, $8) RETURNING *",
    )
    .bind(id).bind(name).bind(description).bind(version).bind(category)
    .bind(tools).bind(instructions).bind(now)
    .fetch_one(pool).await
}

/// Community skills synced into the marketplace (themes and personalities
/// excluded), and when a sync last ran: every sync rewrites the community
/// rows' `updated_at`, so the newest one is that time.
pub async fn community_status(pool: &PgPool) -> Result<(i64, Option<i64>), sqlx::Error> {
    sqlx::query_as(
        "SELECT COUNT(*) FILTER (WHERE category IS DISTINCT FROM 'theme'
                                 AND NOT starts_with(COALESCE(category, ''), 'personality:')),
                MAX(updated_at)
         FROM marketplace.skills WHERE source = 'community'",
    )
    .fetch_one(pool)
    .await
}

/// A community personality as the sync stored it: a community row whose
/// category is `personality:{category}` and whose instructions hold the
/// personality's markdown (frontmatter and system prompt).
#[derive(Debug, Clone, sqlx::FromRow)]
pub struct CommunityPersonalityRow {
    pub id: String,
    pub name: String,
    pub description: Option<String>,
    pub author: Option<String>,
    pub version: Option<String>,
    pub category: Option<String>,
    pub instructions: Option<String>,
}

pub async fn list_community_personalities(
    pool: &PgPool,
) -> Result<Vec<CommunityPersonalityRow>, sqlx::Error> {
    sqlx::query_as::<_, CommunityPersonalityRow>(
        "SELECT id, name, description, author, version, category, instructions
         FROM marketplace.skills
         WHERE source = 'community' AND starts_with(category, 'personality:')
         ORDER BY category, name",
    )
    .fetch_all(pool)
    .await
}

pub async fn get_community_personality(
    pool: &PgPool,
    id: &str,
) -> Result<Option<CommunityPersonalityRow>, sqlx::Error> {
    sqlx::query_as::<_, CommunityPersonalityRow>(
        "SELECT id, name, description, author, version, category, instructions
         FROM marketplace.skills
         WHERE id = $1 AND source = 'community' AND starts_with(category, 'personality:')",
    )
    .bind(id)
    .fetch_optional(pool)
    .await
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}
