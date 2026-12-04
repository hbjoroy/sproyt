use super::*;
use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::IntoResponse,
};
use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

#[derive(Default)]
struct MockHeart {
    definition: Uuid,
    definition_missing: bool,
    published_count: usize,
    wrong_definition: bool,
    starts: BTreeMap<String, Value>,
    tasks: BTreeMap<Uuid, Value>,
    receipts: BTreeMap<String, (Value, Value)>,
    lose_start: bool,
    lose_completion: bool,
    completion_count: usize,
}

async fn heart(
    State(state): State<Arc<Mutex<MockHeart>>>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    bytes: Bytes,
) -> axum::response::Response {
    let body: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    let mut state = state.lock().unwrap();
    let path = uri.path();
    let json = |v: Value| axum::Json(v).into_response();
    let missing = || StatusCode::NOT_FOUND.into_response();
    if path == "/api/v2/definitions" && method == Method::POST {
        assert_eq!(bytes.as_ref(), FLOW.as_bytes());
        assert_eq!(headers["Content-Type"], "text/plain");
        state.published_count += 1;
        state.definition_missing = false;
        return json(json!({"id":state.definition}));
    }
    if path.starts_with("/api/v2/definitions/") {
        if state.definition_missing {
            return missing();
        }
        if state.wrong_definition {
            return json(
                json!({"id":state.definition,"definition":{"namespace":NAMESPACE,"name":NAME,"version":VERSION,"runtime":"v2"}}),
            );
        }
        return json(
            json!({"id":state.definition,"definition":serde_json::from_str::<Value>(FLOW_JSON).unwrap()}),
        );
    }
    if path.starts_with("/api/v2/instance-starts/") {
        assert_eq!(headers["X-Heart-Client"], CLIENT);
        return state
            .starts
            .get(path.rsplit('/').next().unwrap())
            .cloned()
            .map(json)
            .unwrap_or_else(missing);
    }
    if path == "/api/v2/instances" && method == Method::POST {
        assert_eq!(headers["X-Heart-Client"], CLIENT);
        let key = headers["Idempotency-Key"].to_str().unwrap().to_owned();
        let definition = state.definition;
        let instance = state.starts.entry(key).or_insert_with(|| json!({"id":Uuid::now_v7(),"definition_id":definition,"namespace":NAMESPACE,"runtime":"v2","status":"waiting","input_metadata":body["input_metadata"]})).clone();
        if std::mem::take(&mut state.lose_start) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        return json(json!({"instance":instance,"replayed":false}));
    }
    if path.starts_with("/api/v2/instances/") {
        return state
            .starts
            .values()
            .find(|v| v["id"].as_str() == path.rsplit('/').next())
            .cloned()
            .map(json)
            .unwrap_or_else(missing);
    }
    if path == "/api/v2/user-tasks" {
        let instance: String = uri
            .query()
            .unwrap()
            .strip_prefix("instance_id=")
            .unwrap()
            .into();
        return json(Value::Array(
            state
                .tasks
                .values()
                .filter(|t| t["instance_id"] == instance)
                .cloned()
                .collect(),
        ));
    }
    if path.starts_with("/api/v2/user-tasks/") {
        let part = path
            .trim_start_matches("/api/v2/user-tasks/")
            .split('/')
            .next()
            .unwrap();
        let id = Uuid::parse_str(part).unwrap();
        if method == Method::GET {
            return state
                .tasks
                .get(&id)
                .cloned()
                .map(json)
                .unwrap_or_else(missing);
        }
        assert_eq!(headers["X-Heart-Client"], CLIENT);
        let key = headers["Idempotency-Key"].to_str().unwrap().to_owned();
        if let Some((command, receipt)) = state.receipts.get(&key) {
            return if command == &json!({"task_id":id,"body":body}) {
                json(receipt.clone())
            } else {
                StatusCode::CONFLICT.into_response()
            };
        }
        let task = state.tasks.get_mut(&id).unwrap();
        if task["status"] != "pending" {
            return StatusCode::CONFLICT.into_response();
        }
        task["status"] = json!("completed");
        task["result_metadata"] = body["result_metadata"].clone();
        let receipt = json!({"task":task.clone(),"replayed":false});
        state
            .receipts
            .insert(key, (json!({"task_id":id,"body":body}), receipt.clone()));
        state.completion_count += 1;
        if std::mem::take(&mut state.lose_completion) {
            return StatusCode::SERVICE_UNAVAILABLE.into_response();
        }
        return json(receipt);
    }
    missing()
}

struct Fixture {
    pool: SqlitePool,
    service: WorkItems,
    owner: UserId,
    agent: UserId,
    outsider: UserId,
    command: FactoryStart,
    heart: Arc<Mutex<MockHeart>>,
    server: tokio::task::JoinHandle<()>,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.server.abort();
    }
}

impl Fixture {
    async fn new() -> Self {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations/sqlite")
            .run(&pool)
            .await
            .unwrap();
        let owner = UserId::from_uuid(Uuid::now_v7());
        let agent = UserId::from_uuid(Uuid::now_v7());
        let outsider = UserId::from_uuid(Uuid::now_v7());
        for (id, kind) in [(&owner, "human"), (&agent, "agent"), (&outsider, "human")] {
            sqlx::query("insert into users(id,kind,display_name) values(?,?,'Tester')")
                .bind(id.to_string())
                .bind(kind)
                .execute(&pool)
                .await
                .unwrap();
        }
        let circle = Uuid::now_v7();
        let channel = Uuid::now_v7();
        let source = Uuid::now_v7();
        let app = Uuid::now_v7();
        let binding = Uuid::now_v7();
        sqlx::query("insert into circles(id,slug,name,created_by) values(?,?,'Rocket-admins',?)")
            .bind(circle.to_string())
            .bind(circle.to_string())
            .bind(owner.to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("insert into channels(id,slug,name,kind,created_by,circle_id) values(?,?,'Programvarefabrikk','private',?,?)").bind(channel.to_string()).bind(channel.to_string()).bind(owner.to_string()).bind(circle.to_string()).execute(&pool).await.unwrap();
        for id in [&owner, &agent, &outsider] {
            sqlx::query(
                "insert into channel_memberships(channel_id,user_id,role) values(?,?,'member')",
            )
            .bind(channel.to_string())
            .bind(id.to_string())
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query("insert into messages(id,channel_id,sender_id,sender_display_name,sequence,body) values(?,?,?,'Tester',1,'Prøv ein konkret funksjon')").bind(source.to_string()).bind(channel.to_string()).bind(owner.to_string()).execute(&pool).await.unwrap();
        sqlx::query("insert into work_applications(id,owner_circle_id,key,name,enabled,updated_by,created_at,updated_at) values(?,?,'programvarefabrikk','Programvarefabrikken',1,?,1,1)").bind(app.to_string()).bind(circle.to_string()).bind(owner.to_string()).execute(&pool).await.unwrap();
        sqlx::query("insert into channel_process_bindings(id,channel_id,process_key,namespace,definition_name,definition_version,enabled,updated_by,updated_at) values(?,?,'software-delivery','programvarefabrikk','software-delivery','1.0.0',1,?,1)").bind(binding.to_string()).bind(channel.to_string()).bind(owner.to_string()).execute(&pool).await.unwrap();
        sqlx::query(
            "insert into channel_process_applications(binding_id,application_id) values(?,?)",
        )
        .bind(binding.to_string())
        .bind(app.to_string())
        .execute(&pool)
        .await
        .unwrap();
        let heart = Arc::new(Mutex::new(MockHeart {
            definition: Uuid::now_v7(),
            ..Default::default()
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = Router::new()
            .fallback(heart_handler())
            .with_state(heart.clone());
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let service = WorkItems {
            store: Store::Sqlite(pool.clone()),
            heart_url: Some(base),
            factory_heart_url: None,
            vllm_url: None,
            vllm_key: None,
            http: reqwest::Client::new(),
            github: None,
            supplements_enabled: false,
        };
        Self {
            pool,
            service,
            owner,
            agent,
            outsider,
            command: FactoryStart {
                channel_id: channel,
                source_message_id: source,
                request_id: Uuid::now_v7(),
                title: "Prøvesak".into(),
            },
            heart,
            server,
        }
    }
    async fn start(&self) -> FactoryCase {
        self.service
            .factory_start_with_admission(
                self.agent.clone(),
                self.owner.clone(),
                self.command.clone(),
                true,
            )
            .await
            .unwrap()
    }
    fn task(&self, case: &FactoryCase) -> Uuid {
        let mut heart = self.heart.lock().unwrap();
        let instance = heart.starts.get(&case.id.to_string()).unwrap().clone();
        let id = Uuid::now_v7();
        let mut metadata = instance["input_metadata"].clone();
        metadata["results"] = json!({"agent-work":{"activation_id":Uuid::now_v7(),"value":{"status":"needs-user","question":"Prøv med ein annan brukar","criteria":["Begge ser svaret"]}}});
        heart.tasks.insert(id,json!({"id":id,"instance_id":instance["id"],"namespace":NAMESPACE,"node_id":"user-input","assignee_id":self.owner.to_string(),"status":"pending","scope":null,"metadata":metadata,"result_metadata":null}));
        id
    }
}
fn heart_handler() -> axum::routing::MethodRouter<Arc<Mutex<MockHeart>>> {
    axum::routing::any(heart)
}

#[tokio::test]
#[ignore = "requires SPROYT_FACTORY_TEST_DATABASE_URL pointing at the isolated local test database"]
async fn factory_postgres_admission_recovery_and_completion_contract() {
    // Only an explicitly provided, isolated test database may be migrated.
    let url = std::env::var("SPROYT_FACTORY_TEST_DATABASE_URL")
        .expect("explicit isolated PostgreSQL test database");
    let parsed = reqwest::Url::parse(&url).unwrap();
    assert_eq!(parsed.host_str(), Some("127.0.0.1"));
    assert_eq!(parsed.path(), "/sproyt_factory_test");
    let mut f = Fixture::new().await;
    let pg = sqlx::postgres::PgPoolOptions::new()
        .max_connections(2)
        .connect(&url)
        .await
        .unwrap();
    sqlx::migrate!("./migrations/postgres")
        .run(&pg)
        .await
        .unwrap();
    for (id, kind) in [
        (&f.owner, "human"),
        (&f.agent, "agent"),
        (&f.outsider, "human"),
    ] {
        sqlx::query("insert into users(id,kind,display_name) values($1,$2,'Factory tester')")
            .bind(*id.as_uuid())
            .bind(kind)
            .execute(&pg)
            .await
            .unwrap();
    }
    let circle = Uuid::now_v7();
    let app = Uuid::now_v7();
    let binding = Uuid::now_v7();
    sqlx::query("insert into circles(id,slug,name,created_by) values($1,$2,'Rocket-admins',$3)")
        .bind(circle)
        .bind(circle.to_string())
        .bind(*f.owner.as_uuid())
        .execute(&pg)
        .await
        .unwrap();
    sqlx::query("insert into channels(id,slug,name,kind,created_by,circle_id) values($1,$2,'Programvarefabrikk','private',$3,$4)").bind(f.command.channel_id).bind(f.command.channel_id.to_string()).bind(*f.owner.as_uuid()).bind(circle).execute(&pg).await.unwrap();
    for id in [&f.owner, &f.agent, &f.outsider] {
        sqlx::query(
            "insert into channel_memberships(channel_id,user_id,role) values($1,$2,'member')",
        )
        .bind(f.command.channel_id)
        .bind(*id.as_uuid())
        .execute(&pg)
        .await
        .unwrap();
    }
    sqlx::query("insert into messages(id,channel_id,sender_id,sender_display_name,sequence,body) values($1,$2,$3,'Tester',1,'Konkret prøvesak')").bind(f.command.source_message_id).bind(f.command.channel_id).bind(*f.owner.as_uuid()).execute(&pg).await.unwrap();
    sqlx::query("insert into work_applications(id,owner_circle_id,key,name,enabled,updated_by) values($1,$2,'programvarefabrikk','Programvarefabrikken',true,$3) on conflict(key) do update set enabled=true returning id").bind(app).bind(circle).bind(*f.owner.as_uuid()).fetch_one(&pg).await.unwrap();
    // A fresh test database has no other factory application.
    let app: Uuid =
        sqlx::query_scalar("select id from work_applications where key='programvarefabrikk'")
            .fetch_one(&pg)
            .await
            .unwrap();
    sqlx::query("insert into channel_process_bindings(id,channel_id,process_key,namespace,definition_name,definition_version,enabled,updated_by) values($1,$2,'software-delivery','programvarefabrikk','software-delivery','1.0.0',true,$3)").bind(binding).bind(f.command.channel_id).bind(*f.owner.as_uuid()).execute(&pg).await.unwrap();
    sqlx::query(
        "insert into channel_process_applications(binding_id,application_id) values($1,$2)",
    )
    .bind(binding)
    .bind(app)
    .execute(&pg)
    .await
    .unwrap();
    f.service.store = Store::Pg(pg.clone());
    f.heart.lock().unwrap().lose_start = true;
    assert!(
        f.service
            .factory_start_with_admission(f.agent.clone(), f.owner.clone(), f.command.clone(), true)
            .await
            .is_err()
    );
    sqlx::query("delete from channel_memberships where user_id=$1")
        .bind(*f.agent.as_uuid())
        .execute(&pg)
        .await
        .unwrap();
    f.service.factory_reconcile().await.unwrap();
    let record = f
        .service
        .factory_find_request(&f.owner, f.command.request_id)
        .await
        .unwrap();
    assert!(record.is_none()); // request identities belong to the initiating actor
    let (links, _) = f
        .service
        .factory_queue(f.owner.clone(), None, None, 25)
        .await
        .unwrap();
    assert!(links.is_empty());
    let link: Uuid = sqlx::query_scalar("select id from process_links where request_id=$1")
        .bind(f.command.request_id.to_string())
        .fetch_one(&pg)
        .await
        .unwrap();
    let record = f.service.factory_record(&f.owner, link).await.unwrap();
    let case = FactoryCase {
        id: link,
        instance_id: Some(Uuid::parse_str(record.instance_id.as_ref().unwrap()).unwrap()),
        status: "waiting".into(),
    };
    let task = f.task(&case);
    let (queue, _) = f
        .service
        .factory_queue(f.owner.clone(), None, None, 25)
        .await
        .unwrap();
    assert_eq!(queue[0].task.id, task);
    let command = FactoryCompletion {
        request_id: Uuid::now_v7(),
        result: FactoryAnswer {
            outcome: "done".into(),
            answer: "Verifisert".into(),
        },
    };
    f.heart.lock().unwrap().lose_completion = true;
    assert!(
        f.service
            .factory_complete(f.owner.clone(), link, task, command.clone())
            .await
            .is_err()
    );
    assert_eq!(
        f.service
            .factory_complete(f.owner.clone(), link, task, command)
            .await
            .unwrap()
            .status,
        "completed"
    );
    sqlx::query("delete from channel_process_applications where binding_id=$1")
        .bind(binding)
        .execute(&pg)
        .await
        .unwrap();
    let mut new = f.command.clone();
    new.request_id = Uuid::now_v7();
    assert!(matches!(
        f.service
            .factory_start_with_admission(f.owner.clone(), f.owner.clone(), new, true)
            .await,
        Err(RepositoryError::PermissionDenied)
    ));
    pg.close().await;
}

#[tokio::test]
async fn factory_start_is_pinned_atomic_replayable_and_separate_from_v1() {
    let f = Fixture::new().await;
    let case = f.start().await;
    assert!(case.instance_id.is_some());
    assert_eq!(f.start().await.id, case.id);
    sqlx::query("delete from channel_process_applications")
        .execute(&f.pool)
        .await
        .unwrap();
    assert_eq!(
        f.service
            .factory_start_with_admission(
                f.agent.clone(),
                f.owner.clone(),
                f.command.clone(),
                false
            )
            .await
            .unwrap()
            .id,
        case.id
    );
    let mut changed = f.command.clone();
    changed.title = "Different".into();
    assert!(matches!(
        f.service
            .factory_start_with_admission(f.agent.clone(), f.owner.clone(), changed, true)
            .await,
        Err(RepositoryError::Conflict)
    ));
    let mut new = f.command.clone();
    new.request_id = Uuid::now_v7();
    assert!(matches!(
        f.service
            .factory_start_with_admission(f.agent.clone(), f.owner.clone(), new, true)
            .await,
        Err(RepositoryError::PermissionDenied)
    ));
    let (links,events,outbox):(i64,i64,i64)=sqlx::query_as("select (select count(*) from process_links),(select count(*) from process_events where event_type in ('factory.intent','factory.admitted')),(select count(*) from process_outbox)").fetch_one(&f.pool).await.unwrap();
    assert_eq!((links, events, outbox), (1, 2, 0));
}

#[tokio::test]
async fn factory_lost_start_recovers_after_initiator_is_revoked_and_rotates_past_missing_starts() {
    let f = Fixture::new().await;
    // Two durable intents whose requests never reached Heart precede the real one.
    let _case = f.start().await;
    let template = f
        .service
        .factory_find_request(&f.agent, f.command.request_id)
        .await
        .unwrap()
        .unwrap();
    for _ in 0..2 {
        let mut c = f.command.clone();
        c.request_id = Uuid::now_v7();
        let link = Uuid::now_v7();
        let mut intent = template.intent().unwrap();
        intent.input_metadata["request"]["case_id"] = json!(link);
        f.service
            .factory_insert_intent(&f.agent, &c, link, &intent)
            .await
            .unwrap();
    }
    let mut command = f.command.clone();
    command.request_id = Uuid::now_v7();
    f.heart.lock().unwrap().lose_start = true;
    assert!(
        f.service
            .factory_start_with_admission(f.agent.clone(), f.owner.clone(), command.clone(), true)
            .await
            .is_err()
    );
    let pending = f
        .service
        .factory_find_request(&f.agent, command.request_id)
        .await
        .unwrap()
        .unwrap();
    sqlx::query("delete from channel_memberships where user_id=?")
        .bind(f.agent.to_string())
        .execute(&f.pool)
        .await
        .unwrap();
    for _ in 0..2 {
        f.service.factory_reconcile().await.unwrap();
    }
    let recovered = f
        .service
        .factory_record(&f.owner, Uuid::parse_str(&pending.id).unwrap())
        .await
        .unwrap();
    assert!(recovered.instance_id.is_some());
    let case = FactoryCase {
        id: Uuid::parse_str(&pending.id).unwrap(),
        instance_id: Some(Uuid::parse_str(recovered.instance_id.as_ref().unwrap()).unwrap()),
        status: "waiting".into(),
    };
    let id = f.task(&case);
    assert_eq!(
        f.service
            .factory_task(f.owner.clone(), case.id, id)
            .await
            .unwrap()
            .id,
        id
    );
}

#[tokio::test]
async fn factory_completion_replay_cannot_consume_the_next_activation() {
    let f = Fixture::new().await;
    let case = f.start().await;
    let first = f.task(&case);
    let command = FactoryCompletion {
        request_id: Uuid::now_v7(),
        result: FactoryAnswer {
            outcome: "done".into(),
            answer: "Begge ser svaret".into(),
        },
    };
    assert!(
        f.service
            .factory_task(f.outsider.clone(), case.id, first)
            .await
            .is_err()
    );
    assert!(
        f.service
            .factory_task(f.agent.clone(), case.id, first)
            .await
            .is_err()
    );
    f.heart.lock().unwrap().lose_completion = true;
    assert!(
        f.service
            .factory_complete(f.owner.clone(), case.id, first, command.clone())
            .await
            .is_err()
    );
    let second = f.task(&case);
    let accepted = f
        .service
        .factory_complete(f.owner.clone(), case.id, first, command.clone())
        .await
        .unwrap();
    assert_eq!(accepted.status, "completed");
    assert_eq!(f.heart.lock().unwrap().completion_count, 1);
    let (page, _) = f
        .service
        .factory_queue(f.owner.clone(), None, None, 1)
        .await
        .unwrap();
    assert_eq!(page.len(), 1);
    assert_eq!(page[0].task.id, second);
    let mut changed = command;
    changed.result.answer = "Changed".into();
    assert!(matches!(
        f.service
            .factory_complete(f.owner.clone(), case.id, first, changed)
            .await,
        Err(RepositoryError::Conflict)
    ));
    assert!(
        f.service
            .factory_task(f.owner.clone(), case.id, second)
            .await
            .unwrap()
            .can_complete
    );
    f.heart.lock().unwrap().tasks.get_mut(&second).unwrap()["status"] = json!("cancelled");
    assert!(
        !f.service
            .factory_task(f.owner.clone(), case.id, second)
            .await
            .unwrap()
            .can_complete
    );
    sqlx::query("delete from channel_memberships where user_id=?")
        .bind(f.owner.to_string())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(
        f.service
            .factory_task(f.owner.clone(), case.id, first)
            .await
            .is_err()
    );
}

#[tokio::test]
async fn factory_paging_reaches_a_task_after_an_empty_first_page() {
    let f = Fixture::new().await;
    let mut last = f.start().await;
    for _ in 0..4 {
        let mut command = f.command.clone();
        command.request_id = Uuid::now_v7();
        last = f
            .service
            .factory_start_with_admission(f.agent.clone(), f.owner.clone(), command, true)
            .await
            .unwrap();
    }
    let task = f.task(&last);
    let (first, cursor) = f
        .service
        .factory_queue(f.owner.clone(), None, None, 25)
        .await
        .unwrap();
    assert!(first.is_empty());
    assert!(cursor.is_some());
    let (second, _) = f
        .service
        .factory_queue(f.owner.clone(), None, cursor, 25)
        .await
        .unwrap();
    assert_eq!(second.len(), 1);
    assert_eq!(second[0].task.id, task);
}

#[tokio::test]
async fn factory_connection_requires_the_enabled_exact_definition_and_writer_membership() {
    let f = Fixture::new().await;
    let channel = f.command.channel_id;
    sqlx::query("update channel_memberships set role='observer' where channel_id=? and user_id=?")
        .bind(channel.to_string())
        .bind(f.outsider.to_string())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(
        f.service
            .factory_connected(&f.owner, channel)
            .await
            .unwrap()
    );
    assert!(
        !f.service
            .factory_connected(&f.outsider, channel)
            .await
            .unwrap()
    );
    sqlx::query(
        "update channel_process_bindings set definition_version='0.9.0' where channel_id=?",
    )
    .bind(channel.to_string())
    .execute(&f.pool)
    .await
    .unwrap();
    assert!(
        !f.service
            .factory_connected(&f.owner, channel)
            .await
            .unwrap()
    );
}

#[tokio::test]
async fn factory_message_identity_is_shared_across_actor_and_deployment_and_rechecks_access() {
    let f = Fixture::new().await;
    let channel = f.command.channel_id;
    let message = f.command.source_message_id;
    let first = f
        .service
        .factory_start_message_with_admission(
            f.owner.clone(),
            f.owner.clone(),
            channel,
            message,
            true,
        )
        .await
        .unwrap();
    let mut canary = f.service.clone();
    canary.factory_heart_url = canary.heart_url.clone();
    canary.heart_url = Some("http://unrelated-other-process-engine.invalid".into());
    let replay = canary
        .factory_start_message_with_admission(
            f.agent.clone(),
            f.owner.clone(),
            channel,
            message,
            false,
        )
        .await
        .unwrap();
    assert_eq!(first.id, replay.id);
    assert_eq!(first.instance_id, replay.instance_id);
    assert_eq!(f.heart.lock().unwrap().starts.len(), 1);
    let count: i64 = sqlx::query_scalar("select count(*) from process_links")
        .fetch_one(&f.pool)
        .await
        .unwrap();
    assert_eq!(count, 1);
    sqlx::query("delete from channel_memberships where user_id=?")
        .bind(f.agent.to_string())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(matches!(
        canary
            .factory_start_message_with_admission(
                f.agent.clone(),
                f.owner.clone(),
                channel,
                message,
                false
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    ));
}

#[tokio::test]
async fn factory_message_lost_start_retries_the_same_intent_after_source_edit() {
    let f = Fixture::new().await;
    f.heart.lock().unwrap().lose_start = true;
    assert!(
        f.service
            .factory_start_message_with_admission(
                f.owner.clone(),
                f.owner.clone(),
                f.command.channel_id,
                f.command.source_message_id,
                true
            )
            .await
            .is_err()
    );
    sqlx::query("update messages set body='An edited description' where id=?")
        .bind(f.command.source_message_id.to_string())
        .execute(&f.pool)
        .await
        .unwrap();
    let case = f
        .service
        .factory_start_message_with_admission(
            f.agent.clone(),
            f.owner.clone(),
            f.command.channel_id,
            f.command.source_message_id,
            false,
        )
        .await
        .unwrap();
    assert!(case.instance_id.is_some());
    assert_eq!(f.heart.lock().unwrap().starts.len(), 1);
}

#[tokio::test]
async fn factory_publishes_only_known_graph_after_admission_and_rejects_graph_conflict() {
    let f = Fixture::new().await;
    f.heart.lock().unwrap().definition_missing = true;
    assert!(
        f.service
            .factory_start_with_admission(
                f.agent.clone(),
                f.owner.clone(),
                f.command.clone(),
                false
            )
            .await
            .is_err()
    );
    assert_eq!(f.heart.lock().unwrap().published_count, 0);
    f.start().await;
    assert_eq!(f.heart.lock().unwrap().published_count, 1);
    let conflict = Fixture::new().await;
    conflict.heart.lock().unwrap().wrong_definition = true;
    assert!(matches!(
        conflict
            .service
            .factory_start_with_admission(
                conflict.agent.clone(),
                conflict.owner.clone(),
                conflict.command.clone(),
                true
            )
            .await,
        Err(RepositoryError::Conflict)
    ));
    assert_eq!(conflict.heart.lock().unwrap().starts.len(), 0);
    assert_eq!(conflict.heart.lock().unwrap().published_count, 0);
}

#[tokio::test]
async fn factory_setup_requires_human_circle_owner_with_channel_access() {
    let f = Fixture::new().await;
    let channel = f.command.channel_id;
    assert!(
        !f.service
            .factory_setup_owner(&f.owner, channel)
            .await
            .unwrap()
    );
    for actor in [&f.owner, &f.agent] {
        sqlx::query("insert into circle_memberships(circle_id,user_id,role) select circle_id,?,'owner' from channels where id=?")
            .bind(actor.to_string()).bind(channel.to_string()).execute(&f.pool).await.unwrap();
    }
    assert!(
        f.service
            .factory_setup_owner(&f.owner, channel)
            .await
            .unwrap()
    );
    assert!(
        !f.service
            .factory_setup_owner(&f.agent, channel)
            .await
            .unwrap()
    );
    assert!(
        !f.service
            .factory_setup_owner(&f.outsider, channel)
            .await
            .unwrap()
    );
    sqlx::query("update channel_memberships set role='observer' where user_id=?")
        .bind(f.owner.to_string())
        .execute(&f.pool)
        .await
        .unwrap();
    assert!(
        !f.service
            .factory_setup_owner(&f.owner, channel)
            .await
            .unwrap()
    );
}
