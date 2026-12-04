//! A registered factory instance is a binding, not a second task engine.
//! Starts have a durable intent; task completion is acknowledged by Heart itself.
use super::*;
use sha2::{Digest, Sha256};

#[cfg(test)]
mod tests;

pub(crate) const NAMESPACE: &str = "programvarefabrikk";
const NAME: &str = "software-delivery";
const VERSION: &str = "1.0.0";
const CLIENT: &str = "sproyt-factory";
const FLOW: &str = include_str!("../../helm/sproyt/definitions/software-delivery.yaml");
const FLOW_JSON: &str = include_str!("../../helm/sproyt/definitions/software-delivery.json");
const FACTORY_BINDING: &str = "join channel_process_bindings b on b.channel_id=ch.id and b.process_key='software-delivery' and b.namespace='programvarefabrikk' and b.definition_name='software-delivery' and b.definition_version='1.0.0' and b.enabled join channel_process_applications ca on ca.binding_id=b.id join work_applications a on a.id=ca.application_id and a.owner_circle_id=ch.circle_id and a.key='programvarefabrikk' and a.enabled";

fn canonical_graph(value: &mut Value) {
    match value {
        Value::Object(fields) => {
            fields.retain(|_, v| !v.is_null());
            for child in fields.values_mut() {
                canonical_graph(child);
            }
        }
        Value::Array(items) => {
            for child in items {
                canonical_graph(child);
            }
        }
        _ => {}
    }
}

fn verify_factory_graph(value: &Value) -> Result<()> {
    let mut expected: Value = serde_json::from_str(FLOW_JSON).map_err(storage)?;
    let mut actual = value.clone();
    canonical_graph(&mut expected);
    canonical_graph(&mut actual);
    if actual != expected {
        return Err(RepositoryError::Conflict);
    }
    Ok(())
}
const MAX_RESPONSE: usize = 16 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FactoryStart {
    pub channel_id: Uuid,
    pub source_message_id: Uuid,
    pub request_id: Uuid,
    pub title: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(crate) struct FactoryAnswer {
    pub outcome: String,
    pub answer: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct FactoryCompletion {
    pub request_id: Uuid,
    pub result: FactoryAnswer,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Intent {
    runtime: String,
    application_id: Uuid,
    binding_id: Uuid,
    binding_revision: i64,
    engine_url: String,
    definition_id: Uuid,
    definition_digest: String,
    owner_id: Uuid,
    origin_message_id: Uuid,
    request_digest: String,
    input_metadata: Value,
}

#[derive(sqlx::FromRow)]
struct Record {
    id: String,
    channel_id: String,
    instance_id: Option<String>,
    initiated_by: String,
    intent: String,
    channel_name: String,
    circle_id: Option<String>,
    circle_name: Option<String>,
}

impl Record {
    fn intent(&self) -> Result<Intent> {
        let intent: Intent = serde_json::from_str(&self.intent).map_err(storage)?;
        if intent.runtime != "v2" || intent.binding_revision < 1 {
            return Err(RepositoryError::Conflict);
        }
        Ok(intent)
    }
}

#[derive(Clone, Debug, Deserialize)]
struct UserTask {
    id: Uuid,
    instance_id: Uuid,
    namespace: String,
    node_id: String,
    assignee_id: Uuid,
    status: String,
    scope: Option<Value>,
    metadata: Value,
    result_metadata: Option<FactoryAnswer>,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct FactoryTask {
    pub id: Uuid,
    pub message_id: Uuid,
    pub process_link_id: Uuid,
    pub instance_id: Uuid,
    pub title: String,
    pub instructions: String,
    pub criteria: Vec<String>,
    pub status: String,
    pub process_status: String,
    pub can_complete: bool,
    pub accepted_result: Option<FactoryAnswer>,
}

#[derive(Serialize)]
pub(crate) struct FactoryQueueEntry {
    pub channel_id: String,
    pub channel_name: String,
    pub circle_id: Option<String>,
    pub circle_name: Option<String>,
    pub kind: &'static str,
    pub task: FactoryTask,
}

#[derive(Serialize)]
pub(crate) struct FactoryCase {
    pub id: Uuid,
    pub instance_id: Option<Uuid>,
    pub status: String,
}

fn digest(value: &impl Serialize) -> Result<String> {
    Ok(hex::encode(Sha256::digest(
        serde_json::to_vec(value).map_err(storage)?,
    )))
}

const RECORDS: &str = "select cast(p.id as text) as id,cast(p.channel_id as text) as channel_id,cast(p.heart_instance_id as text) as instance_id,cast(p.initiated_by as text) as initiated_by,p.status,cast(e.payload as text) as intent,c.name as channel_name,cast(c.circle_id as text) as circle_id,r.name as circle_name from process_links p join process_events e on e.process_link_id=p.id and e.event_key='factory.intent' and e.event_type='factory.intent' join channels c on c.id=p.channel_id join channel_memberships cm on cm.channel_id=c.id and cm.user_id=?uuid and cm.role<>'observer' left join circles r on r.id=c.circle_id where p.namespace='programvarefabrikk' and p.definition_name='software-delivery'";

impl WorkItems {
    pub(crate) async fn factory_setup_owner(&self, actor: &UserId, channel: Uuid) -> Result<bool> {
        let query = "select exists(select 1 from channels ch join channel_memberships cm on cm.channel_id=ch.id and cm.user_id=?uuid and cm.role<>'observer' join users u on u.id=cm.user_id and u.kind='human' join circle_memberships cr on cr.circle_id=ch.circle_id and cr.user_id=cm.user_id and cr.role='owner' where ch.id=?uuid)";
        macro_rules! read {
            ($pool:expr, $pg:expr) => {
                sqlx::query_scalar::<_, bool>(&sql(query, $pg))
                    .bind(actor.to_string())
                    .bind(channel.to_string())
                    .fetch_one($pool)
                    .await
                    .map_err(storage)
            };
        }
        match &self.store {
            Store::Pg(p) => read!(p, true),
            Store::Sqlite(p) => read!(p, false),
        }
    }

    pub(crate) async fn factory_connected(&self, actor: &UserId, channel: Uuid) -> Result<bool> {
        let query = format!(
            "select exists(select 1 from channels ch join channel_memberships cm on cm.channel_id=ch.id and cm.user_id=?uuid and cm.role<>'observer' {FACTORY_BINDING} where ch.id=?uuid)"
        );
        macro_rules! read {
            ($pool:expr, $pg:expr) => {
                sqlx::query_scalar::<_, bool>(&sql(&query, $pg))
                    .bind(actor.to_string())
                    .bind(channel.to_string())
                    .fetch_one($pool)
                    .await
                    .map_err(storage)
            };
        }
        match &self.store {
            Store::Pg(p) => read!(p, true),
            Store::Sqlite(p) => read!(p, false),
        }
    }

    pub(crate) async fn factory_case(
        &self,
        actor: UserId,
        channel: Uuid,
        link: Uuid,
    ) -> Result<FactoryCase> {
        let record = self.factory_record(&actor, link).await?;
        if record.channel_id != channel.to_string() {
            return Err(RepositoryError::PermissionDenied);
        }
        if record.instance_id.is_none() {
            return self.factory_resume(&record, false).await;
        }
        let intent = record.intent()?;
        let instance = self.factory_instance(&record, &intent).await?;
        let status = instance["status"]
            .as_str()
            .ok_or(RepositoryError::Conflict)?
            .to_owned();
        Ok(FactoryCase {
            id: link,
            instance_id: Some(
                Uuid::parse_str(
                    record
                        .instance_id
                        .as_deref()
                        .ok_or(RepositoryError::Conflict)?,
                )
                .map_err(storage)?,
            ),
            status,
        })
    }

    /// Resolve, but do not newly start, an intent left ambiguous by a crash.
    pub(super) async fn factory_reconcile(&self) -> Result<()> {
        // Fair, durable rotation. Two intents which never reached Heart must
        // not starve later starts whose HTTP acknowledgement was lost.
        let query = |pg| {
            let attempts = if pg {
                "cast(a.payload->>'attempts' as bigint)"
            } else {
                "cast(json_extract(a.payload,'$.attempts') as bigint)"
            };
            format!(
                "select cast(p.id as text) as id,cast(p.channel_id as text) as channel_id,cast(p.heart_instance_id as text) as instance_id,cast(p.initiated_by as text) as initiated_by,p.status,cast(e.payload as text) as intent,c.name as channel_name,cast(c.circle_id as text) as circle_id,r.name as circle_name from process_links p join process_events e on e.process_link_id=p.id and e.event_key='factory.intent' join channels c on c.id=p.channel_id left join circles r on r.id=c.circle_id left join process_events a on a.process_link_id=p.id and a.event_key='factory.resolve-attempt' where p.namespace='programvarefabrikk' and p.definition_name='software-delivery' and p.status='starting' order by coalesce({attempts},0),p.id limit 2"
            )
        };
        let records: Vec<Record> = match &self.store {
            Store::Pg(p) => sqlx::query_as(&query(true))
                .fetch_all(p)
                .await
                .map_err(storage)?,
            Store::Sqlite(p) => sqlx::query_as(&query(false))
                .fetch_all(p)
                .await
                .map_err(storage)?,
        };
        for record in records {
            self.factory_mark_resolve(&record).await?;
            // This is resolve-only recovery of a previously authorized intent,
            // not a new admission. Its initiating agent may since be revoked.
            // Interactive reads and all new starts still enforce live access.
            if self.factory_resume(&record, false).await.is_err() {
                tracing::warn!("factory start resolution deferred");
            }
        }
        Ok(())
    }

    async fn factory_mark_resolve(&self, record: &Record) -> Result<()> {
        macro_rules! mark {($pool:expr,$pg:expr)=>{{
            let initial=if $pg {"'{\"attempts\":1}'::jsonb"} else {"'{\"attempts\":1}'"};
            let increment=if $pg {"jsonb_build_object('attempts',cast(process_events.payload->>'attempts' as bigint)+1)"} else {"json_object('attempts',cast(json_extract(process_events.payload,'$.attempts') as bigint)+1)"};
            let query=sql(&format!("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values(?uuid,?uuid,'factory.resolve-attempt','factory.resolve-attempt',{initial},?uuid,current_timestamp) on conflict(process_link_id,event_key) do update set payload={increment},occurred_at=current_timestamp"),$pg);
            sqlx::query(&query).bind(Uuid::now_v7().to_string()).bind(&record.id).bind(&record.initiated_by).execute($pool).await.map_err(storage)?;
            Ok(())
        }};}
        match &self.store {
            Store::Pg(p) => mark!(p, true),
            Store::Sqlite(p) => mark!(p, false),
        }
    }

    async fn factory_records(
        &self,
        actor: &UserId,
        channel: Option<Uuid>,
        link: Option<Uuid>,
        after: Option<Uuid>,
        limit: usize,
    ) -> Result<Vec<Record>> {
        let query = format!(
            "{RECORDS} and (?uuid is null or p.channel_id=?uuid) and (?uuid is null or p.id=?uuid) and (?uuid is null or p.id>=?uuid) order by p.id limit ?"
        );
        macro_rules! fetch {
            ($pool:expr,$pg:expr) => {
                sqlx::query_as::<_, Record>(&sql(&query, $pg))
                    .bind(actor.to_string())
                    .bind(channel.map(|v| v.to_string()))
                    .bind(channel.map(|v| v.to_string()))
                    .bind(link.map(|v| v.to_string()))
                    .bind(link.map(|v| v.to_string()))
                    .bind(after.map(|v| v.to_string()))
                    .bind(after.map(|v| v.to_string()))
                    .bind(limit as i64)
                    .fetch_all($pool)
                    .await
                    .map_err(storage)
            };
        }
        match &self.store {
            Store::Pg(p) => fetch!(p, true),
            Store::Sqlite(p) => fetch!(p, false),
        }
    }

    async fn factory_record(&self, actor: &UserId, link: Uuid) -> Result<Record> {
        self.factory_records(actor, None, Some(link), None, 1)
            .await?
            .into_iter()
            .next()
            .ok_or(RepositoryError::NotFound)
    }

    fn factory_base<'a>(&self, intent: &'a Intent) -> Result<&'a str> {
        // The saved endpoint must still be the configured, trusted installation.
        // Configuration changes never redirect accepted work to an arbitrary URL.
        if self
            .factory_heart_url
            .as_deref()
            .or(self.heart_url.as_deref())
            != Some(intent.engine_url.as_str())
        {
            return Err(RepositoryError::Conflict);
        }
        Ok(&intent.engine_url)
    }

    async fn factory_response<T: serde::de::DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T> {
        let mut response = request
            .timeout(Duration::from_secs(4))
            .send()
            .await
            .map_err(|_| storage("factory-heart-unavailable"))?;
        match response.status().as_u16() {
            404 => return Err(RepositoryError::NotFound),
            409 => return Err(RepositoryError::Conflict),
            401 | 403 => return Err(RepositoryError::PermissionDenied),
            200..=299 => {}
            _ => return Err(storage("factory-heart-unavailable")),
        }
        if response
            .content_length()
            .is_some_and(|n| n > MAX_RESPONSE as u64)
        {
            return Err(storage("factory-heart-response-too-large"));
        }
        let mut body = Vec::new();
        while let Some(chunk) = response
            .chunk()
            .await
            .map_err(|_| storage("factory-heart-unavailable"))?
        {
            if body.len() + chunk.len() > MAX_RESPONSE {
                return Err(storage("factory-heart-response-too-large"));
            }
            body.extend_from_slice(&chunk);
        }
        serde_json::from_slice(&body).map_err(|_| storage("factory-heart-invalid-response"))
    }

    /// Called only after the HTTP/MCP adapter authenticated and scoped the actor.
    /// owner is either the authenticated human or the authenticated agent's owner.
    pub(crate) async fn factory_start(
        &self,
        actor: UserId,
        owner: UserId,
        command: FactoryStart,
    ) -> Result<FactoryCase> {
        // Resolve historical request-keyed cases before canonical message admission.
        if self
            .factory_find_request(&actor, command.request_id)
            .await?
            .is_some()
        {
            return self
                .factory_start_with_admission(actor, owner, command, false)
                .await;
        }
        self.factory_start_message(actor, owner, command.channel_id, command.source_message_id)
            .await
    }

    /// One source message is one case, independent of browser, actor and deployment.
    /// The channel UUID is the immutable tenant-qualified identity in Sprøyt.
    pub(crate) async fn factory_start_message(
        &self,
        actor: UserId,
        owner: UserId,
        channel: Uuid,
        message: Uuid,
    ) -> Result<FactoryCase> {
        self.factory_start_message_with_admission(
            actor,
            owner,
            channel,
            message,
            std::env::var("SPROYT_SOFTWARE_FACTORY_ENABLED").as_deref() == Ok("true"),
        )
        .await
    }

    async fn factory_start_message_with_admission(
        &self,
        actor: UserId,
        owner: UserId,
        channel: Uuid,
        message: Uuid,
        enabled: bool,
    ) -> Result<FactoryCase> {
        // Recheck the live source and caller access even when returning a prior intent.
        let query = "select m.body from messages m join channels c on c.id=m.channel_id join channel_memberships cm on cm.channel_id=c.id and cm.user_id=?uuid and cm.role<>'observer' where c.id=?uuid and m.id=?uuid and m.deleted_at is null";
        let body: String = match &self.store {
            Store::Pg(p) => sqlx::query_scalar(&sql(query, true))
                .bind(actor.to_string())
                .bind(channel.to_string())
                .bind(message.to_string())
                .fetch_optional(p)
                .await
                .map_err(storage)?,
            Store::Sqlite(p) => sqlx::query_scalar(&sql(query, false))
                .bind(actor.to_string())
                .bind(channel.to_string())
                .bind(message.to_string())
                .fetch_optional(p)
                .await
                .map_err(storage)?,
        }
        .ok_or(RepositoryError::PermissionDenied)?;
        let link = Uuid::new_v5(
            &channel,
            format!("programvarefabrikk:message:{message}").as_bytes(),
        );
        match self.factory_record(&actor, link).await {
            Ok(record) => {
                let intent = record.intent()?;
                if record.channel_id != channel.to_string() || intent.origin_message_id != message {
                    return Err(RepositoryError::Conflict);
                }
                return self.factory_resume(&record, true).await;
            }
            Err(RepositoryError::NotFound) => {}
            Err(error) => return Err(error),
        }
        let title: String = body
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(160)
            .collect();
        self.factory_start_with_link(
            actor,
            owner,
            FactoryStart {
                channel_id: channel,
                source_message_id: message,
                request_id: link,
                title,
            },
            enabled,
            Some(link),
        )
        .await
    }

    async fn factory_start_with_admission(
        &self,
        actor: UserId,
        owner: UserId,
        command: FactoryStart,
        enabled: bool,
    ) -> Result<FactoryCase> {
        self.factory_start_with_link(actor, owner, command, enabled, None)
            .await
    }

    async fn factory_start_with_link(
        &self,
        actor: UserId,
        owner: UserId,
        command: FactoryStart,
        enabled: bool,
        source_link: Option<Uuid>,
    ) -> Result<FactoryCase> {
        if command.title.trim().is_empty() || command.title.chars().count() > 160 {
            return Err(RepositoryError::Conflict);
        }
        let request_digest = digest(&(&command, owner.to_string()))?;
        // Reconcile existing intent BEFORE consulting new-admission configuration.
        let existing = self
            .factory_find_request(&actor, command.request_id)
            .await?;
        if let Some(record) = existing {
            let intent = record.intent()?;
            if record.channel_id != command.channel_id.to_string()
                || intent.request_digest != request_digest
            {
                return Err(RepositoryError::Conflict);
            }
            return self.factory_resume(&record, true).await;
        }
        if !enabled {
            return Err(RepositoryError::PermissionDenied);
        }
        let base = self
            .factory_heart_url
            .as_deref()
            .or(self.heart_url.as_deref())
            .ok_or_else(|| storage("factory-heart-unavailable"))?;
        let (application_id, binding_id, binding_revision, context) =
            self.factory_admission(&actor, &owner, &command).await?;
        let definition_url = format!("{base}/api/v2/definitions/{NAMESPACE}/{NAME}/{VERSION}");
        let definition: Value = match self.factory_response(self.http.get(&definition_url)).await {
            Ok(value) => value,
            Err(RepositoryError::NotFound) => {
                // Admission above proves the exact owner-configured application/binding.
                // Only the immutable bundled source can ever cross this trusted boundary.
                let published: Result<Value> = self
                    .factory_response(
                        self.http
                            .post(format!("{base}/api/v2/definitions"))
                            .header("Content-Type", "text/plain")
                            .body(FLOW),
                    )
                    .await;
                match published {
                    Ok(_) | Err(RepositoryError::Conflict) => {}
                    Err(e) => return Err(e),
                }
                self.factory_response(self.http.get(&definition_url))
                    .await?
            }
            Err(e) => return Err(e),
        };
        verify_factory_graph(&definition["definition"])?;
        let definition_id = definition["id"]
            .as_str()
            .and_then(|v| Uuid::parse_str(v).ok())
            .ok_or(RepositoryError::Conflict)?;
        let graph = &definition["definition"];
        if graph["namespace"] != NAMESPACE
            || graph["name"] != NAME
            || graph["version"] != VERSION
            || graph["runtime"] != "v2"
        {
            return Err(RepositoryError::Conflict);
        }
        let link = source_link.unwrap_or_else(Uuid::now_v7);
        let intent = Intent {
            runtime: "v2".into(),
            application_id,
            binding_id,
            binding_revision,
            engine_url: base.into(),
            definition_id,
            definition_digest: digest(graph)?,
            owner_id: *owner.as_uuid(),
            origin_message_id: command.source_message_id,
            request_digest,
            input_metadata: json!({"requester-id":owner.to_string(),"request":{"case_id":link,"channel_id":command.channel_id,"source_message_id":command.source_message_id,"title":command.title,"context":context}}),
        };
        self.factory_insert_intent(&actor, &command, link, &intent)
            .await?;
        let record = if source_link.is_some() {
            self.factory_record(&actor, link).await?
        } else {
            self.factory_find_request(&actor, command.request_id)
                .await?
                .ok_or(RepositoryError::Conflict)?
        };
        // Source identity wins simultaneous starts from different authenticated actors.
        if source_link.is_some() {
            let pinned = record.intent()?;
            if pinned.origin_message_id != command.source_message_id
                || record.channel_id != command.channel_id.to_string()
            {
                return Err(RepositoryError::Conflict);
            }
        } else if record.intent()?.request_digest != intent.request_digest {
            return Err(RepositoryError::Conflict);
        }
        self.factory_resume(&record, true).await
    }

    async fn factory_find_request(&self, actor: &UserId, request: Uuid) -> Result<Option<Record>> {
        let query = format!("{RECORDS} and p.initiated_by=?uuid and p.request_id=?");
        macro_rules! fetch {
            ($pool:expr,$pg:expr) => {
                sqlx::query_as::<_, Record>(&sql(&query, $pg))
                    .bind(actor.to_string())
                    .bind(actor.to_string())
                    .bind(request.to_string())
                    .fetch_optional($pool)
                    .await
                    .map_err(storage)
            };
        }
        match &self.store {
            Store::Pg(p) => fetch!(p, true),
            Store::Sqlite(p) => fetch!(p, false),
        }
    }

    async fn factory_admission(
        &self,
        actor: &UserId,
        owner: &UserId,
        c: &FactoryStart,
    ) -> Result<(Uuid, Uuid, i64, String)> {
        let query = format!(
            "select cast(a.id as text) as application_id,cast(b.id as text) as binding_id,b.revision,m.body from channels ch join channel_memberships caller on caller.channel_id=ch.id and caller.user_id=?uuid and caller.role<>'observer' join channel_memberships recipient on recipient.channel_id=ch.id and recipient.user_id=?uuid and recipient.role<>'observer' join users u on u.id=recipient.user_id and u.kind='human' {FACTORY_BINDING} join messages m on m.id=?uuid and m.channel_id=ch.id and m.deleted_at is null where ch.id=?uuid"
        );
        macro_rules! fetch {
            ($pool:expr,$pg:expr) => {{
                let row = sqlx::query(&sql(&query, $pg))
                    .bind(actor.to_string())
                    .bind(owner.to_string())
                    .bind(c.source_message_id.to_string())
                    .bind(c.channel_id.to_string())
                    .fetch_optional($pool)
                    .await
                    .map_err(storage)?
                    .ok_or(RepositoryError::PermissionDenied)?;
                let app: String = row.try_get("application_id").map_err(storage)?;
                let binding: String = row.try_get("binding_id").map_err(storage)?;
                let body: String = row.try_get("body").map_err(storage)?;
                if body.len() > 8192 {
                    return Err(RepositoryError::Conflict);
                }
                Ok((
                    Uuid::parse_str(&app).map_err(storage)?,
                    Uuid::parse_str(&binding).map_err(storage)?,
                    row.try_get("revision").map_err(storage)?,
                    body,
                ))
            }};
        }
        match &self.store {
            Store::Pg(p) => fetch!(p, true),
            Store::Sqlite(p) => fetch!(p, false),
        }
    }

    async fn factory_insert_intent(
        &self,
        actor: &UserId,
        c: &FactoryStart,
        link: Uuid,
        intent: &Intent,
    ) -> Result<()> {
        let encoded = serde_json::to_string(intent).map_err(storage)?;
        macro_rules! insert {($pool:expr,$pg:expr)=>{{
            let mut tx=$pool.begin().await.map_err(storage)?;
            let insert=sql("insert into process_links(id,channel_id,namespace,definition_name,definition_version,initiated_by,request_id,created_at,updated_at) values(?uuid,?uuid,'programvarefabrikk','software-delivery','1.0.0',?uuid,?,current_timestamp,current_timestamp) on conflict do nothing",$pg);
            let added=sqlx::query(&insert).bind(link.to_string()).bind(c.channel_id.to_string()).bind(actor.to_string()).bind(c.request_id.to_string()).execute(&mut *tx).await.map_err(storage)?.rows_affected();
            if added==1 {
                let payload=if $pg {"?::jsonb"} else {"?"};
                let event=sql(&format!("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values(?uuid,?uuid,'factory.intent','factory.intent',{payload},?uuid,current_timestamp)"),$pg);
                sqlx::query(&event).bind(Uuid::now_v7().to_string()).bind(link.to_string()).bind(&encoded).bind(actor.to_string()).execute(&mut *tx).await.map_err(storage)?;
            }
            tx.commit().await.map_err(storage)?;Ok(())
        }};}
        match &self.store {
            Store::Pg(p) => insert!(p, true),
            Store::Sqlite(p) => insert!(p, false),
        }
    }

    async fn factory_resume(&self, record: &Record, allow_start: bool) -> Result<FactoryCase> {
        let intent = record.intent()?;
        let base = self.factory_base(&intent)?;
        let link = Uuid::parse_str(&record.id).map_err(storage)?;
        if let Some(id) = &record.instance_id {
            let instance = self.factory_instance(record, &intent).await?;
            return Ok(FactoryCase {
                id: link,
                instance_id: Some(Uuid::parse_str(id).map_err(storage)?),
                status: instance["status"]
                    .as_str()
                    .ok_or(RepositoryError::Conflict)?
                    .to_owned(),
            });
        }
        let resolve = self
            .http
            .get(format!("{base}/api/v2/instance-starts/{link}"))
            .query(&[("namespace", NAMESPACE)])
            .header("X-Heart-Client", CLIENT);
        let instance: Value = match self.factory_response(resolve).await {
            Ok(v) => v,
            Err(RepositoryError::NotFound) if allow_start => {
                let result:Value=self.factory_response(self.http.post(format!("{base}/api/v2/instances")).header("X-Heart-Client",CLIENT).header("Idempotency-Key",link.to_string()).json(&json!({"definition_id":intent.definition_id,"actor_id":record.initiated_by,"input_metadata":intent.input_metadata}))).await?;
                result["instance"].clone()
            }
            Err(RepositoryError::NotFound) => {
                return Ok(FactoryCase {
                    id: link,
                    instance_id: None,
                    status: "starting".into(),
                });
            }
            Err(e) => return Err(e),
        };
        self.factory_validate_instance(record, &intent, &instance)?;
        let instance_id =
            Uuid::parse_str(instance["id"].as_str().ok_or(RepositoryError::Conflict)?)
                .map_err(storage)?;
        self.factory_admit(record, &intent, instance_id).await?;
        Ok(FactoryCase {
            id: link,
            instance_id: Some(instance_id),
            status: instance["status"]
                .as_str()
                .ok_or(RepositoryError::Conflict)?
                .into(),
        })
    }

    fn factory_validate_instance(
        &self,
        record: &Record,
        intent: &Intent,
        instance: &Value,
    ) -> Result<()> {
        if instance["definition_id"] != intent.definition_id.to_string()
            || instance["namespace"] != NAMESPACE
            || instance["runtime"] != "v2"
            || instance["input_metadata"] != intent.input_metadata
            || instance["input_metadata"]["request"]["case_id"] != record.id
        {
            return Err(RepositoryError::Conflict);
        }
        if !matches!(
            instance["status"].as_str(),
            Some("running" | "waiting" | "completed" | "cancelled" | "failed")
        ) {
            return Err(RepositoryError::Conflict);
        }
        Ok(())
    }

    async fn factory_admit(&self, record: &Record, intent: &Intent, instance: Uuid) -> Result<()> {
        let payload=json!({"runtime":"v2","instance_id":instance,"definition_id":intent.definition_id,"intent_digest":digest(intent)?}).to_string();
        macro_rules! admit {($pool:expr,$pg:expr)=>{{
            let mut tx=$pool.begin().await.map_err(storage)?;
            let update=sql("update process_links set heart_instance_id=?uuid,status=case when status='starting' then 'active' else status end,updated_at=current_timestamp where id=?uuid and (heart_instance_id is null or heart_instance_id=?uuid)",$pg);
            if sqlx::query(&update).bind(instance.to_string()).bind(&record.id).bind(instance.to_string()).execute(&mut *tx).await.map_err(storage)?.rows_affected()!=1{return Err(RepositoryError::Conflict)}
            let cast=if $pg {"?::jsonb"} else {"?"};
            let insert=sql(&format!("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values(?uuid,?uuid,'factory.admitted','factory.admitted',{cast},?uuid,current_timestamp) on conflict(process_link_id,event_key) do nothing"),$pg);
            sqlx::query(&insert).bind(Uuid::now_v7().to_string()).bind(&record.id).bind(&payload).bind(&record.initiated_by).execute(&mut *tx).await.map_err(storage)?;
            tx.commit().await.map_err(storage)?;Ok(())
        }};}
        match &self.store {
            Store::Pg(p) => admit!(p, true),
            Store::Sqlite(p) => admit!(p, false),
        }
    }

    async fn factory_instance(&self, record: &Record, intent: &Intent) -> Result<Value> {
        let instance = record
            .instance_id
            .as_ref()
            .ok_or(RepositoryError::Conflict)?;
        let base = self.factory_base(intent)?;
        let value: Value = self
            .factory_response(self.http.get(format!("{base}/api/v2/instances/{instance}")))
            .await?;
        self.factory_validate_instance(record, intent, &value)?;
        if value["id"] != *instance {
            return Err(RepositoryError::Conflict);
        }
        if let Some(status @ ("completed" | "cancelled" | "failed")) = value["status"].as_str() {
            // Never regress a terminal local observation on a later stale read.
            macro_rules! settle {($pool:expr,$pg:expr)=>{
                sqlx::query(&sql("update process_links set status=?,updated_at=current_timestamp where id=?uuid and status in ('starting','active')",$pg)).bind(status).bind(&record.id).execute($pool).await.map_err(storage)?
            };}
            match &self.store {
                Store::Pg(p) => {
                    settle!(p, true);
                }
                Store::Sqlite(p) => {
                    settle!(p, false);
                }
            }
        }
        Ok(value)
    }

    fn factory_task_view(
        &self,
        record: &Record,
        intent: &Intent,
        instance: &Value,
        task: &UserTask,
        actor: &UserId,
    ) -> Result<FactoryTask> {
        if task.instance_id.to_string()
            != record
                .instance_id
                .as_deref()
                .ok_or(RepositoryError::Conflict)?
            || task.namespace != NAMESPACE
            || task.node_id != "user-input"
            || task.assignee_id != intent.owner_id
            || task.assignee_id != *actor.as_uuid()
            || task.scope.is_some()
            || task.metadata["request"] != intent.input_metadata["request"]
            || !matches!(task.status.as_str(), "pending" | "completed" | "cancelled")
        {
            return Err(RepositoryError::PermissionDenied);
        }
        let result = &task.metadata["results"]["agent-work"]["value"];
        let instructions = result["question"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 8192)
            .ok_or(RepositoryError::Conflict)?;
        let criteria = result["criteria"]
            .as_array()
            .ok_or(RepositoryError::Conflict)?;
        if criteria.is_empty() || criteria.len() > 8 {
            return Err(RepositoryError::Conflict);
        }
        let criteria = criteria
            .iter()
            .map(|v| {
                v.as_str()
                    .filter(|s| !s.trim().is_empty() && s.len() <= 1024)
                    .map(str::to_owned)
                    .ok_or(RepositoryError::Conflict)
            })
            .collect::<Result<Vec<_>>>()?;
        let process_status = instance["status"]
            .as_str()
            .ok_or(RepositoryError::Conflict)?
            .to_owned();
        Ok(FactoryTask {
            id: task.id,
            message_id: intent.origin_message_id,
            process_link_id: Uuid::parse_str(&record.id).map_err(storage)?,
            instance_id: task.instance_id,
            title: format!(
                "Mi oppgåve: {}",
                intent.input_metadata["request"]["title"]
                    .as_str()
                    .ok_or(RepositoryError::Conflict)?
            ),
            instructions: instructions.into(),
            criteria,
            status: task.status.clone(),
            can_complete: task.status == "pending"
                && matches!(process_status.as_str(), "running" | "waiting"),
            process_status,
            accepted_result: task.result_metadata.clone(),
        })
    }

    pub(crate) async fn factory_task(
        &self,
        actor: UserId,
        link: Uuid,
        task_id: Uuid,
    ) -> Result<FactoryTask> {
        let record = self.factory_record(&actor, link).await?;
        let intent = record.intent()?;
        self.factory_human(&actor).await?;
        let instance = self.factory_instance(&record, &intent).await?;
        let base = self.factory_base(&intent)?;
        let task: UserTask = self
            .factory_response(self.http.get(format!("{base}/api/v2/user-tasks/{task_id}")))
            .await?;
        if task.id != task_id {
            return Err(RepositoryError::Conflict);
        }
        self.factory_task_view(&record, &intent, &instance, &task, &actor)
    }

    async fn factory_human(&self, actor: &UserId) -> Result<()> {
        macro_rules! check {
            ($pool:expr,$pg:expr) => {{
                let found: Option<i32> = sqlx::query_scalar(&sql(
                    "select 1 from users where id=?uuid and kind='human'",
                    $pg,
                ))
                .bind(actor.to_string())
                .fetch_optional($pool)
                .await
                .map_err(storage)?;
                if found.is_none() {
                    return Err(RepositoryError::PermissionDenied);
                }
                Ok(())
            }};
        }
        match &self.store {
            Store::Pg(p) => check!(p, true),
            Store::Sqlite(p) => check!(p, false),
        }
    }

    pub(crate) async fn factory_complete(
        &self,
        actor: UserId,
        link: Uuid,
        task_id: Uuid,
        command: FactoryCompletion,
    ) -> Result<FactoryTask> {
        if !matches!(command.result.outcome.as_str(), "done" | "needs-more-work")
            || command.result.answer.trim().is_empty()
            || command.result.answer.len() > 8192
        {
            return Err(RepositoryError::Conflict);
        }
        let before = self.factory_task(actor.clone(), link, task_id).await?;
        // Completed tasks still reach Heart, which verifies the historical exact
        // client/key/actor/payload receipt. Never infer this command from status alone.
        if before.status != "completed" && !before.can_complete {
            return Err(RepositoryError::Conflict);
        }
        let record = self.factory_record(&actor, link).await?;
        let intent = record.intent()?;
        let base = self.factory_base(&intent)?;
        let receipt: Value = self
            .factory_response(
                self.http
                    .post(format!("{base}/api/v2/user-tasks/{task_id}/complete"))
                    .header("X-Heart-Client", CLIENT)
                    .header("Idempotency-Key", command.request_id.to_string())
                    .json(&json!({"actor_id":actor.to_string(),"result_metadata":command.result})),
            )
            .await?;
        let accepted = &receipt["task"];
        if accepted["id"] != task_id.to_string()
            || accepted["instance_id"] != before.instance_id.to_string()
            || accepted["assignee_id"] != actor.to_string()
            || accepted["status"] != "completed"
            || accepted["result_metadata"]
                != serde_json::to_value(&command.result).map_err(storage)?
        {
            return Err(RepositoryError::Conflict);
        }
        self.factory_task(actor, link, task_id).await
    }

    /// Four registered instances per page, with complete activation-aware cursor.
    /// A Heart outage is reported separately by the caller; legacy tasks survive.
    pub(crate) async fn factory_queue(
        &self,
        actor: UserId,
        channel: Option<Uuid>,
        after: Option<(Uuid, Uuid)>,
        limit: usize,
    ) -> Result<(Vec<FactoryQueueEntry>, Option<(Uuid, Uuid)>)> {
        self.factory_human(&actor).await?;
        let records = self
            .factory_records(&actor, channel, None, after.map(|v| v.0), 5)
            .await?;
        let mut output = Vec::new();
        let mut cursor = None;
        let more = records.len() > 4;
        for mut record in records.into_iter().take(4) {
            let link = Uuid::parse_str(&record.id).map_err(storage)?;
            let intent = record.intent()?;
            if intent.owner_id != *actor.as_uuid() {
                cursor = Some((link, Uuid::max()));
                continue;
            }
            if record.instance_id.is_none() {
                let resolved = self.factory_resume(&record, false).await?;
                if resolved.instance_id.is_none() {
                    cursor = Some((link, Uuid::max()));
                    continue;
                }
                record = self.factory_record(&actor, link).await?;
            }
            let instance = self.factory_instance(&record, &intent).await?;
            let base = self.factory_base(&intent)?;
            let mut tasks: Vec<UserTask> = self
                .factory_response(self.http.get(format!("{base}/api/v2/user-tasks")).query(&[(
                    "instance_id",
                    record.instance_id.as_deref().unwrap_or_default(),
                )]))
                .await?;
            tasks.sort_by_key(|t| t.id);
            for task in tasks {
                if after.is_some_and(|(l, t)| l == link && task.id <= t) || task.status != "pending"
                {
                    continue;
                }
                let view = self.factory_task_view(&record, &intent, &instance, &task, &actor)?;
                if !view.can_complete {
                    continue;
                }
                let id = task.id;
                output.push(FactoryQueueEntry {
                    channel_id: record.channel_id.clone(),
                    channel_name: record.channel_name.clone(),
                    circle_id: record.circle_id.clone(),
                    circle_name: record.circle_name.clone(),
                    kind: "factory",
                    task: view,
                });
                cursor = Some((link, id));
                if output.len() >= limit {
                    return Ok((output, cursor));
                }
            }
            cursor = Some((link, Uuid::max()));
        }
        Ok((output, if more { cursor } else { None }))
    }
}
