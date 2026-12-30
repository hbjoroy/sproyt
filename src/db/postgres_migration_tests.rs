use super::{PgPool, PgPoolOptions, run_migrations};
use sqlx::{migrate::Migration, postgres::PgConnectOptions};
use uuid::Uuid;

const CANONICAL_81: &str = "9a9874153860cb492da8fd7fd7cd51f4be18fe26ad8d1e91e4ec5aed761b7c451fdd7b5940e8a7a136cca6b08e0b5d8d";
const DEPLOYED_81: &str = "5526afe8feaf070f6c90bbb57ffe7d95f7fc121a68ddb54308f2731d243b1bcce8d39a00dbf2c96a75f716eb141898eb";

async fn old_ledger(pool: &PgPool) -> serde_json::Value {
    sqlx::query_scalar(
        "select jsonb_agg(to_jsonb(m) order by version) from _sqlx_migrations m where version<=81",
    )
    .fetch_one(pool)
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "requires an isolated loopback PostgreSQL in SPROYT_POSTGRES_TEST_URL"]
async fn postgres_historical_0081_checksum_compatibility() {
    let url = std::env::var("SPROYT_POSTGRES_TEST_URL").unwrap();
    let target = reqwest::Url::parse(&url).unwrap();
    assert!(matches!(
        target.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]")
    ));
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    for case in ["canonical", "deployed", "unknown", "other_migration"] {
        // Each case is installed by SQLx from genuine SQL in a fresh private schema.
        let schema = format!("intake_migration_{}", Uuid::now_v7().simple());
        sqlx::query(&format!("create schema {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let opts = url
            .parse::<PgConnectOptions>()
            .unwrap()
            .options([("search_path", schema.as_str())]);
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        let mut previous = sqlx::migrate!("./migrations/postgres");
        previous.migrations.to_mut().retain(|m| m.version <= 81);
        for migration in previous.migrations.to_mut() {
            let sql = match (case, migration.version) {
                ("deployed" | "other_migration", 81) => {
                    migration.sql.replace("\r\n", "\n").replace('\n', "\r\n")
                }
                ("unknown", 81) | ("other_migration", 80) => {
                    format!("-- Unexpected historical content\n{}", migration.sql)
                }
                _ => continue,
            };
            *migration = Migration::new(
                migration.version,
                migration.description.clone(),
                migration.migration_type,
                sql.into(),
                migration.no_tx,
            );
        }
        previous.run(&pool).await.unwrap();
        let checksum: String = sqlx::query_scalar(
            "select encode(checksum,'hex') from _sqlx_migrations where version=81",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        match case {
            "canonical" => assert_eq!(checksum, CANONICAL_81),
            "unknown" => assert!(checksum != CANONICAL_81 && checksum != DEPLOYED_81),
            _ => assert_eq!(checksum, DEPLOYED_81),
        }
        let before = old_ledger(&pool).await;
        let allowed = matches!(case, "canonical" | "deployed");
        for _ in 0..2 {
            let result = run_migrations(&pool).await;
            assert_eq!(result.is_ok(), allowed, "{case}: {result:?}");
            assert_eq!(
                old_ledger(&pool).await,
                before,
                "historical ledger changed for {case}"
            );
            let state: (bool, bool) = sqlx::query_as(
                "select exists(select 1 from _sqlx_migrations where version=82 and success),
                to_regclass('feedback_intakes') is not null",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            assert_eq!(state, (allowed, allowed), "{case}");
        }
        pool.close().await;
        sqlx::query(&format!("drop schema {schema} cascade"))
            .execute(&admin)
            .await
            .unwrap();
    }
    admin.close().await;
}

#[tokio::test]
#[ignore = "requires an isolated loopback PostgreSQL in SPROYT_POSTGRES_TEST_URL"]
async fn postgres_family_foundation_from_current_schema() {
    let url = std::env::var("SPROYT_POSTGRES_TEST_URL").unwrap();
    let target = reqwest::Url::parse(&url).unwrap();
    assert!(matches!(
        target.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]")
    ));
    let admin = PgPoolOptions::new()
        .max_connections(1)
        .connect(&url)
        .await
        .unwrap();
    use crate::domain::{ChannelId, ChatRepository, MessageBody, SendMessage, UserId};
    for deployed_checksum in [false, true] {
        let schema = format!("family_current_{}", Uuid::now_v7().simple());
        sqlx::query(&format!("create schema {schema}"))
            .execute(&admin)
            .await
            .unwrap();
        let opts = url
            .parse::<PgConnectOptions>()
            .unwrap()
            .options([("search_path", schema.as_str())]);
        let pool = PgPoolOptions::new()
            .max_connections(3)
            .connect_with(opts.clone())
            .await
            .unwrap();
        // Reproduce a database that skipped the family migration, with every
        // other migration in place. 0087 repairs a column from 0071, so it
        // belongs to the same upgrade.
        let mut previous = sqlx::migrate!("./migrations/postgres");
        previous
            .migrations
            .to_mut()
            .retain(|m| !matches!(m.version, 71 | 87));
        if deployed_checksum {
            let migration = previous
                .migrations
                .to_mut()
                .iter_mut()
                .find(|m| m.version == 81)
                .unwrap();
            let sql = migration.sql.replace("\r\n", "\n").replace('\n', "\r\n");
            *migration = Migration::new(
                migration.version,
                migration.description.clone(),
                migration.migration_type,
                sql.into(),
                migration.no_tx,
            );
        }
        previous.run(&pool).await.unwrap();
        let ledger_sql = "select jsonb_agg(to_jsonb(m) order by version)
                          from _sqlx_migrations m where version not in (71,87)";
        let ledger: serde_json::Value = sqlx::query_scalar(ledger_sql)
            .fetch_one(&pool)
            .await
            .unwrap();
        let repository = super::PostgresChatRepository::connect_with_pool(&url, pool.clone())
            .await
            .unwrap();
        // The inactive foundation must not make existing application paths
        // depend on new tables or the membership-epoch columns.
        let suffix = format!("family-{deployed_checksum}");
        crate::db::verify_repository_contract(&repository, &suffix).await;
        let files = "select pg_relation_filenode('channel_memberships'::regclass)::bigint,
                            pg_relation_filenode('circle_memberships'::regclass)::bigint";
        let before: (i64, i64) = sqlx::query_as(files).fetch_one(&pool).await.unwrap();
        let migration_pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(opts.clone())
            .await
            .unwrap();
        let mut blocker = pool.begin().await.unwrap();
        sqlx::query("lock table channel_memberships in access share mode")
            .execute(&mut *blocker)
            .await
            .unwrap();
        // The two-second DDL timeout must roll back the complete migration,
        // including its new tables and ledger entry, and permit a clean retry.
        assert!(run_migrations(&migration_pool).await.is_err());
        // Match db::migrate: closing the failed command connection also
        // releases the session advisory lock before the next command.
        migration_pool.close().await;
        let partial: (bool, bool) = sqlx::query_as(
            "select to_regclass('app_bindings') is not null,
                    exists(select 1 from _sqlx_migrations where version=71)",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(partial, (false, false));
        blocker.rollback().await.unwrap();
        let migration_pool = PgPoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .unwrap();
        for _ in 0..2 {
            run_migrations(&migration_pool).await.unwrap();
            let unchanged: serde_json::Value = sqlx::query_scalar(ledger_sql)
                .fetch_one(&pool)
                .await
                .unwrap();
            assert_eq!(unchanged, ledger, "historical migration ledger changed");
            let after: (i64, i64) = sqlx::query_as(files).fetch_one(&pool).await.unwrap();
            assert_eq!(after, before, "membership tables were rewritten");
        }
        // Unchanged application queries can still read and write the same
        // pre-upgrade conversation after the additive migration.
        repository.health_check().await.unwrap();
        let channel: Uuid = sqlx::query_scalar("select id from channels where slug=$1")
            .bind(format!("contract-{suffix}"))
            .fetch_one(&pool)
            .await
            .unwrap();
        repository
            .append_message_idempotent(
                SendMessage {
                    actor: UserId::named(format!("contract-actor-{suffix}")),
                    channel_id: ChannelId::from_uuid(channel),
                    parent_message_id: None,
                    body: MessageBody::new("message after family migration").unwrap(),
                },
                "family-upgrade-write".into(),
            )
            .await
            .unwrap();
        migration_pool.close().await;
        drop(repository);
        pool.close().await;
        sqlx::query(&format!("drop schema {schema} cascade"))
            .execute(&admin)
            .await
            .unwrap();
    }
    admin.close().await;
}
