use std::str::FromStr;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::{DateTime, Duration, Utc};
use sha2::{Digest, Sha256};
use sqlx::{Row, SqlitePool, sqlite::SqliteConnectOptions};
use uuid::Uuid;

use crate::agent::{
    ActivityProvenance, AgentFuture, AgentPrincipal, AgentRepository, AgentScope, CreateAgent,
    CreatedAgent, GrantAgent, MessageProvenance, RotatedCredential,
};
use crate::domain::{
    AcceptCircleInvitation, AcceptEnrollmentInvitation, AcceptedChatInvitation,
    ActivateEnrollmentInvitation, AddChannelMember, Channel, ChannelId, ChannelKind, ChannelRef,
    ChannelSequence, ChannelSlug, ChannelSummary, ChatMessage, ChatRepository, Circle, CircleId,
    CircleInvitation, CircleMembership, CircleRole, CreateChannel, CreateChatInvitation,
    CreateCircle, CreateCircleInvitation, DeleteCircle, DeleteMessage, DiscoverableChannel,
    DisplayName, EditMessage, EmojiUse, EnrollmentInvitation, EnrollmentInvitationState, Handle,
    InboxMention, InvitationId, InvitationPreview, InvitationResponse, InvitationTarget,
    InvitationTokenCommand, IssuedChatInvitation, IssuedEnrollmentInvitation, IssuedInvitation,
    JoinChannel, LeaveChannel, LoadRecentMessages, MarkRead, MediaId, MediaObject, MediaUpload,
    MediaVariant, Membership, MembershipRole, MessageBody, MessageId, Policy,
    PrepareEnrollmentInvitation, RenameCircle, RepositoryError, RepositoryFuture, SavedStatus,
    SendMessage, SetCircleMemberRole, UpdateChannelDescription, User, UserId, UserProfile,
    UserTask, enrollment_email_hash, enrollment_token_hash, generate_enrollment_token,
};
use crate::integration::{
    AlertState, DeliveryResult, GRAFANA_PROVIDER, IncomingAlert, IncomingReport, IntegrationFuture,
    IntegrationRepository,
};
use crate::notification::enqueue_message_sqlite;
use crate::process::{
    EnqueueCorrelation, EnqueueInspection, EnqueueProcessStart, OutboxId, OutboxJob,
    OutboxOperation, ProcessError, ProcessEvent, ProcessLink, ProcessLinkId, ProcessRepository,
    ProcessRepositoryFuture, ProcessView, SetCircleFeature, StartProcess, StartedProcess,
};

use super::{media_ids_from_body, sql_error, storage};

async fn integration_channel_sqlite(
    executor: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    agent_id: &UserId,
    credential_id: Uuid,
) -> Result<ChannelId, RepositoryError> {
    let now = Utc::now();
    let rows = sqlx::query_scalar::<_, String>(
        "select g.channel_id from agent_profiles p join agent_grants g on g.agent_id=p.agent_id \
         where p.agent_id=? and p.provider=? and p.revoked_at is null \
         and (p.expires_at is null or p.expires_at>?) and g.scope='send_messages' \
         and g.channel_id is not null and g.circle_id is null and g.revoked_at is null \
         and (g.expires_at is null or g.expires_at>?) and exists \
         (select 1 from channel_memberships m where m.channel_id=g.channel_id and m.user_id=p.agent_id) \
         and not exists(select 1 from agent_grants extra where extra.agent_id=p.agent_id \
         and extra.id<>g.id and extra.revoked_at is null and (extra.expires_at is null or extra.expires_at>?)) \
         and exists(select 1 from agent_credentials c where c.id=? \
         and c.agent_id=p.agent_id and c.revoked_at is null and c.expires_at>?) limit 2",
    )
    .bind(agent_id.to_string()).bind(GRAFANA_PROVIDER).bind(now).bind(now).bind(now)
    .bind(credential_id.to_string()).bind(now)
    .fetch_all(&mut **executor).await.map_err(sql_error)?;
    match rows.as_slice() {
        [channel_id] => ChannelId::new(channel_id.clone()).map_err(storage),
        _ => Err(RepositoryError::PermissionDenied),
    }
}

async fn insert_integration_message_sqlite(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    agent_id: UserId,
    channel_id: ChannelId,
    body: MessageBody,
) -> Result<ChatMessage, RepositoryError> {
    let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence=next_sequence+1 where channel_id=? returning next_sequence-1")
        .bind(channel_id.to_string()).fetch_optional(&mut **transaction).await.map_err(sql_error)?
        .ok_or(RepositoryError::NotFound)?;
    let sender_display_name = DisplayName::new(
        sqlx::query_scalar::<_, String>("select display_name from users where id=?")
            .bind(agent_id.to_string())
            .fetch_one(&mut **transaction)
            .await
            .map_err(sql_error)?,
    )
    .map_err(storage)?;
    let message = ChatMessage {
        id: MessageId::generate(),
        channel_id,
        parent_message_id: None,
        sender_id: agent_id,
        sender_display_name,
        body,
        sequence: ChannelSequence::try_from(sequence).map_err(storage)?,
        sent_at: persisted_now(),
        edited_at: None,
        deleted_at: None,
    };
    sqlx::query("insert into messages(id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at) values(?,?,null,?,?,?,?,?)")
        .bind(message.id.as_uuid().to_string()).bind(message.channel_id.to_string()).bind(message.sender_id.to_string())
        .bind(message.sender_display_name.as_str()).bind(sequence).bind(message.body.as_str()).bind(message.sent_at)
        .execute(&mut **transaction).await.map_err(sql_error)?;
    enqueue_message_sqlite(transaction, &message).await?;
    Ok(message)
}

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations/sqlite");

#[derive(Clone)]
pub struct SqliteChatRepository {
    pool: SqlitePool,
    circle_updates: tokio::sync::broadcast::Sender<()>,
}

impl SqliteChatRepository {
    #[cfg(test)]
    pub(crate) fn event_store_for_test(&self) -> crate::events::EventStore {
        crate::events::EventStore(crate::topics::TopicStore::Sqlite(self.pool.clone()))
    }
    #[cfg(test)]
    pub(crate) fn media_store_for_test(
        &self,
        limits: crate::media_store::UploadLimits,
    ) -> crate::media_store::MediaStore {
        crate::media_store::MediaStore::test_sqlite(self.pool.clone(), limits)
    }
    pub async fn connect(url: &str) -> Result<Self, RepositoryError> {
        let options = SqliteConnectOptions::from_str(url)
            .map_err(storage)?
            .create_if_missing(true)
            .foreign_keys(true)
            // A direct conversation is protected by a unique, normalized user
            // pair.  Giving a competing writer a short chance to wait lets it
            // observe that row and return it, rather than surfacing SQLITE_BUSY
            // to two people who happened to start the same DM together.
            .busy_timeout(std::time::Duration::from_secs(5));
        let pool = SqlitePool::connect_with(options).await.map_err(sql_error)?;
        Ok(Self {
            pool,
            circle_updates: tokio::sync::broadcast::channel(128).0,
        })
    }

    pub async fn migrate(&self) -> Result<(), RepositoryError> {
        MIGRATOR.run(&self.pool).await.map_err(storage)
    }
}

use crate::{account_data::AccountExportRepository, domain::ProfileRepository};

impl ProfileRepository for SqliteChatRepository {
    fn upsert_user(&self, user: User) -> RepositoryFuture<'_, User> {
        Box::pin(async move {
            // Take the SQLite write reservation before checking a candidate
            // handle.  Deferred read transactions deadlock under parallel
            // first logins (read-lock followed by write-lock promotion).
            // The guard rolls back errors and cancellation before this
            // connection can return to the pool with an open write reservation.
            let mut transaction = self
                .pool
                .begin_with("BEGIN IMMEDIATE")
                .await
                .map_err(sql_error)?;
            let mut user = user;
            let source: Option<String> =
                sqlx::query_scalar("select handle_source from users where id=?")
                    .bind(user.id.to_string())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
            let supplied_handle = user.handle.is_some();
            if user.kind == crate::domain::PrincipalKind::Human
                && user.handle.is_none()
                && source.is_none()
            {
                user.handle = Some(Handle::from_external(user.display_name.as_str()));
            }
            if let Some(handle) = user.handle.clone()
                && source.as_deref() != Some("oidc")
            {
                for ordinal in 1..10_000_u32 {
                    let candidate = handle.with_suffix(ordinal).to_string();
                    let occupied: Option<String> = sqlx::query_scalar(
                        "select id from users where handle collate nocase = ? and id <> ?",
                    )
                    .bind(&candidate)
                    .bind(user.id.to_string())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                    if occupied.is_none() {
                        user.handle = Some(Handle::new(candidate).map_err(storage)?);
                        break;
                    }
                }
            }
            sqlx::query(
                "insert into users (id, kind, display_name, handle, handle_source, external_provider, external_subject, created_at) values (?, ?, ?, ?, case when ? is null then null when ? then 'oidc' else 'legacy' end, ?, ?, ?) on conflict(id) do update set kind = excluded.kind, external_provider = excluded.external_provider, external_subject = excluded.external_subject, handle = case when users.handle_source = 'legacy' and excluded.handle is not null and ? then excluded.handle else users.handle end, handle_source = case when users.handle_source = 'legacy' and excluded.handle is not null and ? then 'oidc' else users.handle_source end",
            )
            .bind(user.id.to_string())
            .bind(user.kind.as_str())
            .bind(user.display_name.as_str())
            .bind(user.handle.as_ref().map(Handle::as_str))
            .bind(user.handle.as_ref().map(Handle::as_str))
            .bind(supplied_handle)
            .bind(&user.external_provider)
            .bind(&user.external_subject)
            .bind(user.created_at)
            .bind(supplied_handle)
            .bind(supplied_handle)
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?;
            if user.kind == crate::domain::PrincipalKind::Human {
                let existing = sqlx::query_scalar::<_, i64>(
                    "select ordinal from signup_ordinals where user_id = ?",
                )
                .bind(user.id.to_string())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?;
                if existing.is_none() {
                    let ordinal = sqlx::query_scalar::<_, i64>("update signup_ordinal_counter set next_ordinal = next_ordinal + 1 where singleton = 1 returning next_ordinal - 1")
                        .fetch_one(&mut *transaction).await.map_err(sql_error)?;
                    sqlx::query("insert into signup_ordinals(user_id, ordinal) values (?, ?)")
                        .bind(user.id.to_string())
                        .bind(ordinal)
                        .execute(&mut *transaction)
                        .await
                        .map_err(sql_error)?;
                }
            }
            sqlx::query("insert into channel_memberships (channel_id, user_id, role) select id, ?, 'member' from channels where slug = 'general' and circle_id is null on conflict(channel_id, user_id) do nothing")
                .bind(user.id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(user)
        })
    }
}

impl AccountExportRepository for SqliteChatRepository {
    fn start_user_export(
        &self,
        actor: UserId,
        deadline: tokio::time::Instant,
        permit: tokio::sync::OwnedSemaphorePermit,
    ) -> crate::account_data::AccountExportFuture<'_> {
        use crate::account_data::{AccountExport, AccountExportError};

        Box::pin(async move {
            // A rollback-journal snapshot can delay SQLite writes. Bound the
            // local export to less than the configured five-second busy wait.
            let deadline =
                deadline.min(tokio::time::Instant::now() + std::time::Duration::from_secs(4));
            let mut tx = tokio::time::timeout_at(deadline, self.pool.begin())
                .await
                .map_err(|_| AccountExportError::Timeout)?
                .map_err(sql_error)?;
            Ok(AccountExport::start(
                deadline,
                permit,
                |writer| async move {
                    super::account_export::write_account_export!(tx, false, actor, writer)
                },
            ))
        })
    }
}

impl ChatRepository for SqliteChatRepository {
    fn typing_pulse(&self, actor: UserId, channel: ChannelId) -> RepositoryFuture<'_, bool> {
        Box::pin(async move {
            ensure_membership(&self.pool, &channel, &actor).await?;
            Ok(false)
        })
    }

    fn profile_avatar(&self, person: UserId) -> RepositoryFuture<'_, Option<Vec<u8>>> {
        Box::pin(async move {
            sqlx::query_scalar("select jpeg from profile_avatars where owner_id = $1")
                .bind(person.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)
        })
    }

    fn health_check(&self) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            sqlx::query_scalar::<_, i64>("select 1")
                .fetch_one(&self.pool)
                .await
                .map_err(sql_error)
                .map(|_| ())
        })
    }

    fn signup_ordinal<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Option<u64>> {
        Box::pin(async move {
            let value = sqlx::query_scalar::<_, i64>(
                "select ordinal from signup_ordinals where user_id = ?",
            )
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            value
                .map(|ordinal| {
                    u64::try_from(ordinal)
                        .map_err(|_| RepositoryError::Storage("invalid signup ordinal".to_owned()))
                })
                .transpose()
        })
    }

    fn update_profile<'a>(
        &'a self,
        actor: UserId,
        display_name: DisplayName,
    ) -> RepositoryFuture<'a, UserProfile> {
        Box::pin(async move {
            let result = sqlx::query("update users set display_name=? where id=? and kind='human'")
                .bind(display_name.as_str())
                .bind(actor.to_string())
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::PermissionDenied);
            }
            let row = sqlx::query("select id,kind,display_name,handle,external_provider,external_subject,created_at,status_text,status_emoji,status_expires_at,exists(select 1 from signup_ordinals where user_id=users.id and ordinal<=50) early_adopter from users where id=?")
                .bind(actor.to_string()).fetch_one(&self.pool).await.map_err(sql_error)?;
            user_profile_from_row(row)
        })
    }

    fn list_human_users<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<User>> {
        Box::pin(async move {
            let exists = sqlx::query_scalar::<_, i64>("select 1 from users where id = ?")
                .bind(actor.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
            if exists.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select id, kind, display_name, handle, external_provider, external_subject, created_at from users where kind = 'human' order by display_name collate nocase, id")
                .fetch_all(&self.pool)
                .await
                .map_err(sql_error)?;
            rows.into_iter().map(user_from_row).collect()
        })
    }

    fn list_user_profiles<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<UserProfile>> {
        Box::pin(async move {
            let exists = sqlx::query_scalar::<_, i64>("select 1 from users where id = ?")
                .bind(actor.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
            if exists.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select id, kind, display_name, handle, external_provider, external_subject, created_at, status_text, status_emoji, status_expires_at, exists(select 1 from signup_ordinals where user_id=users.id and ordinal<=50) early_adopter from users where kind = 'human' order by display_name collate nocase, id")
                .fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(user_profile_from_row).collect()
        })
    }

    fn person_card<'a>(
        &'a self,
        viewer: UserId,
        person: UserId,
    ) -> RepositoryFuture<'a, crate::domain::PersonCard> {
        Box::pin(async move {
            let row = sqlx::query(
                "select u.*, o.ordinal, coalesce(o.ordinal <= 50, false) as early_adopter
                from users u left join signup_ordinals o on o.user_id = u.id
                where u.id = ? and u.kind = 'human' and exists
                (select 1 from users viewer where viewer.id = ? and viewer.kind = 'human')",
            )
            .bind(person.to_string())
            .bind(viewer.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?
            .ok_or(RepositoryError::NotFound)?;
            let ordinal = row
                .try_get::<Option<i64>, _>("ordinal")
                .map_err(storage)?
                .map(u64::try_from)
                .transpose()
                .map_err(storage)?;
            let profile = user_profile_from_row(row)?;
            let rows = sqlx::query(
                "select m.* from messages m
                join channel_memberships membership on membership.channel_id = m.channel_id
                where m.sender_id = ? and membership.user_id = ? and m.deleted_at is null
                order by m.created_at desc, m.id desc limit 5",
            )
            .bind(person.to_string())
            .bind(viewer.to_string())
            .fetch_all(&self.pool)
            .await
            .map_err(sql_error)?;
            let messages = rows
                .into_iter()
                .map(chat_message)
                .collect::<Result<Vec<_>, _>>()?;
            Ok(crate::domain::PersonCard::new(profile, ordinal, messages))
        })
    }

    fn list_circle_user_profiles<'a>(
        &'a self,
        actor: UserId,
        circle_id: CircleId,
    ) -> RepositoryFuture<'a, Vec<UserProfile>> {
        Box::pin(async move {
            let allowed = sqlx::query_scalar::<_, i64>(
                "select 1 from circle_memberships where circle_id = ? and user_id = ?",
            )
            .bind(circle_id.to_string())
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select u.id,u.kind,u.display_name,u.handle,u.external_provider,u.external_subject,u.created_at,u.status_text,u.status_emoji,u.status_expires_at,exists(select 1 from signup_ordinals where user_id=u.id and ordinal<=50) early_adopter from users u join circle_memberships m on m.user_id=u.id where m.circle_id=? and u.kind='human' order by u.display_name collate nocase,u.id")
                .bind(circle_id.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(user_profile_from_row).collect()
        })
    }

    fn set_user_status<'a>(
        &'a self,
        actor: UserId,
        text: String,
        emoji: String,
        expires_at: Option<chrono::DateTime<Utc>>,
    ) -> RepositoryFuture<'a, UserProfile> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            // The first write locks the user before history updates and eviction.
            let result = sqlx::query("update users set status_text = ?, status_emoji = ?, status_expires_at = ? where id = ? and kind = 'human'")
                .bind(&text).bind(&emoji).bind(expires_at).bind(actor.to_string())
                .execute(&mut *tx).await.map_err(sql_error)?;
            if result.rows_affected() == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            let row = sqlx::query("select id, kind, display_name, handle, external_provider, external_subject, created_at, status_text, status_emoji, status_expires_at, exists(select 1 from signup_ordinals where user_id=users.id and ordinal<=50) early_adopter from users where id = ?")
                .bind(actor.to_string()).fetch_one(&mut *tx).await.map_err(sql_error)?;
            if !text.is_empty() || !emoji.is_empty() {
                sqlx::query(r#"insert into personal_statuses(user_id,text,emoji,save_count,last_used_at) values(?,?,?,1,?) on conflict(user_id,text,emoji) do update set save_count=case when personal_statuses.save_count<9223372036854775807 then personal_statuses.save_count+1 else personal_statuses.save_count end,last_used_at=excluded.last_used_at"#)
                    .bind(actor.to_string()).bind(&text).bind(&emoji).bind(Utc::now())
                    .execute(&mut *tx).await.map_err(sql_error)?;
                sqlx::query(r#"delete from personal_statuses where user_id=?1 and (text,emoji) in (select text,emoji from personal_statuses where user_id=?1 order by save_count desc,last_used_at desc,text,emoji limit -1 offset 20)"#)
                    .bind(actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            }
            let profile = user_profile_from_row(row)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(profile)
        })
    }

    fn saved_statuses<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<SavedStatus>> {
        Box::pin(async move {
            let rows = sqlx::query(r#"select text,emoji,save_count,last_used_at from personal_statuses where user_id=? order by save_count desc,last_used_at desc,text,emoji"#)
                .bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(saved_status_from_row).collect()
        })
    }

    fn remove_saved_status<'a>(
        &'a self,
        actor: UserId,
        text: String,
        emoji: String,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            // Acquire SQLite's write lock before any read, avoiding lock upgrades.
            let result = sqlx::query("update users set id=id where id=? and kind='human'")
                .bind(actor.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            if result.rows_affected() == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("delete from personal_statuses where user_id=? and text=? and emoji=?")
                .bind(actor.to_string())
                .bind(text)
                .bind(emoji)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }

    fn store_media<'a>(
        &'a self,
        upload: MediaUpload,
        sha256: String,
    ) -> RepositoryFuture<'a, MediaObject> {
        Box::pin(async move {
            let allowed = sqlx::query_scalar::<_, i64>(
                "select 1 from channel_memberships where channel_id=? and user_id=?",
            )
            .bind(upload.channel_id.to_string())
            .bind(upload.actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let media = MediaObject {
                id: MediaId::generate(),
                owner_id: upload.actor,
                channel_id: upload.channel_id,
                original_filename: upload.filename,
                content_type: upload.content_type,
                size_bytes: upload.content.len() as u64,
                sha256,
                width: upload.dimensions.map(|value| value.0),
                height: upload.dimensions.map(|value| value.1),
                duration_ms: None,
                alt_text: String::new(),
                analysis_status: "pending".into(),
                analysis_metadata: serde_json::json!({}),
                created_at: Utc::now(),
            };
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("insert into media_objects(id,owner_id,channel_id,storage_key,original_filename,content_type,size_bytes,sha256,width,height,analysis_status,analysis_metadata,created_at) values(?,?,?,?,?,?,?,?,?,?,?,?,?)")
                .bind(media.id.to_string()).bind(media.owner_id.to_string()).bind(media.channel_id.to_string()).bind(format!("db:{}", media.id)).bind(&media.original_filename).bind(&media.content_type).bind(media.size_bytes as i64).bind(&media.sha256).bind(media.width.map(i64::from)).bind(media.height.map(i64::from)).bind(&media.analysis_status).bind(media.analysis_metadata.to_string()).bind(media.created_at).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into media_blobs(media_id,content) values(?,?)")
                .bind(media.id.to_string())
                .bind(upload.content)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            if let Some(preview) = upload.preview {
                sqlx::query("insert into media_variants(media_id,variant,content_type,size_bytes,width,height,content,created_at) values(?,'preview',?,?,?,?,?,?)")
                    .bind(media.id.to_string()).bind(preview.content_type).bind(preview.content.len() as i64).bind(i64::from(preview.width)).bind(i64::from(preview.height)).bind(preview.content).bind(media.created_at).execute(&mut *tx).await.map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)?;
            Ok(media)
        })
    }

    fn media_metadata<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, MediaObject> {
        Box::pin(async move {
            let row = sqlx::query("select m.id,m.owner_id,m.channel_id,m.original_filename,m.content_type,m.size_bytes,m.sha256,m.width,m.height,m.duration_ms,m.alt_text,m.analysis_status,m.analysis_metadata,m.created_at from media_objects m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=? where m.id=?")
                .bind(actor.to_string()).bind(media_id.to_string()).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
            media_from_sqlite(&row)
        })
    }

    fn read_media_slice<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
        offset: u64,
        length: usize,
    ) -> RepositoryFuture<'a, Vec<u8>> {
        Box::pin(async move {
            if length == 0 || length > crate::domain::MEDIA_READ_BLOCK_BYTES {
                return Err(RepositoryError::Conflict);
            }
            let start = offset
                .checked_add(1)
                .and_then(|n| i64::try_from(n).ok())
                .ok_or(RepositoryError::Conflict)?;
            let legacy: Option<Vec<u8>> = sqlx::query_scalar("select substr(b.content,?,?) from media_objects m join media_blobs b on b.media_id=m.id join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=? where m.id=?")
                .bind(start).bind(length as i64).bind(actor.to_string()).bind(media_id.to_string())
                .fetch_optional(&self.pool).await.map_err(sql_error)?;
            if let Some(bytes) = legacy {
                return Ok(bytes);
            }
            let metadata = self.media_metadata(actor.clone(), media_id).await?;
            let length = (metadata.size_bytes.saturating_sub(offset)).min(length as u64) as usize;
            let mut result = Vec::with_capacity(length);
            let mut position = offset;
            while result.len() < length {
                let index = position / crate::media_store::CHUNK_BYTES as u64;
                let local_offset = position % crate::media_store::CHUNK_BYTES as u64;
                let count = (length - result.len())
                    .min(crate::media_store::CHUNK_BYTES - local_offset as usize);
                let bytes: Vec<u8> = sqlx::query_scalar("select substr(b.content,?,?) from media_upload_chunks b join media_uploads u on u.id=b.upload_id join channel_memberships cm on cm.channel_id=u.channel_id and cm.user_id=? where u.media_id=? and u.state='complete' and b.chunk_index=?")
                    .bind(local_offset as i64 + 1).bind(count as i64).bind(actor.to_string()).bind(media_id.to_string()).bind(index as i32)
                    .fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
                if bytes.len() != count {
                    return Err(storage("incomplete stored media chunk"));
                }
                position += bytes.len() as u64;
                result.extend(bytes);
            }
            Ok(result)
        })
    }

    fn draft_image_size<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, i64> {
        Box::pin(async move {
            sqlx::query_scalar(
                "select m.size_bytes from media_objects m
                 join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=m.owner_id
                 where m.id=? and m.owner_id=? and m.content_type like 'image/%'
                 and not exists (select 1 from message_attachments a where a.media_id=m.id)",
            )
            .bind(media_id.to_string())
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?
            .ok_or(RepositoryError::NotFound)
        })
    }

    fn media_preview_state<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, String> {
        Box::pin(async move {
            sqlx::query_scalar("select coalesce(j.state,'legacy') from media_objects m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=? left join media_preview_jobs j on j.media_id=m.id where m.id=?")
                .bind(actor.to_string()).bind(media_id.to_string()).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)
        })
    }
    fn load_media_preview<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, Option<MediaVariant>> {
        Box::pin(async move {
            let row = sqlx::query("select v.content_type,v.width,v.height,v.content from media_variants v join media_objects m on m.id=v.media_id join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=? where v.media_id=? and v.variant='preview'")
                .bind(actor.to_string()).bind(media_id.to_string()).fetch_optional(&self.pool).await.map_err(sql_error)?;
            row.map(|row| {
                Ok(MediaVariant {
                    content_type: row.try_get("content_type").map_err(sql_error)?,
                    width: u32::try_from(row.try_get::<i64, _>("width").map_err(sql_error)?)
                        .map_err(storage)?,
                    height: u32::try_from(row.try_get::<i64, _>("height").map_err(sql_error)?)
                        .map_err(storage)?,
                    content: row.try_get("content").map_err(sql_error)?,
                })
            })
            .transpose()
        })
    }

    fn open_personal_space(&self, owner: UserId) -> RepositoryFuture<'_, Channel> {
        Box::pin(async move {
            let mut tx = self
                .pool
                .begin_with("BEGIN IMMEDIATE")
                .await
                .map_err(sql_error)?;
            let channel = open_personal_space(&mut tx, owner).await?;
            tx.commit().await.map_err(sql_error)?;
            Ok(channel)
        })
    }

    fn personal_note(&self, owner: UserId) -> RepositoryFuture<'_, crate::domain::PersonalNote> {
        Box::pin(async move {
            let (markdown, revision) = sqlx::query_as(
                "select note_markdown,note_revision from personal_spaces where owner_id=?",
            )
            .bind(owner.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?
            .ok_or(RepositoryError::NotFound)?;
            Ok(crate::domain::PersonalNote { markdown, revision })
        })
    }

    fn save_personal_note(
        &self,
        owner: UserId,
        note: crate::domain::PersonalNote,
    ) -> RepositoryFuture<'_, crate::domain::PersonalNote> {
        Box::pin(async move {
            let revision = sqlx::query_scalar("update personal_spaces set note_markdown=?,note_revision=note_revision+1 where owner_id=? and note_revision=? returning note_revision")
                .bind(&note.markdown)
                .bind(owner.to_string())
                .bind(note.revision)
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::Conflict)?;
            Ok(crate::domain::PersonalNote { revision, ..note })
        })
    }

    fn save_personal_link(
        &self,
        owner: UserId,
        source_id: MessageId,
    ) -> RepositoryFuture<'_, Option<MessageId>> {
        Box::pin(async move {
            let mut tx = self
                .pool
                .begin_with("BEGIN IMMEDIATE")
                .await
                .map_err(sql_error)?;
            let channel = open_personal_space(&mut tx, owner.clone()).await?;
            let source: Option<(String, i64, Option<String>)> = sqlx::query_as(
                "select m.channel_id,m.sequence,m.parent_message_id from messages m join channel_memberships cm on cm.channel_id=m.channel_id where m.id=? and cm.user_id=? and m.deleted_at is null",
            )
            .bind(source_id.as_uuid().to_string())
            .bind(owner.to_string())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            let (source_channel, source_sequence, parent) =
                source.ok_or(RepositoryError::NotFound)?;
            let source_channel_id =
                ChannelId::from_uuid(Uuid::parse_str(&source_channel).map_err(storage)?);
            let existing = sqlx::query_scalar::<_, i64>(
                "select 1 from personal_saved_links s join messages m on m.id=s.log_message_id where s.owner_id=? and s.source_message_id=? and m.deleted_at is null",
            )
            .bind(owner.to_string())
            .bind(source_id.as_uuid().to_string())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            if existing.is_some() {
                tx.commit().await.map_err(sql_error)?;
                return Ok(None);
            }
            let parent = parent
                .as_deref()
                .map(Uuid::parse_str)
                .transpose()
                .map_err(storage)?
                .map(MessageId::from_uuid);
            let body = crate::domain::personal_link_body(
                &source_channel_id,
                source_id,
                ChannelSequence::try_from(source_sequence).map_err(storage)?,
                parent,
            );
            let channel_id = channel.id.to_string();
            let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence=next_sequence+1 where channel_id=? returning next_sequence-1")
                .bind(&channel_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
            let message_id = MessageId::generate();
            let now = persisted_now();
            // The canonical link contains no mentions or attachments.
            sqlx::query("insert into messages (id,channel_id,sender_id,sender_display_name,sequence,body,created_at) select ?,?,id,display_name,?,?,? from users where id=?")
                .bind(message_id.as_uuid().to_string())
                .bind(&channel_id)
                .bind(sequence)
                .bind(body.as_str())
                .bind(now)
                .bind(owner.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            sqlx::query("insert into personal_saved_links (id,owner_id,source_channel_id,source_message_id,log_message_id,saved_at) values (?,?,?,?,?,?) on conflict(owner_id,source_message_id) do update set log_message_id=excluded.log_message_id,saved_at=excluded.saved_at")
                .bind(Uuid::now_v7().to_string())
                .bind(owner.to_string())
                .bind(source_channel)
                .bind(source_id.as_uuid().to_string())
                .bind(message_id.as_uuid().to_string())
                .bind(now)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(Some(message_id))
        })
    }

    fn open_direct_channel<'a>(
        &'a self,
        actor: UserId,
        other: UserId,
    ) -> RepositoryFuture<'a, Channel> {
        Box::pin(async move {
            if actor == other {
                return Err(RepositoryError::Conflict);
            }
            let (user_a, user_b) = if actor < other {
                (actor.clone(), other.clone())
            } else {
                (other.clone(), actor.clone())
            };
            // This is deliberately outside the creation transaction.  It is the
            // common, allocation-free path once a conversation exists.  A miss is
            // only a hint: the unique pair below remains the authority when two
            // callers race to create the first conversation.
            if let Some(channel_id) = sqlx::query_scalar::<_, String>(
                "select channel_id from direct_conversations where user_a_id = ? and user_b_id = ?",
            )
            .bind(user_a.to_string())
            .bind(user_b.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?
            {
                let row = sqlx::query(
                    "select id, slug, name, kind, circle_id, created_by from channels where id = ?",
                )
                .bind(channel_id)
                .fetch_one(&self.pool)
                .await
                .map_err(sql_error)?;
                return channel_from_row(row);
            }
            let names = sqlx::query(
                "select id, display_name from users where id in (?, ?) and kind = 'human' order by display_name collate nocase",
            )
            .bind(actor.to_string())
            .bind(other.to_string())
            .fetch_all(&self.pool)
            .await
            .map_err(sql_error)?;
            if names.len() != 2 {
                return Err(RepositoryError::NotFound);
            }
            let channel = Channel {
                id: ChannelId::generate(),
                slug: ChannelSlug::new(format!("dm-{}", uuid::Uuid::new_v4().simple()))
                    .map_err(storage)?,
                name: DisplayName::new(format!(
                    "{} ↔ {}",
                    names[0]
                        .try_get::<String, _>("display_name")
                        .map_err(storage)?,
                    names[1]
                        .try_get::<String, _>("display_name")
                        .map_err(storage)?
                ))
                .map_err(storage)?,
                kind: ChannelKind::Private,
                circle_id: None,
                created_by: actor.clone(),
            };
            // Do not start the transaction until after validation reads.  That
            // keeps a competing writer from upgrading an old read snapshot and
            // lets SQLite's writer lock serialize the unique-pair insert.
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("insert into channels (id, slug, name, kind, circle_id, created_by) values (?, ?, ?, 'private', null, ?)")
                .bind(channel.id.to_string())
                .bind(channel.slug.as_str())
                .bind(channel.name.as_str())
                .bind(actor.to_string())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            sqlx::query("insert into channel_sequences (channel_id) values (?)")
                .bind(channel.id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            let inserted = sqlx::query("insert into direct_conversations (channel_id, user_a_id, user_b_id) values (?, ?, ?) on conflict(user_a_id, user_b_id) do nothing")
                .bind(channel.id.to_string()).bind(user_a.to_string()).bind(user_b.to_string())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            if inserted.rows_affected() == 0 {
                // Another request committed the same normalized pair while this
                // one waited for SQLite's writer lock.  Remove our candidate
                // (its dependent rows cascade), then return the winner.
                sqlx::query("delete from channels where id = ?")
                    .bind(channel.id.to_string())
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                let channel_id = sqlx::query_scalar::<_, String>(
                    "select channel_id from direct_conversations where user_a_id = ? and user_b_id = ?",
                )
                .bind(user_a.to_string())
                .bind(user_b.to_string())
                .fetch_one(&mut *transaction)
                .await
                .map_err(sql_error)?;
                let row = sqlx::query(
                    "select id, slug, name, kind, circle_id, created_by from channels where id = ?",
                )
                .bind(channel_id)
                .fetch_one(&mut *transaction)
                .await
                .map_err(sql_error)?;
                transaction.commit().await.map_err(sql_error)?;
                return channel_from_row(row);
            }
            sqlx::query("insert into channel_memberships (channel_id, user_id, role) values (?, ?, 'member'), (?, ?, 'member')")
                .bind(channel.id.to_string()).bind(actor.to_string())
                .bind(channel.id.to_string()).bind(other.to_string())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(channel)
        })
    }

    fn expand_direct_channel<'a>(
        &'a self,
        actor: UserId,
        source_channel_id: ChannelId,
        other: UserId,
    ) -> RepositoryFuture<'a, Channel> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let permitted: i64 = sqlx::query_scalar("select case when exists(select 1 from channel_memberships where channel_id=? and user_id=?) and (exists(select 1 from direct_conversations where channel_id=?) or exists(select 1 from direct_group_conversations where channel_id=?)) then 1 else 0 end")
                .bind(source_channel_id.to_string()).bind(actor.to_string())
                .bind(source_channel_id.to_string()).bind(source_channel_id.to_string())
                .fetch_one(&mut *tx).await.map_err(sql_error)?;
            if permitted == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            // The unique source/target row makes retries and concurrent clicks
            // return the same empty derivative conversation.
            if let Some(existing) = sqlx::query_scalar::<_, String>("select channel_id from direct_group_expansions where source_channel_id=? and added_user_id=?")
                .bind(source_channel_id.to_string()).bind(other.to_string()).fetch_optional(&mut *tx).await.map_err(sql_error)? {
                let row = sqlx::query("select id,slug,name,kind,circle_id,created_by from channels where id=?").bind(existing).fetch_one(&mut *tx).await.map_err(sql_error)?;
                tx.commit().await.map_err(sql_error)?;
                return channel_from_row(row);
            }
            let target_human: Option<i64> =
                sqlx::query_scalar("select 1 from users where id=? and kind='human'")
                    .bind(other.to_string())
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(sql_error)?;
            if target_human.is_none() || other == actor {
                return Err(RepositoryError::NotFound);
            }
            let already_member: Option<i64> = sqlx::query_scalar(
                "select 1 from channel_memberships where channel_id=? and user_id=?",
            )
            .bind(source_channel_id.to_string())
            .bind(other.to_string())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            if already_member.is_some() {
                return Err(RepositoryError::Conflict);
            }
            let mut participants = sqlx::query("select u.id,u.display_name from users u join channel_memberships m on m.user_id=u.id where m.channel_id=? and u.kind='human' union all select id,display_name from users where id=? and kind='human' order by display_name collate nocase,id")
                .bind(source_channel_id.to_string()).bind(other.to_string()).fetch_all(&mut *tx).await.map_err(sql_error)?;
            if participants.len() < 3 {
                return Err(RepositoryError::Conflict);
            }
            let names = participants
                .iter()
                .map(|row| row.try_get::<String, _>("display_name").map_err(storage))
                .collect::<Result<Vec<_>, _>>()?;
            let group_name = if names.len() > 3 {
                format!("{}, + {}", names[..3].join(", "), names.len() - 3)
            } else {
                names.join(", ")
            };
            let channel = Channel {
                id: ChannelId::generate(),
                slug: ChannelSlug::new(format!("dm-group-{}", Uuid::new_v4().simple()))
                    .map_err(storage)?,
                name: DisplayName::new(group_name).map_err(storage)?,
                kind: ChannelKind::Private,
                circle_id: None,
                created_by: actor.clone(),
            };
            sqlx::query("insert into channels(id,slug,name,kind,circle_id,created_by) values(?,?,?,'private',null,?)").bind(channel.id.to_string()).bind(channel.slug.as_str()).bind(channel.name.as_str()).bind(actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into channel_sequences(channel_id) values(?)")
                .bind(channel.id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            sqlx::query(
                "insert into direct_group_conversations(channel_id,source_channel_id) values(?,?)",
            )
            .bind(channel.id.to_string())
            .bind(source_channel_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(sql_error)?;
            let created = sqlx::query("insert into direct_group_expansions(source_channel_id,added_user_id,channel_id) values(?,?,?) on conflict(source_channel_id,added_user_id) do nothing").bind(source_channel_id.to_string()).bind(other.to_string()).bind(channel.id.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            if created.rows_affected() == 0 {
                sqlx::query("delete from channels where id=?")
                    .bind(channel.id.to_string())
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                let existing: String = sqlx::query_scalar("select channel_id from direct_group_expansions where source_channel_id=? and added_user_id=?").bind(source_channel_id.to_string()).bind(other.to_string()).fetch_one(&mut *tx).await.map_err(sql_error)?;
                let row = sqlx::query(
                    "select id,slug,name,kind,circle_id,created_by from channels where id=?",
                )
                .bind(existing)
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
                tx.commit().await.map_err(sql_error)?;
                return channel_from_row(row);
            }
            for row in participants.drain(..) {
                sqlx::query(
                    "insert into channel_memberships(channel_id,user_id,role) values(?,?,'member')",
                )
                .bind(channel.id.to_string())
                .bind(row.try_get::<String, _>("id").map_err(storage)?)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)?;
            Ok(channel)
        })
    }

    fn saved_emojis<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<String>> {
        Box::pin(async move {
            sqlx::query_scalar("select emoji from personal_emojis where user_id=? order by slot")
                .bind(actor.to_string())
                .fetch_all(&self.pool)
                .await
                .map_err(sql_error)
        })
    }
    fn save_emoji<'a>(
        &'a self,
        actor: UserId,
        emoji: String,
        saved: bool,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            if saved {
                // One write statement reserves a free slot atomically, including concurrent writers.
                sqlx::query("with recursive slots(slot) as (select 1 union all select slot+1 from slots where slot<50) insert into personal_emojis(user_id,slot,emoji) select ?1,slot,?2 from slots where not exists(select 1 from personal_emojis where user_id=?1 and slot=slots.slot) and not exists(select 1 from personal_emojis where user_id=?1 and emoji=?2) order by slot limit 1")
                    .bind(actor.to_string()).bind(&emoji).execute(&self.pool).await.map_err(sql_error)?;
                let exists: bool = sqlx::query_scalar(
                    "select exists(select 1 from personal_emojis where user_id=? and emoji=?)",
                )
                .bind(actor.to_string())
                .bind(&emoji)
                .fetch_one(&self.pool)
                .await
                .map_err(sql_error)?;
                if !exists {
                    return Err(RepositoryError::Conflict);
                }
            } else {
                sqlx::query("delete from personal_emojis where user_id=? and emoji=?")
                    .bind(actor.to_string())
                    .bind(emoji)
                    .execute(&self.pool)
                    .await
                    .map_err(sql_error)?;
            }
            Ok(())
        })
    }

    fn emoji_use<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<EmojiUse>> {
        Box::pin(async move {
            let mut items = emoji_use_rows(&self.pool, &actor).await?;
            crate::domain::rank_emoji_use(&mut items, Utc::now());
            Ok(items)
        })
    }
    super::circle_emojis::circle_emoji_repository!(false);

    fn count_emoji_use<'a>(
        &'a self,
        actor: UserId,
        emoji: String,
    ) -> RepositoryFuture<'a, Vec<EmojiUse>> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            // Acquire SQLite's write lock before any read, avoiding lock upgrades.
            let result = sqlx::query("update users set id=id where id=?")
                .bind(actor.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            if result.rows_affected() == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut items = emoji_use_rows(&mut *tx, &actor).await?;
            let dropped = crate::domain::count_emoji_use(&mut items, emoji.clone(), Utc::now());
            if let Some(counted) = items.iter().find(|item| item.emoji == emoji) {
                sqlx::query("insert into personal_emoji_use(user_id,emoji,points,used_at) values(?,?,?,?) on conflict(user_id,emoji) do update set points=excluded.points,used_at=excluded.used_at")
                    .bind(actor.to_string()).bind(&counted.emoji).bind(counted.points).bind(counted.used_at)
                    .execute(&mut *tx).await.map_err(sql_error)?;
            }
            for item in dropped {
                sqlx::query("delete from personal_emoji_use where user_id=? and emoji=?")
                    .bind(actor.to_string())
                    .bind(item.emoji)
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)?;
            Ok(items)
        })
    }
    fn favorite_circles<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<CircleId>> {
        Box::pin(async move {
            sqlx::query_scalar::<_, String>("select circle_id from circle_memberships where user_id=? and is_favorite=1 order by circle_id")
                .bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?
                .into_iter().map(|id| Uuid::parse_str(&id).map(CircleId::from_uuid).map_err(storage)).collect()
        })
    }

    fn set_circle_favorite<'a>(
        &'a self,
        actor: UserId,
        circle: CircleId,
        favorite: bool,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            if !favorite {
                sqlx::query(
                    "update circle_memberships set is_favorite=0 where user_id=? and circle_id=?",
                )
                .bind(actor.to_string())
                .bind(circle.to_string())
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
                return Ok(());
            }
            // Membership and cap are checked in the same atomic write. SQLite
            // serializes competing device writes before evaluating the count.
            let changed = sqlx::query("update circle_memberships set is_favorite=1 where user_id=?1 and circle_id=?2 and (is_favorite=1 or (select count(*) from circle_memberships where user_id=?1 and is_favorite=1)<12)")
                .bind(actor.to_string()).bind(circle.to_string()).execute(&self.pool).await.map_err(sql_error)?.rows_affected();
            if changed == 0 {
                let member: bool = sqlx::query_scalar("select exists(select 1 from circle_memberships where user_id=? and circle_id=?)")
                    .bind(actor.to_string()).bind(circle.to_string()).fetch_one(&self.pool).await.map_err(sql_error)?;
                return Err(if member {
                    RepositoryError::Conflict
                } else {
                    RepositoryError::PermissionDenied
                });
            }
            Ok(())
        })
    }

    fn create_circle<'a>(&'a self, command: CreateCircle) -> RepositoryFuture<'a, Circle> {
        Box::pin(async move {
            let circle = Circle {
                id: CircleId::generate(),
                slug: command.slug,
                name: command.name,
                created_by: command.actor,
                created_at: Utc::now(),
            };
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("insert into circles (id, slug, name, created_by, created_at) values (?, ?, ?, ?, ?)")
                .bind(circle.id.to_string())
                .bind(circle.slug.as_str())
                .bind(circle.name.as_str())
                .bind(circle.created_by.to_string())
                .bind(circle.created_at)
                .execute(&mut *transaction).await.map_err(sql_error)?;
            sqlx::query("insert into circle_memberships (circle_id, user_id, role, joined_at) values (?, ?, 'owner', ?)")
                .bind(circle.id.to_string())
                .bind(circle.created_by.to_string())
                .bind(circle.created_at)
                .execute(&mut *transaction).await.map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(circle)
        })
    }

    fn list_circles_for_user<'a>(
        &'a self,
        actor: UserId,
    ) -> RepositoryFuture<'a, Vec<(Circle, CircleRole)>> {
        Box::pin(async move {
            let rows = sqlx::query("select c.id, c.slug, c.name, c.created_by, c.created_at, m.role from circles c join circle_memberships m on m.circle_id = c.id where m.user_id = ? order by c.slug")
                .bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(circle_with_role).collect()
        })
    }

    fn subscribe_circle_updates(&self) -> Option<tokio::sync::broadcast::Receiver<()>> {
        Some(self.circle_updates.subscribe())
    }

    fn circle_member_roles<'a>(
        &'a self,
        actor: UserId,
        circle_id: CircleId,
    ) -> RepositoryFuture<'a, Vec<(UserId, CircleRole)>> {
        Box::pin(async move {
            let rows=sqlx::query("select m.user_id,m.role from circle_memberships m where m.circle_id=? and exists(select 1 from circle_memberships actor where actor.circle_id=m.circle_id and actor.user_id=?)").bind(circle_id.to_string()).bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter()
                .map(|row| {
                    Ok((
                        UserId::new(row.try_get::<String, _>("user_id").map_err(storage)?)
                            .map_err(storage)?,
                        CircleRole::parse(&row.try_get::<String, _>("role").map_err(storage)?)
                            .ok_or_else(|| storage("invalid circle role"))?,
                    ))
                })
                .collect()
        })
    }
    fn set_circle_member_role<'a>(
        &'a self,
        command: SetCircleMemberRole,
    ) -> RepositoryFuture<'a, CircleMembership> {
        Box::pin(async move {
            if command.role == CircleRole::Owner {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let row=sqlx::query("update circle_memberships set role=? where circle_id=? and user_id=? and role in ('member','moderator') and exists(select 1 from circle_memberships owner where owner.circle_id=circle_memberships.circle_id and owner.user_id=? and owner.role='owner') and exists(select 1 from users where id=circle_memberships.user_id and kind='human') returning joined_at").bind(command.role.as_str()).bind(command.circle_id.to_string()).bind(command.user_id.to_string()).bind(command.actor.to_string()).fetch_optional(&mut *tx).await.map_err(sql_error)?.ok_or(RepositoryError::PermissionDenied)?;
            let membership = CircleMembership {
                circle_id: command.circle_id.clone(),
                user_id: command.user_id.clone(),
                role: command.role.clone(),
                joined_at: row.try_get("joined_at").map_err(storage)?,
            };
            let payload = serde_json::json!({"user_id":command.user_id,"role":command.role});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'circle.member_role_changed','circle',?,?)").bind(command.actor.to_string()).bind(command.circle_id.to_string()).bind(payload.to_string()).execute(&mut *tx).await.map_err(sql_error)?;

            tx.commit().await.map_err(sql_error)?;
            let _ = self.circle_updates.send(());
            Ok(membership)
        })
    }

    fn rename_circle<'a>(&'a self, command: RenameCircle) -> RepositoryFuture<'a, Circle> {
        Box::pin(async move {
            let row = sqlx::query("update circles set name=? where id=? and exists(select 1 from circle_memberships where circle_id=circles.id and user_id=? and role='owner') returning *, 'owner' as role")
                .bind(command.name.as_str()).bind(command.circle_id.to_string()).bind(command.actor.to_string())
                .fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::PermissionDenied)?;
            let circle = circle_with_role(row)?.0;
            let _ = self.circle_updates.send(());
            Ok(circle)
        })
    }

    fn delete_circle<'a>(&'a self, command: DeleteCircle) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let role: Option<String> = sqlx::query_scalar(
                "select role from circle_memberships where circle_id = ? and user_id = ?",
            )
            .bind(command.circle_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&mut *transaction)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(CircleRole::parse);
            if !Policy::can_delete_circle(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query(
                "insert into audit_events(actor_id, action, target_kind, target_id, payload) values (?, 'circle.deleted', 'circle', ?, json_object('deletion', 'owner_requested'))",
            )
            .bind(command.actor.to_string())
            .bind(command.circle_id.to_string())
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?;
            let result = sqlx::query("delete from circles where id = ?")
                .bind(command.circle_id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::NotFound);
            }
            transaction.commit().await.map_err(sql_error)
        })
    }

    fn leave_circle<'a>(&'a self, command: crate::domain::LeaveCircle) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let role: Option<String> = sqlx::query_scalar(
                "select role from circle_memberships where circle_id = ? and user_id = ?",
            )
            .bind(command.circle_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&mut *transaction)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(CircleRole::parse);
            if !Policy::can_leave_circle(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("delete from channel_notification_subscriptions where user_id = ? and channel_id in (select id from channels where circle_id = ?)")
                .bind(command.actor.to_string())
                .bind(command.circle_id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            sqlx::query("delete from channel_memberships where user_id = ? and channel_id in (select id from channels where circle_id = ?)")
                .bind(command.actor.to_string())
                .bind(command.circle_id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            let result =
                sqlx::query("delete from circle_memberships where circle_id = ? and user_id = ?")
                    .bind(command.circle_id.to_string())
                    .bind(command.actor.to_string())
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::NotFound);
            }
            sqlx::query("insert into audit_events(actor_id, action, target_kind, target_id, payload) values (?, 'circle.membership_left', 'circle', ?, json_object('role', 'member'))")
                .bind(command.actor.to_string())
                .bind(command.circle_id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)
        })
    }

    fn create_circle_invitation<'a>(
        &'a self,
        command: CreateCircleInvitation,
    ) -> RepositoryFuture<'a, IssuedInvitation> {
        Box::pin(async move {
            let role: Option<String> = sqlx::query_scalar(
                "select m.role from circle_memberships m join users u on u.id=m.user_id where m.circle_id=? and m.user_id=? and u.kind='human'",
            )
            .bind(command.circle_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(CircleRole::parse);
            if !Policy::can_invite_to_circle(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut secret = [0_u8; 32];
            getrandom::fill(&mut secret).map_err(storage)?;
            let token = URL_SAFE_NO_PAD.encode(secret);
            let token_hash = Sha256::digest(token.as_bytes()).to_vec();
            let invitation = CircleInvitation {
                id: InvitationId::generate(),
                circle_id: command.circle_id,
                invited_by: command.actor,
                expires_at: Utc::now() + Duration::days(7),
            };
            sqlx::query("insert into circle_invitations (id, circle_id, invited_by, token_hash, expires_at) values (?, ?, ?, ?, ?)")
                .bind(invitation.id.as_uuid().to_string()).bind(invitation.circle_id.to_string())
                .bind(invitation.invited_by.to_string()).bind(token_hash).bind(invitation.expires_at)
                .execute(&self.pool).await.map_err(sql_error)?;
            Ok(IssuedInvitation { invitation, token })
        })
    }

    fn accept_circle_invitation<'a>(
        &'a self,
        command: AcceptCircleInvitation,
    ) -> RepositoryFuture<'a, CircleMembership> {
        Box::pin(async move {
            let token_hash = Sha256::digest(command.token.as_bytes()).to_vec();
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let row = sqlx::query("select id, circle_id, expires_at from circle_invitations where token_hash = ? and accepted_at is null")
                .bind(token_hash).fetch_optional(&mut *transaction).await.map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            let invitation_id: String = row.try_get("id").map_err(storage)?;
            let circle_id = CircleId::from_uuid(
                uuid::Uuid::parse_str(&row.try_get::<String, _>("circle_id").map_err(storage)?)
                    .map_err(storage)?,
            );
            let expires_at: DateTime<Utc> = row.try_get("expires_at").map_err(storage)?;
            if expires_at < Utc::now() {
                return Err(RepositoryError::NotFound);
            }
            let joined_at = Utc::now();
            sqlx::query("update circle_invitations set accepted_by = ?, accepted_at = ? where id = ? and accepted_at is null")
                .bind(command.actor.to_string()).bind(joined_at).bind(invitation_id)
                .execute(&mut *transaction).await.map_err(sql_error)?;
            sqlx::query("insert into circle_memberships (circle_id, user_id, role, joined_at) values (?, ?, 'member', ?) on conflict(circle_id, user_id) do nothing")
                .bind(circle_id.to_string()).bind(command.actor.to_string()).bind(joined_at)
                .execute(&mut *transaction).await.map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(CircleMembership {
                circle_id,
                user_id: command.actor,
                role: CircleRole::Member,
                joined_at,
            })
        })
    }

    fn prepare_enrollment_invitation<'a>(
        &'a self,
        command: PrepareEnrollmentInvitation,
    ) -> RepositoryFuture<'a, IssuedEnrollmentInvitation> {
        Box::pin(async move {
            let allowed = if let Some(circle_id) = &command.circle_id {
                sqlx::query_scalar::<_, i64>(
                    "select 1 from circle_memberships m join users u on u.id=m.user_id where m.circle_id=? and m.user_id=? and m.role in ('owner','moderator') and u.kind='human'",
                )
                .bind(circle_id.to_string())
                .bind(command.actor.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?
            } else {
                sqlx::query_scalar::<_, i64>("select 1 from users where id=? and kind='human'")
                    .bind(command.actor.to_string())
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(sql_error)?
            };
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }

            let token = generate_enrollment_token().map_err(storage)?;
            let invitation = EnrollmentInvitation {
                id: Uuid::new_v4(),
                circle_id: command.circle_id,
                invited_by: command.actor,
                expires_at: command.expires_at,
                state: EnrollmentInvitationState::Inactive,
                authentik_invitation_id: None,
            };
            sqlx::query("insert into enrollment_invitations(id,circle_id,invited_by,token_hash,expected_email_hash,expires_at,state) values(?,?,?,?,?,?,'inactive')")
                .bind(invitation.id.to_string())
                .bind(invitation.circle_id.as_ref().map(ToString::to_string))
                .bind(invitation.invited_by.to_string())
                .bind(enrollment_token_hash(&token))
                .bind(enrollment_email_hash(&command.email))
                .bind(invitation.expires_at)
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
            Ok(IssuedEnrollmentInvitation { invitation, token })
        })
    }

    fn activate_enrollment_invitation<'a>(
        &'a self,
        command: ActivateEnrollmentInvitation,
    ) -> RepositoryFuture<'a, EnrollmentInvitation> {
        Box::pin(async move {
            let now = Utc::now();
            let row = sqlx::query("update enrollment_invitations set state='active',authentik_invitation_id=?,activated_at=? where token_hash=? and state='inactive' and expires_at>? returning id,circle_id,invited_by,expires_at")
                .bind(command.authentik_invitation_id.to_string())
                .bind(now)
                .bind(enrollment_token_hash(&command.token))
                .bind(now)
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            Ok(EnrollmentInvitation {
                id: Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?)
                    .map_err(storage)?,
                circle_id: row
                    .try_get::<Option<String>, _>("circle_id")
                    .map_err(storage)?
                    .map(|value| Uuid::parse_str(&value).map(CircleId::from_uuid))
                    .transpose()
                    .map_err(storage)?,
                invited_by: UserId::from_uuid(
                    Uuid::parse_str(&row.try_get::<String, _>("invited_by").map_err(storage)?)
                        .map_err(storage)?,
                ),
                expires_at: row.try_get("expires_at").map_err(storage)?,
                state: EnrollmentInvitationState::Active,
                authentik_invitation_id: Some(command.authentik_invitation_id),
            })
        })
    }

    fn accept_enrollment_invitation<'a>(
        &'a self,
        command: AcceptEnrollmentInvitation,
    ) -> RepositoryFuture<'a, Option<CircleMembership>> {
        Box::pin(async move {
            let now = Utc::now();
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let circle_id = sqlx::query_scalar::<_, Option<String>>("update enrollment_invitations set state='consumed',consumed_by=?,consumed_at=? where token_hash=? and expected_email_hash=? and state='active' and expires_at>? returning circle_id")
                .bind(command.actor.to_string())
                .bind(now)
                .bind(enrollment_token_hash(&command.token))
                .bind(enrollment_email_hash(&command.email))
                .bind(now)
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            if let Some(circle_id) = circle_id {
                sqlx::query("insert into circle_memberships(circle_id,user_id,role,joined_at) values(?,?,'member',?) on conflict(circle_id,user_id) do nothing")
                    .bind(&circle_id)
                    .bind(command.actor.to_string())
                    .bind(now)
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                let channel_id =
                    circle_prat_id(&mut transaction, &circle_id, &command.actor.to_string())
                        .await?;
                sqlx::query("insert into channel_memberships(channel_id,user_id,role) values(?,?,'member') on conflict(channel_id,user_id) do nothing")
                    .bind(channel_id)
                    .bind(command.actor.to_string())
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                let row = sqlx::query(
                    "select role,joined_at from circle_memberships where circle_id=? and user_id=?",
                )
                .bind(&circle_id)
                .bind(command.actor.to_string())
                .fetch_one(&mut *transaction)
                .await
                .map_err(sql_error)?;
                let membership = CircleMembership {
                    circle_id: CircleId::from_uuid(Uuid::parse_str(&circle_id).map_err(storage)?),
                    user_id: command.actor,
                    role: CircleRole::parse(&row.try_get::<String, _>("role").map_err(storage)?)
                        .ok_or_else(|| storage("invalid circle role"))?,
                    joined_at: row.try_get("joined_at").map_err(storage)?,
                };
                transaction.commit().await.map_err(sql_error)?;
                return Ok(Some(membership));
            }
            transaction.commit().await.map_err(sql_error)?;
            Ok(None)
        })
    }

    fn create_chat_invitation<'a>(
        &'a self,
        command: CreateChatInvitation,
    ) -> RepositoryFuture<'a, IssuedChatInvitation> {
        Box::pin(async move {
            let (target_type, circle_id, channel_id) = match &command.target {
                InvitationTarget::Circle { circle_id } => ("circle", circle_id.to_string(), None),
                InvitationTarget::Channel {
                    circle_id,
                    channel_id,
                } => (
                    "channel",
                    circle_id.to_string(),
                    Some(channel_id.to_string()),
                ),
            };
            let allowed: Option<i64> = if let Some(channel_id) = &channel_id {
                sqlx::query_scalar("select 1 from channels c join channel_memberships m on m.channel_id=c.id where c.id=? and c.circle_id=? and m.user_id=? and m.role in ('owner','moderator')")
                    .bind(channel_id).bind(&circle_id).bind(command.actor.to_string()).fetch_optional(&self.pool).await.map_err(sql_error)?
            } else {
                sqlx::query_scalar("select 1 from circle_memberships m join users u on u.id=m.user_id where m.circle_id=? and m.user_id=? and m.role in ('owner','moderator') and u.kind='human'")
                    .bind(&circle_id).bind(command.actor.to_string()).fetch_optional(&self.pool).await.map_err(sql_error)?
            };
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut random = [0_u8; 32];
            getrandom::fill(&mut random).map_err(storage)?;
            let token = URL_SAFE_NO_PAD.encode(random);
            let hash = Sha256::digest(token.as_bytes()).to_vec();
            let expires_at = Utc::now() + Duration::days(7);
            sqlx::query("insert into chat_invitations(id,token_hash,target_type,circle_id,channel_id,invited_by,expires_at) values(?,?,?,?,?,?,?)")
                .bind(Uuid::new_v4().to_string()).bind(hash).bind(target_type).bind(circle_id).bind(channel_id)
                .bind(command.actor.to_string()).bind(expires_at).execute(&self.pool).await.map_err(sql_error)?;
            Ok(IssuedChatInvitation {
                target: command.target,
                token,
                expires_at,
            })
        })
    }

    fn inspect_chat_invitation<'a>(
        &'a self,
        command: InvitationTokenCommand,
    ) -> RepositoryFuture<'a, InvitationPreview> {
        Box::pin(
            async move { load_sqlite_invitation(&self.pool, &command.actor, &command.token).await },
        )
    }

    fn decline_chat_invitation<'a>(
        &'a self,
        command: InvitationTokenCommand,
    ) -> RepositoryFuture<'a, InvitationPreview> {
        Box::pin(async move {
            let preview =
                load_sqlite_invitation(&self.pool, &command.actor, &command.token).await?;
            if preview.invited_by == command.actor {
                return Err(RepositoryError::PermissionDenied);
            }
            let hash = Sha256::digest(command.token.as_bytes()).to_vec();
            let id: String = sqlx::query_scalar("select id from chat_invitations where token_hash=? and expires_at>current_timestamp")
                .bind(hash).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
            sqlx::query("insert into chat_invitation_responses(invitation_id,user_id,response) values(?,?,'declined') on conflict(invitation_id,user_id) do update set response='declined', responded_at=current_timestamp")
                .bind(id).bind(command.actor.to_string()).execute(&self.pool).await.map_err(sql_error)?;
            load_sqlite_invitation(&self.pool, &command.actor, &command.token).await
        })
    }

    fn accept_chat_invitation<'a>(
        &'a self,
        command: InvitationTokenCommand,
    ) -> RepositoryFuture<'a, AcceptedChatInvitation> {
        Box::pin(async move {
            let preview =
                load_sqlite_invitation(&self.pool, &command.actor, &command.token).await?;
            if preview.invited_by == command.actor {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let (invitation_id,): (String,) = sqlx::query_as("select id from chat_invitations where token_hash=? and expires_at>current_timestamp")
                .bind(Sha256::digest(command.token.as_bytes()).to_vec()).fetch_one(&mut *tx).await.map_err(sql_error)?;
            let channel_id = match &preview.target {
                InvitationTarget::Circle { circle_id } => {
                    sqlx::query("insert into circle_memberships(circle_id,user_id,role) values(?,?,'member') on conflict(circle_id,user_id) do nothing")
                        .bind(circle_id.to_string()).bind(command.actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
                    circle_prat_id(&mut tx, &circle_id.to_string(), &command.actor.to_string())
                        .await?
                }
                InvitationTarget::Channel {
                    circle_id,
                    channel_id,
                } => {
                    let member: Option<i64> = sqlx::query_scalar(
                        "select 1 from circle_memberships where circle_id=? and user_id=?",
                    )
                    .bind(circle_id.to_string())
                    .bind(command.actor.to_string())
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                    if member.is_none() {
                        return Err(RepositoryError::PermissionDenied);
                    }
                    channel_id.to_string()
                }
            };
            sqlx::query("insert into channel_memberships(channel_id,user_id,role) values(?,?,'member') on conflict(channel_id,user_id) do nothing")
                .bind(&channel_id).bind(command.actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into chat_invitation_responses(invitation_id,user_id,response) values(?,?,'accepted') on conflict(invitation_id,user_id) do update set response='accepted', responded_at=current_timestamp")
                .bind(invitation_id).bind(command.actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            let row = sqlx::query(
                "select id,slug,name,kind,circle_id,created_by from channels where id=?",
            )
            .bind(channel_id)
            .fetch_one(&mut *tx)
            .await
            .map_err(sql_error)?;
            let channel = channel_from_row(row)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(AcceptedChatInvitation {
                target: preview.target,
                channel,
            })
        })
    }

    fn create_channel<'a>(&'a self, command: CreateChannel) -> RepositoryFuture<'a, Channel> {
        Box::pin(async move {
            let channel = Channel {
                id: ChannelId::generate(),
                slug: command.slug,
                name: command.name,
                kind: command.kind,
                circle_id: command.circle_id,
                created_by: command.actor,
            };
            let mut transaction = self
                .pool
                .begin_with("BEGIN IMMEDIATE")
                .await
                .map_err(sql_error)?;
            if let Some(circle_id) = &channel.circle_id {
                let allowed: Option<String> = sqlx::query_scalar(
                    "select role from circle_memberships where circle_id = ? and user_id = ?",
                )
                .bind(circle_id.to_string())
                .bind(channel.created_by.to_string())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?;
                let role = allowed.as_deref().and_then(CircleRole::parse);
                if !Policy::can_create_channel_in_circle(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            let name = super::channel_references::normalized_name("name");
            let collision: bool = sqlx::query_scalar(&format!(
                "select exists(select 1 from channels where circle_id is ? and {name}=?)"
            ))
            .bind(channel.circle_id.as_ref().map(ToString::to_string))
            .bind(channel.name.as_str().to_lowercase().replace(' ', "-"))
            .fetch_one(&mut *transaction)
            .await
            .map_err(sql_error)?;
            if collision {
                return Err(RepositoryError::Conflict);
            }
            sqlx::query(
                "insert into channels (id, slug, name, kind, circle_id, created_by) values (?, ?, ?, ?, ?, ?)",
            )
            .bind(channel.id.to_string())
            .bind(channel.slug.as_str())
            .bind(channel.name.as_str())
            .bind(channel.kind.as_str())
            .bind(channel.circle_id.as_ref().map(ToString::to_string))
            .bind(channel.created_by.to_string())
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?;
            sqlx::query("insert into channel_sequences (channel_id) values (?)")
                .bind(channel.id.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if channel.circle_id.is_none() && channel.slug.as_str() == "general" {
                sqlx::query("insert into channel_memberships (channel_id, user_id, role) select ?, id, case when id = ? then 'owner' else 'member' end from users where true on conflict(channel_id, user_id) do nothing")
                    .bind(channel.id.to_string())
                    .bind(channel.created_by.to_string())
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
            }
            sqlx::query("insert into channel_memberships (channel_id, user_id, role) values (?, ?, 'owner') on conflict(channel_id, user_id) do update set role = 'owner'")
                .bind(channel.id.to_string())
                .bind(channel.created_by.to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(channel)
        })
    }

    fn join_channel<'a>(&'a self, command: JoinChannel) -> RepositoryFuture<'a, Membership> {
        Box::pin(async move {
            let channel_id = match command.channel {
                ChannelRef::Id(id) => id,
                ChannelRef::Slug(slug) => {
                    let value: Option<String> =
                        sqlx::query_scalar("select id from channels where slug = ?")
                            .bind(slug.as_str())
                            .fetch_optional(&self.pool)
                            .await
                            .map_err(sql_error)?;
                    ChannelId::new(value.ok_or(RepositoryError::NotFound)?).map_err(storage)?
                }
            };
            let exists: Option<i64> = sqlx::query_scalar("select 1 from channels where id = ?")
                .bind(channel_id.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
            if exists.is_none() {
                return Err(RepositoryError::NotFound);
            }
            let allowed: Option<i64> = sqlx::query_scalar("select 1 from channels c where c.id=? and (c.kind!='private' or (c.slug='general' and c.circle_id is null)) and (c.circle_id is null or exists(select 1 from circle_memberships cm where cm.circle_id=c.circle_id and cm.user_id=?))")
                .bind(channel_id.to_string()).bind(command.actor.to_string())
                .fetch_optional(&self.pool).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into channel_memberships (channel_id, user_id, role) values (?, ?, 'member') on conflict(channel_id, user_id) do nothing")
                .bind(channel_id.to_string())
                .bind(command.actor.to_string())
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
            load_membership(&self.pool, channel_id, command.actor).await
        })
    }

    fn list_joinable_channels<'a>(
        &'a self,
        actor: UserId,
        circle_id: Option<CircleId>,
    ) -> RepositoryFuture<'a, Vec<DiscoverableChannel>> {
        Box::pin(async move {
            let circle_id = circle_id.map(|id| id.to_string());
            let admitted = sqlx::query_scalar::<_, i64>(
                "select 1 from users where id=?1 and (?2 is null or exists(select 1 from circle_memberships cm where cm.circle_id=?2 and cm.user_id=?1))",
            )
            .bind(actor.to_string())
            .bind(circle_id.as_deref())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if admitted.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query(
                "select c.id,c.slug,c.name,c.kind,c.circle_id,c.created_by,c.description
                 from channels c
                 where ((?2 is null and c.circle_id is null) or c.circle_id=?2)
                   and c.kind in ('public','local')
                   and exists(select 1 from users u where u.id=?1)
                   and (?2 is null or exists(select 1 from circle_memberships cm where cm.circle_id=?2 and cm.user_id=?1))
                   and not exists(select 1 from channel_memberships m where m.channel_id=c.id and m.user_id=?1)
                 order by c.slug",
            )
            .bind(actor.to_string())
            .bind(circle_id.as_deref())
            .fetch_all(&self.pool)
            .await
            .map_err(sql_error)?;
            rows.into_iter()
                .map(discoverable_channel_from_row)
                .collect()
        })
    }

    fn resolve_channel_references(
        &self,
        actor: UserId,
        source: ChannelId,
        slugs: Vec<String>,
    ) -> RepositoryFuture<'_, Vec<crate::domain::ResolvedChannelReference>> {
        Box::pin(async move {
            use super::channel_references::{ChannelReferenceRow, decode, statement};
            let encoded = serde_json::to_string(&slugs).map_err(storage)?;
            let rows = sqlx::query_as::<_, ChannelReferenceRow>(&statement(false))
                .bind(actor.to_string())
                .bind(source.to_string())
                .bind(encoded)
                .fetch_all(&self.pool)
                .await
                .map_err(sql_error)?;
            decode(rows)
        })
    }

    fn add_channel_member<'a>(
        &'a self,
        command: AddChannelMember,
    ) -> RepositoryFuture<'a, Membership> {
        Box::pin(async move {
            let allowed: Option<i64> = sqlx::query_scalar(
                "select 1 from channels c join channel_memberships owner on owner.channel_id=c.id \
                 and owner.user_id=?1 and owner.role in ('owner','moderator') where c.id=?3 and (\
                   (c.circle_id is null and c.kind in ('public','local') \
                    and exists(select 1 from users u where u.id=?2 and u.kind='human')) \
                   or exists(select 1 from circle_memberships target where target.circle_id=c.circle_id and target.user_id=?2))",
            )
                .bind(command.actor.to_string()).bind(command.user_id.to_string()).bind(command.channel_id.to_string()).fetch_optional(&self.pool).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into channel_memberships(channel_id,user_id,role) values(?,?,'member') on conflict(channel_id,user_id) do nothing")
                .bind(command.channel_id.to_string()).bind(command.user_id.to_string()).execute(&self.pool).await.map_err(sql_error)?;
            load_membership(&self.pool, command.channel_id, command.user_id).await
        })
    }

    fn leave_channel<'a>(&'a self, command: LeaveChannel) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let row: Option<(String, String, Option<String>, i64)> = sqlx::query_as(
                "select m.role,c.name,c.circle_id,case when exists(select 1 from personal_spaces p where p.channel_id=c.id) then 1 else 0 end from channel_memberships m join channels c on c.id=m.channel_id where m.channel_id = ? and m.user_id = ?",
            )
            .bind(command.channel_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            let Some((role, name, circle_id, is_personal)) = row else {
                return Err(RepositoryError::NotFound);
            };
            if is_personal != 0 || (circle_id.is_some() && name.eq_ignore_ascii_case("Prat")) {
                return Err(RepositoryError::PermissionDenied);
            }
            let role = MembershipRole::parse(&role);
            if !Policy::can_leave_channel(role.as_ref()) {
                return Err(RepositoryError::NotFound);
            }
            let result =
                sqlx::query("delete from channel_memberships where channel_id = ? and user_id = ?")
                    .bind(command.channel_id.to_string())
                    .bind(command.actor.to_string())
                    .execute(&self.pool)
                    .await
                    .map_err(sql_error)?;
            if result.rows_affected() == 0 {
                return Err(RepositoryError::NotFound);
            }
            sqlx::query(
                "delete from channel_notification_subscriptions where channel_id=? and user_id=?",
            )
            .bind(command.channel_id.to_string())
            .bind(command.actor.to_string())
            .execute(&self.pool)
            .await
            .map_err(sql_error)?;
            Ok(())
        })
    }

    fn set_channel_events_enabled(
        &self,
        actor: UserId,
        channel: ChannelId,
        enabled: bool,
    ) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            if sqlx::query("update channels set events_enabled=events_enabled where id=?1 and not exists(select 1 from direct_conversations where channel_id=?1) and not exists(select 1 from direct_group_conversations where channel_id=?1) and not exists(select 1 from personal_spaces where channel_id=?1)").bind(channel.to_string()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected()!=1 {return Err(RepositoryError::PermissionDenied)}
            let result=sqlx::query("update channels set events_enabled=?1 where id=?2 and exists(select 1 from channel_memberships m where m.channel_id=?2 and m.user_id=?3 and m.role in ('owner','moderator') and (channels.circle_id is null or exists(select 1 from circle_memberships cm where cm.circle_id=channels.circle_id and cm.user_id=m.user_id)))").bind(enabled).bind(channel.to_string()).bind(actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::PermissionDenied);
            }
            let payload = serde_json::json!({"enabled":enabled});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'channel.events_availability_changed','channel',?,?)").bind(actor.to_string()).bind(channel.to_string()).bind(payload.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            let _ = self.circle_updates.send(());
            Ok(())
        })
    }
    fn set_channel_hidden(
        &self,
        actor: UserId,
        channel: ChannelId,
        hidden: bool,
    ) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            if sqlx::query("update channels set hidden=hidden where id=?1 and not exists(select 1 from direct_conversations where channel_id=?1) and not exists(select 1 from direct_group_conversations where channel_id=?1) and not exists(select 1 from personal_spaces where channel_id=?1)").bind(channel.to_string()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected()!=1 { return Err(RepositoryError::PermissionDenied); }
            let result=sqlx::query("update channels set hidden=?1 where id=?2 and exists(select 1 from channel_memberships where channel_id=?2 and user_id=?3 and role in ('owner','moderator'))").bind(hidden).bind(channel.to_string()).bind(actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::PermissionDenied);
            }
            let payload = serde_json::json!({"hidden":hidden});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'channel.visibility_changed','channel',?,?)").bind(actor.to_string()).bind(channel.to_string()).bind(payload.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            let _ = self.circle_updates.send(());
            Ok(())
        })
    }
    fn set_channel_member_role(
        &self,
        actor: UserId,
        channel: ChannelId,
        user: UserId,
        role: MembershipRole,
    ) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            if !matches!(role, MembershipRole::Member | MembershipRole::Moderator) {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            if sqlx::query("update channels set hidden=hidden where id=?1 and not exists(select 1 from direct_conversations where channel_id=?1) and not exists(select 1 from direct_group_conversations where channel_id=?1) and not exists(select 1 from personal_spaces where channel_id=?1)").bind(channel.to_string()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected()!=1 { return Err(RepositoryError::PermissionDenied); }
            let result=sqlx::query("update channel_memberships set role=?1 where channel_id=?2 and user_id=?3 and role<>'owner' and exists(select 1 from channel_memberships a where a.channel_id=?2 and a.user_id=?4 and ((?1='moderator' and a.role in ('owner','moderator')) or (?1='member' and channel_memberships.role='moderator' and (a.role='owner' or (a.role='moderator' and a.user_id=?3)))))").bind(role.as_str()).bind(channel.to_string()).bind(user.to_string()).bind(actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::PermissionDenied);
            }
            let payload = serde_json::json!({"user_id":user,"role":role});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'channel.member_role_changed','channel',?,?)").bind(actor.to_string()).bind(channel.to_string()).bind(payload.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            let _ = self.circle_updates.send(());
            Ok(())
        })
    }
    fn channel_governance(
        &self,
        actor: UserId,
        channel: ChannelId,
    ) -> RepositoryFuture<'_, crate::domain::ChannelGovernance> {
        Box::pin(async move {
            let rows=sqlx::query("select c.hidden,coalesce(c.events_enabled,exists(select 1 from channel_events ce where ce.channel_id=c.id)) as events_enabled,m.user_id,m.role from channels c join channel_memberships a on a.channel_id=c.id join channel_memberships m on m.channel_id=c.id where c.id=?1 and a.user_id=?2 order by m.user_id").bind(channel.to_string()).bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            let row = rows.first().ok_or(RepositoryError::PermissionDenied)?;
            let events_enabled = row.try_get::<bool, _>("events_enabled").map_err(storage)?;
            let hidden = row.try_get::<i64, _>("hidden").map_err(storage)? != 0;
            let members = rows
                .into_iter()
                .map(|row| {
                    Ok(crate::domain::ChannelMemberRole {
                        user_id: UserId::new(row.try_get::<String, _>("user_id").map_err(storage)?)
                            .map_err(storage)?,
                        role: MembershipRole::parse(
                            &row.try_get::<String, _>("role").map_err(storage)?,
                        )
                        .ok_or_else(|| storage("invalid membership role"))?,
                    })
                })
                .collect::<Result<Vec<_>, RepositoryError>>()?;
            Ok(crate::domain::ChannelGovernance {
                hidden,
                events_enabled,
                members,
            })
        })
    }
    fn list_channels_for_user<'a>(
        &'a self,
        actor: UserId,
    ) -> RepositoryFuture<'a, Vec<ChannelSummary>> {
        Box::pin(async move {
            let rows = sqlx::query("select c.id,c.slug,c.name,c.kind,c.circle_id,c.description,c.hidden,coalesce(c.events_enabled,exists(select 1 from channel_events ce where ce.channel_id=c.id)) as events_enabled,(select case when d.user_a_id=? then d.user_b_id else d.user_a_id end from direct_conversations d where d.channel_id=c.id) as direct_user_id,case when exists(select 1 from direct_conversations d where d.channel_id=c.id) or exists(select 1 from direct_group_conversations g where g.channel_id=c.id) then 1 else 0 end as is_direct,case when exists(select 1 from personal_spaces p where p.channel_id=c.id) then 1 else 0 end as is_personal,
                (select sender_display_name || ' · ' || substr(body,1,96) from messages
                 where channel_id=c.id and parent_message_id is null and deleted_at is null
                 order by sequence desc limit 1) as latest_excerpt,
                coalesce((select r.sequence from messages r where r.channel_id=c.id and r.parent_message_id is null
                  and r.deleted_at is null and r.sender_id<>m.user_id order by r.sequence desc limit 1),0) as latest_incoming_root_sequence,
                exists(select 1 from messages r left join thread_read_markers t
                  on t.root_message_id=r.parent_message_id and t.user_id=m.user_id
                  where r.channel_id=c.id and r.parent_message_id is not null and r.deleted_at is null
                  and r.sender_id<>m.user_id and r.sequence>coalesce(t.last_read_sequence,0)) as has_unread_thread_replies,
                m.role,m.last_read_sequence,coalesce((select max(sequence) from messages where channel_id=c.id),0) as latest_sequence from channels c join channel_memberships m on m.channel_id=c.id where m.user_id=? order by c.slug")
                .bind(actor.to_string()).bind(actor.to_string())
                .fetch_all(&self.pool)
                .await
                .map_err(sql_error)?;
            let mut channels = rows
                .into_iter()
                .map(channel_summary)
                .collect::<Result<Vec<_>, _>>()?;
            let now = chrono::Utc::now();
            let mut activities = std::collections::HashMap::new();
            for channel in channels.iter().filter(|c| c.is_direct) {
                activities.insert(
                    channel.id.clone(),
                    crate::domain::direct_activity::empty(now),
                );
            }
            if !activities.is_empty() {
                let days = sqlx::query("with activity_messages as (select msg.channel_id,msg.sender_id,msg.created_at,u.kind,row_number() over(partition by msg.channel_id,date(msg.created_at) order by julianday(msg.created_at) desc) as latest_in_day from channel_memberships membership join messages msg on msg.channel_id=membership.channel_id join users u on u.id=msg.sender_id where membership.user_id=?1 and msg.deleted_at is null and (exists(select 1 from direct_conversations d where d.channel_id=msg.channel_id) or exists(select 1 from direct_group_conversations g where g.channel_id=msg.channel_id))) select channel_id,date(created_at) as activity_day,max(case when latest_in_day=1 then created_at end) as latest,max(case when kind='human' and sender_id=?1 then 1 else 0 end) as actor_sent,max(case when kind='human' and sender_id<>?1 then 1 else 0 end) as others_sent from activity_messages group by channel_id,date(created_at) order by channel_id,activity_day")
                    .bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
                for row in days {
                    let id =
                        ChannelId::new(row.try_get::<String, _>("channel_id").map_err(storage)?)
                            .map_err(storage)?;
                    if let Some(activity) = activities.get_mut(&id) {
                        crate::domain::direct_activity::add_day(
                            activity,
                            chrono::NaiveDate::parse_from_str(
                                &row.try_get::<String, _>("activity_day").map_err(storage)?,
                                "%Y-%m-%d",
                            )
                            .map_err(storage)?,
                            row.try_get("latest").map_err(storage)?,
                            row.try_get::<i64, _>("actor_sent").map_err(storage)? != 0,
                            row.try_get::<i64, _>("others_sent").map_err(storage)? != 0,
                        );
                    }
                }
            }
            for channel in &mut channels {
                channel.direct_activity = activities.remove(&channel.id);
            }
            Ok(channels)
        })
    }

    fn list_channel_user_profiles<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<UserProfile>> {
        Box::pin(async move {
            let allowed: Option<i64> = sqlx::query_scalar(
                "select 1 from channel_memberships where channel_id=? and user_id=?",
            )
            .bind(channel_id.to_string())
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select u.id,u.kind,u.display_name,u.handle,u.external_provider,u.external_subject,u.created_at,u.status_text,u.status_emoji,u.status_expires_at,exists(select 1 from signup_ordinals where user_id=u.id and ordinal<=50) early_adopter from users u join channel_memberships m on m.user_id=u.id where m.channel_id=? and u.kind='human' order by u.display_name collate nocase,u.id")
                .bind(channel_id.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(user_profile_from_row).collect()
        })
    }

    fn update_channel_description<'a>(
        &'a self,
        command: UpdateChannelDescription,
    ) -> RepositoryFuture<'a, String> {
        Box::pin(async move {
            let description = command.description.trim().to_owned();
            if description.len() > 2_000 {
                return Err(RepositoryError::Conflict);
            }
            let result = sqlx::query("update channels set description=? where id=? and exists (select 1 from channel_memberships where channel_id=? and user_id=? and role='owner')")
                .bind(&description).bind(command.channel_id.to_string()).bind(command.channel_id.to_string()).bind(command.actor.to_string())
                .execute(&self.pool).await.map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(description)
        })
    }

    fn load_recent_messages<'a>(
        &'a self,
        query: LoadRecentMessages,
    ) -> RepositoryFuture<'a, Vec<ChatMessage>> {
        Box::pin(async move {
            ensure_membership(&self.pool, &query.channel_id, &query.actor).await?;
            if query.after.is_some() && query.before.is_some() {
                return Err(RepositoryError::Conflict);
            }
            let limit = i64::try_from(usize::from(query.limit)).map_err(storage)?;
            let (rows, reverse) = if let Some(after) = query.after {
                let after = i64::try_from(u64::from(after)).map_err(storage)?;
                (sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where channel_id = ? and sequence > ? order by sequence asc limit ?")
                    .bind(query.channel_id.to_string()).bind(after).bind(limit)
                    .fetch_all(&self.pool).await.map_err(sql_error)?, false)
            } else if let Some(before) = query.before {
                let before = i64::try_from(u64::from(before)).map_err(storage)?;
                (sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where channel_id = ? and sequence < ? order by sequence desc limit ?")
                    .bind(query.channel_id.to_string()).bind(before).bind(limit)
                    .fetch_all(&self.pool).await.map_err(sql_error)?, true)
            } else {
                (sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where channel_id = ? order by sequence desc limit ?")
                    .bind(query.channel_id.to_string()).bind(limit)
                    .fetch_all(&self.pool).await.map_err(sql_error)?, true)
            };
            let mut messages = rows
                .into_iter()
                .map(chat_message)
                .collect::<Result<Vec<_>, _>>()?;
            if reverse {
                messages.reverse();
            }
            Ok(messages)
        })
    }

    fn append_message<'a>(&'a self, command: SendMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let membership: Option<String> = sqlx::query_scalar(
                "select role from channel_memberships where channel_id = ? and user_id = ?",
            )
            .bind(command.channel_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&mut *transaction)
            .await
            .map_err(sql_error)?;
            let role = membership.as_deref().and_then(MembershipRole::parse);
            if !Policy::can_send_to_channel(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            validate_thread_parent_sqlite(
                &mut transaction,
                command.channel_id.clone(),
                command.parent_message_id,
            )
            .await?;
            let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence = next_sequence + 1 where channel_id = ? returning next_sequence - 1")
                .bind(command.channel_id.to_string())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            let sender_display_name = DisplayName::new(
                sqlx::query_scalar::<_, String>("select display_name from users where id = ?")
                    .bind(command.actor.to_string())
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(sql_error)?,
            )
            .map_err(storage)?;
            let message = ChatMessage {
                id: MessageId::generate(),
                channel_id: command.channel_id,
                parent_message_id: command.parent_message_id,
                sender_id: command.actor,
                sender_display_name,
                body: command.body,
                sequence: ChannelSequence::try_from(sequence).map_err(storage)?,
                sent_at: persisted_now(),
                edited_at: None,
                deleted_at: None,
            };
            sqlx::query("insert into messages (id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(message.id.as_uuid().to_string())
                .bind(message.channel_id.to_string())
                .bind(message.parent_message_id.map(|id| id.as_uuid().to_string()))
                .bind(message.sender_id.to_string())
                .bind(message.sender_display_name.as_str())
                .bind(sequence)
                .bind(message.body.as_str())
                .bind(message.sent_at)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            persist_mentions_sqlite(&mut transaction, &message).await?;
            crate::chatbot::memory::collection::mark_message!(
                transaction,
                false,
                message.id.as_uuid()
            );
            persist_attachments_sqlite(&mut transaction, &message).await?;
            enqueue_message_sqlite(&mut transaction, &message).await?;
            crate::chatbot::enqueue_sqlite(&mut transaction, &message).await?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(message)
        })
    }

    fn edit_message<'a>(&'a self, command: EditMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let edited_at = persisted_now();
            let row = sqlx::query("update messages set body=?,edited_at=? where id=? and sender_id=? and deleted_at is null returning id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at")
                .bind(command.body.as_str()).bind(edited_at)
                .bind(command.message_id.as_uuid().to_string()).bind(command.actor.to_string())
                .fetch_optional(&mut *transaction).await.map_err(sql_error)?;
            let Some(row) = row else {
                let exists = sqlx::query_scalar::<_, i64>("select 1 from messages where id=?")
                    .bind(command.message_id.as_uuid().to_string())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                transaction.rollback().await.map_err(sql_error)?;
                return Err(if exists.is_some() {
                    RepositoryError::PermissionDenied
                } else {
                    RepositoryError::NotFound
                });
            };
            let message = chat_message(row)?;
            sqlx::query("delete from message_mentions where message_id=?")
                .bind(message.id.as_uuid().to_string())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            persist_mentions_sqlite(&mut transaction, &message).await?;
            enqueue_message_sqlite(&mut transaction, &message).await?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(message)
        })
    }

    fn delete_message<'a>(&'a self, command: DeleteMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let deleted_at = persisted_now();
            let row = sqlx::query("update messages set body='Meldinga er sletta.',edited_at=null,deleted_at=coalesce(deleted_at,?) where id=? and (sender_id=? or exists(select 1 from channels c join channel_memberships m on m.channel_id=c.id where c.id=messages.channel_id and m.user_id=? and (m.role in ('owner','moderator') or (c.kind<>'private' and m.role='member' and exists(select 1 from circle_memberships r where r.circle_id=c.circle_id and r.user_id=? and r.role in ('owner','moderator')))))) returning id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at")
                .bind(deleted_at)
                .bind(command.message_id.as_uuid().to_string())
                .bind(command.actor.to_string())
                .bind(command.actor.to_string()).bind(command.actor.to_string())
                .fetch_optional(&mut *transaction).await.map_err(sql_error)?;
            let Some(row) = row else {
                let exists = sqlx::query_scalar::<_, i64>("select 1 from messages where id=?")
                    .bind(command.message_id.as_uuid().to_string())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                transaction.rollback().await.map_err(sql_error)?;
                return Err(if exists.is_some() {
                    RepositoryError::PermissionDenied
                } else {
                    RepositoryError::NotFound
                });
            };
            let message = chat_message(row)?;
            for statement in [
                "delete from message_mentions where message_id=?",
                "delete from message_reactions where message_id=?",
                "delete from notification_outbox where message_id=?",
            ] {
                sqlx::query(statement)
                    .bind(message.id.as_uuid().to_string())
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
            }
            transaction.commit().await.map_err(sql_error)?;
            Ok(message)
        })
    }

    fn append_message_idempotent<'a>(
        &'a self,
        command: SendMessage,
        request_id: String,
    ) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let reservation = sqlx::query("insert into command_receipts (principal_id, request_id) values (?, ?) on conflict(principal_id, request_id) do nothing")
                .bind(command.actor.to_string())
                .bind(&request_id)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if reservation.rows_affected() == 0 {
                let row = sqlx::query("select m.id, m.channel_id, m.parent_message_id, m.sender_id, m.sender_display_name, m.sequence, m.body, m.created_at from command_receipts r join messages m on m.id = r.message_id where r.principal_id = ? and r.request_id = ?")
                    .bind(command.actor.to_string())
                    .bind(&request_id)
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?
                    .ok_or_else(|| storage("idempotency receipt has no message"))?;
                let message = chat_message(row)?;
                let payload_matches = message.channel_id == command.channel_id
                    && message.parent_message_id == command.parent_message_id
                    && message.body == command.body;
                if payload_matches {
                    tracing::debug!(
                        principal_id = %command.actor,
                        request_id = if request_id.starts_with("circle-agent-image:") { "circle-agent-image:[redacted]" } else { &request_id },
                        message_id = %message.id.as_uuid(),
                        "replayed idempotent chat command"
                    );
                } else {
                    tracing::warn!(
                        principal_id = %command.actor,
                        request_id = if request_id.starts_with("circle-agent-image:") { "circle-agent-image:[redacted]" } else { &request_id },
                        message_id = %message.id.as_uuid(),
                        requested_channel_id = %command.channel_id,
                        persisted_channel_id = %message.channel_id,
                        payload_matches,
                        "idempotency key was reused for a different chat command"
                    );
                    return Err(RepositoryError::Conflict);
                }
                return Ok(message);
            }
            if request_id.starts_with("circle-agent-image:") {
                crate::chatbot::agent_images::authorize_sqlite(
                    &mut transaction,
                    &command,
                    &request_id,
                )
                .await?;
            } else if request_id.starts_with("circle-place-roll:") {
                crate::chatbot::geoapify_roll::authorize_sqlite(
                    &mut transaction,
                    &command,
                    &request_id,
                )
                .await?;
            } else if request_id.starts_with("circle-chat-agent:") {
                crate::chatbot::authorize_reply_sqlite(&mut transaction, &command, &request_id)
                    .await?;
            } else {
                let membership: Option<String> = sqlx::query_scalar(
                    "select role from channel_memberships where channel_id = ? and user_id = ?",
                )
                .bind(command.channel_id.to_string())
                .bind(command.actor.to_string())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?;
                let role = membership.as_deref().and_then(MembershipRole::parse);
                if !Policy::can_send_to_channel(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            validate_thread_parent_sqlite(
                &mut transaction,
                command.channel_id.clone(),
                command.parent_message_id,
            )
            .await?;
            let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence = next_sequence + 1 where channel_id = ? returning next_sequence - 1")
                .bind(command.channel_id.to_string())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            let sender_display_name = DisplayName::new(
                sqlx::query_scalar::<_, String>("select display_name from users where id = ?")
                    .bind(command.actor.to_string())
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(sql_error)?,
            )
            .map_err(storage)?;
            let message = ChatMessage {
                id: MessageId::generate(),
                channel_id: command.channel_id,
                parent_message_id: command.parent_message_id,
                sender_id: command.actor,
                sender_display_name,
                body: command.body,
                sequence: ChannelSequence::try_from(sequence).map_err(storage)?,
                sent_at: persisted_now(),
                edited_at: None,
                deleted_at: None,
            };
            sqlx::query("insert into messages (id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at) values (?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(message.id.as_uuid().to_string())
                .bind(message.channel_id.to_string())
                .bind(message.parent_message_id.map(|id| id.as_uuid().to_string()))
                .bind(message.sender_id.to_string())
                .bind(message.sender_display_name.as_str())
                .bind(sequence)
                .bind(message.body.as_str())
                .bind(message.sent_at)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            persist_mentions_sqlite(&mut transaction, &message).await?;
            crate::chatbot::memory::collection::mark_message!(
                transaction,
                false,
                message.id.as_uuid()
            );
            persist_attachments_sqlite(&mut transaction, &message).await?;
            enqueue_message_sqlite(&mut transaction, &message).await?;
            crate::chatbot::enqueue_sqlite(&mut transaction, &message).await?;
            sqlx::query("update command_receipts set message_id = ? where principal_id = ? and request_id = ?")
                .bind(message.id.as_uuid().to_string())
                .bind(message.sender_id.to_string())
                .bind(&request_id)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if request_id.starts_with("circle-agent-image:") {
                crate::chatbot::agent_images::finalize_sqlite(
                    &mut transaction,
                    &message,
                    &request_id,
                )
                .await?;
            }
            transaction.commit().await.map_err(sql_error)?;
            Ok(message)
        })
    }

    fn load_message<'a>(&'a self, id: MessageId) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let row = sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where id = ?")
                .bind(id.as_uuid().to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            chat_message(row)
        })
    }

    fn load_thread<'a>(
        &'a self,
        actor: UserId,
        root_message_id: MessageId,
    ) -> RepositoryFuture<'a, Vec<ChatMessage>> {
        Box::pin(async move {
            let allowed = sqlx::query_scalar::<_, i64>("select 1 from messages root join channel_memberships cm on cm.channel_id=root.channel_id and cm.user_id=? where root.id=? and root.parent_message_id is null")
                .bind(actor.to_string()).bind(root_message_id.as_uuid().to_string())
                .fetch_optional(&self.pool).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at from messages where id=? or parent_message_id=? order by (parent_message_id is not null),sequence")
                .bind(root_message_id.as_uuid().to_string()).bind(root_message_id.as_uuid().to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(chat_message).collect()
        })
    }

    fn list_thread_summaries<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<crate::domain::ThreadSummary>> {
        Box::pin(async move {
            let allowed = sqlx::query_scalar::<_, i64>(
                "select 1 from channel_memberships where channel_id=? and user_id=?",
            )
            .bind(channel_id.to_string())
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select r.parent_message_id,sum(case when r.deleted_at is null then 1 else 0 end) as reply_count,sum(case when r.deleted_at is null and r.sequence>coalesce(trm.last_read_sequence,0) and r.sender_id<>? then 1 else 0 end) as unread_count,max(r.sequence) as latest_sequence from messages r left join thread_read_markers trm on trm.root_message_id=r.parent_message_id and trm.user_id=? where r.channel_id=? and r.parent_message_id is not null group by r.parent_message_id order by max(r.sequence)")
                .bind(actor.to_string()).bind(actor.to_string()).bind(channel_id.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(thread_summary_sqlite).collect()
        })
    }

    fn thread_root_previews<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
        root_ids: Vec<MessageId>,
    ) -> RepositoryFuture<'a, Vec<crate::domain::ThreadRootPreview>> {
        Box::pin(async move {
            if root_ids.len() > crate::domain::THREAD_ROOT_PREVIEW_BATCH_MAX {
                return Err(RepositoryError::Conflict);
            }
            let allowed = sqlx::query_scalar::<_, i64>(
                "select 1 from channel_memberships where channel_id=? and user_id=?",
            )
            .bind(channel_id.to_string())
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if root_ids.is_empty() {
                return Ok(Vec::new());
            }
            let mut query = sqlx::QueryBuilder::<sqlx::Sqlite>::new(
                "select m.id, case when m.deleted_at is null then m.sender_display_name end as author, case when m.deleted_at is null then substr(m.body,1,512) end as preview_body, case when m.deleted_at is null then m.created_at end as sent_at, (m.deleted_at is not null) as deleted from messages m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=",
            );
            query
                .push_bind(actor.to_string())
                .push(" where m.channel_id=")
                .push_bind(channel_id.to_string());
            query.push(" and m.parent_message_id is null and exists (select 1 from messages r where r.parent_message_id=m.id and r.channel_id=m.channel_id) and m.id in (");
            let mut ids = query.separated(", ");
            for id in root_ids {
                ids.push_bind(id.as_uuid().to_string());
            }
            ids.push_unseparated(")");
            let rows = query
                .build()
                .fetch_all(&self.pool)
                .await
                .map_err(sql_error)?;
            rows.into_iter()
                .map(|row| {
                    let id: String = row.try_get("id").map_err(storage)?;
                    let deleted = row.try_get::<i64, _>("deleted").map_err(storage)? != 0;
                    Ok(crate::domain::ThreadRootPreview::from_parts(
                        MessageId::from_uuid(uuid::Uuid::parse_str(&id).map_err(storage)?),
                        row.try_get("author").map_err(storage)?,
                        row.try_get("preview_body").map_err(storage)?,
                        row.try_get("sent_at").map_err(storage)?,
                        deleted,
                    ))
                })
                .collect()
        })
    }

    fn mark_all_read<'a>(
        &'a self,
        actor: UserId,
        through: std::collections::BTreeMap<uuid::Uuid, i64>,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let limits = serde_json::to_string(&through).map_err(storage)?;
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("with limits as (select key as channel_id, value as cutoff from json_each(?1))
                update channel_memberships as cm set last_read_sequence = (
                    select max(m.sequence) from messages m where m.channel_id=cm.channel_id and m.sequence<=limits.cutoff
                ) from limits where cm.channel_id=limits.channel_id and cm.user_id=?2
                  and exists(select 1 from messages m where m.channel_id=cm.channel_id and m.sequence>cm.last_read_sequence and m.sequence<=limits.cutoff)").bind(&limits).bind(actor.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("with limits as (select key as channel_id, value as cutoff from json_each(?1))
                insert into thread_read_markers(root_message_id,user_id,last_read_sequence,updated_at)
                select m.parent_message_id,cm.user_id,max(m.sequence),?3 from limits
                join channel_memberships cm on cm.channel_id=limits.channel_id and cm.user_id=?2
                join messages m on m.channel_id=cm.channel_id and m.sequence<=limits.cutoff
                where m.parent_message_id is not null group by m.parent_message_id,cm.user_id
                on conflict(root_message_id,user_id) do update set last_read_sequence=excluded.last_read_sequence,updated_at=excluded.updated_at
                where thread_read_markers.last_read_sequence<excluded.last_read_sequence").bind(&limits).bind(actor.to_string()).bind(persisted_now()).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }

    fn mark_thread_read<'a>(
        &'a self,
        actor: UserId,
        root_message_id: MessageId,
        sequence: ChannelSequence,
    ) -> RepositoryFuture<'a, crate::domain::ThreadSummary> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let latest: Option<i64> = sqlx::query_scalar("select max(reply.sequence) from messages root join channel_memberships cm on cm.channel_id=root.channel_id and cm.user_id=? left join messages reply on reply.parent_message_id=root.id where root.id=? and root.parent_message_id is null")
                .bind(actor.to_string()).bind(root_message_id.as_uuid().to_string()).fetch_optional(&mut *tx).await.map_err(sql_error)?.flatten();
            let latest = latest.ok_or(RepositoryError::NotFound)?;
            let requested = i64::try_from(u64::from(sequence)).map_err(storage)?;
            if requested > latest {
                return Err(RepositoryError::NotFound);
            }
            sqlx::query("insert into thread_read_markers(root_message_id,user_id,last_read_sequence,updated_at) values(?,?,?,?) on conflict(root_message_id,user_id) do update set last_read_sequence=max(thread_read_markers.last_read_sequence,excluded.last_read_sequence),updated_at=excluded.updated_at")
                .bind(root_message_id.as_uuid().to_string()).bind(actor.to_string()).bind(requested).bind(persisted_now()).execute(&mut *tx).await.map_err(sql_error)?;
            let row = sqlx::query("select r.parent_message_id,sum(case when r.deleted_at is null then 1 else 0 end) as reply_count,sum(case when r.deleted_at is null and r.sequence>trm.last_read_sequence and r.sender_id<>? then 1 else 0 end) as unread_count,max(r.sequence) as latest_sequence from messages r join thread_read_markers trm on trm.root_message_id=r.parent_message_id and trm.user_id=? where r.parent_message_id=? group by r.parent_message_id,trm.last_read_sequence")
                .bind(actor.to_string()).bind(actor.to_string()).bind(root_message_id.as_uuid().to_string()).fetch_one(&mut *tx).await.map_err(sql_error)?;
            let summary = thread_summary_sqlite(row)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(summary)
        })
    }

    fn list_channel_reactions<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<crate::domain::MessageReactionSummary>> {
        Box::pin(async move {
            let allowed = sqlx::query_scalar::<_, i64>(
                "select 1 from channel_memberships where channel_id=? and user_id=?",
            )
            .bind(channel_id.to_string())
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select r.message_id,r.emoji,r.user_id from message_reactions r join messages m on m.id=r.message_id where m.channel_id=? order by r.message_id,r.emoji,r.created_at,r.user_id")
                .bind(channel_id.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            let mut grouped = std::collections::BTreeMap::<(MessageId, String), Vec<UserId>>::new();
            for row in rows {
                let message_id = MessageId::from_uuid(
                    uuid::Uuid::parse_str(
                        &row.try_get::<String, _>("message_id").map_err(storage)?,
                    )
                    .map_err(storage)?,
                );
                let emoji = row.try_get::<String, _>("emoji").map_err(storage)?;
                let user_id = UserId::new(row.try_get::<String, _>("user_id").map_err(storage)?)
                    .map_err(storage)?;
                grouped
                    .entry((message_id, emoji))
                    .or_default()
                    .push(user_id);
            }
            Ok(grouped
                .into_iter()
                .map(
                    |((message_id, emoji), user_ids)| crate::domain::MessageReactionSummary {
                        message_id,
                        emoji,
                        count: user_ids.len() as u32,
                        reacted_by_me: user_ids.contains(&actor),
                        user_ids,
                    },
                )
                .collect())
        })
    }

    fn toggle_message_reaction<'a>(
        &'a self,
        actor: UserId,
        message_id: MessageId,
        emoji: String,
    ) -> RepositoryFuture<'a, crate::domain::MessageReactionChange> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            // Acquire SQLite's write lock before any read. A lock upgrade fails at once
            // while another request writes, such as the count of the same reaction.
            sqlx::query("update users set id=id where id=?")
                .bind(actor.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            let channel: Option<String> = sqlx::query_scalar("select m.channel_id from messages m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=? where m.id=? and m.deleted_at is null")
                .bind(actor.to_string()).bind(message_id.as_uuid().to_string()).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let channel_id = ChannelId::new(channel.ok_or(RepositoryError::PermissionDenied)?)
                .map_err(storage)?;
            let inserted = sqlx::query("insert into message_reactions(message_id,user_id,emoji,created_at) values(?,?,?,?) on conflict(message_id,user_id,emoji) do nothing")
                .bind(message_id.as_uuid().to_string()).bind(actor.to_string()).bind(&emoji).bind(chrono::Utc::now()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected() == 1;
            if inserted {
                super::circle_emojis::require_circle_emoji!(tx, false, channel_id, &emoji);
            } else {
                sqlx::query(
                    "delete from message_reactions where message_id=? and user_id=? and emoji=?",
                )
                .bind(message_id.as_uuid().to_string())
                .bind(actor.to_string())
                .bind(&emoji)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            }
            let count: i64 = sqlx::query_scalar(
                "select count(*) from message_reactions where message_id=? and emoji=?",
            )
            .bind(message_id.as_uuid().to_string())
            .bind(&emoji)
            .fetch_one(&mut *tx)
            .await
            .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(crate::domain::MessageReactionChange {
                message_id,
                channel_id,
                user_id: actor,
                emoji,
                added: inserted,
                count: u32::try_from(count).map_err(storage)?,
            })
        })
    }

    fn latest_sequence<'a>(
        &'a self,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, ChannelSequence> {
        Box::pin(async move {
            let latest: Option<i64> =
                sqlx::query_scalar("select max(sequence) from messages where channel_id = ?")
                    .bind(channel_id.to_string())
                    .fetch_one(&self.pool)
                    .await
                    .map_err(sql_error)?;
            ChannelSequence::try_from(latest.unwrap_or(0)).map_err(storage)
        })
    }

    fn mark_read<'a>(&'a self, command: MarkRead) -> RepositoryFuture<'a, Membership> {
        Box::pin(async move {
            let latest: Option<i64> =
                sqlx::query_scalar("select max(sequence) from messages where channel_id = ?")
                    .bind(command.channel_id.to_string())
                    .fetch_one(&self.pool)
                    .await
                    .map_err(sql_error)?;
            let requested = i64::try_from(u64::from(command.sequence)).map_err(storage)?;
            if requested > latest.unwrap_or(0) {
                return Err(RepositoryError::NotFound);
            }
            let result = sqlx::query("update channel_memberships set last_read_sequence = max(last_read_sequence, ?) where channel_id = ? and user_id = ?")
                .bind(requested)
                .bind(command.channel_id.to_string())
                .bind(command.actor.to_string())
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
            if result.rows_affected() == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            load_membership(&self.pool, command.channel_id, command.actor).await
        })
    }

    fn list_mentions<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<InboxMention>> {
        Box::pin(async move {
            let rows = sqlx::query("select m.id,m.channel_id,m.parent_message_id,m.sender_id,m.sender_display_name,m.sequence,m.body,m.created_at,c.name as channel_name,mm.read_at from message_mentions mm join messages m on m.id=mm.message_id join channels c on c.id=m.channel_id join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=mm.mentioned_user_id where mm.mentioned_user_id=? order by m.created_at desc limit 200")
                .bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(inbox_mention).collect()
        })
    }

    fn mark_mention_read<'a>(
        &'a self,
        actor: UserId,
        message_id: MessageId,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let result = sqlx::query("update message_mentions set read_at=coalesce(read_at, ?) where message_id=? and mentioned_user_id=?")
                .bind(persisted_now()).bind(message_id.as_uuid().to_string()).bind(actor.to_string())
                .execute(&self.pool).await.map_err(sql_error)?;
            if result.rows_affected() == 0 {
                return Err(RepositoryError::NotFound);
            }
            Ok(())
        })
    }

    fn create_task<'a>(
        &'a self,
        actor: UserId,
        source_message_id: MessageId,
        assignee_id: UserId,
        title: String,
        process_link_id: Option<uuid::Uuid>,
    ) -> RepositoryFuture<'a, UserTask> {
        Box::pin(async move {
            let id = uuid::Uuid::now_v7();
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let allowed: Option<i64> = sqlx::query_scalar("select 1 from messages m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=? join message_mentions mm on mm.message_id=m.id and mm.mentioned_user_id=? where m.id=?")
                .bind(actor.to_string()).bind(assignee_id.to_string()).bind(source_message_id.as_uuid().to_string())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(process_id) = process_link_id {
                let linked: Option<i64> = sqlx::query_scalar("select 1 from process_links p join messages m on m.channel_id=p.channel_id where p.id=? and m.id=?")
                    .bind(process_id.to_string()).bind(source_message_id.as_uuid().to_string())
                    .fetch_optional(&mut *tx).await.map_err(sql_error)?;
                if linked.is_none() {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            sqlx::query("insert into user_tasks(id,source_message_id,assignee_id,created_by,process_link_id,title) values(?,?,?,?,?,?)")
                .bind(id.to_string()).bind(source_message_id.as_uuid().to_string()).bind(assignee_id.to_string())
                .bind(actor.to_string()).bind(process_link_id.map(|id| id.to_string())).bind(title)
                .execute(&mut *tx).await.map_err(sql_error)?;
            let row = sqlx::query("select t.*,m.channel_id,c.name as channel_name from user_tasks t join messages m on m.id=t.source_message_id join channels c on c.id=m.channel_id where t.id=?")
                .bind(id.to_string()).fetch_one(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            user_task(row)
        })
    }

    fn list_tasks<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<UserTask>> {
        Box::pin(async move {
            let rows = sqlx::query("select t.*,m.channel_id,c.name as channel_name from user_tasks t join messages m on m.id=t.source_message_id join channels c on c.id=m.channel_id where t.assignee_id=? order by case t.status when 'open' then 0 else 1 end,t.created_at desc")
                .bind(actor.to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(user_task).collect()
        })
    }

    fn set_task_done<'a>(
        &'a self,
        actor: UserId,
        task_id: uuid::Uuid,
        done: bool,
    ) -> RepositoryFuture<'a, UserTask> {
        Box::pin(async move {
            let status = if done { "done" } else { "open" };
            let completed_at = done.then(persisted_now);
            let row = sqlx::query("update user_tasks set status=?,completed_at=? where id=? and assignee_id=? returning *")
                .bind(status).bind(completed_at).bind(task_id.to_string()).bind(actor.to_string())
                .fetch_optional(&self.pool).await.map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            let channel_row = sqlx::query("select t.*,m.channel_id,c.name as channel_name from user_tasks t join messages m on m.id=t.source_message_id join channels c on c.id=m.channel_id where t.id=?")
                .bind(row.try_get::<String,_>("id").map_err(storage)?).fetch_one(&self.pool).await.map_err(sql_error)?;
            user_task(channel_row)
        })
    }
}

impl ProcessRepository for SqliteChatRepository {
    fn circle_processes<'a>(
        &'a self,
        query: crate::process::CircleProcessQuery,
    ) -> ProcessRepositoryFuture<'a, crate::process::CircleProcessPage> {
        Box::pin(crate::process::overview::list_sqlite(&self.pool, query))
    }

    fn configure_task_route<'a>(
        &'a self,
        command: crate::process::ConfigureTaskRoute,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let binding: Option<String> = sqlx::query_scalar("select b.id from channel_process_bindings b join channels source on source.id=b.channel_id join channels target on target.id=? and target.circle_id=source.circle_id join circle_memberships m on m.circle_id=source.circle_id and m.user_id=? and m.role='owner' where b.channel_id=? and b.process_key=?")
                .bind(command.task_channel_id.to_string()).bind(command.actor.to_string())
                .bind(command.source_channel_id.to_string()).bind(&command.process_key)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let binding = binding.ok_or(RepositoryError::PermissionDenied)?;
            sqlx::query("insert into channel_task_routes(id,binding_id,channel_id,task_key,process_role,enabled) values(?,?,?,?,?,?) on conflict(binding_id,task_key,process_role) do update set channel_id=excluded.channel_id,enabled=excluded.enabled")
                .bind(Uuid::now_v7().to_string()).bind(binding).bind(command.task_channel_id.to_string())
                .bind(&command.task_key).bind(&command.process_role).bind(command.enabled)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'process.task_route_changed','channel',?,?)")
                .bind(command.actor.to_string()).bind(command.source_channel_id.to_string())
                .bind(serde_json::json!({"process_key":command.process_key,"task_key":command.task_key,"process_role":command.process_role,"task_channel_id":command.task_channel_id,"enabled":command.enabled}).to_string())
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }

    fn configure_process_role<'a>(
        &'a self,
        command: crate::process::ConfigureProcessRole,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let allowed: Option<i64> = sqlx::query_scalar("select 1 from work_applications a join circle_memberships m on m.circle_id=a.owner_circle_id and m.user_id=? and m.role='owner' join users u on u.id=? and u.kind='human' where a.id=?")
                .bind(command.actor.to_string()).bind(command.user_id.to_string()).bind(command.application_id.to_string())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if command.enabled {
                sqlx::query("insert into application_process_roles(application_id,user_id,process_role) values(?,?,?) on conflict do nothing")
                    .bind(command.application_id.to_string()).bind(command.user_id.to_string()).bind(&command.process_role)
                    .execute(&mut *tx).await.map_err(sql_error)?;
            } else {
                sqlx::query("delete from application_process_roles where application_id=? and user_id=? and process_role=?")
                    .bind(command.application_id.to_string()).bind(command.user_id.to_string()).bind(&command.process_role)
                    .execute(&mut *tx).await.map_err(sql_error)?;
            }
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'work.process_role_changed','work_application',?,?)")
                .bind(command.actor.to_string()).bind(command.application_id.to_string())
                .bind(serde_json::json!({"user_id":command.user_id,"process_role":command.process_role,"enabled":command.enabled}).to_string())
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }
    fn configure_application_processor<'a>(
        &'a self,
        command: crate::process::ConfigureApplicationProcessor,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let allowed: Option<i64> = sqlx::query_scalar("select 1 from work_applications a join circle_memberships m on m.circle_id=a.owner_circle_id and m.user_id=? and m.role='owner' join users u on u.id=? and u.kind='human' where a.id=?")
                .bind(command.actor.to_string()).bind(command.user_id.to_string()).bind(command.application_id.to_string())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into application_processors(application_id,user_id,can_review,can_export,can_start_development) values(?,?,?,?,?) on conflict(application_id,user_id) do update set can_review=excluded.can_review,can_export=excluded.can_export,can_start_development=excluded.can_start_development")
                .bind(command.application_id.to_string()).bind(command.user_id.to_string())
                .bind(command.can_review).bind(command.can_export).bind(command.can_start_development)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'work.processor_changed','work_application',?,?)")
                .bind(command.actor.to_string()).bind(command.application_id.to_string())
                .bind(serde_json::json!({"user_id":command.user_id,"can_review":command.can_review,"can_export":command.can_export,"can_start_development":command.can_start_development}).to_string())
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }
    fn configure_application<'a>(
        &'a self,
        command: crate::process::ConfigureApplication,
    ) -> ProcessRepositoryFuture<'a, crate::process::WorkApplication> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let owner: Option<i64> = sqlx::query_scalar(
                "select 1 from circle_memberships where circle_id=? and user_id=? and role='owner'",
            )
            .bind(command.circle_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            if owner.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let row = sqlx::query("insert into work_applications(id,owner_circle_id,key,name,enabled,updated_by,created_at,updated_at) values(?,?,?,?,?,?,?,?) on conflict(key) do update set name=excluded.name,enabled=excluded.enabled,updated_by=excluded.updated_by,updated_at=excluded.updated_at where work_applications.owner_circle_id=excluded.owner_circle_id returning id,key,name")
                .bind(Uuid::now_v7().to_string()).bind(command.circle_id.to_string()).bind(&command.key)
                .bind(command.name.trim()).bind(command.enabled).bind(command.actor.to_string())
                .bind(Utc::now().timestamp()).bind(Utc::now().timestamp())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(crate::process::WorkApplication {
                id: Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?)
                    .map_err(storage)?,
                key: row.try_get("key").map_err(storage)?,
                name: row.try_get("name").map_err(storage)?,
            })
        })
    }

    fn bind_process_application<'a>(
        &'a self,
        command: crate::process::BindProcessApplication,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let binding: Option<String> = sqlx::query_scalar("select b.id from channel_process_bindings b join channels c on c.id=b.channel_id join work_applications a on a.id=? and a.owner_circle_id=c.circle_id join circle_memberships m on m.circle_id=c.circle_id and m.user_id=? and m.role='owner' where b.channel_id=? and b.process_key=?")
                .bind(command.application_id.to_string()).bind(command.actor.to_string())
                .bind(command.channel_id.to_string()).bind(&command.process_key)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let binding = binding.ok_or(RepositoryError::PermissionDenied)?;
            if command.enabled {
                sqlx::query("insert into channel_process_applications(binding_id,application_id) values(?,?) on conflict do nothing")
                    .bind(&binding).bind(command.application_id.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            } else {
                sqlx::query("delete from channel_process_applications where binding_id=? and application_id=?")
                    .bind(&binding).bind(command.application_id.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            }
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'work.application_binding_changed','work_application',?,?)")
                .bind(command.actor.to_string()).bind(command.application_id.to_string())
                .bind(serde_json::json!({"channel_id":command.channel_id,"process_key":command.process_key,"enabled":command.enabled}).to_string())
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }

    fn list_process_applications<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
        process_key: String,
    ) -> ProcessRepositoryFuture<'a, Vec<crate::process::WorkApplication>> {
        Box::pin(async move {
            let role: Option<String> = sqlx::query_scalar(
                "select role from channel_memberships where channel_id=? and user_id=?",
            )
            .bind(channel_id.to_string())
            .bind(actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if !Policy::can_send_to_channel(
                role.as_deref().and_then(MembershipRole::parse).as_ref(),
            ) {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select a.id,a.key,a.name from channel_process_bindings b join channel_process_applications ca on ca.binding_id=b.id join work_applications a on a.id=ca.application_id and a.enabled=1 where b.channel_id=? and b.process_key=? and b.enabled=1 order by a.name,a.id")
                .bind(channel_id.to_string()).bind(process_key).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter()
                .map(|row| {
                    Ok(crate::process::WorkApplication {
                        id: Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?)
                            .map_err(storage)?,
                        key: row.try_get("key").map_err(storage)?,
                        name: row.try_get("name").map_err(storage)?,
                    })
                })
                .collect()
        })
    }

    fn configure_process_binding<'a>(
        &'a self,
        command: crate::process::ConfigureProcessBinding,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let owner: Option<i64> = sqlx::query_scalar(
                "select 1 from channels c join circle_memberships m on m.circle_id=c.circle_id and m.user_id=? and m.role='owner' where c.id=?",
            )
            .bind(command.actor.to_string())
            .bind(command.channel_id.to_string())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            if owner.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into channel_process_bindings(id,channel_id,process_key,namespace,definition_name,definition_version,enabled,updated_by,updated_at) values(?,?,?,?,?,?,?,?,?) on conflict(channel_id,process_key) do update set namespace=excluded.namespace,definition_name=excluded.definition_name,definition_version=excluded.definition_version,enabled=excluded.enabled,revision=channel_process_bindings.revision+1,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
                .bind(uuid::Uuid::now_v7().to_string()).bind(command.channel_id.to_string()).bind(&command.process_key)
                .bind(&command.namespace).bind(&command.definition_name).bind(&command.definition_version)
                .bind(command.enabled).bind(command.actor.to_string()).bind(Utc::now().timestamp())
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }
    fn enqueue_start<'a>(
        &'a self,
        command: EnqueueProcessStart,
    ) -> ProcessRepositoryFuture<'a, ProcessLink> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let role: Option<String> = sqlx::query_scalar(
                "select m.role from channel_memberships m \
                 join channels c on c.id=m.channel_id \
                 join circle_features f on f.circle_id=c.circle_id \
                 and f.feature='heart.event-planning' and f.enabled=1 \
                 where m.channel_id=? and m.user_id=?",
            )
            .bind(command.channel_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(MembershipRole::parse);
            if !Policy::can_start_process(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(row) = sqlx::query("select id, channel_id, heart_instance_id, namespace, definition_name, definition_version, status from process_links where initiated_by = ? and request_id = ?")
                .bind(command.actor.to_string()).bind(&command.request_id).fetch_optional(&mut *tx).await.map_err(sql_error)? {
                if row.try_get::<String,_>("channel_id").map_err(storage)? != command.channel_id.to_string() {
                    return Err(RepositoryError::Conflict);
                }
                tx.commit().await.map_err(sql_error)?;
                return process_link_from_sqlite(row, command.channel_id, command.actor);
            }
            let bound: Option<i64> = sqlx::query_scalar("select 1 from channel_process_bindings where channel_id=? and namespace=? and definition_name=? and definition_version=coalesce(?,'') and enabled=1")
                .bind(command.channel_id.to_string()).bind(&command.namespace).bind(&command.definition_name)
                .bind(&command.definition_version).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if bound.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let link_id = ProcessLinkId::generate();
            let outbox_id = OutboxId::generate();
            let now = Utc::now();
            let operation = OutboxOperation::Start {
                command: StartProcess {
                    namespace: command.namespace.clone(),
                    definition_name: command.definition_name.clone(),
                    version: command.definition_version.clone(),
                    metadata: command.metadata,
                }
                .with_process_link(link_id)?,
            };
            sqlx::query("insert into process_links (id, channel_id, namespace, definition_name, definition_version, initiated_by, request_id, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)")
                .bind(link_id.as_uuid().to_string()).bind(command.channel_id.to_string()).bind(&command.namespace)
                .bind(&command.definition_name).bind(&command.definition_version).bind(command.actor.to_string())
                .bind(&command.request_id).bind(now).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_outbox (id, process_link_id, operation, payload, available_at, created_at) values (?, ?, 'start', ?, ?, ?)")
                .bind(outbox_id.as_uuid().to_string()).bind(link_id.as_uuid().to_string())
                .bind(serde_json::to_string(&operation).map_err(storage)?).bind(now).bind(now)
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(ProcessLink {
                id: link_id,
                channel_id: command.channel_id,
                heart_instance_id: None,
                namespace: command.namespace,
                definition_name: command.definition_name,
                definition_version: command.definition_version,
                initiated_by: command.actor,
                status: "starting".into(),
            })
        })
    }

    fn enqueue_correlation<'a>(
        &'a self,
        command: EnqueueCorrelation,
    ) -> ProcessRepositoryFuture<'a, OutboxId> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            if let Some(existing) = sqlx::query_scalar::<_, String>(
                "select outbox_id from process_command_receipts where actor_id=? and request_id=?",
            )
            .bind(command.actor.to_string())
            .bind(&command.request_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?
            {
                tx.commit().await.map_err(sql_error)?;
                return Uuid::parse_str(&existing)
                    .map(OutboxId::from_uuid)
                    .map_err(storage);
            }
            let access: Option<(String, String)> = sqlx::query_as("select p.namespace,m.role from process_links p join channels c on c.id=p.channel_id join channel_memberships m on m.channel_id=c.id and m.user_id=? join circle_features f on f.circle_id=c.circle_id and f.feature='heart.event-planning' and f.enabled=1 where p.id=?")
                .bind(command.actor.to_string()).bind(command.process_link_id.as_uuid().to_string())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let (namespace, role) = access.ok_or(RepositoryError::PermissionDenied)?;
            let role = MembershipRole::parse(&role);
            if !Policy::can_complete_process_work(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            let outbox_id = OutboxId::generate();
            let now = Utc::now();
            let operation = OutboxOperation::Correlate {
                command: crate::process::CorrelateMessage {
                    namespace,
                    correlation_key: "process_link_id".into(),
                    correlation_value: command.process_link_id.as_uuid().to_string(),
                    payload: command.payload,
                },
            };
            sqlx::query("insert into process_outbox(id,process_link_id,operation,payload,available_at,created_at) values(?,?,'correlate',?,?,?)")
                .bind(outbox_id.as_uuid().to_string()).bind(command.process_link_id.as_uuid().to_string())
                .bind(serde_json::to_string(&operation).map_err(storage)?).bind(now).bind(now)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_command_receipts(actor_id,request_id,process_link_id,outbox_id,command_type,created_at) values(?,?,?,?, 'correlate', ?)")
                .bind(command.actor.to_string()).bind(command.request_id).bind(command.process_link_id.as_uuid().to_string())
                .bind(outbox_id.as_uuid().to_string()).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(outbox_id)
        })
    }

    fn get_process<'a>(
        &'a self,
        actor: UserId,
        process_link_id: ProcessLinkId,
    ) -> ProcessRepositoryFuture<'a, ProcessView> {
        Box::pin(async move {
            let row = sqlx::query("select p.id,p.channel_id,p.heart_instance_id,p.namespace,p.definition_name,p.definition_version,p.initiated_by,p.status,m.role from process_links p join channel_memberships m on m.channel_id=p.channel_id and m.user_id=? where p.id=?")
                .bind(actor.to_string()).bind(process_link_id.as_uuid().to_string())
                .fetch_optional(&self.pool).await.map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            let role: String = row.try_get("role").map_err(storage)?;
            if !Policy::can_read_channel(MembershipRole::parse(&role).as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            let process = ProcessLink {
                id: ProcessLinkId::from_uuid(
                    Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?)
                        .map_err(storage)?,
                ),
                channel_id: ChannelId::new(
                    row.try_get::<String, _>("channel_id").map_err(storage)?,
                )
                .map_err(storage)?,
                heart_instance_id: row
                    .try_get::<Option<String>, _>("heart_instance_id")
                    .map_err(storage)?
                    .map(|id| Uuid::parse_str(&id))
                    .transpose()
                    .map_err(storage)?,
                namespace: row.try_get("namespace").map_err(storage)?,
                definition_name: row.try_get("definition_name").map_err(storage)?,
                definition_version: row.try_get("definition_version").map_err(storage)?,
                initiated_by: UserId::new(
                    row.try_get::<String, _>("initiated_by").map_err(storage)?,
                )
                .map_err(storage)?,
                status: row.try_get("status").map_err(storage)?,
            };
            let rows = sqlx::query("select id,event_type,payload,actor_id,occurred_at from process_events where process_link_id=? order by occurred_at,id")
                .bind(process_link_id.as_uuid().to_string()).fetch_all(&self.pool).await.map_err(sql_error)?;
            let events = rows
                .into_iter()
                .map(|row| {
                    Ok(ProcessEvent {
                        id: Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?)
                            .map_err(storage)?,
                        event_type: row.try_get("event_type").map_err(storage)?,
                        payload: serde_json::from_str(
                            &row.try_get::<String, _>("payload").map_err(storage)?,
                        )
                        .map_err(storage)?,
                        actor_id: UserId::new(
                            row.try_get::<String, _>("actor_id").map_err(storage)?,
                        )
                        .map_err(storage)?,
                        occurred_at: row.try_get("occurred_at").map_err(storage)?,
                    })
                })
                .collect::<Result<Vec<_>, RepositoryError>>()?;
            Ok(ProcessView { process, events })
        })
    }

    fn enqueue_inspection<'a>(
        &'a self,
        command: EnqueueInspection,
    ) -> ProcessRepositoryFuture<'a, OutboxId> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            if let Some(existing) = sqlx::query_scalar::<_, String>(
                "select outbox_id from process_command_receipts where actor_id=? and request_id=?",
            )
            .bind(command.actor.to_string())
            .bind(&command.request_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?
            {
                tx.commit().await.map_err(sql_error)?;
                return Uuid::parse_str(&existing)
                    .map(OutboxId::from_uuid)
                    .map_err(storage);
            }
            let access: Option<(String, String)> = sqlx::query_as("select p.heart_instance_id,m.role from process_links p join channels c on c.id=p.channel_id join channel_memberships m on m.channel_id=c.id and m.user_id=? join circle_features f on f.circle_id=c.circle_id and f.feature='heart.event-planning' and f.enabled=1 where p.id=?")
                .bind(command.actor.to_string()).bind(command.process_link_id.as_uuid().to_string()).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let (instance_id, role) = access.ok_or(RepositoryError::PermissionDenied)?;
            if !Policy::can_read_channel(MembershipRole::parse(&role).as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            let instance_id = Uuid::parse_str(&instance_id).map_err(storage)?;
            let outbox_id = OutboxId::generate();
            let now = Utc::now();
            let operation = OutboxOperation::Inspect { instance_id };
            sqlx::query("insert into process_outbox(id,process_link_id,operation,payload,available_at,created_at) values(?,?,'inspect',?,?,?)")
                .bind(outbox_id.as_uuid().to_string()).bind(command.process_link_id.as_uuid().to_string())
                .bind(serde_json::to_string(&operation).map_err(storage)?).bind(now).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_command_receipts(actor_id,request_id,process_link_id,outbox_id,command_type,created_at) values(?,?,?,?, 'inspect', ?)")
                .bind(command.actor.to_string()).bind(command.request_id).bind(command.process_link_id.as_uuid().to_string())
                .bind(outbox_id.as_uuid().to_string()).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(outbox_id)
        })
    }

    fn set_circle_feature<'a>(
        &'a self,
        command: SetCircleFeature,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let role: Option<String> = sqlx::query_scalar(
                "select role from circle_memberships where circle_id=? and user_id=?",
            )
            .bind(command.circle_id.to_string())
            .bind(command.actor.to_string())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(CircleRole::parse);
            if !matches!(role, Some(CircleRole::Owner)) {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into circle_features(circle_id,feature,enabled,updated_by,updated_at) values(?,?,?,?,?) on conflict(circle_id,feature) do update set enabled=excluded.enabled,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
                .bind(command.circle_id.to_string()).bind(command.feature).bind(command.enabled)
                .bind(command.actor.to_string()).bind(Utc::now()).execute(&self.pool).await.map_err(sql_error)?;
            Ok(())
        })
    }

    fn lease_next<'a>(
        &'a self,
        lease_for: std::time::Duration,
    ) -> ProcessRepositoryFuture<'a, Option<OutboxJob>> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let now = Utc::now();
            let row = sqlx::query("select id, process_link_id, payload, attempts from process_outbox where (status = 'pending' or (status = 'leased' and lease_until < ?)) and available_at <= ? order by created_at limit 1")
                .bind(now).bind(now).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let Some(row) = row else {
                tx.commit().await.map_err(sql_error)?;
                return Ok(None);
            };
            let id: String = row.try_get("id").map_err(storage)?;
            let lease_until = now + chrono::Duration::from_std(lease_for).map_err(storage)?;
            let updated = sqlx::query("update process_outbox set status = 'leased', lease_until = ?, attempts = attempts + 1 where id = ? and (status = 'pending' or lease_until < ?)")
                .bind(lease_until).bind(&id).bind(now).execute(&mut *tx).await.map_err(sql_error)?.rows_affected();
            if updated == 0 {
                tx.commit().await.map_err(sql_error)?;
                return Ok(None);
            }
            let job = outbox_from_sqlite(&row)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(Some(OutboxJob {
                attempts: job.attempts + 1,
                ..job
            }))
        })
    }

    fn complete_start<'a>(
        &'a self,
        job: OutboxJob,
        result: StartedProcess,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let now = Utc::now();
            sqlx::query("update process_links set heart_instance_id = ?, status = 'active', updated_at = ? where id = ? and (heart_instance_id is null or heart_instance_id = ?)")
                .bind(result.instance_id.to_string()).bind(now).bind(job.process_link_id.as_uuid().to_string())
                .bind(result.instance_id.to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_events (id, process_link_id, event_key, event_type, payload, actor_id, occurred_at) values (?, ?, 'started', 'process.started', ?, (select initiated_by from process_links where id=?), ?) on conflict(process_link_id, event_key) do nothing")
                .bind(Uuid::now_v7().to_string()).bind(job.process_link_id.as_uuid().to_string())
                .bind(serde_json::json!({"instance_id": result.instance_id}).to_string())
                .bind(job.process_link_id.as_uuid().to_string()).bind(now)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("update process_outbox set status = 'completed', completed_at = ?, lease_until = null where id = ?")
                .bind(now).bind(job.id.as_uuid().to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)
        })
    }

    fn complete_operation<'a>(
        &'a self,
        job: OutboxJob,
        event_type: &'a str,
        payload: serde_json::Value,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let now = Utc::now();
            sqlx::query("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values(?,?,?,?,?,coalesce((select actor_id from process_command_receipts where outbox_id=?),(select initiated_by from process_links where id=?)),?) on conflict(process_link_id,event_key) do nothing")
                .bind(Uuid::now_v7().to_string()).bind(job.process_link_id.as_uuid().to_string())
                .bind(job.id.as_uuid().to_string()).bind(event_type).bind(payload.to_string())
                .bind(job.id.as_uuid().to_string()).bind(job.process_link_id.as_uuid().to_string()).bind(now)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("update process_outbox set status='completed',completed_at=?,lease_until=null where id=?")
                .bind(now).bind(job.id.as_uuid().to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)
        })
    }

    fn reschedule<'a>(
        &'a self,
        job: OutboxJob,
        error: ProcessError,
        delay: std::time::Duration,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let terminal = !error.retryable || job.attempts >= 8;
            let now = Utc::now();
            let available = now + chrono::Duration::from_std(delay).map_err(storage)?;
            let error_text = error.to_string();
            let payload = serde_json::json!({
                "kind":error.kind,
                "message":error.message,
                "retryable":error.retryable,
                "attempts":job.attempts
            })
            .to_string();
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("update process_outbox set status = ?, available_at = ?, lease_until = null, last_error = ? where id = ?")
                .bind(if terminal { "failed" } else { "pending" }).bind(available)
                .bind(error_text).bind(job.id.as_uuid().to_string()).execute(&mut *tx).await.map_err(sql_error)?;
            if terminal {
                sqlx::query("update process_links set status='failed',updated_at=? where id=?")
                    .bind(now)
                    .bind(job.process_link_id.as_uuid().to_string())
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                sqlx::query("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values(?,?,?,?,?,coalesce((select actor_id from process_command_receipts where outbox_id=?),(select initiated_by from process_links where id=?)),?) on conflict(process_link_id,event_key) do nothing")
                    .bind(Uuid::now_v7().to_string()).bind(job.process_link_id.as_uuid().to_string())
                    .bind(format!("failed:{}",job.id.as_uuid())).bind("process.failed").bind(payload)
                    .bind(job.id.as_uuid().to_string()).bind(job.process_link_id.as_uuid().to_string()).bind(now)
                    .execute(&mut *tx).await.map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)
        })
    }
}

impl AgentRepository for SqliteChatRepository {
    fn owned_access(&self, owner: UserId) -> AgentFuture<'_, Vec<crate::agent::OwnedAgentAccess>> {
        Box::pin(async move {
            sqlx::query_as(super::OWNED_AGENT_ACCESS)
                .bind(owner.to_string())
                .fetch_all(&self.pool)
                .await
                .map_err(sql_error)
        })
    }

    fn create_agent<'a>(&'a self, command: CreateAgent) -> AgentFuture<'a, CreatedAgent> {
        Box::pin(async move {
            if command.provider == crate::agent::CIRCLE_CHAT_PROVIDER
                || command.actor != command.owner_id
                || !(1..=600).contains(&command.rate_limit_per_minute)
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let agent_id = UserId::from_uuid(Uuid::now_v7());
            let now = Utc::now();
            let credential_expires_at = now + Duration::days(90);
            let mut secret = [0_u8; 32];
            getrandom::fill(&mut secret).map_err(storage)?;
            let credential = URL_SAFE_NO_PAD.encode(secret);
            let hash = Sha256::digest(credential.as_bytes()).to_vec();
            let display_name = DisplayName::new(command.display_name).map_err(storage)?;
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("insert into users(id,kind,display_name,external_provider,external_subject,created_at) values(?,'agent',?,?,?,?)")
                .bind(agent_id.to_string()).bind(display_name.as_str()).bind(&command.provider)
                .bind(&command.service_identity).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into agent_profiles(agent_id,owner_id,invited_by,provider,service_identity,purpose,rate_limit_per_minute,expires_at,created_at) values(?,?,?,?,?,?,?,?,?)")
                .bind(agent_id.to_string()).bind(command.owner_id.to_string()).bind(command.actor.to_string())
                .bind(command.provider).bind(command.service_identity).bind(command.purpose)
                .bind(i64::from(command.rate_limit_per_minute)).bind(command.expires_at).bind(now)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into agent_credentials(id,agent_id,token_hash,expires_at,created_at) values(?,?,?,?,?)")
                .bind(Uuid::now_v7().to_string()).bind(agent_id.to_string()).bind(hash)
                .bind(credential_expires_at).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(CreatedAgent {
                agent_id,
                credential,
                credential_expires_at,
            })
        })
    }

    fn grant_agent<'a>(&'a self, command: GrantAgent) -> AgentFuture<'a, Uuid> {
        Box::pin(async move {
            if command.circle_id.is_none() && command.channel_id.is_none() {
                return Err(RepositoryError::Conflict);
            }
            let owner: Option<i64> = sqlx::query_scalar("select 1 from agent_profiles where provider<>'sproyt-circle-chat' and agent_id=? and owner_id=? and revoked_at is null and (expires_at is null or expires_at>?)")
                .bind(command.agent_id.to_string()).bind(command.actor.to_string()).bind(Utc::now())
                .fetch_optional(&self.pool).await.map_err(sql_error)?;
            if owner.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(circle_id) = &command.circle_id {
                let role: Option<String> = sqlx::query_scalar(
                    "select role from circle_memberships where circle_id=? and user_id=?",
                )
                .bind(circle_id.to_string())
                .bind(command.actor.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
                let role = role.as_deref().and_then(CircleRole::parse);
                if !Policy::can_invite_agent_to_circle(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            if let Some(channel_id) = &command.channel_id {
                let role: Option<String> = sqlx::query_scalar(
                    "select role from channel_memberships where channel_id=? and user_id=?",
                )
                .bind(channel_id.to_string())
                .bind(command.actor.to_string())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
                let role = role.as_deref().and_then(MembershipRole::parse);
                if !Policy::can_invite_agent_to_channel(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            let proposed_id = Uuid::now_v7();
            let id: String = sqlx::query_scalar("insert into agent_grants(id,agent_id,circle_id,channel_id,scope,granted_by,expires_at,created_at) values(?,?,?,?,?,?,?,?) on conflict do update set revoked_at=null,revoked_by=null,expires_at=excluded.expires_at,granted_by=excluded.granted_by returning id")
                .bind(proposed_id.to_string()).bind(command.agent_id.to_string()).bind(command.circle_id.map(|v| v.to_string()))
                .bind(command.channel_id.as_ref().map(ToString::to_string)).bind(command.scope.as_str()).bind(command.actor.to_string())
                .bind(command.expires_at).bind(Utc::now()).fetch_one(&self.pool).await.map_err(sql_error)?;
            if let Some(channel_id) = command.channel_id {
                let role = if matches!(command.scope, AgentScope::ReadHistory) {
                    "observer"
                } else {
                    "member"
                };
                sqlx::query("insert into channel_memberships(channel_id,user_id,role,last_read_sequence,joined_at) values(?,?,?,0,?) on conflict(channel_id,user_id) do update set role=case when channel_memberships.role='observer' and excluded.role='member' then 'member' else channel_memberships.role end")
                    .bind(channel_id.to_string()).bind(command.agent_id.to_string()).bind(role).bind(Utc::now()).execute(&self.pool).await.map_err(sql_error)?;
            }
            Uuid::parse_str(&id).map_err(storage)
        })
    }

    fn revoke_grant<'a>(&'a self, actor: UserId, grant_id: Uuid) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let changed = sqlx::query("update agent_grants set revoked_at=?,revoked_by=? where id=? and revoked_at is null and agent_id in (select agent_id from agent_profiles where provider<>'sproyt-circle-chat' and owner_id=?)")
                .bind(Utc::now()).bind(actor.to_string()).bind(grant_id.to_string()).bind(actor.to_string()).execute(&self.pool).await.map_err(sql_error)?.rows_affected();
            if changed == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(())
        })
    }

    fn revoke_agent<'a>(&'a self, actor: UserId, agent_id: UserId) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let now = Utc::now();
            let actor = actor.to_string();
            let agent_id = agent_id.to_string();
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let changed = sqlx::query(
                "update agent_profiles set revoked_at=? where provider<>'sproyt-circle-chat' and agent_id=? and owner_id=? and revoked_at is null",
            )
            .bind(now)
            .bind(&agent_id)
            .bind(&actor)
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?
            .rows_affected();
            if changed == 0 {
                transaction.rollback().await.map_err(sql_error)?;
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query(
                "update agent_credentials set revoked_at=? where agent_id=? and revoked_at is null",
            )
            .bind(now)
            .bind(&agent_id)
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?;
            sqlx::query(
                "update agent_grants set revoked_at=?,revoked_by=? where agent_id=? and revoked_at is null",
            )
            .bind(now)
            .bind(&actor)
            .bind(&agent_id)
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)
        })
    }

    fn rotate_credential<'a>(
        &'a self,
        actor: UserId,
        agent_id: UserId,
    ) -> AgentFuture<'a, RotatedCredential> {
        Box::pin(async move {
            let now = Utc::now();
            let expires_at = now + Duration::days(90);
            let mut secret = [0_u8; 32];
            getrandom::fill(&mut secret).map_err(storage)?;
            let credential = URL_SAFE_NO_PAD.encode(secret);
            let hash = Sha256::digest(credential.as_bytes()).to_vec();
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let allowed: Option<i64> = sqlx::query_scalar("select 1 from agent_profiles where provider<>'sproyt-circle-chat' and agent_id=? and owner_id=? and revoked_at is null and (expires_at is null or expires_at>?)")
                .bind(agent_id.to_string()).bind(actor.to_string()).bind(now)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                tx.rollback().await.map_err(sql_error)?;
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query(
                "update agent_credentials set revoked_at=? where agent_id=? and revoked_at is null",
            )
            .bind(now)
            .bind(agent_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(sql_error)?;
            sqlx::query("insert into agent_credentials(id,agent_id,token_hash,expires_at,created_at) values(?,?,?,?,?)")
                .bind(Uuid::now_v7().to_string()).bind(agent_id.to_string()).bind(hash).bind(expires_at).bind(now)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'agent.credential_rotated','agent',?,?)")
                .bind(actor.to_string()).bind(agent_id.to_string()).bind("{}")
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(RotatedCredential {
                credential,
                credential_expires_at: expires_at,
            })
        })
    }

    fn authenticate_agent<'a>(&'a self, credential: &'a str) -> AgentFuture<'a, AgentPrincipal> {
        Box::pin(async move {
            let hash = Sha256::digest(credential.as_bytes()).to_vec();
            let now = Utc::now();
            let row = sqlx::query("select c.id as credential_id,p.agent_id,p.owner_id,p.provider,p.purpose,p.rate_limit_per_minute from agent_credentials c join agent_profiles p on p.agent_id=c.agent_id where p.provider<>'sproyt-circle-chat' and c.token_hash=? and c.revoked_at is null and c.expires_at>? and p.revoked_at is null and (p.expires_at is null or p.expires_at>?)")
                .bind(hash).bind(now).bind(now).fetch_optional(&self.pool).await.map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            sqlx::query("update agent_credentials set last_used_at=? where token_hash=?")
                .bind(now)
                .bind(Sha256::digest(credential.as_bytes()).to_vec())
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
            Ok(AgentPrincipal {
                agent_id: UserId::new(row.try_get::<String, _>("agent_id").map_err(storage)?)
                    .map_err(storage)?,
                credential_id: Uuid::parse_str(
                    &row.try_get::<String, _>("credential_id").map_err(storage)?,
                )
                .map_err(storage)?,
                owner_id: UserId::new(row.try_get::<String, _>("owner_id").map_err(storage)?)
                    .map_err(storage)?,
                provider: row.try_get("provider").map_err(storage)?,
                purpose: row.try_get("purpose").map_err(storage)?,
                rate_limit_per_minute: u16::try_from(
                    row.try_get::<i64, _>("rate_limit_per_minute")
                        .map_err(storage)?,
                )
                .map_err(storage)?,
            })
        })
    }

    fn consume_rate_limit<'a>(
        &'a self,
        agent_id: UserId,
        limit_per_minute: u16,
    ) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let now = Utc::now();
            let cutoff = now - Duration::seconds(60);
            let consumed: Option<i64> = sqlx::query_scalar(
                "insert into agent_rate_limits(agent_id,window_started_at,request_count) values(?,?,1) \
                 on conflict(agent_id) do update set \
                 window_started_at=case when agent_rate_limits.window_started_at<=? then excluded.window_started_at else agent_rate_limits.window_started_at end, \
                 request_count=case when agent_rate_limits.window_started_at<=? then 1 else agent_rate_limits.request_count+1 end \
                 where agent_rate_limits.window_started_at<=? or agent_rate_limits.request_count<? \
                 returning request_count",
            )
            .bind(agent_id.to_string())
            .bind(now)
            .bind(cutoff)
            .bind(cutoff)
            .bind(cutoff)
            .bind(i64::from(limit_per_minute))
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            consumed.map(|_| ()).ok_or(RepositoryError::Conflict)
        })
    }

    fn has_scope<'a>(
        &'a self,
        agent_id: UserId,
        circle_id: Option<CircleId>,
        channel_id: Option<ChannelId>,
        scope: AgentScope,
    ) -> AgentFuture<'a, bool> {
        Box::pin(async move {
            let found: Option<i64> = sqlx::query_scalar("select 1 from agent_grants where agent_id=? and scope=? and revoked_at is null and (expires_at is null or expires_at>?) and ((channel_id is not null and channel_id=?) or (circle_id is not null and circle_id=?)) limit 1")
                .bind(agent_id.to_string()).bind(scope.as_str()).bind(Utc::now()).bind(channel_id.map(|v| v.to_string()))
                .bind(circle_id.map(|v| v.to_string())).fetch_optional(&self.pool).await.map_err(sql_error)?;
            Ok(found.is_some())
        })
    }

    fn mark_delegated<'a>(
        &'a self,
        agent_id: UserId,
        message_id: MessageId,
    ) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let changed=sqlx::query("update message_provenance set provenance='delegated',delegated_by=owner_id where message_id=? and agent_id=? and provenance in ('generated','delegated')")
                .bind(message_id.as_uuid().to_string()).bind(agent_id.to_string()).execute(&self.pool).await.map_err(sql_error)?.rows_affected();
            if changed == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(())
        })
    }

    fn approve_message<'a>(&'a self, actor: UserId, message_id: MessageId) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let changed=sqlx::query("update message_provenance set provenance='human_approved',approved_by=?,approved_at=? where message_id=? and owner_id=? and agent_id in(select agent_id from agent_profiles where provider<>'sproyt-circle-chat')")
                .bind(actor.to_string()).bind(Utc::now()).bind(message_id.as_uuid().to_string()).bind(actor.to_string())
                .execute(&self.pool).await.map_err(sql_error)?.rows_affected();
            if changed == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(())
        })
    }

    fn message_provenance<'a>(
        &'a self,
        message_id: MessageId,
    ) -> AgentFuture<'a, MessageProvenance> {
        Box::pin(async move {
            let row=sqlx::query("select provenance,agent_id,owner_id,approved_by from message_provenance where message_id=?").bind(message_id.as_uuid().to_string()).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
            let parse_user =
                |value: Option<String>| value.map(UserId::new).transpose().map_err(storage);
            let raw: String = row.try_get("provenance").map_err(storage)?;
            Ok(MessageProvenance {
                message_id,
                provenance: ActivityProvenance::parse(&raw)
                    .ok_or_else(|| storage("invalid provenance"))?,
                agent_id: parse_user(row.try_get("agent_id").map_err(storage)?)?,
                owner_id: parse_user(row.try_get("owner_id").map_err(storage)?)?,
                approved_by: parse_user(row.try_get("approved_by").map_err(storage)?)?,
            })
        })
    }
}

fn process_link_from_sqlite(
    row: sqlx::sqlite::SqliteRow,
    channel_id: ChannelId,
    actor: UserId,
) -> Result<ProcessLink, RepositoryError> {
    let id = Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?).map_err(storage)?;
    let heart = row
        .try_get::<Option<String>, _>("heart_instance_id")
        .map_err(storage)?
        .map(|value| Uuid::parse_str(&value))
        .transpose()
        .map_err(storage)?;
    Ok(ProcessLink {
        id: ProcessLinkId::from_uuid(id),
        channel_id,
        heart_instance_id: heart,
        namespace: row.try_get("namespace").map_err(storage)?,
        definition_name: row.try_get("definition_name").map_err(storage)?,
        definition_version: row.try_get("definition_version").map_err(storage)?,
        initiated_by: actor,
        status: row.try_get("status").map_err(storage)?,
    })
}

fn outbox_from_sqlite(row: &sqlx::sqlite::SqliteRow) -> Result<OutboxJob, RepositoryError> {
    let id = Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?).map_err(storage)?;
    let link = Uuid::parse_str(
        &row.try_get::<String, _>("process_link_id")
            .map_err(storage)?,
    )
    .map_err(storage)?;
    let payload: String = row.try_get("payload").map_err(storage)?;
    Ok(OutboxJob {
        id: OutboxId::from_uuid(id),
        process_link_id: ProcessLinkId::from_uuid(link),
        operation: serde_json::from_str(&payload).map_err(storage)?,
        attempts: row.try_get::<i64, _>("attempts").map_err(storage)? as u32,
    })
}

async fn ensure_membership(
    pool: &SqlitePool,
    channel_id: &ChannelId,
    actor: &UserId,
) -> Result<(), RepositoryError> {
    let role: Option<String> = sqlx::query_scalar(
        "select role from channel_memberships where channel_id = ? and user_id = ?",
    )
    .bind(channel_id.to_string())
    .bind(actor.to_string())
    .fetch_optional(pool)
    .await
    .map_err(sql_error)?;
    let role = role.as_deref().and_then(MembershipRole::parse);
    Policy::can_read_channel(role.as_ref())
        .then_some(())
        .ok_or(RepositoryError::PermissionDenied)
}

async fn load_membership(
    pool: &SqlitePool,
    channel_id: ChannelId,
    actor: UserId,
) -> Result<Membership, RepositoryError> {
    let row = sqlx::query("select role, last_read_sequence from channel_memberships where channel_id = ? and user_id = ?")
        .bind(channel_id.to_string())
        .bind(actor.to_string())
        .fetch_optional(pool)
        .await
        .map_err(sql_error)?
        .ok_or(RepositoryError::NotFound)?;
    let role: String = row.try_get("role").map_err(storage)?;
    let sequence: i64 = row.try_get("last_read_sequence").map_err(storage)?;
    Ok(Membership {
        channel_id,
        user_id: actor,
        role: MembershipRole::parse(&role).ok_or_else(|| storage("invalid membership role"))?,
        last_read_sequence: ChannelSequence::try_from(sequence).map_err(storage)?,
    })
}

async fn open_personal_space(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    owner: UserId,
) -> Result<Channel, RepositoryError> {
    let human = sqlx::query_scalar::<_, i64>("select 1 from users where id=? and kind='human'")
        .bind(owner.to_string())
        .fetch_optional(&mut **tx)
        .await
        .map_err(sql_error)?;
    if human.is_none() {
        return Err(RepositoryError::PermissionDenied);
    }
    let existing = sqlx::query("select c.id,c.slug,c.name,c.kind,c.circle_id,c.created_by from personal_spaces p join channels c on c.id=p.channel_id where p.owner_id=?")
        .bind(owner.to_string())
        .fetch_optional(&mut **tx)
        .await
        .map_err(sql_error)?;
    if let Some(row) = existing {
        return channel_from_row(row);
    }
    let channel = crate::domain::personal_channel(owner.clone());
    sqlx::query("insert into channels (id,slug,name,kind,created_by) values (?,?,?,'private',?)")
        .bind(channel.id.to_string())
        .bind(channel.slug.as_str())
        .bind(channel.name.as_str())
        .bind(owner.to_string())
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    sqlx::query("insert into channel_sequences (channel_id) values (?)")
        .bind(channel.id.to_string())
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    // A member can use chat and media and has no delegation rights.
    sqlx::query("insert into channel_memberships (channel_id,user_id,role) values (?,?,'member')")
        .bind(channel.id.to_string())
        .bind(owner.to_string())
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    sqlx::query("insert into personal_spaces (owner_id,channel_id) values (?,?)")
        .bind(owner.to_string())
        .bind(channel.id.to_string())
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    Ok(channel)
}

fn channel_summary(row: sqlx::sqlite::SqliteRow) -> Result<ChannelSummary, RepositoryError> {
    let id: String = row.try_get("id").map_err(storage)?;
    let slug: String = row.try_get("slug").map_err(storage)?;
    let name: String = row.try_get("name").map_err(storage)?;
    let kind: String = row.try_get("kind").map_err(storage)?;
    let role: String = row.try_get("role").map_err(storage)?;
    let circle_id: Option<String> = row.try_get("circle_id").map_err(storage)?;
    let direct_user_id: Option<String> = row.try_get("direct_user_id").map_err(storage)?;
    let is_direct: i64 = row.try_get("is_direct").map_err(storage)?;
    let description: String = row.try_get("description").map_err(storage)?;
    let last_read_sequence: i64 = row.try_get("last_read_sequence").map_err(storage)?;
    let latest_sequence: i64 = row.try_get("latest_sequence").map_err(storage)?;
    Ok(ChannelSummary {
        latest_incoming_root_sequence: Some(
            ChannelSequence::try_from(
                row.try_get::<i64, _>("latest_incoming_root_sequence")
                    .map_err(storage)?,
            )
            .map_err(storage)?,
        ),
        has_unread_thread_replies: row.try_get("has_unread_thread_replies").map_err(storage)?,
        latest_excerpt: row.try_get("latest_excerpt").map_err(storage)?,
        events_enabled: row.try_get::<bool, _>("events_enabled").map_err(storage)?,
        hidden: row.try_get::<i64, _>("hidden").map_err(storage)? != 0,
        direct_activity: None,
        id: ChannelId::new(id).map_err(storage)?,
        slug: ChannelSlug::new(slug).map_err(storage)?,
        name: DisplayName::new(name).map_err(storage)?,
        kind: ChannelKind::parse(&kind).ok_or_else(|| storage("invalid channel kind"))?,
        circle_id: circle_id
            .map(|id| uuid::Uuid::parse_str(&id).map(CircleId::from_uuid))
            .transpose()
            .map_err(storage)?,
        direct_user_id: direct_user_id
            .map(UserId::new)
            .transpose()
            .map_err(storage)?,
        is_direct: is_direct != 0,
        is_personal: row.try_get::<i64, _>("is_personal").map_err(storage)? != 0,
        description,
        role: MembershipRole::parse(&role).ok_or_else(|| storage("invalid membership role"))?,
        last_read_sequence: ChannelSequence::try_from(last_read_sequence).map_err(storage)?,
        latest_sequence: ChannelSequence::try_from(latest_sequence).map_err(storage)?,
    })
}

async fn circle_prat_id(
    connection: &mut sqlx::SqliteConnection,
    circle_id: &str,
    actor: &str,
) -> Result<String, RepositoryError> {
    const LOOKUP: &str =
        "select id from channels where circle_id=? and lower(name)='prat' order by id limit 1";
    if let Some(id) = sqlx::query_scalar(LOOKUP)
        .bind(circle_id)
        .fetch_optional(&mut *connection)
        .await
        .map_err(sql_error)?
    {
        return Ok(id);
    }
    let slug = format!("{}-prat", circle_id.replace('-', ""));
    sqlx::query("insert into channels(id,slug,name,kind,circle_id,created_by) values(?,?,'Prat','private',?,?) on conflict(slug) do nothing")
        .bind(Uuid::new_v4().to_string())
        .bind(slug)
        .bind(circle_id)
        .bind(actor)
        .execute(&mut *connection)
        .await
        .map_err(sql_error)?;
    sqlx::query_scalar(LOOKUP)
        .bind(circle_id)
        .fetch_one(&mut *connection)
        .await
        .map_err(sql_error)
}

fn discoverable_channel_from_row(
    row: sqlx::sqlite::SqliteRow,
) -> Result<DiscoverableChannel, RepositoryError> {
    let description: String = row.try_get("description").map_err(storage)?;
    Ok(DiscoverableChannel {
        channel: channel_from_row(row)?,
        description,
    })
}

#[allow(dead_code)] // Used by compatibility repository methods during the profile rollout.
fn user_from_row(row: sqlx::sqlite::SqliteRow) -> Result<User, RepositoryError> {
    let kind: String = row.try_get("kind").map_err(storage)?;
    Ok(User {
        id: UserId::new(row.try_get::<String, _>("id").map_err(storage)?).map_err(storage)?,
        kind: crate::domain::PrincipalKind::parse(&kind)
            .ok_or_else(|| storage("invalid principal kind"))?,
        display_name: DisplayName::new(row.try_get::<String, _>("display_name").map_err(storage)?)
            .map_err(storage)?,
        handle: row
            .try_get::<Option<String>, _>("handle")
            .map_err(storage)?
            .map(Handle::new)
            .transpose()
            .map_err(storage)?,
        external_provider: row.try_get("external_provider").map_err(storage)?,
        external_subject: row.try_get("external_subject").map_err(storage)?,
        created_at: row.try_get("created_at").map_err(storage)?,
    })
}

async fn emoji_use_rows(
    executor: impl sqlx::SqliteExecutor<'_>,
    actor: &UserId,
) -> Result<Vec<EmojiUse>, RepositoryError> {
    sqlx::query("select emoji,points,used_at from personal_emoji_use where user_id=?")
        .bind(actor.to_string())
        .fetch_all(executor)
        .await
        .map_err(sql_error)?
        .into_iter()
        .map(emoji_use_from_row)
        .collect()
}

fn emoji_use_from_row(row: sqlx::sqlite::SqliteRow) -> Result<EmojiUse, RepositoryError> {
    Ok(EmojiUse {
        emoji: row.try_get("emoji").map_err(storage)?,
        points: row.try_get("points").map_err(storage)?,
        used_at: row.try_get("used_at").map_err(storage)?,
    })
}

fn saved_status_from_row(row: sqlx::sqlite::SqliteRow) -> Result<SavedStatus, RepositoryError> {
    Ok(SavedStatus {
        text: row.try_get("text").map_err(storage)?,
        emoji: row.try_get("emoji").map_err(storage)?,
        save_count: row.try_get("save_count").map_err(storage)?,
        last_used_at: row.try_get("last_used_at").map_err(storage)?,
    })
}

fn user_profile_from_row(row: sqlx::sqlite::SqliteRow) -> Result<UserProfile, RepositoryError> {
    let expires_at: Option<DateTime<Utc>> = row.try_get("status_expires_at").map_err(sql_error)?;
    let expired = expires_at.is_some_and(|expiry| expiry <= Utc::now());
    Ok(UserProfile {
        user: User {
            id: UserId::new(row.try_get::<String, _>("id").map_err(storage)?).map_err(storage)?,
            kind: crate::domain::PrincipalKind::parse(row.try_get("kind").map_err(sql_error)?)
                .ok_or_else(|| RepositoryError::Storage("invalid principal kind".into()))?,
            display_name: DisplayName::new(
                row.try_get::<String, _>("display_name")
                    .map_err(sql_error)?,
            )
            .map_err(storage)?,
            handle: row
                .try_get::<Option<String>, _>("handle")
                .map_err(sql_error)?
                .map(Handle::new)
                .transpose()
                .map_err(storage)?,
            external_provider: row.try_get("external_provider").map_err(sql_error)?,
            external_subject: row.try_get("external_subject").map_err(sql_error)?,
            created_at: row.try_get("created_at").map_err(sql_error)?,
        },
        early_adopter: row.try_get("early_adopter").map_err(sql_error)?,
        status_text: if expired {
            String::new()
        } else {
            row.try_get("status_text").map_err(sql_error)?
        },
        status_emoji: if expired {
            String::new()
        } else {
            row.try_get("status_emoji").map_err(sql_error)?
        },
        status_expires_at: if expired { None } else { expires_at },
    })
}

fn media_from_sqlite(row: &sqlx::sqlite::SqliteRow) -> Result<MediaObject, RepositoryError> {
    Ok(MediaObject {
        id: MediaId::new(row.try_get::<String, _>("id").map_err(storage)?).map_err(storage)?,
        owner_id: UserId::new(row.try_get::<String, _>("owner_id").map_err(storage)?)
            .map_err(storage)?,
        channel_id: ChannelId::new(row.try_get::<String, _>("channel_id").map_err(storage)?)
            .map_err(storage)?,
        original_filename: row.try_get("original_filename").map_err(sql_error)?,
        content_type: row.try_get("content_type").map_err(sql_error)?,
        size_bytes: u64::try_from(row.try_get::<i64, _>("size_bytes").map_err(sql_error)?)
            .map_err(storage)?,
        sha256: row.try_get("sha256").map_err(sql_error)?,
        width: row
            .try_get::<Option<i64>, _>("width")
            .map_err(sql_error)?
            .map(u32::try_from)
            .transpose()
            .map_err(storage)?,
        height: row
            .try_get::<Option<i64>, _>("height")
            .map_err(sql_error)?
            .map(u32::try_from)
            .transpose()
            .map_err(storage)?,
        duration_ms: row
            .try_get::<Option<i64>, _>("duration_ms")
            .map_err(sql_error)?
            .map(u64::try_from)
            .transpose()
            .map_err(storage)?,
        alt_text: row.try_get("alt_text").map_err(sql_error)?,
        analysis_status: row.try_get("analysis_status").map_err(sql_error)?,
        analysis_metadata: serde_json::from_str(
            &row.try_get::<String, _>("analysis_metadata")
                .map_err(sql_error)?,
        )
        .map_err(storage)?,
        created_at: row.try_get("created_at").map_err(sql_error)?,
    })
}

fn channel_from_row(row: sqlx::sqlite::SqliteRow) -> Result<Channel, RepositoryError> {
    let kind: String = row.try_get("kind").map_err(storage)?;
    Ok(Channel {
        id: ChannelId::new(row.try_get::<String, _>("id").map_err(storage)?).map_err(storage)?,
        slug: ChannelSlug::new(row.try_get::<String, _>("slug").map_err(storage)?)
            .map_err(storage)?,
        name: DisplayName::new(row.try_get::<String, _>("name").map_err(storage)?)
            .map_err(storage)?,
        kind: ChannelKind::parse(&kind).ok_or_else(|| storage("invalid channel kind"))?,
        circle_id: row
            .try_get::<Option<String>, _>("circle_id")
            .map_err(storage)?
            .map(|value| Uuid::parse_str(&value).map(CircleId::from_uuid))
            .transpose()
            .map_err(storage)?,
        created_by: UserId::new(row.try_get::<String, _>("created_by").map_err(storage)?)
            .map_err(storage)?,
    })
}

async fn load_sqlite_invitation(
    pool: &SqlitePool,
    actor: &UserId,
    token: &str,
) -> Result<InvitationPreview, RepositoryError> {
    let row = sqlx::query("select i.target_type,i.circle_id,i.channel_id,i.invited_by,i.expires_at,c.name circle_name,ch.name channel_name,u.display_name invited_by_name,r.response,(select count(*) from chat_invitation_responses ar where ar.invitation_id=i.id and ar.response='accepted') accepted_count,(select count(*) from chat_invitation_responses dr where dr.invitation_id=i.id and dr.response='declined') declined_count from chat_invitations i join circles c on c.id=i.circle_id left join channels ch on ch.id=i.channel_id join users u on u.id=i.invited_by left join chat_invitation_responses r on r.invitation_id=i.id and r.user_id=? where i.token_hash=? and i.expires_at>current_timestamp")
        .bind(actor.to_string()).bind(Sha256::digest(token.as_bytes()).to_vec()).fetch_optional(pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
    let circle_id = CircleId::from_uuid(
        Uuid::parse_str(&row.try_get::<String, _>("circle_id").map_err(storage)?)
            .map_err(storage)?,
    );
    let target = if row.try_get::<String, _>("target_type").map_err(storage)? == "circle" {
        InvitationTarget::Circle { circle_id }
    } else {
        InvitationTarget::Channel {
            circle_id,
            channel_id: ChannelId::new(row.try_get::<String, _>("channel_id").map_err(storage)?)
                .map_err(storage)?,
        }
    };
    let response = match row
        .try_get::<Option<String>, _>("response")
        .map_err(storage)?
        .as_deref()
    {
        Some("declined") => Some(InvitationResponse::Declined),
        Some("accepted") => Some(InvitationResponse::Accepted),
        _ => None,
    };
    Ok(InvitationPreview {
        target,
        circle_name: DisplayName::circle_name(
            row.try_get::<String, _>("circle_name").map_err(storage)?,
        )
        .map_err(storage)?,
        channel_name: row
            .try_get::<Option<String>, _>("channel_name")
            .map_err(storage)?
            .map(DisplayName::new)
            .transpose()
            .map_err(storage)?,
        invited_by: UserId::from_uuid(
            Uuid::parse_str(&row.try_get::<String, _>("invited_by").map_err(storage)?)
                .map_err(storage)?,
        ),
        invited_by_name: DisplayName::new(
            row.try_get::<String, _>("invited_by_name")
                .map_err(storage)?,
        )
        .map_err(storage)?,
        expires_at: row.try_get("expires_at").map_err(storage)?,
        response,
        accepted_count: u32::try_from(row.try_get::<i64, _>("accepted_count").map_err(storage)?)
            .map_err(storage)?,
        declined_count: u32::try_from(row.try_get::<i64, _>("declined_count").map_err(storage)?)
            .map_err(storage)?,
    })
}

async fn persist_attachments_sqlite(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    message: &ChatMessage,
) -> Result<(), RepositoryError> {
    for (position, media_id) in media_ids_from_body(&message.body)?.into_iter().enumerate() {
        let inserted = sqlx::query("insert into message_attachments(message_id,media_id,position) select ?,m.id,? from media_objects m where m.id=? and m.owner_id=? and m.channel_id=? and not exists(select 1 from message_attachments a where a.media_id=m.id)")
            .bind(message.id.as_uuid().to_string()).bind(position as i64).bind(media_id.to_string()).bind(message.sender_id.to_string()).bind(message.channel_id.to_string())
            .execute(&mut **transaction).await.map_err(sql_error)?;
        if inserted.rows_affected() != 1 {
            return Err(RepositoryError::PermissionDenied);
        }
    }
    Ok(())
}

async fn persist_mentions_sqlite(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    message: &ChatMessage,
) -> Result<(), RepositoryError> {
    let requested = mention_handles(message.body.as_str());
    if requested.is_empty() {
        return Ok(());
    }
    let rows = sqlx::query(
        "select u.id, u.handle from users u join channel_memberships m on m.user_id=u.id where m.channel_id=? and u.kind='human'",
    )
    .bind(message.channel_id.to_string())
    .fetch_all(&mut **transaction)
    .await
    .map_err(sql_error)?;
    for row in rows {
        let handle: Option<String> = row.try_get("handle").map_err(storage)?;
        if handle.is_some_and(|handle| requested.contains(&mention_handle(&handle))) {
            sqlx::query("insert into message_mentions(message_id, mentioned_user_id) values(?, ?) on conflict(message_id, mentioned_user_id) do nothing")
                .bind(message.id.as_uuid().to_string())
                .bind(row.try_get::<String, _>("id").map_err(storage)?)
                .execute(&mut **transaction)
                .await
                .map_err(sql_error)?;
        }
    }
    Ok(())
}

fn mention_handles(body: &str) -> std::collections::HashSet<String> {
    body.split_whitespace()
        .filter_map(|word| word.strip_prefix('@'))
        .map(mention_handle)
        .filter(|handle| !handle.is_empty())
        .collect()
}

fn mention_handle(value: &str) -> String {
    value
        .chars()
        .filter(|character| character.is_alphanumeric() || matches!(character, '_' | '-' | '.'))
        .flat_map(char::to_lowercase)
        .collect()
}

fn inbox_mention(row: sqlx::sqlite::SqliteRow) -> Result<InboxMention, RepositoryError> {
    let read = row
        .try_get::<Option<DateTime<Utc>>, _>("read_at")
        .map_err(storage)?
        .is_some();
    let channel_name = DisplayName::new(row.try_get::<String, _>("channel_name").map_err(storage)?)
        .map_err(storage)?;
    Ok(InboxMention {
        message: chat_message(row)?,
        channel_name,
        read,
    })
}

fn user_task(row: sqlx::sqlite::SqliteRow) -> Result<UserTask, RepositoryError> {
    Ok(UserTask {
        id: Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?).map_err(storage)?,
        source_message_id: MessageId::from_uuid(
            Uuid::parse_str(
                &row.try_get::<String, _>("source_message_id")
                    .map_err(storage)?,
            )
            .map_err(storage)?,
        ),
        channel_id: ChannelId::new(row.try_get::<String, _>("channel_id").map_err(storage)?)
            .map_err(storage)?,
        channel_name: DisplayName::new(row.try_get::<String, _>("channel_name").map_err(storage)?)
            .map_err(storage)?,
        assignee_id: UserId::new(row.try_get::<String, _>("assignee_id").map_err(storage)?)
            .map_err(storage)?,
        created_by: UserId::new(row.try_get::<String, _>("created_by").map_err(storage)?)
            .map_err(storage)?,
        process_link_id: row
            .try_get::<Option<String>, _>("process_link_id")
            .map_err(storage)?
            .map(|value| Uuid::parse_str(&value))
            .transpose()
            .map_err(storage)?,
        title: row.try_get("title").map_err(storage)?,
        status: row.try_get("status").map_err(storage)?,
        created_at: row.try_get("created_at").map_err(storage)?,
        completed_at: row.try_get("completed_at").map_err(storage)?,
    })
}

async fn validate_thread_parent_sqlite(
    transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    channel_id: ChannelId,
    parent_message_id: Option<MessageId>,
) -> Result<(), RepositoryError> {
    let Some(parent_message_id) = parent_message_id else {
        return Ok(());
    };
    let parent = sqlx::query_as::<_, (Option<String>, Option<DateTime<Utc>>)>(
        "select parent_message_id, deleted_at from messages where id=? and channel_id=?",
    )
    .bind(parent_message_id.as_uuid().to_string())
    .bind(channel_id.to_string())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(sql_error)?
    .ok_or(RepositoryError::NotFound)?;
    if parent.0.is_some() || parent.1.is_some() {
        return Err(RepositoryError::Conflict);
    }
    Ok(())
}

fn chat_message(row: sqlx::sqlite::SqliteRow) -> Result<ChatMessage, RepositoryError> {
    let id: String = row.try_get("id").map_err(storage)?;
    let channel_id: String = row.try_get("channel_id").map_err(storage)?;
    let parent_message_id = row
        .try_get::<Option<String>, _>("parent_message_id")
        .unwrap_or(None)
        .map(|id| uuid::Uuid::parse_str(&id).map(MessageId::from_uuid))
        .transpose()
        .map_err(storage)?;
    let sender_id: String = row.try_get("sender_id").map_err(storage)?;
    let sender_display_name: String = row.try_get("sender_display_name").map_err(storage)?;
    let sequence: i64 = row.try_get("sequence").map_err(storage)?;
    let body: String = row.try_get("body").map_err(storage)?;
    let sent_at: DateTime<Utc> = row.try_get("created_at").map_err(storage)?;
    let edited_at = row.try_get("edited_at").unwrap_or(None);
    let deleted_at = row.try_get("deleted_at").unwrap_or(None);
    let id = uuid::Uuid::parse_str(&id).map_err(storage)?;
    Ok(ChatMessage {
        id: MessageId::from_uuid(id),
        channel_id: ChannelId::new(channel_id).map_err(storage)?,
        parent_message_id,
        sender_id: UserId::new(sender_id).map_err(storage)?,
        sender_display_name: DisplayName::new(sender_display_name).map_err(storage)?,
        body: MessageBody::new(body).map_err(storage)?,
        sequence: ChannelSequence::try_from(sequence).map_err(storage)?,
        sent_at,
        edited_at,
        deleted_at,
    })
}

fn thread_summary_sqlite(
    row: sqlx::sqlite::SqliteRow,
) -> Result<crate::domain::ThreadSummary, RepositoryError> {
    let root: String = row.try_get("parent_message_id").map_err(storage)?;
    let reply_count: i64 = row.try_get("reply_count").map_err(storage)?;
    let unread_count: i64 = row.try_get("unread_count").map_err(storage)?;
    let latest_sequence: i64 = row.try_get("latest_sequence").map_err(storage)?;
    Ok(crate::domain::ThreadSummary {
        root_message_id: MessageId::from_uuid(uuid::Uuid::parse_str(&root).map_err(storage)?),
        reply_count: u32::try_from(reply_count).map_err(storage)?,
        unread_count: u32::try_from(unread_count).map_err(storage)?,
        latest_sequence: ChannelSequence::try_from(latest_sequence).map_err(storage)?,
    })
}

fn persisted_now() -> DateTime<Utc> {
    DateTime::from_timestamp_micros(Utc::now().timestamp_micros())
        .expect("current UTC timestamp is representable")
}

fn circle_with_role(row: sqlx::sqlite::SqliteRow) -> Result<(Circle, CircleRole), RepositoryError> {
    let id = uuid::Uuid::parse_str(&row.try_get::<String, _>("id").map_err(storage)?)
        .map_err(storage)?;
    let created_by =
        UserId::new(row.try_get::<String, _>("created_by").map_err(storage)?).map_err(storage)?;
    let role: String = row.try_get("role").map_err(storage)?;
    Ok((
        Circle {
            id: CircleId::from_uuid(id),
            slug: ChannelSlug::new(row.try_get::<String, _>("slug").map_err(storage)?)
                .map_err(storage)?,
            name: DisplayName::circle_name(row.try_get::<String, _>("name").map_err(storage)?)
                .map_err(storage)?,
            created_by,
            created_at: row.try_get("created_at").map_err(storage)?,
        },
        CircleRole::parse(&role).ok_or_else(|| storage("invalid circle role"))?,
    ))
}

impl IntegrationRepository for SqliteChatRepository {
    fn deliver_alert<'a>(&'a self, alert: IncomingAlert) -> IntegrationFuture<'a, DeliveryResult> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let channel_id =
                integration_channel_sqlite(&mut transaction, &alert.agent_id, alert.credential_id)
                    .await?;
            sqlx::query("insert into incoming_alert_occurrences(agent_id,fingerprint,starts_at,state,updated_at) values(?,?,?,'pending',?) on conflict(agent_id,fingerprint,starts_at) do nothing")
                .bind(alert.agent_id.to_string()).bind(&alert.fingerprint).bind(alert.starts_at).bind(Utc::now())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            let row = sqlx::query("select state,firing_message_id,resolved_message_id from incoming_alert_occurrences where agent_id=? and fingerprint=? and starts_at=?")
                .bind(alert.agent_id.to_string()).bind(&alert.fingerprint).bind(alert.starts_at)
                .fetch_one(&mut *transaction).await.map_err(sql_error)?;
            let state: String = row.try_get("state").map_err(storage)?;
            let existing: Option<String> = match alert.state {
                AlertState::Firing => row.try_get("firing_message_id").map_err(storage)?,
                AlertState::Resolved => row.try_get("resolved_message_id").map_err(storage)?,
            };
            if matches!(alert.state, AlertState::Firing)
                && state == "resolved"
                && existing.is_none()
            {
                sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'integration.alert_ignored','integration',?,?)")
                    .bind(alert.agent_id.to_string()).bind(alert.agent_id.to_string())
                    .bind(serde_json::json!({"status": alert.state.as_str(), "outcome": "already_resolved"}).to_string())
                    .execute(&mut *transaction).await.map_err(sql_error)?;
                transaction.commit().await.map_err(sql_error)?;
                return Ok(DeliveryResult::IgnoredResolved);
            }
            if let Some(message_id) = existing {
                let row = sqlx::query("select id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at from messages where id=?")
                    .bind(message_id).fetch_one(&mut *transaction).await.map_err(sql_error)?;
                let message = chat_message(row)?;
                sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'integration.alert_duplicate','integration',?,?)")
                    .bind(alert.agent_id.to_string()).bind(alert.agent_id.to_string())
                    .bind(serde_json::json!({"status": alert.state.as_str(), "message_id": message.id.as_uuid().to_string()}).to_string())
                    .execute(&mut *transaction).await.map_err(sql_error)?;
                transaction.commit().await.map_err(sql_error)?;
                return Ok(DeliveryResult::Duplicate(message));
            }
            let message = insert_integration_message_sqlite(
                &mut transaction,
                alert.agent_id.clone(),
                channel_id,
                alert.body,
            )
            .await?;
            let (column, next_state) = match alert.state {
                AlertState::Firing => ("firing_message_id", "firing"),
                AlertState::Resolved => ("resolved_message_id", "resolved"),
            };
            let update = format!(
                "update incoming_alert_occurrences set {column}=?,state=?,updated_at=? where agent_id=? and fingerprint=? and starts_at=?"
            );
            sqlx::query(&update)
                .bind(message.id.as_uuid().to_string())
                .bind(next_state)
                .bind(Utc::now())
                .bind(alert.agent_id.to_string())
                .bind(&alert.fingerprint)
                .bind(alert.starts_at)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'integration.alert_delivered','integration',?,?)")
                .bind(alert.agent_id.to_string()).bind(alert.agent_id.to_string())
                .bind(serde_json::json!({"status": alert.state.as_str(), "message_id": message.id.as_uuid().to_string()}).to_string())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(DeliveryResult::Accepted(message))
        })
    }

    fn deliver_report<'a>(
        &'a self,
        report: IncomingReport,
    ) -> IntegrationFuture<'a, DeliveryResult> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let channel_id = integration_channel_sqlite(
                &mut transaction,
                &report.agent_id,
                report.credential_id,
            )
            .await?;
            sqlx::query("insert into incoming_report_deliveries(agent_id,report_id,created_at) values(?,?,?) on conflict(agent_id,report_id) do nothing")
                .bind(report.agent_id.to_string()).bind(&report.report_id).bind(Utc::now())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            let existing: Option<String> = sqlx::query_scalar("select message_id from incoming_report_deliveries where agent_id=? and report_id=?")
                .bind(report.agent_id.to_string()).bind(&report.report_id).fetch_one(&mut *transaction).await.map_err(sql_error)?;
            if let Some(message_id) = existing {
                let row = sqlx::query("select id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at from messages where id=?")
                    .bind(message_id).fetch_one(&mut *transaction).await.map_err(sql_error)?;
                let message = chat_message(row)?;
                sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'integration.report_duplicate','integration',?,?)")
                    .bind(report.agent_id.to_string()).bind(report.agent_id.to_string())
                    .bind(serde_json::json!({"message_id": message.id.as_uuid().to_string()}).to_string())
                    .execute(&mut *transaction).await.map_err(sql_error)?;
                transaction.commit().await.map_err(sql_error)?;
                return Ok(DeliveryResult::Duplicate(message));
            }
            let message = insert_integration_message_sqlite(
                &mut transaction,
                report.agent_id.clone(),
                channel_id,
                report.body,
            )
            .await?;
            sqlx::query("update incoming_report_deliveries set message_id=? where agent_id=? and report_id=?")
                .bind(message.id.as_uuid().to_string()).bind(report.agent_id.to_string()).bind(&report.report_id)
                .execute(&mut *transaction).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values(?,'integration.report_delivered','integration',?,?)")
                .bind(report.agent_id.to_string()).bind(report.agent_id.to_string())
                .bind(serde_json::json!({"message_id": message.id.as_uuid().to_string()}).to_string())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(DeliveryResult::Accepted(message))
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::domain::{MessageLimit, PrincipalKind, User};
    use tokio::sync::Barrier;

    #[tokio::test]
    async fn factory_links_cannot_enter_the_legacy_process_outbox() {
        let repository = SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        let actor = UserId::from_uuid(Uuid::now_v7());
        let channel = Uuid::now_v7();
        let circle = Uuid::now_v7();
        let link = ProcessLinkId::generate();
        sqlx::query("insert into users(id,kind,display_name) values(?,'human','Tester')")
            .bind(actor.to_string())
            .execute(&repository.pool)
            .await
            .unwrap();
        sqlx::query("insert into circles(id,slug,name,created_by) values(?,?,'Factory',?)")
            .bind(circle.to_string())
            .bind(circle.to_string())
            .bind(actor.to_string())
            .execute(&repository.pool)
            .await
            .unwrap();
        sqlx::query("insert into channels(id,slug,name,kind,created_by,circle_id) values(?,?,'Factory','private',?,?)").bind(channel.to_string()).bind(channel.to_string()).bind(actor.to_string()).bind(circle.to_string()).execute(&repository.pool).await.unwrap();
        sqlx::query(
            "insert into channel_memberships(channel_id,user_id,role) values(?,?,'member')",
        )
        .bind(channel.to_string())
        .bind(actor.to_string())
        .execute(&repository.pool)
        .await
        .unwrap();
        sqlx::query("insert into circle_features(circle_id,feature,enabled,updated_by,updated_at) values(?,'heart.event-planning',1,?,current_timestamp)").bind(circle.to_string()).bind(actor.to_string()).execute(&repository.pool).await.unwrap();
        sqlx::query("insert into process_links(id,channel_id,heart_instance_id,namespace,definition_name,definition_version,initiated_by,status,request_id,created_at,updated_at) values(?,?,?,'programvarefabrikk','software-delivery','1.0.0',?,'active','factory-source',current_timestamp,current_timestamp)").bind(link.as_uuid().to_string()).bind(channel.to_string()).bind(Uuid::now_v7().to_string()).bind(actor.to_string()).execute(&repository.pool).await.unwrap();
        let service = crate::process::ProcessService::start(Arc::new(repository.clone()), None);
        assert!(matches!(
            service
                .enqueue_inspection(EnqueueInspection {
                    process_link_id: link,
                    actor: actor.clone(),
                    request_id: "inspect-factory".into()
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        ));
        assert!(matches!(
            service
                .enqueue_correlation(EnqueueCorrelation {
                    process_link_id: link,
                    actor: actor.clone(),
                    request_id: "correlate-factory".into(),
                    payload: serde_json::json!({"answer":"no"})
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        ));
        let count: i64 = sqlx::query_scalar("select count(*) from process_outbox")
            .fetch_one(&repository.pool)
            .await
            .unwrap();
        assert_eq!(count, 0);
        assert_eq!(
            service
                .get_process(actor, link)
                .await
                .unwrap()
                .process
                .status,
            "active"
        );
    }

    #[tokio::test]
    async fn sqlite_failed_user_bootstrap_rolls_back_and_releases_the_connection() {
        let path = std::env::temp_dir().join(format!("sproyt-bootstrap-{}.sqlite", Uuid::now_v7()));
        let url = format!("sqlite://{}", path.to_string_lossy().replace('\\', "/"));
        let options = SqliteConnectOptions::from_str(&url)
            .unwrap()
            .create_if_missing(true)
            .foreign_keys(true)
            .busy_timeout(std::time::Duration::from_millis(250));
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options.clone())
            .await
            .unwrap();
        let repository = SqliteChatRepository {
            pool,
            circle_updates: tokio::sync::broadcast::channel(128).0,
        };
        repository.migrate().await.unwrap();
        // A separate physical connection must observe committed state and
        // obtain the write reservation after the failed bootstrap returns.
        let observer = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await
            .unwrap();
        sqlx::query(
            "create trigger fail_signup before insert on signup_ordinals
             begin select raise(abort,'injected signup failure'); end",
        )
        .execute(&repository.pool)
        .await
        .unwrap();
        let user = User {
            id: UserId::named("failed-bootstrap"),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Failed bootstrap").unwrap(),
            handle: Some(Handle::new("failed-bootstrap").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        };
        assert!(repository.upsert_user(user.clone()).await.is_err());
        let partial: i64 = sqlx::query_scalar("select count(*) from users where id=?")
            .bind(user.id.to_string())
            .fetch_one(&observer)
            .await
            .unwrap();
        assert_eq!(partial, 0, "failed bootstrap committed a partial user");
        let writable = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            sqlx::query(
                "update signup_ordinal_counter set next_ordinal=next_ordinal where singleton=1",
            )
            .execute(&observer),
        )
        .await
        .expect("failed bootstrap retained the write reservation");
        assert!(writable.is_ok(), "next writer failed: {writable:?}");
        sqlx::query("drop trigger fail_signup")
            .execute(&repository.pool)
            .await
            .unwrap();
        repository.upsert_user(user.clone()).await.unwrap();
        assert_eq!(repository.signup_ordinal(user.id).await.unwrap(), Some(1));
        observer.close().await;
        repository.pool.close().await;
        remove_temporary_sqlite_file(&path).await.unwrap();
    }

    #[tokio::test]
    async fn bundled_sqlite_contains_the_wal_page_size_security_fix() {
        let repository = SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap();
        let version: String = sqlx::query_scalar("select sqlite_version()")
            .fetch_one(&repository.pool)
            .await
            .unwrap();
        let parts: Vec<u32> = version
            .split('.')
            .map(|part| part.parse().unwrap())
            .collect();
        assert_eq!(parts.len(), 3, "unexpected SQLite version: {version}");
        assert!(
            (parts[0], parts[1], parts[2]) >= (3, 54, 0),
            "bundled SQLite {version} predates the RUSTSEC-2026-0459 fix"
        );
        repository.pool.close().await;
    }

    async fn remove_temporary_sqlite_file(path: &std::path::Path) -> std::io::Result<()> {
        let mut retries = 0;
        loop {
            match std::fs::remove_file(path) {
                // A closed pool's SQLite worker can briefly retain its Windows
                // file handle. Retry only that sharing violation, for 200 ms.
                Err(error) if cfg!(windows) && error.raw_os_error() == Some(32) && retries < 10 => {
                    retries += 1;
                    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                }
                result => return result,
            }
        }
    }

    #[tokio::test]
    async fn sqlite_portable_export_deadline_releases_a_waiting_writer() {
        use futures_util::{StreamExt, pin_mut};
        use std::time::Duration;
        use tokio::{sync::Semaphore, time::Instant};

        let path = std::env::temp_dir().join(format!("sproyt-export-{}.sqlite", Uuid::now_v7()));
        let url = format!("sqlite://{}", path.to_string_lossy().replace('\\', "/"));
        let repository = SqliteChatRepository::connect(&url).await.unwrap();
        repository.migrate().await.unwrap();
        let owner = UserId::named("export-sqlite-owner");
        sqlx::query("insert into users(id,kind,display_name) values(?,'human','Export owner')")
            .bind(owner.to_string())
            .execute(&repository.pool)
            .await
            .unwrap();

        let permit = Arc::new(Semaphore::new(1)).try_acquire_owned().unwrap();
        let export = repository
            .start_user_export(owner, Instant::now() + Duration::from_secs(1), permit)
            .await
            .unwrap();
        let stream = export.into_stream();
        pin_mut!(stream);
        assert!(
            stream
                .next()
                .await
                .unwrap()
                .unwrap()
                .starts_with(b"{\"format\":")
        );

        let pool = repository.pool.clone();
        let writer = tokio::spawn(async move {
            sqlx::query(
                "insert into users(id,kind,display_name) values(?,'human','Concurrent writer')",
            )
            .bind(UserId::named("export-sqlite-writer").to_string())
            .execute(&pool)
            .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !writer.is_finished(),
            "the rollback-journal reader must still hold its snapshot"
        );
        tokio::time::timeout(Duration::from_secs(3), writer)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(stream.next().await.unwrap().is_err());

        repository.pool.close().await;
        remove_temporary_sqlite_file(&path).await.unwrap();
    }

    #[tokio::test]
    async fn moderator_migration_preserves_memberships_and_does_not_fabricate_join_audits() {
        use sqlx::Executor;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        for migration in MIGRATOR.iter().filter(|m| m.version < 50) {
            pool.execute(migration.sql.as_ref()).await.unwrap();
        }
        let owner = UserId::from_uuid(Uuid::now_v7());
        let member = UserId::from_uuid(Uuid::now_v7());
        let circle = crate::domain::CircleId::from_uuid(Uuid::now_v7());
        for id in [&owner, &member] {
            sqlx::query(
                "insert into users(id,kind,display_name) values(?,'human','Migration member')",
            )
            .bind(id.to_string())
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query("insert into circles(id,slug,name,created_by) values(?,'migration-moderators','Migration moderators',?)").bind(circle.to_string()).bind(owner.to_string()).execute(&pool).await.unwrap();
        for (id, role) in [(&owner, "owner"), (&member, "member")] {
            sqlx::query("insert into circle_memberships(circle_id,user_id,role,joined_at) values(?,?,?,'2026-01-01 12:34:56')").bind(circle.to_string()).bind(id.to_string()).bind(role).execute(&pool).await.unwrap();
        }
        let members = sqlx::query_as::<_, (String, String, String, String)>(
            "select circle_id,user_id,role,joined_at from circle_memberships order by user_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        let joins: i64 = sqlx::query_scalar(
            "select count(*) from audit_events where action='circle.membership_joined'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        pool.execute(include_str!(
            "../../migrations/sqlite/0050_circle_moderators.sql"
        ))
        .await
        .unwrap();
        assert_eq!(
            sqlx::query_as::<_, (String, String, String, String)>(
                "select circle_id,user_id,role,joined_at from circle_memberships order by user_id"
            )
            .fetch_all(&pool)
            .await
            .unwrap(),
            members
        );
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "select count(*) from audit_events where action='circle.membership_joined'"
            )
            .fetch_one(&pool)
            .await
            .unwrap(),
            joins
        );
        assert!(
            sqlx::query("pragma foreign_key_check")
                .fetch_all(&pool)
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            sqlx::query("pragma foreign_key_list(circle_memberships)")
                .fetch_all(&pool)
                .await
                .unwrap()
                .len(),
            2
        );
        assert!(sqlx::query_scalar::<_,String>("select name from sqlite_master where type='index' and name='circle_memberships_user_idx'").fetch_optional(&pool).await.unwrap().is_some());
        let repository = SqliteChatRepository {
            pool: pool.clone(),
            circle_updates: tokio::sync::broadcast::channel(128).0,
        };
        let updated = repository
            .set_circle_member_role(SetCircleMemberRole {
                actor: owner.clone(),
                circle_id: circle.clone(),
                user_id: member.clone(),
                role: CircleRole::Moderator,
            })
            .await
            .unwrap();
        assert_eq!(updated.role, CircleRole::Moderator);
        let audit=sqlx::query_as::<_,(String,String,String)>("select actor_id,target_id,payload from audit_events where action='circle.member_role_changed'").fetch_one(&pool).await.unwrap();
        assert_eq!(audit.0, owner.to_string());
        assert_eq!(audit.1, circle.to_string());
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&audit.2).unwrap(),
            serde_json::json!({"user_id":member,"role":"moderator"})
        );
        let later = UserId::from_uuid(Uuid::now_v7());
        sqlx::query("insert into users(id,kind,display_name) values(?,'human','Later member')")
            .bind(later.to_string())
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("insert into circle_memberships(circle_id,user_id,role) values(?,?,'member')")
            .bind(circle.to_string())
            .bind(later.to_string())
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(
            sqlx::query_scalar::<_, i64>(
                "select count(*) from audit_events where action='circle.membership_joined'"
            )
            .fetch_one(&pool)
            .await
            .unwrap(),
            joins + 1
        );
    }

    #[tokio::test]
    async fn sqlite_expanding_a_direct_conversation_creates_an_empty_group_direct() {
        let repository = SqliteChatRepository::connect("sqlite::memory:?cache=shared")
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        let suffix = Uuid::now_v7().simple().to_string();
        let alice = UserId::named(format!("group-alice-{suffix}"));
        let bob = UserId::named(format!("group-bob-{suffix}"));
        let cara = UserId::named(format!("group-cara-{suffix}"));
        for (id, name) in [
            (alice.clone(), "Alice"),
            (bob.clone(), "Bob"),
            (cara.clone(), "Cara"),
        ] {
            repository
                .upsert_user(User {
                    id,
                    kind: PrincipalKind::Human,
                    display_name: DisplayName::new(name).unwrap(),
                    handle: Some(Handle::from_external(name)),
                    external_provider: None,
                    external_subject: None,
                    created_at: Utc::now(),
                })
                .await
                .unwrap();
        }
        let source = repository
            .open_direct_channel(alice.clone(), bob.clone())
            .await
            .unwrap();
        repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: source.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("private history").unwrap(),
            })
            .await
            .unwrap();
        let group = repository
            .expand_direct_channel(alice.clone(), source.id.clone(), cara.clone())
            .await
            .unwrap();
        let retry = repository
            .expand_direct_channel(alice.clone(), source.id.clone(), cara.clone())
            .await
            .unwrap();
        assert_eq!(
            group.id, retry.id,
            "retries return the same derived conversation"
        );
        assert!(
            repository
                .load_recent_messages(LoadRecentMessages {
                    actor: cara.clone(),
                    channel_id: group.id.clone(),
                    limit: MessageLimit::new(20),
                    after: None,
                    before: None
                })
                .await
                .unwrap()
                .is_empty()
        );
        assert!(matches!(
            repository
                .load_recent_messages(LoadRecentMessages {
                    actor: cara,
                    channel_id: source.id,
                    limit: MessageLimit::new(20),
                    after: None,
                    before: None
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        ));
        let listed = repository.list_channels_for_user(alice).await.unwrap();
        assert!(listed.iter().any(|summary| summary.id == group.id
            && summary.is_direct
            && summary.direct_user_id.is_none()));
    }

    #[tokio::test]
    async fn sqlite_direct_activity_aggregates_history_and_scopes_membership() {
        let repository = SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        let alice = UserId::named("activity-alice");
        let bob = UserId::named("activity-bob");
        let outsider = UserId::named("activity-outsider");
        let agent = UserId::named("activity-agent");
        for (id, kind) in [
            (alice.clone(), PrincipalKind::Human),
            (bob.clone(), PrincipalKind::Human),
            (outsider.clone(), PrincipalKind::Human),
            (agent.clone(), PrincipalKind::Agent),
        ] {
            repository
                .upsert_user(User {
                    id,
                    kind,
                    display_name: DisplayName::new("Activity").unwrap(),
                    handle: None,
                    external_provider: None,
                    external_subject: None,
                    created_at: Utc::now(),
                })
                .await
                .unwrap();
        }
        sqlx::query("insert into agent_profiles(agent_id,owner_id,invited_by,provider,service_identity,purpose,rate_limit_per_minute,created_at) values(?,?,?,'test','activity','test',10,?)")
            .bind(agent.to_string()).bind(alice.to_string()).bind(alice.to_string()).bind(Utc::now()).execute(&repository.pool).await.unwrap();
        let direct = repository
            .open_direct_channel(alice.clone(), bob.clone())
            .await
            .unwrap();
        let group = repository
            .expand_direct_channel(alice.clone(), direct.id.clone(), outsider.clone())
            .await
            .unwrap();
        let hidden = repository
            .open_direct_channel(bob.clone(), outsider.clone())
            .await
            .unwrap();
        for (channel, sender, timestamp, deleted) in [
            (&direct.id, &alice, "2026-09-29T00:00:00+02:00", false),
            (&direct.id, &alice, "2026-09-28T22:00:00Z", false),
            (&direct.id, &bob, "2026-09-28T22:30:00Z", false),
            (&direct.id, &bob, "2026-10-27T00:00:00Z", true),
            (&group.id, &alice, "2026-09-28T00:00:00Z", false),
            (&group.id, &agent, "2026-09-28T00:00:01Z", false),
            (&hidden.id, &bob, "2026-10-27T00:00:00Z", false),
        ] {
            sqlx::query("insert into messages(id,channel_id,sender_id,sender_display_name,sequence,body,created_at,deleted_at) values(?,?,?,'Activity',(select coalesce(max(sequence),0)+1 from messages where channel_id=?),'body',?,?)")
                .bind(Uuid::now_v7().to_string()).bind(channel.to_string()).bind(sender.to_string()).bind(channel.to_string()).bind(timestamp).bind(deleted.then_some(timestamp)).execute(&repository.pool).await.unwrap();
        }
        let channels = repository.list_channels_for_user(alice).await.unwrap();
        assert!(!channels.iter().any(|c| c.id == hidden.id));
        let activity = channels
            .iter()
            .find(|c| c.id == direct.id)
            .unwrap()
            .direct_activity
            .as_ref()
            .unwrap();
        assert_eq!(
            activity.last_message_at.unwrap().to_rfc3339(),
            "2026-09-28T22:30:00+00:00"
        );
        let group_activity = channels
            .iter()
            .find(|c| c.id == group.id)
            .unwrap()
            .direct_activity
            .as_ref()
            .unwrap();
        assert!((activity.score - 2.0 * group_activity.score).abs() < 1e-10);
        assert!(activity.score > 0.0);
        let serialized = serde_json::to_value(&channels).unwrap();
        assert!(
            serialized
                .as_array()
                .unwrap()
                .iter()
                .any(|c| c["direct_activity"]["score"].is_number())
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn sqlite_open_direct_channel_is_idempotent_under_race() {
        let repository = Arc::new(
            SqliteChatRepository::connect("sqlite::memory:?cache=shared")
                .await
                .unwrap(),
        );
        repository.migrate().await.unwrap();
        let suffix = Uuid::now_v7().simple().to_string();
        let alice = UserId::named(format!("dm-race-alice-{suffix}"));
        let bob = UserId::named(format!("dm-race-bob-{suffix}"));
        for (id, display_name) in [(alice.clone(), "Alice"), (bob.clone(), "Bob")] {
            repository
                .upsert_user(User {
                    id,
                    kind: PrincipalKind::Human,
                    display_name: DisplayName::new(display_name).unwrap(),
                    handle: Some(Handle::new(display_name.to_lowercase()).unwrap()),
                    external_provider: None,
                    external_subject: None,
                    created_at: Utc::now(),
                })
                .await
                .unwrap();
        }

        let calls = 8;
        let barrier = Arc::new(Barrier::new(calls));
        let mut tasks = tokio::task::JoinSet::new();
        for request in 0..calls {
            let repository = Arc::clone(&repository);
            let barrier = Arc::clone(&barrier);
            let alice = alice.clone();
            let bob = bob.clone();
            tasks.spawn(async move {
                barrier.wait().await;
                if request % 2 == 0 {
                    repository.open_direct_channel(alice, bob).await
                } else {
                    repository.open_direct_channel(bob, alice).await
                }
            });
        }

        let mut channels = Vec::new();
        while let Some(result) = tasks.join_next().await {
            channels.push(result.unwrap().unwrap());
        }
        assert!(
            channels.iter().all(|channel| channel.id == channels[0].id),
            "concurrent opens must return the same direct channel"
        );
        let conversations: i64 = sqlx::query_scalar(
            "select count(*) from direct_conversations where user_a_id = ? and user_b_id = ?",
        )
        .bind(if alice < bob {
            alice.to_string()
        } else {
            bob.to_string()
        })
        .bind(if alice < bob {
            bob.to_string()
        } else {
            alice.to_string()
        })
        .fetch_one(&repository.pool)
        .await
        .unwrap();
        assert_eq!(conversations, 1);
        let channels: i64 = sqlx::query_scalar(
            "select count(*) from channels where kind = 'private' and circle_id is null and created_by in (?, ?)",
        )
        .bind(alice.to_string())
        .bind(bob.to_string())
        .fetch_one(&repository.pool)
        .await
        .unwrap();
        assert_eq!(channels, 1, "opposite-direction losers must be removed");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn sqlite_signup_ordinals_are_contiguous_under_parallel_first_logins() {
        let repository = Arc::new(
            SqliteChatRepository::connect("sqlite::memory:?cache=shared")
                .await
                .unwrap(),
        );
        repository.migrate().await.unwrap();
        let calls = 8;
        let suffix = Uuid::now_v7().simple().to_string();
        let barrier = Arc::new(Barrier::new(calls));
        let mut tasks = tokio::task::JoinSet::new();
        let mut users = Vec::new();
        for index in 0..calls {
            let repository = Arc::clone(&repository);
            let barrier = Arc::clone(&barrier);
            let user = UserId::named(format!("signup-race-{suffix}-{index}"));
            users.push(user.clone());
            tasks.spawn(async move {
                barrier.wait().await;
                repository
                    .upsert_user(User {
                        id: user,
                        kind: PrincipalKind::Human,
                        display_name: DisplayName::new(format!("Signup {index}")).unwrap(),
                        handle: Some(Handle::new(format!("signup-{index}")).unwrap()),
                        external_provider: None,
                        external_subject: None,
                        created_at: Utc::now(),
                    })
                    .await
            });
        }
        while let Some(result) = tasks.join_next().await {
            result.unwrap().unwrap();
        }
        let mut ordinals = Vec::new();
        for user in &users {
            ordinals.push(
                repository
                    .signup_ordinal(user.clone())
                    .await
                    .unwrap()
                    .unwrap(),
            );
        }
        ordinals.sort_unstable();
        assert_eq!(ordinals, (1..=calls as u64).collect::<Vec<_>>());
        // Repeated login/name update does not consume a slot.
        repository
            .upsert_user(User {
                id: users[0].clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Renamed signup").unwrap(),
                handle: Some(Handle::new("signup-0").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        assert!(
            ordinals.contains(
                &repository
                    .signup_ordinal(users[0].clone())
                    .await
                    .unwrap()
                    .unwrap()
            )
        );
        let next = UserId::named(format!("signup-race-next-{suffix}"));
        repository
            .upsert_user(User {
                id: next.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Next signup").unwrap(),
                handle: Some(Handle::new("next-signup").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        assert_eq!(
            repository.signup_ordinal(next).await.unwrap(),
            Some((calls + 1) as u64)
        );
    }

    #[tokio::test]
    async fn sqlite_passes_shared_repository_contract() {
        let repository = SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        super::super::verify_repository_contract(&repository, "sqlite-shared").await;

        let rows = sqlx::query_as::<_, (String, Option<String>, String, String, String)>(
            "select action, actor_id, target_kind, target_id, payload from audit_events \
             where action in ('agent.created', 'agent.grant_created', \
             'agent.grant_changed', 'agent.grant_revoked', 'agent.revoked', 'process.started', \
             'process.correlation_requested', 'process.inspection_requested', \
             'circle.feature_changed', 'circle.membership_left', 'circle.deleted')",
        )
        .fetch_all(&repository.pool)
        .await
        .unwrap();
        for expected in [
            "agent.created",
            "agent.grant_created",
            "agent.grant_changed",
            "agent.grant_revoked",
            "agent.revoked",
            "process.started",
            "process.correlation_requested",
            "process.inspection_requested",
            "circle.feature_changed",
            "circle.membership_left",
            "circle.deleted",
        ] {
            assert!(
                rows.iter().any(|row| row.0 == expected),
                "missing {expected}"
            );
        }
        for (action, actor_id, target_kind, target_id, payload) in rows {
            assert!(actor_id.is_some(), "{action} has no actor");
            assert!(!target_kind.is_empty(), "{action} has no target kind");
            assert!(!target_id.is_empty(), "{action} has no target id");
            assert_ne!(payload, "{}", "{action} has no cause payload");
        }
        let feature_changes: i64 = sqlx::query_scalar(
            "select count(*) from audit_events where action='circle.feature_changed'",
        )
        .fetch_one(&repository.pool)
        .await
        .unwrap();
        assert_eq!(feature_changes, 2, "feature update was not audited");
        let membership_left = sqlx::query_as::<_, (Option<String>, String, String, String)>(
            "select actor_id,target_kind,target_id,payload from audit_events where action='channel.membership_left'",
        )
        .fetch_all(&repository.pool)
        .await
        .unwrap();
        assert!(!membership_left.is_empty());
        assert!(
            membership_left
                .iter()
                .all(|(actor, kind, target, payload)| {
                    actor.is_some() && kind == "channel" && !target.is_empty() && payload != "{}"
                })
        );
        let process_events = sqlx::query_as::<_, (String, Option<String>)>(
            "select event_type, actor_id from process_events",
        )
        .fetch_all(&repository.pool)
        .await
        .unwrap();
        assert_eq!(
            process_events
                .iter()
                .filter(|event| event.0 == "process.started")
                .count(),
            1,
            "idempotent completion duplicated the start event"
        );
        assert!(
            process_events
                .iter()
                .any(|event| event.0 == "process.correlated")
        );
        assert!(process_events.iter().all(|event| event.1.is_some()));
    }

    #[tokio::test]
    async fn sqlite_saved_status_history_contract_is_atomic_and_survives_reconnect() {
        let path =
            std::env::temp_dir().join(format!("sproyt-statuses-{}.sqlite", uuid::Uuid::now_v7()));
        let url = format!("sqlite://{}", path.to_string_lossy().replace('\\', "/"));
        let repository = SqliteChatRepository::connect(&url).await.unwrap();
        repository.migrate().await.unwrap();
        let owner = UserId::named("persisted-status-owner");
        sqlx::query("insert into users(id,kind,display_name) values(?,'human','Status owner')")
            .bind(owner.to_string())
            .execute(&repository.pool)
            .await
            .unwrap();
        let profile = repository
            .set_user_status(owner.clone(), "Active".into(), "☀️".into(), None)
            .await
            .unwrap();
        let history = repository.saved_statuses(owner.clone()).await.unwrap();
        sqlx::query("create trigger reject_test_status before insert on personal_statuses when new.text='Rejected' begin select raise(abort,'test history failure'); end")
            .execute(&repository.pool).await.unwrap();
        assert!(
            repository
                .set_user_status(owner.clone(), "Rejected".into(), "".into(), None)
                .await
                .is_err()
        );
        assert_eq!(
            repository.list_user_profiles(owner.clone()).await.unwrap()[0],
            profile
        );
        assert_eq!(
            repository.saved_statuses(owner.clone()).await.unwrap(),
            history
        );
        sqlx::query("drop trigger reject_test_status")
            .execute(&repository.pool)
            .await
            .unwrap();
        repository.pool.close().await;
        let reopened = SqliteChatRepository::connect(&url).await.unwrap();
        assert_eq!(
            reopened.saved_statuses(owner.clone()).await.unwrap(),
            history
        );
        sqlx::query("update personal_statuses set save_count=9223372036854775807 where user_id=?")
            .bind(owner.to_string())
            .execute(&reopened.pool)
            .await
            .unwrap();
        reopened
            .set_user_status(owner.clone(), "Active".into(), "☀️".into(), None)
            .await
            .unwrap();
        assert_eq!(
            reopened.saved_statuses(owner.clone()).await.unwrap()[0].save_count,
            i64::MAX
        );
        sqlx::query("delete from users where id=?")
            .bind(owner.to_string())
            .execute(&reopened.pool)
            .await
            .unwrap();
        assert!(reopened.saved_statuses(owner).await.unwrap().is_empty());
        reopened.pool.close().await;
        remove_temporary_sqlite_file(&path).await.unwrap();
    }

    #[tokio::test]
    async fn personal_emojis_survive_repository_reconnect() {
        let path =
            std::env::temp_dir().join(format!("sproyt-emojis-{}.sqlite", uuid::Uuid::now_v7()));
        let url = format!("sqlite://{}", path.to_string_lossy().replace('\\', "/"));
        let repository = SqliteChatRepository::connect(&url).await.unwrap();
        repository.migrate().await.unwrap();
        let owner = UserId::named("persisted-emoji-owner");
        // An unused account avoids unrelated General-membership audit retention.
        sqlx::query("insert into users(id,kind,display_name) values(?,'human','Emoji owner')")
            .bind(owner.to_string())
            .execute(&repository.pool)
            .await
            .unwrap();
        repository
            .save_emoji(owner.clone(), "🧑🏽‍🚀".to_owned(), true)
            .await
            .unwrap();
        repository.pool.close().await;
        let reopened = SqliteChatRepository::connect(&url).await.unwrap();
        assert_eq!(reopened.saved_emojis(owner.clone()).await.unwrap(), ["🧑🏽‍🚀"]);
        // Account removal cascades only this private collection.
        sqlx::query("delete from users where id=?")
            .bind(owner.to_string())
            .execute(&reopened.pool)
            .await
            .unwrap();
        assert!(reopened.saved_emojis(owner).await.unwrap().is_empty());
        reopened.pool.close().await;
        remove_temporary_sqlite_file(&path).await.unwrap();
    }

    #[tokio::test]
    async fn sqlite_reaction_waits_for_another_writer() {
        let path = std::env::temp_dir().join(format!("sproyt-reaction-{}.sqlite", Uuid::now_v7()));
        let url = format!("sqlite://{}", path.to_string_lossy().replace('\\', "/"));
        let repository = SqliteChatRepository::connect(&url).await.unwrap();
        repository.migrate().await.unwrap();
        let alice = UserId::named("reaction-alice");
        repository
            .upsert_user(User {
                id: alice.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Alice").unwrap(),
                handle: Some(Handle::new("reaction-alice").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        let circle = repository
            .create_circle(CreateCircle {
                actor: alice.clone(),
                slug: ChannelSlug::new("reaction-circle").unwrap(),
                name: DisplayName::new("Reactions").unwrap(),
            })
            .await
            .unwrap();
        let channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new("reactions").unwrap(),
                name: DisplayName::new("Reactions").unwrap(),
                kind: ChannelKind::Private,
                circle_id: Some(circle.id),
            })
            .await
            .unwrap();
        let message = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: channel.id,
                parent_message_id: None,
                body: MessageBody::new("react to this").unwrap(),
            })
            .await
            .unwrap();
        // Another request holds the write lock when the reaction arrives.
        let writer = repository.pool.begin_with("begin immediate").await.unwrap();
        let (change, ()) = tokio::join!(
            repository.toggle_message_reaction(alice, message.id, "👍".to_owned()),
            async {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                writer.commit().await.unwrap();
            }
        );
        let change = change.expect("the reaction gave up instead of waiting");
        assert!(change.added && change.count == 1);
        repository.pool.close().await;
        remove_temporary_sqlite_file(&path).await.unwrap();
    }

    #[tokio::test]
    async fn sqlite_repository_persists_and_reads_messages() {
        let repository = SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        let alice = UserId::named("sqlite-alice");
        repository
            .upsert_user(User {
                id: alice.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Alice").unwrap(),
                handle: Some(Handle::new("alice").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        let circle = repository
            .create_circle(CreateCircle {
                actor: alice.clone(),
                slug: ChannelSlug::new("sqlite-circle").unwrap(),
                name: DisplayName::new("SQLite circle").unwrap(),
            })
            .await
            .unwrap();
        let channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new("sqlite").unwrap(),
                name: DisplayName::new("SQLite").unwrap(),
                kind: ChannelKind::Private,
                circle_id: Some(circle.id.clone()),
            })
            .await
            .unwrap();
        repository
            .set_circle_feature(SetCircleFeature {
                circle_id: circle.id,
                actor: alice.clone(),
                feature: "heart.event-planning".to_owned(),
                enabled: true,
            })
            .await
            .unwrap();
        let agent = repository
            .create_agent(CreateAgent {
                actor: alice.clone(),
                owner_id: alice.clone(),
                display_name: "Planner agent".to_owned(),
                provider: "contract-test".to_owned(),
                service_identity: "planner-1".to_owned(),
                purpose: "Help plan events".to_owned(),
                rate_limit_per_minute: 60,
                expires_at: None,
            })
            .await
            .unwrap();
        assert!(repository.authenticate_agent("wrong-token").await.is_err());
        let authenticated = repository
            .authenticate_agent(&agent.credential)
            .await
            .unwrap();
        assert_eq!(authenticated.agent_id, agent.agent_id);
        let grant_id = repository
            .grant_agent(GrantAgent {
                actor: alice.clone(),
                agent_id: agent.agent_id.clone(),
                circle_id: None,
                channel_id: Some(channel.id.clone()),
                scope: AgentScope::ReadHistory,
                expires_at: None,
            })
            .await
            .unwrap();
        assert!(
            repository
                .has_scope(
                    agent.agent_id.clone(),
                    None,
                    Some(channel.id.clone()),
                    AgentScope::ReadHistory
                )
                .await
                .unwrap()
        );
        repository
            .revoke_grant(alice.clone(), grant_id)
            .await
            .unwrap();
        assert!(
            !repository
                .has_scope(
                    agent.agent_id,
                    None,
                    Some(channel.id.clone()),
                    AgentScope::ReadHistory
                )
                .await
                .unwrap()
        );
        let message = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("durable").unwrap(),
            })
            .await
            .unwrap();
        let loaded = repository
            .load_recent_messages(LoadRecentMessages {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                limit: crate::domain::MessageLimit::DEFAULT,
                after: None,
                before: None,
            })
            .await
            .unwrap();
        assert_eq!(loaded, vec![message]);

        let first = repository
            .append_message_idempotent(
                SendMessage {
                    actor: UserId::named("sqlite-alice"),
                    channel_id: channel.id.clone(),
                    parent_message_id: None,
                    body: MessageBody::new("once").unwrap(),
                },
                "request-1".to_owned(),
            )
            .await
            .unwrap();
        let repeated = repository
            .append_message_idempotent(
                SendMessage {
                    actor: UserId::named("sqlite-alice"),
                    channel_id: channel.id.clone(),
                    parent_message_id: None,
                    body: MessageBody::new("once").unwrap(),
                },
                "request-1".to_owned(),
            )
            .await
            .unwrap();
        assert_eq!(first, repeated);
        let mismatch = repository
            .append_message_idempotent(
                SendMessage {
                    actor: UserId::named("sqlite-alice"),
                    channel_id: channel.id.clone(),
                    parent_message_id: None,
                    body: MessageBody::new("twice").unwrap(),
                },
                "request-1".to_owned(),
            )
            .await;
        assert_eq!(mismatch, Err(RepositoryError::Conflict));

        let media = repository
            .store_media(
                MediaUpload {
                    actor: alice.clone(),
                    channel_id: channel.id.clone(),
                    filename: "photo.png".into(),
                    content_type: "image/png".into(),
                    content: b"\x89PNG\r\n\x1a\nmedia".to_vec(),
                    dimensions: None,
                    preview: Some(MediaVariant {
                        content_type: "image/jpeg".into(),
                        width: 720,
                        height: 360,
                        content: b"preview".to_vec(),
                    }),
                },
                "checksum".into(),
            )
            .await
            .unwrap();
        let preview = repository
            .load_media_preview(alice.clone(), media.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(preview.width, 720);
        assert_eq!(preview.content, b"preview");
        let media_body = MessageBody::new(format!(
            "Bilete\n[[media:{}|image/png|photo.png]]",
            media.id
        ))
        .unwrap();
        repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: media_body.clone(),
            })
            .await
            .unwrap();
        let reused = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: media_body,
            })
            .await;
        assert_eq!(reused, Err(RepositoryError::PermissionDenied));

        repository
            .configure_process_binding(crate::process::ConfigureProcessBinding {
                channel_id: channel.id.clone(),
                actor: alice.clone(),
                process_key: "event-plan".into(),
                namespace: "sproyt".into(),
                definition_name: "event-plan".into(),
                definition_version: "1".into(),
                enabled: true,
            })
            .await
            .unwrap();
        let process = repository
            .enqueue_start(EnqueueProcessStart {
                channel_id: channel.id.clone(),
                actor: alice.clone(),
                request_id: "process-request-1".to_owned(),
                namespace: "sproyt".to_owned(),
                definition_name: "event-plan".to_owned(),
                definition_version: Some("1".to_owned()),
                metadata: serde_json::json!({"title": "Dinner"}),
            })
            .await
            .unwrap();
        let repeated_process = repository
            .enqueue_start(EnqueueProcessStart {
                channel_id: channel.id.clone(),
                actor: alice.clone(),
                request_id: "process-request-1".to_owned(),
                namespace: "sproyt".to_owned(),
                definition_name: "ignored-on-replay".to_owned(),
                definition_version: None,
                metadata: serde_json::Value::Null,
            })
            .await
            .unwrap();
        assert_eq!(process.id, repeated_process.id);
        let job = repository
            .lease_next(std::time::Duration::from_secs(30))
            .await
            .unwrap()
            .unwrap();
        let instance_id = Uuid::now_v7();
        repository
            .complete_start(job, StartedProcess { instance_id })
            .await
            .unwrap();
        let completed: (String, i64) = sqlx::query_as(
            "select status, (select count(*) from process_events where process_link_id = ?) from process_links where id = ?",
        )
        .bind(process.id.as_uuid().to_string())
        .bind(process.id.as_uuid().to_string())
        .fetch_one(&repository.pool)
        .await
        .unwrap();
        assert_eq!(completed, ("active".to_owned(), 1));

        let bob = UserId::named("sqlite-bob");
        repository
            .upsert_user(User {
                id: bob.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Bob").unwrap(),
                handle: Some(Handle::new("bob").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        let circle = repository
            .create_circle(CreateCircle {
                actor: UserId::named("sqlite-alice"),
                slug: ChannelSlug::new("sqlite-friends").unwrap(),
                name: DisplayName::new("SQLite Friends").unwrap(),
            })
            .await
            .unwrap();
        repository
            .set_circle_feature(SetCircleFeature {
                circle_id: circle.id.clone(),
                actor: alice.clone(),
                feature: "heart.event-planning".to_owned(),
                enabled: true,
            })
            .await
            .unwrap();
        let pilot_channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new("event-pilot").unwrap(),
                name: DisplayName::new("Event pilot").unwrap(),
                kind: ChannelKind::Private,
                circle_id: Some(circle.id.clone()),
            })
            .await
            .unwrap();
        repository
            .configure_process_binding(crate::process::ConfigureProcessBinding {
                channel_id: pilot_channel.id.clone(),
                actor: alice.clone(),
                process_key: "sproyt-event-planning".into(),
                namespace: "sproyt".into(),
                definition_name: "sproyt-event-planning".into(),
                definition_version: "1.0.0".into(),
                enabled: true,
            })
            .await
            .unwrap();
        let pilot_link = repository
            .enqueue_start(EnqueueProcessStart {
                channel_id: pilot_channel.id,
                actor: alice.clone(),
                request_id: "pilot-start".to_owned(),
                namespace: "sproyt".to_owned(),
                definition_name: "sproyt-event-planning".to_owned(),
                definition_version: Some("1.0.0".to_owned()),
                metadata: serde_json::json!({"title": "Dinner"}),
            })
            .await
            .unwrap();
        let first_correlation = repository
            .enqueue_correlation(EnqueueCorrelation {
                process_link_id: pilot_link.id,
                actor: alice.clone(),
                request_id: "pilot-answer".to_owned(),
                payload: serde_json::json!({"decision": "yes"}),
            })
            .await
            .unwrap();
        let repeated_correlation = repository
            .enqueue_correlation(EnqueueCorrelation {
                process_link_id: pilot_link.id,
                actor: alice.clone(),
                request_id: "pilot-answer".to_owned(),
                payload: serde_json::json!({"decision": "no"}),
            })
            .await
            .unwrap();
        assert_eq!(first_correlation, repeated_correlation);
        let invitation = repository
            .create_circle_invitation(CreateCircleInvitation {
                actor: UserId::named("sqlite-alice"),
                circle_id: circle.id.clone(),
            })
            .await
            .unwrap();
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: bob.clone(),
                token: invitation.token.clone(),
            })
            .await
            .unwrap();
        let reused = repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: bob,
                token: invitation.token,
            })
            .await;
        assert_eq!(reused, Err(RepositoryError::NotFound));
        let audit_count: i64 = sqlx::query_scalar("select count(*) from audit_events")
            .fetch_one(&repository.pool)
            .await
            .unwrap();
        assert!(audit_count >= 6);
    }

    #[tokio::test]
    async fn mentions_and_tasks_are_durable_and_scoped_to_the_recipient() {
        let repository = SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        let alice = UserId::named("mention-alice");
        let bob = UserId::named("mention-bob");
        for (id, name) in [(alice.clone(), "Alice"), (bob.clone(), "Bob Builder")] {
            repository
                .upsert_user(User {
                    id,
                    kind: PrincipalKind::Human,
                    display_name: DisplayName::new(name).unwrap(),
                    handle: Some(Handle::from_external(name)),
                    external_provider: None,
                    external_subject: None,
                    created_at: Utc::now(),
                })
                .await
                .unwrap();
        }
        let general = repository
            .list_channels_for_user(alice.clone())
            .await
            .unwrap()
            .into_iter()
            .find(|channel| channel.slug.as_str() == "general")
            .unwrap();
        let root = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: general.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("Kan nokon ordne dette?").unwrap(),
            })
            .await
            .unwrap();
        let message = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: general.id,
                parent_message_id: Some(root.id),
                body: MessageBody::new("@BobBuilder kan du ordne dette?").unwrap(),
            })
            .await
            .unwrap();

        assert!(
            repository
                .list_mentions(alice.clone())
                .await
                .unwrap()
                .is_empty()
        );
        let mentions = repository.list_mentions(bob.clone()).await.unwrap();
        assert_eq!(mentions.len(), 1);
        assert_eq!(mentions[0].message, message);
        assert_eq!(mentions[0].message.parent_message_id, Some(root.id));
        assert!(!mentions[0].read);

        let task = repository
            .create_task(
                bob.clone(),
                message.id,
                bob.clone(),
                "Ordne dette".to_owned(),
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            repository.list_tasks(bob.clone()).await.unwrap(),
            vec![task.clone()]
        );
        assert!(repository.list_tasks(alice).await.unwrap().is_empty());
        let completed = repository.set_task_done(bob, task.id, true).await.unwrap();
        assert_eq!(completed.status, "done");
        assert!(completed.completed_at.is_some());
    }

    #[tokio::test]
    async fn chat_invitations_are_previewable_reversible_and_scope_channel_access() {
        let repository = SqliteChatRepository::connect("sqlite::memory:")
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        let owner = UserId::named("invite-owner");
        let member = UserId::named("invite-member");
        let outsider = UserId::named("invite-outsider");
        for (id, name) in [
            (owner.clone(), "Owner"),
            (member.clone(), "Member"),
            (outsider.clone(), "Outsider"),
        ] {
            repository
                .upsert_user(User {
                    id,
                    kind: PrincipalKind::Human,
                    display_name: DisplayName::new(name).unwrap(),
                    handle: Some(Handle::from_external(name)),
                    external_provider: None,
                    external_subject: None,
                    created_at: Utc::now(),
                })
                .await
                .unwrap();
        }
        let circle = repository
            .create_circle(CreateCircle {
                actor: owner.clone(),
                slug: ChannelSlug::new("invite-circle").unwrap(),
                name: DisplayName::new("Invite circle").unwrap(),
            })
            .await
            .unwrap();
        let issued = repository
            .create_chat_invitation(CreateChatInvitation {
                actor: owner.clone(),
                target: InvitationTarget::Circle {
                    circle_id: circle.id.clone(),
                },
            })
            .await
            .unwrap();
        let preview = repository
            .inspect_chat_invitation(InvitationTokenCommand {
                actor: member.clone(),
                token: issued.token.clone(),
            })
            .await
            .unwrap();
        assert_eq!(preview.circle_name.as_str(), "Invite circle");
        assert_eq!(preview.response, None);
        assert_eq!(preview.invited_by, owner);
        assert_eq!(preview.accepted_count, 0);
        assert_eq!(preview.declined_count, 0);
        assert_eq!(
            repository
                .accept_chat_invitation(InvitationTokenCommand {
                    actor: owner.clone(),
                    token: issued.token.clone(),
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        );
        let declined = repository
            .decline_chat_invitation(InvitationTokenCommand {
                actor: member.clone(),
                token: issued.token.clone(),
            })
            .await
            .unwrap();
        assert_eq!(declined.response, Some(InvitationResponse::Declined));
        assert_eq!(declined.declined_count, 1);
        let accepted = repository
            .accept_chat_invitation(InvitationTokenCommand {
                actor: member.clone(),
                token: issued.token.clone(),
            })
            .await
            .unwrap();
        assert_eq!(accepted.channel.name.as_str(), "Prat");
        let owner_view = repository
            .inspect_chat_invitation(InvitationTokenCommand {
                actor: owner.clone(),
                token: issued.token,
            })
            .await
            .unwrap();
        assert_eq!(owner_view.response, None);
        assert_eq!(owner_view.accepted_count, 1);
        assert_eq!(owner_view.declined_count, 0);
        assert!(
            repository
                .list_channels_for_user(member.clone())
                .await
                .unwrap()
                .iter()
                .any(|channel| channel.id == accepted.channel.id)
        );

        let private = repository
            .create_channel(CreateChannel {
                actor: owner.clone(),
                slug: ChannelSlug::new("invite-private").unwrap(),
                name: DisplayName::new("Hemmeleg").unwrap(),
                kind: ChannelKind::Private,
                circle_id: Some(circle.id.clone()),
            })
            .await
            .unwrap();
        let channel_invite = repository
            .create_chat_invitation(CreateChatInvitation {
                actor: owner,
                target: InvitationTarget::Channel {
                    circle_id: circle.id,
                    channel_id: private.id.clone(),
                },
            })
            .await
            .unwrap();
        assert_eq!(
            repository
                .accept_chat_invitation(InvitationTokenCommand {
                    actor: outsider,
                    token: channel_invite.token.clone()
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        );
        let joined = repository
            .accept_chat_invitation(InvitationTokenCommand {
                actor: member,
                token: channel_invite.token,
            })
            .await
            .unwrap();
        assert_eq!(joined.channel.id, private.id);
    }
}
