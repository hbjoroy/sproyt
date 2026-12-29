use std::collections::HashSet;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use chrono::Duration;
use chrono::Utc;
use sha2::{Digest, Sha256};
use sqlx::{
    Acquire, PgPool, Row,
    postgres::{PgListener, PgPoolOptions, PgRow},
};
use tokio::sync::broadcast;
use uuid::Uuid;

use crate::agent::{
    ActivityProvenance, AgentFuture, AgentPrincipal, AgentRepository, AgentScope, CreateAgent,
    CreatedAgent, GrantAgent, MessageProvenance, RotatedCredential,
};
use crate::domain::{
    AcceptCircleInvitation, AcceptEnrollmentInvitation, AcceptedChatInvitation,
    ActivateEnrollmentInvitation, AddChannelMember, Channel, ChannelId, ChannelKind, ChannelRef,
    ChannelSequence, ChannelSlug, ChannelSummary, ChatEvent, ChatMessage, ChatRepository, Circle,
    CircleId, CircleInvitation, CircleMembership, CircleRole, CreateChannel, CreateChatInvitation,
    CreateCircle, CreateCircleInvitation, DeleteCircle, DeleteMessage, DiscoverableChannel,
    DisplayName, EditMessage, EmojiUse, EnrollmentInvitation, EnrollmentInvitationState, Handle,
    InboxMention, InvitationId, InvitationPreview, InvitationResponse, InvitationTarget,
    InvitationTokenCommand, IssuedChatInvitation, IssuedEnrollmentInvitation, IssuedInvitation,
    JoinChannel, LeaveChannel, LoadRecentMessages, MarkRead, MediaId, MediaObject, MediaUpload,
    MediaVariant, Membership, MembershipRole, MessageBody, MessageId, Policy,
    PrepareEnrollmentInvitation, PresenceLease, RenameCircle, RepositoryError, RepositoryFuture,
    SavedStatus, SendMessage, SetCircleMemberRole, UpdateChannelDescription, User, UserId,
    UserProfile, UserTask, enrollment_email_hash, enrollment_token_hash, generate_enrollment_token,
};
use crate::integration::{
    AlertState, DeliveryResult, GRAFANA_PROVIDER, IncomingAlert, IncomingReport, IntegrationFuture,
    IntegrationRepository,
};
use crate::notification::enqueue_message_postgres;
use crate::process::{
    EnqueueCorrelation, EnqueueInspection, EnqueueProcessStart, OutboxId, OutboxJob,
    OutboxOperation, ProcessError, ProcessEvent, ProcessLink, ProcessLinkId, ProcessRepository,
    ProcessRepositoryFuture, ProcessView, SetCircleFeature, StartProcess, StartedProcess,
};

use super::{media_ids_from_body, sql_error, storage};
use crate::operations::capacity::{PoolOperation, acquire};

async fn integration_channel_postgres(
    executor: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    agent_id: &UserId,
    credential_id: Uuid,
) -> Result<ChannelId, RepositoryError> {
    let now = Utc::now();
    let rows = sqlx::query_scalar::<_, Uuid>(
        "select g.channel_id from agent_profiles p join agent_grants g on g.agent_id=p.agent_id \
         where p.agent_id=$1 and p.provider=$2 and p.revoked_at is null \
         and (p.expires_at is null or p.expires_at>$3) and g.scope='send_messages' \
         and g.channel_id is not null and g.circle_id is null and g.revoked_at is null \
         and (g.expires_at is null or g.expires_at>$3) and exists \
         (select 1 from channel_memberships m where m.channel_id=g.channel_id and m.user_id=p.agent_id) \
         and not exists(select 1 from agent_grants extra where extra.agent_id=p.agent_id \
         and extra.id<>g.id and extra.revoked_at is null and (extra.expires_at is null or extra.expires_at>$3)) \
         and exists(select 1 from agent_credentials c where c.id=$4 \
         and c.agent_id=p.agent_id and c.revoked_at is null and c.expires_at>$3) limit 2",
    )
    .bind(*agent_id.as_uuid())
    .bind(GRAFANA_PROVIDER)
    .bind(now)
    .bind(credential_id)
    .fetch_all(&mut **executor)
    .await
    .map_err(sql_error)?;
    match rows.as_slice() {
        [channel_id] => Ok(ChannelId::from_uuid(*channel_id)),
        _ => Err(RepositoryError::PermissionDenied),
    }
}

async fn insert_integration_message_postgres(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    agent_id: UserId,
    channel_id: ChannelId,
    body: MessageBody,
) -> Result<ChatMessage, RepositoryError> {
    let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence=next_sequence+1 where channel_id=$1 returning next_sequence-1")
        .bind(*channel_id.as_uuid()).fetch_optional(&mut **transaction).await.map_err(sql_error)?
        .ok_or(RepositoryError::NotFound)?;
    let sender_display_name = DisplayName::new(
        sqlx::query_scalar::<_, String>("select display_name from users where id=$1")
            .bind(*agent_id.as_uuid())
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
    sqlx::query("insert into messages(id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at) values($1,$2,null,$3,$4,$5,$6,$7)")
        .bind(*message.id.as_uuid()).bind(*message.channel_id.as_uuid()).bind(*message.sender_id.as_uuid())
        .bind(message.sender_display_name.as_str()).bind(sequence).bind(message.body.as_str()).bind(message.sent_at)
        .execute(&mut **transaction).await.map_err(sql_error)?;
    enqueue_message_postgres(transaction, &message).await?;
    Ok(message)
}

static MIGRATOR: sqlx::migrate::Migrator = sqlx::migrate!("./migrations/postgres");

// The first production build of 0081 embedded CRLF. Preserve its exact ledger
// entry and let SQLx verify every script, including the reconstructed 0081.
const FEEDBACK_81_CRLF: &str = "5526afe8feaf070f6c90bbb57ffe7d95f7fc121a68ddb54308f2731d243b1bcce8d39a00dbf2c96a75f716eb141898eb";

async fn run_migrations(pool: &PgPool) -> Result<(), RepositoryError> {
    let mut connection = pool.acquire().await.map_err(sql_error)?;
    let ledger_exists: bool =
        sqlx::query_scalar("select to_regclass('_sqlx_migrations') is not null")
            .fetch_one(&mut *connection)
            .await
            .map_err(sql_error)?;
    let checksum: Option<String> = if ledger_exists {
        sqlx::query_scalar(
            "select encode(checksum,'hex') from _sqlx_migrations where version=81 and success",
        )
        .fetch_optional(&mut *connection)
        .await
        .map_err(sql_error)?
    } else {
        None
    };
    if checksum.as_deref() != Some(FEEDBACK_81_CRLF) {
        return MIGRATOR.run_direct(&mut *connection).await.map_err(storage);
    }

    let mut compatible = sqlx::migrate!("./migrations/postgres");
    let old = compatible
        .migrations
        .to_mut()
        .iter_mut()
        .find(|m| m.version == 81)
        .ok_or_else(|| storage("missing historical migration 0081"))?;
    let crlf = old.sql.replace("\r\n", "\n").replace('\n', "\r\n");
    *old = sqlx::migrate::Migration::new(
        old.version,
        old.description.clone(),
        old.migration_type,
        crlf.into(),
        old.no_tx,
    );
    compatible
        .run_direct(&mut *connection)
        .await
        .map_err(storage)
}

pub(super) async fn migrate(url: &str) -> Result<(), RepositoryError> {
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect(url)
        .await
        .map_err(sql_error)?;
    let result = run_migrations(&pool).await;
    pool.close().await;
    result
}

#[derive(Clone)]
pub struct PostgresChatRepository {
    pool: PgPool,
    messages: broadcast::Sender<MessageId>,
    presence: broadcast::Sender<ChatEvent>,
    reactions: broadcast::Sender<ChatEvent>,
    message_updates: broadcast::Sender<ChatEvent>,
    channel_updates: broadcast::Sender<ChatEvent>,
    circle_updates: broadcast::Sender<()>,
}

impl PostgresChatRepository {
    #[cfg(test)]
    pub(crate) fn media_store_for_test(
        &self,
        limits: crate::media_store::UploadLimits,
    ) -> crate::media_store::MediaStore {
        crate::media_store::MediaStore::test_postgres(self.pool.clone(), limits)
    }
    #[cfg(test)]
    pub async fn connect(url: &str) -> Result<Self, RepositoryError> {
        let pool = PgPool::connect(url).await.map_err(sql_error)?;
        Self::connect_with_pool(url, pool).await
    }

    pub async fn connect_with_pool(url: &str, pool: PgPool) -> Result<Self, RepositoryError> {
        let mut listener = PgListener::connect(url).await.map_err(sql_error)?;
        listener
            .listen("sproyt_messages")
            .await
            .map_err(sql_error)?;
        listener
            .listen("sproyt_presence")
            .await
            .map_err(sql_error)?;
        listener
            .listen("sproyt_reactions")
            .await
            .map_err(sql_error)?;
        listener
            .listen("sproyt_message_updates")
            .await
            .map_err(sql_error)?;
        listener
            .listen("sproyt_channel_updates")
            .await
            .map_err(sql_error)?;
        let (messages, _) = broadcast::channel(1024);
        let (presence, _) = broadcast::channel(1024);
        let (reactions, _) = broadcast::channel(1024);
        let (message_updates, _) = broadcast::channel(1024);
        listener
            .listen("sproyt_circle_updates")
            .await
            .map_err(sql_error)?;
        let (circle_updates, _) = broadcast::channel(128);
        let circle_publisher = circle_updates.clone();
        let (channel_updates, _) = broadcast::channel(1024);
        let message_publisher = messages.clone();
        let presence_publisher = presence.clone();
        let reaction_publisher = reactions.clone();
        let update_publisher = message_updates.clone();
        let channel_publisher = channel_updates.clone();
        let listener_url = url.to_owned();
        tokio::spawn(async move {
            loop {
                match listener.recv().await {
                    Ok(notification) if notification.channel() == "sproyt_messages" => {
                        match uuid::Uuid::parse_str(notification.payload()) {
                            Ok(id) => {
                                let _ = message_publisher.send(MessageId::from_uuid(id));
                            }
                            Err(_) => tracing::warn!(
                                error_kind = "invalid_uuid",
                                "ignored invalid sproyt_messages notification"
                            ),
                        }
                    }
                    Ok(notification) if notification.channel() == "sproyt_presence" => {
                        match serde_json::from_str::<ChatEvent>(notification.payload()) {
                            Ok(event @ ChatEvent::ParticipantJoined { .. })
                            | Ok(event @ ChatEvent::ParticipantTyping { .. })
                            | Ok(event @ ChatEvent::ParticipantLeft { .. }) => {
                                let _ = presence_publisher.send(event);
                            }
                            _ => tracing::warn!(
                                error_kind = "invalid_presence",
                                "ignored invalid sproyt_presence notification"
                            ),
                        }
                    }
                    Ok(notification) if notification.channel() == "sproyt_reactions" => {
                        match serde_json::from_str::<ChatEvent>(notification.payload()) {
                            Ok(event @ ChatEvent::MessageReactionChanged { .. }) => {
                                let _ = reaction_publisher.send(event);
                            }
                            _ => tracing::warn!(
                                error_kind = "invalid_reaction",
                                "ignored invalid sproyt_reactions notification"
                            ),
                        }
                    }
                    Ok(notification) if notification.channel() == "sproyt_message_updates" => {
                        match serde_json::from_str::<ChatEvent>(notification.payload()) {
                            Ok(
                                event @ (ChatEvent::MessageEdited { .. }
                                | ChatEvent::MessageDeleted { .. }),
                            ) => {
                                let _ = update_publisher.send(event);
                            }
                            _ => tracing::warn!(
                                error_kind = "invalid_message_update",
                                "ignored invalid sproyt_message_updates notification"
                            ),
                        }
                    }
                    Ok(notification) if notification.channel() == "sproyt_circle_updates" => {
                        let _ = circle_publisher.send(());
                    }
                    Ok(notification) if notification.channel() == "sproyt_channel_updates" => {
                        match serde_json::from_str::<ChatEvent>(notification.payload()) {
                            Ok(
                                event @ ChatEvent::ChannelCreated {
                                    source_channel_id: Some(_),
                                    ..
                                },
                            ) => {
                                let _ = channel_publisher.send(event);
                            }
                            _ => tracing::warn!(
                                error_kind = "invalid_channel_update",
                                "ignored invalid sproyt_channel_updates notification"
                            ),
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        tracing::warn!(
                            error = %error,
                            error_kind = "database_listener",
                            "PostgreSQL realtime listener disconnected; reconnecting"
                        );
                        loop {
                            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                            match PgListener::connect(&listener_url).await {
                                Ok(mut replacement) => {
                                    let messages_ready =
                                        replacement.listen("sproyt_messages").await;
                                    let presence_ready =
                                        replacement.listen("sproyt_presence").await;
                                    let reactions_ready =
                                        replacement.listen("sproyt_reactions").await;
                                    let updates_ready =
                                        replacement.listen("sproyt_message_updates").await;
                                    let channels_ready =
                                        replacement.listen("sproyt_channel_updates").await;
                                    let circles_ready =
                                        replacement.listen("sproyt_circle_updates").await;
                                    if circles_ready.is_ok()
                                        && messages_ready.is_ok()
                                        && presence_ready.is_ok()
                                        && reactions_ready.is_ok()
                                        && updates_ready.is_ok()
                                        && channels_ready.is_ok()
                                    {
                                        listener = replacement;
                                        tracing::info!(
                                            error_kind = "database_listener_recovered",
                                            "PostgreSQL realtime listener reconnected"
                                        );
                                        break;
                                    }
                                }
                                Err(error) => tracing::warn!(
                                    error = %error,
                                    error_kind = "database_listener_reconnect",
                                    "PostgreSQL realtime listener reconnect failed"
                                ),
                            }
                        }
                    }
                }
            }
        });
        Ok(Self {
            pool,
            messages,
            presence,
            reactions,
            message_updates,
            channel_updates,
            circle_updates,
        })
    }

    #[cfg(test)]
    pub async fn migrate(&self) -> Result<(), RepositoryError> {
        run_migrations(&self.pool).await
    }
}

use crate::{account_data::AccountExportRepository, domain::ProfileRepository};

impl ProfileRepository for PostgresChatRepository {
    fn upsert_user(&self, user: User) -> RepositoryFuture<'_, User> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let mut user = user;
            let source: Option<String> =
                sqlx::query_scalar("select handle_source from users where id=$1")
                    .bind(*user.id.as_uuid())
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
                    let occupied: Option<Uuid> = sqlx::query_scalar(
                        "select id from users where lower(handle)=lower($1) and id <> $2",
                    )
                    .bind(&candidate)
                    .bind(*user.id.as_uuid())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                    if occupied.is_none() {
                        user.handle = Some(Handle::new(candidate).map_err(storage)?);
                        break;
                    }
                }
            }
            sqlx::query("insert into users (id, kind, display_name, handle, handle_source, external_provider, external_subject, created_at) values ($1, $2, $3, $4, case when $4 is null then null when $8 then 'oidc' else 'legacy' end, $5, $6, $7) on conflict(id) do update set kind = excluded.kind, external_provider = excluded.external_provider, external_subject = excluded.external_subject, handle = case when users.handle_source = 'legacy' and excluded.handle is not null and $8 then excluded.handle else users.handle end, handle_source = case when users.handle_source = 'legacy' and excluded.handle is not null and $8 then 'oidc' else users.handle_source end")
                .bind(*user.id.as_uuid())
                .bind(user.kind.as_str())
                .bind(user.display_name.as_str())
                .bind(user.handle.as_ref().map(Handle::as_str))
                .bind(&user.external_provider)
                .bind(&user.external_subject)
                .bind(user.created_at)
                .bind(supplied_handle)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if user.kind == crate::domain::PrincipalKind::Human {
                // Locking this single counter serialises first human creation.
                // The counter update and ledger insert are in this transaction,
                // therefore failed signups cannot consume a number.
                sqlx::query("select next_ordinal from signup_ordinal_counter where singleton = true for update")
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                let existing = sqlx::query_scalar::<_, i64>(
                    "select ordinal from signup_ordinals where user_id = $1",
                )
                .bind(*user.id.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?;
                if existing.is_none() {
                    let ordinal = sqlx::query_scalar::<_, i64>("update signup_ordinal_counter set next_ordinal = next_ordinal + 1 where singleton = true returning next_ordinal - 1")
                        .fetch_one(&mut *transaction).await.map_err(sql_error)?;
                    sqlx::query("insert into signup_ordinals(user_id, ordinal) values ($1, $2)")
                        .bind(*user.id.as_uuid())
                        .bind(ordinal)
                        .execute(&mut *transaction)
                        .await
                        .map_err(sql_error)?;
                }
            }
            sqlx::query("insert into channel_memberships (channel_id, user_id, role) select id, $1, 'member' from channels where slug = 'general' and circle_id is null on conflict(channel_id, user_id) do nothing")
                .bind(*user.id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            Ok(user)
        })
    }
}

impl AccountExportRepository for PostgresChatRepository {
    fn start_user_export(
        &self,
        actor: UserId,
        deadline: tokio::time::Instant,
        permit: tokio::sync::OwnedSemaphorePermit,
    ) -> crate::account_data::AccountExportFuture<'_> {
        use crate::account_data::{AccountExport, AccountExportError};

        Box::pin(async move {
            // One locally active export uses one connection. A pool of one
            // cannot reserve any capacity for chat during a download.
            if self.pool.options().get_max_connections() < 2 {
                return Err(AccountExportError::Unavailable);
            }
            let mut tx = tokio::time::timeout_at(deadline, async {
                let mut tx = self.pool.begin().await.map_err(sql_error)?;
                for sql in [
                    "set transaction isolation level repeatable read read only",
                    "set local statement_timeout = '10s'",
                    "set local idle_in_transaction_session_timeout = '120s'",
                ] {
                    sqlx::query(sql)
                        .execute(&mut *tx)
                        .await
                        .map_err(sql_error)?;
                }

                // The one-key namespace is disjoint from the two-int global
                // slots. Transaction ownership releases both on rollback.
                let account_admitted = sqlx::query_scalar::<_, bool>(
                    "select pg_try_advisory_xact_lock(hashtextextended($1, 731594721))",
                )
                .bind(actor.to_string())
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
                if !account_admitted {
                    return Err(AccountExportError::Busy);
                }
                for slot in 0..2 {
                    let admitted =
                        sqlx::query_scalar::<_, bool>("select pg_try_advisory_xact_lock($1, $2)")
                            .bind(731594721_i32)
                            .bind(slot)
                            .fetch_one(&mut *tx)
                            .await
                            .map_err(sql_error)?;
                    if admitted {
                        return Ok(tx);
                    }
                }
                Err(AccountExportError::Busy)
            })
            .await
            .map_err(|_| AccountExportError::Timeout)??;
            Ok(AccountExport::start(
                deadline,
                permit,
                |writer| async move {
                    super::account_export::write_account_export!(tx, true, actor, writer)
                },
            ))
        })
    }
}

impl ChatRepository for PostgresChatRepository {
    fn typing_pulse(&self, actor: UserId, channel: ChannelId) -> RepositoryFuture<'_, bool> {
        Box::pin(async move {
            let event = ChatEvent::ParticipantTyping {
                channel_id: channel.clone(),
                participant_id: actor.clone(),
            };
            // Check access in the same statement as the transient notification.
            sqlx::query("select pg_notify('sproyt_presence', $3) from channel_memberships where channel_id=$1 and user_id=$2")
                .bind(*channel.as_uuid())
                .bind(*actor.as_uuid())
                .bind(serde_json::to_string(&event).map_err(storage)?)
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            Ok(true)
        })
    }

    fn profile_avatar(&self, person: UserId) -> RepositoryFuture<'_, Option<Vec<u8>>> {
        Box::pin(async move {
            sqlx::query_scalar("select jpeg from profile_avatars where owner_id = $1")
                .bind(*person.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)
        })
    }

    fn health_check(&self) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            sqlx::query_scalar::<_, i32>("select 1")
                .fetch_one(&self.pool)
                .await
                .map_err(sql_error)
                .map(|_| ())
        })
    }

    fn list_human_users<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<User>> {
        Box::pin(async move {
            let exists = sqlx::query_scalar::<_, i32>("select 1 from users where id=$1")
                .bind(*actor.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
            if exists.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select id, kind, display_name, handle, external_provider, external_subject, created_at from users where kind = 'human' order by lower(display_name), id")
                .fetch_all(&self.pool)
                .await
                .map_err(sql_error)?;
            rows.into_iter().map(user_from_row).collect()
        })
    }

    fn list_user_profiles<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<UserProfile>> {
        Box::pin(async move {
            let exists = sqlx::query_scalar::<_, i32>("select 1 from users where id=$1")
                .bind(*actor.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
            if exists.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select id, kind, display_name, handle, external_provider, external_subject, created_at, status_text, status_emoji, status_expires_at, exists(select 1 from signup_ordinals where user_id=users.id and ordinal<=50) early_adopter from users where kind = 'human' order by lower(display_name), id")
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
                where u.id = $1 and u.kind = 'human' and exists
                (select 1 from users viewer where viewer.id = $2 and viewer.kind = 'human')",
            )
            .bind(*person.as_uuid())
            .bind(*viewer.as_uuid())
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
                where m.sender_id = $1 and membership.user_id = $2 and m.deleted_at is null
                order by m.created_at desc, m.id desc limit 5",
            )
            .bind(*person.as_uuid())
            .bind(*viewer.as_uuid())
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
            let allowed = sqlx::query_scalar::<_, i32>(
                "select 1 from circle_memberships where circle_id=$1 and user_id=$2",
            )
            .bind(*circle_id.as_uuid())
            .bind(*actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select u.id,u.kind,u.display_name,u.handle,u.external_provider,u.external_subject,u.created_at,u.status_text,u.status_emoji,u.status_expires_at,exists(select 1 from signup_ordinals where user_id=u.id and ordinal<=50) early_adopter from users u join circle_memberships m on m.user_id=u.id where m.circle_id=$1 and u.kind='human' order by lower(u.display_name),u.id")
                .bind(*circle_id.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(user_profile_from_row).collect()
        })
    }

    fn signup_ordinal<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Option<u64>> {
        Box::pin(async move {
            let value = sqlx::query_scalar::<_, i64>(
                "select ordinal from signup_ordinals where user_id = $1",
            )
            .bind(*actor.as_uuid())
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
            let row = sqlx::query("update users set display_name=$1 where id=$2 and kind='human' returning id,kind,display_name,handle,external_provider,external_subject,created_at,status_text,status_emoji,status_expires_at,exists(select 1 from signup_ordinals where user_id=users.id and ordinal<=50) early_adopter")
                .bind(display_name.as_str()).bind(*actor.as_uuid())
                .fetch_optional(&self.pool).await.map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            user_profile_from_row(row)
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
            let row = sqlx::query("update users set status_text=$1, status_emoji=$2, status_expires_at=$3 where id=$4 and kind='human' returning id, kind, display_name, handle, external_provider, external_subject, created_at, status_text, status_emoji, status_expires_at, exists(select 1 from signup_ordinals where user_id=users.id and ordinal<=50) early_adopter")
                .bind(&text).bind(&emoji).bind(expires_at).bind(*actor.as_uuid())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            if !text.is_empty() || !emoji.is_empty() {
                sqlx::query(r#"insert into personal_statuses(user_id,text,emoji,save_count,last_used_at) values($1,$2,$3,1,$4) on conflict(user_id,text,emoji) do update set save_count=case when personal_statuses.save_count<9223372036854775807 then personal_statuses.save_count+1 else personal_statuses.save_count end,last_used_at=excluded.last_used_at"#)
                    .bind(*actor.as_uuid()).bind(&text).bind(&emoji).bind(Utc::now())
                    .execute(&mut *tx).await.map_err(sql_error)?;
                sqlx::query(r#"delete from personal_statuses where user_id=$1 and (text,emoji) in (select text,emoji from personal_statuses where user_id=$1 order by save_count desc,last_used_at desc,text collate "C",emoji collate "C" offset 20)"#)
                    .bind(*actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            }
            let profile = user_profile_from_row(row)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(profile)
        })
    }

    fn saved_statuses<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<SavedStatus>> {
        Box::pin(async move {
            let rows = sqlx::query(r#"select text,emoji,save_count,last_used_at from personal_statuses where user_id=$1 order by save_count desc,last_used_at desc,text collate "C",emoji collate "C""#)
                .bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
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
            sqlx::query("select id from users where id=$1 and kind='human' for update")
                .bind(*actor.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            sqlx::query("delete from personal_statuses where user_id=$1 and text=$2 and emoji=$3")
                .bind(*actor.as_uuid())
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
            let allowed = sqlx::query_scalar::<_, i32>(
                "select 1 from channel_memberships where channel_id=$1 and user_id=$2",
            )
            .bind(*upload.channel_id.as_uuid())
            .bind(*upload.actor.as_uuid())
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
            sqlx::query("insert into media_objects(id,owner_id,channel_id,storage_key,original_filename,content_type,size_bytes,sha256,width,height,analysis_status,analysis_metadata,created_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)").bind(*media.id.as_uuid()).bind(*media.owner_id.as_uuid()).bind(*media.channel_id.as_uuid()).bind(format!("db:{}", media.id)).bind(&media.original_filename).bind(&media.content_type).bind(media.size_bytes as i64).bind(&media.sha256).bind(media.width.map(|value| value as i32)).bind(media.height.map(|value| value as i32)).bind(&media.analysis_status).bind(&media.analysis_metadata).bind(media.created_at).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into media_blobs(media_id,content) values($1,$2)")
                .bind(*media.id.as_uuid())
                .bind(upload.content)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            if let Some(preview) = upload.preview {
                sqlx::query("insert into media_variants(media_id,variant,content_type,size_bytes,width,height,content,created_at) values($1,'preview',$2,$3,$4,$5,$6,$7)")
                    .bind(*media.id.as_uuid()).bind(preview.content_type).bind(preview.content.len() as i64).bind(preview.width as i32).bind(preview.height as i32).bind(preview.content).bind(media.created_at).execute(&mut *tx).await.map_err(sql_error)?;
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
            let row = sqlx::query("select m.id,m.owner_id,m.channel_id,m.original_filename,m.content_type,m.size_bytes,m.sha256,m.width,m.height,m.duration_ms,m.alt_text,m.analysis_status,m.analysis_metadata,m.created_at from media_objects m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=$1 where m.id=$2")
                .bind(*actor.as_uuid()).bind(*media_id.as_uuid()).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
            media_from_postgres(&row)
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
                .and_then(|n| i32::try_from(n).ok())
                .ok_or(RepositoryError::Conflict)?;
            let legacy: Option<Vec<u8>> = sqlx::query_scalar("select substring(b.content from $3 for $4) from media_objects m join media_blobs b on b.media_id=m.id join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=$1 where m.id=$2")
                .bind(*actor.as_uuid()).bind(*media_id.as_uuid()).bind(start).bind(length as i32)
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
                let bytes: Vec<u8> = sqlx::query_scalar("select substring(b.content from $3 for $4) from media_upload_chunks b join media_uploads u on u.id=b.upload_id join channel_memberships cm on cm.channel_id=u.channel_id and cm.user_id=$1 where u.media_id=$2 and u.state='complete' and b.chunk_index=$5")
                    .bind(*actor.as_uuid()).bind(*media_id.as_uuid()).bind(local_offset as i32 + 1).bind(count as i32).bind(index as i32)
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
                 where m.id=$1 and m.owner_id=$2 and m.content_type like 'image/%'
                 and not exists (select 1 from message_attachments a where a.media_id=m.id)",
            )
            .bind(*media_id.as_uuid())
            .bind(*actor.as_uuid())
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
            sqlx::query_scalar("select coalesce(j.state,'legacy') from media_objects m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=$1 left join media_preview_jobs j on j.media_id=m.id where m.id=$2")
                .bind(*actor.as_uuid()).bind(*media_id.as_uuid()).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)
        })
    }
    fn load_media_preview<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, Option<MediaVariant>> {
        Box::pin(async move {
            let row = sqlx::query("select v.content_type,v.width,v.height,v.content from media_variants v join media_objects m on m.id=v.media_id join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=$1 where v.media_id=$2 and v.variant='preview'")
                .bind(*actor.as_uuid()).bind(*media_id.as_uuid()).fetch_optional(&self.pool).await.map_err(sql_error)?;
            row.map(|row| {
                Ok(MediaVariant {
                    content_type: row.try_get("content_type").map_err(sql_error)?,
                    width: u32::try_from(row.try_get::<i32, _>("width").map_err(sql_error)?)
                        .map_err(storage)?,
                    height: u32::try_from(row.try_get::<i32, _>("height").map_err(sql_error)?)
                        .map_err(storage)?,
                    content: row.try_get("content").map_err(sql_error)?,
                })
            })
            .transpose()
        })
    }

    fn open_personal_space(&self, owner: UserId) -> RepositoryFuture<'_, Channel> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let channel = open_personal_space(&mut tx, owner).await?;
            tx.commit().await.map_err(sql_error)?;
            Ok(channel)
        })
    }

    fn personal_note(&self, owner: UserId) -> RepositoryFuture<'_, crate::domain::PersonalNote> {
        Box::pin(async move {
            let (markdown, revision) = sqlx::query_as(
                "select note_markdown,note_revision from personal_spaces where owner_id=$1",
            )
            .bind(*owner.as_uuid())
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
            let revision = sqlx::query_scalar("update personal_spaces set note_markdown=$1,note_revision=note_revision+1 where owner_id=$2 and note_revision=$3 returning note_revision")
                .bind(&note.markdown)
                .bind(*owner.as_uuid())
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
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let channel = open_personal_space(&mut tx, owner.clone()).await?;
            let source: Option<(Uuid, i64, Option<Uuid>)> = sqlx::query_as(
                "select m.channel_id,m.sequence,m.parent_message_id from messages m join channel_memberships cm on cm.channel_id=m.channel_id where m.id=$1 and cm.user_id=$2 and m.deleted_at is null for share of m,cm",
            )
            .bind(*source_id.as_uuid())
            .bind(*owner.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            let (source_channel, source_sequence, parent) =
                source.ok_or(RepositoryError::NotFound)?;
            let source_channel_id = ChannelId::from_uuid(source_channel);
            let existing = sqlx::query_scalar::<_, i32>(
                "select 1 from personal_saved_links s join messages m on m.id=s.log_message_id where s.owner_id=$1 and s.source_message_id=$2 and m.deleted_at is null",
            )
            .bind(*owner.as_uuid())
            .bind(*source_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            if existing.is_some() {
                tx.commit().await.map_err(sql_error)?;
                return Ok(None);
            }
            let parent = parent.map(MessageId::from_uuid);
            let body = crate::domain::personal_link_body(
                &source_channel_id,
                source_id,
                ChannelSequence::try_from(source_sequence).map_err(storage)?,
                parent,
            );
            let channel_id = *channel.id.as_uuid();
            let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence=next_sequence+1 where channel_id=$1 returning next_sequence-1")
                .bind(channel_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
            let message_id = MessageId::generate();
            let now = persisted_now();
            // The canonical link contains no mentions or attachments.
            sqlx::query("insert into messages (id,channel_id,sender_id,sender_display_name,sequence,body,created_at) select $1,$2,id,display_name,$3,$4,$5 from users where id=$6")
                .bind(*message_id.as_uuid())
                .bind(channel_id)
                .bind(sequence)
                .bind(body.as_str())
                .bind(now)
                .bind(*owner.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            sqlx::query("insert into personal_saved_links (id,owner_id,source_channel_id,source_message_id,log_message_id,saved_at) values ($1,$2,$3,$4,$5,$6) on conflict(owner_id,source_message_id) do update set log_message_id=excluded.log_message_id,saved_at=excluded.saved_at")
                .bind(Uuid::now_v7())
                .bind(*owner.as_uuid())
                .bind(source_channel)
                .bind(*source_id.as_uuid())
                .bind(*message_id.as_uuid())
                .bind(now)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            sqlx::query("select pg_notify('sproyt_messages', $1)")
                .bind(message_id.as_uuid().to_string())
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
            // This is only a fast path.  A miss cannot establish absence: the
            // unique normalized pair below decides concurrent first opens.
            if let Some(channel_id) = sqlx::query_scalar::<_, uuid::Uuid>(
                "select channel_id from direct_conversations where user_a_id=$1 and user_b_id=$2",
            )
            .bind(*user_a.as_uuid())
            .bind(*user_b.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?
            {
                let row = sqlx::query(
                    "select id,slug,name,kind,circle_id,created_by from channels where id=$1",
                )
                .bind(channel_id)
                .fetch_one(&self.pool)
                .await
                .map_err(sql_error)?;
                return channel_from_row(row);
            }
            let names = sqlx::query("select display_name from users where id=any($1) and kind='human' order by lower(display_name)")
                .bind(vec![*actor.as_uuid(), *other.as_uuid()])
                .fetch_all(&self.pool).await.map_err(sql_error)?;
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
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("insert into channels(id,slug,name,kind,circle_id,created_by) values($1,$2,$3,'private',null,$4)")
                .bind(*channel.id.as_uuid()).bind(channel.slug.as_str()).bind(channel.name.as_str()).bind(*actor.as_uuid())
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into channel_sequences(channel_id) values($1)")
                .bind(*channel.id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            let inserted = sqlx::query(
                "insert into direct_conversations(channel_id,user_a_id,user_b_id) values($1,$2,$3) on conflict(user_a_id,user_b_id) do nothing",
            )
            .bind(*channel.id.as_uuid())
            .bind(*user_a.as_uuid())
            .bind(*user_b.as_uuid())
            .execute(&mut *tx)
            .await
            .map_err(sql_error)?;
            if inserted.rows_affected() == 0 {
                // The concurrent creator won the pair's unique constraint.  The
                // candidate channel was never published, so remove it and read
                // the canonical conversation before committing this request.
                sqlx::query("delete from channels where id=$1")
                    .bind(*channel.id.as_uuid())
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                let channel_id = sqlx::query_scalar::<_, uuid::Uuid>(
                    "select channel_id from direct_conversations where user_a_id=$1 and user_b_id=$2",
                )
                .bind(*user_a.as_uuid())
                .bind(*user_b.as_uuid())
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
                let row = sqlx::query(
                    "select id,slug,name,kind,circle_id,created_by from channels where id=$1",
                )
                .bind(channel_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
                tx.commit().await.map_err(sql_error)?;
                return channel_from_row(row);
            }
            sqlx::query("insert into channel_memberships(channel_id,user_id,role) values($1,$2,'member'),($1,$3,'member')")
                .bind(*channel.id.as_uuid()).bind(*actor.as_uuid()).bind(*other.as_uuid())
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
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
            let permitted: bool = sqlx::query_scalar("select exists(select 1 from channel_memberships where channel_id=$1 and user_id=$2) and (exists(select 1 from direct_conversations where channel_id=$1) or exists(select 1 from direct_group_conversations where channel_id=$1))")
                .bind(*source_channel_id.as_uuid()).bind(*actor.as_uuid()).fetch_one(&mut *tx).await.map_err(sql_error)?;
            if !permitted {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(existing) = sqlx::query_scalar::<_, uuid::Uuid>("select channel_id from direct_group_expansions where source_channel_id=$1 and added_user_id=$2")
                .bind(*source_channel_id.as_uuid()).bind(*other.as_uuid()).fetch_optional(&mut *tx).await.map_err(sql_error)? {
                let row = sqlx::query("select id,slug,name,kind,circle_id,created_by from channels where id=$1").bind(existing).fetch_one(&mut *tx).await.map_err(sql_error)?;
                tx.commit().await.map_err(sql_error)?; return channel_from_row(row);
            }
            let target_human: Option<i32> =
                sqlx::query_scalar("select 1 from users where id=$1 and kind='human'")
                    .bind(*other.as_uuid())
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(sql_error)?;
            if target_human.is_none() || other == actor {
                return Err(RepositoryError::NotFound);
            }
            let already_member: Option<i32> = sqlx::query_scalar(
                "select 1 from channel_memberships where channel_id=$1 and user_id=$2",
            )
            .bind(*source_channel_id.as_uuid())
            .bind(*other.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            if already_member.is_some() {
                return Err(RepositoryError::Conflict);
            }
            let mut participants = sqlx::query("select u.id,u.display_name from users u join channel_memberships m on m.user_id=u.id where m.channel_id=$1 and u.kind='human' union all select id,display_name from users where id=$2 and kind='human' order by display_name,id")
                .bind(*source_channel_id.as_uuid()).bind(*other.as_uuid()).fetch_all(&mut *tx).await.map_err(sql_error)?;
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
            sqlx::query("insert into channels(id,slug,name,kind,circle_id,created_by) values($1,$2,$3,'private',null,$4)").bind(*channel.id.as_uuid()).bind(channel.slug.as_str()).bind(channel.name.as_str()).bind(*actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into channel_sequences(channel_id) values($1)")
                .bind(*channel.id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            sqlx::query("insert into direct_group_conversations(channel_id,source_channel_id) values($1,$2)").bind(*channel.id.as_uuid()).bind(*source_channel_id.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            let created = sqlx::query("insert into direct_group_expansions(source_channel_id,added_user_id,channel_id) values($1,$2,$3) on conflict(source_channel_id,added_user_id) do nothing").bind(*source_channel_id.as_uuid()).bind(*other.as_uuid()).bind(*channel.id.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            if created.rows_affected() == 0 {
                sqlx::query("delete from channels where id=$1")
                    .bind(*channel.id.as_uuid())
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                let existing: uuid::Uuid = sqlx::query_scalar("select channel_id from direct_group_expansions where source_channel_id=$1 and added_user_id=$2").bind(*source_channel_id.as_uuid()).bind(*other.as_uuid()).fetch_one(&mut *tx).await.map_err(sql_error)?;
                let row = sqlx::query(
                    "select id,slug,name,kind,circle_id,created_by from channels where id=$1",
                )
                .bind(existing)
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
                tx.commit().await.map_err(sql_error)?;
                return channel_from_row(row);
            }
            for row in participants.drain(..) {
                sqlx::query("insert into channel_memberships(channel_id,user_id,role) values($1,$2,'member')").bind(*channel.id.as_uuid()).bind(row.try_get::<uuid::Uuid,_>("id").map_err(storage)?).execute(&mut *tx).await.map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)?;
            let event = serde_json::to_string(&ChatEvent::ChannelCreated {
                channel_id: channel.id.clone(),
                created_by: actor,
                source_channel_id: Some(source_channel_id),
            })
            .map_err(storage)?;
            sqlx::query("select pg_notify('sproyt_channel_updates',$1)")
                .bind(event)
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
            Ok(channel)
        })
    }

    fn saved_emojis<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<String>> {
        Box::pin(async move {
            sqlx::query_scalar("select emoji from personal_emojis where user_id=$1 order by slot")
                .bind(*actor.as_uuid())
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
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            // Serialize per-account additions so competing devices cannot exceed the cap.
            sqlx::query("select id from users where id=$1 for update")
                .bind(*actor.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            if saved {
                sqlx::query("insert into personal_emojis(user_id,slot,emoji) select $1,slot,$2 from generate_series(1,50) as slots(slot) where not exists(select 1 from personal_emojis where user_id=$1 and slot=slots.slot) order by slot limit 1 on conflict(user_id,emoji) do nothing")
                    .bind(*actor.as_uuid()).bind(&emoji).execute(&mut *tx).await.map_err(sql_error)?;
                let exists: bool = sqlx::query_scalar(
                    "select exists(select 1 from personal_emojis where user_id=$1 and emoji=$2)",
                )
                .bind(*actor.as_uuid())
                .bind(&emoji)
                .fetch_one(&mut *tx)
                .await
                .map_err(sql_error)?;
                if !exists {
                    return Err(RepositoryError::Conflict);
                }
            } else {
                sqlx::query("delete from personal_emojis where user_id=$1 and emoji=$2")
                    .bind(*actor.as_uuid())
                    .bind(emoji)
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)?;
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
    super::circle_emojis::circle_emoji_repository!(true);

    fn count_emoji_use<'a>(
        &'a self,
        actor: UserId,
        emoji: String,
    ) -> RepositoryFuture<'a, Vec<EmojiUse>> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            // Two devices reacting at once must both be counted.
            sqlx::query("select id from users where id=$1 for update")
                .bind(*actor.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            let mut items = emoji_use_rows(&mut *tx, &actor).await?;
            let dropped = crate::domain::count_emoji_use(&mut items, emoji.clone(), Utc::now());
            if let Some(counted) = items.iter().find(|item| item.emoji == emoji) {
                sqlx::query("insert into personal_emoji_use(user_id,emoji,points,used_at) values($1,$2,$3,$4) on conflict(user_id,emoji) do update set points=excluded.points,used_at=excluded.used_at")
                    .bind(*actor.as_uuid()).bind(&counted.emoji).bind(counted.points).bind(counted.used_at)
                    .execute(&mut *tx).await.map_err(sql_error)?;
            }
            for item in dropped {
                sqlx::query("delete from personal_emoji_use where user_id=$1 and emoji=$2")
                    .bind(*actor.as_uuid())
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
            Ok(sqlx::query_scalar::<_, Uuid>("select circle_id from circle_memberships where user_id=$1 and is_favorite order by circle_id")
                .bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?
                .into_iter().map(CircleId::from_uuid).collect())
        })
    }

    fn set_circle_favorite<'a>(
        &'a self,
        actor: UserId,
        circle: CircleId,
        favorite: bool,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            // Serialize all devices for this account before reading the cap.
            sqlx::query("select id from users where id=$1 for update")
                .bind(*actor.as_uuid())
                .fetch_optional(&mut *tx)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            let changed = sqlx::query("update circle_memberships set is_favorite=$3 where user_id=$1 and circle_id=$2 and (not $3 or is_favorite or (select count(*) from circle_memberships where user_id=$1 and is_favorite)<12)")
                .bind(*actor.as_uuid()).bind(*circle.as_uuid()).bind(favorite)
                .execute(&mut *tx).await.map_err(sql_error)?.rows_affected();
            if favorite && changed == 0 {
                let member: bool = sqlx::query_scalar("select exists(select 1 from circle_memberships where user_id=$1 and circle_id=$2)")
                    .bind(*actor.as_uuid()).bind(*circle.as_uuid()).fetch_one(&mut *tx).await.map_err(sql_error)?;
                return Err(if member {
                    RepositoryError::Conflict
                } else {
                    RepositoryError::PermissionDenied
                });
            }
            tx.commit().await.map_err(sql_error)?;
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
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("insert into circles (id, slug, name, created_by, created_at) values ($1,$2,$3,$4,$5)")
                .bind(*circle.id.as_uuid()).bind(circle.slug.as_str()).bind(circle.name.as_str())
                .bind(*circle.created_by.as_uuid()).bind(circle.created_at).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into circle_memberships (circle_id,user_id,role,joined_at) values ($1,$2,'owner',$3)")
                .bind(*circle.id.as_uuid()).bind(*circle.created_by.as_uuid()).bind(circle.created_at)
                .execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(circle)
        })
    }

    fn list_circles_for_user<'a>(
        &'a self,
        actor: UserId,
    ) -> RepositoryFuture<'a, Vec<(Circle, CircleRole)>> {
        Box::pin(async move {
            let rows = sqlx::query("select c.id,c.slug,c.name,c.created_by,c.created_at,m.role from circles c join circle_memberships m on m.circle_id=c.id where m.user_id=$1 order by c.slug")
                .bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(circle_with_role).collect()
        })
    }

    fn subscribe_circle_updates(&self) -> Option<broadcast::Receiver<()>> {
        Some(self.circle_updates.subscribe())
    }

    fn circle_member_roles<'a>(
        &'a self,
        actor: UserId,
        circle_id: CircleId,
    ) -> RepositoryFuture<'a, Vec<(UserId, CircleRole)>> {
        Box::pin(async move {
            let rows=sqlx::query("select m.user_id,m.role from circle_memberships m where m.circle_id=$1 and exists(select 1 from circle_memberships actor where actor.circle_id=m.circle_id and actor.user_id=$2)").bind(*circle_id.as_uuid()).bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter()
                .map(|row| {
                    Ok((
                        UserId::from_uuid(row.try_get("user_id").map_err(storage)?),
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
            let row=sqlx::query("update circle_memberships set role=$1 where circle_id=$2 and user_id=$3 and role in ('member','moderator') and exists(select 1 from circle_memberships owner where owner.circle_id=circle_memberships.circle_id and owner.user_id=$4 and owner.role='owner') and exists(select 1 from users where id=circle_memberships.user_id and kind='human') returning joined_at").bind(command.role.as_str()).bind(*command.circle_id.as_uuid()).bind(*command.user_id.as_uuid()).bind(*command.actor.as_uuid()).fetch_optional(&mut *tx).await.map_err(sql_error)?.ok_or(RepositoryError::PermissionDenied)?;
            let membership = CircleMembership {
                circle_id: command.circle_id.clone(),
                user_id: command.user_id.clone(),
                role: command.role.clone(),
                joined_at: row.try_get("joined_at").map_err(storage)?,
            };
            let payload = serde_json::json!({"user_id":command.user_id,"role":command.role});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'circle.member_role_changed','circle',$2,$3)").bind(*command.actor.as_uuid()).bind(command.circle_id.to_string()).bind(payload).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("select pg_notify('sproyt_circle_updates','')")
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;

            Ok(membership)
        })
    }

    fn rename_circle<'a>(&'a self, command: RenameCircle) -> RepositoryFuture<'a, Circle> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let row = sqlx::query("update circles set name=$1 where id=$2 and exists(select 1 from circle_memberships where circle_id=circles.id and user_id=$3 and role='owner') returning *, 'owner' as role")
                .bind(command.name.as_str()).bind(*command.circle_id.as_uuid()).bind(*command.actor.as_uuid())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?.ok_or(RepositoryError::PermissionDenied)?;
            let circle = circle_with_role(row)?.0;
            sqlx::query("select pg_notify('sproyt_circle_updates','')")
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(circle)
        })
    }

    fn delete_circle<'a>(&'a self, command: DeleteCircle) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let role: Option<String> = sqlx::query_scalar(
                "select m.role from circles c join circle_memberships m on m.circle_id=c.id where c.id=$1 and m.user_id=$2 for update of c",
            )
            .bind(*command.circle_id.as_uuid())
            .bind(*command.actor.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(CircleRole::parse);
            if !Policy::can_delete_circle(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query(
                "insert into audit_events(actor_id,action,target_kind,target_id,payload) values ($1,'circle.deleted','circle',$2,jsonb_build_object('deletion','owner_requested'))",
            )
            .bind(*command.actor.as_uuid())
            .bind(command.circle_id.to_string())
            .execute(&mut *tx)
            .await
            .map_err(sql_error)?;
            let result = sqlx::query("delete from circles where id=$1")
                .bind(*command.circle_id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::NotFound);
            }
            tx.commit().await.map_err(sql_error)
        })
    }

    fn leave_circle<'a>(&'a self, command: crate::domain::LeaveCircle) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let role: Option<String> = sqlx::query_scalar(
                "select role from circle_memberships where circle_id=$1 and user_id=$2 for update",
            )
            .bind(*command.circle_id.as_uuid())
            .bind(*command.actor.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(CircleRole::parse);
            if !Policy::can_leave_circle(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("delete from channel_notification_subscriptions where user_id=$1 and channel_id in (select id from channels where circle_id=$2)")
                .bind(*command.actor.as_uuid())
                .bind(*command.circle_id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            sqlx::query("delete from channel_memberships where user_id=$1 and channel_id in (select id from channels where circle_id=$2)")
                .bind(*command.actor.as_uuid())
                .bind(*command.circle_id.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            let result =
                sqlx::query("delete from circle_memberships where circle_id=$1 and user_id=$2")
                    .bind(*command.circle_id.as_uuid())
                    .bind(*command.actor.as_uuid())
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::NotFound);
            }
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values ($1,'circle.membership_left','circle',$2,jsonb_build_object('role','member'))")
                .bind(*command.actor.as_uuid())
                .bind(command.circle_id.to_string())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)
        })
    }

    fn create_circle_invitation<'a>(
        &'a self,
        command: CreateCircleInvitation,
    ) -> RepositoryFuture<'a, IssuedInvitation> {
        Box::pin(async move {
            let role: Option<String> = sqlx::query_scalar(
                "select m.role from circle_memberships m join users u on u.id=m.user_id where m.circle_id=$1 and m.user_id=$2 and u.kind='human'",
            )
            .bind(*command.circle_id.as_uuid())
            .bind(*command.actor.as_uuid())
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
            sqlx::query("insert into circle_invitations (id,circle_id,invited_by,token_hash,expires_at) values ($1,$2,$3,$4,$5)")
                .bind(*invitation.id.as_uuid()).bind(*invitation.circle_id.as_uuid()).bind(*invitation.invited_by.as_uuid())
                .bind(token_hash).bind(invitation.expires_at).execute(&self.pool).await.map_err(sql_error)?;
            Ok(IssuedInvitation { invitation, token })
        })
    }

    fn accept_circle_invitation<'a>(
        &'a self,
        command: AcceptCircleInvitation,
    ) -> RepositoryFuture<'a, CircleMembership> {
        Box::pin(async move {
            let hash = Sha256::digest(command.token.as_bytes()).to_vec();
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let row=sqlx::query("select id,circle_id,expires_at from circle_invitations where token_hash=$1 and accepted_at is null for update")
                .bind(hash).fetch_optional(&mut *tx).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
            let id: uuid::Uuid = row.try_get("id").map_err(storage)?;
            let circle_uuid: uuid::Uuid = row.try_get("circle_id").map_err(storage)?;
            let expires_at: chrono::DateTime<Utc> = row.try_get("expires_at").map_err(storage)?;
            if expires_at < Utc::now() {
                return Err(RepositoryError::NotFound);
            }
            let joined_at = Utc::now();
            sqlx::query("update circle_invitations set accepted_by=$1,accepted_at=$2 where id=$3 and accepted_at is null")
                .bind(*command.actor.as_uuid()).bind(joined_at).bind(id).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into circle_memberships (circle_id,user_id,role,joined_at) values ($1,$2,'member',$3) on conflict(circle_id,user_id) do nothing")
                .bind(circle_uuid).bind(*command.actor.as_uuid()).bind(joined_at).execute(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(CircleMembership {
                circle_id: CircleId::from_uuid(circle_uuid),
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
                sqlx::query_scalar::<_, i32>(
                    "select 1 from circle_memberships m join users u on u.id=m.user_id where m.circle_id=$1 and m.user_id=$2 and m.role in ('owner','moderator') and u.kind='human'",
                )
                .bind(*circle_id.as_uuid())
                .bind(*command.actor.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?
            } else {
                sqlx::query_scalar::<_, i32>("select 1 from users where id=$1 and kind='human'")
                    .bind(*command.actor.as_uuid())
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
            sqlx::query("insert into enrollment_invitations(id,circle_id,invited_by,token_hash,expected_email_hash,expires_at,state) values($1,$2,$3,$4,$5,$6,'inactive')")
                .bind(invitation.id)
                .bind(invitation.circle_id.as_ref().map(|id| *id.as_uuid()))
                .bind(*invitation.invited_by.as_uuid())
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
            let row = sqlx::query("update enrollment_invitations set state='active',authentik_invitation_id=$1,activated_at=now() where token_hash=$2 and state='inactive' and expires_at>now() returning id,circle_id,invited_by,expires_at")
                .bind(command.authentik_invitation_id)
                .bind(enrollment_token_hash(&command.token))
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            Ok(EnrollmentInvitation {
                id: row.try_get("id").map_err(storage)?,
                circle_id: row
                    .try_get::<Option<Uuid>, _>("circle_id")
                    .map_err(storage)?
                    .map(CircleId::from_uuid),
                invited_by: UserId::from_uuid(row.try_get("invited_by").map_err(storage)?),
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
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let now = Utc::now();
            let circle_id = sqlx::query_scalar::<_, Option<Uuid>>("update enrollment_invitations set state='consumed',consumed_by=$1,consumed_at=$2 where token_hash=$3 and expected_email_hash=$4 and state='active' and expires_at>$2 returning circle_id")
                .bind(*command.actor.as_uuid())
                .bind(now)
                .bind(enrollment_token_hash(&command.token))
                .bind(enrollment_email_hash(&command.email))
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            if let Some(circle_id) = circle_id {
                sqlx::query("insert into circle_memberships(circle_id,user_id,role,joined_at) values($1,$2,'member',$3) on conflict(circle_id,user_id) do nothing")
                    .bind(circle_id)
                    .bind(*command.actor.as_uuid())
                    .bind(now)
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                let channel_id =
                    circle_prat_id(&mut transaction, circle_id, *command.actor.as_uuid()).await?;
                sqlx::query("insert into channel_memberships(channel_id,user_id,role) values($1,$2,'member') on conflict(channel_id,user_id) do nothing")
                    .bind(channel_id)
                    .bind(*command.actor.as_uuid())
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                let row = sqlx::query("select role,joined_at from circle_memberships where circle_id=$1 and user_id=$2")
                    .bind(circle_id)
                    .bind(*command.actor.as_uuid())
                    .fetch_one(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                let membership = CircleMembership {
                    circle_id: CircleId::from_uuid(circle_id),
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
                InvitationTarget::Circle { circle_id } => ("circle", *circle_id.as_uuid(), None),
                InvitationTarget::Channel {
                    circle_id,
                    channel_id,
                } => ("channel", *circle_id.as_uuid(), Some(*channel_id.as_uuid())),
            };
            let allowed: Option<i32> = if let Some(channel_id) = channel_id {
                sqlx::query_scalar("select 1 from channels c join channel_memberships m on m.channel_id=c.id where c.id=$1 and c.circle_id=$2 and m.user_id=$3 and m.role in ('owner','moderator')")
                    .bind(channel_id).bind(circle_id).bind(*command.actor.as_uuid()).fetch_optional(&self.pool).await.map_err(sql_error)?
            } else {
                sqlx::query_scalar("select 1 from circle_memberships m join users u on u.id=m.user_id where m.circle_id=$1 and m.user_id=$2 and m.role in ('owner','moderator') and u.kind='human'")
                    .bind(circle_id).bind(*command.actor.as_uuid()).fetch_optional(&self.pool).await.map_err(sql_error)?
            };
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut random = [0_u8; 32];
            getrandom::fill(&mut random).map_err(storage)?;
            let token = URL_SAFE_NO_PAD.encode(random);
            let hash = Sha256::digest(token.as_bytes()).to_vec();
            let expires_at = Utc::now() + Duration::days(7);
            sqlx::query("insert into chat_invitations(id,token_hash,target_type,circle_id,channel_id,invited_by,expires_at) values($1,$2,$3,$4,$5,$6,$7)")
                .bind(Uuid::new_v4()).bind(hash).bind(target_type).bind(circle_id).bind(channel_id).bind(*command.actor.as_uuid()).bind(expires_at).execute(&self.pool).await.map_err(sql_error)?;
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
        Box::pin(async move {
            load_postgres_invitation(&self.pool, &command.actor, &command.token).await
        })
    }

    fn decline_chat_invitation<'a>(
        &'a self,
        command: InvitationTokenCommand,
    ) -> RepositoryFuture<'a, InvitationPreview> {
        Box::pin(async move {
            let preview =
                load_postgres_invitation(&self.pool, &command.actor, &command.token).await?;
            if preview.invited_by == command.actor {
                return Err(RepositoryError::PermissionDenied);
            }
            let id: Uuid = sqlx::query_scalar(
                "select id from chat_invitations where token_hash=$1 and expires_at>now()",
            )
            .bind(Sha256::digest(command.token.as_bytes()).to_vec())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?
            .ok_or(RepositoryError::NotFound)?;
            sqlx::query("insert into chat_invitation_responses(invitation_id,user_id,response) values($1,$2,'declined') on conflict(invitation_id,user_id) do update set response='declined',responded_at=now()")
                .bind(id).bind(*command.actor.as_uuid()).execute(&self.pool).await.map_err(sql_error)?;
            load_postgres_invitation(&self.pool, &command.actor, &command.token).await
        })
    }

    fn accept_chat_invitation<'a>(
        &'a self,
        command: InvitationTokenCommand,
    ) -> RepositoryFuture<'a, AcceptedChatInvitation> {
        Box::pin(async move {
            let preview =
                load_postgres_invitation(&self.pool, &command.actor, &command.token).await?;
            if preview.invited_by == command.actor {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let invitation_id:Uuid=sqlx::query_scalar("select id from chat_invitations where token_hash=$1 and expires_at>now() for update")
                .bind(Sha256::digest(command.token.as_bytes()).to_vec()).fetch_one(&mut *tx).await.map_err(sql_error)?;
            let channel_id = match &preview.target {
                InvitationTarget::Circle { circle_id } => {
                    sqlx::query("insert into circle_memberships(circle_id,user_id,role) values($1,$2,'member') on conflict(circle_id,user_id) do nothing").bind(*circle_id.as_uuid()).bind(*command.actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
                    circle_prat_id(&mut tx, *circle_id.as_uuid(), *command.actor.as_uuid()).await?
                }
                InvitationTarget::Channel {
                    circle_id,
                    channel_id,
                } => {
                    let member: Option<i32> = sqlx::query_scalar(
                        "select 1 from circle_memberships where circle_id=$1 and user_id=$2",
                    )
                    .bind(*circle_id.as_uuid())
                    .bind(*command.actor.as_uuid())
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                    if member.is_none() {
                        return Err(RepositoryError::PermissionDenied);
                    }
                    *channel_id.as_uuid()
                }
            };
            sqlx::query("insert into channel_memberships(channel_id,user_id,role) values($1,$2,'member') on conflict(channel_id,user_id) do nothing").bind(channel_id).bind(*command.actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into chat_invitation_responses(invitation_id,user_id,response) values($1,$2,'accepted') on conflict(invitation_id,user_id) do update set response='accepted',responded_at=now()").bind(invitation_id).bind(*command.actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            let row = sqlx::query(
                "select id,slug,name,kind,circle_id,created_by from channels where id=$1",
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
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            if let Some(circle_id) = &channel.circle_id {
                let allowed: Option<String> = sqlx::query_scalar(
                    "select role from circle_memberships where circle_id = $1 and user_id = $2",
                )
                .bind(*circle_id.as_uuid())
                .bind(*channel.created_by.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?;
                let role = allowed.as_deref().and_then(CircleRole::parse);
                if !Policy::can_create_channel_in_circle(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            // Serialize creation within one naming scope across application replicas.
            sqlx::query("select pg_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(format!(
                    "channel-names:{}",
                    channel
                        .circle_id
                        .as_ref()
                        .map(ToString::to_string)
                        .unwrap_or_default()
                ))
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            let name = super::channel_references::normalized_name("name");
            let collision: bool = sqlx::query_scalar(&format!("select exists(select 1 from channels where circle_id is not distinct from $1 and {name}=$2)"))
                .bind(channel.circle_id.as_ref().map(|id| *id.as_uuid()))
                .bind(channel.name.as_str().to_lowercase().replace(' ', "-"))
                .fetch_one(&mut *transaction).await.map_err(sql_error)?;
            if collision {
                return Err(RepositoryError::Conflict);
            }
            sqlx::query("insert into channels (id, slug, name, kind, circle_id, created_by) values ($1, $2, $3, $4, $5, $6)")
                .bind(*channel.id.as_uuid())
                .bind(channel.slug.as_str())
                .bind(channel.name.as_str())
                .bind(channel.kind.as_str())
                .bind(channel.circle_id.as_ref().map(|id| *id.as_uuid()))
                .bind(*channel.created_by.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            sqlx::query("insert into channel_sequences (channel_id) values ($1)")
                .bind(*channel.id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if channel.circle_id.is_none() && channel.slug.as_str() == "general" {
                sqlx::query("insert into channel_memberships (channel_id,user_id,role) select $1,id,case when id=$2 then 'owner' else 'member' end from users on conflict(channel_id,user_id) do nothing")
                    .bind(*channel.id.as_uuid())
                    .bind(*channel.created_by.as_uuid())
                    .execute(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
            }
            sqlx::query("insert into channel_memberships (channel_id, user_id, role) values ($1, $2, 'owner') on conflict(channel_id,user_id) do update set role='owner'")
                .bind(*channel.id.as_uuid())
                .bind(*channel.created_by.as_uuid())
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
                    let value: Option<uuid::Uuid> =
                        sqlx::query_scalar("select id from channels where slug = $1")
                            .bind(slug.as_str())
                            .fetch_optional(&self.pool)
                            .await
                            .map_err(sql_error)?;
                    ChannelId::from_uuid(value.ok_or(RepositoryError::NotFound)?)
                }
            };
            let exists: Option<i32> = sqlx::query_scalar("select 1 from channels where id=$1")
                .bind(*channel_id.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
            if exists.is_none() {
                return Err(RepositoryError::NotFound);
            }
            let allowed: Option<i32> = sqlx::query_scalar("select 1 from channels c where c.id=$1 and (c.kind!='private' or (c.slug='general' and c.circle_id is null)) and (c.circle_id is null or exists(select 1 from circle_memberships cm where cm.circle_id=c.circle_id and cm.user_id=$2))")
                .bind(*channel_id.as_uuid()).bind(*command.actor.as_uuid())
                .fetch_optional(&self.pool).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into channel_memberships (channel_id, user_id, role) values ($1, $2, 'member') on conflict(channel_id, user_id) do nothing")
                .bind(*channel_id.as_uuid())
                .bind(*command.actor.as_uuid())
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
            let circle_id = circle_id.map(|id| *id.as_uuid());
            let admitted = sqlx::query_scalar::<_, i32>(
                "select 1 from users where id=$1 and ($2::uuid is null or exists(select 1 from circle_memberships cm where cm.circle_id=$2 and cm.user_id=$1))",
            )
            .bind(*actor.as_uuid())
            .bind(circle_id)
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if admitted.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query(
                "select c.id,c.slug,c.name,c.kind,c.circle_id,c.created_by,c.description
                 from channels c
                 where (($2::uuid is null and c.circle_id is null) or c.circle_id=$2)
                   and c.kind in ('public','local')
                   and exists(select 1 from users u where u.id=$1)
                   and ($2::uuid is null or exists(select 1 from circle_memberships cm where cm.circle_id=$2 and cm.user_id=$1))
                   and not exists(select 1 from channel_memberships m where m.channel_id=c.id and m.user_id=$1)
                 order by c.slug",
            )
            .bind(*actor.as_uuid())
            .bind(circle_id)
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
            let rows = sqlx::query_as::<_, ChannelReferenceRow>(&statement(true))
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
            let allowed: Option<i32> = sqlx::query_scalar(
                "select 1 from channels c join channel_memberships owner on owner.channel_id=c.id \
                 and owner.user_id=$1 and owner.role in ('owner','moderator') where c.id=$3 and (\
                   (c.circle_id is null and c.kind in ('public','local') \
                    and exists(select 1 from users u where u.id=$2 and u.kind='human')) \
                   or exists(select 1 from circle_memberships target where target.circle_id=c.circle_id and target.user_id=$2))",
            )
                .bind(*command.actor.as_uuid()).bind(*command.user_id.as_uuid()).bind(*command.channel_id.as_uuid()).fetch_optional(&self.pool).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into channel_memberships(channel_id,user_id,role) values($1,$2,'member') on conflict(channel_id,user_id) do nothing")
                .bind(*command.channel_id.as_uuid()).bind(*command.user_id.as_uuid()).execute(&self.pool).await.map_err(sql_error)?;
            load_membership(&self.pool, command.channel_id, command.user_id).await
        })
    }

    fn leave_channel<'a>(&'a self, command: LeaveChannel) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let row: Option<(String, String, Option<uuid::Uuid>, bool)> = sqlx::query_as(
                "select m.role,c.name,c.circle_id,(exists(select 1 from personal_spaces p where p.channel_id=c.id)) from channel_memberships m join channels c on c.id=m.channel_id where m.channel_id = $1 and m.user_id = $2",
            )
            .bind(*command.channel_id.as_uuid())
            .bind(*command.actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            let Some((role, name, circle_id, is_personal)) = row else {
                return Err(RepositoryError::NotFound);
            };
            if is_personal || (circle_id.is_some() && name.eq_ignore_ascii_case("Prat")) {
                return Err(RepositoryError::PermissionDenied);
            }
            let role = MembershipRole::parse(&role);
            if !Policy::can_leave_channel(role.as_ref()) {
                return Err(RepositoryError::NotFound);
            }
            let result = sqlx::query(
                "delete from channel_memberships where channel_id = $1 and user_id = $2",
            )
            .bind(*command.channel_id.as_uuid())
            .bind(*command.actor.as_uuid())
            .execute(&self.pool)
            .await
            .map_err(sql_error)?;
            if result.rows_affected() == 0 {
                return Err(RepositoryError::NotFound);
            }
            sqlx::query(
                "delete from channel_notification_subscriptions where channel_id=$1 and user_id=$2",
            )
            .bind(*command.channel_id.as_uuid())
            .bind(*command.actor.as_uuid())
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
            if sqlx::query("update channels set events_enabled=events_enabled where id=$1 and not exists(select 1 from direct_conversations where channel_id=$1) and not exists(select 1 from direct_group_conversations where channel_id=$1) and not exists(select 1 from personal_spaces where channel_id=$1)").bind(*channel.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected()!=1 {return Err(RepositoryError::PermissionDenied)}
            let actor_row=sqlx::query("select m.user_id from channel_memberships m join channels c on c.id=m.channel_id where m.channel_id=$1 and m.user_id=$2 and m.role in ('owner','moderator') and (c.circle_id is null or exists(select 1 from circle_memberships cm where cm.circle_id=c.circle_id and cm.user_id=m.user_id for share)) for share of m").bind(*channel.as_uuid()).bind(*actor.as_uuid()).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if actor_row.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("update channels set events_enabled=$1 where id=$2")
                .bind(enabled)
                .bind(*channel.as_uuid())
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            let payload = serde_json::json!({"enabled":enabled});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'channel.events_availability_changed','channel',$2,$3)").bind(*actor.as_uuid()).bind(channel.to_string()).bind(payload).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("select pg_notify('sproyt_circle_updates','')")
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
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
            if sqlx::query("update channels set hidden=hidden where id=$1 and not exists(select 1 from direct_conversations where channel_id=$1) and not exists(select 1 from direct_group_conversations where channel_id=$1) and not exists(select 1 from personal_spaces where channel_id=$1)").bind(*channel.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected()!=1 { return Err(RepositoryError::PermissionDenied); }
            sqlx::query("select user_id from channel_memberships where channel_id=$1 order by user_id for update").bind(*channel.as_uuid()).fetch_all(&mut *tx).await.map_err(sql_error)?;
            let result=sqlx::query("update channels set hidden=$1 where id=$2 and exists(select 1 from channel_memberships where channel_id=$2 and user_id=$3 and role in ('owner','moderator'))").bind(hidden).bind(*channel.as_uuid()).bind(*actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::PermissionDenied);
            }
            let payload = serde_json::json!({"hidden":hidden});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'channel.visibility_changed','channel',$2,$3)").bind(*actor.as_uuid()).bind(channel.to_string()).bind(payload).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("select pg_notify('sproyt_circle_updates','')")
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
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
            if sqlx::query("update channels set hidden=hidden where id=$1 and not exists(select 1 from direct_conversations where channel_id=$1) and not exists(select 1 from direct_group_conversations where channel_id=$1) and not exists(select 1 from personal_spaces where channel_id=$1)").bind(*channel.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected()!=1 { return Err(RepositoryError::PermissionDenied); }
            sqlx::query("select user_id from channel_memberships where channel_id=$1 order by user_id for update").bind(*channel.as_uuid()).fetch_all(&mut *tx).await.map_err(sql_error)?;
            let result=sqlx::query("update channel_memberships set role=$1 where channel_id=$2 and user_id=$3 and role<>'owner' and exists(select 1 from channel_memberships a where a.channel_id=$2 and a.user_id=$4 and (($1='moderator' and a.role in ('owner','moderator')) or ($1='member' and channel_memberships.role='moderator' and (a.role='owner' or (a.role='moderator' and a.user_id=$3)))))").bind(role.as_str()).bind(*channel.as_uuid()).bind(*user.as_uuid()).bind(*actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            if result.rows_affected() != 1 {
                return Err(RepositoryError::PermissionDenied);
            }
            let payload = serde_json::json!({"user_id":user,"role":role});
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'channel.member_role_changed','channel',$2,$3)").bind(*actor.as_uuid()).bind(channel.to_string()).bind(payload).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("select pg_notify('sproyt_circle_updates','')")
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(())
        })
    }
    fn channel_governance(
        &self,
        actor: UserId,
        channel: ChannelId,
    ) -> RepositoryFuture<'_, crate::domain::ChannelGovernance> {
        Box::pin(async move {
            let rows=sqlx::query("select c.hidden,coalesce(c.events_enabled,exists(select 1 from channel_events ce where ce.channel_id=c.id)) as events_enabled,m.user_id,m.role from channels c join channel_memberships a on a.channel_id=c.id join channel_memberships m on m.channel_id=c.id where c.id=$1 and a.user_id=$2 order by m.user_id").bind(*channel.as_uuid()).bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            let row = rows.first().ok_or(RepositoryError::PermissionDenied)?;
            let events_enabled = row.try_get("events_enabled").map_err(storage)?;
            let hidden = row.try_get("hidden").map_err(storage)?;
            let members = rows
                .into_iter()
                .map(|row| {
                    Ok(crate::domain::ChannelMemberRole {
                        user_id: UserId::from_uuid(row.try_get("user_id").map_err(storage)?),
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
            let rows = sqlx::query("select c.id,c.slug,c.name,c.kind,c.circle_id,c.description,c.hidden,coalesce(c.events_enabled,exists(select 1 from channel_events ce where ce.channel_id=c.id)) as events_enabled,(select case when d.user_a_id=$1 then d.user_b_id else d.user_a_id end from direct_conversations d where d.channel_id=c.id) as direct_user_id,(exists(select 1 from direct_conversations d where d.channel_id=c.id) or exists(select 1 from direct_group_conversations g where g.channel_id=c.id)) as is_direct,(exists(select 1 from personal_spaces p where p.channel_id=c.id)) as is_personal,
                (select sender_display_name || ' · ' || substr(body,1,96) from messages
                 where channel_id=c.id and parent_message_id is null and deleted_at is null
                 order by sequence desc limit 1) as latest_excerpt,
                coalesce((select r.sequence from messages r where r.channel_id=c.id and r.parent_message_id is null
                  and r.deleted_at is null and r.sender_id<>m.user_id order by r.sequence desc limit 1),0) as latest_incoming_root_sequence,
                exists(select 1 from messages r left join thread_read_markers t
                  on t.root_message_id=r.parent_message_id and t.user_id=m.user_id
                  where r.channel_id=c.id and r.parent_message_id is not null and r.deleted_at is null
                  and r.sender_id<>m.user_id and r.sequence>coalesce(t.last_read_sequence,0)) as has_unread_thread_replies,
                m.role,m.last_read_sequence,coalesce((select max(sequence) from messages where channel_id=c.id),0) as latest_sequence from channels c join channel_memberships m on m.channel_id=c.id where m.user_id=$1 order by c.slug")
                .bind(*actor.as_uuid())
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
                let days = sqlx::query("select msg.channel_id, (msg.created_at at time zone 'UTC')::date as activity_day, max(msg.created_at) as latest, max(case when u.kind='human' and msg.sender_id=$1 then 1 else 0 end) as actor_sent, max(case when u.kind='human' and msg.sender_id<>$1 then 1 else 0 end) as others_sent from channel_memberships membership join messages msg on msg.channel_id=membership.channel_id join users u on u.id=msg.sender_id where membership.user_id=$1 and msg.deleted_at is null and (exists(select 1 from direct_conversations d where d.channel_id=msg.channel_id) or exists(select 1 from direct_group_conversations g where g.channel_id=msg.channel_id)) group by msg.channel_id, (msg.created_at at time zone 'UTC')::date order by msg.channel_id, activity_day")
                    .bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
                for row in days {
                    let id = ChannelId::from_uuid(row.try_get("channel_id").map_err(storage)?);
                    if let Some(activity) = activities.get_mut(&id) {
                        crate::domain::direct_activity::add_day(
                            activity,
                            row.try_get("activity_day").map_err(storage)?,
                            row.try_get("latest").map_err(storage)?,
                            row.try_get::<i32, _>("actor_sent").map_err(storage)? != 0,
                            row.try_get::<i32, _>("others_sent").map_err(storage)? != 0,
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
            let allowed: Option<i32> = sqlx::query_scalar(
                "select 1 from channel_memberships where channel_id=$1 and user_id=$2",
            )
            .bind(*channel_id.as_uuid())
            .bind(*actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select u.id,u.kind,u.display_name,u.handle,u.external_provider,u.external_subject,u.created_at,u.status_text,u.status_emoji,u.status_expires_at,exists(select 1 from signup_ordinals where user_id=u.id and ordinal<=50) early_adopter from users u join channel_memberships m on m.user_id=u.id where m.channel_id=$1 and u.kind='human' order by lower(u.display_name),u.id")
                .bind(*channel_id.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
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
            let result = sqlx::query("update channels set description=$1 where id=$2 and exists (select 1 from channel_memberships where channel_id=$2 and user_id=$3 and role='owner')")
                .bind(&description).bind(*command.channel_id.as_uuid()).bind(*command.actor.as_uuid())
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
            let mut connection = acquire(&self.pool, PoolOperation::HistoryRead)
                .await
                .map_err(sql_error)?;
            let (rows, reverse) = if let Some(after) = query.after {
                let after = i64::try_from(u64::from(after)).map_err(storage)?;
                (sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where channel_id = $1 and sequence > $2 order by sequence asc limit $3")
                    .bind(*query.channel_id.as_uuid()).bind(after).bind(limit)
                    .fetch_all(&mut *connection).await.map_err(sql_error)?, false)
            } else if let Some(before) = query.before {
                let before = i64::try_from(u64::from(before)).map_err(storage)?;
                (sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where channel_id = $1 and sequence < $2 order by sequence desc limit $3")
                    .bind(*query.channel_id.as_uuid()).bind(before).bind(limit)
                    .fetch_all(&mut *connection).await.map_err(sql_error)?, true)
            } else {
                (sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where channel_id = $1 order by sequence desc limit $2")
                    .bind(*query.channel_id.as_uuid()).bind(limit)
                    .fetch_all(&mut *connection).await.map_err(sql_error)?, true)
            };
            drop(connection);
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
            let mut connection = acquire(&self.pool, PoolOperation::Send)
                .await
                .map_err(sql_error)?;
            let mut transaction = connection.begin().await.map_err(sql_error)?;
            let membership: Option<String> = sqlx::query_scalar(
                "select role from channel_memberships where channel_id = $1 and user_id = $2",
            )
            .bind(*command.channel_id.as_uuid())
            .bind(*command.actor.as_uuid())
            .fetch_optional(&mut *transaction)
            .await
            .map_err(sql_error)?;
            let role = membership.as_deref().and_then(MembershipRole::parse);
            if !Policy::can_send_to_channel(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            validate_thread_parent_postgres(
                &mut transaction,
                command.channel_id.clone(),
                command.parent_message_id,
            )
            .await?;
            let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence = next_sequence + 1 where channel_id = $1 returning next_sequence - 1")
                .bind(*command.channel_id.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            let sender_display_name = DisplayName::new(
                sqlx::query_scalar::<_, String>("select display_name from users where id = $1")
                    .bind(*command.actor.as_uuid())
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
            sqlx::query("insert into messages (id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)")
                .bind(*message.id.as_uuid())
                .bind(*message.channel_id.as_uuid())
                .bind(message.parent_message_id.map(|id| *id.as_uuid()))
                .bind(*message.sender_id.as_uuid())
                .bind(message.sender_display_name.as_str())
                .bind(sequence)
                .bind(message.body.as_str())
                .bind(message.sent_at)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            persist_mentions_postgres(&mut transaction, &message).await?;
            crate::chatbot::memory::collection::mark_message!(
                transaction,
                true,
                message.id.as_uuid()
            );
            persist_attachments_postgres(&mut transaction, &message).await?;
            enqueue_message_postgres(&mut transaction, &message).await?;
            crate::chatbot::enqueue_postgres(&mut transaction, &message).await?;
            transaction.commit().await.map_err(sql_error)?;
            // The transaction borrows this connection; release before NOTIFY
            // takes another pool connection, including when the pool has size 1.
            drop(connection);
            if sqlx::query("select pg_notify('sproyt_messages', $1)")
                .bind(message.id.as_uuid().to_string())
                .execute(&self.pool)
                .await
                .is_err()
            {
                tracing::warn!(error_kind = "database_notify", message_id = %message.id.as_uuid(), "message persisted but realtime notification failed");
            }
            Ok(message)
        })
    }

    fn edit_message<'a>(&'a self, command: EditMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let row = sqlx::query("update messages set body=$1,edited_at=now() where id=$2 and sender_id=$3 and deleted_at is null returning id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at")
                .bind(command.body.as_str())
                .bind(*command.message_id.as_uuid())
                .bind(*command.actor.as_uuid())
                .fetch_optional(&mut *transaction).await.map_err(sql_error)?;
            let Some(row) = row else {
                let exists = sqlx::query_scalar::<_, i32>("select 1 from messages where id=$1")
                    .bind(*command.message_id.as_uuid())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                return Err(if exists.is_some() {
                    RepositoryError::PermissionDenied
                } else {
                    RepositoryError::NotFound
                });
            };
            let message = chat_message(row)?;
            sqlx::query("delete from message_mentions where message_id=$1")
                .bind(*message.id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            persist_mentions_postgres(&mut transaction, &message).await?;
            enqueue_message_postgres(&mut transaction, &message).await?;
            transaction.commit().await.map_err(sql_error)?;
            let event = ChatEvent::MessageEdited {
                message: message.clone(),
            };
            if let Ok(payload) = serde_json::to_string(&event)
                && sqlx::query("select pg_notify('sproyt_message_updates',$1)")
                    .bind(payload)
                    .execute(&self.pool)
                    .await
                    .is_err()
            {
                tracing::warn!(error_kind="database_notify", message_id=%message.id.as_uuid(), "message edited but realtime notification failed");
            }
            Ok(message)
        })
    }

    fn delete_message<'a>(&'a self, command: DeleteMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            // Serialize moderation against channel permission and circle role revocation.
            // The update below still evaluates the current predicate after acquiring these locks.
            sqlx::query("select r.user_id from messages msg join channels c on c.id=msg.channel_id join circle_memberships r on r.circle_id=c.circle_id where msg.id=$1 and r.user_id=$2 for share of r")
                .bind(*command.message_id.as_uuid()).bind(*command.actor.as_uuid())
                .fetch_optional(&mut *transaction).await.map_err(sql_error)?;
            sqlx::query("select m.user_id from messages msg join channels c on c.id=msg.channel_id join channel_memberships m on m.channel_id=c.id where msg.id=$1 and m.user_id=$2 for share of m")
                .bind(*command.message_id.as_uuid()).bind(*command.actor.as_uuid())
                .fetch_optional(&mut *transaction).await.map_err(sql_error)?;
            let row = sqlx::query("update messages set body='Meldinga er sletta.',edited_at=null,deleted_at=coalesce(deleted_at,now()) where id=$1 and (sender_id=$2 or exists(select 1 from channels c join channel_memberships m on m.channel_id=c.id where c.id=messages.channel_id and m.user_id=$3 and (m.role in ('owner','moderator') or (c.kind<>'private' and m.role='member' and exists(select 1 from circle_memberships r where r.circle_id=c.circle_id and r.user_id=$4 and r.role in ('owner','moderator')))))) returning id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at")
                .bind(*command.message_id.as_uuid())
                .bind(*command.actor.as_uuid())
                .bind(*command.actor.as_uuid()).bind(*command.actor.as_uuid())
                .fetch_optional(&mut *transaction).await.map_err(sql_error)?;
            let Some(row) = row else {
                let exists = sqlx::query_scalar::<_, i32>("select 1 from messages where id=$1")
                    .bind(*command.message_id.as_uuid())
                    .fetch_optional(&mut *transaction)
                    .await
                    .map_err(sql_error)?;
                return Err(if exists.is_some() {
                    RepositoryError::PermissionDenied
                } else {
                    RepositoryError::NotFound
                });
            };
            let message = chat_message(row)?;
            sqlx::query("delete from message_mentions where message_id=$1")
                .bind(*message.id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            sqlx::query("delete from message_reactions where message_id=$1")
                .bind(*message.id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            sqlx::query("delete from notification_outbox where message_id=$1")
                .bind(*message.id.as_uuid())
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            let event = ChatEvent::MessageDeleted {
                message: message.clone(),
            };
            if let Ok(payload) = serde_json::to_string(&event)
                && sqlx::query("select pg_notify('sproyt_message_updates',$1)")
                    .bind(payload)
                    .execute(&self.pool)
                    .await
                    .is_err()
            {
                tracing::warn!(error_kind="database_notify", message_id=%message.id.as_uuid(), "message deleted but realtime notification failed");
            }
            Ok(message)
        })
    }

    fn append_message_idempotent<'a>(
        &'a self,
        command: SendMessage,
        request_id: String,
    ) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut connection = acquire(&self.pool, PoolOperation::SendIdempotent)
                .await
                .map_err(sql_error)?;
            let mut transaction = connection.begin().await.map_err(sql_error)?;
            let reservation = sqlx::query("insert into command_receipts (principal_id, request_id) values ($1, $2) on conflict(principal_id, request_id) do nothing")
                .bind(*command.actor.as_uuid())
                .bind(&request_id)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if reservation.rows_affected() == 0 {
                let row = sqlx::query("select m.id, m.channel_id, m.parent_message_id, m.sender_id, m.sender_display_name, m.sequence, m.body, m.created_at from command_receipts r join messages m on m.id = r.message_id where r.principal_id = $1 and r.request_id = $2")
                    .bind(*command.actor.as_uuid())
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
                crate::chatbot::agent_images::authorize_postgres(
                    &mut transaction,
                    &command,
                    &request_id,
                )
                .await?;
            } else if request_id.starts_with("circle-place-roll:") {
                crate::chatbot::geoapify_roll::authorize_postgres(
                    &mut transaction,
                    &command,
                    &request_id,
                )
                .await?;
            } else if request_id.starts_with("circle-chat-agent:") {
                crate::chatbot::authorize_reply_postgres(&mut transaction, &command, &request_id)
                    .await?;
            } else {
                let membership: Option<String> = sqlx::query_scalar(
                    "select role from channel_memberships where channel_id = $1 and user_id = $2",
                )
                .bind(*command.channel_id.as_uuid())
                .bind(*command.actor.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?;
                let role = membership.as_deref().and_then(MembershipRole::parse);
                if !Policy::can_send_to_channel(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            validate_thread_parent_postgres(
                &mut transaction,
                command.channel_id.clone(),
                command.parent_message_id,
            )
            .await?;
            let sequence: i64 = sqlx::query_scalar("update channel_sequences set next_sequence = next_sequence + 1 where channel_id = $1 returning next_sequence - 1")
                .bind(*command.channel_id.as_uuid())
                .fetch_optional(&mut *transaction)
                .await
                .map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            // Sequence allocation may wait after the first authorization.
            // Recheck deadlines with the database clock while holding locks.
            if request_id.starts_with("circle-chat-agent:") {
                crate::chatbot::authorize_reply_postgres(&mut transaction, &command, &request_id)
                    .await?;
            }
            let sender_display_name = DisplayName::new(
                sqlx::query_scalar::<_, String>("select display_name from users where id = $1")
                    .bind(*command.actor.as_uuid())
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
            sqlx::query("insert into messages (id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at) values ($1, $2, $3, $4, $5, $6, $7, $8)")
                .bind(*message.id.as_uuid())
                .bind(*message.channel_id.as_uuid())
                .bind(message.parent_message_id.map(|id| *id.as_uuid()))
                .bind(*message.sender_id.as_uuid())
                .bind(message.sender_display_name.as_str())
                .bind(sequence)
                .bind(message.body.as_str())
                .bind(message.sent_at)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            persist_mentions_postgres(&mut transaction, &message).await?;
            crate::chatbot::memory::collection::mark_message!(
                transaction,
                true,
                message.id.as_uuid()
            );
            persist_attachments_postgres(&mut transaction, &message).await?;
            enqueue_message_postgres(&mut transaction, &message).await?;
            crate::chatbot::enqueue_postgres(&mut transaction, &message).await?;
            sqlx::query("update command_receipts set message_id = $1 where principal_id = $2 and request_id = $3")
                .bind(*message.id.as_uuid())
                .bind(*message.sender_id.as_uuid())
                .bind(&request_id)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            if request_id.starts_with("circle-agent-image:") {
                crate::chatbot::agent_images::finalize_postgres(
                    &mut transaction,
                    &message,
                    &request_id,
                )
                .await?;
            }
            transaction.commit().await.map_err(sql_error)?;
            drop(connection);
            if sqlx::query("select pg_notify('sproyt_messages', $1)")
                .bind(message.id.as_uuid().to_string())
                .execute(&self.pool)
                .await
                .is_err()
            {
                tracing::warn!(error_kind = "database_notify", message_id = %message.id.as_uuid(), "message persisted but realtime notification failed");
            }
            Ok(message)
        })
    }

    fn load_message<'a>(&'a self, id: MessageId) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let row = sqlx::query("select id, channel_id, parent_message_id, sender_id, sender_display_name, sequence, body, created_at, edited_at, deleted_at from messages where id = $1")
                .bind(*id.as_uuid())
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
            let allowed = sqlx::query_scalar::<_, i32>("select 1 from messages root join channel_memberships cm on cm.channel_id=root.channel_id and cm.user_id=$1 where root.id=$2 and root.parent_message_id is null")
                .bind(*actor.as_uuid()).bind(*root_message_id.as_uuid())
                .fetch_optional(&self.pool).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at from messages where id=$1 or parent_message_id=$1 order by parent_message_id nulls first,sequence")
                .bind(*root_message_id.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(chat_message).collect()
        })
    }

    fn list_thread_summaries<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<crate::domain::ThreadSummary>> {
        Box::pin(async move {
            let allowed = sqlx::query_scalar::<_, i32>(
                "select 1 from channel_memberships where channel_id=$1 and user_id=$2",
            )
            .bind(*channel_id.as_uuid())
            .bind(*actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select r.parent_message_id,count(*) filter(where r.deleted_at is null) as reply_count,count(*) filter(where r.deleted_at is null and r.sequence>coalesce(trm.last_read_sequence,0) and r.sender_id<>$1) as unread_count,max(r.sequence) as latest_sequence from messages r left join thread_read_markers trm on trm.root_message_id=r.parent_message_id and trm.user_id=$1 where r.channel_id=$2 and r.parent_message_id is not null group by r.parent_message_id order by max(r.sequence)")
                .bind(*actor.as_uuid()).bind(*channel_id.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(thread_summary_postgres).collect()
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
            let allowed = sqlx::query_scalar::<_, i32>(
                "select 1 from channel_memberships where channel_id=$1 and user_id=$2",
            )
            .bind(*channel_id.as_uuid())
            .bind(*actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if root_ids.is_empty() {
                return Ok(Vec::new());
            }
            let ids: Vec<_> = root_ids.iter().map(|id| *id.as_uuid()).collect();
            let rows = sqlx::query("select m.id, case when m.deleted_at is null then m.sender_display_name end as author, case when m.deleted_at is null then left(m.body,512) end as preview_body, case when m.deleted_at is null then m.created_at end as sent_at, (m.deleted_at is not null) as deleted from messages m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=$1 where m.channel_id=$2 and m.id=any($3) and m.parent_message_id is null and exists (select 1 from messages r where r.parent_message_id=m.id and r.channel_id=m.channel_id)")
                .bind(*actor.as_uuid()).bind(*channel_id.as_uuid()).bind(ids).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter()
                .map(|row| {
                    Ok(crate::domain::ThreadRootPreview::from_parts(
                        MessageId::from_uuid(row.try_get("id").map_err(storage)?),
                        row.try_get("author").map_err(storage)?,
                        row.try_get("preview_body").map_err(storage)?,
                        row.try_get("sent_at").map_err(storage)?,
                        row.try_get("deleted").map_err(storage)?,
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
            sqlx::query("with limits as (select key::uuid as channel_id,value::bigint as cutoff from jsonb_each_text($1::jsonb))
                update channel_memberships as cm set last_read_sequence = (
                    select max(m.sequence) from messages m where m.channel_id=cm.channel_id and m.sequence<=limits.cutoff
                ) from limits where cm.channel_id=limits.channel_id and cm.user_id=$2
                  and exists(select 1 from messages m where m.channel_id=cm.channel_id and m.sequence>cm.last_read_sequence and m.sequence<=limits.cutoff)").bind(&limits).bind(*actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("with limits as (select key::uuid as channel_id,value::bigint as cutoff from jsonb_each_text($1::jsonb))
                insert into thread_read_markers(root_message_id,user_id,last_read_sequence,updated_at)
                select m.parent_message_id,cm.user_id,max(m.sequence),now() from limits
                join channel_memberships cm on cm.channel_id=limits.channel_id and cm.user_id=$2
                join messages m on m.channel_id=cm.channel_id and m.sequence<=limits.cutoff
                where m.parent_message_id is not null group by m.parent_message_id,cm.user_id
                on conflict(root_message_id,user_id) do update set last_read_sequence=excluded.last_read_sequence,updated_at=excluded.updated_at
                where thread_read_markers.last_read_sequence<excluded.last_read_sequence").bind(&limits).bind(*actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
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
            let latest: Option<i64> = sqlx::query_scalar("select max(reply.sequence) from messages root join channel_memberships cm on cm.channel_id=root.channel_id and cm.user_id=$1 left join messages reply on reply.parent_message_id=root.id where root.id=$2 and root.parent_message_id is null")
                .bind(*actor.as_uuid()).bind(*root_message_id.as_uuid()).fetch_optional(&mut *tx).await.map_err(sql_error)?.flatten();
            let latest = latest.ok_or(RepositoryError::NotFound)?;
            let requested = i64::try_from(u64::from(sequence)).map_err(storage)?;
            if requested > latest {
                return Err(RepositoryError::NotFound);
            }
            sqlx::query("insert into thread_read_markers(root_message_id,user_id,last_read_sequence) values($1,$2,$3) on conflict(root_message_id,user_id) do update set last_read_sequence=greatest(thread_read_markers.last_read_sequence,excluded.last_read_sequence),updated_at=now()")
                .bind(*root_message_id.as_uuid()).bind(*actor.as_uuid()).bind(requested).execute(&mut *tx).await.map_err(sql_error)?;
            let row = sqlx::query("select r.parent_message_id,count(*) filter(where r.deleted_at is null) as reply_count,count(*) filter(where r.deleted_at is null and r.sequence>trm.last_read_sequence and r.sender_id<>$1) as unread_count,max(r.sequence) as latest_sequence from messages r join thread_read_markers trm on trm.root_message_id=r.parent_message_id and trm.user_id=$1 where r.parent_message_id=$2 group by r.parent_message_id,trm.last_read_sequence")
                .bind(*actor.as_uuid()).bind(*root_message_id.as_uuid()).fetch_one(&mut *tx).await.map_err(sql_error)?;
            let summary = thread_summary_postgres(row)?;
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
            let allowed = sqlx::query_scalar::<_, i32>(
                "select 1 from channel_memberships where channel_id=$1 and user_id=$2",
            )
            .bind(*channel_id.as_uuid())
            .bind(*actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select r.message_id,r.emoji,r.user_id from message_reactions r join messages m on m.id=r.message_id where m.channel_id=$1 order by r.message_id,r.emoji,r.created_at,r.user_id")
                .bind(*channel_id.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            let mut grouped = std::collections::BTreeMap::<(MessageId, String), Vec<UserId>>::new();
            for row in rows {
                let message_id = MessageId::from_uuid(row.try_get("message_id").map_err(storage)?);
                let emoji = row.try_get::<String, _>("emoji").map_err(storage)?;
                let user_id = UserId::from_uuid(row.try_get("user_id").map_err(storage)?);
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
            let channel: Option<uuid::Uuid> = sqlx::query_scalar("select m.channel_id from messages m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=$1 where m.id=$2 and m.deleted_at is null")
                .bind(*actor.as_uuid()).bind(*message_id.as_uuid()).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let channel_id =
                ChannelId::from_uuid(channel.ok_or(RepositoryError::PermissionDenied)?);
            let inserted = sqlx::query("insert into message_reactions(message_id,user_id,emoji,created_at) values($1,$2,$3,$4) on conflict(message_id,user_id,emoji) do nothing")
                .bind(*message_id.as_uuid()).bind(*actor.as_uuid()).bind(&emoji).bind(chrono::Utc::now()).execute(&mut *tx).await.map_err(sql_error)?.rows_affected() == 1;
            if inserted {
                super::circle_emojis::require_circle_emoji!(tx, true, channel_id, &emoji);
            } else {
                sqlx::query(
                    "delete from message_reactions where message_id=$1 and user_id=$2 and emoji=$3",
                )
                .bind(*message_id.as_uuid())
                .bind(*actor.as_uuid())
                .bind(&emoji)
                .execute(&mut *tx)
                .await
                .map_err(sql_error)?;
            }
            let count: i64 = sqlx::query_scalar(
                "select count(*) from message_reactions where message_id=$1 and emoji=$2",
            )
            .bind(*message_id.as_uuid())
            .bind(&emoji)
            .fetch_one(&mut *tx)
            .await
            .map_err(sql_error)?;
            let change = crate::domain::MessageReactionChange {
                message_id,
                channel_id,
                user_id: actor,
                emoji,
                added: inserted,
                count: u32::try_from(count).map_err(storage)?,
            };
            tx.commit().await.map_err(sql_error)?;
            let event = ChatEvent::MessageReactionChanged {
                change: change.clone(),
            };
            if let Ok(payload) = serde_json::to_string(&event)
                && sqlx::query("select pg_notify('sproyt_reactions', $1)")
                    .bind(payload)
                    .execute(&self.pool)
                    .await
                    .is_err()
            {
                tracing::warn!(error_kind = "database_notify", message_id = %change.message_id.as_uuid(), "reaction persisted but realtime notification failed");
            }
            Ok(change)
        })
    }

    fn latest_sequence<'a>(
        &'a self,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, ChannelSequence> {
        Box::pin(async move {
            let latest: Option<i64> =
                sqlx::query_scalar("select max(sequence) from messages where channel_id = $1")
                    .bind(*channel_id.as_uuid())
                    .fetch_one(&self.pool)
                    .await
                    .map_err(sql_error)?;
            ChannelSequence::try_from(latest.unwrap_or(0)).map_err(storage)
        })
    }

    fn mark_read<'a>(&'a self, command: MarkRead) -> RepositoryFuture<'a, Membership> {
        Box::pin(async move {
            let latest: Option<i64> =
                sqlx::query_scalar("select max(sequence) from messages where channel_id = $1")
                    .bind(*command.channel_id.as_uuid())
                    .fetch_one(&self.pool)
                    .await
                    .map_err(sql_error)?;
            let requested = i64::try_from(u64::from(command.sequence)).map_err(storage)?;
            if requested > latest.unwrap_or(0) {
                return Err(RepositoryError::NotFound);
            }
            let result = sqlx::query("update channel_memberships set last_read_sequence = greatest(last_read_sequence, $1) where channel_id = $2 and user_id = $3")
                .bind(requested)
                .bind(*command.channel_id.as_uuid())
                .bind(*command.actor.as_uuid())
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
            let rows = sqlx::query("select m.id,m.channel_id,m.parent_message_id,m.sender_id,m.sender_display_name,m.sequence,m.body,m.created_at,c.name as channel_name,mm.read_at from message_mentions mm join messages m on m.id=mm.message_id join channels c on c.id=m.channel_id join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=mm.mentioned_user_id where mm.mentioned_user_id=$1 order by m.created_at desc limit 200")
                .bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter().map(inbox_mention).collect()
        })
    }

    fn mark_mention_read<'a>(
        &'a self,
        actor: UserId,
        message_id: MessageId,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let result = sqlx::query("update message_mentions set read_at=coalesce(read_at,now()) where message_id=$1 and mentioned_user_id=$2")
                .bind(*message_id.as_uuid()).bind(*actor.as_uuid())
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
            let allowed: Option<i32> = sqlx::query_scalar("select 1 from messages m join channel_memberships cm on cm.channel_id=m.channel_id and cm.user_id=$1 join message_mentions mm on mm.message_id=m.id and mm.mentioned_user_id=$2 where m.id=$3")
                .bind(*actor.as_uuid()).bind(*assignee_id.as_uuid()).bind(*source_message_id.as_uuid())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(process_id) = process_link_id {
                let linked: Option<i32> = sqlx::query_scalar("select 1 from process_links p join messages m on m.channel_id=p.channel_id where p.id=$1 and m.id=$2")
                    .bind(process_id).bind(*source_message_id.as_uuid())
                    .fetch_optional(&mut *tx).await.map_err(sql_error)?;
                if linked.is_none() {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            sqlx::query("insert into user_tasks(id,source_message_id,assignee_id,created_by,process_link_id,title) values($1,$2,$3,$4,$5,$6)")
                .bind(id).bind(*source_message_id.as_uuid()).bind(*assignee_id.as_uuid())
                .bind(*actor.as_uuid()).bind(process_link_id).bind(title)
                .execute(&mut *tx).await.map_err(sql_error)?;
            let row = sqlx::query("select t.*,m.channel_id,c.name as channel_name from user_tasks t join messages m on m.id=t.source_message_id join channels c on c.id=m.channel_id where t.id=$1")
                .bind(id).fetch_one(&mut *tx).await.map_err(sql_error)?;
            tx.commit().await.map_err(sql_error)?;
            user_task(row)
        })
    }

    fn list_tasks<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<UserTask>> {
        Box::pin(async move {
            let rows = sqlx::query("select t.*,m.channel_id,c.name as channel_name from user_tasks t join messages m on m.id=t.source_message_id join channels c on c.id=m.channel_id where t.assignee_id=$1 order by case t.status when 'open' then 0 else 1 end,t.created_at desc")
                .bind(*actor.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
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
            let row = sqlx::query("update user_tasks set status=$1,completed_at=case when $2 then now() else null end where id=$3 and assignee_id=$4 returning id")
                .bind(if done { "done" } else { "open" }).bind(done).bind(task_id).bind(*actor.as_uuid())
                .fetch_optional(&self.pool).await.map_err(sql_error)?
                .ok_or(RepositoryError::NotFound)?;
            let row = sqlx::query("select t.*,m.channel_id,c.name as channel_name from user_tasks t join messages m on m.id=t.source_message_id join channels c on c.id=m.channel_id where t.id=$1")
                .bind(row.try_get::<uuid::Uuid,_>("id").map_err(storage)?).fetch_one(&self.pool).await.map_err(sql_error)?;
            user_task(row)
        })
    }

    fn subscribe_messages(&self) -> Option<broadcast::Receiver<MessageId>> {
        Some(self.messages.subscribe())
    }

    fn subscribe_reactions(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        Some(self.reactions.subscribe())
    }

    fn subscribe_message_updates(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        Some(self.message_updates.subscribe())
    }
    fn subscribe_channel_updates(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        Some(self.channel_updates.subscribe())
    }

    fn subscribe_presence(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        Some(self.presence.subscribe())
    }

    fn register_presence<'a>(
        &'a self,
        lease: PresenceLease,
        ttl: std::time::Duration,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let expires_at = Utc::now() + Duration::from_std(ttl).map_err(storage)?;
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            lock_presence(&mut tx, &lease.channel_id, &lease.participant_id).await?;
            sqlx::query("delete from presence_leases where channel_id=$1 and user_id=$2 and expires_at <= now()")
                .bind(*lease.channel_id.as_uuid()).bind(*lease.participant_id.as_uuid())
                .execute(&mut *tx).await.map_err(sql_error)?;
            let was_present: bool = sqlx::query_scalar("select exists(select 1 from presence_leases where channel_id=$1 and user_id=$2 and expires_at > now())")
                .bind(*lease.channel_id.as_uuid()).bind(*lease.participant_id.as_uuid())
                .fetch_one(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into presence_leases(channel_id,user_id,connection_id,expires_at) values($1,$2,$3,$4) on conflict(connection_id) do update set expires_at=excluded.expires_at")
                .bind(*lease.channel_id.as_uuid()).bind(*lease.participant_id.as_uuid())
                .bind(lease.connection_id).bind(expires_at)
                .execute(&mut *tx).await.map_err(sql_error)?;
            if !was_present {
                notify_presence(
                    &mut tx,
                    ChatEvent::ParticipantJoined {
                        channel_id: lease.channel_id,
                        participant_id: lease.participant_id,
                    },
                )
                .await?;
            }
            tx.commit().await.map_err(sql_error)
        })
    }

    fn renew_presence<'a>(
        &'a self,
        leases: Vec<PresenceLease>,
        ttl: std::time::Duration,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let expires_at = Utc::now() + Duration::from_std(ttl).map_err(storage)?;
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            for lease in leases {
                sqlx::query("update presence_leases set expires_at=$1 where connection_id=$2 and channel_id=$3 and user_id=$4")
                    .bind(expires_at).bind(lease.connection_id)
                    .bind(*lease.channel_id.as_uuid()).bind(*lease.participant_id.as_uuid())
                    .execute(&mut *tx).await.map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)
        })
    }

    fn unregister_presence<'a>(&'a self, lease: PresenceLease) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            lock_presence(&mut tx, &lease.channel_id, &lease.participant_id).await?;
            let removed = sqlx::query("delete from presence_leases where connection_id=$1 and channel_id=$2 and user_id=$3")
                .bind(lease.connection_id).bind(*lease.channel_id.as_uuid())
                .bind(*lease.participant_id.as_uuid())
                .execute(&mut *tx).await.map_err(sql_error)?.rows_affected() > 0;
            let remains: bool = sqlx::query_scalar("select exists(select 1 from presence_leases where channel_id=$1 and user_id=$2 and expires_at > now())")
                .bind(*lease.channel_id.as_uuid()).bind(*lease.participant_id.as_uuid())
                .fetch_one(&mut *tx).await.map_err(sql_error)?;
            if removed && !remains {
                notify_presence(
                    &mut tx,
                    ChatEvent::ParticipantLeft {
                        channel_id: lease.channel_id,
                        participant_id: lease.participant_id,
                    },
                )
                .await?;
            }
            tx.commit().await.map_err(sql_error)
        })
    }

    fn expire_presence(&self) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            let expired: Vec<(Uuid, Uuid)> = sqlx::query_as(
                "select distinct channel_id,user_id from presence_leases where expires_at <= now() limit 1000"
            ).fetch_all(&self.pool).await.map_err(sql_error)?;
            let mut seen = HashSet::new();
            for (channel_uuid, user_uuid) in expired {
                if !seen.insert((channel_uuid, user_uuid)) {
                    continue;
                }
                let channel_id = ChannelId::from_uuid(channel_uuid);
                let participant_id = UserId::from_uuid(user_uuid);
                let mut tx = self.pool.begin().await.map_err(sql_error)?;
                lock_presence(&mut tx, &channel_id, &participant_id).await?;
                let removed = sqlx::query("delete from presence_leases where channel_id=$1 and user_id=$2 and expires_at <= now()")
                    .bind(channel_uuid).bind(user_uuid).execute(&mut *tx).await.map_err(sql_error)?.rows_affected() > 0;
                let remains: bool = sqlx::query_scalar("select exists(select 1 from presence_leases where channel_id=$1 and user_id=$2 and expires_at > now())")
                    .bind(channel_uuid).bind(user_uuid).fetch_one(&mut *tx).await.map_err(sql_error)?;
                if removed && !remains {
                    notify_presence(
                        &mut tx,
                        ChatEvent::ParticipantLeft {
                            channel_id,
                            participant_id,
                        },
                    )
                    .await?;
                }
                tx.commit().await.map_err(sql_error)?;
            }
            Ok(())
        })
    }
}

async fn lock_presence(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    channel_id: &ChannelId,
    participant_id: &UserId,
) -> Result<(), RepositoryError> {
    sqlx::query("select pg_advisory_xact_lock(hashtextextended($1::text || ':' || $2::text, 0))")
        .bind(*channel_id.as_uuid())
        .bind(*participant_id.as_uuid())
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    Ok(())
}

async fn notify_presence(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    event: ChatEvent,
) -> Result<(), RepositoryError> {
    let payload = serde_json::to_string(&event).map_err(storage)?;
    sqlx::query("select pg_notify('sproyt_presence', $1)")
        .bind(payload)
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    Ok(())
}

impl ProcessRepository for PostgresChatRepository {
    fn circle_processes<'a>(
        &'a self,
        query: crate::process::CircleProcessQuery,
    ) -> ProcessRepositoryFuture<'a, crate::process::CircleProcessPage> {
        Box::pin(crate::process::overview::list_postgres(&self.pool, query))
    }

    fn configure_task_route<'a>(
        &'a self,
        command: crate::process::ConfigureTaskRoute,
    ) -> ProcessRepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let binding: Option<Uuid> = sqlx::query_scalar("select b.id from channel_process_bindings b join channels source on source.id=b.channel_id join channels target on target.id=$1 and target.circle_id=source.circle_id join circle_memberships m on m.circle_id=source.circle_id and m.user_id=$2 and m.role='owner' where b.channel_id=$3 and b.process_key=$4")
                .bind(*command.task_channel_id.as_uuid()).bind(*command.actor.as_uuid())
                .bind(*command.source_channel_id.as_uuid()).bind(&command.process_key)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let binding = binding.ok_or(RepositoryError::PermissionDenied)?;
            sqlx::query("insert into channel_task_routes(id,binding_id,channel_id,task_key,process_role,enabled) values($1,$2,$3,$4,$5,$6) on conflict(binding_id,task_key,process_role) do update set channel_id=excluded.channel_id,enabled=excluded.enabled")
                .bind(Uuid::now_v7()).bind(binding).bind(*command.task_channel_id.as_uuid())
                .bind(&command.task_key).bind(&command.process_role).bind(command.enabled)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'process.task_route_changed','channel',$2,$3)")
                .bind(*command.actor.as_uuid()).bind(command.source_channel_id.to_string())
                .bind(serde_json::json!({"process_key":command.process_key,"task_key":command.task_key,"process_role":command.process_role,"task_channel_id":command.task_channel_id,"enabled":command.enabled}))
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
            let allowed: Option<i32> = sqlx::query_scalar("select 1 from work_applications a join circle_memberships m on m.circle_id=a.owner_circle_id and m.user_id=$1 and m.role='owner' join users u on u.id=$2 and u.kind='human' where a.id=$3")
                .bind(*command.actor.as_uuid()).bind(*command.user_id.as_uuid()).bind(command.application_id)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if command.enabled {
                sqlx::query("insert into application_process_roles(application_id,user_id,process_role) values($1,$2,$3) on conflict do nothing")
                    .bind(command.application_id).bind(*command.user_id.as_uuid()).bind(&command.process_role)
                    .execute(&mut *tx).await.map_err(sql_error)?;
            } else {
                sqlx::query("delete from application_process_roles where application_id=$1 and user_id=$2 and process_role=$3")
                    .bind(command.application_id).bind(*command.user_id.as_uuid()).bind(&command.process_role)
                    .execute(&mut *tx).await.map_err(sql_error)?;
            }
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'work.process_role_changed','work_application',$2,$3)")
                .bind(*command.actor.as_uuid()).bind(command.application_id.to_string())
                .bind(serde_json::json!({"user_id":command.user_id,"process_role":command.process_role,"enabled":command.enabled}))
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
            let allowed: Option<i32> = sqlx::query_scalar("select 1 from work_applications a join circle_memberships m on m.circle_id=a.owner_circle_id and m.user_id=$1 and m.role='owner' join users u on u.id=$2 and u.kind='human' where a.id=$3")
                .bind(*command.actor.as_uuid()).bind(*command.user_id.as_uuid()).bind(command.application_id)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into application_processors(application_id,user_id,can_review,can_export,can_start_development) values($1,$2,$3,$4,$5) on conflict(application_id,user_id) do update set can_review=excluded.can_review,can_export=excluded.can_export,can_start_development=excluded.can_start_development")
                .bind(command.application_id).bind(*command.user_id.as_uuid())
                .bind(command.can_review).bind(command.can_export).bind(command.can_start_development)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'work.processor_changed','work_application',$2,$3)")
                .bind(*command.actor.as_uuid()).bind(command.application_id.to_string())
                .bind(serde_json::json!({"user_id":command.user_id,"can_review":command.can_review,"can_export":command.can_export,"can_start_development":command.can_start_development}))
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
            let owner: Option<i32> = sqlx::query_scalar("select 1 from circle_memberships where circle_id=$1 and user_id=$2 and role='owner'")
                .bind(*command.circle_id.as_uuid()).bind(*command.actor.as_uuid())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if owner.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let row = sqlx::query("insert into work_applications(id,owner_circle_id,key,name,enabled,updated_by) values($1,$2,$3,$4,$5,$6) on conflict(key) do update set name=excluded.name,enabled=excluded.enabled,updated_by=excluded.updated_by,updated_at=now() where work_applications.owner_circle_id=excluded.owner_circle_id returning id,key,name")
                .bind(Uuid::now_v7()).bind(*command.circle_id.as_uuid()).bind(&command.key)
                .bind(command.name.trim()).bind(command.enabled).bind(*command.actor.as_uuid())
                .fetch_optional(&mut *tx).await.map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            tx.commit().await.map_err(sql_error)?;
            Ok(crate::process::WorkApplication {
                id: row.try_get("id").map_err(storage)?,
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
            let binding: Option<Uuid> = sqlx::query_scalar("select b.id from channel_process_bindings b join channels c on c.id=b.channel_id join work_applications a on a.id=$1 and a.owner_circle_id=c.circle_id join circle_memberships m on m.circle_id=c.circle_id and m.user_id=$2 and m.role='owner' where b.channel_id=$3 and b.process_key=$4")
                .bind(command.application_id).bind(*command.actor.as_uuid())
                .bind(*command.channel_id.as_uuid()).bind(&command.process_key)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let binding = binding.ok_or(RepositoryError::PermissionDenied)?;
            if command.enabled {
                sqlx::query("insert into channel_process_applications(binding_id,application_id) values($1,$2) on conflict do nothing")
                    .bind(binding).bind(command.application_id).execute(&mut *tx).await.map_err(sql_error)?;
            } else {
                sqlx::query("delete from channel_process_applications where binding_id=$1 and application_id=$2")
                    .bind(binding).bind(command.application_id).execute(&mut *tx).await.map_err(sql_error)?;
            }
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'work.application_binding_changed','work_application',$2,$3)")
                .bind(*command.actor.as_uuid()).bind(command.application_id.to_string())
                .bind(serde_json::json!({"channel_id":command.channel_id,"process_key":command.process_key,"enabled":command.enabled}))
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
                "select role from channel_memberships where channel_id=$1 and user_id=$2",
            )
            .bind(*channel_id.as_uuid())
            .bind(*actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            if !Policy::can_send_to_channel(
                role.as_deref().and_then(MembershipRole::parse).as_ref(),
            ) {
                return Err(RepositoryError::PermissionDenied);
            }
            let rows = sqlx::query("select a.id,a.key,a.name from channel_process_bindings b join channel_process_applications ca on ca.binding_id=b.id join work_applications a on a.id=ca.application_id and a.enabled where b.channel_id=$1 and b.process_key=$2 and b.enabled order by a.name,a.id")
                .bind(*channel_id.as_uuid()).bind(process_key).fetch_all(&self.pool).await.map_err(sql_error)?;
            rows.into_iter()
                .map(|row| {
                    Ok(crate::process::WorkApplication {
                        id: row.try_get("id").map_err(storage)?,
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
            let owner: Option<i32> = sqlx::query_scalar(
                "select 1 from channels c join circle_memberships m on m.circle_id=c.circle_id and m.user_id=$1 and m.role='owner' where c.id=$2",
            )
            .bind(*command.actor.as_uuid())
            .bind(*command.channel_id.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            if owner.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into channel_process_bindings(id,channel_id,process_key,namespace,definition_name,definition_version,enabled,updated_by) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(channel_id,process_key) do update set namespace=excluded.namespace,definition_name=excluded.definition_name,definition_version=excluded.definition_version,enabled=excluded.enabled,revision=channel_process_bindings.revision+1,updated_by=excluded.updated_by,updated_at=now()")
                .bind(Uuid::now_v7()).bind(*command.channel_id.as_uuid()).bind(&command.process_key)
                .bind(&command.namespace).bind(&command.definition_name).bind(&command.definition_version)
                .bind(command.enabled).bind(*command.actor.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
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
                 and f.feature='heart.event-planning' and f.enabled \
                 where m.channel_id=$1 and m.user_id=$2",
            )
            .bind(*command.channel_id.as_uuid())
            .bind(*command.actor.as_uuid())
            .fetch_optional(&mut *tx)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(MembershipRole::parse);
            if !Policy::can_start_process(role.as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(row) = sqlx::query("select id,channel_id,heart_instance_id,namespace,definition_name,definition_version,status from process_links where initiated_by=$1 and request_id=$2")
                .bind(*command.actor.as_uuid()).bind(&command.request_id).fetch_optional(&mut *tx).await.map_err(sql_error)? {
                if row.try_get::<Uuid,_>("channel_id").map_err(storage)? != *command.channel_id.as_uuid() {
                    return Err(RepositoryError::Conflict);
                }
                tx.commit().await.map_err(sql_error)?;
                return process_link_from_postgres(row, command.channel_id, command.actor);
            }
            let bound: Option<i32> = sqlx::query_scalar("select 1 from channel_process_bindings where channel_id=$1 and namespace=$2 and definition_name=$3 and definition_version=coalesce($4,'') and enabled")
                .bind(*command.channel_id.as_uuid()).bind(&command.namespace).bind(&command.definition_name)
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
            sqlx::query("insert into process_links(id,channel_id,namespace,definition_name,definition_version,initiated_by,request_id,created_at,updated_at) values($1,$2,$3,$4,$5,$6,$7,$8,$8)")
                .bind(link_id.as_uuid()).bind(*command.channel_id.as_uuid()).bind(&command.namespace)
                .bind(&command.definition_name).bind(&command.definition_version).bind(*command.actor.as_uuid())
                .bind(&command.request_id).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_outbox(id,process_link_id,operation,payload,available_at,created_at) values($1,$2,'start',$3,$4,$4)")
                .bind(outbox_id.as_uuid()).bind(link_id.as_uuid()).bind(serde_json::to_value(&operation).map_err(storage)?)
                .bind(now).execute(&mut *tx).await.map_err(sql_error)?;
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
            if let Some(existing) = sqlx::query_scalar::<_, Uuid>("select outbox_id from process_command_receipts where actor_id=$1 and request_id=$2")
                .bind(*command.actor.as_uuid()).bind(&command.request_id).fetch_optional(&mut *tx).await.map_err(sql_error)? {
                tx.commit().await.map_err(sql_error)?;
                return Ok(OutboxId::from_uuid(existing));
            }
            let access: Option<(String, String)> = sqlx::query_as("select p.namespace,m.role from process_links p join channels c on c.id=p.channel_id join channel_memberships m on m.channel_id=c.id and m.user_id=$1 join circle_features f on f.circle_id=c.circle_id and f.feature='heart.event-planning' and f.enabled where p.id=$2")
                .bind(*command.actor.as_uuid()).bind(command.process_link_id.as_uuid())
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
            sqlx::query("insert into process_outbox(id,process_link_id,operation,payload,available_at,created_at) values($1,$2,'correlate',$3,$4,$4)")
                .bind(outbox_id.as_uuid()).bind(command.process_link_id.as_uuid()).bind(serde_json::to_value(&operation).map_err(storage)?)
                .bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_command_receipts(actor_id,request_id,process_link_id,outbox_id,command_type,created_at) values($1,$2,$3,$4,'correlate',$5)")
                .bind(*command.actor.as_uuid()).bind(command.request_id).bind(command.process_link_id.as_uuid())
                .bind(outbox_id.as_uuid()).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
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
            let row = sqlx::query("select p.id,p.channel_id,p.heart_instance_id,p.namespace,p.definition_name,p.definition_version,p.initiated_by,p.status,m.role from process_links p join channel_memberships m on m.channel_id=p.channel_id and m.user_id=$1 where p.id=$2")
                .bind(*actor.as_uuid()).bind(process_link_id.as_uuid())
                .fetch_optional(&self.pool).await.map_err(sql_error)?
                .ok_or(RepositoryError::PermissionDenied)?;
            let role: String = row.try_get("role").map_err(storage)?;
            if !Policy::can_read_channel(MembershipRole::parse(&role).as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            let process = ProcessLink {
                id: ProcessLinkId::from_uuid(row.try_get("id").map_err(storage)?),
                channel_id: ChannelId::from_uuid(row.try_get("channel_id").map_err(storage)?),
                heart_instance_id: row.try_get("heart_instance_id").map_err(storage)?,
                namespace: row.try_get("namespace").map_err(storage)?,
                definition_name: row.try_get("definition_name").map_err(storage)?,
                definition_version: row.try_get("definition_version").map_err(storage)?,
                initiated_by: UserId::from_uuid(row.try_get("initiated_by").map_err(storage)?),
                status: row.try_get("status").map_err(storage)?,
            };
            let rows = sqlx::query("select id,event_type,payload,actor_id,occurred_at from process_events where process_link_id=$1 order by occurred_at,id")
                .bind(process_link_id.as_uuid()).fetch_all(&self.pool).await.map_err(sql_error)?;
            let events = rows
                .into_iter()
                .map(|row| {
                    Ok(ProcessEvent {
                        id: row.try_get("id").map_err(storage)?,
                        event_type: row.try_get("event_type").map_err(storage)?,
                        payload: row.try_get("payload").map_err(storage)?,
                        actor_id: UserId::from_uuid(row.try_get("actor_id").map_err(storage)?),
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
            if let Some(existing) = sqlx::query_scalar::<_, Uuid>("select outbox_id from process_command_receipts where actor_id=$1 and request_id=$2")
                .bind(*command.actor.as_uuid()).bind(&command.request_id).fetch_optional(&mut *tx).await.map_err(sql_error)? {
                tx.commit().await.map_err(sql_error)?;
                return Ok(OutboxId::from_uuid(existing));
            }
            let access: Option<(Uuid, String)> = sqlx::query_as("select p.heart_instance_id,m.role from process_links p join channels c on c.id=p.channel_id join channel_memberships m on m.channel_id=c.id and m.user_id=$1 join circle_features f on f.circle_id=c.circle_id and f.feature='heart.event-planning' and f.enabled where p.id=$2")
                .bind(*command.actor.as_uuid()).bind(command.process_link_id.as_uuid()).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let (instance_id, role) = access.ok_or(RepositoryError::PermissionDenied)?;
            if !Policy::can_read_channel(MembershipRole::parse(&role).as_ref()) {
                return Err(RepositoryError::PermissionDenied);
            }
            let outbox_id = OutboxId::generate();
            let now = Utc::now();
            let operation = OutboxOperation::Inspect { instance_id };
            sqlx::query("insert into process_outbox(id,process_link_id,operation,payload,available_at,created_at) values($1,$2,'inspect',$3,$4,$4)")
                .bind(outbox_id.as_uuid()).bind(command.process_link_id.as_uuid()).bind(serde_json::to_value(&operation).map_err(storage)?)
                .bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_command_receipts(actor_id,request_id,process_link_id,outbox_id,command_type,created_at) values($1,$2,$3,$4,'inspect',$5)")
                .bind(*command.actor.as_uuid()).bind(command.request_id).bind(command.process_link_id.as_uuid())
                .bind(outbox_id.as_uuid()).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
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
                "select role from circle_memberships where circle_id=$1 and user_id=$2",
            )
            .bind(*command.circle_id.as_uuid())
            .bind(*command.actor.as_uuid())
            .fetch_optional(&self.pool)
            .await
            .map_err(sql_error)?;
            let role = role.as_deref().and_then(CircleRole::parse);
            if !matches!(role, Some(CircleRole::Owner)) {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("insert into circle_features(circle_id,feature,enabled,updated_by,updated_at) values($1,$2,$3,$4,$5) on conflict(circle_id,feature) do update set enabled=excluded.enabled,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
                .bind(*command.circle_id.as_uuid()).bind(command.feature).bind(command.enabled)
                .bind(*command.actor.as_uuid()).bind(Utc::now()).execute(&self.pool).await.map_err(sql_error)?;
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
            let row = sqlx::query("select id,process_link_id,payload,attempts from process_outbox where (status='pending' or (status='leased' and lease_until<$1)) and available_at<=$1 order by created_at for update skip locked limit 1")
                .bind(now).fetch_optional(&mut *tx).await.map_err(sql_error)?;
            let Some(row) = row else {
                tx.commit().await.map_err(sql_error)?;
                return Ok(None);
            };
            let id: Uuid = row.try_get("id").map_err(storage)?;
            let lease_until = now + chrono::Duration::from_std(lease_for).map_err(storage)?;
            sqlx::query("update process_outbox set status='leased',lease_until=$1,attempts=attempts+1 where id=$2")
                .bind(lease_until).bind(id).execute(&mut *tx).await.map_err(sql_error)?;
            let mut job = outbox_from_postgres(&row)?;
            job.attempts += 1;
            tx.commit().await.map_err(sql_error)?;
            Ok(Some(job))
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
            sqlx::query("update process_links set heart_instance_id=$1,status='active',updated_at=$2 where id=$3 and (heart_instance_id is null or heart_instance_id=$1)")
                .bind(result.instance_id).bind(now).bind(job.process_link_id.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values($1,$2,'started','process.started',$3,(select initiated_by from process_links where id=$2),$4) on conflict(process_link_id,event_key) do nothing")
                .bind(Uuid::now_v7()).bind(job.process_link_id.as_uuid()).bind(serde_json::json!({"instance_id": result.instance_id}))
                .bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("update process_outbox set status='completed',completed_at=$1,lease_until=null where id=$2")
                .bind(now).bind(job.id.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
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
            sqlx::query("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values($1,$2,$3::text,$4,$5,coalesce((select actor_id from process_command_receipts where outbox_id=$3),(select initiated_by from process_links where id=$2)),$6) on conflict(process_link_id,event_key) do nothing")
                .bind(Uuid::now_v7()).bind(job.process_link_id.as_uuid()).bind(job.id.as_uuid())
                .bind(event_type).bind(payload).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("update process_outbox set status='completed',completed_at=$1,lease_until=null where id=$2")
                .bind(now).bind(job.id.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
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
            });
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("update process_outbox set status=$1,available_at=$2,lease_until=null,last_error=$3 where id=$4")
                .bind(if terminal { "failed" } else { "pending" }).bind(available).bind(error_text)
                .bind(job.id.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            if terminal {
                sqlx::query("update process_links set status='failed',updated_at=$1 where id=$2")
                    .bind(now)
                    .bind(job.process_link_id.as_uuid())
                    .execute(&mut *tx)
                    .await
                    .map_err(sql_error)?;
                sqlx::query("insert into process_events(id,process_link_id,event_key,event_type,payload,actor_id,occurred_at) values($1,$2,$3,'process.failed',$4,coalesce((select actor_id from process_command_receipts where outbox_id=$5),(select initiated_by from process_links where id=$2)),$6) on conflict(process_link_id,event_key) do nothing")
                    .bind(Uuid::now_v7()).bind(job.process_link_id.as_uuid()).bind(format!("failed:{}",job.id.as_uuid()))
                    .bind(payload).bind(job.id.as_uuid()).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            }
            tx.commit().await.map_err(sql_error)
        })
    }
}

impl AgentRepository for PostgresChatRepository {
    fn owned_access(&self, owner: UserId) -> AgentFuture<'_, Vec<crate::agent::OwnedAgentAccess>> {
        Box::pin(async move {
            sqlx::query_as(super::OWNED_AGENT_ACCESS)
                .bind(*owner.as_uuid())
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
            let credential_expires_at = now + chrono::Duration::days(90);
            let mut secret = [0_u8; 32];
            getrandom::fill(&mut secret).map_err(storage)?;
            let credential = URL_SAFE_NO_PAD.encode(secret);
            let hash = Sha256::digest(credential.as_bytes()).to_vec();
            let display = DisplayName::new(command.display_name).map_err(storage)?;
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            sqlx::query("insert into users(id,kind,display_name,external_provider,external_subject,created_at) values($1,'agent',$2,$3,$4,$5)").bind(*agent_id.as_uuid()).bind(display.as_str()).bind(&command.provider).bind(&command.service_identity).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into agent_profiles(agent_id,owner_id,invited_by,provider,service_identity,purpose,rate_limit_per_minute,expires_at,created_at) values($1,$2,$3,$4,$5,$6,$7,$8,$9)").bind(*agent_id.as_uuid()).bind(*command.owner_id.as_uuid()).bind(*command.actor.as_uuid()).bind(command.provider).bind(command.service_identity).bind(command.purpose).bind(i32::from(command.rate_limit_per_minute)).bind(command.expires_at).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into agent_credentials(id,agent_id,token_hash,expires_at,created_at) values($1,$2,$3,$4,$5)").bind(Uuid::now_v7()).bind(*agent_id.as_uuid()).bind(hash).bind(credential_expires_at).bind(now).execute(&mut *tx).await.map_err(sql_error)?;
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
            let owner:Option<i32>=sqlx::query_scalar("select 1 from agent_profiles where provider<>'sproyt-circle-chat' and agent_id=$1 and owner_id=$2 and revoked_at is null and (expires_at is null or expires_at>$3)").bind(*command.agent_id.as_uuid()).bind(*command.actor.as_uuid()).bind(Utc::now()).fetch_optional(&self.pool).await.map_err(sql_error)?;
            if owner.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(id) = &command.circle_id {
                let role: Option<String> = sqlx::query_scalar(
                    "select role from circle_memberships where circle_id=$1 and user_id=$2",
                )
                .bind(*id.as_uuid())
                .bind(*command.actor.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
                let role = role.as_deref().and_then(CircleRole::parse);
                if !Policy::can_invite_agent_to_circle(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            if let Some(id) = &command.channel_id {
                let role: Option<String> = sqlx::query_scalar(
                    "select role from channel_memberships where channel_id=$1 and user_id=$2",
                )
                .bind(*id.as_uuid())
                .bind(*command.actor.as_uuid())
                .fetch_optional(&self.pool)
                .await
                .map_err(sql_error)?;
                let role = role.as_deref().and_then(MembershipRole::parse);
                if !Policy::can_invite_agent_to_channel(role.as_ref()) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }
            let proposed_id = Uuid::now_v7();
            let id: Uuid = sqlx::query_scalar("insert into agent_grants(id,agent_id,circle_id,channel_id,scope,granted_by,expires_at,created_at) values($1,$2,$3,$4,$5,$6,$7,$8) on conflict(agent_id,circle_id,channel_id,scope) do update set revoked_at=null,revoked_by=null,expires_at=excluded.expires_at,granted_by=excluded.granted_by returning id").bind(proposed_id).bind(*command.agent_id.as_uuid()).bind(command.circle_id.as_ref().map(|v|*v.as_uuid())).bind(command.channel_id.as_ref().map(|v|*v.as_uuid())).bind(command.scope.as_str()).bind(*command.actor.as_uuid()).bind(command.expires_at).bind(Utc::now()).fetch_one(&self.pool).await.map_err(sql_error)?;
            if let Some(channel_id) = command.channel_id {
                let role = if matches!(command.scope, AgentScope::ReadHistory) {
                    "observer"
                } else {
                    "member"
                };
                sqlx::query("insert into channel_memberships(channel_id,user_id,role,last_read_sequence,joined_at) values($1,$2,$3,0,$4) on conflict(channel_id,user_id) do update set role=case when channel_memberships.role='observer' and excluded.role='member' then 'member' else channel_memberships.role end").bind(*channel_id.as_uuid()).bind(*command.agent_id.as_uuid()).bind(role).bind(Utc::now()).execute(&self.pool).await.map_err(sql_error)?;
            }
            Ok(id)
        })
    }
    fn revoke_grant<'a>(&'a self, actor: UserId, grant_id: Uuid) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let n=sqlx::query("update agent_grants set revoked_at=$1,revoked_by=$2 where id=$3 and revoked_at is null and agent_id in(select agent_id from agent_profiles where provider<>'sproyt-circle-chat' and owner_id=$2)").bind(Utc::now()).bind(*actor.as_uuid()).bind(grant_id).execute(&self.pool).await.map_err(sql_error)?.rows_affected();
            if n == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(())
        })
    }
    fn revoke_agent<'a>(&'a self, actor: UserId, agent_id: UserId) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let now = Utc::now();
            let actor = *actor.as_uuid();
            let agent_id = *agent_id.as_uuid();
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let changed = sqlx::query(
                "update agent_profiles set revoked_at=$1 where provider<>'sproyt-circle-chat' and agent_id=$2 and owner_id=$3 and revoked_at is null",
            )
            .bind(now)
            .bind(agent_id)
            .bind(actor)
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?
            .rows_affected();
            if changed == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query(
                "update agent_credentials set revoked_at=$1 where agent_id=$2 and revoked_at is null",
            )
            .bind(now)
            .bind(agent_id)
            .execute(&mut *transaction)
            .await
            .map_err(sql_error)?;
            sqlx::query(
                "update agent_grants set revoked_at=$1,revoked_by=$2 where agent_id=$3 and revoked_at is null",
            )
            .bind(now)
            .bind(actor)
            .bind(agent_id)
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
            let expires_at = now + chrono::Duration::days(90);
            let mut secret = [0_u8; 32];
            getrandom::fill(&mut secret).map_err(storage)?;
            let credential = URL_SAFE_NO_PAD.encode(secret);
            let hash = Sha256::digest(credential.as_bytes()).to_vec();
            let mut tx = self.pool.begin().await.map_err(sql_error)?;
            let allowed: Option<i32> = sqlx::query_scalar("select 1 from agent_profiles where provider<>'sproyt-circle-chat' and agent_id=$1 and owner_id=$2 and revoked_at is null and (expires_at is null or expires_at>$3) for update")
                .bind(*agent_id.as_uuid()).bind(*actor.as_uuid()).bind(now)
                .fetch_optional(&mut *tx).await.map_err(sql_error)?;
            if allowed.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            sqlx::query("update agent_credentials set revoked_at=$1 where agent_id=$2 and revoked_at is null")
                .bind(now).bind(*agent_id.as_uuid()).execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into agent_credentials(id,agent_id,token_hash,expires_at,created_at) values($1,$2,$3,$4,$5)")
                .bind(Uuid::now_v7()).bind(*agent_id.as_uuid()).bind(hash).bind(expires_at).bind(now)
                .execute(&mut *tx).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'agent.credential_rotated','agent',$2,$3)")
                .bind(*actor.as_uuid()).bind(agent_id.to_string()).bind(serde_json::json!({}))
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
            let row=sqlx::query("select c.id as credential_id,p.agent_id,p.owner_id,p.provider,p.purpose,p.rate_limit_per_minute from agent_credentials c join agent_profiles p on p.agent_id=c.agent_id where p.provider<>'sproyt-circle-chat' and c.token_hash=$1 and c.revoked_at is null and c.expires_at>$2 and p.revoked_at is null and(p.expires_at is null or p.expires_at>$2)").bind(&hash).bind(now).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::PermissionDenied)?;
            sqlx::query("update agent_credentials set last_used_at=$1 where token_hash=$2")
                .bind(now)
                .bind(hash)
                .execute(&self.pool)
                .await
                .map_err(sql_error)?;
            Ok(AgentPrincipal {
                agent_id: UserId::from_uuid(row.try_get("agent_id").map_err(storage)?),
                credential_id: row.try_get("credential_id").map_err(storage)?,
                owner_id: UserId::from_uuid(row.try_get("owner_id").map_err(storage)?),
                provider: row.try_get("provider").map_err(storage)?,
                purpose: row.try_get("purpose").map_err(storage)?,
                rate_limit_per_minute: u16::try_from(
                    row.try_get::<i32, _>("rate_limit_per_minute")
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
            let cutoff = now - chrono::Duration::seconds(60);
            let consumed: Option<i32> = sqlx::query_scalar(
                "insert into agent_rate_limits(agent_id,window_started_at,request_count) values($1,$2,1) \
                 on conflict(agent_id) do update set \
                 window_started_at=case when agent_rate_limits.window_started_at<=$3 then excluded.window_started_at else agent_rate_limits.window_started_at end, \
                 request_count=case when agent_rate_limits.window_started_at<=$3 then 1 else agent_rate_limits.request_count+1 end \
                 where agent_rate_limits.window_started_at<=$3 or agent_rate_limits.request_count<$4 \
                 returning request_count",
            )
            .bind(*agent_id.as_uuid())
            .bind(now)
            .bind(cutoff)
            .bind(i32::from(limit_per_minute))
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
            let found:Option<i32>=sqlx::query_scalar("select 1 from agent_grants where agent_id=$1 and scope=$2 and revoked_at is null and(expires_at is null or expires_at>$3)and((channel_id is not null and channel_id=$4)or(circle_id is not null and circle_id=$5))limit 1").bind(*agent_id.as_uuid()).bind(scope.as_str()).bind(Utc::now()).bind(channel_id.map(|v|*v.as_uuid())).bind(circle_id.map(|v|*v.as_uuid())).fetch_optional(&self.pool).await.map_err(sql_error)?;
            Ok(found.is_some())
        })
    }
    fn mark_delegated<'a>(
        &'a self,
        agent_id: UserId,
        message_id: MessageId,
    ) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let n=sqlx::query("update message_provenance set provenance='delegated',delegated_by=owner_id where message_id=$1 and agent_id=$2 and provenance in('generated','delegated')").bind(*message_id.as_uuid()).bind(*agent_id.as_uuid()).execute(&self.pool).await.map_err(sql_error)?.rows_affected();
            if n == 0 {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(())
        })
    }
    fn approve_message<'a>(&'a self, actor: UserId, message_id: MessageId) -> AgentFuture<'a, ()> {
        Box::pin(async move {
            let n=sqlx::query("update message_provenance set provenance='human_approved',approved_by=$1,approved_at=$2 where message_id=$3 and owner_id=$1 and agent_id in(select agent_id from agent_profiles where provider<>'sproyt-circle-chat')").bind(*actor.as_uuid()).bind(Utc::now()).bind(*message_id.as_uuid()).execute(&self.pool).await.map_err(sql_error)?.rows_affected();
            if n == 0 {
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
            let row=sqlx::query("select provenance,agent_id,owner_id,approved_by from message_provenance where message_id=$1").bind(*message_id.as_uuid()).fetch_optional(&self.pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
            let raw: String = row.try_get("provenance").map_err(storage)?;
            Ok(MessageProvenance {
                message_id,
                provenance: ActivityProvenance::parse(&raw)
                    .ok_or_else(|| storage("invalid provenance"))?,
                agent_id: row
                    .try_get::<Option<Uuid>, _>("agent_id")
                    .map_err(storage)?
                    .map(UserId::from_uuid),
                owner_id: row
                    .try_get::<Option<Uuid>, _>("owner_id")
                    .map_err(storage)?
                    .map(UserId::from_uuid),
                approved_by: row
                    .try_get::<Option<Uuid>, _>("approved_by")
                    .map_err(storage)?
                    .map(UserId::from_uuid),
            })
        })
    }
}

fn process_link_from_postgres(
    row: PgRow,
    channel_id: ChannelId,
    actor: UserId,
) -> Result<ProcessLink, RepositoryError> {
    Ok(ProcessLink {
        id: ProcessLinkId::from_uuid(row.try_get("id").map_err(storage)?),
        channel_id,
        heart_instance_id: row.try_get("heart_instance_id").map_err(storage)?,
        namespace: row.try_get("namespace").map_err(storage)?,
        definition_name: row.try_get("definition_name").map_err(storage)?,
        definition_version: row.try_get("definition_version").map_err(storage)?,
        initiated_by: actor,
        status: row.try_get("status").map_err(storage)?,
    })
}

fn outbox_from_postgres(row: &PgRow) -> Result<OutboxJob, RepositoryError> {
    let payload: serde_json::Value = row.try_get("payload").map_err(storage)?;
    Ok(OutboxJob {
        id: OutboxId::from_uuid(row.try_get("id").map_err(storage)?),
        process_link_id: ProcessLinkId::from_uuid(row.try_get("process_link_id").map_err(storage)?),
        operation: serde_json::from_value(payload).map_err(storage)?,
        attempts: u32::try_from(row.try_get::<i32, _>("attempts").map_err(storage)?)
            .map_err(storage)?,
    })
}

async fn ensure_membership(
    pool: &PgPool,
    channel_id: &ChannelId,
    actor: &UserId,
) -> Result<(), RepositoryError> {
    let mut connection = acquire(pool, PoolOperation::HistoryAccess)
        .await
        .map_err(sql_error)?;
    let role: Option<String> = sqlx::query_scalar(
        "select role from channel_memberships where channel_id = $1 and user_id = $2",
    )
    .bind(*channel_id.as_uuid())
    .bind(*actor.as_uuid())
    .fetch_optional(&mut *connection)
    .await
    .map_err(sql_error)?;
    let role = role.as_deref().and_then(MembershipRole::parse);
    Policy::can_read_channel(role.as_ref())
        .then_some(())
        .ok_or(RepositoryError::PermissionDenied)
}

async fn load_membership(
    pool: &PgPool,
    channel_id: ChannelId,
    actor: UserId,
) -> Result<Membership, RepositoryError> {
    let row = sqlx::query("select role, last_read_sequence from channel_memberships where channel_id = $1 and user_id = $2")
        .bind(*channel_id.as_uuid())
        .bind(*actor.as_uuid())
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
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    owner: UserId,
) -> Result<Channel, RepositoryError> {
    // Serialize creation and saved-link writes across server instances.
    let human = sqlx::query_scalar::<_, i32>(
        "select 1 from users where id=$1 and kind='human' for no key update",
    )
    .bind(*owner.as_uuid())
    .fetch_optional(&mut **tx)
    .await
    .map_err(sql_error)?;
    if human.is_none() {
        return Err(RepositoryError::PermissionDenied);
    }
    let existing = sqlx::query("select c.id,c.slug,c.name,c.kind,c.circle_id,c.created_by from personal_spaces p join channels c on c.id=p.channel_id where p.owner_id=$1")
        .bind(*owner.as_uuid())
        .fetch_optional(&mut **tx)
        .await
        .map_err(sql_error)?;
    if let Some(row) = existing {
        return channel_from_row(row);
    }
    let channel = crate::domain::personal_channel(owner.clone());
    sqlx::query(
        "insert into channels (id,slug,name,kind,created_by) values ($1,$2,$3,'private',$4)",
    )
    .bind(*channel.id.as_uuid())
    .bind(channel.slug.as_str())
    .bind(channel.name.as_str())
    .bind(*owner.as_uuid())
    .execute(&mut **tx)
    .await
    .map_err(sql_error)?;
    sqlx::query("insert into channel_sequences (channel_id) values ($1)")
        .bind(*channel.id.as_uuid())
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    // A member can use chat and media and has no delegation rights.
    sqlx::query(
        "insert into channel_memberships (channel_id,user_id,role) values ($1,$2,'member')",
    )
    .bind(*channel.id.as_uuid())
    .bind(*owner.as_uuid())
    .execute(&mut **tx)
    .await
    .map_err(sql_error)?;
    sqlx::query("insert into personal_spaces (owner_id,channel_id) values ($1,$2)")
        .bind(*owner.as_uuid())
        .bind(*channel.id.as_uuid())
        .execute(&mut **tx)
        .await
        .map_err(sql_error)?;
    Ok(channel)
}

fn channel_summary(row: PgRow) -> Result<ChannelSummary, RepositoryError> {
    let id: uuid::Uuid = row.try_get("id").map_err(storage)?;
    let slug: String = row.try_get("slug").map_err(storage)?;
    let name: String = row.try_get("name").map_err(storage)?;
    let kind: String = row.try_get("kind").map_err(storage)?;
    let role: String = row.try_get("role").map_err(storage)?;
    let circle_id: Option<uuid::Uuid> = row.try_get("circle_id").map_err(storage)?;
    let direct_user_id: Option<uuid::Uuid> = row.try_get("direct_user_id").map_err(storage)?;
    let is_direct: bool = row.try_get("is_direct").map_err(storage)?;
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
        events_enabled: row.try_get("events_enabled").map_err(storage)?,
        hidden: row.try_get("hidden").map_err(storage)?,
        direct_activity: None,
        id: ChannelId::from_uuid(id),
        slug: ChannelSlug::new(slug).map_err(storage)?,
        name: DisplayName::new(name).map_err(storage)?,
        kind: ChannelKind::parse(&kind).ok_or_else(|| storage("invalid channel kind"))?,
        circle_id: circle_id.map(CircleId::from_uuid),
        direct_user_id: direct_user_id.map(UserId::from_uuid),
        is_direct,
        is_personal: row.try_get::<bool, _>("is_personal").map_err(storage)?,
        description,
        role: MembershipRole::parse(&role).ok_or_else(|| storage("invalid membership role"))?,
        last_read_sequence: ChannelSequence::try_from(last_read_sequence).map_err(storage)?,
        latest_sequence: ChannelSequence::try_from(latest_sequence).map_err(storage)?,
    })
}

async fn circle_prat_id(
    connection: &mut sqlx::PgConnection,
    circle_id: Uuid,
    actor: Uuid,
) -> Result<Uuid, RepositoryError> {
    const LOOKUP: &str =
        "select id from channels where circle_id=$1 and lower(name)='prat' order by id limit 1";
    if let Some(id) = sqlx::query_scalar(LOOKUP)
        .bind(circle_id)
        .fetch_optional(&mut *connection)
        .await
        .map_err(sql_error)?
    {
        return Ok(id);
    }
    let slug = format!("{}-prat", circle_id.to_string().replace('-', ""));
    sqlx::query("insert into channels(id,slug,name,kind,circle_id,created_by) values($1,$2,'Prat','private',$3,$4) on conflict(slug) do nothing")
        .bind(Uuid::new_v4())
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

fn discoverable_channel_from_row(row: PgRow) -> Result<DiscoverableChannel, RepositoryError> {
    let description: String = row.try_get("description").map_err(storage)?;
    Ok(DiscoverableChannel {
        channel: channel_from_row(row)?,
        description,
    })
}

#[allow(dead_code)] // Used by compatibility repository methods during the profile rollout.
fn user_from_row(row: PgRow) -> Result<User, RepositoryError> {
    let kind: String = row.try_get("kind").map_err(storage)?;
    Ok(User {
        id: UserId::from_uuid(row.try_get("id").map_err(storage)?),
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
    executor: impl sqlx::PgExecutor<'_>,
    actor: &UserId,
) -> Result<Vec<EmojiUse>, RepositoryError> {
    sqlx::query("select emoji,points,used_at from personal_emoji_use where user_id=$1")
        .bind(*actor.as_uuid())
        .fetch_all(executor)
        .await
        .map_err(sql_error)?
        .into_iter()
        .map(emoji_use_from_row)
        .collect()
}

fn emoji_use_from_row(row: sqlx::postgres::PgRow) -> Result<EmojiUse, RepositoryError> {
    Ok(EmojiUse {
        emoji: row.try_get("emoji").map_err(storage)?,
        points: row.try_get("points").map_err(storage)?,
        used_at: row.try_get("used_at").map_err(storage)?,
    })
}

fn saved_status_from_row(row: sqlx::postgres::PgRow) -> Result<SavedStatus, RepositoryError> {
    Ok(SavedStatus {
        text: row.try_get("text").map_err(storage)?,
        emoji: row.try_get("emoji").map_err(storage)?,
        save_count: row.try_get("save_count").map_err(storage)?,
        last_used_at: row.try_get("last_used_at").map_err(storage)?,
    })
}

fn user_profile_from_row(row: PgRow) -> Result<UserProfile, RepositoryError> {
    let expires_at: Option<chrono::DateTime<Utc>> =
        row.try_get("status_expires_at").map_err(sql_error)?;
    let expired = expires_at.is_some_and(|expiry| expiry <= Utc::now());
    Ok(UserProfile {
        user: User {
            id: UserId::from_uuid(row.try_get("id").map_err(sql_error)?),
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

fn media_from_postgres(row: &PgRow) -> Result<MediaObject, RepositoryError> {
    Ok(MediaObject {
        id: MediaId::from_uuid(row.try_get("id").map_err(sql_error)?),
        owner_id: UserId::from_uuid(row.try_get("owner_id").map_err(sql_error)?),
        channel_id: ChannelId::from_uuid(row.try_get("channel_id").map_err(sql_error)?),
        original_filename: row.try_get("original_filename").map_err(sql_error)?,
        content_type: row.try_get("content_type").map_err(sql_error)?,
        size_bytes: u64::try_from(row.try_get::<i64, _>("size_bytes").map_err(sql_error)?)
            .map_err(storage)?,
        sha256: row.try_get("sha256").map_err(sql_error)?,
        width: row
            .try_get::<Option<i32>, _>("width")
            .map_err(sql_error)?
            .map(u32::try_from)
            .transpose()
            .map_err(storage)?,
        height: row
            .try_get::<Option<i32>, _>("height")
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
        analysis_metadata: row.try_get("analysis_metadata").map_err(sql_error)?,
        created_at: row.try_get("created_at").map_err(sql_error)?,
    })
}

fn channel_from_row(row: PgRow) -> Result<Channel, RepositoryError> {
    let kind: String = row.try_get("kind").map_err(storage)?;
    Ok(Channel {
        id: ChannelId::from_uuid(row.try_get("id").map_err(storage)?),
        slug: ChannelSlug::new(row.try_get::<String, _>("slug").map_err(storage)?)
            .map_err(storage)?,
        name: DisplayName::new(row.try_get::<String, _>("name").map_err(storage)?)
            .map_err(storage)?,
        kind: ChannelKind::parse(&kind).ok_or_else(|| storage("invalid channel kind"))?,
        circle_id: row
            .try_get::<Option<uuid::Uuid>, _>("circle_id")
            .map_err(storage)?
            .map(CircleId::from_uuid),
        created_by: UserId::from_uuid(row.try_get("created_by").map_err(storage)?),
    })
}

async fn load_postgres_invitation(
    pool: &PgPool,
    actor: &UserId,
    token: &str,
) -> Result<InvitationPreview, RepositoryError> {
    let row=sqlx::query("select i.target_type,i.circle_id,i.channel_id,i.invited_by,i.expires_at,c.name circle_name,ch.name channel_name,u.display_name invited_by_name,r.response,(select count(*) from chat_invitation_responses ar where ar.invitation_id=i.id and ar.response='accepted') accepted_count,(select count(*) from chat_invitation_responses dr where dr.invitation_id=i.id and dr.response='declined') declined_count from chat_invitations i join circles c on c.id=i.circle_id left join channels ch on ch.id=i.channel_id join users u on u.id=i.invited_by left join chat_invitation_responses r on r.invitation_id=i.id and r.user_id=$1 where i.token_hash=$2 and i.expires_at>now()")
        .bind(*actor.as_uuid()).bind(Sha256::digest(token.as_bytes()).to_vec()).fetch_optional(pool).await.map_err(sql_error)?.ok_or(RepositoryError::NotFound)?;
    let circle_id = CircleId::from_uuid(row.try_get("circle_id").map_err(storage)?);
    let target = if row.try_get::<String, _>("target_type").map_err(storage)? == "circle" {
        InvitationTarget::Circle { circle_id }
    } else {
        InvitationTarget::Channel {
            circle_id,
            channel_id: ChannelId::from_uuid(row.try_get("channel_id").map_err(storage)?),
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
        invited_by: UserId::from_uuid(row.try_get("invited_by").map_err(storage)?),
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

async fn persist_attachments_postgres(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    message: &ChatMessage,
) -> Result<(), RepositoryError> {
    for (position, media_id) in media_ids_from_body(&message.body)?.into_iter().enumerate() {
        let inserted = sqlx::query("insert into message_attachments(message_id,media_id,position) select $1,m.id,$2 from media_objects m where m.id=$3 and m.owner_id=$4 and m.channel_id=$5 and not exists(select 1 from message_attachments a where a.media_id=m.id)")
            .bind(*message.id.as_uuid()).bind(position as i16).bind(*media_id.as_uuid()).bind(*message.sender_id.as_uuid()).bind(*message.channel_id.as_uuid())
            .execute(&mut **transaction).await.map_err(sql_error)?;
        if inserted.rows_affected() != 1 {
            return Err(RepositoryError::PermissionDenied);
        }
    }
    Ok(())
}

async fn persist_mentions_postgres(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    message: &ChatMessage,
) -> Result<(), RepositoryError> {
    let requested = mention_handles(message.body.as_str());
    if requested.is_empty() {
        return Ok(());
    }
    let rows = sqlx::query(
        "select u.id,u.handle from users u join channel_memberships m on m.user_id=u.id where m.channel_id=$1 and u.kind='human'",
    )
    .bind(*message.channel_id.as_uuid())
    .fetch_all(&mut **transaction)
    .await
    .map_err(sql_error)?;
    for row in rows {
        let handle: Option<String> = row.try_get("handle").map_err(storage)?;
        if handle.is_some_and(|handle| requested.contains(&mention_handle(&handle))) {
            sqlx::query("insert into message_mentions(message_id,mentioned_user_id) values($1,$2) on conflict(message_id,mentioned_user_id) do nothing")
                .bind(*message.id.as_uuid())
                .bind(row.try_get::<uuid::Uuid, _>("id").map_err(storage)?)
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

fn inbox_mention(row: PgRow) -> Result<InboxMention, RepositoryError> {
    let read = row
        .try_get::<Option<chrono::DateTime<Utc>>, _>("read_at")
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

fn user_task(row: PgRow) -> Result<UserTask, RepositoryError> {
    Ok(UserTask {
        id: row.try_get("id").map_err(storage)?,
        source_message_id: MessageId::from_uuid(row.try_get("source_message_id").map_err(storage)?),
        channel_id: ChannelId::from_uuid(row.try_get("channel_id").map_err(storage)?),
        channel_name: DisplayName::new(row.try_get::<String, _>("channel_name").map_err(storage)?)
            .map_err(storage)?,
        assignee_id: UserId::from_uuid(row.try_get("assignee_id").map_err(storage)?),
        created_by: UserId::from_uuid(row.try_get("created_by").map_err(storage)?),
        process_link_id: row.try_get("process_link_id").map_err(storage)?,
        title: row.try_get("title").map_err(storage)?,
        status: row.try_get("status").map_err(storage)?,
        created_at: row.try_get("created_at").map_err(storage)?,
        completed_at: row.try_get("completed_at").map_err(storage)?,
    })
}

async fn validate_thread_parent_postgres(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    channel_id: ChannelId,
    parent_message_id: Option<MessageId>,
) -> Result<(), RepositoryError> {
    let Some(parent_message_id) = parent_message_id else {
        return Ok(());
    };
    let parent = sqlx::query_as::<_, (Option<uuid::Uuid>, Option<chrono::DateTime<Utc>>)>(
        "select parent_message_id, deleted_at from messages where id=$1 and channel_id=$2",
    )
    .bind(*parent_message_id.as_uuid())
    .bind(*channel_id.as_uuid())
    .fetch_optional(&mut **transaction)
    .await
    .map_err(sql_error)?
    .ok_or(RepositoryError::NotFound)?;
    if parent.0.is_some() || parent.1.is_some() {
        return Err(RepositoryError::Conflict);
    }
    Ok(())
}

fn chat_message(row: PgRow) -> Result<ChatMessage, RepositoryError> {
    let id: uuid::Uuid = row.try_get("id").map_err(storage)?;
    let channel_id: uuid::Uuid = row.try_get("channel_id").map_err(storage)?;
    let parent_message_id = row
        .try_get::<Option<uuid::Uuid>, _>("parent_message_id")
        .unwrap_or(None)
        .map(MessageId::from_uuid);
    let sender_id: uuid::Uuid = row.try_get("sender_id").map_err(storage)?;
    let sender_display_name: String = row.try_get("sender_display_name").map_err(storage)?;
    let sequence: i64 = row.try_get("sequence").map_err(storage)?;
    let body: String = row.try_get("body").map_err(storage)?;
    let sent_at = row.try_get("created_at").map_err(storage)?;
    let edited_at = row.try_get("edited_at").unwrap_or(None);
    let deleted_at = row.try_get("deleted_at").unwrap_or(None);
    Ok(ChatMessage {
        id: MessageId::from_uuid(id),
        channel_id: ChannelId::from_uuid(channel_id),
        parent_message_id,
        sender_id: UserId::from_uuid(sender_id),
        sender_display_name: DisplayName::new(sender_display_name).map_err(storage)?,
        body: MessageBody::new(body).map_err(storage)?,
        sequence: ChannelSequence::try_from(sequence).map_err(storage)?,
        sent_at,
        edited_at,
        deleted_at,
    })
}

fn thread_summary_postgres(row: PgRow) -> Result<crate::domain::ThreadSummary, RepositoryError> {
    let reply_count: i64 = row.try_get("reply_count").map_err(storage)?;
    let unread_count: i64 = row.try_get("unread_count").map_err(storage)?;
    let latest_sequence: i64 = row.try_get("latest_sequence").map_err(storage)?;
    Ok(crate::domain::ThreadSummary {
        root_message_id: MessageId::from_uuid(row.try_get("parent_message_id").map_err(storage)?),
        reply_count: u32::try_from(reply_count).map_err(storage)?,
        unread_count: u32::try_from(unread_count).map_err(storage)?,
        latest_sequence: ChannelSequence::try_from(latest_sequence).map_err(storage)?,
    })
}

fn persisted_now() -> chrono::DateTime<Utc> {
    chrono::DateTime::from_timestamp_micros(Utc::now().timestamp_micros())
        .expect("current UTC timestamp is representable")
}

fn circle_with_role(row: PgRow) -> Result<(Circle, CircleRole), RepositoryError> {
    let role: String = row.try_get("role").map_err(storage)?;
    Ok((
        Circle {
            id: CircleId::from_uuid(row.try_get("id").map_err(storage)?),
            slug: ChannelSlug::new(row.try_get::<String, _>("slug").map_err(storage)?)
                .map_err(storage)?,
            name: DisplayName::circle_name(row.try_get::<String, _>("name").map_err(storage)?)
                .map_err(storage)?,
            created_by: UserId::from_uuid(row.try_get("created_by").map_err(storage)?),
            created_at: row.try_get("created_at").map_err(storage)?,
        },
        CircleRole::parse(&role).ok_or_else(|| storage("invalid circle role"))?,
    ))
}

impl IntegrationRepository for PostgresChatRepository {
    fn deliver_alert<'a>(&'a self, alert: IncomingAlert) -> IntegrationFuture<'a, DeliveryResult> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let channel_id = integration_channel_postgres(
                &mut transaction,
                &alert.agent_id,
                alert.credential_id,
            )
            .await?;
            sqlx::query("insert into incoming_alert_occurrences(agent_id,fingerprint,starts_at,state,updated_at) values($1,$2,$3,'pending',$4) on conflict(agent_id,fingerprint,starts_at) do nothing")
                .bind(*alert.agent_id.as_uuid()).bind(&alert.fingerprint).bind(alert.starts_at).bind(Utc::now())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            let row = sqlx::query("select state,firing_message_id,resolved_message_id from incoming_alert_occurrences where agent_id=$1 and fingerprint=$2 and starts_at=$3 for update")
                .bind(*alert.agent_id.as_uuid()).bind(&alert.fingerprint).bind(alert.starts_at)
                .fetch_one(&mut *transaction).await.map_err(sql_error)?;
            let state: String = row.try_get("state").map_err(storage)?;
            let existing: Option<Uuid> = match alert.state {
                AlertState::Firing => row.try_get("firing_message_id").map_err(storage)?,
                AlertState::Resolved => row.try_get("resolved_message_id").map_err(storage)?,
            };
            if matches!(alert.state, AlertState::Firing)
                && state == "resolved"
                && existing.is_none()
            {
                sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'integration.alert_ignored','integration',$2,$3)")
                    .bind(*alert.agent_id.as_uuid()).bind(alert.agent_id.to_string())
                    .bind(serde_json::json!({"status": alert.state.as_str(), "outcome": "already_resolved"}))
                    .execute(&mut *transaction).await.map_err(sql_error)?;
                transaction.commit().await.map_err(sql_error)?;
                return Ok(DeliveryResult::IgnoredResolved);
            }
            if let Some(message_id) = existing {
                let row = sqlx::query("select id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at from messages where id=$1")
                    .bind(message_id).fetch_one(&mut *transaction).await.map_err(sql_error)?;
                let message = chat_message(row)?;
                sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'integration.alert_duplicate','integration',$2,$3)")
                    .bind(*alert.agent_id.as_uuid()).bind(alert.agent_id.to_string())
                    .bind(serde_json::json!({"status": alert.state.as_str(), "message_id": message.id.as_uuid().to_string()}))
                    .execute(&mut *transaction).await.map_err(sql_error)?;
                transaction.commit().await.map_err(sql_error)?;
                return Ok(DeliveryResult::Duplicate(message));
            }
            let message = insert_integration_message_postgres(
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
                "update incoming_alert_occurrences set {column}=$1,state=$2,updated_at=$3 where agent_id=$4 and fingerprint=$5 and starts_at=$6"
            );
            sqlx::query(&update)
                .bind(*message.id.as_uuid())
                .bind(next_state)
                .bind(Utc::now())
                .bind(*alert.agent_id.as_uuid())
                .bind(&alert.fingerprint)
                .bind(alert.starts_at)
                .execute(&mut *transaction)
                .await
                .map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'integration.alert_delivered','integration',$2,$3)")
                .bind(*alert.agent_id.as_uuid()).bind(alert.agent_id.to_string())
                .bind(serde_json::json!({"status": alert.state.as_str(), "message_id": message.id.as_uuid().to_string()}))
                .execute(&mut *transaction).await.map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            let _ = sqlx::query("select pg_notify('sproyt_messages',$1)")
                .bind(message.id.as_uuid().to_string())
                .execute(&self.pool)
                .await;
            Ok(DeliveryResult::Accepted(message))
        })
    }

    fn deliver_report<'a>(
        &'a self,
        report: IncomingReport,
    ) -> IntegrationFuture<'a, DeliveryResult> {
        Box::pin(async move {
            let mut transaction = self.pool.begin().await.map_err(sql_error)?;
            let channel_id = integration_channel_postgres(
                &mut transaction,
                &report.agent_id,
                report.credential_id,
            )
            .await?;
            sqlx::query("insert into incoming_report_deliveries(agent_id,report_id,created_at) values($1,$2,$3) on conflict(agent_id,report_id) do nothing")
                .bind(*report.agent_id.as_uuid()).bind(&report.report_id).bind(Utc::now())
                .execute(&mut *transaction).await.map_err(sql_error)?;
            let existing: Option<Uuid> = sqlx::query_scalar("select message_id from incoming_report_deliveries where agent_id=$1 and report_id=$2 for update")
                .bind(*report.agent_id.as_uuid()).bind(&report.report_id).fetch_one(&mut *transaction).await.map_err(sql_error)?;
            if let Some(message_id) = existing {
                let row = sqlx::query("select id,channel_id,parent_message_id,sender_id,sender_display_name,sequence,body,created_at,edited_at,deleted_at from messages where id=$1")
                    .bind(message_id).fetch_one(&mut *transaction).await.map_err(sql_error)?;
                let message = chat_message(row)?;
                sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'integration.report_duplicate','integration',$2,$3)")
                    .bind(*report.agent_id.as_uuid()).bind(report.agent_id.to_string())
                    .bind(serde_json::json!({"message_id": message.id.as_uuid().to_string()}))
                    .execute(&mut *transaction).await.map_err(sql_error)?;
                transaction.commit().await.map_err(sql_error)?;
                return Ok(DeliveryResult::Duplicate(message));
            }
            let message = insert_integration_message_postgres(
                &mut transaction,
                report.agent_id.clone(),
                channel_id,
                report.body,
            )
            .await?;
            sqlx::query("update incoming_report_deliveries set message_id=$1 where agent_id=$2 and report_id=$3")
                .bind(*message.id.as_uuid()).bind(*report.agent_id.as_uuid()).bind(&report.report_id)
                .execute(&mut *transaction).await.map_err(sql_error)?;
            sqlx::query("insert into audit_events(actor_id,action,target_kind,target_id,payload) values($1,'integration.report_delivered','integration',$2,$3)")
                .bind(*report.agent_id.as_uuid()).bind(report.agent_id.to_string())
                .bind(serde_json::json!({"message_id": message.id.as_uuid().to_string()}))
                .execute(&mut *transaction).await.map_err(sql_error)?;
            transaction.commit().await.map_err(sql_error)?;
            let _ = sqlx::query("select pg_notify('sproyt_messages',$1)")
                .bind(message.id.as_uuid().to_string())
                .execute(&self.pool)
                .await;
            Ok(DeliveryResult::Accepted(message))
        })
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use super::*;
    use crate::domain::{PrincipalKind, User};
    use tokio::sync::Barrier;

    #[tokio::test]
    async fn postgres_measured_sends_release_single_connection_before_notify() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let pool = PgPoolOptions::new()
            .max_connections(1)
            .acquire_timeout(std::time::Duration::from_millis(200))
            .connect(&url)
            .await
            .unwrap();
        let repository = PostgresChatRepository::connect_with_pool(&url, pool.clone())
            .await
            .unwrap();
        repository.migrate().await.unwrap();
        let actor = UserId::from_uuid(Uuid::now_v7());
        repository
            .upsert_user(User {
                id: actor.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Measured send").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        let suffix = Uuid::now_v7().simple().to_string();
        let circle = repository
            .create_circle(CreateCircle {
                actor: actor.clone(),
                slug: ChannelSlug::new(format!("measured-{suffix}")).unwrap(),
                name: DisplayName::new("Measured send").unwrap(),
            })
            .await
            .unwrap();
        let channel = repository
            .create_channel(CreateChannel {
                actor: actor.clone(),
                slug: ChannelSlug::new(format!("measured-{suffix}")).unwrap(),
                name: DisplayName::new("Measured send").unwrap(),
                kind: ChannelKind::Public,
                circle_id: Some(circle.id),
            })
            .await
            .unwrap();
        let command = || SendMessage {
            actor: actor.clone(),
            channel_id: channel.id.clone(),
            parent_message_id: None,
            body: MessageBody::new("One shared connection").unwrap(),
        };
        let mut notifications = repository.subscribe_messages().unwrap();
        let ordinary = repository.append_message(command()).await.unwrap();
        let idempotent = repository
            .append_message_idempotent(command(), "measured-request".into())
            .await
            .unwrap();
        let replay = repository
            .append_message_idempotent(command(), "measured-request".into())
            .await
            .unwrap();
        assert_eq!(idempotent.id, replay.id);
        // LISTEN is database-wide; unrelated parallel fixtures may publish too.
        let mut expected = HashSet::from([ordinary.id, idempotent.id]);
        tokio::time::timeout(std::time::Duration::from_secs(2), async {
            while !expected.is_empty() {
                expected.remove(&notifications.recv().await.unwrap());
            }
        })
        .await
        .unwrap();
        let history = repository
            .load_recent_messages(LoadRecentMessages {
                actor,
                channel_id: channel.id,
                after: None,
                before: None,
                limit: crate::domain::MessageLimit::new(10),
            })
            .await
            .unwrap();
        assert_eq!(history.len(), 2);
        assert_eq!(pool.options().get_max_connections(), 1);
    }

    #[tokio::test]
    async fn postgres_moderated_delete_waits_for_role_revocation_and_rechecks_authority() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let repository = Arc::new(PostgresChatRepository::connect(&url).await.unwrap());
        repository.migrate().await.unwrap();
        let suffix = Uuid::now_v7().simple().to_string();
        let owner = UserId::from_uuid(Uuid::now_v7());
        let moderator = UserId::from_uuid(Uuid::now_v7());
        for id in [&owner, &moderator] {
            repository
                .upsert_user(User {
                    id: id.clone(),
                    kind: PrincipalKind::Human,
                    display_name: DisplayName::new("Revocation race").unwrap(),
                    handle: None,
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
                slug: ChannelSlug::new(format!("mod-race-{suffix}")).unwrap(),
                name: DisplayName::new("Revocation race").unwrap(),
            })
            .await
            .unwrap();
        let invitation = repository
            .create_circle_invitation(CreateCircleInvitation {
                actor: owner.clone(),
                circle_id: circle.id.clone(),
            })
            .await
            .unwrap();
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: moderator.clone(),
                token: invitation.token,
            })
            .await
            .unwrap();
        repository
            .set_circle_member_role(SetCircleMemberRole {
                actor: owner.clone(),
                circle_id: circle.id.clone(),
                user_id: moderator.clone(),
                role: CircleRole::Moderator,
            })
            .await
            .unwrap();
        let channel = repository
            .create_channel(CreateChannel {
                actor: owner.clone(),
                slug: ChannelSlug::new(format!("mod-race-channel-{suffix}")).unwrap(),
                name: DisplayName::new("Revocation race").unwrap(),
                kind: ChannelKind::Public,
                circle_id: Some(circle.id.clone()),
            })
            .await
            .unwrap();
        repository
            .add_channel_member(crate::domain::AddChannelMember {
                actor: owner.clone(),
                channel_id: channel.id.clone(),
                user_id: moderator.clone(),
            })
            .await
            .unwrap();
        let message = repository
            .append_message(SendMessage {
                actor: owner,
                channel_id: channel.id,
                parent_message_id: None,
                body: MessageBody::new("Must survive revoked moderation").unwrap(),
            })
            .await
            .unwrap();
        let mut revocation = repository.pool.begin().await.unwrap();
        let blocker: i32 = sqlx::query_scalar("select pg_backend_pid()")
            .fetch_one(&mut *revocation)
            .await
            .unwrap();
        sqlx::query(
            "update circle_memberships set role='member' where circle_id=$1 and user_id=$2",
        )
        .bind(*circle.id.as_uuid())
        .bind(*moderator.as_uuid())
        .execute(&mut *revocation)
        .await
        .unwrap();
        let deleting = repository.clone();
        let pending = tokio::spawn(async move {
            deleting
                .delete_message(DeleteMessage {
                    actor: moderator,
                    message_id: message.id,
                })
                .await
        });
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let blocked: i64 = sqlx::query_scalar(
                    "select count(*) from pg_stat_activity where $1=any(pg_blocking_pids(pid))",
                )
                .bind(blocker)
                .fetch_one(&repository.pool)
                .await
                .unwrap();
                if blocked > 0 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        })
        .await
        .unwrap();
        revocation.commit().await.unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), pending)
                .await
                .unwrap()
                .unwrap(),
            Err(RepositoryError::PermissionDenied)
        );
        assert_eq!(
            sqlx::query_scalar::<_, Option<chrono::DateTime<Utc>>>(
                "select deleted_at from messages where id=$1"
            )
            .bind(*message.id.as_uuid())
            .fetch_one(&repository.pool)
            .await
            .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn postgres_migration_path_can_run_repeatedly_and_concurrently() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let config = crate::config::DatabaseConfig::new(url).unwrap();
        crate::db::migrate(&config).await.unwrap();
        let (first, second) =
            tokio::join!(crate::db::migrate(&config), crate::db::migrate(&config));
        first.unwrap();
        second.unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn postgres_integration_delivery_is_atomic_under_race() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let repository = Arc::new(PostgresChatRepository::connect(&url).await.unwrap());
        repository.migrate().await.unwrap();
        let suffix = Uuid::now_v7().simple().to_string();
        let owner = UserId::named(format!("integration-race-owner-{suffix}"));
        repository
            .upsert_user(User {
                id: owner.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Integration race owner").unwrap(),
                handle: Some(Handle::new("integration-race-owner").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        let circle = repository
            .create_circle(CreateCircle {
                actor: owner.clone(),
                slug: ChannelSlug::new(format!("integration-race-circle-{suffix}")).unwrap(),
                name: DisplayName::new("Integration race circle").unwrap(),
            })
            .await
            .unwrap();
        let channel = repository
            .create_channel(CreateChannel {
                actor: owner.clone(),
                slug: ChannelSlug::new(format!("integration-race-{suffix}")).unwrap(),
                name: DisplayName::new("Integration race").unwrap(),
                kind: ChannelKind::Private,
                circle_id: Some(circle.id),
            })
            .await
            .unwrap();
        let created = repository
            .create_agent(CreateAgent {
                actor: owner.clone(),
                owner_id: owner.clone(),
                display_name: "Grafana".to_owned(),
                provider: GRAFANA_PROVIDER.to_owned(),
                service_identity: format!("integration-race-{suffix}"),
                purpose: "race test".to_owned(),
                rate_limit_per_minute: 60,
                expires_at: None,
            })
            .await
            .unwrap();
        repository
            .grant_agent(GrantAgent {
                actor: owner,
                agent_id: created.agent_id.clone(),
                circle_id: None,
                channel_id: Some(channel.id),
                scope: AgentScope::SendMessages,
                expires_at: None,
            })
            .await
            .unwrap();
        let principal = repository
            .authenticate_agent(&created.credential)
            .await
            .unwrap();
        let calls = 8;
        let barrier = Arc::new(Barrier::new(calls));
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..calls {
            let repository = repository.clone();
            let barrier = barrier.clone();
            let principal = principal.clone();
            tasks.spawn(async move {
                barrier.wait().await;
                repository
                    .deliver_report(IncomingReport {
                        agent_id: principal.agent_id,
                        credential_id: principal.credential_id,
                        report_id: "same-report".to_owned(),
                        body: MessageBody::new("same report").unwrap(),
                    })
                    .await
                    .unwrap()
            });
        }
        let mut accepted = 0;
        while let Some(result) = tasks.join_next().await {
            if matches!(result.unwrap(), DeliveryResult::Accepted(_)) {
                accepted += 1;
            }
        }
        assert_eq!(accepted, 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn postgres_open_direct_channel_is_idempotent_under_race() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let repository = Arc::new(PostgresChatRepository::connect(&url).await.unwrap());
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
                    handle: Some(Handle::from_external(display_name)),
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
        let (user_a, user_b) = if alice < bob {
            (alice.clone(), bob.clone())
        } else {
            (bob.clone(), alice.clone())
        };
        let conversations: i64 = sqlx::query_scalar(
            "select count(*) from direct_conversations where user_a_id=$1 and user_b_id=$2",
        )
        .bind(*user_a.as_uuid())
        .bind(*user_b.as_uuid())
        .fetch_one(&repository.pool)
        .await
        .unwrap();
        assert_eq!(conversations, 1);
        let candidates: i64 = sqlx::query_scalar(
            "select count(*) from channels where kind='private' and circle_id is null and created_by in ($1, $2)",
        )
        .bind(*alice.as_uuid())
        .bind(*bob.as_uuid())
        .fetch_one(&repository.pool)
        .await
        .unwrap();
        assert_eq!(candidates, 1, "opposite-direction losers must be removed");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn postgres_signup_ordinals_are_unique_and_monotonic_under_parallel_first_logins() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            eprintln!("skipping postgres signup ordinal race: SPROYT_POSTGRES_TEST_URL is unset");
            return;
        };
        let repository = Arc::new(PostgresChatRepository::connect(&url).await.unwrap());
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
        // PostgreSQL tests share one CI database, so unrelated test accounts
        // may legitimately take slots between these writers.
        assert_eq!(ordinals.len(), calls);
        assert!(ordinals.iter().all(|ordinal| *ordinal > 0));
        assert!(ordinals.windows(2).all(|pair| pair[0] < pair[1]));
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
        assert!(
            repository.signup_ordinal(next).await.unwrap().unwrap() > *ordinals.last().unwrap()
        );
    }

    async fn receive_presence_for(
        events: &mut broadcast::Receiver<ChatEvent>,
        channel_id: &ChannelId,
        participant_id: &UserId,
    ) -> ChatEvent {
        loop {
            let event = events.recv().await.unwrap();
            let matches = match &event {
                ChatEvent::ParticipantJoined {
                    channel_id: event_channel,
                    participant_id: event_participant,
                }
                | ChatEvent::ParticipantLeft {
                    channel_id: event_channel,
                    participant_id: event_participant,
                } => event_channel == channel_id && event_participant == participant_id,
                _ => false,
            };
            if matches {
                return event;
            }
        }
    }

    #[tokio::test]
    async fn presence_handoff_is_atomic_across_postgres_replicas() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let first = PostgresChatRepository::connect(&url).await.unwrap();
        first.migrate().await.unwrap();
        let second = PostgresChatRepository::connect(&url).await.unwrap();
        let mut first_events = first.subscribe_presence().unwrap();
        let mut second_events = second.subscribe_presence().unwrap();
        let suffix = Uuid::now_v7().simple().to_string();
        let user = UserId::named(format!("presence-{suffix}"));
        first
            .upsert_user(User {
                id: user.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Presence user").unwrap(),
                handle: Some(Handle::new("presence-user").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        let channel = first
            .create_channel(CreateChannel {
                actor: user.clone(),
                slug: ChannelSlug::new(format!("presence-{suffix}")).unwrap(),
                name: DisplayName::new("Presence").unwrap(),
                kind: ChannelKind::Private,
                circle_id: None,
            })
            .await
            .unwrap();
        let lease_one = PresenceLease {
            channel_id: channel.id.clone(),
            participant_id: user.clone(),
            connection_id: Uuid::now_v7(),
        };
        let lease_two = PresenceLease {
            connection_id: Uuid::now_v7(),
            ..lease_one.clone()
        };

        assert_eq!(
            first
                .typing_pulse(UserId::from_uuid(Uuid::now_v7()), channel.id.clone())
                .await,
            Err(RepositoryError::PermissionDenied)
        );
        assert!(
            first
                .typing_pulse(user.clone(), channel.id.clone())
                .await
                .unwrap()
        );
        for events in [&mut first_events, &mut second_events] {
            tokio::time::timeout(std::time::Duration::from_secs(2), async {
                loop {
                    if let ChatEvent::ParticipantTyping {
                        channel_id,
                        participant_id,
                    } = events.recv().await.unwrap()
                        && channel_id == channel.id
                    {
                        assert_eq!(participant_id, user);
                        break;
                    }
                }
            })
            .await
            .expect("replica missed typing pulse");
        }

        first
            .register_presence(lease_one.clone(), std::time::Duration::from_secs(75))
            .await
            .unwrap();
        for events in [&mut first_events, &mut second_events] {
            let event = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                receive_presence_for(events, &channel.id, &user),
            )
            .await
            .expect("replica missed participant_joined");
            assert_eq!(
                event,
                ChatEvent::ParticipantJoined {
                    channel_id: channel.id.clone(),
                    participant_id: user.clone()
                }
            );
        }

        second
            .register_presence(lease_two.clone(), std::time::Duration::from_secs(75))
            .await
            .unwrap();
        first.unregister_presence(lease_one).await.unwrap();
        assert!(
            tokio::time::timeout(
                std::time::Duration::from_millis(200),
                receive_presence_for(&mut first_events, &channel.id, &user),
            )
            .await
            .is_err(),
            "overlapping handoff emitted a false presence transition"
        );

        second.unregister_presence(lease_two).await.unwrap();
        for events in [&mut first_events, &mut second_events] {
            let event = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                receive_presence_for(events, &channel.id, &user),
            )
            .await
            .expect("replica missed participant_left");
            assert_eq!(
                event,
                ChatEvent::ParticipantLeft {
                    channel_id: channel.id.clone(),
                    participant_id: user.clone()
                }
            );
        }
    }

    #[tokio::test]
    async fn postgres_repository_persists_and_reads_messages() {
        let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
            return;
        };
        let repository = std::sync::Arc::new(PostgresChatRepository::connect(&url).await.unwrap());
        repository.migrate().await.unwrap();
        let suffix = uuid::Uuid::now_v7().simple().to_string();
        super::super::verify_repository_contract(repository.as_ref(), &format!("pg-{suffix}"))
            .await;
        let rows = sqlx::query_as::<
            _,
            (
                String,
                Option<uuid::Uuid>,
                String,
                String,
                serde_json::Value,
            ),
        >(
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
            assert_ne!(
                payload,
                serde_json::json!({}),
                "{action} has no cause payload"
            );
        }
        let feature_changes: i64 = sqlx::query_scalar(
            "select count(*) from audit_events where action='circle.feature_changed'",
        )
        .fetch_one(&repository.pool)
        .await
        .unwrap();
        assert!(feature_changes >= 2, "feature update was not audited");
        let membership_left = sqlx::query_as::<
            _,
            (Option<uuid::Uuid>, String, String, serde_json::Value),
        >(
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
                    actor.is_some()
                        && kind == "channel"
                        && !target.is_empty()
                        && payload != &serde_json::json!({})
                })
        );
        let process_events = sqlx::query_as::<_, (String, Option<uuid::Uuid>)>(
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
        let alice = UserId::named(format!("postgres-alice-{suffix}"));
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
        let channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new(format!("pg-{suffix}")).unwrap(),
                name: DisplayName::new("PostgreSQL").unwrap(),
                kind: ChannelKind::Private,
                circle_id: None,
            })
            .await
            .unwrap();
        let replica = PostgresChatRepository::connect(&url).await.unwrap();
        let circle = repository
            .create_circle(CreateCircle {
                actor: alice.clone(),
                slug: ChannelSlug::new(format!("rename-pg-{suffix}")).unwrap(),
                name: DisplayName::new("Before").unwrap(),
            })
            .await
            .unwrap();
        let mut replica_circles = replica.subscribe_circle_updates().unwrap();
        repository
            .rename_circle(RenameCircle {
                actor: alice.clone(),
                circle_id: circle.id.clone(),
                name: DisplayName::circle_name("After").unwrap(),
            })
            .await
            .unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(5), replica_circles.recv())
            .await
            .unwrap()
            .unwrap();
        assert!(
            replica
                .list_circles_for_user(alice.clone())
                .await
                .unwrap()
                .iter()
                .any(|(c, _)| c.id == circle.id && c.name.as_str() == "After")
        );
        let mut replica_events = replica.subscribe_messages().unwrap();
        let mut replica_updates = replica.subscribe_message_updates().unwrap();
        let message = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("durable").unwrap(),
            })
            .await
            .unwrap();
        let notified =
            tokio::time::timeout(std::time::Duration::from_secs(2), replica_events.recv())
                .await
                .expect("second replica did not receive PostgreSQL notification")
                .unwrap();
        assert_eq!(notified, message.id);
        let loaded = replica
            .load_recent_messages(LoadRecentMessages {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                limit: crate::domain::MessageLimit::DEFAULT,
                after: None,
                before: None,
            })
            .await
            .unwrap();
        assert_eq!(loaded, vec![message.clone()]);
        let edited = repository
            .edit_message(EditMessage {
                actor: alice.clone(),
                message_id: message.id,
                body: MessageBody::new("durable, edited").unwrap(),
            })
            .await
            .unwrap();
        let update =
            tokio::time::timeout(std::time::Duration::from_secs(2), replica_updates.recv())
                .await
                .expect("second replica did not receive message edit notification")
                .unwrap();
        assert_eq!(update, ChatEvent::MessageEdited { message: edited });

        let mut writers = tokio::task::JoinSet::new();
        for index in 0..32 {
            let repository = repository.clone();
            let actor = alice.clone();
            let channel_id = channel.id.clone();
            writers.spawn(async move {
                repository
                    .append_message_idempotent(
                        SendMessage {
                            actor,
                            channel_id,
                            parent_message_id: None,
                            body: MessageBody::new(format!("concurrent-{index}")).unwrap(),
                        },
                        format!("concurrent-request-{index}"),
                    )
                    .await
                    .unwrap()
                    .sequence
            });
        }
        let mut sequences = Vec::new();
        while let Some(result) = writers.join_next().await {
            sequences.push(u64::from(result.unwrap()));
        }
        sequences.sort_unstable();
        assert_eq!(sequences, (2_u64..=33).collect::<Vec<_>>());
    }
}

#[cfg(test)]
#[path = "postgres_migration_tests.rs"]
mod migration_tests;
