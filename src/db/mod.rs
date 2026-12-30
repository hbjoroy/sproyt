mod account_export;
mod channel_references;
mod circle_emojis;
mod postgres;
mod sqlite;

#[allow(unused_imports)]
pub use postgres::PostgresChatRepository;
#[allow(unused_imports)]
pub use sqlite::SqliteChatRepository;

use sqlx::{PgPool, postgres::PgPoolOptions};
use std::sync::Arc;
use std::time::Duration;

use crate::account_data::AccountExportRepository;
use crate::agent::{AgentRepository, SharedAgentRepository};
use crate::config::{DatabaseConfig, DatabaseKind};
use crate::domain::{ChatRepository, MediaId, MessageBody, ProfileRepository, RepositoryError};
use crate::integration::{IntegrationRepository, SharedIntegrationRepository};
use crate::process::{ProcessRepository, SharedProcessRepository};

// Keep profiles with no grants visible so the owner can clean up interrupted setup.
const OWNED_AGENT_ACCESS: &str = "
    select cast(p.agent_id as text) as agent_id, u.display_name, p.expires_at as profile_expires_at,
           (select max(c.expires_at) from agent_credentials c
            where c.agent_id=p.agent_id and c.revoked_at is null) as credential_expires_at,
           cast(g.channel_id as text) as channel_id, g.scope, g.expires_at as grant_expires_at
    from agent_profiles p join users u on u.id=p.agent_id
    left join agent_grants g on g.agent_id=p.agent_id and g.channel_id is not null
                            and g.circle_id is null and g.revoked_at is null
    where p.owner_id=$1 and p.provider='sproyt-owner-ui' and p.revoked_at is null
    order by p.created_at desc, p.agent_id, g.channel_id, g.scope";

pub struct Repositories {
    pub chat: Arc<dyn ChatRepository>,
    pub profiles: Arc<dyn ProfileRepository>,
    pub(crate) account_exports: Arc<dyn AccountExportRepository>,
    pub process: SharedProcessRepository,
    pub agent: SharedAgentRepository,
    pub integration: SharedIntegrationRepository,
}

fn media_ids_from_body(body: &MessageBody) -> Result<Vec<MediaId>, RepositoryError> {
    let mut ids = Vec::new();
    let mut rest = body.as_str();
    while let Some(start) = rest.find("[[media:") {
        rest = &rest[start + 8..];
        let end = rest.find('|').ok_or(RepositoryError::Conflict)?;
        let id = MediaId::new(&rest[..end])
            .map_err(|error| RepositoryError::Storage(error.to_string()))?;
        if ids.contains(&id) {
            return Err(RepositoryError::Conflict);
        }
        ids.push(id);
        rest = &rest[end + 1..];
    }
    if ids.len() > 10 {
        return Err(RepositoryError::Conflict);
    }
    Ok(ids)
}

pub async fn migrate(config: &DatabaseConfig) -> Result<(), RepositoryError> {
    match config.kind() {
        DatabaseKind::Sqlite => {
            let repository = SqliteChatRepository::connect(config.url()).await?;
            repository.migrate().await
        }
        DatabaseKind::Postgres => postgres::migrate(config.url()).await,
    }
}

pub async fn connect_repositories(
    config: &DatabaseConfig,
    postgres_pool: Option<&PgPool>,
) -> Result<Repositories, RepositoryError> {
    match config.kind() {
        DatabaseKind::Sqlite => {
            let repository = Arc::new(SqliteChatRepository::connect(config.url()).await?);
            let chat: Arc<dyn ChatRepository> = repository.clone();
            let process: Arc<dyn ProcessRepository> = repository.clone();
            let agent: Arc<dyn AgentRepository> = repository.clone();
            let profiles: Arc<dyn ProfileRepository> = repository.clone();
            let account_exports: Arc<dyn AccountExportRepository> = repository.clone();
            let integration: Arc<dyn IntegrationRepository> = repository;
            Ok(Repositories {
                chat,
                profiles,
                account_exports,
                process,
                agent,
                integration,
            })
        }
        DatabaseKind::Postgres => {
            let pool = postgres_pool.ok_or_else(|| storage("PostgreSQL pool is missing"))?;
            let repository = Arc::new(
                PostgresChatRepository::connect_with_pool(config.url(), pool.clone()).await?,
            );
            let chat: Arc<dyn ChatRepository> = repository.clone();
            let process: Arc<dyn ProcessRepository> = repository.clone();
            let agent: Arc<dyn AgentRepository> = repository.clone();
            let profiles: Arc<dyn ProfileRepository> = repository.clone();
            let account_exports: Arc<dyn AccountExportRepository> = repository.clone();
            let integration: Arc<dyn IntegrationRepository> = repository;
            Ok(Repositories {
                chat,
                profiles,
                account_exports,
                process,
                agent,
                integration,
            })
        }
    }
}

pub async fn connect_postgres_pool(
    config: &DatabaseConfig,
    max_connections: u32,
) -> Result<Option<PgPool>, RepositoryError> {
    if config.kind() == DatabaseKind::Sqlite {
        return Ok(None);
    }
    let pool = PgPoolOptions::new()
        .max_connections(max_connections)
        .min_connections(0)
        .acquire_timeout(Duration::from_secs(5))
        .idle_timeout(Duration::from_secs(60))
        .connect(config.url())
        .await
        .map_err(sql_error)?;
    Ok(Some(pool))
}

pub(crate) fn storage(error: impl std::fmt::Display) -> RepositoryError {
    RepositoryError::Storage(error.to_string())
}

pub(crate) fn sql_error(error: sqlx::Error) -> RepositoryError {
    match &error {
        sqlx::Error::Database(database)
            if matches!(database.code().as_deref(), Some("40P01" | "40001")) =>
        {
            RepositoryError::Conflict
        }
        sqlx::Error::Database(database) if database.message() == "SPROYT_EVENT_CODE" => {
            RepositoryError::Conflict
        }
        sqlx::Error::Database(database) if database.message() == "SPROYT_EVENT_MEMBERSHIP" => {
            RepositoryError::PermissionDenied
        }
        sqlx::Error::Database(database) if database.message() == "SPROYT_MEDIA_QUOTA" => {
            RepositoryError::Quota
        }
        sqlx::Error::Database(database) if database.message() == "SPROYT_MEDIA_IMMUTABLE" => {
            RepositoryError::Conflict
        }
        sqlx::Error::Database(database) if database.is_unique_violation() => {
            RepositoryError::Conflict
        }
        sqlx::Error::Database(database) if database.is_foreign_key_violation() => {
            RepositoryError::PermissionDenied
        }
        _ => storage(error),
    }
}

#[cfg(test)]
async fn verify_media_reads_contract<R: ChatRepository>(repository: &R, suffix: &str) {
    use crate::domain::{
        ChannelKind, ChannelSlug, CreateChannel, DisplayName, LeaveChannel, MEDIA_READ_BLOCK_BYTES,
        MediaUpload, PrincipalKind, User, UserId,
    };
    let actor = UserId::named(format!("media-reader-{suffix}"));
    repository
        .upsert_user(User {
            id: actor.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Media reader").unwrap(),
            handle: None,
            external_provider: None,
            external_subject: None,
            created_at: chrono::Utc::now(),
        })
        .await
        .unwrap();
    let channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("media-reads-{suffix}")).unwrap(),
            name: DisplayName::new("Media reads").unwrap(),
            kind: ChannelKind::Private,
            circle_id: None,
        })
        .await
        .unwrap();
    let bytes: Vec<u8> = (0..MEDIA_READ_BLOCK_BYTES + 17)
        .map(|n| (n % 251) as u8)
        .collect();
    let media = repository
        .store_media(
            MediaUpload {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                filename: "video.mp4".into(),
                content_type: "video/mp4".into(),
                content: bytes.clone(),
                dimensions: None,
                preview: None,
            },
            "checksum".into(),
        )
        .await
        .unwrap();
    let mut loaded = repository
        .media_metadata(actor.clone(), media.id)
        .await
        .unwrap();
    let mut expected = media.clone();
    // PostgreSQL persists microseconds while in-memory/SQLite retain nanos.
    loaded.created_at =
        chrono::DateTime::from_timestamp_micros(loaded.created_at.timestamp_micros()).unwrap();
    expected.created_at =
        chrono::DateTime::from_timestamp_micros(expected.created_at.timestamp_micros()).unwrap();
    assert_eq!(loaded, expected);
    let outsider = UserId::named(format!("media-outsider-{suffix}"));
    assert_eq!(
        repository.media_metadata(outsider.clone(), media.id).await,
        Err(RepositoryError::NotFound)
    );
    assert_eq!(
        repository.read_media_slice(outsider, media.id, 0, 1).await,
        Err(RepositoryError::NotFound)
    );
    assert_eq!(
        repository
            .read_media_slice(actor.clone(), media.id, 0, MEDIA_READ_BLOCK_BYTES + 1)
            .await,
        Err(RepositoryError::Conflict)
    );
    assert_eq!(
        repository
            .read_media_slice(actor.clone(), media.id, 0, 0)
            .await,
        Err(RepositoryError::Conflict)
    );
    let mut actual = repository
        .read_media_slice(actor.clone(), media.id, 0, MEDIA_READ_BLOCK_BYTES)
        .await
        .unwrap();
    actual.extend(
        repository
            .read_media_slice(
                actor.clone(),
                media.id,
                MEDIA_READ_BLOCK_BYTES as u64,
                MEDIA_READ_BLOCK_BYTES,
            )
            .await
            .unwrap(),
    );
    assert_eq!(actual, bytes);
    assert_eq!(
        repository
            .read_media_slice(
                actor.clone(),
                media.id,
                MEDIA_READ_BLOCK_BYTES as u64 - 5,
                16
            )
            .await
            .unwrap(),
        bytes[MEDIA_READ_BLOCK_BYTES - 5..MEDIA_READ_BLOCK_BYTES + 11]
    );
    assert!(
        repository
            .read_media_slice(actor.clone(), media.id, bytes.len() as u64, 1)
            .await
            .unwrap()
            .is_empty()
    );
    repository
        .leave_channel(LeaveChannel {
            actor: actor.clone(),
            channel_id: channel.id,
        })
        .await
        .unwrap();
    assert_eq!(
        repository.read_media_slice(actor, media.id, 0, 1).await,
        Err(RepositoryError::NotFound)
    );
}

#[cfg(test)]
pub(crate) async fn verify_chat_repository_contract<R>(repository: &R, suffix: &str)
where
    R: ChatRepository + AccountExportRepository,
{
    use crate::domain::{
        AcceptCircleInvitation, AddChannelMember, ChannelKind, ChannelRef, ChannelSequence,
        ChannelSlug, CreateChannel, CreateCircle, CreateCircleInvitation, DeleteCircle,
        DeleteMessage, DisplayName, EditMessage, Handle, JoinChannel, LeaveChannel,
        LoadRecentMessages, MarkRead, MessageBody, MessageLimit, PORTABLE_USER_EXPORT_FORMAT,
        PrincipalKind, SendMessage, User, UserId,
    };
    use chrono::Utc;

    repository.health_check().await.unwrap();
    verify_media_reads_contract(repository, suffix).await;
    verify_saved_emoji_contract(repository, suffix).await;
    verify_emoji_use_contract(repository, suffix).await;
    verify_circle_emoji_contract(repository, suffix).await;
    verify_saved_status_history_contract(repository, suffix).await;
    verify_circle_favorites_contract(repository, suffix).await;
    verify_circle_moderator_contract(repository, suffix).await;
    verify_channel_governance_contract(repository, suffix).await;
    verify_enrollment_invitation_contract(repository, &format!("{suffix}-enrollment")).await;
    let actor = UserId::named(format!("chat-contract-actor-{suffix}"));
    repository
        .upsert_user(User {
            id: actor.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Chat contract actor").unwrap(),
            handle: Some(Handle::new("chat-contract-actor").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    let actor_ordinal = repository
        .signup_ordinal(actor.clone())
        .await
        .unwrap()
        .unwrap();
    let badge_agent = UserId::named(format!("chat-contract-badge-agent-{suffix}"));
    repository
        .upsert_user(User {
            id: badge_agent.clone(),
            kind: PrincipalKind::Agent,
            display_name: DisplayName::new("Badge contract agent").unwrap(),
            handle: None,
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    assert_eq!(repository.signup_ordinal(badge_agent).await.unwrap(), None);
    let later_human = UserId::named(format!("chat-contract-badge-human-{suffix}"));
    repository
        .upsert_user(User {
            id: later_human.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Badge contract human").unwrap(),
            handle: Some(Handle::new("badge-contract-human").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    let later_human_ordinal = repository
        .signup_ordinal(later_human.clone())
        .await
        .unwrap()
        .unwrap();
    // Repository-contract implementations may share a database with concurrent
    // tests.  The durable promise is strictly increasing allocation, not that
    // no other human can be assigned a number between these two sign-ins.
    assert!(later_human_ordinal > actor_ordinal);
    repository
        .upsert_user(User {
            id: actor.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Chat contract actor renamed").unwrap(),
            handle: Some(Handle::new("chat-contract-actor").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository.signup_ordinal(actor.clone()).await.unwrap(),
        Some(actor_ordinal)
    );
    repository
        .upsert_user(User {
            id: actor.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Chat contract actor").unwrap(),
            handle: Some(Handle::new("chat-contract-actor").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    let profiles = repository.list_user_profiles(actor.clone()).await.unwrap();
    let public_profiles = serde_json::to_string(&profiles).unwrap();
    assert!(!public_profiles.contains("signup_ordinal"));
    assert!(public_profiles.contains("early_adopter"));
    assert_eq!(
        repository
            .export_user_data(actor.clone())
            .await
            .unwrap()
            .signup_ordinal,
        Some(actor_ordinal)
    );
    let thread_circle = repository
        .create_circle(CreateCircle {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("chat-thread-circle-{suffix}")).unwrap(),
            name: DisplayName::new("Thread contract circle").unwrap(),
        })
        .await
        .unwrap();
    let channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("chat-contract-{suffix}")).unwrap(),
            name: DisplayName::new("Chat contract channel").unwrap(),
            kind: ChannelKind::Local,
            circle_id: Some(thread_circle.id.clone()),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .add_channel_member(AddChannelMember {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                user_id: later_human.clone(),
            })
            .await,
        Err(RepositoryError::PermissionDenied),
        "a circle channel still requires circle membership"
    );
    for kind in [
        ChannelKind::Public,
        ChannelKind::Local,
        ChannelKind::Private,
    ] {
        let unscoped = repository
            .create_channel(CreateChannel {
                actor: actor.clone(),
                slug: ChannelSlug::new(format!("chat-{}-{suffix}", kind.as_str())).unwrap(),
                name: DisplayName::new(format!("Unscoped channel {}", kind.as_str())).unwrap(),
                kind: kind.clone(),
                circle_id: None,
            })
            .await
            .unwrap();
        let result = repository
            .add_channel_member(AddChannelMember {
                actor: actor.clone(),
                channel_id: unscoped.id.clone(),
                user_id: later_human.clone(),
            })
            .await;
        if kind == ChannelKind::Private {
            assert_eq!(result, Err(RepositoryError::PermissionDenied));
            continue;
        }
        assert_eq!(result.unwrap().user_id, later_human);
        assert_eq!(
            repository
                .add_channel_member(AddChannelMember {
                    actor: later_human.clone(),
                    channel_id: unscoped.id,
                    user_id: actor.clone(),
                })
                .await,
            Err(RepositoryError::PermissionDenied),
            "ordinary channel members cannot add people"
        );
    }
    let direct = repository
        .open_direct_channel(actor.clone(), later_human.clone())
        .await
        .unwrap();
    let personal = repository.open_personal_space(actor.clone()).await.unwrap();
    for restricted in [direct, personal] {
        assert_eq!(
            repository
                .add_channel_member(AddChannelMember {
                    actor: actor.clone(),
                    channel_id: restricted.id,
                    user_id: later_human.clone(),
                })
                .await,
            Err(RepositoryError::PermissionDenied),
            "direct and personal channels do not allow membership management"
        );
    }
    let general_id = match repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new("general").unwrap(),
            name: DisplayName::new("General").unwrap(),
            kind: ChannelKind::Public,
            circle_id: None,
        })
        .await
    {
        Ok(channel) => channel.id,
        Err(RepositoryError::Conflict) => {
            repository
                .list_channels_for_user(actor.clone())
                .await
                .unwrap()
                .into_iter()
                .find(|channel| channel.slug.as_str() == "general")
                .expect("bootstrapped general must be visible to authenticated users")
                .id
        }
        Err(error) => panic!("could not create or load general: {error}"),
    };
    let general_member = UserId::named(format!("chat-general-member-{suffix}"));
    repository
        .upsert_user(User {
            id: general_member.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("General member").unwrap(),
            handle: Some(Handle::new("general-member").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    assert!(
        repository
            .list_channels_for_user(general_member)
            .await
            .unwrap()
            .iter()
            .any(|summary| summary.id == general_id),
        "new authenticated users must inherit general"
    );
    let mut first = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("first").unwrap(),
            },
            "same-request".to_owned(),
        )
        .await
        .unwrap();
    assert_eq!(first.sender_display_name.as_str(), "Chat contract actor");
    let added_reaction = repository
        .toggle_message_reaction(actor.clone(), first.id, "👍".to_owned())
        .await
        .unwrap();
    assert!(added_reaction.added);
    assert_eq!(added_reaction.count, 1);
    assert_eq!(
        repository
            .list_channel_reactions(actor.clone(), channel.id.clone())
            .await
            .unwrap(),
        vec![crate::domain::MessageReactionSummary {
            message_id: first.id,
            emoji: "👍".to_owned(),
            count: 1,
            reacted_by_me: true,
            user_ids: vec![actor.clone()],
        }]
    );
    let removed_reaction = repository
        .toggle_message_reaction(actor.clone(), first.id, "👍".to_owned())
        .await
        .unwrap();
    assert!(!removed_reaction.added);
    assert_eq!(removed_reaction.count, 0);
    assert!(
        repository
            .list_channel_reactions(actor.clone(), channel.id.clone())
            .await
            .unwrap()
            .is_empty()
    );
    repository
        .upsert_user(User {
            id: actor.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Renamed chat contract actor").unwrap(),
            handle: Some(Handle::new("chat-contract-actor").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    let updated_profile = repository
        .update_profile(
            actor.clone(),
            DisplayName::new("Renamed chat contract actor").unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(
        updated_profile.user.display_name.as_str(),
        "Renamed chat contract actor"
    );
    let replay = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("first").unwrap(),
            },
            "same-request".to_owned(),
        )
        .await
        .unwrap();
    assert_eq!(first, replay);
    let mismatched_replay = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("different").unwrap(),
            },
            "same-request".to_owned(),
        )
        .await;
    assert_eq!(mismatched_replay, Err(RepositoryError::Conflict));
    assert_eq!(
        repository
            .edit_message(EditMessage {
                actor: UserId::named(format!("{suffix}-other")),
                message_id: first.id,
                body: MessageBody::new("not allowed").unwrap(),
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let original_sequence = first.sequence;
    first = repository
        .edit_message(EditMessage {
            actor: actor.clone(),
            message_id: first.id,
            body: MessageBody::new("first, edited").unwrap(),
        })
        .await
        .unwrap();
    assert_eq!(first.body.as_str(), "first, edited");
    assert_eq!(first.sequence, original_sequence);
    assert!(first.edited_at.is_some());
    assert_eq!(
        repository
            .load_recent_messages(LoadRecentMessages {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                limit: MessageLimit::DEFAULT,
                after: None,
                before: None,
            })
            .await
            .unwrap(),
        vec![first.clone()]
    );
    assert_eq!(
        repository
            .mark_read(MarkRead {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                sequence: first.sequence,
            })
            .await
            .unwrap()
            .last_read_sequence,
        first.sequence
    );
    let second = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("second").unwrap(),
            },
            "second-request".to_owned(),
        )
        .await
        .unwrap();
    assert_eq!(
        second.sender_display_name.as_str(),
        "Renamed chat contract actor"
    );
    let third = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("third").unwrap(),
            },
            "third-request".to_owned(),
        )
        .await
        .unwrap();
    assert_eq!(
        repository
            .load_recent_messages(LoadRecentMessages {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                limit: MessageLimit::new(2),
                after: Some(ChannelSequence::new(0)),
                before: None,
            })
            .await
            .unwrap(),
        vec![first.clone(), second.clone()]
    );
    assert_eq!(
        repository
            .load_recent_messages(LoadRecentMessages {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                limit: MessageLimit::new(2),
                after: Some(second.sequence),
                before: None,
            })
            .await
            .unwrap(),
        vec![third]
    );
    assert_eq!(
        repository
            .load_recent_messages(LoadRecentMessages {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                limit: MessageLimit::new(2),
                after: None,
                before: Some(ChannelSequence::new(3)),
            })
            .await
            .unwrap(),
        vec![first.clone(), second.clone()]
    );
    assert_eq!(
        repository
            .load_recent_messages(LoadRecentMessages {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                limit: MessageLimit::new(2),
                after: Some(ChannelSequence::new(0)),
                before: Some(ChannelSequence::new(3)),
            })
            .await,
        Err(RepositoryError::Conflict)
    );
    let summary = repository
        .list_channels_for_user(actor.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|summary| summary.id == channel.id)
        .unwrap();
    assert_eq!(summary.last_read_sequence, ChannelSequence::new(1));
    assert_eq!(summary.latest_sequence, ChannelSequence::new(3));
    assert_eq!(
        summary.latest_excerpt,
        Some("Renamed chat contract actor · third".to_owned())
    );

    assert_eq!(
        repository
            .delete_message(DeleteMessage {
                actor: UserId::named(format!("{suffix}-other")),
                message_id: first.id,
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let deleted = repository
        .delete_message(DeleteMessage {
            actor: actor.clone(),
            message_id: first.id,
        })
        .await
        .unwrap();
    assert_eq!(deleted.id, first.id);
    assert_eq!(deleted.sequence, first.sequence);
    assert_eq!(deleted.body.as_str(), "Meldinga er sletta.");
    assert!(deleted.edited_at.is_none());
    assert!(deleted.deleted_at.is_some());
    assert!(matches!(
        repository
            .edit_message(EditMessage {
                actor: actor.clone(),
                message_id: first.id,
                body: MessageBody::new("kan ikkje hentast tilbake").unwrap(),
            })
            .await,
        Err(RepositoryError::PermissionDenied) | Err(RepositoryError::Conflict)
    ));
    assert_eq!(repository.load_message(first.id).await.unwrap(), deleted);

    let reply = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: Some(second.id),
                body: MessageBody::new("svar i tråden").unwrap(),
            },
            "thread-reply-request".to_owned(),
        )
        .await
        .unwrap();
    assert_eq!(reply.parent_message_id, Some(second.id));
    assert_eq!(reply.channel_id, second.channel_id);
    assert!(matches!(
        repository
            .append_message(SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: Some(reply.id),
                body: MessageBody::new("nested reply").unwrap(),
            })
            .await,
        Err(RepositoryError::Conflict)
    ));
    assert_eq!(repository.load_message(reply.id).await.unwrap(), reply);
    let thread_reader = UserId::named(format!("thread-reader-{suffix}"));
    repository
        .upsert_user(User {
            id: thread_reader.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Thread reader").unwrap(),
            handle: Some(Handle::new("thread-reader").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    let thread_invite = repository
        .create_circle_invitation(CreateCircleInvitation {
            actor: actor.clone(),
            circle_id: thread_circle.id.clone(),
        })
        .await
        .unwrap();
    repository
        .accept_circle_invitation(AcceptCircleInvitation {
            actor: thread_reader.clone(),
            token: thread_invite.token,
        })
        .await
        .unwrap();
    repository
        .add_channel_member(AddChannelMember {
            actor: actor.clone(),
            channel_id: channel.id.clone(),
            user_id: thread_reader.clone(),
        })
        .await
        .unwrap();
    let default_channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!(
                "{}-prat",
                thread_circle.id.to_string().replace('-', "")
            ))
            .unwrap(),
            name: DisplayName::new("Prat").unwrap(),
            kind: ChannelKind::Private,
            circle_id: Some(thread_circle.id.clone()),
        })
        .await
        .unwrap();
    repository
        .add_channel_member(AddChannelMember {
            actor: actor.clone(),
            channel_id: default_channel.id.clone(),
            user_id: thread_reader.clone(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .leave_channel(LeaveChannel {
                actor: thread_reader.clone(),
                channel_id: default_channel.id.clone(),
            })
            .await,
        Err(RepositoryError::PermissionDenied),
        "the circle's default Prat channel must not be leaveable"
    );
    assert_eq!(
        repository
            .load_thread(thread_reader.clone(), second.id)
            .await
            .unwrap(),
        vec![second.clone(), reply.clone()]
    );
    let summary = repository
        .list_thread_summaries(thread_reader.clone(), channel.id.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|summary| summary.root_message_id == second.id)
        .unwrap();
    assert_eq!(summary.reply_count, 1);
    assert_eq!(summary.unread_count, 1);
    assert!(
        repository
            .list_channels_for_user(thread_reader.clone())
            .await
            .unwrap()
            .iter()
            .any(|entry| entry.id == channel.id && entry.has_unread_thread_replies)
    );

    assert_eq!(summary.latest_sequence, reply.sequence);
    // A reply arriving beyond the captured channel limit stays unread. A retry
    // with an older limit cannot rewind either marker.
    for (limit, expected_unread, expected_marker) in [
        (second.sequence, true, second.sequence),
        (reply.sequence, false, reply.sequence),
        (second.sequence, false, reply.sequence),
    ] {
        repository
            .mark_all_read(
                thread_reader.clone(),
                [(
                    *channel.id.as_uuid(),
                    i64::try_from(u64::from(limit)).unwrap(),
                )]
                .into(),
            )
            .await
            .unwrap();
        let entry = repository
            .list_channels_for_user(thread_reader.clone())
            .await
            .unwrap()
            .into_iter()
            .find(|c| c.id == channel.id)
            .unwrap();
        assert_eq!(entry.has_unread_thread_replies, expected_unread);
        assert_eq!(entry.last_read_sequence, expected_marker);
    }
    let roots = repository
        .thread_root_previews(
            thread_reader.clone(),
            channel.id.clone(),
            vec![second.id, reply.id],
        )
        .await
        .unwrap();
    assert_eq!(roots.len(), 1);
    assert_eq!(roots[0].id, second.id);
    assert_eq!(roots[0].preview, "second");
    assert_eq!(
        roots[0].author.as_deref(),
        Some(second.sender_display_name.as_str())
    );
    assert_eq!(
        repository
            .thread_root_previews(
                thread_reader.clone(),
                default_channel.id.clone(),
                vec![second.id]
            )
            .await
            .unwrap(),
        vec![]
    );
    assert_eq!(
        repository
            .thread_root_previews(
                UserId::named(format!("{suffix}-other")),
                channel.id.clone(),
                vec![second.id]
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .thread_root_previews(
                thread_reader.clone(),
                channel.id.clone(),
                vec![second.id; 31]
            )
            .await,
        Err(RepositoryError::Conflict)
    );
    assert_eq!(
        repository
            .thread_root_previews(
                thread_reader.clone(),
                channel.id.clone(),
                vec![second.id; 30]
            )
            .await
            .unwrap()
            .len(),
        1
    );
    repository
        .delete_message(DeleteMessage {
            actor: actor.clone(),
            message_id: reply.id,
        })
        .await
        .unwrap();
    let summary = repository
        .list_thread_summaries(thread_reader.clone(), channel.id.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|s| s.root_message_id == second.id)
        .unwrap();
    assert_eq!(
        (
            summary.reply_count,
            summary.unread_count,
            summary.latest_sequence
        ),
        (0, 0, reply.sequence)
    );
    let read = repository
        .mark_thread_read(thread_reader.clone(), second.id, reply.sequence)
        .await
        .unwrap();
    assert_eq!(read.unread_count, 0);
    assert_eq!(
        repository
            .mark_thread_read(thread_reader.clone(), second.id, ChannelSequence::new(0))
            .await
            .unwrap()
            .unread_count,
        0
    );
    let summary = repository
        .mark_thread_read(thread_reader.clone(), second.id, reply.sequence)
        .await
        .unwrap();
    assert_eq!(
        (
            summary.reply_count,
            summary.unread_count,
            summary.latest_sequence
        ),
        (0, 0, reply.sequence)
    );
    repository
        .delete_message(DeleteMessage {
            actor: actor.clone(),
            message_id: second.id,
        })
        .await
        .unwrap();
    let roots = repository
        .thread_root_previews(thread_reader, channel.id.clone(), vec![second.id])
        .await
        .unwrap();
    assert_eq!(roots.len(), 1);
    assert!(roots[0].deleted);
    assert_eq!(roots[0].preview, "Meldinga er sletta");
    assert_eq!(roots[0].author, None);
    assert_eq!(roots[0].sent_at, None);

    let circle = repository
        .create_circle(CreateCircle {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("chat-circle-{suffix}")).unwrap(),
            name: DisplayName::new("Chat contract circle").unwrap(),
        })
        .await
        .unwrap();
    let invite = repository
        .create_circle_invitation(CreateCircleInvitation {
            actor: actor.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .unwrap();
    let circle_channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("chat-circle-channel-{suffix}")).unwrap(),
            name: DisplayName::new("Circle channel").unwrap(),
            kind: ChannelKind::Local,
            circle_id: Some(circle.id.clone()),
        })
        .await
        .unwrap();
    let member = UserId::named(format!("chat-contract-member-{suffix}"));
    repository
        .upsert_user(User {
            id: member.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Chat contract member").unwrap(),
            handle: Some(Handle::new("chat-contract-member").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .join_channel(JoinChannel {
                actor: member.clone(),
                channel: ChannelRef::Id(circle_channel.id.clone()),
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    repository
        .accept_circle_invitation(AcceptCircleInvitation {
            actor: member.clone(),
            token: invite.token.clone(),
        })
        .await
        .unwrap();
    let circle_profiles = repository
        .list_circle_user_profiles(actor.clone(), circle.id.clone())
        .await
        .unwrap();
    assert!(
        circle_profiles
            .iter()
            .any(|profile| profile.user.id == actor)
    );
    assert!(
        circle_profiles
            .iter()
            .any(|profile| profile.user.id == member)
    );
    let outsider = UserId::named(format!("chat-contract-outsider-{suffix}"));
    repository
        .upsert_user(User {
            id: outsider.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Chat contract outsider").unwrap(),
            handle: Some(Handle::new("chat-contract-outsider").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    let mut global_channels = Vec::new();
    for (slug, kind) in [
        ("public", ChannelKind::Public),
        ("local", ChannelKind::Local),
        ("private", ChannelKind::Private),
    ] {
        global_channels.push(
            repository
                .create_channel(CreateChannel {
                    actor: actor.clone(),
                    slug: ChannelSlug::new(format!("felles-{slug}-{suffix}")).unwrap(),
                    name: DisplayName::new(format!("Felles {slug}")).unwrap(),
                    kind,
                    circle_id: None,
                })
                .await
                .unwrap(),
        );
    }
    let [public, local, private] = global_channels.as_slice() else {
        unreachable!();
    };
    let discoverable = repository
        .list_joinable_channels(outsider.clone(), None)
        .await
        .unwrap();
    assert!(discoverable.iter().any(|item| item.channel.id == public.id));
    assert!(discoverable.iter().any(|item| item.channel.id == local.id));
    assert!(discoverable.iter().all(|item| {
        item.channel.circle_id.is_none()
            && item.channel.kind != ChannelKind::Private
            && item.channel.id != private.id
    }));
    assert!(
        !repository
            .list_joinable_channels(actor.clone(), None)
            .await
            .unwrap()
            .iter()
            .any(|item| item.channel.id == public.id || item.channel.id == local.id)
    );
    assert_eq!(
        repository
            .list_joinable_channels(
                UserId::named(format!("chat-contract-unknown-{suffix}")),
                None
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .list_joinable_channels(outsider.clone(), Some(circle.id.clone()))
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let joined = repository
        .join_channel(JoinChannel {
            actor: outsider.clone(),
            channel: ChannelRef::Id(public.id.clone()),
        })
        .await
        .unwrap();
    assert_eq!(joined.channel_id, public.id);
    let resolved = repository
        .resolve_channel_references(
            outsider.clone(),
            public.id.clone(),
            vec![
                public.slug.to_string(),
                local.slug.to_string(),
                private.slug.to_string(),
                circle_channel.slug.to_string(),
            ],
        )
        .await
        .unwrap();
    assert_eq!(resolved.len(), 2);
    assert!(
        resolved
            .iter()
            .any(|target| target.id == public.id && target.is_member)
    );
    assert!(
        resolved
            .iter()
            .any(|target| target.id == local.id && !target.is_member)
    );
    assert_eq!(
        repository
            .resolve_channel_references(
                outsider.clone(),
                local.id.clone(),
                vec![public.slug.to_string()]
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );

    assert!(
        !repository
            .list_joinable_channels(outsider.clone(), None)
            .await
            .unwrap()
            .iter()
            .any(|item| item.channel.id == public.id)
    );

    assert_eq!(
        repository
            .list_circle_user_profiles(outsider.clone(), circle.id.clone())
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .add_channel_member(AddChannelMember {
                actor: actor.clone(),
                channel_id: circle_channel.id.clone(),
                user_id: outsider.clone(),
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let shared_channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("chat-shared-{suffix}")).unwrap(),
            name: DisplayName::new("Shared channel").unwrap(),
            kind: ChannelKind::Public,
            circle_id: None,
        })
        .await
        .unwrap();
    let owner_membership = repository
        .add_channel_member(AddChannelMember {
            actor: actor.clone(),
            channel_id: shared_channel.id.clone(),
            user_id: actor.clone(),
        })
        .await
        .unwrap();
    assert_eq!(owner_membership.role, crate::domain::MembershipRole::Owner);
    for _ in 0..2 {
        let membership = repository
            .add_channel_member(AddChannelMember {
                actor: actor.clone(),
                channel_id: shared_channel.id.clone(),
                user_id: outsider.clone(),
            })
            .await
            .unwrap();
        assert_eq!(membership.user_id, outsider);
        assert_eq!(membership.role, crate::domain::MembershipRole::Member);
    }
    assert_eq!(
        repository
            .add_channel_member(AddChannelMember {
                actor: outsider.clone(),
                channel_id: shared_channel.id,
                user_id: member.clone(),
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let private_channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("chat-private-outsider-{suffix}")).unwrap(),
            name: DisplayName::new("Private channel").unwrap(),
            kind: ChannelKind::Private,
            circle_id: None,
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .add_channel_member(AddChannelMember {
                actor: actor.clone(),
                channel_id: private_channel.id,
                user_id: outsider.clone(),
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert!(
        !repository
            .list_channels_for_user(member.clone())
            .await
            .unwrap()
            .iter()
            .any(|summary| summary.id == circle_channel.id)
    );
    assert!(
        repository
            .list_joinable_channels(member.clone(), Some(circle.id.clone()))
            .await
            .unwrap()
            .iter()
            .any(|channel| channel.channel.id == circle_channel.id)
    );
    repository
        .join_channel(JoinChannel {
            actor: member.clone(),
            channel: ChannelRef::Id(circle_channel.id.clone()),
        })
        .await
        .unwrap();
    let later_circle_channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("chat-circle-later-{suffix}")).unwrap(),
            name: DisplayName::new("Later circle channel").unwrap(),
            kind: ChannelKind::Private,
            circle_id: Some(circle.id.clone()),
        })
        .await
        .unwrap();
    let alias = ChannelSlug::new(format!(
        "turprat-{}",
        suffix.chars().take(24).collect::<String>()
    ))
    .unwrap();
    let prefixed = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("{}-{alias}", circle.id.as_uuid().simple())).unwrap(),
            name: DisplayName::new("Turprat").unwrap(),
            kind: ChannelKind::Public,
            circle_id: Some(circle.id.clone()),
        })
        .await
        .unwrap();
    let resolved = repository
        .resolve_channel_references(
            member.clone(),
            circle_channel.id.clone(),
            vec![
                alias.to_string(),
                alias.to_string(),
                prefixed.slug.to_string(),
                public.slug.to_string(),
                later_circle_channel.slug.to_string(),
            ],
        )
        .await
        .unwrap();
    assert_eq!(resolved.len(), 2);
    assert!(
        resolved
            .iter()
            .all(|target| target.id == prefixed.id && !target.is_member)
    );
    assert!(resolved.iter().any(|target| target.slug == alias.as_str()));
    assert!(
        resolved
            .iter()
            .any(|target| target.slug == prefixed.slug.as_str())
    );
    let qualified = format!("{}#turprat", circle.slug);
    for (reader, expected) in [(actor.clone(), 1), (outsider.clone(), 0)] {
        let links = repository
            .resolve_channel_references(reader, public.id.clone(), vec![qualified.clone()])
            .await
            .unwrap();
        assert_eq!(links.len(), expected);
        if let Some(link) = links.first() {
            assert_eq!(link.id, prefixed.id);
            assert_eq!(link.circle_id, Some(circle.id.clone()));
            assert_eq!(link.slug, qualified);
        }
    }
    assert_eq!(
        repository
            .create_channel(CreateChannel {
                actor: actor.clone(),
                slug: ChannelSlug::new(format!("collision-{suffix}")).unwrap(),
                name: DisplayName::new("cIRCLE-Channel").unwrap(),
                kind: ChannelKind::Local,
                circle_id: Some(circle.id.clone()),
            })
            .await,
        Err(RepositoryError::Conflict)
    );
    repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: alias.clone(),
            name: DisplayName::new("Another Turprat").unwrap(),
            kind: ChannelKind::Local,
            circle_id: Some(circle.id.clone()),
        })
        .await
        .unwrap();
    assert!(
        repository
            .resolve_channel_references(
                member.clone(),
                circle_channel.id.clone(),
                vec![alias.to_string()]
            )
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        !repository
            .list_channels_for_user(member.clone())
            .await
            .unwrap()
            .iter()
            .any(|summary| summary.id == later_circle_channel.id)
    );
    assert_eq!(
        repository
            .join_channel(JoinChannel {
                actor: member.clone(),
                channel: ChannelRef::Id(later_circle_channel.id.clone())
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    repository
        .add_channel_member(AddChannelMember {
            actor: actor.clone(),
            channel_id: later_circle_channel.id.clone(),
            user_id: member.clone(),
        })
        .await
        .unwrap();
    for sequence in 1..=205 {
        repository
            .append_message(SendMessage {
                actor: actor.clone(),
                channel_id: circle_channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new(format!("portable message {sequence}")).unwrap(),
            })
            .await
            .unwrap();
    }
    // Compare persisted timestamps: PostgreSQL stores microsecond precision.
    let persisted_circle = repository
        .list_circles_for_user(actor.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|(entry, _)| entry.id == circle.id)
        .unwrap()
        .0;
    // Existing IDs, roles, invitations and complete history survive rename.
    let rename_invite = repository
        .create_circle_invitation(CreateCircleInvitation {
            actor: actor.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .unwrap();
    for denied in [&member, &UserId::named(format!("rename-outsider-{suffix}"))] {
        assert_eq!(
            repository
                .rename_circle(crate::domain::RenameCircle {
                    actor: denied.clone(),
                    circle_id: circle.id.clone(),
                    name: DisplayName::circle_name("Denied").unwrap(),
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        );
    }
    let mut rename_events = repository.subscribe_circle_updates().unwrap();
    let renamed = repository
        .rename_circle(crate::domain::RenameCircle {
            actor: actor.clone(),
            circle_id: circle.id.clone(),
            name: DisplayName::circle_name(format!("  {}  ", "Ω".repeat(120))).unwrap(),
        })
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), rename_events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(renamed.id, circle.id);
    assert_eq!(renamed.slug, circle.slug);
    assert_eq!(renamed.created_at, persisted_circle.created_at);
    assert_eq!(renamed.created_by, circle.created_by);
    assert_eq!(renamed.name.as_str(), "Ω".repeat(120));
    let accepted = repository
        .accept_circle_invitation(AcceptCircleInvitation {
            actor: UserId::named(format!("chat-contract-outsider-{suffix}")),
            token: rename_invite.token,
        })
        .await
        .unwrap();
    assert_eq!(accepted.circle_id, circle.id);
    let export = repository.export_user_data(member.clone()).await.unwrap();
    assert_eq!(export.circles[0].circle, renamed);
    assert_eq!(export.format, PORTABLE_USER_EXPORT_FORMAT);
    assert_eq!(export.user.id, member);
    assert_eq!(export.circles.len(), 1);
    assert_eq!(export.circles[0].circle.id, circle.id);
    assert!(
        export
            .channels
            .iter()
            .any(|channel| channel.channel.id == general_id),
        "general must be included in the member export"
    );
    let exported_circle_channel = export
        .channels
        .iter()
        .find(|channel| channel.channel.id == circle_channel.id)
        .expect("accepted circle channel must be exported");
    assert_eq!(
        exported_circle_channel.messages.len(),
        205,
        "portable export must not apply the interactive history limit"
    );
    assert_eq!(
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: member.clone(),
                token: invite.token,
            })
            .await,
        Err(RepositoryError::NotFound)
    );
    repository
        .leave_channel(LeaveChannel {
            actor: member.clone(),
            channel_id: circle_channel.id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .load_recent_messages(LoadRecentMessages {
                actor: member.clone(),
                channel_id: circle_channel.id.clone(),
                limit: MessageLimit::DEFAULT,
                after: None,
                before: None,
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .delete_circle(DeleteCircle {
                actor: member.clone(),
                circle_id: circle.id.clone(),
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    repository
        .delete_circle(DeleteCircle {
            actor: actor.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .unwrap();
    assert!(
        repository
            .list_circles_for_user(actor.clone())
            .await
            .unwrap()
            .into_iter()
            .all(|(listed, _)| listed.id != circle.id)
    );
    assert!(
        repository
            .list_circles_for_user(member.clone())
            .await
            .unwrap()
            .into_iter()
            .all(|(listed, _)| listed.id != circle.id)
    );
    assert_eq!(
        repository
            .join_channel(JoinChannel {
                actor,
                channel: ChannelRef::Id(circle_channel.id),
            })
            .await,
        Err(RepositoryError::NotFound)
    );
}

#[cfg(test)]
async fn verify_saved_status_history_contract<R: ChatRepository + AccountExportRepository>(
    repository: &R,
    suffix: &str,
) {
    use crate::domain::{DisplayName, PrincipalKind, RepositoryError, User, UserId};
    use chrono::{Duration, Utc};
    let owner = UserId::named(format!("status-owner-{suffix}"));
    let other = UserId::named(format!("status-other-{suffix}"));
    for id in [&owner, &other] {
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Status owner").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
    }
    let empty = repository
        .set_user_status(owner.clone(), "".into(), "".into(), None)
        .await
        .unwrap();
    assert!(empty.status_text.is_empty());
    assert!(
        repository
            .saved_statuses(owner.clone())
            .await
            .unwrap()
            .is_empty()
    );
    for _ in 0..3 {
        repository
            .set_user_status(owner.clone(), "Working".into(), "💻".into(), None)
            .await
            .unwrap();
    }
    repository
        .set_user_status(owner.clone(), "Working".into(), "🏡".into(), None)
        .await
        .unwrap();
    repository
        .set_user_status(owner.clone(), "".into(), "☀️".into(), None)
        .await
        .unwrap();
    repository
        .set_user_status(
            owner.clone(),
            "Expired".into(),
            "".into(),
            Some(Utc::now() - Duration::hours(1)),
        )
        .await
        .unwrap();
    let saved = repository.saved_statuses(owner.clone()).await.unwrap();
    assert_eq!(saved.len(), 4);
    assert_eq!(
        (&saved[0].text, &saved[0].emoji, saved[0].save_count),
        (&"Working".to_owned(), &"💻".to_owned(), 3)
    );
    assert_eq!(saved[1].text, "Expired");
    assert!(
        repository
            .saved_statuses(other.clone())
            .await
            .unwrap()
            .is_empty()
    );
    let exported = repository.export_user_data(owner.clone()).await.unwrap();
    assert_eq!(exported.saved_statuses, saved);
    assert!(
        repository
            .export_user_data(other.clone())
            .await
            .unwrap()
            .saved_statuses
            .is_empty()
    );
    let current = repository
        .set_user_status(owner.clone(), "Active".into(), "💻".into(), None)
        .await
        .unwrap();
    repository
        .remove_saved_status(other.clone(), "Active".into(), "💻".into())
        .await
        .unwrap();
    assert!(
        repository
            .saved_statuses(owner.clone())
            .await
            .unwrap()
            .iter()
            .any(|status| status.text == "Active")
    );
    for _ in 0..2 {
        repository
            .remove_saved_status(owner.clone(), "Active".into(), "💻".into())
            .await
            .unwrap();
    }
    let after = repository
        .list_user_profiles(owner.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|profile| profile.user.id == owner)
        .unwrap();
    assert_eq!(after, current);
    assert!(
        !repository
            .saved_statuses(owner.clone())
            .await
            .unwrap()
            .iter()
            .any(|status| status.text == "Active")
    );
    assert_eq!(
        repository
            .remove_saved_status(
                UserId::named(format!("missing-status-{suffix}")),
                "Active".into(),
                "💻".into()
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    for index in 0..26 {
        repository
            .set_user_status(owner.clone(), format!("Choice {index:02}"), "".into(), None)
            .await
            .unwrap();
    }
    let saved = repository.saved_statuses(owner.clone()).await.unwrap();
    assert_eq!(saved.len(), 20);
    assert_eq!(saved[0].save_count, 3);
    assert_eq!(saved[1].text, "Choice 25");
    assert!(!saved.iter().any(|status| status.text == "Choice 00"));
    let (one, two) = tokio::join!(
        repository.set_user_status(owner.clone(), "Device one".into(), "".into(), None),
        repository.set_user_status(owner.clone(), "Device two".into(), "".into(), None),
    );
    one.unwrap();
    two.unwrap();
    let saved = repository.saved_statuses(owner.clone()).await.unwrap();
    assert_eq!(saved.len(), 20);
    assert!(saved.iter().any(|status| status.text == "Device one"));
    assert!(saved.iter().any(|status| status.text == "Device two"));
    let (remove, save) = tokio::join!(
        repository.remove_saved_status(owner.clone(), "Concurrent".into(), "".into()),
        repository.set_user_status(owner.clone(), "Concurrent".into(), "".into(), None),
    );
    remove.unwrap();
    save.unwrap();
    let profile = repository
        .list_user_profiles(owner.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|profile| profile.user.id == owner)
        .unwrap();
    assert_eq!(profile.status_text, "Concurrent");
    assert!(
        repository
            .saved_statuses(owner.clone())
            .await
            .unwrap()
            .len()
            <= 20
    );
    let serialized =
        serde_json::to_value(repository.export_user_data(owner).await.unwrap()).unwrap();
    assert!(serialized["saved_statuses"][0]["last_used_at"].is_string());
    assert!(serialized["saved_statuses"][0]["save_count"].is_i64());
}

#[cfg(test)]
#[tokio::test]
async fn memory_saved_status_history_contract() {
    verify_saved_status_history_contract(
        &crate::domain::InMemoryChatRepository::default(),
        "memory-status",
    )
    .await;
}

#[cfg(test)]
#[tokio::test]
async fn sqlite_saved_status_history_contract() {
    let repository = SqliteChatRepository::connect("sqlite::memory:")
        .await
        .unwrap();
    repository.migrate().await.unwrap();
    verify_saved_status_history_contract(&repository, "sqlite-status").await;
}

#[cfg(test)]
#[tokio::test]
async fn postgres_saved_status_history_contract() {
    let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
        return;
    };
    let repository = PostgresChatRepository::connect(&url).await.unwrap();
    repository.migrate().await.unwrap();
    verify_saved_status_history_contract(&repository, &uuid::Uuid::now_v7().simple().to_string())
        .await;
}

#[cfg(test)]
async fn verify_circle_favorites_contract<R: ChatRepository + AccountExportRepository>(
    repository: &R,
    suffix: &str,
) {
    use crate::domain::{
        AcceptCircleInvitation, ChannelSlug, CircleId, CreateCircle, CreateCircleInvitation,
        DeleteCircle, DisplayName, LeaveCircle, PrincipalKind, User, UserId,
    };
    let owner = UserId::named(format!("favorites-owner-{suffix}"));
    let other = UserId::named(format!("favorites-other-{suffix}"));
    for id in [&owner, &other] {
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Favorites owner").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: chrono::Utc::now(),
            })
            .await
            .unwrap();
    }
    let mut circles = Vec::new();
    for index in 0..13 {
        circles.push(
            repository
                .create_circle(CreateCircle {
                    actor: owner.clone(),
                    slug: ChannelSlug::new(format!("favorite-{suffix}-{index}")).unwrap(),
                    name: DisplayName::new(format!("Favorite {index}")).unwrap(),
                })
                .await
                .unwrap(),
        );
    }
    assert!(
        repository
            .favorite_circles(owner.clone())
            .await
            .unwrap()
            .is_empty()
    );
    for circle in &circles[..11] {
        repository
            .set_circle_favorite(owner.clone(), circle.id.clone(), true)
            .await
            .unwrap();
    }
    let (first, second) = tokio::join!(
        repository.set_circle_favorite(owner.clone(), circles[11].id.clone(), true),
        repository.set_circle_favorite(owner.clone(), circles[12].id.clone(), true)
    );
    assert_eq!(
        [&first, &second]
            .iter()
            .filter(|result| result.is_ok())
            .count(),
        1
    );
    assert_eq!(
        [first, second]
            .into_iter()
            .filter(|result| matches!(result, Err(RepositoryError::Conflict)))
            .count(),
        1
    );
    repository
        .set_circle_favorite(owner.clone(), circles[0].id.clone(), true)
        .await
        .unwrap();
    let favorites = repository.favorite_circles(owner.clone()).await.unwrap();
    assert_eq!(favorites.len(), 12);
    assert_eq!(
        repository
            .set_circle_favorite(other.clone(), circles[0].id.clone(), true)
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .set_circle_favorite(owner.clone(), CircleId::generate(), true)
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    repository
        .set_circle_favorite(other.clone(), circles[0].id.clone(), false)
        .await
        .unwrap();
    assert!(
        repository
            .favorite_circles(other.clone())
            .await
            .unwrap()
            .is_empty()
    );
    let export = repository.export_user_data(owner.clone()).await.unwrap();
    assert_eq!(export.favorite_circles, favorites);
    let mut legacy = serde_json::to_value(export).unwrap();
    legacy.as_object_mut().unwrap().remove("favorite_circles");
    assert!(
        serde_json::from_value::<crate::domain::PortableUserExport>(legacy)
            .unwrap()
            .favorite_circles
            .is_empty()
    );
    repository
        .delete_circle(DeleteCircle {
            actor: owner.clone(),
            circle_id: circles[0].id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .favorite_circles(owner.clone())
            .await
            .unwrap()
            .len(),
        11
    );
    repository
        .set_circle_favorite(owner.clone(), circles[0].id.clone(), false)
        .await
        .unwrap();
    for round in 0..2 {
        let invitation = repository
            .create_circle_invitation(CreateCircleInvitation {
                actor: owner.clone(),
                circle_id: circles[1].id.clone(),
            })
            .await
            .unwrap();
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: other.clone(),
                token: invitation.token,
            })
            .await
            .unwrap();
        assert!(
            repository
                .favorite_circles(other.clone())
                .await
                .unwrap()
                .is_empty(),
            "rejoining must not restore a removed preference"
        );
        if round == 0 {
            repository
                .set_circle_favorite(other.clone(), circles[1].id.clone(), true)
                .await
                .unwrap();
            repository
                .leave_circle(LeaveCircle {
                    actor: other.clone(),
                    circle_id: circles[1].id.clone(),
                })
                .await
                .unwrap();
            repository
                .set_circle_favorite(other.clone(), circles[1].id.clone(), false)
                .await
                .unwrap();
        }
    }
    assert_eq!(repository.favorite_circles(owner).await.unwrap().len(), 11);
}

#[cfg(test)]
#[tokio::test]
async fn memory_circle_favorites_contract() {
    verify_circle_favorites_contract(
        &crate::domain::InMemoryChatRepository::default(),
        "memory-favorites",
    )
    .await;
}

#[cfg(test)]
#[tokio::test]
async fn sqlite_circle_favorites_contract() {
    let repository = SqliteChatRepository::connect("sqlite::memory:")
        .await
        .unwrap();
    repository.migrate().await.unwrap();
    verify_circle_favorites_contract(&repository, "sqlite-favorites").await;
}

#[cfg(test)]
#[tokio::test]
async fn postgres_circle_favorites_contract() {
    let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
        return;
    };
    let repository = PostgresChatRepository::connect(&url).await.unwrap();
    repository.migrate().await.unwrap();
    verify_circle_favorites_contract(&repository, &uuid::Uuid::now_v7().simple().to_string()).await;
}

#[cfg(test)]
async fn verify_emoji_use_contract<R: ChatRepository + AccountExportRepository>(
    repository: &R,
    suffix: &str,
) {
    use crate::domain::{DisplayName, EMOJI_USE_MAX, PrincipalKind, RepositoryError, User, UserId};
    let owner = UserId::named(format!("emoji-use-owner-{suffix}"));
    let other = UserId::named(format!("emoji-use-other-{suffix}"));
    for id in [&owner, &other] {
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Emoji user").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: chrono::Utc::now(),
            })
            .await
            .unwrap();
    }
    assert!(
        repository
            .emoji_use(owner.clone())
            .await
            .unwrap()
            .is_empty()
    );
    let mut latest = Vec::new();
    for emoji in ["🎉", "🧑🏽‍🚀", "🔥", "🔥", "🧑🏽‍🚀", "🔥"] {
        latest = repository
            .count_emoji_use(owner.clone(), emoji.to_owned())
            .await
            .unwrap();
    }
    assert_eq!(
        latest
            .iter()
            .map(|item| item.emoji.as_str())
            .collect::<Vec<_>>(),
        ["🔥", "🧑🏽‍🚀", "🎉"]
    );
    // The same values come back later, and in the account's own export only.
    assert_eq!(repository.emoji_use(owner.clone()).await.unwrap(), latest);
    assert_eq!(
        repository
            .export_user_data(owner.clone())
            .await
            .unwrap()
            .emoji_use,
        latest
    );
    assert!(
        repository
            .emoji_use(other.clone())
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        repository
            .export_user_data(other)
            .await
            .unwrap()
            .emoji_use
            .is_empty()
    );
    // Two devices at once are both counted.
    let (left, right) = tokio::join!(
        repository.count_emoji_use(owner.clone(), "🎉".to_owned()),
        repository.count_emoji_use(owner.clone(), "🎉".to_owned())
    );
    left.unwrap();
    right.unwrap();
    let party = repository
        .emoji_use(owner.clone())
        .await
        .unwrap()
        .into_iter()
        .find(|item| item.emoji == "🎉")
        .unwrap();
    assert!((2990..=3000).contains(&party.points), "{party:?}");
    for point in 0x1f600..0x1f600 + EMOJI_USE_MAX as u32 {
        repository
            .count_emoji_use(owner.clone(), char::from_u32(point).unwrap().to_string())
            .await
            .unwrap();
    }
    let full = repository.emoji_use(owner).await.unwrap();
    assert_eq!(full.len(), EMOJI_USE_MAX);
    assert!(full.iter().any(|item| item.emoji == "🔥"));
    assert!(matches!(
        repository
            .count_emoji_use(UserId::named(format!("nobody-{suffix}")), "🔥".to_owned())
            .await,
        Err(RepositoryError::PermissionDenied)
    ));
}

#[cfg(test)]
async fn verify_circle_emoji_contract<R: ChatRepository + AccountExportRepository>(
    repository: &R,
    suffix: &str,
) {
    use crate::domain::{
        AcceptCircleInvitation, CIRCLE_EMOJI_MAX, ChannelKind, ChannelSlug, CircleRole,
        CreateChannel, CreateCircle, CreateCircleEmoji, CreateCircleInvitation, DeleteCircle,
        DisplayName, MessageBody, PrincipalKind, SendMessage, SetCircleMemberRole, User, UserId,
    };
    let person = |name: &str| UserId::named(format!("circle-emoji-{name}-{suffix}"));
    let [owner, member, other, moderator, outsider] =
        ["owner", "member", "other", "moderator", "outsider"].map(person);
    for id in [&owner, &member, &other, &moderator, &outsider] {
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Emoji maker").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: chrono::Utc::now(),
            })
            .await
            .unwrap();
    }
    let circle = |index: u8| {
        let (owner, suffix) = (owner.clone(), suffix.to_owned());
        async move {
            repository
                .create_circle(CreateCircle {
                    actor: owner,
                    slug: ChannelSlug::new(format!("emoji-circle-{suffix}-{index}")).unwrap(),
                    name: DisplayName::new("Emoji circle").unwrap(),
                })
                .await
                .unwrap()
        }
    };
    let (home, neighbour) = (circle(0).await, circle(1).await);
    for id in [&member, &other, &moderator] {
        let invitation = repository
            .create_circle_invitation(CreateCircleInvitation {
                actor: owner.clone(),
                circle_id: home.id.clone(),
            })
            .await
            .unwrap();
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: id.clone(),
                token: invitation.token,
            })
            .await
            .unwrap();
    }
    repository
        .set_circle_member_role(SetCircleMemberRole {
            actor: owner.clone(),
            circle_id: home.id.clone(),
            user_id: moderator.clone(),
            role: CircleRole::Moderator,
        })
        .await
        .unwrap();
    let draft = |actor: &UserId, circle: &crate::domain::CircleId, name: &str, shared: bool| {
        CreateCircleEmoji::checked(
            actor.clone(),
            circle.clone(),
            name,
            "sjø",
            r##"<svg viewBox="0 0 64 64"><path fill="#123456" d="M0 0h9v9z"/></svg>"##,
            shared,
        )
        .unwrap()
    };
    let new = |actor: &UserId, circle: &crate::domain::CircleId, name: &str| {
        draft(actor, circle, name, false)
    };

    // Any member adds to the set; the name is one per circle.
    let made = repository
        .create_circle_emoji(new(&member, &home.id, "båten"))
        .await
        .unwrap();
    assert_eq!(made.created_by, Some(member.clone()));
    assert_eq!(made.created_by_name.as_deref(), Some("Emoji maker"));
    assert_eq!(
        repository
            .create_circle_emoji(new(&owner, &home.id, "båten"))
            .await,
        Err(RepositoryError::Conflict)
    );
    let anchor = repository
        .create_circle_emoji(new(&owner, &home.id, "anker"))
        .await
        .unwrap();
    assert_eq!(
        repository
            .circle_emojis(other.clone(), Some(home.id.clone()))
            .await
            .unwrap(),
        [anchor.clone(), made.clone()]
    );
    // The set belongs to the circle's members.
    assert_eq!(
        repository
            .circle_emojis(outsider.clone(), Some(home.id.clone()))
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .create_circle_emoji(new(&outsider, &home.id, "framand"))
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .create_circle_emoji(new(&owner, &neighbour.id, "båten"))
            .await
            .unwrap()
            .circle_id,
        neighbour.id
    );

    // A reaction can use it in the circle's own channels and nowhere else.
    let mut messages = Vec::new();
    for (index, circle_id) in [Some(&home.id), Some(&neighbour.id), None]
        .into_iter()
        .enumerate()
    {
        let channel = repository
            .create_channel(CreateChannel {
                actor: owner.clone(),
                slug: ChannelSlug::new(format!("emoji-channel-{suffix}-{index}")).unwrap(),
                name: DisplayName::new("Emoji channel").unwrap(),
                kind: ChannelKind::Public,
                circle_id: circle_id.cloned(),
            })
            .await
            .unwrap();
        messages.push(
            repository
                .append_message(SendMessage {
                    actor: owner.clone(),
                    channel_id: channel.id,
                    body: MessageBody::new("Sjå :anker:").unwrap(),
                    parent_message_id: None,
                })
                .await
                .unwrap()
                .id,
        );
    }
    let react = |message: &crate::domain::MessageId, emoji: &str| {
        repository.toggle_message_reaction(owner.clone(), *message, emoji.to_owned())
    };
    let change = react(&messages[0], ":anker:").await.unwrap();
    assert!(change.added);
    assert_eq!((change.emoji.as_str(), change.count), (":anker:", 1));
    for (message, emoji) in [
        (&messages[0], ":ukjend:"),
        (&messages[1], ":anker:"),
        (&messages[2], ":anker:"),
    ] {
        assert_eq!(
            react(message, emoji).await,
            Err(RepositoryError::NotFound),
            "{emoji}"
        );
    }

    // Members take back their own, moderators tidy the rest.
    let remove =
        |actor: &UserId, id| repository.remove_circle_emoji(actor.clone(), home.id.clone(), id);
    for actor in [&other, &outsider] {
        assert_eq!(
            remove(actor, made.id).await,
            Err(RepositoryError::PermissionDenied)
        );
    }
    remove(&member, made.id).await.unwrap();
    assert_eq!(
        remove(&moderator, made.id).await,
        Err(RepositoryError::NotFound)
    );
    assert_eq!(
        repository
            .remove_circle_emoji(owner.clone(), neighbour.id.clone(), anchor.id)
            .await,
        Err(RepositoryError::NotFound)
    );
    remove(&moderator, anchor.id).await.unwrap();
    // The reaction stays as text, and its owner can still take it off.
    let change = react(&messages[0], ":anker:").await.unwrap();
    assert!(!change.added);
    assert_eq!(change.count, 0);

    // A shared emoji works in every circle and in Felles, until it is taken back.
    // The shared set is one for the whole database, so the names are this run's own.
    let [lent, kept] = ["l", "k"].map(|kind| {
        let id = uuid::Uuid::new_v4().simple().to_string();
        format!("{kind}{}", &id[..20])
    });
    let token = format!(":{lent}:");
    let seen = |actor: &UserId, circle: Option<&crate::domain::CircleId>| {
        let (list, names) = (
            repository.circle_emojis(actor.clone(), circle.cloned()),
            [lent.clone(), kept.clone()],
        );
        async move {
            let mut items = list.await.unwrap();
            items.retain(|item| names.contains(&item.name));
            items
        }
    };
    let shared = repository
        .create_circle_emoji(draft(&member, &home.id, &lent, true))
        .await
        .unwrap();
    assert!(shared.shared);
    let own = repository
        .create_circle_emoji(new(&owner, &neighbour.id, &kept))
        .await
        .unwrap();
    for (actor, circle) in [
        (&member, Some(&home.id)),
        (&owner, Some(&neighbour.id)),
        (&outsider, None),
    ] {
        assert!(seen(actor, circle).await.contains(&shared), "{circle:?}");
    }
    assert!(!seen(&outsider, None).await.contains(&own));
    for message in &messages {
        assert!(react(message, &token).await.unwrap().added);
        assert!(!react(message, &token).await.unwrap().added);
    }
    assert_eq!(
        repository
            .create_circle_emoji(new(&owner, &neighbour.id, &lent))
            .await,
        Err(RepositoryError::Conflict),
        "a shared name is taken everywhere"
    );

    // Its maker and the moderators of its own circle decide, and nobody else.
    let share = |actor: &UserId, id, on| {
        repository.share_circle_emoji(actor.clone(), home.id.clone(), id, on)
    };
    for actor in [&other, &outsider] {
        assert_eq!(
            share(actor, shared.id, false).await,
            Err(RepositoryError::PermissionDenied)
        );
    }
    assert_eq!(
        share(&owner, own.id, true).await,
        Err(RepositoryError::NotFound),
        "it belongs to the other circle"
    );
    assert!(!share(&moderator, shared.id, false).await.unwrap().shared);
    assert!(seen(&outsider, None).await.is_empty());
    assert_eq!(
        react(&messages[2], &token).await,
        Err(RepositoryError::NotFound)
    );
    assert!(react(&messages[0], &token).await.unwrap().added);

    // A circle that has the name already keeps its own drawing when another shares it.
    let same = repository
        .create_circle_emoji(new(&owner, &neighbour.id, &lent))
        .await
        .unwrap();
    assert!(share(&member, shared.id, true).await.unwrap().shared);
    assert!(share(&member, shared.id, true).await.unwrap().shared);
    assert_eq!(
        seen(&owner, Some(&neighbour.id))
            .await
            .iter()
            .map(|item| item.id)
            .collect::<std::collections::HashSet<_>>(),
        [same.id, own.id].into()
    );
    assert_eq!(
        repository
            .share_circle_emoji(owner.clone(), neighbour.id.clone(), same.id, true)
            .await,
        Err(RepositoryError::Conflict)
    );
    assert_eq!(seen(&outsider, None).await, std::slice::from_ref(&shared));
    // Two circles that share the same name at once: one of them gets it.
    share(&member, shared.id, false).await.unwrap();
    let results = tokio::join!(
        share(&member, shared.id, true),
        repository.share_circle_emoji(owner.clone(), neighbour.id.clone(), same.id, true)
    );
    let results = [results.0, results.1];
    assert_eq!(results.iter().filter(|result| result.is_ok()).count(), 1);
    assert!(results.contains(&Err(RepositoryError::Conflict)));
    assert_eq!(seen(&outsider, None).await.len(), 1);
    for (circle, id) in [
        (&home, shared.id),
        (&neighbour, same.id),
        (&neighbour, own.id),
    ] {
        repository
            .remove_circle_emoji(owner.clone(), circle.id.clone(), id)
            .await
            .unwrap();
    }
    assert!(seen(&outsider, None).await.is_empty());

    // An account's export holds what it has made and still exists.
    let made = repository
        .create_circle_emoji(new(&member, &home.id, "fisk"))
        .await
        .unwrap();
    assert_eq!(
        repository
            .export_user_data(member.clone())
            .await
            .unwrap()
            .emojis_created,
        [crate::domain::exported_circle_emoji(&made)]
    );
    assert!(
        repository
            .export_user_data(other.clone())
            .await
            .unwrap()
            .emojis_created
            .is_empty()
    );

    // Two people adding at once cannot exceed the limit or share a name.
    for index in 1..CIRCLE_EMOJI_MAX - 1 {
        repository
            .create_circle_emoji(new(&owner, &home.id, &format!("nr-{index}")))
            .await
            .unwrap();
    }
    let (left, right) = tokio::join!(
        repository.create_circle_emoji(new(&owner, &home.id, "siste-a")),
        repository.create_circle_emoji(new(&member, &home.id, "siste-b"))
    );
    assert!(left.is_ok() != right.is_ok(), "{left:?} {right:?}");
    assert_eq!(left.and(right).unwrap_err(), RepositoryError::Quota);
    assert_eq!(
        repository
            .circle_emojis(owner.clone(), Some(home.id.clone()))
            .await
            .unwrap()
            .iter()
            .filter(|item| item.circle_id == home.id)
            .count(),
        CIRCLE_EMOJI_MAX
    );
    // A deleted circle takes its emojis along.
    let created = || async {
        repository
            .export_user_data(owner.clone())
            .await
            .unwrap()
            .emojis_created
            .len()
    };
    let before = created().await;
    repository
        .delete_circle(DeleteCircle {
            actor: owner.clone(),
            circle_id: neighbour.id,
        })
        .await
        .unwrap();
    assert_eq!(created().await, before - 1);
}

#[cfg(test)]
async fn verify_saved_emoji_contract<R: ChatRepository + AccountExportRepository>(
    repository: &R,
    suffix: &str,
) {
    use crate::domain::{DisplayName, PrincipalKind, User, UserId};
    let owner = UserId::named(format!("emoji-owner-{suffix}"));
    let other = UserId::named(format!("emoji-other-{suffix}"));
    for id in [&owner, &other] {
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Emoji owner").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: chrono::Utc::now(),
            })
            .await
            .unwrap();
    }
    for emoji in ["🧑🏽‍🚀", "🇬🇷", "1️⃣"] {
        repository
            .save_emoji(owner.clone(), emoji.to_owned(), true)
            .await
            .unwrap();
        repository
            .save_emoji(owner.clone(), emoji.to_owned(), true)
            .await
            .unwrap();
    }
    assert_eq!(
        repository.saved_emojis(owner.clone()).await.unwrap().len(),
        3
    );
    assert!(
        repository
            .saved_emojis(other.clone())
            .await
            .unwrap()
            .is_empty()
    );
    for point in 0x1f600..0x1f62e {
        repository
            .save_emoji(
                owner.clone(),
                char::from_u32(point).unwrap().to_string(),
                true,
            )
            .await
            .unwrap();
    }
    // Two devices compete for the final slot. Exactly one can succeed.
    let (first, second) = tokio::join!(
        repository.save_emoji(owner.clone(), "🪿".to_owned(), true),
        repository.save_emoji(owner.clone(), "🪼".to_owned(), true)
    );
    assert_ne!(first.is_ok(), second.is_ok());
    assert_eq!(
        repository.saved_emojis(owner.clone()).await.unwrap().len(),
        50
    );
    repository
        .save_emoji(owner.clone(), "🇬🇷".to_owned(), true)
        .await
        .unwrap();
    assert_eq!(
        repository
            .export_user_data(owner.clone())
            .await
            .unwrap()
            .saved_emojis
            .len(),
        50
    );
    repository
        .save_emoji(other.clone(), "🇬🇷".to_owned(), false)
        .await
        .unwrap();
    assert_eq!(
        repository.saved_emojis(owner.clone()).await.unwrap().len(),
        50
    );
    repository
        .save_emoji(owner.clone(), "🇬🇷".to_owned(), false)
        .await
        .unwrap();
    repository
        .save_emoji(owner.clone(), "🇬🇷".to_owned(), false)
        .await
        .unwrap();
    assert_eq!(
        repository.saved_emojis(owner.clone()).await.unwrap().len(),
        49
    );
    repository
        .save_emoji(owner.clone(), "🦤".to_owned(), true)
        .await
        .unwrap();
    assert_eq!(repository.saved_emojis(owner).await.unwrap().len(), 50);
}

#[cfg(test)]
pub async fn verify_enrollment_invitation_contract<R>(repository: &R, suffix: &str)
where
    R: ChatRepository,
{
    use crate::domain::{
        AcceptCircleInvitation, AcceptEnrollmentInvitation, ActivateEnrollmentInvitation,
        ChannelSlug, CreateCircle, CreateCircleInvitation, DisplayName, EnrollmentInvitationState,
        Handle, PrepareEnrollmentInvitation, PrincipalKind, User, UserId,
    };
    use chrono::{Duration, Utc};
    use uuid::Uuid;

    async fn add_user<R: ChatRepository>(repository: &R, id: UserId, name: &str) {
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

    let owner = UserId::named(format!("enrollment-owner-{suffix}"));
    let member = UserId::named(format!("enrollment-member-{suffix}"));
    let invitee = UserId::named(format!("enrollment-invitee-{suffix}"));
    let global_invitee = UserId::named(format!("global-enrollment-invitee-{suffix}"));
    add_user(repository, owner.clone(), "Enrollment owner").await;
    add_user(repository, member.clone(), "Enrollment member").await;
    add_user(repository, invitee.clone(), "Enrollment invitee").await;
    add_user(
        repository,
        global_invitee.clone(),
        "Global enrollment invitee",
    )
    .await;
    let circle = repository
        .create_circle(CreateCircle {
            actor: owner.clone(),
            slug: ChannelSlug::new(format!("enrollment-{suffix}")).unwrap(),
            name: DisplayName::new("Enrollment contract circle").unwrap(),
        })
        .await
        .unwrap();

    let mut initial_channels = Vec::new();
    for (slug, name) in [("welcome", "Prat"), ("private", "Privat")] {
        initial_channels.push(
            repository
                .create_channel(crate::domain::CreateChannel {
                    actor: owner.clone(),
                    slug: ChannelSlug::new(format!("{slug}-{suffix}")).unwrap(),
                    name: DisplayName::new(name).unwrap(),
                    kind: crate::domain::ChannelKind::Private,
                    circle_id: Some(circle.id.clone()),
                })
                .await
                .unwrap(),
        );
    }

    let ordinary = repository
        .create_circle_invitation(CreateCircleInvitation {
            actor: owner.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .unwrap();
    repository
        .accept_circle_invitation(AcceptCircleInvitation {
            actor: member.clone(),
            token: ordinary.token,
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .prepare_enrollment_invitation(PrepareEnrollmentInvitation {
                actor: member,
                circle_id: Some(circle.id.clone()),
                email: "member@example.com".to_owned(),
                expires_at: Utc::now() + Duration::hours(1),
            })
            .await,
        Err(RepositoryError::PermissionDenied),
        "an ordinary circle member may not prepare enrollment"
    );

    let expired = repository
        .prepare_enrollment_invitation(PrepareEnrollmentInvitation {
            actor: owner.clone(),
            circle_id: Some(circle.id.clone()),
            email: "expired@example.com".to_owned(),
            expires_at: Utc::now() - Duration::seconds(1),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .activate_enrollment_invitation(ActivateEnrollmentInvitation {
                token: expired.token,
                authentik_invitation_id: Uuid::new_v4(),
            })
            .await,
        Err(RepositoryError::NotFound),
        "expired enrollment must not activate"
    );

    let expires_at = Utc::now() + Duration::hours(2);
    let issued = repository
        .prepare_enrollment_invitation(PrepareEnrollmentInvitation {
            actor: owner.clone(),
            circle_id: Some(circle.id.clone()),
            email: "  Invitee@Example.COM  ".to_owned(),
            expires_at,
        })
        .await
        .unwrap();
    assert_eq!(issued.invitation.expires_at, expires_at);
    assert_eq!(issued.invitation.state, EnrollmentInvitationState::Inactive);
    assert_eq!(issued.invitation.authentik_invitation_id, None);
    assert_eq!(
        repository
            .accept_enrollment_invitation(AcceptEnrollmentInvitation {
                actor: invitee.clone(),
                email: "invitee@example.com".to_owned(),
                token: issued.token.clone(),
            })
            .await,
        Err(RepositoryError::NotFound),
        "inactive enrollment must not be accepted"
    );

    let authentik_invitation_id = Uuid::new_v4();
    let activated = repository
        .activate_enrollment_invitation(ActivateEnrollmentInvitation {
            token: issued.token.clone(),
            authentik_invitation_id,
        })
        .await
        .unwrap();
    assert_eq!(activated.state, EnrollmentInvitationState::Active);
    assert_eq!(
        activated.authentik_invitation_id,
        Some(authentik_invitation_id)
    );
    assert_eq!(
        repository
            .activate_enrollment_invitation(ActivateEnrollmentInvitation {
                token: issued.token.clone(),
                authentik_invitation_id: Uuid::new_v4(),
            })
            .await,
        Err(RepositoryError::NotFound),
        "an enrollment must activate at most once"
    );
    assert_eq!(
        repository
            .accept_enrollment_invitation(AcceptEnrollmentInvitation {
                actor: invitee.clone(),
                email: "wrong@example.com".to_owned(),
                token: issued.token.clone(),
            })
            .await,
        Err(RepositoryError::NotFound),
        "the expected email must match"
    );

    let membership = repository
        .accept_enrollment_invitation(AcceptEnrollmentInvitation {
            actor: invitee.clone(),
            email: "\tINVITEE@example.com\n".to_owned(),
            token: issued.token.clone(),
        })
        .await
        .unwrap()
        .expect("circle enrollment creates membership");
    assert_eq!(membership.circle_id, circle.id);
    assert_eq!(membership.user_id, invitee.clone());
    assert_eq!(membership.role, crate::domain::CircleRole::Member);

    let visible = repository
        .list_channels_for_user(invitee.clone())
        .await
        .unwrap();
    assert!(visible.iter().any(|ch| ch.id == initial_channels[0].id));
    assert!(!visible.iter().any(|ch| ch.id == initial_channels[1].id));
    repository
        .append_message(crate::domain::SendMessage {
            actor: invitee.clone(),
            channel_id: initial_channels[0].id.clone(),
            parent_message_id: None,
            body: crate::domain::MessageBody::new("Hei frå ein ny brukar").unwrap(),
        })
        .await
        .unwrap();

    // An account already using Sprøyt can join another circle through enrollment.
    let second_circle = repository
        .create_circle(CreateCircle {
            actor: owner.clone(),
            slug: ChannelSlug::new(format!("second-{suffix}")).unwrap(),
            name: DisplayName::new("Second enrollment circle").unwrap(),
        })
        .await
        .unwrap();
    let users_before = repository
        .list_human_users(owner.clone())
        .await
        .unwrap()
        .len();
    for (actor, target, expected_role, expected_joined_at) in [
        (
            &invitee,
            &second_circle.id,
            crate::domain::CircleRole::Member,
            None,
        ),
        (
            &invitee,
            &circle.id,
            crate::domain::CircleRole::Member,
            Some(membership.joined_at),
        ),
        (&owner, &circle.id, crate::domain::CircleRole::Owner, None),
    ] {
        let roles_before = repository
            .circle_member_roles(owner.clone(), target.clone())
            .await
            .unwrap();
        let invitation = repository
            .prepare_enrollment_invitation(PrepareEnrollmentInvitation {
                actor: owner.clone(),
                circle_id: Some(target.clone()),
                email: "existing@example.com".to_owned(),
                expires_at: Utc::now() + Duration::hours(1),
            })
            .await
            .unwrap();
        repository
            .activate_enrollment_invitation(ActivateEnrollmentInvitation {
                token: invitation.token.clone(),
                authentik_invitation_id: Uuid::new_v4(),
            })
            .await
            .unwrap();
        assert_eq!(
            repository
                .accept_enrollment_invitation(AcceptEnrollmentInvitation {
                    actor: actor.clone(),
                    email: "wrong@example.com".to_owned(),
                    token: invitation.token.clone(),
                })
                .await,
            Err(RepositoryError::NotFound),
            "a mismatched email must not consume the invitation"
        );
        let accepted = repository
            .accept_enrollment_invitation(AcceptEnrollmentInvitation {
                actor: actor.clone(),
                email: "existing@example.com".to_owned(),
                token: invitation.token.clone(),
            })
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            accepted.role, expected_role,
            "existing roles must not be downgraded"
        );
        if let Some(joined_at) = expected_joined_at {
            assert_eq!(
                accepted.joined_at, joined_at,
                "re-enrollment preserves original membership time"
            );
        }
        assert_eq!(
            repository
                .accept_enrollment_invitation(AcceptEnrollmentInvitation {
                    actor: actor.clone(),
                    email: "existing@example.com".to_owned(),
                    token: invitation.token,
                })
                .await,
            Err(RepositoryError::NotFound)
        );
        let circles = repository
            .list_circles_for_user(actor.clone())
            .await
            .unwrap();
        assert_eq!(circles.iter().filter(|(c, _)| c.id == *target).count(), 1);
        assert!(
            circles
                .iter()
                .any(|(c, r)| c.id == *target && r == &expected_role)
        );
        let roles_after = repository
            .circle_member_roles(owner.clone(), target.clone())
            .await
            .unwrap();
        assert_eq!(
            roles_after.len(),
            roles_before.len() + usize::from(!roles_before.iter().any(|(u, _)| u == actor))
        );
    }
    assert_eq!(
        repository
            .list_human_users(owner.clone())
            .await
            .unwrap()
            .len(),
        users_before,
        "enrollment must reuse existing accounts"
    );

    let global = repository
        .prepare_enrollment_invitation(PrepareEnrollmentInvitation {
            actor: owner.clone(),
            circle_id: None,
            email: "global@example.com".to_owned(),
            expires_at: Utc::now() + Duration::hours(2),
        })
        .await
        .unwrap();
    assert_eq!(global.invitation.circle_id, None);
    repository
        .activate_enrollment_invitation(ActivateEnrollmentInvitation {
            token: global.token.clone(),
            authentik_invitation_id: Uuid::new_v4(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .accept_enrollment_invitation(AcceptEnrollmentInvitation {
                actor: global_invitee,
                email: "GLOBAL@example.com".to_owned(),
                token: global.token,
            })
            .await
            .unwrap(),
        None,
        "global enrollment admits the account without granting a circle membership"
    );
    assert_eq!(
        repository
            .accept_enrollment_invitation(AcceptEnrollmentInvitation {
                actor: invitee,
                email: "invitee@example.com".to_owned(),
                token: issued.token,
            })
            .await,
        Err(RepositoryError::NotFound),
        "an enrollment must be consumed at most once"
    );
}

#[cfg(test)]
pub(crate) async fn verify_repository_contract<R>(repository: &R, suffix: &str)
where
    R: ChatRepository + AccountExportRepository + ProcessRepository + AgentRepository,
{
    use crate::{
        agent::{AgentScope, CreateAgent, GrantAgent},
        domain::{
            AcceptCircleInvitation, AddChannelMember, ChannelKind, ChannelSlug, CreateChannel,
            CreateCircle, CreateCircleInvitation, DisplayName, LeaveCircle, LoadRecentMessages,
            MarkRead, MessageBody, MessageLimit, PrincipalKind, SendMessage, User, UserId,
        },
        process::{
            EnqueueCorrelation, EnqueueInspection, EnqueueProcessStart, ProcessError,
            ProcessErrorKind, SetCircleFeature, StartedProcess,
        },
    };
    use chrono::{Duration, Utc};
    verify_chat_repository_contract(repository, &format!("{suffix}-shared-chat")).await;
    let actor = UserId::named(format!("contract-actor-{suffix}"));
    repository
        .upsert_user(User {
            id: actor.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Contract actor").unwrap(),
            handle: Some(crate::domain::Handle::new("contract-actor").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    let channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("contract-{suffix}")).unwrap(),
            name: DisplayName::new("Contract channel").unwrap(),
            kind: ChannelKind::Private,
            circle_id: None,
        })
        .await
        .unwrap();
    let first = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("first").unwrap(),
            },
            "same-request".to_owned(),
        )
        .await
        .unwrap();
    let replay = repository
        .append_message_idempotent(
            SendMessage {
                actor: actor.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("first").unwrap(),
            },
            "same-request".to_owned(),
        )
        .await
        .unwrap();
    assert_eq!(first, replay);
    let loaded = repository
        .load_recent_messages(LoadRecentMessages {
            actor: actor.clone(),
            channel_id: channel.id.clone(),
            limit: MessageLimit::DEFAULT,
            after: None,
            before: None,
        })
        .await
        .unwrap();
    assert_eq!(loaded, vec![first.clone()]);
    let membership = repository
        .mark_read(MarkRead {
            actor: actor.clone(),
            channel_id: channel.id.clone(),
            sequence: first.sequence,
        })
        .await
        .unwrap();
    assert_eq!(membership.last_read_sequence, first.sequence);
    let circle = repository
        .create_circle(CreateCircle {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("circle-{suffix}")).unwrap(),
            name: DisplayName::new("Contract circle").unwrap(),
        })
        .await
        .unwrap();
    let process_channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("process-{suffix}")).unwrap(),
            name: DisplayName::new("Contract process channel").unwrap(),
            kind: ChannelKind::Private,
            circle_id: Some(circle.id.clone()),
        })
        .await
        .unwrap();
    let process_start = EnqueueProcessStart {
        channel_id: process_channel.id.clone(),
        actor: actor.clone(),
        request_id: "process-contract".to_owned(),
        namespace: "contract".to_owned(),
        definition_name: "contract".to_owned(),
        definition_version: None,
        metadata: serde_json::json!({"title":"Contract event", "process_link_id":"client-spoof"}),
    };
    assert_eq!(
        repository.enqueue_start(process_start.clone()).await,
        Err(RepositoryError::PermissionDenied),
        "Heart process starts must be gated per circle"
    );
    repository
        .set_circle_feature(SetCircleFeature {
            circle_id: circle.id.clone(),
            actor: actor.clone(),
            feature: "heart.event-planning".to_owned(),
            enabled: true,
        })
        .await
        .unwrap();
    assert_eq!(
        repository.enqueue_start(process_start.clone()).await,
        Err(RepositoryError::PermissionDenied),
        "an enabled circle alone must not authorize a definition"
    );
    repository
        .configure_process_binding(crate::process::ConfigureProcessBinding {
            channel_id: process_channel.id.clone(),
            actor: actor.clone(),
            process_key: "contract".into(),
            namespace: "contract".into(),
            definition_name: "contract".into(),
            definition_version: "".into(),
            enabled: true,
        })
        .await
        .unwrap();
    let process_key = "work-item".to_owned();
    assert_eq!(
        repository
            .list_process_applications(
                actor.clone(),
                process_channel.id.clone(),
                process_key.clone()
            )
            .await,
        Ok(Vec::new()),
        "a channel has no applications until explicitly configured"
    );
    repository
        .configure_process_binding(crate::process::ConfigureProcessBinding {
            channel_id: process_channel.id.clone(),
            actor: actor.clone(),
            process_key: process_key.clone(),
            namespace: "sproyt".into(),
            definition_name: "work-item".into(),
            definition_version: "1.0.0".into(),
            enabled: true,
        })
        .await
        .unwrap();
    let application = repository
        .configure_application(crate::process::ConfigureApplication {
            actor: actor.clone(),
            circle_id: circle.id.clone(),
            key: format!("application-{suffix}"),
            name: "Contract application".into(),
            enabled: false,
        })
        .await
        .unwrap();
    repository
        .bind_process_application(crate::process::BindProcessApplication {
            actor: actor.clone(),
            channel_id: process_channel.id.clone(),
            process_key: process_key.clone(),
            application_id: application.id,
            enabled: true,
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .list_process_applications(
                actor.clone(),
                process_channel.id.clone(),
                process_key.clone()
            )
            .await,
        Ok(Vec::new())
    );
    repository
        .configure_application(crate::process::ConfigureApplication {
            actor: actor.clone(),
            circle_id: circle.id.clone(),
            key: application.key.clone(),
            name: application.name.clone(),
            enabled: true,
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .list_process_applications(
                actor.clone(),
                process_channel.id.clone(),
                process_key.clone()
            )
            .await,
        Ok(vec![application.clone()])
    );
    repository
        .configure_application_processor(crate::process::ConfigureApplicationProcessor {
            actor: actor.clone(),
            application_id: application.id,
            user_id: actor.clone(),
            can_review: true,
            can_export: false,
            can_start_development: false,
        })
        .await
        .unwrap();
    repository
        .configure_process_role(crate::process::ConfigureProcessRole {
            actor: actor.clone(),
            application_id: application.id,
            user_id: actor.clone(),
            process_role: "product-handler".into(),
            enabled: true,
        })
        .await
        .unwrap();
    repository
        .configure_task_route(crate::process::ConfigureTaskRoute {
            actor: actor.clone(),
            source_channel_id: process_channel.id.clone(),
            process_key: process_key.clone(),
            task_channel_id: process_channel.id.clone(),
            task_key: "review".into(),
            process_role: "product-handler".into(),
            enabled: true,
        })
        .await
        .unwrap();
    let other_circle = repository
        .create_circle(CreateCircle {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("other-{suffix}")).unwrap(),
            name: DisplayName::new("Other circle").unwrap(),
        })
        .await
        .unwrap();
    let other_channel = repository
        .create_channel(CreateChannel {
            actor: actor.clone(),
            slug: ChannelSlug::new(format!("other-channel-{suffix}")).unwrap(),
            name: DisplayName::new("Other channel").unwrap(),
            kind: ChannelKind::Private,
            circle_id: Some(other_circle.id),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .configure_task_route(crate::process::ConfigureTaskRoute {
                actor: actor.clone(),
                source_channel_id: process_channel.id.clone(),
                process_key: process_key.clone(),
                task_channel_id: other_channel.id,
                task_key: "review".into(),
                process_role: "product-handler".into(),
                enabled: true,
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let invite = repository
        .create_circle_invitation(CreateCircleInvitation {
            actor: actor.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .unwrap();
    let member = UserId::named(format!("contract-member-{suffix}"));
    repository
        .upsert_user(User {
            id: member.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Contract member").unwrap(),
            handle: Some(crate::domain::Handle::new("contract-member").unwrap()),
            external_provider: None,
            external_subject: None,
            created_at: Utc::now(),
        })
        .await
        .unwrap();
    repository
        .accept_circle_invitation(AcceptCircleInvitation {
            actor: member.clone(),
            token: invite.token.clone(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: member.clone(),
                token: invite.token
            })
            .await,
        Err(RepositoryError::NotFound)
    );
    repository
        .add_channel_member(AddChannelMember {
            actor: actor.clone(),
            channel_id: process_channel.id.clone(),
            user_id: member.clone(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .list_process_applications(
                member.clone(),
                process_channel.id.clone(),
                process_key.clone()
            )
            .await,
        Ok(vec![application.clone()])
    );
    assert_eq!(
        repository
            .bind_process_application(crate::process::BindProcessApplication {
                actor: member.clone(),
                channel_id: process_channel.id.clone(),
                process_key: process_key.clone(),
                application_id: application.id,
                enabled: false,
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .configure_application_processor(crate::process::ConfigureApplicationProcessor {
                actor: member.clone(),
                application_id: application.id,
                user_id: member.clone(),
                can_review: true,
                can_export: false,
                can_start_development: false,
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );

    let created_agent = repository
        .create_agent(CreateAgent {
            actor: actor.clone(),
            owner_id: actor.clone(),
            display_name: "Contract agent".to_owned(),
            provider: "contract".to_owned(),
            service_identity: format!("agent-{suffix}"),
            purpose: "Repository conformance".to_owned(),
            rate_limit_per_minute: 10,
            expires_at: None,
        })
        .await
        .unwrap();
    assert!(repository.authenticate_agent("invalid").await.is_err());
    assert_eq!(
        repository
            .authenticate_agent(&created_agent.credential)
            .await
            .unwrap()
            .agent_id,
        created_agent.agent_id
    );
    repository
        .consume_rate_limit(created_agent.agent_id.clone(), 1)
        .await
        .unwrap();
    assert_eq!(
        repository
            .consume_rate_limit(created_agent.agent_id.clone(), 1)
            .await,
        Err(RepositoryError::Conflict),
        "agent rate limit was not shared by the repository"
    );
    let expired_agent = repository
        .create_agent(CreateAgent {
            actor: actor.clone(),
            owner_id: actor.clone(),
            display_name: "Expired contract agent".to_owned(),
            provider: "contract".to_owned(),
            service_identity: format!("expired-agent-{suffix}"),
            purpose: "Expiry conformance".to_owned(),
            rate_limit_per_minute: 10,
            expires_at: Some(Utc::now() - Duration::seconds(1)),
        })
        .await
        .unwrap();
    assert!(matches!(
        repository
            .authenticate_agent(&expired_agent.credential)
            .await,
        Err(RepositoryError::PermissionDenied)
    ));
    let grant = repository
        .grant_agent(GrantAgent {
            actor: actor.clone(),
            agent_id: created_agent.agent_id.clone(),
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
                created_agent.agent_id.clone(),
                None,
                Some(channel.id.clone()),
                AgentScope::ReadHistory
            )
            .await
            .unwrap()
    );
    assert_eq!(
        repository
            .enqueue_start(EnqueueProcessStart {
                channel_id: channel.id.clone(),
                actor: created_agent.agent_id.clone(),
                request_id: "observer-must-not-start".to_owned(),
                namespace: "contract".to_owned(),
                definition_name: "contract".to_owned(),
                definition_version: None,
                metadata: serde_json::json!({}),
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    repository
        .grant_agent(GrantAgent {
            actor: actor.clone(),
            agent_id: created_agent.agent_id.clone(),
            circle_id: None,
            channel_id: Some(channel.id.clone()),
            scope: AgentScope::StartProcesses,
            expires_at: Some(Utc::now() - Duration::seconds(1)),
        })
        .await
        .unwrap();
    assert!(
        !repository
            .has_scope(
                created_agent.agent_id.clone(),
                None,
                Some(channel.id.clone()),
                AgentScope::StartProcesses,
            )
            .await
            .unwrap()
    );
    repository.revoke_grant(actor.clone(), grant).await.unwrap();
    assert!(
        !repository
            .has_scope(
                created_agent.agent_id.clone(),
                None,
                Some(channel.id.clone()),
                AgentScope::ReadHistory
            )
            .await
            .unwrap()
    );
    let reactivated_grant = repository
        .grant_agent(GrantAgent {
            actor: actor.clone(),
            agent_id: created_agent.agent_id.clone(),
            circle_id: None,
            channel_id: Some(channel.id.clone()),
            scope: AgentScope::ReadHistory,
            expires_at: None,
        })
        .await
        .unwrap();
    assert_eq!(reactivated_grant, grant, "regrant returned a phantom id");
    assert!(
        repository
            .has_scope(
                created_agent.agent_id.clone(),
                None,
                Some(channel.id.clone()),
                AgentScope::ReadHistory
            )
            .await
            .unwrap()
    );
    repository
        .revoke_grant(actor.clone(), reactivated_grant)
        .await
        .unwrap();
    repository
        .revoke_agent(actor.clone(), created_agent.agent_id.clone())
        .await
        .unwrap();
    assert!(matches!(
        repository
            .authenticate_agent(&created_agent.credential)
            .await,
        Err(RepositoryError::PermissionDenied)
    ));
    assert!(
        !repository
            .has_scope(
                created_agent.agent_id.clone(),
                None,
                Some(channel.id.clone()),
                AgentScope::ReadHistory
            )
            .await
            .unwrap()
    );
    assert!(matches!(
        repository
            .revoke_agent(UserId::named("not-the-owner"), created_agent.agent_id)
            .await,
        Err(RepositoryError::PermissionDenied)
    ));

    let link = repository
        .enqueue_start(process_start.clone())
        .await
        .unwrap();
    let replay = repository.enqueue_start(process_start).await.unwrap();
    assert_eq!(
        replay.id, link.id,
        "process start replay created a new link"
    );
    let abandoned_job = repository
        .lease_next(std::time::Duration::ZERO)
        .await
        .unwrap()
        .unwrap();
    let job = repository
        .lease_next(std::time::Duration::from_secs(30))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(job.id, abandoned_job.id, "expired lease was not recovered");
    assert_eq!(job.process_link_id, link.id);
    let crate::process::OutboxOperation::Start { command } = &job.operation else {
        panic!("expected a durable START command");
    };
    assert_eq!(
        command.metadata,
        serde_json::json!({
            "title": "Contract event",
            "process_link_id": link.id.as_uuid().to_string(),
        }),
        "persisted START must use the server-generated link ID, including after replay and lease recovery"
    );
    let completed_job = job.clone();
    let instance_id = uuid::Uuid::now_v7();
    repository
        .complete_start(job, StartedProcess { instance_id })
        .await
        .unwrap();
    repository
        .complete_start(completed_job, StartedProcess { instance_id })
        .await
        .unwrap();
    let response = EnqueueCorrelation {
        process_link_id: link.id,
        actor: member.clone(),
        request_id: "process-response-contract".to_owned(),
        payload: serde_json::json!({"answer":"yes"}),
    };
    let response_job_id = repository
        .enqueue_correlation(response.clone())
        .await
        .unwrap();
    assert_eq!(
        repository.enqueue_correlation(response).await.unwrap(),
        response_job_id,
        "process response replay created a new outbox job"
    );
    let response_job = repository
        .lease_next(std::time::Duration::from_secs(30))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(response_job.id, response_job_id);
    repository
        .complete_operation(
            response_job,
            "process.correlated",
            serde_json::json!({"matched_instances":1}),
        )
        .await
        .unwrap();
    let view = repository
        .get_process(member.clone(), link.id)
        .await
        .unwrap();
    assert_eq!(view.process.id, link.id);
    assert_eq!(view.process.status, "active");
    assert_eq!(
        view.events
            .iter()
            .map(|event| event.event_type.as_str())
            .collect::<Vec<_>>(),
        vec!["process.started", "process.correlated"]
    );
    assert!(
        view.events
            .iter()
            .all(|event| !event.actor_id.to_string().is_empty())
    );
    assert_eq!(
        repository
            .get_process(UserId::named(format!("process-outsider-{suffix}")), link.id)
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let inspect = EnqueueInspection {
        process_link_id: link.id,
        actor: member.clone(),
        request_id: "process-inspect-contract".to_owned(),
    };
    let inspect_job_id = repository
        .enqueue_inspection(inspect.clone())
        .await
        .unwrap();
    assert_eq!(
        repository.enqueue_inspection(inspect).await.unwrap(),
        inspect_job_id,
        "process inspection replay created a new outbox job"
    );
    let inspect_job = repository
        .lease_next(std::time::Duration::from_secs(30))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(inspect_job.id, inspect_job_id);
    assert!(matches!(
        &inspect_job.operation,
        crate::process::OutboxOperation::Inspect { .. }
    ));
    repository
        .complete_operation(
            inspect_job,
            "process.inspected",
            serde_json::json!({"status":"waiting","current_node":"collect-rsvp"}),
        )
        .await
        .unwrap();
    let failing_job_id = repository
        .enqueue_correlation(EnqueueCorrelation {
            process_link_id: link.id,
            actor: member.clone(),
            request_id: "process-failure-contract".to_owned(),
            payload: serde_json::json!({"answer":"maybe"}),
        })
        .await
        .unwrap();
    let failing_job = repository
        .lease_next(std::time::Duration::from_secs(30))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(failing_job.id, failing_job_id);
    repository
        .reschedule(
            failing_job,
            ProcessError {
                kind: ProcessErrorKind::Unauthorized,
                message: "Heart rejected participant".to_owned(),
                retryable: false,
            },
            std::time::Duration::ZERO,
        )
        .await
        .unwrap();
    let failed = repository
        .get_process(member.clone(), link.id)
        .await
        .unwrap();
    assert_eq!(failed.process.status, "failed");
    let failure = failed.events.last().unwrap();
    assert_eq!(failure.event_type, "process.failed");
    assert_eq!(failure.actor_id, member);
    assert_eq!(failure.payload["kind"], "unauthorized");
    repository
        .set_circle_feature(SetCircleFeature {
            circle_id: circle.id.clone(),
            actor: actor.clone(),
            feature: "heart.event-planning".to_owned(),
            enabled: false,
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .enqueue_correlation(EnqueueCorrelation {
                process_link_id: link.id,
                actor: member.clone(),
                request_id: "process-response-after-kill".to_owned(),
                payload: serde_json::json!({"answer":"no"}),
            })
            .await,
        Err(RepositoryError::PermissionDenied),
        "disabled Heart feature accepted process work"
    );
    assert_eq!(
        repository
            .leave_circle(LeaveCircle {
                actor: actor.clone(),
                circle_id: circle.id.clone(),
            })
            .await,
        Err(RepositoryError::PermissionDenied),
        "a circle owner must not leave an ownerless circle"
    );
    repository
        .leave_circle(LeaveCircle {
            actor: member.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .unwrap();
    assert!(
        repository
            .list_circles_for_user(member.clone())
            .await
            .unwrap()
            .iter()
            .all(|(listed, _)| listed.id != circle.id)
    );
    assert!(
        repository
            .list_channels_for_user(member)
            .await
            .unwrap()
            .iter()
            .all(|listed| listed.circle_id.as_ref() != Some(&circle.id))
    );
}

#[cfg(test)]
async fn verify_circle_moderator_contract<R: ChatRepository>(repository: &R, suffix: &str) {
    use crate::domain::*;
    use chrono::Utc;
    let owner = UserId::named(format!("moderator-owner-{suffix}"));
    let moderator = UserId::named(format!("moderator-member-{suffix}"));
    let member = UserId::named(format!("moderator-author-{suffix}"));
    let agent = UserId::named(format!("moderator-agent-{suffix}"));
    for (id, kind) in [
        (&owner, PrincipalKind::Human),
        (&moderator, PrincipalKind::Human),
        (&member, PrincipalKind::Human),
        (&agent, PrincipalKind::Agent),
    ] {
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: kind.clone(),
                display_name: DisplayName::new("Moderator contract").unwrap(),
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
            slug: ChannelSlug::new(format!("mods-{suffix}")).unwrap(),
            name: DisplayName::new("Moderator contract").unwrap(),
        })
        .await
        .unwrap();
    for id in [&moderator, &member, &agent] {
        let invitation = repository
            .create_circle_invitation(CreateCircleInvitation {
                actor: owner.clone(),
                circle_id: circle.id.clone(),
            })
            .await
            .unwrap();
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: id.clone(),
                token: invitation.token,
            })
            .await
            .unwrap();
    }
    let role = |actor: &UserId, target: &UserId, role| SetCircleMemberRole {
        actor: actor.clone(),
        circle_id: circle.id.clone(),
        user_id: target.clone(),
        role,
    };
    for command in [
        role(&member, &moderator, CircleRole::Moderator),
        role(&owner, &owner, CircleRole::Member),
        role(&owner, &member, CircleRole::Owner),
        role(&owner, &agent, CircleRole::Moderator),
    ] {
        assert_eq!(
            repository.set_circle_member_role(command).await,
            Err(RepositoryError::PermissionDenied)
        );
    }
    let mut events = repository.subscribe_circle_updates();
    let promoted = repository
        .set_circle_member_role(role(&owner, &moderator, CircleRole::Moderator))
        .await
        .unwrap();
    assert_eq!(promoted.role, CircleRole::Moderator);
    let moderator_invitation = repository
        .create_circle_invitation(CreateCircleInvitation {
            actor: moderator.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .expect("a moderator may invite people to their own circle");
    assert_eq!(moderator_invitation.invitation.invited_by, moderator);
    let enrollment = repository
        .prepare_enrollment_invitation(PrepareEnrollmentInvitation {
            actor: moderator.clone(),
            circle_id: Some(circle.id.clone()),
            email: "moderator-invitee@example.com".to_owned(),
            expires_at: Utc::now() + chrono::Duration::hours(1),
        })
        .await
        .expect("a moderator may prepare enrollment for their own circle");
    assert_eq!(enrollment.invitation.invited_by, moderator);
    // In-memory does not implement chat invitations; the SQL repositories do.
    let chat_invitations_supported = match repository
        .create_chat_invitation(CreateChatInvitation {
            actor: moderator.clone(),
            target: InvitationTarget::Circle {
                circle_id: circle.id.clone(),
            },
        })
        .await
    {
        Ok(_) => true,
        Err(RepositoryError::NotFound) => false,
        Err(error) => panic!("moderator circle chat invitation failed: {error}"),
    };
    let other_circle = repository
        .create_circle(CreateCircle {
            actor: owner.clone(),
            slug: ChannelSlug::new(format!("other-mods-{suffix}")).unwrap(),
            name: DisplayName::new("Another circle").unwrap(),
        })
        .await
        .unwrap();
    for (actor, target) in [
        (&member, &circle.id),
        (&agent, &circle.id),
        (&moderator, &other_circle.id),
    ] {
        if chat_invitations_supported {
            assert_eq!(
                repository
                    .create_chat_invitation(CreateChatInvitation {
                        actor: actor.clone(),
                        target: InvitationTarget::Circle {
                            circle_id: target.clone()
                        },
                    })
                    .await,
                Err(RepositoryError::PermissionDenied),
            );
        }
        assert_eq!(
            repository
                .create_circle_invitation(CreateCircleInvitation {
                    actor: actor.clone(),
                    circle_id: target.clone(),
                })
                .await,
            Err(RepositoryError::PermissionDenied),
            "member, agent and a moderator from another circle cannot invite"
        );
        assert_eq!(
            repository
                .prepare_enrollment_invitation(PrepareEnrollmentInvitation {
                    actor: actor.clone(),
                    circle_id: Some(target.clone()),
                    email: "forbidden@example.com".to_owned(),
                    expires_at: Utc::now() + chrono::Duration::hours(1),
                })
                .await,
            Err(RepositoryError::PermissionDenied),
            "enrollment has the same circle-scoped invitation authority"
        );
    }
    if let Some(events) = events.as_mut() {
        tokio::time::timeout(std::time::Duration::from_secs(5), events.recv())
            .await
            .unwrap()
            .unwrap();
    }
    assert!(
        repository
            .list_circles_for_user(moderator.clone())
            .await
            .unwrap()
            .iter()
            .any(|(c, r)| c.id == circle.id && *r == CircleRole::Moderator)
    );
    assert_eq!(
        repository
            .set_circle_member_role(role(&moderator, &member, CircleRole::Moderator))
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .rename_circle(RenameCircle {
                actor: moderator.clone(),
                circle_id: circle.id.clone(),
                name: DisplayName::circle_name("Forbidden").unwrap()
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .delete_circle(DeleteCircle {
                actor: moderator.clone(),
                circle_id: circle.id.clone()
            })
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    for (index, kind) in [
        ChannelKind::Public,
        ChannelKind::Local,
        ChannelKind::Private,
    ]
    .into_iter()
    .enumerate()
    {
        let channel = repository
            .create_channel(CreateChannel {
                actor: member.clone(),
                slug: ChannelSlug::new(format!("mods-{index}-{suffix}")).unwrap(),
                name: DisplayName::new(format!("Moderated channel {index}")).unwrap(),
                kind: kind.clone(),
                circle_id: Some(circle.id.clone()),
            })
            .await
            .unwrap();
        let original = repository
            .append_message(SendMessage {
                actor: member.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("Original stays unchanged until deletion").unwrap(),
            })
            .await
            .unwrap();
        assert_eq!(
            repository
                .delete_message(DeleteMessage {
                    actor: moderator.clone(),
                    message_id: original.id
                })
                .await,
            Err(RepositoryError::PermissionDenied),
            "circle role without actual channel membership"
        );
        assert_eq!(
            repository
                .delete_message(DeleteMessage {
                    actor: owner.clone(),
                    message_id: original.id
                })
                .await,
            Err(RepositoryError::PermissionDenied),
            "circle owner without actual channel membership"
        );
        if kind == ChannelKind::Private {
            assert_eq!(
                repository
                    .load_recent_messages(LoadRecentMessages {
                        actor: moderator.clone(),
                        channel_id: channel.id.clone(),
                        limit: MessageLimit::DEFAULT,
                        after: None,
                        before: None
                    })
                    .await,
                Err(RepositoryError::PermissionDenied)
            );
        }
        let joined = repository
            .add_channel_member(AddChannelMember {
                actor: member.clone(),
                channel_id: channel.id.clone(),
                user_id: moderator.clone(),
            })
            .await
            .unwrap();
        assert_eq!(
            joined.role,
            MembershipRole::Member,
            "circle role must not be copied to channel role"
        );
        assert_eq!(
            repository
                .edit_message(EditMessage {
                    actor: moderator.clone(),
                    message_id: original.id,
                    body: MessageBody::new("Forbidden edit").unwrap()
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        );
        let deletion = repository
            .delete_message(DeleteMessage {
                actor: moderator.clone(),
                message_id: original.id,
            })
            .await;
        if kind == ChannelKind::Private {
            assert_eq!(
                deletion,
                Err(RepositoryError::PermissionDenied),
                "private member receives no extra circle-role rights"
            );
            // Existing channel owner moderation remains valid in private channels.
            assert!(
                repository
                    .delete_message(DeleteMessage {
                        actor: member.clone(),
                        message_id: original.id
                    })
                    .await
                    .unwrap()
                    .deleted_at
                    .is_some()
            );
        } else {
            assert!(deletion.unwrap().deleted_at.is_some());
            let remaining = repository
                .append_message(SendMessage {
                    actor: member.clone(),
                    channel_id: channel.id.clone(),
                    parent_message_id: None,
                    body: MessageBody::new("Revocation protects this message").unwrap(),
                })
                .await
                .unwrap();
            repository
                .set_circle_member_role(role(&owner, &moderator, CircleRole::Member))
                .await
                .unwrap();
            assert_eq!(
                repository
                    .delete_message(DeleteMessage {
                        actor: moderator.clone(),
                        message_id: remaining.id
                    })
                    .await,
                Err(RepositoryError::PermissionDenied)
            );
            repository
                .set_circle_member_role(role(&owner, &moderator, CircleRole::Moderator))
                .await
                .unwrap();
            repository
                .add_channel_member(AddChannelMember {
                    actor: member.clone(),
                    channel_id: channel.id.clone(),
                    user_id: owner.clone(),
                })
                .await
                .unwrap();
            assert!(
                repository
                    .delete_message(DeleteMessage {
                        actor: owner.clone(),
                        message_id: remaining.id
                    })
                    .await
                    .unwrap()
                    .deleted_at
                    .is_some()
            );
        }
        let own = repository
            .append_message(SendMessage {
                actor: moderator.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("Own message").unwrap(),
            })
            .await
            .unwrap();
        repository
            .edit_message(EditMessage {
                actor: moderator.clone(),
                message_id: own.id,
                body: MessageBody::new("Own edit").unwrap(),
            })
            .await
            .unwrap();
        repository
            .delete_message(DeleteMessage {
                actor: moderator.clone(),
                message_id: own.id,
            })
            .await
            .unwrap();
    }
    let own_channel = repository
        .create_channel(CreateChannel {
            actor: moderator.clone(),
            slug: ChannelSlug::new(format!("mods-created-{suffix}")).unwrap(),
            name: DisplayName::new("Moderator can create").unwrap(),
            kind: ChannelKind::Private,
            circle_id: Some(circle.id.clone()),
        })
        .await
        .unwrap();
    let private_message = repository
        .append_message(SendMessage {
            actor: moderator.clone(),
            channel_id: own_channel.id.clone(),
            parent_message_id: None,
            body: MessageBody::new("Private owner").unwrap(),
        })
        .await
        .unwrap();
    repository
        .delete_message(DeleteMessage {
            actor: moderator.clone(),
            message_id: private_message.id,
        })
        .await
        .unwrap();
    repository
        .leave_circle(LeaveCircle {
            actor: moderator.clone(),
            circle_id: circle.id.clone(),
        })
        .await
        .unwrap();
    assert!(
        repository
            .list_circles_for_user(moderator.clone())
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        !repository
            .circle_member_roles(owner, circle.id)
            .await
            .unwrap()
            .iter()
            .any(|(id, _)| *id == moderator)
    );
}

#[cfg(test)]
async fn verify_channel_governance_contract<R: ChatRepository>(repository: &R, suffix: &str) {
    use crate::domain::*;
    use chrono::Utc;
    let owner = UserId::named(format!("governance-owner-{suffix}"));
    let moderator = UserId::named(format!("governance-mod-{suffix}"));
    let member = UserId::named(format!("governance-member-{suffix}"));
    let outsider = UserId::named(format!("governance-outsider-{suffix}"));
    for id in [&owner, &moderator, &member, &outsider] {
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Governance contract").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
    }
    // The outsider owns the circle, but that does not confer private-channel authority.
    let circle = repository
        .create_circle(CreateCircle {
            actor: outsider.clone(),
            slug: ChannelSlug::new(format!("governance-{suffix}")).unwrap(),
            name: DisplayName::new("Governance circle").unwrap(),
        })
        .await
        .unwrap();
    for id in [&owner, &moderator, &member] {
        let invitation = repository
            .create_circle_invitation(CreateCircleInvitation {
                actor: outsider.clone(),
                circle_id: circle.id.clone(),
            })
            .await
            .unwrap();
        repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: id.clone(),
                token: invitation.token,
            })
            .await
            .unwrap();
    }
    let channel = repository
        .create_channel(CreateChannel {
            actor: owner.clone(),
            slug: ChannelSlug::new(format!("governance-private-{suffix}")).unwrap(),
            name: DisplayName::new("Private governance").unwrap(),
            kind: ChannelKind::Private,
            circle_id: Some(circle.id.clone()),
        })
        .await
        .unwrap();
    for id in [&moderator, &member] {
        repository
            .add_channel_member(AddChannelMember {
                actor: owner.clone(),
                channel_id: channel.id.clone(),
                user_id: id.clone(),
            })
            .await
            .unwrap();
    }
    assert!(
        !repository
            .channel_governance(owner.clone(), channel.id.clone())
            .await
            .unwrap()
            .events_enabled
    );
    repository
        .set_channel_events_enabled(owner.clone(), channel.id.clone(), true)
        .await
        .unwrap();
    assert!(
        repository
            .list_channels_for_user(member.clone())
            .await
            .unwrap()
            .into_iter()
            .find(|item| item.id == channel.id)
            .unwrap()
            .events_enabled
    );
    let original = repository
        .append_message(SendMessage {
            actor: owner.clone(),
            channel_id: channel.id.clone(),
            parent_message_id: None,
            body: MessageBody::new("History survives hiding").unwrap(),
        })
        .await
        .unwrap();

    for actor in [&member, &outsider] {
        assert_eq!(
            repository
                .set_channel_events_enabled(actor.clone(), channel.id.clone(), false)
                .await,
            Err(RepositoryError::PermissionDenied)
        );

        assert_eq!(
            repository
                .set_channel_hidden(actor.clone(), channel.id.clone(), true)
                .await,
            Err(RepositoryError::PermissionDenied)
        );
        assert_eq!(
            repository
                .set_channel_member_role(
                    actor.clone(),
                    channel.id.clone(),
                    moderator.clone(),
                    MembershipRole::Moderator
                )
                .await,
            Err(RepositoryError::PermissionDenied)
        );
    }
    assert_eq!(
        repository
            .channel_governance(outsider.clone(), channel.id.clone())
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .set_channel_member_role(
                owner.clone(),
                channel.id.clone(),
                outsider.clone(),
                MembershipRole::Moderator
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .set_channel_member_role(
                owner.clone(),
                channel.id.clone(),
                owner.clone(),
                MembershipRole::Moderator
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .set_channel_member_role(
                owner.clone(),
                channel.id.clone(),
                member.clone(),
                MembershipRole::Owner
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    repository
        .set_channel_member_role(
            owner.clone(),
            channel.id.clone(),
            moderator.clone(),
            MembershipRole::Moderator,
        )
        .await
        .unwrap();
    repository
        .set_channel_member_role(
            moderator.clone(),
            channel.id.clone(),
            member.clone(),
            MembershipRole::Moderator,
        )
        .await
        .unwrap();
    assert_eq!(
        repository
            .set_channel_member_role(
                moderator.clone(),
                channel.id.clone(),
                member.clone(),
                MembershipRole::Member
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    let mut updates = repository.subscribe_circle_updates().unwrap();
    repository
        .set_channel_events_enabled(moderator.clone(), channel.id.clone(), false)
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), updates.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(
        !repository
            .channel_governance(member.clone(), channel.id.clone())
            .await
            .unwrap()
            .events_enabled
    );
    repository
        .set_channel_events_enabled(owner.clone(), channel.id.clone(), true)
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), updates.recv())
        .await
        .unwrap()
        .unwrap();

    repository
        .set_channel_hidden(moderator.clone(), channel.id.clone(), true)
        .await
        .unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), updates.recv())
        .await
        .unwrap()
        .unwrap();
    for actor in [&owner, &moderator, &member] {
        let summary = repository
            .list_channels_for_user(actor.clone())
            .await
            .unwrap()
            .into_iter()
            .find(|item| item.id == channel.id)
            .unwrap();
        assert!(
            summary.hidden,
            "visibility is global and preserves directory membership"
        );
        assert!(
            repository
                .channel_governance(actor.clone(), channel.id.clone())
                .await
                .unwrap()
                .hidden
        );
    }
    assert_eq!(
        repository
            .load_recent_messages(LoadRecentMessages {
                actor: member.clone(),
                channel_id: channel.id.clone(),
                limit: MessageLimit::DEFAULT,
                after: None,
                before: None
            })
            .await
            .unwrap()[0]
            .id,
        original.id
    );
    repository
        .append_message(SendMessage {
            actor: member.clone(),
            channel_id: channel.id.clone(),
            parent_message_id: None,
            body: MessageBody::new("Hidden is writable").unwrap(),
        })
        .await
        .unwrap();
    repository
        .set_channel_member_role(
            moderator.clone(),
            channel.id.clone(),
            moderator.clone(),
            MembershipRole::Member,
        )
        .await
        .unwrap();
    assert_eq!(
        repository
            .set_channel_hidden(moderator.clone(), channel.id.clone(), false)
            .await,
        Err(RepositoryError::PermissionDenied),
        "revoked cached moderator authority must not work"
    );
    assert_eq!(
        repository
            .set_channel_member_role(
                moderator.clone(),
                channel.id.clone(),
                moderator.clone(),
                MembershipRole::Moderator
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    repository
        .set_channel_member_role(
            owner.clone(),
            channel.id.clone(),
            member.clone(),
            MembershipRole::Member,
        )
        .await
        .unwrap();
    repository
        .set_channel_hidden(owner.clone(), channel.id.clone(), false)
        .await
        .unwrap();
    assert!(
        !repository
            .channel_governance(member.clone(), channel.id.clone())
            .await
            .unwrap()
            .hidden
    );
    repository
        .leave_channel(LeaveChannel {
            actor: member.clone(),
            channel_id: channel.id.clone(),
        })
        .await
        .unwrap();
    assert_eq!(
        repository
            .channel_governance(member.clone(), channel.id.clone())
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .set_channel_member_role(
                owner.clone(),
                channel.id.clone(),
                member.clone(),
                MembershipRole::Moderator
            )
            .await,
        Err(RepositoryError::PermissionDenied),
        "grant cannot recreate membership"
    );
    let direct = repository
        .open_direct_channel(owner.clone(), moderator.clone())
        .await
        .unwrap();
    assert_eq!(
        repository
            .set_channel_events_enabled(owner.clone(), direct.id.clone(), true)
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .set_channel_hidden(owner.clone(), direct.id.clone(), true)
            .await,
        Err(RepositoryError::PermissionDenied)
    );
    assert_eq!(
        repository
            .set_channel_member_role(
                owner.clone(),
                direct.id,
                moderator,
                MembershipRole::Moderator
            )
            .await,
        Err(RepositoryError::PermissionDenied)
    );
}

#[cfg(test)]
async fn verify_person_card(repo: &impl ChatRepository) {
    use crate::domain::*;
    let author = UserId::from_uuid(uuid::Uuid::now_v7());
    let viewer = UserId::from_uuid(uuid::Uuid::now_v7());
    for id in [&author, &viewer] {
        repo.upsert_user(User {
            id: id.clone(),
            kind: PrincipalKind::Human,
            display_name: DisplayName::new("Lesar").unwrap(),
            handle: None,
            external_provider: None,
            external_subject: None,
            created_at: chrono::Utc::now(),
        })
        .await
        .unwrap();
    }
    let shared = repo
        .create_channel(CreateChannel {
            actor: author.clone(),
            name: DisplayName::new("Delt").unwrap(),
            slug: ChannelSlug::new(format!("test-{}", uuid::Uuid::now_v7().simple())).unwrap(),
            kind: ChannelKind::Public,
            circle_id: None,
        })
        .await
        .unwrap();
    repo.join_channel(JoinChannel {
        actor: viewer.clone(),
        channel: ChannelRef::Id(shared.id.clone()),
    })
    .await
    .unwrap();
    let private = repo.open_personal_space(author.clone()).await.unwrap();
    let mut sent = Vec::new();
    for n in 0..8 {
        let ch = if n == 6 { &private } else { &shared };
        let message = repo
            .append_message(SendMessage {
                actor: author.clone(),
                channel_id: ch.id.clone(),
                parent_message_id: None,
                body: MessageBody::new(format!("Melding {n}")).unwrap(),
            })
            .await
            .unwrap();
        sent.push(message.id);
    }
    repo.delete_message(DeleteMessage {
        actor: author.clone(),
        message_id: sent[7],
    })
    .await
    .unwrap();
    let card = repo
        .person_card(viewer.clone(), author.clone())
        .await
        .unwrap();
    let ordinal = repo.signup_ordinal(author.clone()).await.unwrap().unwrap();
    assert_eq!(card.signup_ordinal, Some(ordinal));
    assert_eq!(
        card.messages.iter().map(|m| m.id).collect::<Vec<_>>(),
        [sent[5], sent[4], sent[3], sent[2], sent[1]]
    );
    assert_eq!(
        repo.person_card(author.clone(), author.clone())
            .await
            .unwrap()
            .messages[0]
            .id,
        sent[6]
    );
    repo.leave_channel(LeaveChannel {
        actor: viewer.clone(),
        channel_id: shared.id,
    })
    .await
    .unwrap();
    assert!(
        repo.person_card(viewer, author)
            .await
            .unwrap()
            .messages
            .is_empty()
    );
}

#[cfg(test)]
#[tokio::test]
async fn memory_person_card() {
    verify_person_card(&crate::domain::InMemoryChatRepository::default()).await;
}

#[cfg(test)]
#[tokio::test]
async fn sqlite_person_card() {
    let repo = SqliteChatRepository::connect("sqlite::memory:")
        .await
        .unwrap();
    repo.migrate().await.unwrap();
    verify_person_card(&repo).await;
}

#[cfg(test)]
#[tokio::test]
async fn postgres_person_card() {
    let Ok(url) = std::env::var("SPROYT_POSTGRES_TEST_URL") else {
        return;
    };
    let repo = PostgresChatRepository::connect(&url).await.unwrap();
    repo.migrate().await.unwrap();
    verify_person_card(&repo).await;
}
