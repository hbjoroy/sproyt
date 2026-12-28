//! Durable, owner-only image requests. The ComfyUI address and graph are server
//! configuration: clients can supply text, never graph nodes or output URLs.
use std::{sync::Arc, time::Duration};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgPool, SqlitePool};
use tokio::sync::watch;
use uuid::Uuid;

use crate::imagegen_prompt::{Scene, maria_requested, original_expansion};
use crate::{
    config::{DatabaseConfig, DatabaseKind},
    domain::{MediaObject, UserId},
};

pub(crate) mod avatar;
pub(crate) mod identity;
mod profiles;
pub(crate) use profiles::{AdmissionError, check as check_profiles};

#[derive(Default)]
pub(crate) struct GenerationOptions {
    pub mode: PromptMode,
    pub profile: Option<String>,
    pub expected_profile_hash: Option<String>,
    pub seed: Option<u64>,
}

const MAX_IMAGE: usize = 8 * 1024 * 1024;
const RETENTION: i64 = 7 * 24 * 3600;

#[derive(Clone)]
enum Store {
    Postgres(PgPool),
    Sqlite(SqlitePool),
}

#[derive(Clone)]
pub(crate) struct ImageGeneration {
    store: Store,
    profiles: profiles::Source,
    gateway: Arc<Gateway>,
}

struct Gateway {
    expander: Option<crate::imagegen_prompt::PromptExpander>,
    base: String,
    http: reqwest::Client,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct AgentIdentityBinding {
    pub publication_id: String,
    pub identity_id: String,
    pub identity_sha256: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PromptMode {
    #[default]
    Expanded,
    Literal,
}

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Job {
    pub id: String,
    pub owner_id: UserId,
    pub channel_id: crate::domain::ChannelId,
    pub state: String,
    pub prompt: String,
    #[serde(default)]
    pub mode: PromptMode,
    #[serde(default = "profiles::default_id")]
    profile: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "profiles::read_snapshot"
    )]
    profile_snapshot: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seed: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_identity: Option<AgentIdentityBinding>,
    #[serde(default)]
    pub expansion: Option<crate::imagegen_prompt::Expansion>,
    #[serde(default)]
    pub reference_ids: Vec<String>,
    #[serde(default)]
    pub reference_images: Vec<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub revision: i64,
    pub prompt_id: Option<String>,
    pub image: Option<String>,
    pub media: Option<MediaObject>,
    pub error: Option<String>,
}

impl Job {
    fn sampler_seed(&self) -> u64 {
        self.seed.unwrap_or(self.created_at as u64)
    }

    pub fn view(&self) -> Value {
        let profile = self.profile_view();
        json!({"id":self.id,"channel_id":self.channel_id,"state":self.state,
            "prompt":self.prompt,"mode":self.mode,"created_at":self.created_at,"error":self.error,
            "media":self.media,"expansion":self.expansion,
            "profile":self.profile,"seed":self.sampler_seed(),"fixed_seed":self.seed.is_some(),
            "settings":profile["settings"],"profile_hash":profile["profile_hash"],
            "reference_count":self.reference_ids.len(),
            "character_id":self.agent_identity.as_ref().map(|id|id.identity_id.as_str()).or_else(||maria_requested(&self.prompt).then_some("maria")),
            "visual_references":self.geographic_references()})
    }
    fn geographic_references(&self) -> Vec<Value> {
        if self.agent_identity.is_some() || self.mode == PromptMode::Literal {
            return Vec::new();
        }
        visual_references(self.expansion.as_ref().map(|e| e.scene).unwrap_or_default())
            .into_iter()
            .take(3usize.saturating_sub(
                self.reference_ids.len() + usize::from(maria_requested(&self.prompt)),
            ))
            .collect()
    }
    pub fn transition(&mut self, state: &str) {
        self.state = state.into();
        self.updated_at = now();
    }
}

// The previous worker drops unknown Job fields when saving JSON, but retains
// Expansion.warning. Keep literal provenance across a mixed-version rollout.
fn decode_job(data: &str) -> Result<Job, Error> {
    let mut job: Job = serde_json::from_str(data)?;
    if job.expansion.as_ref().is_some_and(|expansion| {
        expansion.warning.as_deref() == Some(crate::imagegen_prompt::LITERAL_PROVENANCE)
    }) {
        job.mode = PromptMode::Literal;
    }
    Ok(job)
}

type Error = Box<dyn std::error::Error + Send + Sync>;
fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

impl ImageGeneration {
    pub(super) async fn offline(&self) -> bool {
        let url = format!("{}/system_stats", self.gateway.base);
        matches!(
            crate::ai_availability::probe(self.gateway.http.get(url)).await,
            Err(crate::ai_availability::OFFLINE)
        )
    }

    pub(crate) fn agent_job(
        publication: &str,
        owner: UserId,
        channel: crate::domain::ChannelId,
        prompt: String,
        identity_id: String,
        identity_sha256: String,
    ) -> Job {
        Job {
            id: Uuid::new_v5(
                &Uuid::NAMESPACE_URL,
                format!("sproyt:agent-picture-job:{publication}").as_bytes(),
            )
            .to_string(),
            owner_id: owner,
            channel_id: channel,
            state: "queued".into(),
            prompt,
            mode: PromptMode::Expanded,
            profile: profiles::default_id(),
            profile_snapshot: None,
            seed: None,
            agent_identity: Some(AgentIdentityBinding {
                publication_id: publication.into(),
                identity_id,
                identity_sha256,
            }),
            expansion: None,
            reference_ids: Vec::new(),
            reference_images: Vec::new(),
            created_at: now(),
            updated_at: now(),
            revision: 0,
            prompt_id: None,
            image: None,
            media: None,
            error: None,
        }
    }
    pub async fn from_env(
        config: &DatabaseConfig,
        postgres_pool: Option<&PgPool>,
    ) -> Result<Option<Self>, Error> {
        let Ok(base) = std::env::var("SPROYT_COMFYUI_URL") else {
            return Ok(None);
        };
        let url = reqwest::Url::parse(&base)?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err("invalid SPROYT_COMFYUI_URL".into());
        }
        let store = Self::connect_store(config, postgres_pool).await?;
        Ok(Some(Self {
            store,
            profiles: profiles::Source::from_env().await,
            gateway: Arc::new(Gateway {
                expander: crate::imagegen_prompt::PromptExpander::from_env()?,
                base: base.trim_end_matches('/').into(),
                http: reqwest::Client::builder()
                    .timeout(Duration::from_secs(20))
                    .redirect(reqwest::redirect::Policy::none())
                    .build()?,
            }),
        }))
    }

    async fn connect_store(
        config: &DatabaseConfig,
        postgres_pool: Option<&PgPool>,
    ) -> Result<Store, Error> {
        let store = match config.kind() {
            DatabaseKind::Postgres => {
                Store::Postgres(postgres_pool.ok_or("PostgreSQL pool is missing")?.clone())
            }
            DatabaseKind::Sqlite => Store::Sqlite(SqlitePool::connect(config.url()).await?),
        };
        Ok(store)
    }

    pub async fn get(&self, id: &str) -> Result<Option<Job>, Error> {
        use sqlx::Row;
        let sql = "SELECT data FROM image_generation_jobs WHERE id=$1";
        let data: Option<String> = match &self.store {
            Store::Postgres(pool) => sqlx::query(sql)
                .bind(id)
                .fetch_optional(pool)
                .await?
                .map(|r| r.get("data")),
            Store::Sqlite(pool) => sqlx::query(sql)
                .bind(id)
                .fetch_optional(pool)
                .await?
                .map(|r| r.get("data")),
        };
        data.map(|d| decode_job(&d)).transpose()
    }

    pub async fn list(&self, owner: UserId) -> Result<Vec<Job>, Error> {
        let projection = match &self.store {
            Store::Postgres(_) => "(data::jsonb - 'image' - 'reference_images')::text AS data",
            Store::Sqlite(_) => "json_remove(data, '$.image', '$.reference_images') AS data",
        };
        let jobs = self.query_jobs(&format!("SELECT {projection} FROM image_generation_jobs WHERE owner_id=$1 AND state NOT IN ('declined','dismissed','expired') ORDER BY updated_at DESC LIMIT 20"), &owner.to_string()).await?;
        let mut visible = Vec::new();
        for mut job in jobs {
            if self.published(&job).await? {
                job.transition("dismissed");
                job.image = None;
                job.prompt.clear();
                job.expansion = None;
                self.save(&mut job).await?;
            } else {
                visible.push(job);
            }
        }
        Ok(visible)
    }

    pub async fn published(&self, job: &Job) -> Result<bool, Error> {
        let Some(media) = &job.media else {
            return Ok(false);
        };
        self.media_published(&media.id.to_string()).await
    }

    pub async fn media_published(&self, id: &str) -> Result<bool, Error> {
        let sql = "SELECT 1 FROM message_attachments WHERE cast(media_id AS TEXT)=$1 LIMIT 1";
        Ok(match &self.store {
            Store::Postgres(p) => sqlx::query(sql).bind(id).fetch_optional(p).await?.is_some(),
            Store::Sqlite(p) => sqlx::query(sql).bind(id).fetch_optional(p).await?.is_some(),
        })
    }

    async fn query_jobs(&self, sql: &str, arg: &str) -> Result<Vec<Job>, Error> {
        use sqlx::Row;
        let data: Vec<String> = match &self.store {
            Store::Postgres(pool) => sqlx::query(sql)
                .bind(arg)
                .fetch_all(pool)
                .await?
                .into_iter()
                .map(|r| r.get("data"))
                .collect(),
            Store::Sqlite(pool) => sqlx::query(sql)
                .bind(arg)
                .fetch_all(pool)
                .await?
                .into_iter()
                .map(|r| r.get("data"))
                .collect(),
        };
        data.into_iter().map(|s| decode_job(&s)).collect()
    }

    #[cfg(test)]
    pub async fn enqueue(
        &self,
        owner: UserId,
        channel: crate::domain::ChannelId,
        request: Uuid,
        prompt: String,
    ) -> Result<Job, Error> {
        self.enqueue_with_references(owner, channel, request, prompt, vec![])
            .await
    }

    #[cfg(test)]
    pub async fn enqueue_with_references(
        &self,
        owner: UserId,
        channel: crate::domain::ChannelId,
        request: Uuid,
        prompt: String,
        references: Vec<(String, String)>,
    ) -> Result<Job, Error> {
        self.enqueue_with_mode(
            owner,
            channel,
            request,
            prompt,
            references,
            PromptMode::Expanded,
        )
        .await
    }

    pub async fn enqueue_with_mode(
        &self,
        owner: UserId,
        channel: crate::domain::ChannelId,
        request: Uuid,
        prompt: String,
        references: Vec<(String, String)>,
        mode: PromptMode,
    ) -> Result<Job, Error> {
        self.enqueue_with_options(
            owner,
            channel,
            request,
            prompt,
            references,
            GenerationOptions {
                mode,
                ..Default::default()
            },
        )
        .await
    }

    pub async fn enqueue_with_options(
        &self,
        owner: UserId,
        channel: crate::domain::ChannelId,
        request: Uuid,
        prompt: String,
        references: Vec<(String, String)>,
        options: GenerationOptions,
    ) -> Result<Job, Error> {
        let GenerationOptions {
            mode,
            profile,
            seed,
            expected_profile_hash,
        } = options;
        let profile = profile.unwrap_or_else(profiles::default_id);
        if references.len() > 3 {
            return Err("too many reference images".into());
        }
        if maria_requested(&prompt) && references.len() > 2 {
            return Err("Maria needs one reference slot; use at most two draft images".into());
        }
        let (reference_ids, reference_images): (Vec<_>, Vec<_>) = references.into_iter().unzip();
        let id = Uuid::new_v5(
            &Uuid::NAMESPACE_URL,
            format!("sproyt:imagegen:{owner}:{request}").as_bytes(),
        )
        .to_string();
        if let Some(job) = self.get(&id).await? {
            if job.channel_id != channel
                || job.mode != mode
                || job.profile != profile
                || job.seed != seed
                || job.prompt != prompt
                || job.reference_ids != reference_ids
            {
                return Err("request id already used for a different image".into());
            }
            return Ok(job);
        }
        let profile_snapshot = self
            .profiles
            .resolve(&profile, expected_profile_hash.as_deref())?;
        let expansion = (mode == PromptMode::Literal)
            .then(|| crate::imagegen_prompt::literal_expansion(&prompt, reference_ids.len()));
        let job = Job {
            id,
            owner_id: owner.clone(),
            channel_id: channel.clone(),
            state: "queued".into(),
            prompt,
            mode,
            profile,
            profile_snapshot,
            seed,
            agent_identity: None,
            expansion,
            reference_ids,
            reference_images,
            created_at: now(),
            updated_at: now(),
            revision: 0,
            prompt_id: None,
            image: None,
            media: None,
            error: None,
        };
        let data = serde_json::to_string(&job)?;
        // Unique partial indexes enforce one unreviewed job per owner and at
        // most eight outstanding GPU requests, including across replicas.
        for slot in 1..=8 {
            let sql = "INSERT INTO image_generation_jobs(id,owner_id,channel_id,state,slot,updated_at,data) VALUES($1,$2,$3,'queued',$4,$5,$6) ON CONFLICT DO NOTHING";
            let inserted = match &self.store {
                Store::Postgres(p) => sqlx::query(sql)
                    .bind(&job.id)
                    .bind(owner.to_string())
                    .bind(channel.to_string())
                    .bind(slot)
                    .bind(now())
                    .bind(&data)
                    .execute(p)
                    .await?
                    .rows_affected(),
                Store::Sqlite(p) => sqlx::query(sql)
                    .bind(&job.id)
                    .bind(owner.to_string())
                    .bind(channel.to_string())
                    .bind(slot)
                    .bind(now())
                    .bind(&data)
                    .execute(p)
                    .await?
                    .rows_affected(),
            };
            if inserted == 1 {
                return Ok(job);
            }
        }
        if let Some(existing) = self.get(&job.id).await? {
            if existing.channel_id != job.channel_id
                || existing.mode != job.mode
                || existing.profile != job.profile
                || existing.seed != job.seed
                || existing.prompt != job.prompt
                || existing.reference_ids != job.reference_ids
            {
                return Err("request id already used for a different image".into());
            }
            return Ok(existing);
        }
        Err("Review your current image first, or try again when the queue has room.".into())
    }

    pub async fn save(&self, job: &mut Job) -> Result<bool, Error> {
        let previous = job.revision;
        job.revision += 1;
        let data = serde_json::to_string(job)?;
        let sql = "UPDATE image_generation_jobs SET state=$1, updated_at=$2, revision=$3, data=$4 WHERE id=$5 AND revision=$6";
        let affected = match &self.store {
            Store::Postgres(p) => sqlx::query(sql)
                .bind(&job.state)
                .bind(job.updated_at)
                .bind(job.revision)
                .bind(&data)
                .bind(&job.id)
                .bind(previous)
                .execute(p)
                .await?
                .rows_affected(),
            Store::Sqlite(p) => sqlx::query(sql)
                .bind(&job.state)
                .bind(job.updated_at)
                .bind(job.revision)
                .bind(&data)
                .bind(&job.id)
                .bind(previous)
                .execute(p)
                .await?
                .rows_affected(),
        };
        Ok(affected == 1)
    }

    pub fn start_worker(&self, mut shutdown: watch::Receiver<bool>) {
        let this = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = shutdown.changed() => break,
                    _ = tokio::time::sleep(Duration::from_secs(3)) => {
                        this.profiles.reload().await;
                        if let Err(error) = this.tick().await { tracing::warn!(%error, "image generation worker failed"); }
                    }
                }
            }
        });
    }

    async fn tick(&self) -> Result<(), Error> {
        let lease = now() + 120;
        let sql =
            "UPDATE image_generation_worker SET lease_until=$1 WHERE id=1 AND lease_until < $2";
        let claimed = match &self.store {
            Store::Postgres(p) => sqlx::query(sql)
                .bind(lease)
                .bind(now())
                .execute(p)
                .await?
                .rows_affected(),
            Store::Sqlite(p) => sqlx::query(sql)
                .bind(lease)
                .bind(now())
                .execute(p)
                .await?
                .rows_affected(),
        };
        if claimed == 0 {
            return Ok(());
        }
        let result = self.work_one().await;
        let sql = "UPDATE image_generation_worker SET lease_until=0 WHERE id=1 AND lease_until=$1";
        match &self.store {
            Store::Postgres(p) => {
                sqlx::query(sql).bind(lease).execute(p).await?;
            }
            Store::Sqlite(p) => {
                sqlx::query(sql).bind(lease).execute(p).await?;
            }
        }
        result
    }

    async fn work_one(&self) -> Result<(), Error> {
        // Expired previews are removed, while a small tombstone keeps request
        // idempotency after a client reconnects with an old request id.
        let jobs = self.query_jobs("SELECT data FROM image_generation_jobs WHERE state IN ('queued','submitting','running','accepting') OR (state NOT IN ('expired','declined','dismissed') AND updated_at < cast($1 AS BIGINT)) ORDER BY updated_at LIMIT 8", &(now() - RETENTION).to_string()).await?;
        for mut job in jobs {
            if now() - job.updated_at > RETENTION {
                job.transition("expired");
                job.reference_images.clear();
                job.image = None;
                job.prompt.clear();
                job.expansion = None;
                job.media = None;
                self.save(&mut job).await?;
                continue;
            }
            if !matches!(
                job.state.as_str(),
                "queued" | "submitting" | "running" | "accepting"
            ) {
                continue;
            }
            if job.state == "accepting" {
                if now() - job.updated_at > 120 {
                    job.transition("ready");
                    self.save(&mut job).await?;
                }
                continue;
            }
            if job.state == "submitting" {
                if !job.is_avatar() {
                    job.reference_images.clear();
                }
                job.transition("failed");
                job.error = Some("The server restarted during submission. The image may still be in ComfyUI; it was not queued again automatically.".into());
            } else if job.state == "queued" {
                if job.resolved_profile().is_err() {
                    job.transition("failed");
                    job.error =
                        Some("Ugyldig eller ukjend profilversjon. Jobben vart ikkje send.".into());
                    if !job.is_avatar() {
                        job.reference_images.clear();
                    }
                    self.save(&mut job).await?;
                    continue;
                }
                if self.offline().await {
                    job.transition("failed");
                    job.error = Some(crate::ai_availability::NOTICE.into());
                    if !job.is_avatar() {
                        job.reference_images.clear();
                    }
                    self.save(&mut job).await?;
                    continue;
                }
                if job.expansion.is_none() {
                    if job.mode == PromptMode::Literal {
                        job.expansion = Some(crate::imagegen_prompt::literal_expansion(
                            &job.prompt,
                            job.reference_ids.len(),
                        ));
                    } else if let Some(binding) = &job.agent_identity {
                        let identity = identity::get(&binding.identity_id)
                            .filter(|identity| identity.sha256() == binding.identity_sha256)
                            .ok_or("agent identity changed")?;
                        job.expansion = Some(match &self.gateway.expander {
                            Some(expander) => {
                                expander.expand_agent_request(&job.prompt, identity).await
                            }
                            None => crate::imagegen_prompt::agent_original_expansion(
                                &job.prompt,
                                identity,
                            ),
                        });
                    } else if let Some(expander) = &self.gateway.expander {
                        job.expansion = Some(
                            expander
                                .expand_with_references(&job.prompt, job.reference_ids.len())
                                .await,
                        );
                    } else if maria_requested(&job.prompt) {
                        job.expansion = Some(original_expansion(
                            &job.prompt,
                            job.reference_ids.len(),
                            None,
                        ));
                    }
                    if !self.save(&mut job).await? {
                        continue;
                    }
                }
                job.transition("submitting");
                if job.agent_identity.is_some() {
                    let authorized = match &self.store {
                        Store::Postgres(p) => {
                            let mut tx = p.begin().await?;
                            let allowed =
                                crate::chatbot::agent_images::submit_postgres(&mut tx, &mut job)
                                    .await?;
                            if allowed {
                                tx.commit().await?;
                            } else {
                                tx.rollback().await?;
                            }
                            allowed
                        }
                        Store::Sqlite(p) => {
                            let mut tx = p.begin_with("BEGIN IMMEDIATE").await?;
                            let allowed =
                                crate::chatbot::agent_images::submit_sqlite(&mut tx, &mut job)
                                    .await?;
                            if allowed {
                                tx.commit().await?;
                            } else {
                                tx.rollback().await?;
                            }
                            allowed
                        }
                    };
                    if !authorized {
                        job.transition("dismissed");
                        job.image = None;
                        job.reference_images.clear();
                        job.prompt.clear();
                        job.expansion = None;
                        self.save(&mut job).await?;
                        continue;
                    }
                } else if !self.save(&mut job).await? {
                    continue;
                }
                match tokio::time::timeout(Duration::from_secs(30), self.gateway.submit(&job)).await
                {
                    Ok(Ok(id)) => {
                        job.prompt_id = Some(id);
                        job.transition("running");
                    }
                    _ => {
                        job.transition("failed");
                        job.error = Some("Could not confirm the request with Santorini. It has not been retried automatically.".into());
                    }
                }
                if job.state == "running" || !job.is_avatar() {
                    job.reference_images.clear();
                }
            } else {
                match self.gateway.result(&job).await {
                    Ok(Some(image)) => {
                        job.image = Some(STANDARD.encode(image));
                        job.transition("ready");
                    }
                    Ok(None) if now() - job.updated_at <= 1800 => continue,
                    Ok(None) => {
                        job.transition("failed");
                        job.error = Some("Generation timed out after 30 minutes.".into());
                    }
                    Err(error) if error.to_string() == "ComfyUI generation failed" => {
                        job.transition("failed");
                        job.error = Some("Santorini could not generate this image. You can dismiss this request and try again.".into());
                    }
                    Err(_) if now() - job.updated_at <= 1800 => continue,
                    Err(_) => {
                        job.transition("failed");
                        job.error = Some("Could not retrieve the image from Santorini.".into());
                    }
                }
            }
            self.save(&mut job).await?;
            return Ok(());
        }
        Ok(())
    }
}

impl Gateway {
    async fn submit(&self, job: &Job) -> Result<String, Error> {
        let profile = job.resolved_profile()?;
        let mut uploaded = vec![];
        let mut images = job
            .reference_images
            .iter()
            .map(|image| STANDARD.decode(image))
            .collect::<Result<Vec<_>, _>>()?;
        if let Some(binding) = &job.agent_identity {
            let identity = identity::get(&binding.identity_id)
                .filter(|identity| identity.sha256() == binding.identity_sha256)
                .ok_or("agent identity changed")?;
            if !images.is_empty() {
                return Err("agent pictures accept only the configured canonical identity".into());
            }
            images.push(identity.reference.to_vec());
        } else if maria_requested(&job.prompt) {
            if images.len() > 2 {
                return Err("Maria needs one reference slot".into());
            }
            images.push(identity::MARIA.reference.to_vec());
        }
        for (index, image) in images.iter().enumerate() {
            let (extension, mime) = match image::guess_format(image) {
                Ok(image::ImageFormat::Png) => ("png", "image/png"),
                _ => ("jpg", "image/jpeg"),
            };
            let filename = format!("{}-{index}.{extension}", job.id);
            let boundary = format!("sproyt-{}", job.id);
            let mut body = format!("--{boundary}\r\nContent-Disposition: form-data; name=\"subfolder\"\r\n\r\nsproyt-private\r\n--{boundary}\r\nContent-Disposition: form-data; name=\"image\"; filename=\"{filename}\"\r\nContent-Type: {mime}\r\n\r\n").into_bytes();
            body.extend_from_slice(image);
            body.extend(format!("\r\n--{boundary}--\r\n").as_bytes());
            let result: Value = self
                .http
                .post(format!("{}/upload/image", self.base))
                .header(
                    reqwest::header::CONTENT_TYPE,
                    format!("multipart/form-data; boundary={boundary}"),
                )
                .body(body)
                .send()
                .await?
                .error_for_status()?
                .json()
                .await?;
            if result["name"] != filename || result["subfolder"] != "sproyt-private" {
                return Err("unexpected reference upload name".into());
            }
            uploaded.push(format!("sproyt-private/{filename}"));
        }
        let response: Value = self.http.post(format!("{}/prompt", self.base))
            .json(&json!({"prompt": profile.workflow(job.expansion.as_ref().map(|e| e.prompt.as_str()).unwrap_or(&job.prompt), job.sampler_seed(), profiles::references(job.expansion.as_ref().map(|e| e.scene).unwrap_or_default()), &uploaded), "client_id":job.id,
                "extra_data":{"extra_pnginfo":{"reference_photos":job.geographic_references(),"character_id":job.agent_identity.as_ref().map(|id|id.identity_id.as_str()).or_else(||maria_requested(&job.prompt).then_some("maria"))}}}))
            .send().await?.error_for_status()?.json().await?;
        let id = response["prompt_id"].as_str().ok_or("missing prompt id")?;
        Uuid::parse_str(id)?;
        Ok(id.into())
    }

    async fn result(&self, job: &Job) -> Result<Option<Vec<u8>>, Error> {
        let id = job.prompt_id.as_deref().ok_or("missing prompt id")?;
        let history: Value = self
            .http
            .get(format!("{}/history/{id}", self.base))
            .send()
            .await?
            .error_for_status()?
            .json()
            .await?;
        let item = &history[id];
        if item.is_null() {
            return Ok(None);
        }
        if item["status"]["status_str"] == "error" {
            return Err("ComfyUI generation failed".into());
        }
        let image = &item["outputs"]["9"]["images"][0];
        let filename = image["filename"].as_str().ok_or("missing output")?;
        let subfolder = image["subfolder"].as_str().unwrap_or("");
        if image["type"] != "output" || !filename.ends_with(".png") {
            return Err("unexpected output".into());
        }
        let response = self
            .http
            .get(format!("{}/view", self.base))
            .query(&[
                ("filename", filename),
                ("subfolder", subfolder),
                ("type", "output"),
            ])
            .send()
            .await?
            .error_for_status()?;
        let content = Self::image_bytes(response).await?;
        if !content.starts_with(b"\x89PNG\r\n\x1a\n") {
            return Err("invalid image".into());
        }
        Ok(Some(content))
    }

    async fn image_bytes(mut response: reqwest::Response) -> Result<Vec<u8>, Error> {
        if response
            .content_length()
            .is_some_and(|n| n > MAX_IMAGE as u64)
        {
            return Err("image too large".into());
        }
        let mut content = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            if content.len() + chunk.len() > MAX_IMAGE {
                return Err("image too large".into());
            }
            content.extend_from_slice(&chunk);
        }
        Ok(content)
    }
}

fn visual_references(scene: Scene) -> Vec<Value> {
    let mut refs = vec![];
    if scene != Scene::Other {
        refs.push(json!({"title":"Artemis ved Paros","url":"https://commons.wikimedia.org/wiki/File:20221101_440_Paros.jpg","credit":"Jean Housen · CC BY-SA 4.0"}));
    }
    if scene == Scene::Paroikia {
        refs.push(json!({"title":"Strandlinja i Paroikia","url":"https://commons.wikimedia.org/wiki/File:Paros_Parikia_01.jpg","credit":"Olaf Tausch · CC BY 3.0"}));
    }
    refs
}

#[cfg(test)]
impl ImageGeneration {
    pub(crate) fn test_sqlite_pool(pool: SqlitePool) -> Self {
        Self {
            store: Store::Sqlite(pool),
            profiles: profiles::Source::Legacy,
            gateway: Arc::new(Gateway {
                expander: None,
                base: "http://unused".into(),
                http: reqwest::Client::new(),
            }),
        }
    }
    pub(crate) fn test_postgres_pool(pool: PgPool) -> Self {
        Self {
            store: Store::Postgres(pool),
            profiles: profiles::Source::Legacy,
            gateway: Arc::new(Gateway {
                expander: None,
                base: "http://unused".into(),
                http: reqwest::Client::new(),
            }),
        }
    }
    pub(crate) async fn test(base: &str) -> Self {
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::raw_sql(include_str!(
            "../migrations/sqlite/0035_image_generation.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql("CREATE TABLE message_attachments(media_id TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        Self {
            store: Store::Sqlite(pool),
            profiles: profiles::Source::Legacy,
            gateway: Arc::new(Gateway {
                expander: None,
                base: base.into(),
                http: reqwest::Client::new(),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    fn legacy_workflow(
        id: &str,
        prompt: &str,
        seed: u64,
        scene: Scene,
        uploaded: &[String],
    ) -> Value {
        sproyt_image_profiles::LEGACY.get(id).unwrap().workflow(
            prompt,
            seed,
            profiles::references(scene),
            uploaded,
        )
    }
    use super::*;
    use crate::domain::ChannelId;

    #[tokio::test]
    async fn postgres_imagegen_uses_the_shared_connection_budget() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .min_connections(0)
            .acquire_timeout(Duration::from_millis(100))
            .connect(&url)
            .await
            .unwrap();
        let config = DatabaseConfig::new(url).unwrap();
        let Store::Postgres(imagegen_pool) = ImageGeneration::connect_store(&config, Some(&pool))
            .await
            .unwrap()
        else {
            unreachable!();
        };
        let held = pool.acquire().await.unwrap();
        assert!(matches!(
            sqlx::query_scalar::<_, i32>("select 1")
                .fetch_one(&imagegen_pool)
                .await,
            Err(sqlx::Error::PoolTimedOut)
        ));
        drop(held);
        assert_eq!(
            sqlx::query_scalar::<_, i32>("select 1")
                .fetch_one(&imagegen_pool)
                .await
                .unwrap(),
            1
        );
        assert_eq!(pool.size(), 1);
    }

    #[test]
    fn draft_references_take_priority_and_never_exceed_three_slots() {
        for count in 1..=3 {
            let uploads: Vec<String> = (0..count)
                .map(|i| format!("sproyt-private/draft-{i}.jpg"))
                .collect();
            let graph = legacy_workflow(
                "default",
                "Paint these subjects",
                42,
                Scene::Paroikia,
                &uploads,
            );
            assert_eq!(
                graph
                    .as_object()
                    .unwrap()
                    .values()
                    .filter(|n| n["class_type"] == "LoadImage")
                    .count(),
                3
            );
            for (i, path) in uploads.iter().enumerate() {
                assert_eq!(graph[(20 + i * 4).to_string()]["inputs"]["image"], *path);
            }
            if count < 3 {
                assert_eq!(
                    graph[(20 + count * 4).to_string()]["inputs"]["image"],
                    "sproyt-references/artemis-jean-housen.jpg"
                );
            }
        }
    }

    #[tokio::test]
    async fn draft_reference_snapshots_are_durable_private_and_part_of_idempotency() {
        let service = ImageGeneration::test("http://unused").await;
        let owner = UserId::named("reference-owner");
        let channel = ChannelId::generate();
        let request = Uuid::now_v7();
        let references = vec![("draft-id".into(), STANDARD.encode(b"private photo"))];
        let job = service
            .enqueue_with_references(
                owner.clone(),
                channel.clone(),
                request,
                "Paint this".into(),
                references.clone(),
            )
            .await
            .unwrap();
        assert_eq!(
            service
                .get(&job.id)
                .await
                .unwrap()
                .unwrap()
                .reference_images,
            job.reference_images
        );
        let listed = service.list(owner.clone()).await.unwrap();
        assert!(listed[0].reference_images.is_empty());
        assert_eq!(listed[0].view()["reference_count"], 1);
        assert!(listed[0].view().get("reference_images").is_none());
        assert_eq!(
            service
                .enqueue_with_references(
                    owner.clone(),
                    channel.clone(),
                    request,
                    "Paint this".into(),
                    references
                )
                .await
                .unwrap()
                .id,
            job.id
        );
        assert!(
            service
                .enqueue_with_references(owner, channel, request, "Paint this".into(), vec![])
                .await
                .is_err()
        );
        assert!(!service.media_published("draft-id").await.unwrap());
        let Store::Sqlite(pool) = &service.store else {
            unreachable!()
        };
        sqlx::query("INSERT INTO message_attachments(media_id) VALUES('draft-id')")
            .execute(pool)
            .await
            .unwrap();
        assert!(service.media_published("draft-id").await.unwrap());
    }

    #[test]
    fn scenes_route_only_appropriate_visual_references() {
        for (scene, count) in [(Scene::Other, 0), (Scene::Coast, 1), (Scene::Paroikia, 2)] {
            let graph = legacy_workflow("default", "Two friends", 42, scene, &[]);
            let nodes = graph.as_object().unwrap();
            assert_eq!(
                nodes
                    .values()
                    .filter(|n| n["class_type"] == "LoadImage")
                    .count(),
                count
            );
            assert_eq!(visual_references(scene).len(), count);
            assert!(
                !nodes
                    .values()
                    .any(|n| n["inputs"]["lora_name"]
                        == "Heartsync_Flux_NSFW_uncensored.safetensors")
            );
            // Every connection resolves, including the no-reference route.
            for node in nodes.values() {
                for input in node["inputs"].as_object().unwrap().values() {
                    if let Some(link) = input.as_array() {
                        assert!(nodes.contains_key(link[0].as_str().unwrap()));
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn imagegen_postgres_queue_contract() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let pool = sqlx::postgres::PgPoolOptions::new()
            .max_connections(1)
            .connect(&url)
            .await
            .unwrap();
        let schema = format!("imagegen_{}", Uuid::now_v7().simple());
        sqlx::raw_sql(&format!(
            "CREATE SCHEMA {schema}; SET search_path TO {schema};"
        ))
        .execute(&pool)
        .await
        .unwrap();
        sqlx::raw_sql(include_str!(
            "../migrations/postgres/0035_image_generation.sql"
        ))
        .execute(&pool)
        .await
        .unwrap();
        let service = ImageGeneration {
            store: Store::Postgres(pool.clone()),
            profiles: profiles::Source::mounted(
                std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
                    .join("crates/sproyt-image-profiles/src/legacy.json"),
            ),
            gateway: Arc::new(Gateway {
                expander: None,
                base: "http://127.0.0.1:1".into(),
                http: reqwest::Client::new(),
            }),
        };
        service.profiles.reload().await;
        let owner = UserId::named("postgres-image-owner");
        let channel = ChannelId::generate();
        let request = Uuid::now_v7();
        let mut job = service
            .enqueue(owner.clone(), channel.clone(), request, "sea".into())
            .await
            .unwrap();
        assert_eq!(
            service
                .enqueue(owner.clone(), channel, request, "sea".into())
                .await
                .unwrap()
                .id,
            job.id
        );
        let persisted = service.list(owner).await.unwrap();
        assert_eq!(persisted.len(), 1);
        assert!(persisted[0].profile_snapshot.is_some());
        assert_eq!(persisted[0].profile_snapshot, job.profile_snapshot);
        job.transition("submitting");
        assert!(service.save(&mut job).await.unwrap());
        service.tick().await.unwrap();
        assert_eq!(service.get(&job.id).await.unwrap().unwrap().state, "failed");
        sqlx::raw_sql(&format!(
            "SET search_path TO public; DROP SCHEMA {schema} CASCADE;"
        ))
        .execute(&pool)
        .await
        .unwrap();
    }

    #[test]
    fn uc_changes_only_the_model_chain() {
        let uploaded = ["draft.jpg".into()];
        let default = legacy_workflow("default", "Harbour", 42, Scene::Paroikia, &uploaded);
        let mut uc = legacy_workflow("uc", "Harbour", 42, Scene::Paroikia, &uploaded);
        assert!(default.get("12").is_none());
        assert_eq!(default["10"]["inputs"]["model"], json!(["1", 0]));
        assert_eq!(uc["10"]["inputs"]["model"], json!(["12", 0]));
        let extra = uc.as_object_mut().unwrap().remove("12").unwrap();
        assert_eq!(
            extra,
            json!({"class_type":"LoraLoaderModelOnly","inputs":{
                "model":["1",0],"lora_name":"qwen-image-edit-plus-nsfw-lora.safetensors","strength_model":0.7
            }})
        );
        uc["10"]["inputs"]["model"] = extra["inputs"]["model"].clone();
        assert_eq!(uc, default);
    }

    #[tokio::test]
    async fn profile_and_seed_are_durable_and_part_of_request_identity() {
        let service = ImageGeneration::test("http://unused").await;
        let channel = ChannelId::generate();
        let id = Uuid::now_v7();
        let submit = |profile: &str, seed| {
            service.enqueue_with_options(
                UserId::named("profile-owner"),
                channel.clone(),
                id,
                "Teapot".into(),
                vec![],
                GenerationOptions {
                    profile: Some(profile.into()),
                    expected_profile_hash: None,
                    seed,
                    mode: PromptMode::Expanded,
                },
            )
        };
        let job = submit("uc", Some(0)).await.unwrap();
        let same = submit("uc", Some(0)).await.unwrap();
        assert_eq!(same.id, job.id);
        let view = same.view();
        assert_eq!(view["profile"], "uc");
        assert_eq!(view["seed"], 0);
        assert_eq!(view["fixed_seed"], true);
        assert!(submit("default", Some(0)).await.is_err());
        assert!(submit("uc", None).await.is_err());
        assert!(submit("uc", Some(9)).await.is_err());
        let mut data = serde_json::to_value(&job).unwrap();
        data.as_object_mut().unwrap().remove("profile");
        data.as_object_mut().unwrap().remove("seed");
        let legacy = decode_job(&data.to_string()).unwrap();
        assert_eq!(legacy.profile, "default");
        assert_eq!(legacy.sampler_seed(), job.created_at as u64);
    }

    #[tokio::test]
    async fn profile_rollout_pins_jobs_across_reload_retry_worker_and_rollback() {
        use sproyt_image_profiles::LEGACY;
        let path = std::env::temp_dir().join(format!("sproyt-catalog-{}.json", Uuid::now_v7()));
        let mut service = ImageGeneration::test("http://unused").await;
        let owner = UserId::named("legacy-owner");
        let channel = ChannelId::generate();
        let submit = |s: ImageGeneration, user: UserId, id, hash: Option<String>| {
            let channel = channel.clone();
            async move {
                s.enqueue_with_options(
                    user,
                    channel,
                    id,
                    "A blue square".into(),
                    vec![],
                    GenerationOptions {
                        profile: Some("uc".into()),
                        expected_profile_hash: hash,
                        seed: Some(42),
                        mode: PromptMode::Literal,
                    },
                )
                .await
            }
        };
        let old = submit(service.clone(), owner, Uuid::now_v7(), None)
            .await
            .unwrap();
        assert!(old.profile_snapshot.is_none());
        service.profiles = profiles::Source::mounted(path.clone());
        service.profiles.reload().await;
        assert!(service.catalog().is_err());
        let user = UserId::named("mounted-owner");
        let id = Uuid::now_v7();
        assert!(
            submit(service.clone(), user.clone(), id, None)
                .await
                .is_err()
        );
        let mut next = serde_json::to_value(&*LEGACY).unwrap();
        next["profiles"][1]["loras"][0]["strength"] = json!(0.6);
        tokio::fs::write(&path, serde_json::to_vec(&next).unwrap())
            .await
            .unwrap();
        service.profiles.reload().await;
        let version = service.catalog().unwrap()["version"].clone();
        assert_ne!(version, LEGACY.version());
        let hash = service.catalog().unwrap()["profiles"][1]["hash"]
            .as_str()
            .unwrap()
            .to_owned();
        let admitted = submit(service.clone(), user.clone(), id, Some(hash.clone()))
            .await
            .unwrap();
        assert!(admitted.profile_snapshot.is_some());
        tokio::fs::write(&path, b"{bad").await.unwrap();
        service.profiles.reload().await;
        assert_eq!(version, service.catalog().unwrap()["version"]);
        tokio::fs::write(&path, serde_json::to_vec(&*LEGACY).unwrap())
            .await
            .unwrap();
        service.profiles.reload().await;
        tokio::fs::remove_file(&path).await.unwrap();
        assert_eq!(service.catalog().unwrap()["version"], LEGACY.version());
        let repeated = submit(service.clone(), user, id, Some(hash.clone()))
            .await
            .unwrap();
        assert_eq!(repeated.id, admitted.id);
        let new_owner = UserId::named("after-rollback");
        let new_id = Uuid::now_v7();
        assert!(
            submit(service.clone(), new_owner.clone(), new_id, Some(hash))
                .await
                .is_err()
        );
        let after = submit(service.clone(), new_owner, new_id, None)
            .await
            .unwrap();
        // A different worker has neither the file nor the proposed catalog.
        service.profiles = profiles::Source::Legacy;
        for (job, expected) in [(old, 0.7), (admitted, 0.6), (after, 0.7)] {
            let stored = service.get(&job.id).await.unwrap().unwrap();
            let graph = stored.resolved_profile().unwrap().workflow(
                "test",
                stored.sampler_seed(),
                &[],
                &[],
            );
            assert_eq!(graph["12"]["inputs"]["strength_model"], expected);
            assert_eq!(graph["7"]["inputs"]["seed"], 42);
        }
    }

    #[tokio::test]
    async fn invalid_snapshot_fails_without_submission_or_queue_poisoning() {
        let service = ImageGeneration::test("http://unused").await;
        let mut job = service
            .enqueue(
                UserId::named("unsupported"),
                ChannelId::generate(),
                Uuid::now_v7(),
                "test".into(),
            )
            .await
            .unwrap();
        job.profile_snapshot = Some(json!({"schema":"future"}));
        assert!(service.save(&mut job).await.unwrap());
        let mut null = serde_json::to_value(&job).unwrap();
        null["profile_snapshot"] = Value::Null;
        assert!(
            decode_job(&null.to_string())
                .unwrap()
                .resolved_profile()
                .is_err()
        );
        service.tick().await.unwrap();
        let failed = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(failed.state, "failed");
        assert!(failed.error.unwrap().contains("profilversjon"));
        assert!(failed.prompt_id.is_none());
    }

    #[tokio::test]
    async fn literal_mode_is_durable_and_distinguishes_admission() {
        let service = ImageGeneration::test("http://unused").await;
        let owner = UserId::named("literal-owner");
        let channel = ChannelId::generate();
        let request = Uuid::now_v7();
        let job = service
            .enqueue_with_mode(
                owner.clone(),
                channel.clone(),
                request,
                "Keep background. Add Maria.".into(),
                vec![
                    ("first".into(), STANDARD.encode(b"target")),
                    ("second".into(), STANDARD.encode(b"support")),
                ],
                PromptMode::Literal,
            )
            .await
            .unwrap();
        let restored = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(restored.mode, PromptMode::Literal);
        assert_eq!(restored.reference_ids, ["first", "second"]);
        assert!(restored.geographic_references().is_empty());
        let mut legacy = serde_json::to_value(&restored).unwrap();
        legacy.as_object_mut().unwrap().remove("mode");
        assert_eq!(
            serde_json::from_value::<Job>(legacy).unwrap().mode,
            PromptMode::Expanded
        );
        assert!(
            service
                .enqueue_with_mode(
                    owner.clone(),
                    channel.clone(),
                    request,
                    job.prompt.clone(),
                    vec![
                        ("first".into(), STANDARD.encode(b"target")),
                        ("second".into(), STANDARD.encode(b"support"))
                    ],
                    PromptMode::Expanded
                )
                .await
                .is_err()
        );
        assert!(
            service
                .enqueue_with_mode(
                    owner,
                    channel,
                    Uuid::now_v7(),
                    "Maria".into(),
                    vec![
                        ("1".into(), "x".into()),
                        ("2".into(), "x".into()),
                        ("3".into(), "x".into())
                    ],
                    PromptMode::Literal
                )
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn literal_admission_survives_previous_worker_json_roundtrip() {
        // Flatten captures all fields already known to the previous Job.
        // Its Expansion has exactly the previous enum-typed style and scene.
        #[derive(Serialize, Deserialize)]
        struct PreviousJob {
            expansion: Option<crate::imagegen_prompt::Expansion>,
            #[serde(flatten)]
            fields: serde_json::Map<String, Value>,
        }
        let service = ImageGeneration::test("http://unused").await;
        let job = service
            .enqueue_with_mode(
                UserId::named("mixed-worker"),
                ChannelId::generate(),
                Uuid::now_v7(),
                "Keep background. Add Maria.".into(),
                vec![("target".into(), STANDARD.encode(b"target"))],
                PromptMode::Literal,
            )
            .await
            .unwrap();
        let mut previous: PreviousJob =
            serde_json::from_value(serde_json::to_value(&job).unwrap()).unwrap();
        previous.fields.remove("mode");
        let expansion = previous.expansion.as_ref().unwrap();
        assert_eq!(expansion.scene, Scene::Other);
        assert!(expansion.style.is_none());
        assert!(expansion.prompt.starts_with(&job.prompt));
        // Previous work_one checks expansion.is_none() before any vLLM call.
        assert!(previous.expansion.is_some());
        let restored = decode_job(&serde_json::to_string(&previous).unwrap()).unwrap();
        assert_eq!(restored.mode, PromptMode::Literal);
        assert_eq!(restored.view()["mode"], "literal");
        assert!(restored.geographic_references().is_empty());
    }

    #[tokio::test]
    async fn literal_worker_submits_exact_text_without_automatic_references() {
        use axum::{Json, Router, routing::post};
        let captured = Arc::new(tokio::sync::Mutex::new(Value::Null));
        let sink = captured.clone();
        let app = Router::new().route(
            "/prompt",
            post(move |Json(value): Json<Value>| {
                let sink = sink.clone();
                async move {
                    *sink.lock().await = value;
                    Json(json!({"prompt_id":"c63ac052-a05a-4b5d-bfff-04429338df90"}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let service = ImageGeneration::test(&format!("http://{address}")).await;
        let job = service
            .enqueue_with_options(
                UserId::named("literal-worker"),
                ChannelId::generate(),
                Uuid::now_v7(),
                "A plain blue square".into(),
                vec![],
                GenerationOptions {
                    mode: PromptMode::Literal,
                    profile: Some("uc".into()),
                    expected_profile_hash: None,
                    seed: Some(12345),
                },
            )
            .await
            .unwrap();
        service.tick().await.unwrap();
        let saved = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(saved.state, "running");
        assert_eq!(saved.expansion.unwrap().prompt, "A plain blue square");
        let submitted = captured.lock().await;
        assert_eq!(submitted["prompt"]["4"]["inputs"]["prompt"], job.prompt);
        assert_eq!(submitted["prompt"]["7"]["inputs"]["seed"], 12345);
        assert_eq!(
            submitted["prompt"]["10"]["inputs"]["model"],
            json!(["12", 0])
        );
        assert!(submitted["prompt"]["20"].is_null());
        assert_eq!(
            submitted["extra_data"]["extra_pnginfo"]["reference_photos"],
            json!([])
        );
        task.abort();
    }

    #[test]
    fn literal_prompt_keeps_target_and_identity_roles_without_geography() {
        use crate::imagegen_prompt::literal_expansion;
        assert_eq!(
            literal_expansion("A plain red square", 0).prompt,
            "A plain red square"
        );
        let generation = literal_expansion("Draw Maria", 0);
        assert!(
            generation
                .prompt
                .contains("Image 1 is Maria's identity reference only")
        );
        assert!(generation.prompt.contains("same woman"));
        assert!(!generation.prompt.contains("edit target"));
        let edit = literal_expansion("Keep background. Add Maria.", 2);
        assert!(edit.prompt.starts_with("Keep background. Add Maria.\n"));
        assert!(edit.prompt.contains("image 1 is the edit target"));
        assert!(
            edit.prompt
                .contains("Images 2 through 2 are supporting references only")
        );
        assert!(
            edit.prompt
                .contains("Image 3 is Maria's identity reference only")
        );
        assert_eq!(edit.scene, Scene::Other);
        assert!(edit.sources.is_empty());
        assert!(edit.model.is_none());
        let graph = legacy_workflow(
            "default",
            &edit.prompt,
            1,
            edit.scene,
            &[
                "target.jpg".into(),
                "support.jpg".into(),
                "maria.png".into(),
            ],
        );
        assert_eq!(graph["20"]["inputs"]["image"], "target.jpg");
        assert_eq!(graph["28"]["inputs"]["image"], "maria.png");
        assert!(!graph.to_string().contains("artemis"));
    }

    #[tokio::test]
    async fn durable_admission_is_idempotent_bounded_and_owner_scoped() {
        let service = ImageGeneration::test("http://unused").await;
        let owner = UserId::named("alice");
        let channel = ChannelId::generate();
        let request = Uuid::now_v7();
        let job = service
            .enqueue(owner.clone(), channel.clone(), request, "seascape".into())
            .await
            .unwrap();
        let same = service
            .enqueue(owner.clone(), channel.clone(), request, "seascape".into())
            .await
            .unwrap();
        assert_eq!(job.id, same.id);
        assert!(
            service
                .enqueue(owner.clone(), channel.clone(), request, "different".into())
                .await
                .is_err()
        );
        assert!(
            service
                .enqueue(
                    owner.clone(),
                    channel.clone(),
                    Uuid::now_v7(),
                    "second".into()
                )
                .await
                .is_err()
        );
        for i in 1..8 {
            service
                .enqueue(
                    UserId::named(format!("user{i}")),
                    channel.clone(),
                    Uuid::now_v7(),
                    "sea".into(),
                )
                .await
                .unwrap();
        }
        assert!(
            service
                .enqueue(
                    UserId::named("ninth"),
                    channel.clone(),
                    Uuid::now_v7(),
                    "sea".into()
                )
                .await
                .is_err()
        );
        assert_eq!(service.list(owner).await.unwrap().len(), 1);
        assert!(
            service
                .list(UserId::named("outsider"))
                .await
                .unwrap()
                .is_empty()
        );
        // Only one competing decision may win, even from separate service clones.
        let mut first = job.clone();
        let mut stale = job;
        first.transition("ready");
        assert!(service.save(&mut first).await.unwrap());
        stale.transition("failed");
        assert!(!service.clone().save(&mut stale).await.unwrap());
        assert_eq!(
            service.get(&first.id).await.unwrap().unwrap().state,
            "ready"
        );
    }

    #[tokio::test]
    async fn disconnected_comfy_gives_the_chat_draft_an_actionable_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        drop(listener);
        let service = ImageGeneration::test(&format!("http://{address}")).await;
        let job = service
            .enqueue(
                UserId::named("alice"),
                ChannelId::generate(),
                Uuid::now_v7(),
                "Ein regndag ved sjøen".into(),
            )
            .await
            .unwrap();
        service.tick().await.unwrap();
        let failed = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(failed.state, "failed");
        assert_eq!(
            failed.error.as_deref(),
            Some(crate::ai_availability::NOTICE)
        );
        assert!(failed.prompt_id.is_none());
    }

    #[tokio::test]
    async fn worker_uses_fixed_workflow_and_recovers_ready_preview_from_database() {
        use axum::{
            Json, Router,
            routing::{get, post},
        };
        let captured = Arc::new(tokio::sync::Mutex::new(Value::Null));
        let sink = captured.clone();
        let id = Uuid::now_v7().to_string();
        let result_id = id.clone();
        let submit_id = id.clone();
        let app=Router::new().route("/prompt",post(move |Json(value):Json<Value>| {
            let sink=sink.clone();let id=submit_id.clone(); async move { *sink.lock().await=value; Json(json!({"prompt_id":id})) }
        })).route("/history/{id}",get(move || {let id=result_id.clone();async move {Json(json!({id:{"status":{"status_str":"success"},"outputs":{"9":{"images":[{"filename":"test.png","subfolder":"","type":"output"}]}}}}))}}))
        .route("/view",get(|| async { b"\x89PNG\r\n\x1a\nmock".to_vec() }))
        .route("/upload/image", post(|body: axum::body::Bytes| async move {
            let text = String::from_utf8(body.to_vec()).unwrap();
            assert!(text.contains("\r\n\r\nsproyt-private\r\n"));
            assert!(text.contains("\r\n\r\nprivate photo bytes\r\n"));
            let filename = text.split("filename=\"").nth(1).unwrap().split('"').next().unwrap();
            Json(json!({"name":filename,"subfolder":"sproyt-private","type":"input"}))
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let service = ImageGeneration::test(&format!("http://{address}")).await;
        let job = service
            .enqueue_with_references(
                UserId::named("alice"),
                ChannelId::generate(),
                Uuid::now_v7(),
                "an oil painting of the sea".into(),
                vec![("photo-id".into(), STANDARD.encode(b"private photo bytes"))],
            )
            .await
            .unwrap();
        service.tick().await.unwrap();
        assert_eq!(
            service.get(&job.id).await.unwrap().unwrap().state,
            "running"
        );
        service.clone().tick().await.unwrap();
        let ready = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(ready.state, "ready");
        assert!(ready.image.is_some());
        assert!(ready.view().get("image").is_none());
        assert!(ready.media.is_none());
        assert!(ready.reference_images.is_empty());
        let submitted = captured.lock().await;
        assert_eq!(
            submitted["prompt"]["20"]["inputs"]["image"],
            format!("sproyt-private/{}-0.jpg", job.id)
        );
        assert_eq!(submitted["prompt"]["4"]["inputs"]["prompt"], job.prompt);
        assert_eq!(
            submitted["prompt"]["1"]["inputs"]["unet_name"],
            "qwen_image_edit_2511_fp8mixed.safetensors"
        );
        task.abort();
    }

    #[tokio::test]
    #[ignore = "one explicitly requested private ComfyUI proof; never posts a channel message"]
    async fn agent_identity_real_comfy_private_probe() {
        let base = std::env::var("SPROYT_AGENT_IMAGE_PROBE_BASE").expect("explicit probe endpoint");
        let output = std::path::PathBuf::from(
            std::env::var("SPROYT_AGENT_IMAGE_PROBE_OUTPUT").expect("private output directory"),
        );
        assert!(output.is_absolute());
        std::fs::create_dir_all(&output).unwrap();
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let queue: Value = http
            .get(format!("{base}/queue"))
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap();
        assert!(
            queue["queue_running"].as_array().unwrap().is_empty()
                && queue["queue_pending"].as_array().unwrap().is_empty(),
            "do not disturb an occupied GPU queue"
        );
        let identity = identity::get("maria-v1").unwrap();
        let mut job=ImageGeneration::agent_job(&Uuid::now_v7().to_string(),UserId::named("private-agent-picture-proof"),crate::domain::ChannelId::generate(),"Candid realistic portrait of the configured adult agent, around 35 years old, standing outside a whitewashed Greek cafe in a casual linen shirt. Natural skin texture and adult facial detail. Friendly subtle expression, hands relaxed, not resting chin in a hand. Clearly generated fictional image, no text or source facts.".into(),identity.id.into(),identity.sha256());
        job.expansion = Some(crate::imagegen_prompt::agent_original_expansion(
            &job.prompt,
            identity,
        ));
        let gateway = Gateway {
            expander: None,
            base,
            http,
        };
        job.prompt_id = Some(
            tokio::time::timeout(Duration::from_secs(35), gateway.submit(&job))
                .await
                .expect("no blind resubmission")
                .unwrap(),
        );
        let bytes = tokio::time::timeout(Duration::from_secs(240), async {
            loop {
                if let Some(bytes) = gateway.result(&job).await.unwrap() {
                    break bytes;
                }
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        })
        .await
        .expect("bounded private generation");
        let path = output.join(format!("agent-maria-{}.png", job.id));
        std::fs::write(&path, &bytes).unwrap();
        use sha2::Digest;
        std::fs::write(output.join("comfy-proof.json"),serde_json::to_vec_pretty(&json!({"job_id":job.id,"prompt_id":job.prompt_id,"identity_id":identity.id,"identity_sha256":identity.sha256(),"image_sha256":hex::encode(sha2::Sha256::digest(&bytes)),"image_bytes":bytes.len(),"file":path,"channel_posted":false,"expansion":"explicit canonical identity, server fallback","visual_age_check":"pending"})).unwrap()).unwrap();
    }

    #[tokio::test]
    async fn maria_worker_uploads_embedded_identity_without_vllm() {
        use axum::{Json, Router, routing::post};
        let captured = Arc::new(tokio::sync::Mutex::new(Value::Null));
        let sink = captured.clone();
        let uploads = Arc::new(tokio::sync::Mutex::new(0usize));
        let upload_count = uploads.clone();
        let app = Router::new()
            .route(
                "/upload/image",
                post(move |body: axum::body::Bytes| {
                    let uploads = upload_count.clone();
                    async move {
                        let mut count = uploads.lock().await;
                        let marker: &[u8] = if *count == 0 {
                            b"Content-Type: image/jpeg\r\n\r\n"
                        } else {
                            b"Content-Type: image/png\r\n\r\n"
                        };
                        let header_end = body
                            .windows(marker.len())
                            .position(|w| w == marker)
                            .unwrap()
                            + marker.len();
                        let header = String::from_utf8_lossy(&body[..header_end]);
                        let filename = header
                            .split("filename=\"")
                            .nth(1)
                            .unwrap()
                            .split('"')
                            .next()
                            .unwrap();
                        let expected: &[u8] = if *count == 0 {
                            b"draft scene"
                        } else {
                            include_bytes!("../assets/imagegen-characters/maria/references/01-expression-and-context-sheet.png")
                        };
                        assert!(body[header_end..].starts_with(expected));
                        *count += 1;
                        Json(json!({"name":filename,"subfolder":"sproyt-private","type":"input"}))
                    }
                })
                .layer(axum::extract::DefaultBodyLimit::max(MAX_IMAGE)),
            )
            .route(
                "/prompt",
                post(move |Json(value): Json<Value>| {
                    let sink = sink.clone();
                    async move {
                        *sink.lock().await = value;
                        Json(json!({"prompt_id":Uuid::now_v7().to_string()}))
                    }
                }),
            );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let service = ImageGeneration::test(&format!("http://{address}")).await;
        let owner = UserId::named("maria-owner");
        let channel = ChannelId::generate();
        assert!(
            service
                .enqueue_with_references(
                    owner.clone(),
                    channel.clone(),
                    Uuid::now_v7(),
                    "Maria".into(),
                    (0..3)
                        .map(|i| (i.to_string(), STANDARD.encode(b"draft scene")))
                        .collect()
                )
                .await
                .is_err()
        );
        let job = service
            .enqueue_with_references(
                owner,
                channel,
                Uuid::now_v7(),
                "Maria in this kitchen".into(),
                vec![("scene-id".into(), STANDARD.encode(b"draft scene"))],
            )
            .await
            .unwrap();
        service.tick().await.unwrap();
        let saved = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(saved.state, "running");
        assert_eq!(*uploads.lock().await, 2);
        assert!(saved.reference_images.is_empty());
        assert_eq!(saved.view()["character_id"], "maria");
        assert_eq!(saved.view()["reference_count"], 1);
        let submitted = captured.lock().await;
        assert_eq!(
            submitted["prompt"]["20"]["inputs"]["image"],
            format!("sproyt-private/{}-0.jpg", job.id)
        );
        assert_eq!(
            submitted["prompt"]["24"]["inputs"]["image"],
            format!("sproyt-private/{}-1.png", job.id)
        );
        assert!(
            submitted["prompt"]["4"]["inputs"]["prompt"]
                .as_str()
                .unwrap()
                .contains("image 2 exclusively as Maria")
        );
        assert!(submitted["prompt"].get("28").is_none());
        assert_eq!(
            submitted["extra_data"]["extra_pnginfo"]["character_id"],
            "maria"
        );
        task.abort();
    }

    #[tokio::test]
    async fn interrupted_submission_is_not_duplicated_and_previews_expire() {
        let service = ImageGeneration::test("http://127.0.0.1:1").await;
        let mut job = service
            .enqueue(
                UserId::named("alice"),
                ChannelId::generate(),
                Uuid::now_v7(),
                "sea".into(),
            )
            .await
            .unwrap();
        job.transition("submitting");
        service.save(&mut job).await.unwrap();
        service.tick().await.unwrap();
        let mut recovered = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(recovered.state, "failed");
        recovered.transition("ready");
        recovered.image = Some("private".into());
        recovered.updated_at = now() - RETENTION - 1;
        service.save(&mut recovered).await.unwrap();
        service.tick().await.unwrap();
        let expired = service.get(&job.id).await.unwrap().unwrap();
        assert_eq!(expired.state, "expired");
        assert!(expired.image.is_none());
        assert!(expired.prompt.is_empty());
    }
}
