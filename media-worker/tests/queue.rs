//! SQL contract written by the producer at 7151bb7. The fixture deliberately
//! lives outside the server tree so a worker build has no app dependencies.
use sproyt_media::{PREVIEW_MAX_BYTES, Store, UploadError, preview::PreviewQueue};
use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use std::{path::Path, process::Command};

#[tokio::test]
async fn crash_after_claim() {
    let Some(path) = std::env::var_os("SPROYT_TEST_CRASH_DATABASE") else {
        return;
    };
    let db = open(Path::new(&path)).await;
    let queue = PreviewQueue {
        store: Store::Sqlite(db),
    };
    queue.claim_preview().await.unwrap().expect("v1 job");
    // Skip destructors and graceful shutdown after the durable commit.
    std::process::exit(77);
}

async fn open(path: &Path) -> sqlx::SqlitePool {
    SqlitePoolOptions::new()
        .max_connections(1)
        .connect_with(
            SqliteConnectOptions::new()
                .filename(path)
                .create_if_missing(true),
        )
        .await
        .unwrap()
}

#[tokio::test]
async fn v1_producer_survives_crash_and_publishes_once() {
    let path = std::env::temp_dir().join(format!(
        "sproyt-queue-{}-{}.sqlite",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    let db = open(&path).await;
    sqlx::raw_sql("
        create table media_upload_budget(id integer primary key, revision integer);
        insert into media_upload_budget values(1,0);
        create table media_objects(id text primary key, size_bytes integer, sha256 text);
        create table media_uploads(id text, state text, media_id text);
        create table media_upload_chunks(upload_id text,chunk_index integer,content blob);
        create table media_preview_jobs(media_id text primary key, available_at integer,
          state text default 'pending', attempts integer default 0, lease_token text, lease_until integer, last_error text default '', derivative_version integer default 1);
        create table media_variants(media_id text,variant text,content_type text,size_bytes integer,width integer,height integer,content blob,created_at text,primary key(media_id,variant));
        insert into media_objects values('018fb82c-9b18-7c45-bc53-eae66fd37840',1,'opaque');
        insert into media_uploads select 'upload','complete',id from media_objects;
        insert into media_upload_chunks values('upload',0,x'ff');
        insert into media_preview_jobs(media_id,available_at) values('018fb82c-9b18-7c45-bc53-eae66fd37840',0);
    ").execute(&db).await.unwrap();
    let exit = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "crash_after_claim"])
        .env("SPROYT_TEST_CRASH_DATABASE", &path)
        .status()
        .unwrap();
    assert_eq!(exit.code(), Some(77));
    let queue = PreviewQueue {
        store: Store::Sqlite(db.clone()),
    };
    assert!(queue.claim_preview().await.unwrap().is_none());
    let old_token: String = sqlx::query_scalar("select lease_token from media_preview_jobs")
        .fetch_one(&db)
        .await
        .unwrap();
    sqlx::query("update media_preview_jobs set lease_until=0")
        .execute(&db)
        .await
        .unwrap();
    let job = queue.claim_preview().await.unwrap().unwrap();
    let mut stale = job.clone();
    stale.token = old_token.parse().unwrap();
    assert!(matches!(
        queue.preview_chunk(&stale, 0).await,
        Err(UploadError::Conflict)
    ));
    assert!(matches!(
        queue.publish_preview(&stale, vec![3], 1, 1).await,
        Err(UploadError::Conflict)
    ));
    assert_eq!(queue.preview_chunk(&job, 0).await.unwrap(), vec![255]);
    assert!(matches!(
        queue
            .publish_preview(&job, vec![0; PREVIEW_MAX_BYTES + 1], 1, 1)
            .await,
        Err(UploadError::Invalid)
    ));
    queue.publish_preview(&job, vec![1], 1, 1).await.unwrap();
    assert!(matches!(
        queue.publish_preview(&job, vec![2], 1, 1).await,
        Err(UploadError::Conflict)
    ));
    assert!(queue.claim_preview().await.unwrap().is_none());
    let rows: Vec<(i64, String, Vec<u8>)> = sqlx::query_as(
        "select attempts,state,content from media_preview_jobs join media_variants using(media_id)",
    )
    .fetch_all(&db)
    .await
    .unwrap();
    assert_eq!(rows, vec![(2, "ready".into(), vec![1])]);
    db.close().await;
    std::fs::remove_file(path).unwrap();
}
