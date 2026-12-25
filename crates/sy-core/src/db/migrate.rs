//! The shipped schema, embedded in the binary and applied at boot.
//!
//! Applied files are recorded in `schema_migrations`, the table the TS runner
//! kept, so a database either of them set up is not migrated twice.

use sqlx::{Connection, PgConnection, PgPool};

macro_rules! migrations {
    ($($id:literal),* $(,)?) => {
        &[$(($id, include_str!(concat!(
            "../../../../packages/core/src/storage/migrations/", $id, ".sql"
        )))),*]
    };
}

/// `(id, SQL)` in the order they are applied. Every `.sql` file of that
/// directory belongs here and in its `manifest.ts`; each is safe to repeat.
pub const MIGRATIONS: &[(&str, &str)] =
    migrations!["001_community", "002_pro", "003_enterprise", "004_sy_core"];

/// Apply what has not been applied yet and return the ids that failed. Each
/// failure is logged; the rest still run, since later files add things that do
/// not depend on every earlier one, and a failed file is tried again at the
/// next boot. `Err` means the database could not be asked at all.
pub async fn run(
    pool: &PgPool,
    migrations: &[(&'static str, &'static str)],
) -> Result<Vec<&'static str>, sqlx::Error> {
    // A connection of its own: the files change session settings, and may run
    // longer than the pool's statement timeout.
    let mut conn = PgConnection::connect_with(&pool.connect_options()).await?;
    // One instance at a time, from the table on: IF NOT EXISTS does not keep two
    // that boot together from colliding. Released when the connection closes.
    sqlx::query("SELECT pg_advisory_lock(hashtext('secureyeoman_migrations'))")
        .execute(&mut conn)
        .await?;
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS schema_migrations (
             id TEXT PRIMARY KEY,
             applied_at BIGINT NOT NULL
         )",
    )
    .execute(&mut conn)
    .await?;
    let applied: Vec<String> = sqlx::query_scalar("SELECT id FROM schema_migrations")
        .fetch_all(&mut conn)
        .await?;

    let mut failed = Vec::new();
    for &(id, sql) in migrations {
        if applied.iter().any(|a| a == id) {
            continue;
        }
        match apply(&mut conn, id, sql).await {
            Ok(()) => tracing::info!(migration = id, "migration applied"),
            Err(e) => {
                tracing::error!(migration = id, error = %e, "migration failed: the schema is incomplete");
                failed.push(id);
            }
        }
    }
    conn.close().await?;
    Ok(failed)
}

/// Run one file and record it, both or neither.
async fn apply(
    conn: &mut PgConnection,
    id: &'static str,
    sql: &'static str,
) -> Result<(), sqlx::Error> {
    let mut tx = conn.begin().await?;
    sqlx::raw_sql(sql).execute(&mut *tx).await?;
    sqlx::query(
        "INSERT INTO schema_migrations (id, applied_at)
         VALUES ($1, (extract(epoch FROM now()) * 1000)::bigint)",
    )
    .bind(id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A file left out of either list would never reach a deployed database.
    #[test]
    fn every_shipped_migration_is_embedded_and_listed_in_order() {
        let dir = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../packages/core/src/storage/migrations"
        );
        let mut on_disk: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .filter_map(|e| e.unwrap().file_name().into_string().ok())
            .filter_map(|name| name.strip_suffix(".sql").map(str::to_string))
            .collect();
        on_disk.sort();
        let embedded: Vec<&str> = MIGRATIONS.iter().map(|(id, _)| *id).collect();
        assert_eq!(embedded, on_disk);
        let manifest = std::fs::read_to_string(format!("{dir}/manifest.ts")).unwrap();
        for id in embedded {
            assert!(manifest.contains(&format!("id: '{id}'")), "{id}");
        }
    }
}
