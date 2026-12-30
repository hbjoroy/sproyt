#[cfg(test)]
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};
use std::{fmt, future::Future, pin::Pin, time::Duration as StdDuration};

use super::{
    AcceptCircleInvitation, AcceptEnrollmentInvitation, ActivateEnrollmentInvitation,
    AddChannelMember, Channel, ChannelId, ChannelSequence, ChannelSummary, ChatEvent, ChatMessage,
    Circle, CircleEmoji, CircleId, CircleMembership, CircleRole, CreateChannel, CreateCircle,
    CreateCircleEmoji, CreateCircleInvitation, DeleteCircle, DeleteMessage, DiscoverableChannel,
    DisplayName, EditMessage, EmojiUse, EnrollmentInvitation, InboxMention,
    IssuedEnrollmentInvitation, IssuedInvitation, JoinChannel, LeaveChannel, LoadRecentMessages,
    MarkRead, MediaId, MediaObject, MediaUpload, MediaVariant, Membership, MessageId, PersonalNote,
    PrepareEnrollmentInvitation, RenameCircle, SavedStatus, SendMessage, SetCircleMemberRole,
    ThreadSummary, UpdateChannelDescription, User, UserId, UserProfile, UserTask,
};
#[cfg(test)]
use super::{
    ChannelKind, ChannelRef, ChannelSlug, CircleInvitation, EnrollmentInvitationState,
    ExportedChannel, ExportedCircle, InvitationId, MembershipRole, PORTABLE_USER_EXPORT_FORMAT,
    Policy, PortableUserExport, RepositoryError::NotFound, enrollment_email_hash,
    enrollment_token_hash, generate_enrollment_token,
};
#[cfg(test)]
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
#[cfg(test)]
use chrono::{Duration, Utc};
#[cfg(test)]
use sha2::{Digest, Sha256};
use tokio::sync::broadcast;
use uuid::Uuid;

#[cfg(test)]
use crate::account_data::{AccountExportFuture, AccountExportRepository};

pub(crate) fn personal_channel(owner: UserId) -> Channel {
    let id = ChannelId::generate();
    Channel {
        slug: super::ChannelSlug::new(format!("personal-{}", id.as_uuid().simple()))
            .expect("generated personal channel slug"),
        name: DisplayName::new("Området mitt").expect("personal channel name"),
        kind: super::ChannelKind::Private,
        circle_id: None,
        id,
        created_by: owner,
    }
}

pub(crate) fn personal_link_body(
    channel_id: &ChannelId,
    message_id: MessageId,
    sequence: ChannelSequence,
    parent_id: Option<MessageId>,
) -> super::MessageBody {
    let mut link = format!(
        "/?channel={channel_id}&message={}&sequence={}",
        message_id.as_uuid(),
        u64::from(sequence)
    );
    if let Some(parent_id) = parent_id {
        link.push_str(&format!("&thread={}", parent_id.as_uuid()));
    }
    // Keep a clickable link for clients that only render Markdown.
    super::MessageBody::new(format!("[[[Lagra melding]({link})]]")).expect("canonical message link")
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PresenceLease {
    pub channel_id: ChannelId,
    pub participant_id: UserId,
    pub connection_id: Uuid,
}

pub type RepositoryFuture<'a, T> =
    Pin<Box<dyn Future<Output = Result<T, RepositoryError>> + Send + 'a>>;

/// Maximum bytes returned by one media read, regardless of original size.
pub const MEDIA_READ_BLOCK_BYTES: usize = 1024 * 1024;

pub const CHANNEL_REFERENCE_BATCH_MAX: usize = 64;

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
pub struct ResolvedChannelReference {
    pub id: ChannelId,
    pub circle_id: Option<CircleId>,
    pub slug: String,
    pub name: DisplayName,
    pub is_member: bool,
}

pub const THREAD_ROOT_PREVIEW_BATCH_MAX: usize = 30;

#[derive(Clone, Debug, Eq, PartialEq, serde::Serialize)]
pub struct ThreadRootPreview {
    pub id: MessageId,
    pub author: Option<String>,
    pub preview: String,
    pub sent_at: Option<chrono::DateTime<chrono::Utc>>,
    pub deleted: bool,
}

impl ThreadRootPreview {
    pub(crate) fn from_parts(
        id: MessageId,
        author: Option<String>,
        body: Option<String>,
        sent_at: Option<chrono::DateTime<chrono::Utc>>,
        deleted: bool,
    ) -> Self {
        if deleted {
            return Self {
                id,
                author: None,
                preview: "Meldinga er sletta".to_owned(),
                sent_at: None,
                deleted,
            };
        }
        let mut input = body.as_deref().unwrap_or("");
        let mut text = String::new();
        while let Some(start) = input.find("[[") {
            text.push_str(&input[..start]);
            let tail = &input[start + 2..];
            text.push_str(if tail.starts_with("media:") {
                " Vedlegg "
            } else {
                " Innhald "
            });
            input = match tail.find("]]") {
                Some(end) => &tail[end + 2..],
                None => "",
            };
        }
        text.push_str(input);
        let normalized = text.split_whitespace().collect::<Vec<_>>().join(" ");
        let mut chars = normalized.chars();
        let mut preview: String = chars.by_ref().take(180).collect();
        if chars.next().is_some() {
            preview.push('…');
        }
        if preview.is_empty() {
            preview = "Innhald".to_owned();
        }
        Self {
            id,
            author,
            preview,
            sent_at,
            deleted,
        }
    }
}

#[cfg(test)]
mod thread_root_preview_tests {
    use super::*;

    #[test]
    fn preview_handles_compound_empty_and_deleted_content() {
        let id = MessageId::from_uuid(Uuid::now_v7());
        let make = |body: &str| {
            ThreadRootPreview::from_parts(id, None, Some(body.to_owned()), None, false).preview
        };
        assert_eq!(make(" \n "), "Innhald");
        assert_eq!(
            make("Sjå [[media:abcdef|image|fil.jpg]] no"),
            "Sjå Vedlegg no"
        );
        assert_eq!(make("[[other:private payload]]"), "Innhald");
        assert_eq!(make("[[media:incomplete private payload"), "Vedlegg");
        assert_eq!(make(&"a".repeat(181)).chars().count(), 181);
        let deleted = ThreadRootPreview::from_parts(
            id,
            Some("private".into()),
            Some("secret".into()),
            Some(chrono::Utc::now()),
            true,
        );
        assert_eq!(deleted.preview, "Meldinga er sletta");
        assert!(deleted.author.is_none() && deleted.sent_at.is_none());
    }
}

/// Shared provisioning of an authenticated principal's persisted profile.
pub trait ProfileRepository: Send + Sync + 'static {
    fn upsert_user(&self, user: User) -> RepositoryFuture<'_, User>;
}

pub trait ChatRepository: ProfileRepository {
    fn profile_avatar(&self, person: UserId) -> RepositoryFuture<'_, Option<Vec<u8>>>;
    fn health_check(&self) -> RepositoryFuture<'_, ()>;
    /// Stable signup number. Shared through individual person cards, omitted from people lists.
    fn signup_ordinal<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Option<u64>>;
    #[allow(dead_code)] // Kept during the profile-protocol rollout for repository compatibility.
    fn list_human_users<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<User>>;
    fn list_user_profiles<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<UserProfile>>;
    fn person_card<'a>(
        &'a self,
        viewer: UserId,
        person: UserId,
    ) -> RepositoryFuture<'a, super::PersonCard>;
    fn list_circle_user_profiles<'a>(
        &'a self,
        actor: UserId,
        circle_id: CircleId,
    ) -> RepositoryFuture<'a, Vec<UserProfile>>;
    fn set_user_status<'a>(
        &'a self,
        actor: UserId,
        text: String,
        emoji: String,
        expires_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> RepositoryFuture<'a, UserProfile>;
    fn saved_statuses<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<SavedStatus>>;
    fn remove_saved_status<'a>(
        &'a self,
        actor: UserId,
        text: String,
        emoji: String,
    ) -> RepositoryFuture<'a, ()>;
    fn update_profile<'a>(
        &'a self,
        actor: UserId,
        display_name: DisplayName,
    ) -> RepositoryFuture<'a, UserProfile>;
    fn store_media<'a>(
        &'a self,
        upload: MediaUpload,
        sha256: String,
    ) -> RepositoryFuture<'a, MediaObject>;
    fn media_metadata<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, MediaObject>;
    /// Rechecks current channel access on every bounded read.
    fn read_media_slice<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
        offset: u64,
        length: usize,
    ) -> RepositoryFuture<'a, Vec<u8>>;
    /// Only the uploader, while still a member and before attachment, can ask for a review.
    fn draft_image_size<'a>(
        &'a self,
        _actor: UserId,
        _media_id: MediaId,
    ) -> RepositoryFuture<'a, i64> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn media_preview_state<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, String> {
        Box::pin(async move {
            self.media_metadata(actor, media_id).await?;
            Ok("legacy".into())
        })
    }
    fn load_media_preview<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, Option<MediaVariant>>;
    fn open_direct_channel<'a>(
        &'a self,
        actor: UserId,
        other: UserId,
    ) -> RepositoryFuture<'a, Channel>;
    fn expand_direct_channel<'a>(
        &'a self,
        actor: UserId,
        source_channel_id: ChannelId,
        other: UserId,
    ) -> RepositoryFuture<'a, Channel>;
    fn saved_emojis<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<String>>;
    fn save_emoji<'a>(
        &'a self,
        actor: UserId,
        emoji: String,
        saved: bool,
    ) -> RepositoryFuture<'a, ()>;
    /// Most used first. Private to the account.
    fn emoji_use<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<EmojiUse>>;
    /// Count one use and return the new order.
    fn count_emoji_use<'a>(
        &'a self,
        actor: UserId,
        emoji: String,
    ) -> RepositoryFuture<'a, Vec<EmojiUse>>;
    /// The circle's own emojis by name, for its members only.
    /// What can be used in a circle: its own emojis, and the shared ones whose name
    /// it has not used itself. Outside the circles there are only the shared ones.
    fn circle_emojis(
        &self,
        actor: UserId,
        circle_id: Option<CircleId>,
    ) -> RepositoryFuture<'_, Vec<CircleEmoji>>;
    /// `Conflict` when the name is taken, `Quota` when the circle's set, or the
    /// shared one, is full.
    fn create_circle_emoji(&self, command: CreateCircleEmoji) -> RepositoryFuture<'_, CircleEmoji>;
    /// Lends an emoji to everyone, or takes it back to its own circle.
    fn share_circle_emoji(
        &self,
        actor: UserId,
        circle_id: CircleId,
        emoji_id: uuid::Uuid,
        shared: bool,
    ) -> RepositoryFuture<'_, CircleEmoji>;
    /// Messages and reactions keep the name as text.
    fn remove_circle_emoji(
        &self,
        actor: UserId,
        circle_id: CircleId,
        emoji_id: uuid::Uuid,
    ) -> RepositoryFuture<'_, ()>;
    fn open_personal_space(&self, owner: UserId) -> RepositoryFuture<'_, Channel>;
    fn personal_note(&self, owner: UserId) -> RepositoryFuture<'_, PersonalNote>;
    fn save_personal_note(
        &self,
        owner: UserId,
        note: PersonalNote,
    ) -> RepositoryFuture<'_, PersonalNote>;
    /// Returns the ID of a new log message, or None when the link already exists.
    fn save_personal_link(
        &self,
        owner: UserId,
        source_id: MessageId,
    ) -> RepositoryFuture<'_, Option<MessageId>>;
    fn favorite_circles<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<CircleId>>;
    fn set_circle_favorite<'a>(
        &'a self,
        actor: UserId,
        circle: CircleId,
        favorite: bool,
    ) -> RepositoryFuture<'a, ()>;
    fn create_circle<'a>(&'a self, command: CreateCircle) -> RepositoryFuture<'a, Circle>;
    fn rename_circle<'a>(&'a self, command: RenameCircle) -> RepositoryFuture<'a, Circle>;
    fn circle_member_roles<'a>(
        &'a self,
        actor: UserId,
        circle_id: CircleId,
    ) -> RepositoryFuture<'a, Vec<(UserId, CircleRole)>>;
    fn set_circle_member_role<'a>(
        &'a self,
        command: SetCircleMemberRole,
    ) -> RepositoryFuture<'a, CircleMembership>;
    fn subscribe_circle_updates(&self) -> Option<broadcast::Receiver<()>> {
        None
    }
    fn list_circles_for_user<'a>(
        &'a self,
        actor: UserId,
    ) -> RepositoryFuture<'a, Vec<(Circle, CircleRole)>>;
    fn delete_circle<'a>(&'a self, command: DeleteCircle) -> RepositoryFuture<'a, ()>;
    fn leave_circle<'a>(&'a self, command: super::LeaveCircle) -> RepositoryFuture<'a, ()>;
    fn create_circle_invitation<'a>(
        &'a self,
        command: CreateCircleInvitation,
    ) -> RepositoryFuture<'a, IssuedInvitation>;
    fn accept_circle_invitation<'a>(
        &'a self,
        command: AcceptCircleInvitation,
    ) -> RepositoryFuture<'a, CircleMembership>;
    fn prepare_enrollment_invitation<'a>(
        &'a self,
        command: PrepareEnrollmentInvitation,
    ) -> RepositoryFuture<'a, IssuedEnrollmentInvitation>;
    fn activate_enrollment_invitation<'a>(
        &'a self,
        command: ActivateEnrollmentInvitation,
    ) -> RepositoryFuture<'a, EnrollmentInvitation>;
    fn accept_enrollment_invitation<'a>(
        &'a self,
        command: AcceptEnrollmentInvitation,
    ) -> RepositoryFuture<'a, Option<CircleMembership>>;
    fn create_chat_invitation<'a>(
        &'a self,
        _command: super::CreateChatInvitation,
    ) -> RepositoryFuture<'a, super::IssuedChatInvitation> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn inspect_chat_invitation<'a>(
        &'a self,
        _command: super::InvitationTokenCommand,
    ) -> RepositoryFuture<'a, super::InvitationPreview> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn decline_chat_invitation<'a>(
        &'a self,
        _command: super::InvitationTokenCommand,
    ) -> RepositoryFuture<'a, super::InvitationPreview> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn accept_chat_invitation<'a>(
        &'a self,
        _command: super::InvitationTokenCommand,
    ) -> RepositoryFuture<'a, super::AcceptedChatInvitation> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn create_channel<'a>(&'a self, command: CreateChannel) -> RepositoryFuture<'a, Channel>;
    fn join_channel<'a>(&'a self, command: JoinChannel) -> RepositoryFuture<'a, Membership>;
    fn list_joinable_channels<'a>(
        &'a self,
        actor: UserId,
        circle_id: Option<CircleId>,
    ) -> RepositoryFuture<'a, Vec<DiscoverableChannel>>;
    fn resolve_channel_references(
        &self,
        actor: UserId,
        source: ChannelId,
        slugs: Vec<String>,
    ) -> RepositoryFuture<'_, Vec<ResolvedChannelReference>>;
    fn add_channel_member<'a>(
        &'a self,
        command: AddChannelMember,
    ) -> RepositoryFuture<'a, Membership>;
    fn leave_channel<'a>(&'a self, command: LeaveChannel) -> RepositoryFuture<'a, ()>;
    fn channel_governance(
        &self,
        actor: UserId,
        channel: ChannelId,
    ) -> RepositoryFuture<'_, super::ChannelGovernance>;
    fn set_channel_events_enabled(
        &self,
        actor: UserId,
        channel: ChannelId,
        enabled: bool,
    ) -> RepositoryFuture<'_, ()>;
    fn set_channel_hidden(
        &self,
        actor: UserId,
        channel: ChannelId,
        hidden: bool,
    ) -> RepositoryFuture<'_, ()>;
    fn set_channel_member_role(
        &self,
        actor: UserId,
        channel: ChannelId,
        user: UserId,
        role: super::MembershipRole,
    ) -> RepositoryFuture<'_, ()>;
    fn list_channels_for_user<'a>(
        &'a self,
        actor: UserId,
    ) -> RepositoryFuture<'a, Vec<ChannelSummary>>;
    fn list_channel_user_profiles<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<UserProfile>>;
    fn update_channel_description<'a>(
        &'a self,
        command: UpdateChannelDescription,
    ) -> RepositoryFuture<'a, String>;
    fn load_recent_messages<'a>(
        &'a self,
        query: LoadRecentMessages,
    ) -> RepositoryFuture<'a, Vec<ChatMessage>>;
    fn append_message<'a>(&'a self, command: SendMessage) -> RepositoryFuture<'a, ChatMessage>;
    fn edit_message<'a>(&'a self, command: EditMessage) -> RepositoryFuture<'a, ChatMessage>;
    fn delete_message<'a>(&'a self, command: DeleteMessage) -> RepositoryFuture<'a, ChatMessage>;
    fn append_message_idempotent<'a>(
        &'a self,
        command: SendMessage,
        request_id: String,
    ) -> RepositoryFuture<'a, ChatMessage>;
    fn load_message<'a>(&'a self, id: MessageId) -> RepositoryFuture<'a, ChatMessage>;
    fn load_thread<'a>(
        &'a self,
        actor: UserId,
        root_message_id: MessageId,
    ) -> RepositoryFuture<'a, Vec<ChatMessage>>;
    fn list_thread_summaries<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<ThreadSummary>>;
    fn thread_root_previews<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
        root_ids: Vec<MessageId>,
    ) -> RepositoryFuture<'a, Vec<ThreadRootPreview>>;
    fn mark_all_read<'a>(
        &'a self,
        actor: UserId,
        through: std::collections::BTreeMap<uuid::Uuid, i64>,
    ) -> RepositoryFuture<'a, ()>;
    fn mark_thread_read<'a>(
        &'a self,
        actor: UserId,
        root_message_id: MessageId,
        sequence: ChannelSequence,
    ) -> RepositoryFuture<'a, ThreadSummary>;
    fn list_channel_reactions<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<crate::domain::MessageReactionSummary>>;
    fn toggle_message_reaction<'a>(
        &'a self,
        actor: UserId,
        message_id: MessageId,
        emoji: String,
    ) -> RepositoryFuture<'a, crate::domain::MessageReactionChange>;
    fn latest_sequence<'a>(
        &'a self,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, ChannelSequence>;
    fn mark_read<'a>(&'a self, command: MarkRead) -> RepositoryFuture<'a, Membership>;
    fn list_mentions<'a>(&'a self, _actor: UserId) -> RepositoryFuture<'a, Vec<InboxMention>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    fn mark_mention_read<'a>(
        &'a self,
        _actor: UserId,
        _message_id: MessageId,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn create_task<'a>(
        &'a self,
        _actor: UserId,
        _source_message_id: MessageId,
        _assignee_id: UserId,
        _title: String,
        _process_link_id: Option<uuid::Uuid>,
    ) -> RepositoryFuture<'a, UserTask> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn list_tasks<'a>(&'a self, _actor: UserId) -> RepositoryFuture<'a, Vec<UserTask>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    fn set_task_done<'a>(
        &'a self,
        _actor: UserId,
        _task_id: uuid::Uuid,
        _done: bool,
    ) -> RepositoryFuture<'a, UserTask> {
        Box::pin(async { Err(RepositoryError::NotFound) })
    }
    fn subscribe_messages(&self) -> Option<broadcast::Receiver<MessageId>> {
        None
    }
    fn subscribe_reactions(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        None
    }
    fn subscribe_message_updates(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        None
    }
    fn subscribe_channel_updates(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        None
    }
    fn subscribe_presence(&self) -> Option<broadcast::Receiver<ChatEvent>> {
        None
    }
    /// Verify current membership. Return true if distributed presence delivers the pulse.
    fn typing_pulse(&self, actor: UserId, channel: ChannelId) -> RepositoryFuture<'_, bool>;
    fn register_presence<'a>(
        &'a self,
        _lease: PresenceLease,
        _ttl: StdDuration,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn renew_presence<'a>(
        &'a self,
        _leases: Vec<PresenceLease>,
        _ttl: StdDuration,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn unregister_presence<'a>(&'a self, _lease: PresenceLease) -> RepositoryFuture<'a, ()> {
        Box::pin(async { Ok(()) })
    }
    fn expire_presence(&self) -> RepositoryFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RepositoryError {
    EventsDisabled,
    Quota,
    Conflict,
    NotFound,
    PermissionDenied,
    Storage(String),
}

impl fmt::Display for RepositoryError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::EventsDisabled => formatter.write_str("channel events are disabled"),
            Self::Quota => formatter.write_str("media storage budget is full"),
            Self::Conflict => formatter.write_str("repository conflict"),
            Self::NotFound => formatter.write_str("repository resource not found"),
            Self::PermissionDenied => formatter.write_str("repository permission denied"),
            Self::Storage(message) => write!(formatter, "repository storage error: {message}"),
        }
    }
}

impl RepositoryError {
    pub const fn kind(&self) -> &'static str {
        match self {
            Self::EventsDisabled => "events_disabled",
            Self::Quota => "quota",
            Self::Conflict => "conflict",
            Self::NotFound => "not_found",
            Self::PermissionDenied => "permission_denied",
            Self::Storage(_) => "storage",
        }
    }

    pub const fn public_message(&self) -> &'static str {
        match self {
            Self::EventsDisabled => "events are disabled for this channel",
            Self::Quota => "media storage budget is full",
            Self::Conflict => "resource conflict",
            Self::NotFound => "resource not found",
            Self::PermissionDenied => "permission denied",
            Self::Storage(_) => "internal storage error",
        }
    }
}

impl std::error::Error for RepositoryError {}

#[cfg(test)]
#[derive(Clone)]
pub struct InMemoryChatRepository {
    state: Arc<Mutex<RepositoryState>>,
    circle_updates: broadcast::Sender<()>,
}

#[cfg(test)]
impl Default for InMemoryChatRepository {
    fn default() -> Self {
        Self {
            state: Arc::default(),
            circle_updates: broadcast::channel(128).0,
        }
    }
}

#[cfg(test)]
impl ProfileRepository for InMemoryChatRepository {
    fn upsert_user(&self, user: User) -> RepositoryFuture<'_, User> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let mut user = user;
            if let Some(existing) = state.users.get(&user.id) {
                // Authentication refreshes identity binding, never a locally
                // chosen display name or established public handle.
                user.display_name = existing.display_name.clone();
                if existing.handle.is_some() {
                    user.handle = existing.handle.clone();
                }
            }
            if user.kind == crate::domain::PrincipalKind::Human
                && !state.signup_ordinals.contains_key(&user.id)
            {
                state.next_signup_ordinal += 1;
                let ordinal = state.next_signup_ordinal;
                state.signup_ordinals.insert(user.id.clone(), ordinal);
            }
            state.users.insert(user.id.clone(), user.clone());
            let general_channel = state
                .channels
                .values()
                .find(|channel| channel.slug.as_str() == "general")
                .map(|channel| channel.id.clone());
            if let Some(channel_id) = general_channel {
                state
                    .memberships
                    .entry((channel_id.clone(), user.id.clone()))
                    .or_insert(Membership {
                        channel_id,
                        user_id: user.id.clone(),
                        role: MembershipRole::Member,
                        last_read_sequence: ChannelSequence::new(0),
                    });
            }
            Ok(user)
        })
    }
}

#[cfg(test)]
impl AccountExportRepository for InMemoryChatRepository {
    fn start_user_export(
        &self,
        _actor: UserId,
        _deadline: tokio::time::Instant,
        _permit: tokio::sync::OwnedSemaphorePermit,
    ) -> AccountExportFuture<'_> {
        Box::pin(async { Err(crate::account_data::AccountExportError::Unavailable) })
    }

    fn export_user_data<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, PortableUserExport> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let user = state
                .users
                .get(&actor)
                .cloned()
                .ok_or(RepositoryError::NotFound)?;
            let mut circles = state
                .circle_memberships
                .values()
                .filter(|membership| membership.user_id == actor)
                .filter_map(|membership| {
                    state
                        .circles
                        .get(&membership.circle_id)
                        .cloned()
                        .map(|circle| ExportedCircle {
                            circle,
                            role: membership.role.clone(),
                        })
                })
                .collect::<Vec<_>>();
            circles.sort_by(|left, right| left.circle.slug.cmp(&right.circle.slug));

            let mut channels = state
                .memberships
                .values()
                .filter(|membership| membership.user_id == actor)
                .filter_map(|membership| {
                    let channel = state.channels.get(&membership.channel_id)?;
                    let messages = state.messages.get(&channel.id).cloned().unwrap_or_default();
                    Some(ExportedChannel {
                        channel: ChannelSummary {
                            latest_incoming_root_sequence: Some(
                                state.latest_incoming_root_sequence(&channel.id, &actor),
                            ),
                            has_unread_thread_replies: state
                                .has_unread_thread_replies(&channel.id, &actor),
                            latest_excerpt: None,
                            events_enabled: state.events_enabled_channels.contains(&channel.id),
                            hidden: state.hidden_channels.contains(&channel.id),
                            is_personal: state
                                .personal_spaces
                                .get(&actor)
                                .is_some_and(|(id, _)| id == &channel.id),
                            direct_activity: None,
                            id: channel.id.clone(),
                            slug: channel.slug.clone(),
                            name: channel.name.clone(),
                            kind: channel.kind.clone(),
                            circle_id: channel.circle_id.clone(),
                            direct_user_id: state.direct_conversations.iter().find_map(
                                |((left, right), direct_channel_id)| {
                                    (direct_channel_id == &channel.id).then(|| {
                                        if left == &actor {
                                            right.clone()
                                        } else {
                                            left.clone()
                                        }
                                    })
                                },
                            ),
                            is_direct: state
                                .direct_conversations
                                .values()
                                .any(|id| id == &channel.id)
                                || state.direct_group_conversations.contains_key(&channel.id),
                            description: state
                                .channel_descriptions
                                .get(&channel.id)
                                .cloned()
                                .unwrap_or_default(),
                            role: membership.role.clone(),
                            last_read_sequence: membership.last_read_sequence,
                            latest_sequence: messages
                                .last()
                                .map_or(ChannelSequence::new(0), |message| message.sequence),
                        },
                        messages,
                    })
                })
                .collect::<Vec<_>>();
            channels.sort_by(|left, right| left.channel.slug.cmp(&right.channel.slug));
            let mut favorite_circles = state
                .favorite_circles
                .iter()
                .filter(|(_, user)| user == &actor)
                .map(|(circle, _)| circle.clone())
                .collect::<Vec<_>>();
            favorite_circles.sort_by_key(ToString::to_string);
            Ok(PortableUserExport {
                format: PORTABLE_USER_EXPORT_FORMAT.to_owned(),
                exported_at: Utc::now(),
                user,
                signup_ordinal: state.signup_ordinals.get(&actor).copied(),
                saved_emojis: state.saved_emojis.get(&actor).cloned().unwrap_or_default(),
                emoji_use: state.emoji_use.get(&actor).cloned().unwrap_or_default(),
                emojis_created: state
                    .circle_emojis
                    .iter()
                    .filter(|item| item.created_by.as_ref() == Some(&actor))
                    .map(super::exported_circle_emoji)
                    .collect(),
                favorite_circles,
                personal_note: state
                    .personal_spaces
                    .get(&actor)
                    .map(|(_, note)| note.clone()),
                saved_statuses: state
                    .saved_statuses
                    .get(&actor)
                    .cloned()
                    .unwrap_or_default(),
                circles,
                channels,
                agent_memories: Vec::new(),
                events_created: Vec::new(),
                event_responses: Vec::new(),
                event_image_contributions: Vec::new(),
            })
        })
    }
}

#[cfg(test)]
impl ChatRepository for InMemoryChatRepository {
    fn typing_pulse(&self, actor: UserId, channel: ChannelId) -> RepositoryFuture<'_, bool> {
        Box::pin(async move {
            if !self
                .lock_state()?
                .memberships
                .contains_key(&(channel, actor))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(false)
        })
    }

    fn profile_avatar(&self, _person: UserId) -> RepositoryFuture<'_, Option<Vec<u8>>> {
        Box::pin(async { Ok(None) })
    }

    fn health_check(&self) -> RepositoryFuture<'_, ()> {
        Box::pin(async { Ok(()) })
    }

    fn open_personal_space(&self, owner: UserId) -> RepositoryFuture<'_, Channel> {
        Box::pin(async move { self.lock_state()?.open_personal_space(owner) })
    }

    fn personal_note(&self, owner: UserId) -> RepositoryFuture<'_, PersonalNote> {
        Box::pin(async move {
            self.lock_state()?
                .personal_spaces
                .get(&owner)
                .map(|(_, note)| note.clone())
                .ok_or(NotFound)
        })
    }

    fn save_personal_note(
        &self,
        owner: UserId,
        note: PersonalNote,
    ) -> RepositoryFuture<'_, PersonalNote> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let (_, current) = state
                .personal_spaces
                .get_mut(&owner)
                .ok_or(RepositoryError::Conflict)?;
            if current.revision != note.revision {
                return Err(RepositoryError::Conflict);
            }
            *current = PersonalNote {
                revision: note.revision + 1,
                ..note
            };
            Ok(current.clone())
        })
    }

    fn save_personal_link(
        &self,
        owner: UserId,
        source_id: MessageId,
    ) -> RepositoryFuture<'_, Option<MessageId>> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let source = state
                .messages
                .values()
                .flatten()
                .find(|message| {
                    message.id == source_id
                        && message.deleted_at.is_none()
                        && state
                            .memberships
                            .contains_key(&(message.channel_id.clone(), owner.clone()))
                })
                .cloned()
                .ok_or(NotFound)?;
            let channel_id = state.open_personal_space(owner.clone())?.id;
            let key = (owner.clone(), source_id);
            if let Some(existing) = state.personal_saved_links.get(&key)
                && state
                    .messages
                    .get(&channel_id)
                    .into_iter()
                    .flatten()
                    .any(|message| &message.id == existing && message.deleted_at.is_none())
            {
                return Ok(None);
            }
            let message_id = MessageId::generate();
            let message = ChatMessage {
                id: message_id,
                channel_id: channel_id.clone(),
                parent_message_id: None,
                sender_id: owner.clone(),
                sender_display_name: state
                    .users
                    .get(&owner)
                    .ok_or(NotFound)?
                    .display_name
                    .clone(),
                sequence: state.next_sequence(&channel_id)?,
                body: personal_link_body(
                    &source.channel_id,
                    source.id,
                    source.sequence,
                    source.parent_message_id,
                ),
                sent_at: persisted_now(),
                edited_at: None,
                deleted_at: None,
            };
            state.messages.entry(channel_id).or_default().push(message);
            state.personal_saved_links.insert(key, message_id);
            Ok(Some(message_id))
        })
    }

    fn signup_ordinal<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Option<u64>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if !state.users.contains_key(&actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(state.signup_ordinals.get(&actor).copied())
        })
    }

    fn list_human_users<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<User>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if !state.users.contains_key(&actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut users = state
                .users
                .values()
                .filter(|user| user.kind == crate::domain::PrincipalKind::Human)
                .cloned()
                .collect::<Vec<_>>();
            users
                .sort_by(|left, right| left.display_name.as_str().cmp(right.display_name.as_str()));
            Ok(users)
        })
    }

    fn list_user_profiles<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<UserProfile>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if !state.users.contains_key(&actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let now = chrono::Utc::now();
            let mut profiles = state
                .users
                .values()
                .filter(|user| user.kind == crate::domain::PrincipalKind::Human)
                .cloned()
                .map(|user| {
                    let (text, emoji, expires_at) = state
                        .user_statuses
                        .get(&user.id)
                        .cloned()
                        .unwrap_or_default();
                    let active = expires_at.is_none_or(|expiry| expiry > now);
                    UserProfile {
                        early_adopter: state
                            .signup_ordinals
                            .get(&user.id)
                            .is_some_and(|ordinal| *ordinal <= 50),
                        user,
                        status_text: if active { text } else { String::new() },
                        status_emoji: if active { emoji } else { String::new() },
                        status_expires_at: if active { expires_at } else { None },
                    }
                })
                .collect::<Vec<_>>();
            profiles.sort_by(|left, right| {
                left.user
                    .display_name
                    .as_str()
                    .cmp(right.user.display_name.as_str())
            });
            Ok(profiles)
        })
    }

    fn person_card<'a>(
        &'a self,
        viewer: UserId,
        person: UserId,
    ) -> RepositoryFuture<'a, super::PersonCard> {
        Box::pin(async move {
            let profile = self
                .list_user_profiles(viewer.clone())
                .await?
                .into_iter()
                .find(|profile| profile.user.id == person)
                .ok_or(RepositoryError::NotFound)?;
            let state = self.lock_state()?;
            let mut messages: Vec<_> = state
                .messages
                .iter()
                .filter(|(channel, _)| {
                    state
                        .memberships
                        .contains_key(&((*channel).clone(), viewer.clone()))
                })
                .flat_map(|(_, messages)| messages.iter())
                .filter(|m| m.sender_id == person && m.deleted_at.is_none())
                .collect();
            messages.sort_unstable_by_key(|m| std::cmp::Reverse((m.sent_at, m.id)));
            Ok(super::PersonCard::new(
                profile,
                state.signup_ordinals.get(&person).copied(),
                messages.into_iter().take(5).cloned().collect(),
            ))
        })
    }

    fn list_circle_user_profiles<'a>(
        &'a self,
        actor: UserId,
        circle_id: CircleId,
    ) -> RepositoryFuture<'a, Vec<UserProfile>> {
        Box::pin(async move {
            let member_ids = {
                let state = self.lock_state()?;
                if !state
                    .circle_memberships
                    .contains_key(&(circle_id.clone(), actor.clone()))
                {
                    return Err(RepositoryError::PermissionDenied);
                }
                state
                    .circle_memberships
                    .keys()
                    .filter(|(member_circle_id, _)| member_circle_id == &circle_id)
                    .map(|(_, user_id)| user_id.clone())
                    .collect::<std::collections::HashSet<_>>()
            };
            let mut profiles = self.list_user_profiles(actor).await?;
            profiles.retain(|profile| member_ids.contains(&profile.user.id));
            Ok(profiles)
        })
    }

    fn set_user_status<'a>(
        &'a self,
        actor: UserId,
        text: String,
        emoji: String,
        expires_at: Option<chrono::DateTime<chrono::Utc>>,
    ) -> RepositoryFuture<'a, UserProfile> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let user = state
                .users
                .get(&actor)
                .cloned()
                .ok_or(RepositoryError::PermissionDenied)?;
            if user.kind != super::PrincipalKind::Human {
                return Err(RepositoryError::PermissionDenied);
            }
            if !text.is_empty() || !emoji.is_empty() {
                let statuses = state.saved_statuses.entry(actor.clone()).or_default();
                if let Some(status) = statuses
                    .iter_mut()
                    .find(|status| status.text == text && status.emoji == emoji)
                {
                    status.save_count = status.save_count.saturating_add(1);
                    status.last_used_at = Utc::now();
                } else {
                    statuses.push(SavedStatus {
                        text: text.clone(),
                        emoji: emoji.clone(),
                        save_count: 1,
                        last_used_at: Utc::now(),
                    });
                }
                sort_saved_statuses(statuses);
                statuses.truncate(20);
            }
            state
                .user_statuses
                .insert(actor, (text.clone(), emoji.clone(), expires_at));
            Ok(UserProfile {
                early_adopter: state
                    .signup_ordinals
                    .get(&user.id)
                    .is_some_and(|ordinal| *ordinal <= 50),
                user,
                status_text: text,
                status_emoji: emoji,
                status_expires_at: expires_at,
            })
        })
    }

    fn saved_statuses<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<SavedStatus>> {
        Box::pin(async move {
            Ok(self
                .lock_state()?
                .saved_statuses
                .get(&actor)
                .cloned()
                .unwrap_or_default())
        })
    }

    fn remove_saved_status<'a>(
        &'a self,
        actor: UserId,
        text: String,
        emoji: String,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state
                .users
                .get(&actor)
                .is_some_and(|user| user.kind == super::PrincipalKind::Human)
            {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(statuses) = state.saved_statuses.get_mut(&actor) {
                statuses.retain(|status| status.text != text || status.emoji != emoji);
            }
            Ok(())
        })
    }

    fn update_profile<'a>(
        &'a self,
        actor: UserId,
        display_name: DisplayName,
    ) -> RepositoryFuture<'a, UserProfile> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let user = state
                .users
                .get_mut(&actor)
                .ok_or(RepositoryError::PermissionDenied)?;
            if user.kind != crate::domain::PrincipalKind::Human {
                return Err(RepositoryError::PermissionDenied);
            }
            user.display_name = display_name;
            let user = user.clone();
            let (text, emoji, expires_at) =
                state.user_statuses.get(&actor).cloned().unwrap_or_default();
            Ok(UserProfile {
                early_adopter: state
                    .signup_ordinals
                    .get(&user.id)
                    .is_some_and(|ordinal| *ordinal <= 50),
                user,
                status_text: text,
                status_emoji: emoji,
                status_expires_at: expires_at,
            })
        })
    }

    fn store_media<'a>(
        &'a self,
        upload: MediaUpload,
        sha256: String,
    ) -> RepositoryFuture<'a, MediaObject> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state
                .memberships
                .contains_key(&(upload.channel_id.clone(), upload.actor.clone()))
            {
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
                created_at: chrono::Utc::now(),
            };
            if let Some(preview) = upload.preview {
                state.media_previews.insert(media.id, preview);
            }
            state
                .media
                .insert(media.id, (media.clone(), upload.content));
            Ok(media)
        })
    }

    fn media_metadata<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, MediaObject> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let (media, _) = state
                .media
                .get(&media_id)
                .ok_or(RepositoryError::NotFound)?;
            if !state
                .memberships
                .contains_key(&(media.channel_id.clone(), actor))
            {
                return Err(RepositoryError::NotFound);
            }
            Ok(media.clone())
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
            if length == 0 || length > MEDIA_READ_BLOCK_BYTES {
                return Err(RepositoryError::Conflict);
            }
            let state = self.lock_state()?;
            let (media, bytes) = state
                .media
                .get(&media_id)
                .ok_or(RepositoryError::NotFound)?;
            if !state
                .memberships
                .contains_key(&(media.channel_id.clone(), actor))
            {
                return Err(RepositoryError::NotFound);
            }
            let offset = usize::try_from(offset).map_err(|_| RepositoryError::Conflict)?;
            let end = offset.saturating_add(length).min(bytes.len());
            Ok(bytes.get(offset..end).unwrap_or_default().to_vec())
        })
    }

    fn load_media_preview<'a>(
        &'a self,
        actor: UserId,
        media_id: MediaId,
    ) -> RepositoryFuture<'a, Option<MediaVariant>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let (media, _) = state
                .media
                .get(&media_id)
                .ok_or(RepositoryError::NotFound)?;
            if !state
                .memberships
                .contains_key(&(media.channel_id.clone(), actor))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(state.media_previews.get(&media_id).cloned())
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
            let mut state = self.lock_state()?;
            let other_user = state
                .users
                .get(&other)
                .cloned()
                .ok_or(RepositoryError::NotFound)?;
            if !state.users.contains_key(&actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let pair = if actor < other {
                (actor.clone(), other.clone())
            } else {
                (other.clone(), actor.clone())
            };
            if let Some(channel_id) = state.direct_conversations.get(&pair) {
                return state
                    .channels
                    .get(channel_id)
                    .cloned()
                    .ok_or_else(|| RepositoryError::Storage("direct channel is missing".into()));
            }
            let channel = Channel {
                id: ChannelId::generate(),
                slug: ChannelSlug::new(format!("dm-{}", uuid::Uuid::new_v4().simple()))
                    .map_err(|error| RepositoryError::Storage(error.to_string()))?,
                name: other_user.display_name,
                kind: crate::domain::ChannelKind::Private,
                circle_id: None,
                created_by: actor.clone(),
            };
            state
                .channels_by_slug
                .insert(channel.slug.clone(), channel.id.clone());
            state.channels.insert(channel.id.clone(), channel.clone());
            state.direct_conversations.insert(pair, channel.id.clone());
            for (user_id, role) in [
                (actor, MembershipRole::Owner),
                (other, MembershipRole::Member),
            ] {
                state.memberships.insert(
                    (channel.id.clone(), user_id.clone()),
                    Membership {
                        channel_id: channel.id.clone(),
                        user_id,
                        role,
                        last_read_sequence: ChannelSequence::new(0),
                    },
                );
            }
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
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&other) || other == actor {
                return Err(RepositoryError::NotFound);
            }
            if !state
                .memberships
                .contains_key(&(source_channel_id.clone(), actor.clone()))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let is_direct = state
                .direct_conversations
                .values()
                .any(|id| id == &source_channel_id)
                || state
                    .direct_group_conversations
                    .contains_key(&source_channel_id);
            if !is_direct {
                return Err(RepositoryError::PermissionDenied);
            }
            if state
                .memberships
                .contains_key(&(source_channel_id.clone(), other.clone()))
            {
                return Err(RepositoryError::Conflict);
            }
            if let Some(channel_id) = state
                .direct_expansions
                .get(&(source_channel_id.clone(), other.clone()))
            {
                return state.channels.get(channel_id).cloned().ok_or_else(|| {
                    RepositoryError::Storage("expanded direct channel is missing".into())
                });
            }
            let mut participants = state
                .memberships
                .values()
                .filter(|m| m.channel_id == source_channel_id)
                .map(|m| m.user_id.clone())
                .collect::<Vec<_>>();
            participants.push(other.clone());
            participants.sort();
            let names = participants
                .iter()
                .map(|id| {
                    state
                        .users
                        .get(id)
                        .map(|user| user.display_name.as_str().to_owned())
                        .ok_or(RepositoryError::NotFound)
                })
                .collect::<Result<Vec<_>, _>>()?;
            let channel = Channel {
                id: ChannelId::generate(),
                slug: ChannelSlug::new(format!("dm-group-{}", uuid::Uuid::new_v4().simple()))
                    .map_err(|error| RepositoryError::Storage(error.to_string()))?,
                name: DisplayName::new(if names.len() > 3 {
                    format!("{}, + {}", names[..3].join(", "), names.len() - 3)
                } else {
                    names.join(", ")
                })
                .map_err(|error| RepositoryError::Storage(error.to_string()))?,
                kind: crate::domain::ChannelKind::Private,
                circle_id: None,
                created_by: actor.clone(),
            };
            state
                .channels_by_slug
                .insert(channel.slug.clone(), channel.id.clone());
            state.channels.insert(channel.id.clone(), channel.clone());
            state
                .direct_group_conversations
                .insert(channel.id.clone(), source_channel_id.clone());
            state
                .direct_expansions
                .insert((source_channel_id, other), channel.id.clone());
            for user_id in participants {
                state.memberships.insert(
                    (channel.id.clone(), user_id.clone()),
                    Membership {
                        channel_id: channel.id.clone(),
                        user_id,
                        role: MembershipRole::Member,
                        last_read_sequence: ChannelSequence::new(0),
                    },
                );
            }
            Ok(channel)
        })
    }

    fn saved_emojis<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<String>> {
        Box::pin(async move {
            Ok(self
                .lock_state()?
                .saved_emojis
                .get(&actor)
                .cloned()
                .unwrap_or_default())
        })
    }
    fn save_emoji<'a>(
        &'a self,
        actor: UserId,
        emoji: String,
        saved: bool,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let choices = state.saved_emojis.entry(actor).or_default();
            if saved && !choices.contains(&emoji) {
                if choices.len() >= 50 {
                    return Err(RepositoryError::Conflict);
                }
                choices.push(emoji);
            } else if !saved {
                choices.retain(|item| item != &emoji);
            }
            Ok(())
        })
    }

    fn emoji_use<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<EmojiUse>> {
        Box::pin(async move {
            let mut items = self
                .lock_state()?
                .emoji_use
                .get(&actor)
                .cloned()
                .unwrap_or_default();
            super::rank_emoji_use(&mut items, chrono::Utc::now());
            Ok(items)
        })
    }
    fn count_emoji_use<'a>(
        &'a self,
        actor: UserId,
        emoji: String,
    ) -> RepositoryFuture<'a, Vec<EmojiUse>> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let items = state.emoji_use.entry(actor).or_default();
            super::count_emoji_use(items, emoji, chrono::Utc::now());
            Ok(items.clone())
        })
    }
    fn circle_emojis(
        &self,
        actor: UserId,
        circle_id: Option<CircleId>,
    ) -> RepositoryFuture<'_, Vec<CircleEmoji>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if circle_id.as_ref().is_some_and(|circle| {
                !state
                    .circle_memberships
                    .contains_key(&(circle.clone(), actor))
            }) {
                return Err(RepositoryError::PermissionDenied);
            }
            let own = |item: &&CircleEmoji| Some(&item.circle_id) == circle_id.as_ref();
            let mut items = state
                .circle_emojis
                .iter()
                .filter(own)
                .cloned()
                .collect::<Vec<_>>();
            let borrowed = state
                .circle_emojis
                .iter()
                .filter(|item| item.shared && !own(item))
                .filter(|item| items.iter().all(|mine| mine.name != item.name))
                .cloned()
                .collect::<Vec<_>>();
            items.extend(borrowed);
            items.sort_by(|left, right| left.name.cmp(&right.name));
            Ok(items)
        })
    }
    fn create_circle_emoji(&self, command: CreateCircleEmoji) -> RepositoryFuture<'_, CircleEmoji> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let role = state
                .circle_memberships
                .get(&(command.circle_id.clone(), command.actor.clone()))
                .map(|membership| &membership.role);
            let author = state
                .users
                .get(&command.actor)
                .filter(|user| user.kind == super::PrincipalKind::Human);
            let Some(author) = author.filter(|_| Policy::can_create_circle_emoji(role)) else {
                return Err(RepositoryError::PermissionDenied);
            };
            let author = author.display_name.to_string();
            let own = |item: &&CircleEmoji| item.circle_id == command.circle_id;
            let emojis = &state.circle_emojis;
            if emojis
                .iter()
                .any(|item| item.name == command.name && (item.shared || own(&item)))
            {
                return Err(RepositoryError::Conflict);
            }
            if emojis.iter().filter(own).count() >= super::CIRCLE_EMOJI_MAX
                || (command.shared
                    && emojis.iter().filter(|item| item.shared).count() >= super::SHARED_EMOJI_MAX)
            {
                return Err(RepositoryError::Quota);
            }
            let item = CircleEmoji {
                id: uuid::Uuid::now_v7(),
                circle_id: command.circle_id,
                name: command.name,
                words: command.words,
                svg: command.svg,
                shared: command.shared,
                created_by: Some(command.actor),
                created_by_name: Some(author),
                created_at: Utc::now(),
            };
            state.circle_emojis.push(item.clone());
            Ok(item)
        })
    }
    fn share_circle_emoji(
        &self,
        actor: UserId,
        circle_id: CircleId,
        emoji_id: uuid::Uuid,
        shared: bool,
    ) -> RepositoryFuture<'_, CircleEmoji> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let role = state
                .circle_memberships
                .get(&(circle_id.clone(), actor.clone()))
                .map(|membership| &membership.role);
            if role.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let index = state
                .circle_emojis
                .iter()
                .position(|item| item.id == emoji_id && item.circle_id == circle_id)
                .ok_or(RepositoryError::NotFound)?;
            let item = &state.circle_emojis[index];
            if !Policy::can_manage_circle_emoji(role, item.created_by.as_ref() == Some(&actor)) {
                return Err(RepositoryError::PermissionDenied);
            }
            if shared && !item.shared {
                let others = state.circle_emojis.iter().filter(|other| other.shared);
                if others.clone().any(|other| other.name == item.name) {
                    return Err(RepositoryError::Conflict);
                }
                if others.count() >= super::SHARED_EMOJI_MAX {
                    return Err(RepositoryError::Quota);
                }
            }
            state.circle_emojis[index].shared = shared;
            Ok(state.circle_emojis[index].clone())
        })
    }
    fn remove_circle_emoji(
        &self,
        actor: UserId,
        circle_id: CircleId,
        emoji_id: uuid::Uuid,
    ) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let role = state
                .circle_memberships
                .get(&(circle_id.clone(), actor.clone()))
                .map(|membership| &membership.role);
            if role.is_none() {
                return Err(RepositoryError::PermissionDenied);
            }
            let index = state
                .circle_emojis
                .iter()
                .position(|item| item.id == emoji_id && item.circle_id == circle_id)
                .ok_or(RepositoryError::NotFound)?;
            let own = state.circle_emojis[index].created_by.as_ref() == Some(&actor);
            if !Policy::can_manage_circle_emoji(role, own) {
                return Err(RepositoryError::PermissionDenied);
            }
            state.circle_emojis.remove(index);
            Ok(())
        })
    }
    fn favorite_circles<'a>(&'a self, actor: UserId) -> RepositoryFuture<'a, Vec<CircleId>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let mut favorites = state
                .favorite_circles
                .iter()
                .filter(|(_, user)| user == &actor)
                .map(|(circle, _)| circle.clone())
                .collect::<Vec<_>>();
            favorites.sort_by_key(ToString::to_string);
            Ok(favorites)
        })
    }

    fn set_circle_favorite<'a>(
        &'a self,
        actor: UserId,
        circle: CircleId,
        favorite: bool,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let key = (circle, actor.clone());
            if !favorite {
                state.favorite_circles.remove(&key);
                return Ok(());
            }
            if !state.circle_memberships.contains_key(&key) {
                return Err(RepositoryError::PermissionDenied);
            }
            if !state.favorite_circles.contains(&key)
                && state
                    .favorite_circles
                    .iter()
                    .filter(|(_, user)| user == &actor)
                    .count()
                    >= 12
            {
                return Err(RepositoryError::Conflict);
            }
            state.favorite_circles.insert(key);
            Ok(())
        })
    }

    fn create_circle<'a>(&'a self, command: CreateCircle) -> RepositoryFuture<'a, Circle> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&command.actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            if state.circles_by_slug.contains_key(&command.slug) {
                return Err(RepositoryError::Conflict);
            }
            let circle = Circle {
                id: CircleId::generate(),
                slug: command.slug,
                name: command.name,
                created_by: command.actor.clone(),
                created_at: Utc::now(),
            };
            state
                .circles_by_slug
                .insert(circle.slug.clone(), circle.id.clone());
            state.circles.insert(circle.id.clone(), circle.clone());
            state.circle_memberships.insert(
                (circle.id.clone(), command.actor.clone()),
                CircleMembership {
                    circle_id: circle.id.clone(),
                    user_id: command.actor,
                    role: CircleRole::Owner,
                    joined_at: circle.created_at,
                },
            );
            Ok(circle)
        })
    }

    fn list_circles_for_user<'a>(
        &'a self,
        actor: UserId,
    ) -> RepositoryFuture<'a, Vec<(Circle, CircleRole)>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let mut circles = state
                .circle_memberships
                .values()
                .filter(|membership| membership.user_id == actor)
                .filter_map(|membership| {
                    state
                        .circles
                        .get(&membership.circle_id)
                        .cloned()
                        .map(|circle| (circle, membership.role.clone()))
                })
                .collect::<Vec<_>>();
            circles.sort_by(|left, right| left.0.slug.cmp(&right.0.slug));
            Ok(circles)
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
            let state = self.lock_state()?;
            if !state
                .circle_memberships
                .contains_key(&(circle_id.clone(), actor))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(state
                .circle_memberships
                .values()
                .filter(|m| m.circle_id == circle_id)
                .map(|m| (m.user_id.clone(), m.role.clone()))
                .collect())
        })
    }
    fn set_circle_member_role<'a>(
        &'a self,
        command: SetCircleMemberRole,
    ) -> RepositoryFuture<'a, CircleMembership> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if command.role == CircleRole::Owner
                || !matches!(
                    state
                        .circle_memberships
                        .get(&(command.circle_id.clone(), command.actor))
                        .map(|m| &m.role),
                    Some(CircleRole::Owner)
                )
                || !state
                    .users
                    .get(&command.user_id)
                    .is_some_and(|u| u.kind == super::PrincipalKind::Human)
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let member = state
                .circle_memberships
                .get_mut(&(command.circle_id, command.user_id))
                .ok_or(RepositoryError::PermissionDenied)?;
            if member.role == CircleRole::Owner {
                return Err(RepositoryError::PermissionDenied);
            }
            member.role = command.role;
            let result = member.clone();
            let _ = self.circle_updates.send(());
            Ok(result)
        })
    }

    fn rename_circle<'a>(&'a self, command: RenameCircle) -> RepositoryFuture<'a, Circle> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let role = state
                .circle_memberships
                .get(&(command.circle_id.clone(), command.actor))
                .map(|m| &m.role);
            if !Policy::can_rename_circle(role) {
                return Err(RepositoryError::PermissionDenied);
            }
            let circle = state
                .circles
                .get_mut(&command.circle_id)
                .ok_or(RepositoryError::NotFound)?;
            circle.name = command.name;
            let circle = circle.clone();
            let _ = self.circle_updates.send(());
            Ok(circle)
        })
    }

    fn delete_circle<'a>(&'a self, command: DeleteCircle) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let role = state
                .circle_memberships
                .get(&(command.circle_id.clone(), command.actor))
                .map(|membership| &membership.role);
            if !Policy::can_delete_circle(role) {
                return Err(RepositoryError::PermissionDenied);
            }
            let circle = state
                .circles
                .remove(&command.circle_id)
                .ok_or(RepositoryError::NotFound)?;
            state.circles_by_slug.remove(&circle.slug);
            state
                .circle_emojis
                .retain(|item| item.circle_id != command.circle_id);
            state
                .favorite_circles
                .retain(|(circle_id, _)| circle_id != &command.circle_id);
            state
                .circle_memberships
                .retain(|(circle_id, _), _| circle_id != &command.circle_id);
            state
                .circle_invitations
                .retain(|_, invitation| invitation.circle_id != command.circle_id);

            let channel_ids = state
                .channels
                .values()
                .filter(|channel| channel.circle_id.as_ref() == Some(&command.circle_id))
                .map(|channel| channel.id.clone())
                .collect::<Vec<_>>();
            let message_ids = channel_ids
                .iter()
                .flat_map(|channel_id| state.messages.get(channel_id).into_iter().flatten())
                .map(|message| message.id)
                .collect::<std::collections::HashSet<_>>();
            for channel_id in &channel_ids {
                if let Some(channel) = state.channels.remove(channel_id) {
                    state.channels_by_slug.remove(&channel.slug);
                }
                state
                    .memberships
                    .retain(|(membership_channel_id, _), _| membership_channel_id != channel_id);
                state.messages.remove(channel_id);
                state.next_sequences.remove(channel_id);
            }
            state
                .command_receipts
                .retain(|_, message_id| !message_ids.contains(message_id));
            Ok(())
        })
    }

    fn leave_circle<'a>(&'a self, command: super::LeaveCircle) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let membership_key = (command.circle_id.clone(), command.actor.clone());
            let role = state
                .circle_memberships
                .get(&membership_key)
                .map(|membership| &membership.role);
            if !Policy::can_leave_circle(role) {
                return Err(RepositoryError::PermissionDenied);
            }
            state.circle_memberships.remove(&membership_key);
            state.favorite_circles.remove(&membership_key);
            let channel_ids = state
                .channels
                .values()
                .filter(|channel| channel.circle_id.as_ref() == Some(&command.circle_id))
                .map(|channel| channel.id.clone())
                .collect::<std::collections::HashSet<_>>();
            state.memberships.retain(|(channel_id, user_id), _| {
                user_id != &command.actor || !channel_ids.contains(channel_id)
            });
            Ok(())
        })
    }

    fn create_circle_invitation<'a>(
        &'a self,
        command: CreateCircleInvitation,
    ) -> RepositoryFuture<'a, IssuedInvitation> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state
                .users
                .get(&command.actor)
                .is_some_and(|actor| actor.kind == crate::domain::PrincipalKind::Human)
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let role = state
                .circle_memberships
                .get(&(command.circle_id.clone(), command.actor.clone()))
                .map(|membership| &membership.role);
            if !Policy::can_invite_to_circle(role) {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut secret = [0_u8; 32];
            getrandom::fill(&mut secret)
                .map_err(|error| RepositoryError::Storage(error.to_string()))?;
            let token = URL_SAFE_NO_PAD.encode(secret);
            let token_hash = Sha256::digest(token.as_bytes()).to_vec();
            let invitation = CircleInvitation {
                id: InvitationId::generate(),
                circle_id: command.circle_id,
                invited_by: command.actor,
                expires_at: Utc::now() + Duration::days(7),
            };
            state
                .circle_invitations
                .insert(token_hash, invitation.clone());
            Ok(IssuedInvitation { invitation, token })
        })
    }

    fn accept_circle_invitation<'a>(
        &'a self,
        command: AcceptCircleInvitation,
    ) -> RepositoryFuture<'a, CircleMembership> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&command.actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let token_hash = Sha256::digest(command.token.as_bytes()).to_vec();
            let invitation = state
                .circle_invitations
                .remove(&token_hash)
                .ok_or(RepositoryError::NotFound)?;
            if invitation.expires_at < Utc::now() {
                return Err(RepositoryError::NotFound);
            }
            let membership = CircleMembership {
                circle_id: invitation.circle_id.clone(),
                user_id: command.actor.clone(),
                role: CircleRole::Member,
                joined_at: Utc::now(),
            };
            state.circle_memberships.insert(
                (invitation.circle_id.clone(), command.actor.clone()),
                membership.clone(),
            );
            Ok(membership)
        })
    }

    fn prepare_enrollment_invitation<'a>(
        &'a self,
        command: PrepareEnrollmentInvitation,
    ) -> RepositoryFuture<'a, IssuedEnrollmentInvitation> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let Some(actor) = state.users.get(&command.actor) else {
                return Err(RepositoryError::PermissionDenied);
            };
            if actor.kind != crate::domain::PrincipalKind::Human {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(circle_id) = &command.circle_id {
                let role = state
                    .circle_memberships
                    .get(&(circle_id.clone(), command.actor.clone()))
                    .map(|membership| &membership.role);
                if !Policy::can_invite_to_circle(role) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }

            let token = generate_enrollment_token()
                .map_err(|error| RepositoryError::Storage(error.to_string()))?;
            let token_hash = enrollment_token_hash(&token);
            let invitation = EnrollmentInvitation {
                id: Uuid::new_v4(),
                circle_id: command.circle_id,
                invited_by: command.actor,
                expires_at: command.expires_at,
                state: EnrollmentInvitationState::Inactive,
                authentik_invitation_id: None,
            };
            state.enrollment_invitations.insert(
                token_hash,
                StoredEnrollmentInvitation {
                    invitation: invitation.clone(),
                    expected_email_hash: enrollment_email_hash(&command.email),
                    consumed_by: None,
                },
            );
            Ok(IssuedEnrollmentInvitation { invitation, token })
        })
    }

    fn activate_enrollment_invitation<'a>(
        &'a self,
        command: ActivateEnrollmentInvitation,
    ) -> RepositoryFuture<'a, EnrollmentInvitation> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let stored = state
                .enrollment_invitations
                .get_mut(&enrollment_token_hash(&command.token))
                .ok_or(RepositoryError::NotFound)?;
            if stored.invitation.state != EnrollmentInvitationState::Inactive
                || stored.invitation.expires_at <= Utc::now()
            {
                return Err(RepositoryError::NotFound);
            }
            stored.invitation.state = EnrollmentInvitationState::Active;
            stored.invitation.authentik_invitation_id = Some(command.authentik_invitation_id);
            Ok(stored.invitation.clone())
        })
    }

    fn accept_enrollment_invitation<'a>(
        &'a self,
        command: AcceptEnrollmentInvitation,
    ) -> RepositoryFuture<'a, Option<CircleMembership>> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&command.actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let stored = state
                .enrollment_invitations
                .get_mut(&enrollment_token_hash(&command.token))
                .ok_or(RepositoryError::NotFound)?;
            if stored.invitation.state != EnrollmentInvitationState::Active
                || stored.invitation.expires_at <= Utc::now()
                || stored.expected_email_hash != enrollment_email_hash(&command.email)
            {
                return Err(RepositoryError::NotFound);
            }

            let membership = if let Some(circle_id) = stored.invitation.circle_id.clone() {
                let existing = state
                    .channels
                    .values()
                    .filter(|channel| {
                        channel.circle_id.as_ref() == Some(&circle_id)
                            && channel.name.as_str().eq_ignore_ascii_case("Prat")
                    })
                    .min_by_key(|channel| channel.id.to_string())
                    .map(|channel| channel.id.clone());
                let channel_id = if let Some(id) = existing {
                    id
                } else {
                    let slug = ChannelSlug::new(format!(
                        "{}-prat",
                        circle_id.to_string().replace('-', "")
                    ))
                    .expect("valid circle channel slug");
                    if state.channels_by_slug.contains_key(&slug) {
                        return Err(RepositoryError::Conflict);
                    }
                    let id = ChannelId::generate();
                    state.channels_by_slug.insert(slug.clone(), id.clone());
                    state.channels.insert(
                        id.clone(),
                        Channel {
                            id: id.clone(),
                            slug,
                            name: DisplayName::new("Prat").expect("valid name"),
                            kind: ChannelKind::Private,
                            circle_id: Some(circle_id.clone()),
                            created_by: command.actor.clone(),
                        },
                    );
                    id
                };
                state
                    .memberships
                    .entry((channel_id.clone(), command.actor.clone()))
                    .or_insert_with(|| Membership {
                        channel_id,
                        user_id: command.actor.clone(),
                        role: MembershipRole::Member,
                        last_read_sequence: ChannelSequence::new(0),
                    });
                let joined_at = Utc::now();
                let membership = CircleMembership {
                    circle_id: circle_id.clone(),
                    user_id: command.actor.clone(),
                    role: CircleRole::Member,
                    joined_at,
                };
                let membership = state
                    .circle_memberships
                    .entry((circle_id, command.actor.clone()))
                    .or_insert(membership)
                    .clone();
                Some(membership)
            } else {
                None
            };
            let stored = state
                .enrollment_invitations
                .get_mut(&enrollment_token_hash(&command.token))
                .expect("checked under state lock");
            stored.invitation.state = EnrollmentInvitationState::Consumed;
            stored.consumed_by = Some(command.actor);
            Ok(membership)
        })
    }

    fn create_channel<'a>(&'a self, command: CreateChannel) -> RepositoryFuture<'a, Channel> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&command.actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            if state.channels_by_slug.contains_key(&command.slug) {
                return Err(RepositoryError::Conflict);
            }
            if let Some(circle_id) = &command.circle_id {
                let role = state
                    .circle_memberships
                    .get(&(circle_id.clone(), command.actor.clone()))
                    .map(|membership| &membership.role);
                if !Policy::can_create_channel_in_circle(role) {
                    return Err(RepositoryError::PermissionDenied);
                }
            }

            if state.channels.values().any(|other| {
                other.circle_id == command.circle_id
                    && link_name(other.name.as_str()) == link_name(command.name.as_str())
            }) {
                return Err(RepositoryError::Conflict);
            }

            let is_general = command.slug.as_str() == "general" && command.circle_id.is_none();
            let general_users = if is_general {
                state.users.keys().cloned().collect::<Vec<_>>()
            } else {
                Vec::new()
            };
            let channel = Channel {
                id: ChannelId::generate(),
                slug: command.slug,
                name: command.name,
                kind: command.kind,
                circle_id: command.circle_id,
                created_by: command.actor.clone(),
            };

            state
                .channels_by_slug
                .insert(channel.slug.clone(), channel.id.clone());
            state.channels.insert(channel.id.clone(), channel.clone());
            let mut members = Vec::new();
            members.extend(
                general_users
                    .into_iter()
                    .map(|user_id| (user_id, MembershipRole::Member)),
            );
            members.push((command.actor.clone(), MembershipRole::Owner));
            for (user_id, role) in members {
                let key = (channel.id.clone(), user_id.clone());
                let membership = Membership {
                    channel_id: channel.id.clone(),
                    user_id,
                    role,
                    last_read_sequence: ChannelSequence::new(0),
                };
                match state.memberships.entry(key) {
                    std::collections::hash_map::Entry::Occupied(mut entry)
                        if membership.role == MembershipRole::Owner =>
                    {
                        entry.insert(membership);
                    }
                    std::collections::hash_map::Entry::Occupied(_) => {}
                    std::collections::hash_map::Entry::Vacant(entry) => {
                        entry.insert(membership);
                    }
                }
            }

            Ok(channel)
        })
    }

    fn join_channel<'a>(&'a self, command: JoinChannel) -> RepositoryFuture<'a, Membership> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            if !state.users.contains_key(&command.actor) {
                return Err(RepositoryError::PermissionDenied);
            }
            let channel_id = state.resolve_channel_ref(&command.channel)?;
            let channel = state
                .channels
                .get(&channel_id)
                .ok_or(RepositoryError::NotFound)?;
            if channel.circle_id.as_ref().is_some_and(|circle_id| {
                !state
                    .circle_memberships
                    .contains_key(&(circle_id.clone(), command.actor.clone()))
            }) {
                return Err(RepositoryError::PermissionDenied);
            }
            if channel.kind == ChannelKind::Private && channel.slug.as_str() != "general" {
                return Err(RepositoryError::PermissionDenied);
            }
            let membership = Membership {
                channel_id: channel_id.clone(),
                user_id: command.actor.clone(),
                role: MembershipRole::Member,
                last_read_sequence: ChannelSequence::new(0),
            };
            state
                .memberships
                .insert((channel_id, command.actor), membership.clone());
            Ok(membership)
        })
    }

    fn list_joinable_channels<'a>(
        &'a self,
        actor: UserId,
        circle_id: Option<CircleId>,
    ) -> RepositoryFuture<'a, Vec<DiscoverableChannel>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if !state.users.contains_key(&actor)
                || circle_id.as_ref().is_some_and(|id| {
                    !state
                        .circle_memberships
                        .contains_key(&(id.clone(), actor.clone()))
                })
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut channels: Vec<_> = state
                .channels
                .values()
                .filter(|channel| {
                    channel.circle_id == circle_id
                        && channel.kind != ChannelKind::Private
                        && !state
                            .memberships
                            .contains_key(&(channel.id.clone(), actor.clone()))
                })
                .map(|channel| DiscoverableChannel {
                    description: state
                        .channel_descriptions
                        .get(&channel.id)
                        .cloned()
                        .unwrap_or_default(),
                    channel: channel.clone(),
                })
                .collect();
            channels.sort_unstable_by(|left, right| {
                left.channel.slug.as_str().cmp(right.channel.slug.as_str())
            });
            Ok(channels)
        })
    }

    fn resolve_channel_references(
        &self,
        actor: UserId,
        source: ChannelId,
        mut slugs: Vec<String>,
    ) -> RepositoryFuture<'_, Vec<ResolvedChannelReference>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let source = state
                .channels
                .get(&source)
                .ok_or(RepositoryError::PermissionDenied)?;
            if !state
                .memberships
                .contains_key(&(source.id.clone(), actor.clone()))
                || source.circle_id.as_ref().is_some_and(|circle| {
                    !state
                        .circle_memberships
                        .contains_key(&(circle.clone(), actor.clone()))
                })
            {
                return Err(RepositoryError::PermissionDenied);
            }
            slugs.sort_unstable();
            slugs.dedup();
            let mut resolved = Vec::new();
            for slug in slugs {
                let (prefix, key) = slug
                    .split_once('#')
                    .map_or((None, slug.as_str()), |(c, k)| (Some(c), k));
                let scope = if let Some(prefix) = prefix {
                    let mut candidates = state.circles.values().filter(|c| {
                        state
                            .circle_memberships
                            .contains_key(&(c.id.clone(), actor.clone()))
                            && (c.slug.as_str() == prefix || link_name(c.name.as_str()) == prefix)
                    });
                    let Some(circle) = candidates.next() else {
                        continue;
                    };
                    if candidates.next().is_some() {
                        continue;
                    }
                    Some(circle.id.clone())
                } else {
                    source.circle_id.clone()
                };
                let alias = scope
                    .as_ref()
                    .map(|id| format!("{}-{key}", id.as_uuid().simple()));
                let mut targets = state.channels.values().filter(|target| {
                    target.circle_id == scope
                        && (target.kind != ChannelKind::Private
                            || (scope.is_some()
                                && state
                                    .memberships
                                    .contains_key(&(target.id.clone(), actor.clone()))))
                        && (target.slug.as_str() == key
                            || alias.as_deref() == Some(target.slug.as_str())
                            || link_name(target.name.as_str()) == key)
                });
                if let Some(target) = targets.next()
                    && targets.next().is_none()
                {
                    resolved.push(ResolvedChannelReference {
                        id: target.id.clone(),
                        circle_id: target.circle_id.clone(),
                        slug,
                        name: target.name.clone(),
                        is_member: state
                            .memberships
                            .contains_key(&(target.id.clone(), actor.clone())),
                    });
                }
            }
            Ok(resolved)
        })
    }

    fn add_channel_member<'a>(
        &'a self,
        command: AddChannelMember,
    ) -> RepositoryFuture<'a, Membership> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let channel = state
                .channels
                .get(&command.channel_id)
                .cloned()
                .ok_or(RepositoryError::NotFound)?;
            let actor_role = state
                .memberships
                .get(&(command.channel_id.clone(), command.actor))
                .map(|m| &m.role);
            let target_allowed = match channel.circle_id {
                Some(circle_id) => state
                    .circle_memberships
                    .contains_key(&(circle_id, command.user_id.clone())),
                None => {
                    matches!(channel.kind, ChannelKind::Public | ChannelKind::Local)
                        && state
                            .users
                            .get(&command.user_id)
                            .is_some_and(|user| user.kind == crate::domain::PrincipalKind::Human)
                }
            };
            if !Policy::can_moderate_channel(actor_role) || !target_allowed {
                return Err(RepositoryError::PermissionDenied);
            }
            let membership = Membership {
                channel_id: command.channel_id.clone(),
                user_id: command.user_id.clone(),
                role: MembershipRole::Member,
                last_read_sequence: ChannelSequence::new(0),
            };
            Ok(state
                .memberships
                .entry((command.channel_id, command.user_id))
                .or_insert(membership)
                .clone())
        })
    }

    fn leave_channel<'a>(&'a self, command: LeaveChannel) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let key = (command.channel_id, command.actor);
            let channel = state
                .channels
                .get(&key.0)
                .ok_or(RepositoryError::NotFound)?;
            if state
                .personal_spaces
                .get(&key.1)
                .is_some_and(|(id, _)| id == &key.0)
                || (channel.circle_id.is_some()
                    && channel.name.as_str().eq_ignore_ascii_case("Prat"))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let role = state
                .memberships
                .get(&key)
                .map(|membership| &membership.role);
            if !Policy::can_leave_channel(role) {
                return Err(RepositoryError::NotFound);
            }
            if state.memberships.remove(&key).is_none() {
                return Err(RepositoryError::NotFound);
            }
            Ok(())
        })
    }

    fn channel_governance(
        &self,
        actor: UserId,
        channel: ChannelId,
    ) -> RepositoryFuture<'_, super::ChannelGovernance> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if !state.memberships.contains_key(&(channel.clone(), actor)) {
                return Err(RepositoryError::PermissionDenied);
            }
            Ok(super::ChannelGovernance {
                events_enabled: state.events_enabled_channels.contains(&channel),
                hidden: state.hidden_channels.contains(&channel),
                members: state
                    .memberships
                    .values()
                    .filter(|m| m.channel_id == channel)
                    .map(|m| super::ChannelMemberRole {
                        user_id: m.user_id.clone(),
                        role: m.role.clone(),
                    })
                    .collect(),
            })
        })
    }
    fn set_channel_events_enabled(
        &self,
        actor: UserId,
        channel: ChannelId,
        enabled: bool,
    ) -> RepositoryFuture<'_, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let role = state
                .memberships
                .get(&(channel.clone(), actor))
                .ok_or(RepositoryError::PermissionDenied)?
                .role
                .clone();
            if !matches!(role, MembershipRole::Owner | MembershipRole::Moderator)
                || state.direct_conversations.values().any(|id| id == &channel)
                || state.direct_group_conversations.contains_key(&channel)
                || state.personal_spaces.values().any(|(id, _)| id == &channel)
            {
                return Err(RepositoryError::PermissionDenied);
            }
            if enabled {
                state.events_enabled_channels.insert(channel);
            } else {
                state.events_enabled_channels.remove(&channel);
            }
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
            let mut state = self.lock_state()?;
            let role = state
                .memberships
                .get(&(channel.clone(), actor))
                .ok_or(RepositoryError::PermissionDenied)?
                .role
                .clone();
            if !matches!(role, MembershipRole::Owner | MembershipRole::Moderator)
                || state.direct_conversations.values().any(|id| id == &channel)
                || state.direct_group_conversations.contains_key(&channel)
                || state.personal_spaces.values().any(|(id, _)| id == &channel)
            {
                return Err(RepositoryError::PermissionDenied);
            }
            if hidden {
                state.hidden_channels.insert(channel);
            } else {
                state.hidden_channels.remove(&channel);
            }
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
            let mut state = self.lock_state()?;
            let current = state
                .memberships
                .get(&(channel.clone(), actor.clone()))
                .ok_or(RepositoryError::PermissionDenied)?
                .role
                .clone();
            if state.direct_conversations.values().any(|id| id == &channel)
                || state.direct_group_conversations.contains_key(&channel)
                || state.personal_spaces.values().any(|(id, _)| id == &channel)
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let target = state
                .memberships
                .get_mut(&(channel, user.clone()))
                .ok_or(RepositoryError::PermissionDenied)?;
            let grant = role == MembershipRole::Moderator
                && matches!(current, MembershipRole::Owner | MembershipRole::Moderator);
            let revoke = role == MembershipRole::Member
                && target.role == MembershipRole::Moderator
                && (current == MembershipRole::Owner
                    || (actor == user && current == MembershipRole::Moderator));
            if target.role == MembershipRole::Owner || !(grant || revoke) {
                return Err(RepositoryError::PermissionDenied);
            }
            target.role = role;
            let _ = self.circle_updates.send(());
            Ok(())
        })
    }

    fn list_channels_for_user<'a>(
        &'a self,
        actor: UserId,
    ) -> RepositoryFuture<'a, Vec<ChannelSummary>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let mut channels = state
                .memberships
                .values()
                .filter(|membership| membership.user_id == actor)
                .filter_map(|membership| {
                    let channel = state.channels.get(&membership.channel_id)?;
                    Some(ChannelSummary {
                        latest_incoming_root_sequence: Some(
                            state.latest_incoming_root_sequence(&channel.id, &actor),
                        ),
                        has_unread_thread_replies: state
                            .has_unread_thread_replies(&channel.id, &actor),
                        latest_excerpt: state
                            .messages
                            .get(&channel.id)
                            .and_then(|rows| {
                                rows.iter().rev().find(|m| {
                                    m.parent_message_id.is_none() && m.deleted_at.is_none()
                                })
                            })
                            .map(|m| {
                                format!(
                                    "{} · {}",
                                    m.sender_display_name,
                                    m.body.as_str().chars().take(96).collect::<String>()
                                )
                            }),
                        events_enabled: state.events_enabled_channels.contains(&channel.id),
                        hidden: state.hidden_channels.contains(&channel.id),
                        is_personal: state
                            .personal_spaces
                            .get(&actor)
                            .is_some_and(|(id, _)| id == &channel.id),
                        direct_activity: None,
                        id: channel.id.clone(),
                        slug: channel.slug.clone(),
                        name: channel.name.clone(),
                        kind: channel.kind.clone(),
                        circle_id: channel.circle_id.clone(),
                        direct_user_id: state.direct_conversations.iter().find_map(
                            |((left, right), direct_channel_id)| {
                                (direct_channel_id == &channel.id).then(|| {
                                    if left == &actor {
                                        right.clone()
                                    } else {
                                        left.clone()
                                    }
                                })
                            },
                        ),
                        is_direct: state
                            .direct_conversations
                            .values()
                            .any(|id| id == &channel.id)
                            || state.direct_group_conversations.contains_key(&channel.id),
                        description: state
                            .channel_descriptions
                            .get(&channel.id)
                            .cloned()
                            .unwrap_or_default(),
                        role: membership.role.clone(),
                        last_read_sequence: membership.last_read_sequence,
                        latest_sequence: state
                            .messages
                            .get(&channel.id)
                            .and_then(|messages| messages.last())
                            .map_or(ChannelSequence::new(0), |message| message.sequence),
                    })
                })
                .collect::<Vec<_>>();
            let now = Utc::now();
            for channel in &mut channels {
                if !channel.is_direct {
                    continue;
                }
                let mut activity = super::direct_activity::empty(now);
                let mut days = std::collections::BTreeMap::new();
                for message in state
                    .messages
                    .get(&channel.id)
                    .into_iter()
                    .flatten()
                    .filter(|m| m.deleted_at.is_none())
                {
                    let day = days.entry(message.sent_at.date_naive()).or_insert((
                        message.sent_at,
                        false,
                        false,
                    ));
                    day.0 = day.0.max(message.sent_at);
                    if state
                        .users
                        .get(&message.sender_id)
                        .is_some_and(|u| u.kind == super::PrincipalKind::Human)
                    {
                        if message.sender_id == actor {
                            day.1 = true;
                        } else {
                            day.2 = true;
                        }
                    }
                }
                for (day, (latest, actor_sent, others_sent)) in days {
                    super::direct_activity::add_day(
                        &mut activity,
                        day,
                        latest,
                        actor_sent,
                        others_sent,
                    );
                }
                channel.direct_activity = Some(activity);
            }
            channels.sort_by(|left, right| left.slug.cmp(&right.slug));
            Ok(channels)
        })
    }

    fn list_channel_user_profiles<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<UserProfile>> {
        Box::pin(async move {
            let member_ids = {
                let state = self.lock_state()?;
                if !state
                    .memberships
                    .contains_key(&(channel_id.clone(), actor.clone()))
                {
                    return Err(RepositoryError::PermissionDenied);
                }
                state
                    .memberships
                    .keys()
                    .filter(|(member_channel_id, _)| member_channel_id == &channel_id)
                    .map(|(_, user_id)| user_id.clone())
                    .collect::<HashSet<_>>()
            };
            let mut profiles = self.list_user_profiles(actor).await?;
            profiles.retain(|profile| member_ids.contains(&profile.user.id));
            Ok(profiles)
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
            let mut state = self.lock_state()?;
            let role = state
                .memberships
                .get(&(command.channel_id.clone(), command.actor))
                .map(|membership| &membership.role);
            if role != Some(&MembershipRole::Owner) {
                return Err(RepositoryError::PermissionDenied);
            }
            state
                .channel_descriptions
                .insert(command.channel_id, description.clone());
            Ok(description)
        })
    }

    fn load_recent_messages<'a>(
        &'a self,
        query: LoadRecentMessages,
    ) -> RepositoryFuture<'a, Vec<ChatMessage>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let role = state
                .memberships
                .get(&(query.channel_id.clone(), query.actor))
                .map(|membership| &membership.role);
            if !Policy::can_read_channel(role) {
                return Err(RepositoryError::PermissionDenied);
            }

            let limit = usize::from(query.limit);
            if query.after.is_some() && query.before.is_some() {
                return Err(RepositoryError::Conflict);
            }
            let mut messages = state
                .messages
                .get(&query.channel_id)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|message| query.after.is_none_or(|after| message.sequence > after))
                .filter(|message| query.before.is_none_or(|before| message.sequence < before))
                .collect::<Vec<_>>();
            if query.after.is_some() {
                messages.truncate(limit);
                Ok(messages)
            } else {
                let keep_from = messages.len().saturating_sub(limit);
                Ok(messages.split_off(keep_from))
            }
        })
    }

    fn append_message<'a>(&'a self, command: SendMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let role = state
                .memberships
                .get(&(command.channel_id.clone(), command.actor.clone()))
                .map(|membership| &membership.role);
            if !Policy::can_send_to_channel(role) {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(parent_id) = command.parent_message_id {
                let parent = state
                    .messages
                    .get(&command.channel_id)
                    .into_iter()
                    .flatten()
                    .find(|message| message.id == parent_id)
                    .ok_or(RepositoryError::NotFound)?;
                if parent.parent_message_id.is_some() || parent.deleted_at.is_some() {
                    return Err(RepositoryError::Conflict);
                }
            }

            let next_sequence = state.next_sequence(&command.channel_id)?;
            let sender_display_name = state
                .users
                .get(&command.actor)
                .map(|user| user.display_name.clone())
                .ok_or(RepositoryError::NotFound)?;
            let message = ChatMessage {
                id: MessageId::generate(),
                channel_id: command.channel_id.clone(),
                parent_message_id: command.parent_message_id,
                sender_id: command.actor,
                sender_display_name,
                body: command.body,
                sequence: next_sequence,
                sent_at: persisted_now(),
                edited_at: None,
                deleted_at: None,
            };

            state
                .messages
                .entry(command.channel_id)
                .or_default()
                .push(message.clone());
            Ok(message)
        })
    }

    fn edit_message<'a>(&'a self, command: EditMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let message = state
                .messages
                .values_mut()
                .flatten()
                .find(|message| message.id == command.message_id)
                .ok_or(RepositoryError::NotFound)?;
            if message.sender_id != command.actor {
                return Err(RepositoryError::PermissionDenied);
            }
            if message.deleted_at.is_some() {
                return Err(RepositoryError::Conflict);
            }
            message.body = command.body;
            message.edited_at = Some(persisted_now());
            Ok(message.clone())
        })
    }

    fn delete_message<'a>(&'a self, command: DeleteMessage) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let original = state
                .messages
                .values()
                .flatten()
                .find(|m| m.id == command.message_id)
                .cloned()
                .ok_or(RepositoryError::NotFound)?;
            let membership = state
                .memberships
                .get(&(original.channel_id.clone(), command.actor.clone()));
            let circle_moderates =
                state
                    .channels
                    .get(&original.channel_id)
                    .is_some_and(|channel| {
                        channel.kind != super::ChannelKind::Private
                            && channel.circle_id.as_ref().is_some_and(|id| {
                                matches!(
                                    state
                                        .circle_memberships
                                        .get(&(id.clone(), command.actor.clone()))
                                        .map(|m| &m.role),
                                    Some(CircleRole::Owner | CircleRole::Moderator)
                                )
                            })
                    });
            let allowed = original.sender_id == command.actor
                || membership.is_some_and(|m| {
                    Policy::can_moderate_channel(Some(&m.role))
                        || (circle_moderates && Policy::can_send_to_channel(Some(&m.role)))
                });
            if !allowed {
                return Err(RepositoryError::PermissionDenied);
            }
            let message = state
                .messages
                .values_mut()
                .flatten()
                .find(|m| m.id == command.message_id)
                .expect("checked message");
            let changed = message.deleted_at.is_none();
            if changed {
                message.body = super::MessageBody::new("Meldinga er sletta.")
                    .expect("static tombstone is valid");
                message.edited_at = None;
                message.deleted_at = Some(persisted_now());
            }
            let deleted = message.clone();
            if changed {
                state
                    .message_reactions
                    .retain(|(message_id, _, _)| message_id != &command.message_id);
            }
            Ok(deleted)
        })
    }

    fn append_message_idempotent<'a>(
        &'a self,
        command: SendMessage,
        request_id: String,
    ) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let key = (command.actor.clone(), request_id);
            if let Some(message_id) = state.command_receipts.get(&key) {
                let message = state
                    .messages
                    .values()
                    .flatten()
                    .find(|message| &message.id == message_id)
                    .cloned()
                    .ok_or(RepositoryError::NotFound)?;
                if message.channel_id != command.channel_id
                    || message.parent_message_id != command.parent_message_id
                    || message.body != command.body
                {
                    return Err(RepositoryError::Conflict);
                }
                return Ok(message);
            }
            let role = state
                .memberships
                .get(&(command.channel_id.clone(), command.actor.clone()))
                .map(|membership| &membership.role);
            if !Policy::can_send_to_channel(role) {
                return Err(RepositoryError::PermissionDenied);
            }
            if let Some(parent_id) = command.parent_message_id {
                let parent = state
                    .messages
                    .get(&command.channel_id)
                    .into_iter()
                    .flatten()
                    .find(|message| message.id == parent_id)
                    .ok_or(RepositoryError::NotFound)?;
                if parent.parent_message_id.is_some() || parent.deleted_at.is_some() {
                    return Err(RepositoryError::Conflict);
                }
            }
            let next_sequence = state.next_sequence(&command.channel_id)?;
            let sender_display_name = state
                .users
                .get(&command.actor)
                .map(|user| user.display_name.clone())
                .ok_or(RepositoryError::NotFound)?;
            let message = ChatMessage {
                id: MessageId::generate(),
                channel_id: command.channel_id.clone(),
                parent_message_id: command.parent_message_id,
                sender_id: command.actor,
                sender_display_name,
                body: command.body,
                sequence: next_sequence,
                sent_at: persisted_now(),
                edited_at: None,
                deleted_at: None,
            };
            state.command_receipts.insert(key, message.id);
            state
                .messages
                .entry(command.channel_id)
                .or_default()
                .push(message.clone());
            Ok(message)
        })
    }

    fn load_message<'a>(&'a self, id: MessageId) -> RepositoryFuture<'a, ChatMessage> {
        Box::pin(async move {
            let state = self.lock_state()?;
            state
                .messages
                .values()
                .flatten()
                .find(|message| message.id == id)
                .cloned()
                .ok_or(RepositoryError::NotFound)
        })
    }

    fn load_thread<'a>(
        &'a self,
        actor: UserId,
        root_message_id: MessageId,
    ) -> RepositoryFuture<'a, Vec<ChatMessage>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            let root = state
                .messages
                .values()
                .flatten()
                .find(|message| {
                    message.id == root_message_id && message.parent_message_id.is_none()
                })
                .ok_or(RepositoryError::NotFound)?;
            if !state
                .memberships
                .contains_key(&(root.channel_id.clone(), actor))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut messages = vec![root.clone()];
            messages.extend(
                state
                    .messages
                    .get(&root.channel_id)
                    .into_iter()
                    .flatten()
                    .filter(|message| message.parent_message_id == Some(root_message_id))
                    .cloned(),
            );
            Ok(messages)
        })
    }

    fn list_thread_summaries<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<ThreadSummary>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if !state
                .memberships
                .contains_key(&(channel_id.clone(), actor.clone()))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let mut grouped = HashMap::<MessageId, Vec<&ChatMessage>>::new();
            for message in state.messages.get(&channel_id).into_iter().flatten() {
                if let Some(root_message_id) = message.parent_message_id {
                    grouped.entry(root_message_id).or_default().push(message);
                }
            }
            let mut summaries = grouped
                .into_iter()
                .map(|(root_message_id, replies)| {
                    let last_read = state
                        .thread_read_markers
                        .get(&(root_message_id, actor.clone()))
                        .copied()
                        .unwrap_or(ChannelSequence::new(0));
                    ThreadSummary {
                        root_message_id,
                        reply_count: replies
                            .iter()
                            .filter(|message| message.deleted_at.is_none())
                            .count() as u32,
                        unread_count: replies
                            .iter()
                            .filter(|message| {
                                message.deleted_at.is_none()
                                    && message.sequence > last_read
                                    && message.sender_id != actor
                            })
                            .count() as u32,
                        latest_sequence: replies.last().expect("thread has replies").sequence,
                    }
                })
                .collect::<Vec<_>>();
            summaries.sort_by_key(|summary| summary.latest_sequence);
            Ok(summaries)
        })
    }

    fn thread_root_previews<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
        root_ids: Vec<MessageId>,
    ) -> RepositoryFuture<'a, Vec<ThreadRootPreview>> {
        Box::pin(async move {
            if root_ids.len() > THREAD_ROOT_PREVIEW_BATCH_MAX {
                return Err(RepositoryError::Conflict);
            }
            let state = self.lock_state()?;
            if !state.memberships.contains_key(&(channel_id.clone(), actor)) {
                return Err(RepositoryError::PermissionDenied);
            }
            let messages = state
                .messages
                .get(&channel_id)
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            let requested: HashSet<_> = root_ids.into_iter().collect();
            let roots_with_replies: HashSet<_> = messages
                .iter()
                .filter_map(|m| m.parent_message_id)
                .collect();
            Ok(messages
                .iter()
                .filter(|m| {
                    m.parent_message_id.is_none()
                        && requested.contains(&m.id)
                        && roots_with_replies.contains(&m.id)
                })
                .map(|m| {
                    let deleted = m.deleted_at.is_some();
                    ThreadRootPreview::from_parts(
                        m.id,
                        (!deleted).then(|| m.sender_display_name.to_string()),
                        (!deleted).then(|| m.body.as_str().to_owned()),
                        (!deleted).then_some(m.sent_at),
                        deleted,
                    )
                })
                .collect())
        })
    }

    fn mark_all_read<'a>(
        &'a self,
        actor: UserId,
        through: std::collections::BTreeMap<uuid::Uuid, i64>,
    ) -> RepositoryFuture<'a, ()> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            for (id, limit) in through {
                let channel = ChannelId::from_uuid(id);
                let membership = (channel.clone(), actor.clone());
                if !state.memberships.contains_key(&membership) {
                    continue;
                }
                let mut latest = ChannelSequence::new(0);
                let mut threads = HashMap::new();
                for message in state.messages.get(&channel).into_iter().flatten() {
                    if u64::from(message.sequence) > limit.max(0) as u64 {
                        continue;
                    }
                    latest = latest.max(message.sequence);
                    if let Some(root) = message.parent_message_id {
                        threads
                            .entry(root)
                            .and_modify(|s: &mut ChannelSequence| *s = (*s).max(message.sequence))
                            .or_insert(message.sequence);
                    }
                }
                if let Some(member) = state.memberships.get_mut(&membership) {
                    member.last_read_sequence = latest.max(member.last_read_sequence);
                }
                for (root, sequence) in threads {
                    let marker = state
                        .thread_read_markers
                        .entry((root, actor.clone()))
                        .or_insert(sequence);
                    *marker = (*marker).max(sequence);
                }
            }
            Ok(())
        })
    }

    fn mark_thread_read<'a>(
        &'a self,
        actor: UserId,
        root_message_id: MessageId,
        sequence: ChannelSequence,
    ) -> RepositoryFuture<'a, ThreadSummary> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let root = state
                .messages
                .values()
                .flatten()
                .find(|message| {
                    message.id == root_message_id && message.parent_message_id.is_none()
                })
                .ok_or(RepositoryError::NotFound)?;
            let channel_id = root.channel_id.clone();
            if !state
                .memberships
                .contains_key(&(channel_id.clone(), actor.clone()))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let replies = state
                .messages
                .get(&channel_id)
                .into_iter()
                .flatten()
                .filter(|message| message.parent_message_id == Some(root_message_id))
                .map(|message| {
                    (
                        message.sequence,
                        message.sender_id.clone(),
                        message.deleted_at.is_some(),
                    )
                })
                .collect::<Vec<_>>();
            let latest = replies
                .last()
                .map(|(sequence, _, _)| *sequence)
                .ok_or(RepositoryError::NotFound)?;
            if sequence > latest {
                return Err(RepositoryError::NotFound);
            }
            let marker = state
                .thread_read_markers
                .entry((root_message_id, actor.clone()))
                .or_insert(ChannelSequence::new(0));
            if sequence > *marker {
                *marker = sequence;
            }
            Ok(ThreadSummary {
                root_message_id,
                reply_count: replies.iter().filter(|(_, _, deleted)| !deleted).count() as u32,
                unread_count: replies
                    .iter()
                    .filter(|(sequence, sender_id, deleted)| {
                        !deleted && *sequence > *marker && sender_id != &actor
                    })
                    .count() as u32,
                latest_sequence: latest,
            })
        })
    }

    fn list_channel_reactions<'a>(
        &'a self,
        actor: UserId,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, Vec<crate::domain::MessageReactionSummary>> {
        Box::pin(async move {
            let state = self.lock_state()?;
            if !state
                .memberships
                .contains_key(&(channel_id.clone(), actor.clone()))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let message_ids = state
                .messages
                .get(&channel_id)
                .into_iter()
                .flatten()
                .map(|message| message.id)
                .collect::<HashSet<_>>();
            let mut grouped = HashMap::<(MessageId, String), Vec<UserId>>::new();
            for (message_id, user_id, emoji) in &state.message_reactions {
                if message_ids.contains(message_id) {
                    grouped
                        .entry((*message_id, emoji.clone()))
                        .or_default()
                        .push(user_id.clone());
                }
            }
            let mut summaries = grouped
                .into_iter()
                .map(|((message_id, emoji), mut user_ids)| {
                    user_ids.sort();
                    crate::domain::MessageReactionSummary {
                        message_id,
                        emoji,
                        count: user_ids.len() as u32,
                        reacted_by_me: user_ids.contains(&actor),
                        user_ids,
                    }
                })
                .collect::<Vec<_>>();
            summaries.sort_by(|left, right| {
                left.message_id
                    .as_uuid()
                    .cmp(right.message_id.as_uuid())
                    .then_with(|| left.emoji.cmp(&right.emoji))
            });
            Ok(summaries)
        })
    }

    fn toggle_message_reaction<'a>(
        &'a self,
        actor: UserId,
        message_id: MessageId,
        emoji: String,
    ) -> RepositoryFuture<'a, crate::domain::MessageReactionChange> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let message = state
                .messages
                .values()
                .flatten()
                .find(|message| message.id == message_id)
                .ok_or(RepositoryError::NotFound)?;
            if message.deleted_at.is_some() {
                return Err(RepositoryError::Conflict);
            }
            let channel_id = message.channel_id.clone();
            if !state
                .memberships
                .contains_key(&(channel_id.clone(), actor.clone()))
            {
                return Err(RepositoryError::PermissionDenied);
            }
            let key = (message_id, actor.clone(), emoji.clone());
            let added = if state.message_reactions.remove(&key) {
                false
            } else {
                if let Some(name) = super::circle_emoji_name(&emoji) {
                    let circle = state
                        .channels
                        .get(&channel_id)
                        .and_then(|channel| channel.circle_id.as_ref());
                    if !state.circle_emojis.iter().any(|item| {
                        item.name == name && (item.shared || Some(&item.circle_id) == circle)
                    }) {
                        return Err(RepositoryError::NotFound);
                    }
                }
                state.message_reactions.insert(key);
                true
            };
            let count = state
                .message_reactions
                .iter()
                .filter(|(candidate_message, _, candidate_emoji)| {
                    candidate_message == &message_id && candidate_emoji == &emoji
                })
                .count() as u32;
            Ok(crate::domain::MessageReactionChange {
                message_id,
                channel_id,
                user_id: actor,
                emoji,
                added,
                count,
            })
        })
    }

    fn latest_sequence<'a>(
        &'a self,
        channel_id: ChannelId,
    ) -> RepositoryFuture<'a, ChannelSequence> {
        Box::pin(async move {
            let state = self.lock_state()?;
            Ok(state
                .messages
                .get(&channel_id)
                .and_then(|messages| messages.last())
                .map_or(ChannelSequence::new(0), |message| message.sequence))
        })
    }

    fn mark_read<'a>(&'a self, command: MarkRead) -> RepositoryFuture<'a, Membership> {
        Box::pin(async move {
            let mut state = self.lock_state()?;
            let latest_sequence = state
                .messages
                .get(&command.channel_id)
                .and_then(|messages| messages.last())
                .map_or(ChannelSequence::new(0), |message| message.sequence);
            if command.sequence > latest_sequence {
                return Err(RepositoryError::NotFound);
            }

            let membership = state
                .memberships
                .get_mut(&(command.channel_id, command.actor))
                .ok_or(RepositoryError::PermissionDenied)?;
            if command.sequence > membership.last_read_sequence {
                membership.last_read_sequence = command.sequence;
            }
            Ok(membership.clone())
        })
    }
}

#[cfg(test)]
impl InMemoryChatRepository {
    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, RepositoryState>, RepositoryError> {
        self.state
            .lock()
            .map_err(|error| RepositoryError::Storage(error.to_string()))
    }
}

#[cfg(test)]
#[derive(Default)]
struct RepositoryState {
    circles: HashMap<CircleId, Circle>,
    circles_by_slug: HashMap<super::ChannelSlug, CircleId>,
    circle_memberships: HashMap<(CircleId, UserId), CircleMembership>,
    favorite_circles: HashSet<(CircleId, UserId)>,
    circle_invitations: HashMap<Vec<u8>, CircleInvitation>,
    enrollment_invitations: HashMap<Vec<u8>, StoredEnrollmentInvitation>,
    channels: HashMap<ChannelId, Channel>,
    channels_by_slug: HashMap<super::ChannelSlug, ChannelId>,
    channel_descriptions: HashMap<ChannelId, String>,
    personal_spaces: HashMap<UserId, (ChannelId, PersonalNote)>,
    personal_saved_links: HashMap<(UserId, MessageId), MessageId>,
    direct_conversations: HashMap<(UserId, UserId), ChannelId>,
    direct_group_conversations: HashMap<ChannelId, ChannelId>,
    direct_expansions: HashMap<(ChannelId, UserId), ChannelId>,
    memberships: HashMap<(ChannelId, UserId), Membership>,
    hidden_channels: HashSet<ChannelId>,
    events_enabled_channels: HashSet<ChannelId>,
    messages: HashMap<ChannelId, Vec<ChatMessage>>,
    next_sequences: HashMap<ChannelId, ChannelSequence>,
    users: HashMap<UserId, User>,
    signup_ordinals: HashMap<UserId, u64>,
    next_signup_ordinal: u64,
    saved_emojis: HashMap<UserId, Vec<String>>,
    emoji_use: HashMap<UserId, Vec<EmojiUse>>,
    circle_emojis: Vec<CircleEmoji>,
    saved_statuses: HashMap<UserId, Vec<SavedStatus>>,
    user_statuses: HashMap<UserId, (String, String, Option<chrono::DateTime<chrono::Utc>>)>,
    media: HashMap<MediaId, (MediaObject, Vec<u8>)>,
    media_previews: HashMap<MediaId, MediaVariant>,
    command_receipts: HashMap<(UserId, String), MessageId>,
    message_reactions: HashSet<(MessageId, UserId, String)>,
    thread_read_markers: HashMap<(MessageId, UserId), ChannelSequence>,
}

#[cfg(test)]
fn sort_saved_statuses(statuses: &mut [SavedStatus]) {
    statuses.sort_by(|left, right| {
        right
            .save_count
            .cmp(&left.save_count)
            .then_with(|| right.last_used_at.cmp(&left.last_used_at))
            .then_with(|| left.text.cmp(&right.text))
            .then_with(|| left.emoji.cmp(&right.emoji))
    });
}

#[cfg(test)]
struct StoredEnrollmentInvitation {
    invitation: EnrollmentInvitation,
    expected_email_hash: Vec<u8>,
    consumed_by: Option<UserId>,
}

#[cfg(test)]
impl RepositoryState {
    fn latest_incoming_root_sequence(
        &self,
        channel: &ChannelId,
        actor: &UserId,
    ) -> ChannelSequence {
        self.messages
            .get(channel)
            .and_then(|messages| {
                messages.iter().rev().find(|msg| {
                    msg.parent_message_id.is_none()
                        && msg.deleted_at.is_none()
                        && &msg.sender_id != actor
                })
            })
            .map_or(ChannelSequence::new(0), |msg| msg.sequence)
    }

    fn has_unread_thread_replies(&self, channel: &ChannelId, actor: &UserId) -> bool {
        self.messages
            .get(channel)
            .into_iter()
            .flatten()
            .any(|message| {
                message.deleted_at.is_none()
                    && &message.sender_id != actor
                    && message.parent_message_id.is_some_and(|root| {
                        let read = self
                            .thread_read_markers
                            .get(&(root, actor.clone()))
                            .copied()
                            .unwrap_or(ChannelSequence::new(0));
                        message.sequence > read
                    })
            })
    }

    fn open_personal_space(&mut self, owner: UserId) -> Result<Channel, RepositoryError> {
        if !self
            .users
            .get(&owner)
            .is_some_and(|user| user.kind == super::PrincipalKind::Human)
        {
            return Err(RepositoryError::PermissionDenied);
        }
        if let Some((channel_id, _)) = self.personal_spaces.get(&owner) {
            return self.channels.get(channel_id).cloned().ok_or(NotFound);
        }
        let channel = personal_channel(owner.clone());
        self.channels.insert(channel.id.clone(), channel.clone());
        self.channels_by_slug
            .insert(channel.slug.clone(), channel.id.clone());
        self.memberships.insert(
            (channel.id.clone(), owner.clone()),
            Membership {
                channel_id: channel.id.clone(),
                user_id: owner.clone(),
                role: MembershipRole::Member,
                last_read_sequence: ChannelSequence::default(),
            },
        );
        self.personal_spaces
            .insert(owner, (channel.id.clone(), PersonalNote::default()));
        Ok(channel)
    }

    fn resolve_channel_ref(&self, channel: &ChannelRef) -> Result<ChannelId, RepositoryError> {
        match channel {
            ChannelRef::Id(channel_id) if self.channels.contains_key(channel_id) => {
                Ok(channel_id.clone())
            }
            ChannelRef::Slug(slug) => self.channels_by_slug.get(slug).cloned().ok_or(NotFound),
            ChannelRef::Id(_) => Err(NotFound),
        }
    }

    fn next_sequence(
        &mut self,
        channel_id: &ChannelId,
    ) -> Result<ChannelSequence, RepositoryError> {
        let sequence = self
            .next_sequences
            .get(channel_id)
            .map_or(Ok(ChannelSequence::first()), |sequence| {
                sequence.checked_next()
            })
            .map_err(|error| RepositoryError::Storage(error.to_string()))?;
        self.next_sequences.insert(channel_id.clone(), sequence);
        Ok(sequence)
    }
}

#[cfg(test)]
fn persisted_now() -> chrono::DateTime<Utc> {
    chrono::DateTime::from_timestamp_micros(Utc::now().timestamp_micros())
        .expect("current UTC timestamp is representable")
}

#[cfg(test)]
fn link_name(name: &str) -> String {
    name.to_lowercase().replace(' ', "-")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn in_memory_passes_shared_chat_repository_contract() {
        crate::db::verify_chat_repository_contract(&InMemoryChatRepository::default(), "in-memory")
            .await;
    }
    use crate::domain::{
        ChannelKind, ChannelSlug, DisplayName, Handle, MessageBody, PrincipalKind, UserProfile,
    };
    use chrono::Utc;

    async fn add_human(repository: &InMemoryChatRepository, name: &str) -> UserId {
        let id = UserId::named(name);
        repository
            .upsert_user(User {
                id: id.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new(name).unwrap(),
                handle: Some(Handle::new(name.replace(' ', "-")).unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        id
    }

    #[tokio::test]
    async fn early_adopter_badge_is_public_but_signup_number_stays_private() {
        let repository = InMemoryChatRepository::default();
        let first = add_human(&repository, "first adopter").await;
        let agent = UserId::named("badge-agent");
        repository
            .upsert_user(User {
                id: agent.clone(),
                kind: PrincipalKind::Agent,
                display_name: DisplayName::new("Badge agent").unwrap(),
                handle: None,
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        let second = add_human(&repository, "second adopter").await;
        assert_eq!(
            repository.signup_ordinal(first.clone()).await.unwrap(),
            Some(1)
        );
        assert_eq!(repository.signup_ordinal(agent).await.unwrap(), None);
        assert_eq!(
            repository.signup_ordinal(second.clone()).await.unwrap(),
            Some(2)
        );
        // A later profile/login upsert retains the original slot.
        repository
            .upsert_user(User {
                id: first.clone(),
                kind: PrincipalKind::Human,
                display_name: DisplayName::new("Renamed adopter").unwrap(),
                handle: Some(Handle::new("first-adopter").unwrap()),
                external_provider: None,
                external_subject: None,
                created_at: Utc::now(),
            })
            .await
            .unwrap();
        assert_eq!(
            repository.signup_ordinal(first.clone()).await.unwrap(),
            Some(1)
        );
        let profiles = repository.list_user_profiles(first.clone()).await.unwrap();
        assert!(
            profiles
                .iter()
                .find(|profile| profile.user.id == first)
                .unwrap()
                .early_adopter
        );
        assert!(
            !serde_json::to_string(&profiles)
                .unwrap()
                .contains("signup_ordinal")
        );
        assert!(
            serde_json::to_string(&profiles)
                .unwrap()
                .contains("early_adopter")
        );
        let mut legacy_profile = serde_json::to_value(&profiles[0]).unwrap();
        legacy_profile
            .as_object_mut()
            .unwrap()
            .remove("early_adopter");
        let legacy_profile: UserProfile = serde_json::from_value(legacy_profile).unwrap();
        assert!(!legacy_profile.early_adopter);

        let mut fifty_first = None;
        for ordinal in 3..=51 {
            let user = add_human(&repository, &format!("adopter {ordinal}")).await;
            if ordinal == 51 {
                fifty_first = Some(user);
            }
        }
        let fifty_first = fifty_first.unwrap();
        let profiles = repository.list_user_profiles(second.clone()).await.unwrap();
        assert!(
            profiles
                .iter()
                .find(|profile| profile.user.id == second)
                .unwrap()
                .early_adopter
        );
        assert!(
            !profiles
                .iter()
                .find(|profile| profile.user.id == fifty_first)
                .unwrap()
                .early_adopter
        );
        let export = repository.export_user_data(first).await.unwrap();
        assert_eq!(export.signup_ordinal, Some(1));
    }

    #[tokio::test]
    async fn memory_direct_activity_counts_days_not_volume() {
        let repository = InMemoryChatRepository::default();
        let alice = add_human(&repository, "activity alice").await;
        let bob = add_human(&repository, "activity bob").await;
        let outsider = add_human(&repository, "activity outsider").await;
        let direct = repository
            .open_direct_channel(alice.clone(), bob.clone())
            .await
            .unwrap();
        let hidden = repository
            .open_direct_channel(bob.clone(), outsider.clone())
            .await
            .unwrap();
        for sender in [alice.clone(), alice.clone(), bob] {
            repository
                .append_message(SendMessage {
                    actor: sender,
                    channel_id: direct.id.clone(),
                    parent_message_id: None,
                    body: crate::domain::MessageBody::new("hello").unwrap(),
                })
                .await
                .unwrap();
        }
        let listed = repository.list_channels_for_user(alice).await.unwrap();
        assert!(!listed.iter().any(|c| c.id == hidden.id));
        let activity = listed
            .iter()
            .find(|c| c.id == direct.id)
            .unwrap()
            .direct_activity
            .as_ref()
            .unwrap();
        assert!(activity.score > 1.95 && activity.score <= 2.0);
        assert!(activity.last_message_at.is_some());
        let empty = repository.list_channels_for_user(outsider).await.unwrap();
        let activity = empty
            .iter()
            .find(|c| c.id == hidden.id)
            .unwrap()
            .direct_activity
            .as_ref()
            .unwrap();
        assert_eq!(activity.score, 0.0);
        assert_eq!(activity.last_message_at, None);
    }

    #[tokio::test]
    async fn channel_members_and_owner_description_are_scoped_and_durable() {
        let repository = InMemoryChatRepository::default();
        let owner = add_human(&repository, "owner").await;
        let member = add_human(&repository, "member").await;
        let channel = repository
            .create_channel(CreateChannel {
                actor: owner.clone(),
                slug: ChannelSlug::new("crew").unwrap(),
                name: DisplayName::new("Crew").unwrap(),
                kind: ChannelKind::Public,
                circle_id: None,
            })
            .await
            .unwrap();
        repository
            .join_channel(JoinChannel {
                actor: member.clone(),
                channel: ChannelRef::Id(channel.id.clone()),
            })
            .await
            .unwrap();

        let members = repository
            .list_channel_user_profiles(member.clone(), channel.id.clone())
            .await
            .unwrap();
        assert_eq!(members.len(), 2);
        assert_eq!(
            repository
                .update_channel_description(UpdateChannelDescription {
                    actor: member,
                    channel_id: channel.id.clone(),
                    description: "ikkje lov".into(),
                })
                .await,
            Err(RepositoryError::PermissionDenied)
        );
        repository
            .update_channel_description(UpdateChannelDescription {
                actor: owner.clone(),
                channel_id: channel.id.clone(),
                description: "  **Velkomen** om bord.  ".into(),
            })
            .await
            .unwrap();
        let channels = repository.list_channels_for_user(owner).await.unwrap();
        assert_eq!(channels[0].description, "**Velkomen** om bord.");
    }

    #[tokio::test]
    async fn in_memory_repository_lists_joined_channels_and_appends_messages() {
        let repository = InMemoryChatRepository::default();
        let alice = add_human(&repository, "alice").await;
        let channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new("general").unwrap(),
                name: DisplayName::new("General").unwrap(),
                kind: ChannelKind::Public,
                circle_id: None,
            })
            .await
            .unwrap();

        let channels = repository
            .list_channels_for_user(alice.clone())
            .await
            .unwrap();
        assert_eq!(channels.len(), 1);
        assert_eq!(channels[0].id, channel.id);

        let message = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("Persistent nok snart").unwrap(),
            })
            .await
            .unwrap();

        assert_eq!(u64::from(message.sequence), 1);

        let messages = repository
            .load_recent_messages(LoadRecentMessages {
                actor: alice,
                channel_id: channel.id,
                limit: super::super::MessageLimit::DEFAULT,
                after: None,
                before: None,
            })
            .await
            .unwrap();
        assert_eq!(messages, vec![message]);
    }

    #[tokio::test]
    async fn read_markers_are_monotonic_and_cannot_pass_latest_message() {
        let repository = InMemoryChatRepository::default();
        let alice = add_human(&repository, "alice").await;
        let channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new("general").unwrap(),
                name: DisplayName::new("General").unwrap(),
                kind: ChannelKind::Private,
                circle_id: None,
            })
            .await
            .unwrap();
        let message = repository
            .append_message(SendMessage {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                parent_message_id: None,
                body: MessageBody::new("Hei").unwrap(),
            })
            .await
            .unwrap();

        let membership = repository
            .mark_read(MarkRead {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                sequence: message.sequence,
            })
            .await
            .unwrap();
        assert_eq!(membership.last_read_sequence, message.sequence);

        let behind = repository
            .mark_read(MarkRead {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
                sequence: ChannelSequence::new(0),
            })
            .await
            .unwrap();
        assert_eq!(behind.last_read_sequence, message.sequence);

        let ahead = repository
            .mark_read(MarkRead {
                actor: alice,
                channel_id: channel.id,
                sequence: message.sequence.checked_next().unwrap(),
            })
            .await;
        assert_eq!(ahead, Err(RepositoryError::NotFound));
    }

    #[tokio::test]
    async fn leaving_removes_access() {
        let repository = InMemoryChatRepository::default();
        let alice = add_human(&repository, "alice").await;
        let channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new("private").unwrap(),
                name: DisplayName::new("Private").unwrap(),
                kind: ChannelKind::Private,
                circle_id: None,
            })
            .await
            .unwrap();

        repository
            .leave_channel(LeaveChannel {
                actor: alice.clone(),
                channel_id: channel.id.clone(),
            })
            .await
            .unwrap();

        let result = repository
            .append_message(SendMessage {
                actor: alice,
                channel_id: channel.id,
                parent_message_id: None,
                body: MessageBody::new("should fail").unwrap(),
            })
            .await;
        assert_eq!(result, Err(RepositoryError::PermissionDenied));
    }

    #[tokio::test]
    async fn repeated_request_id_returns_original_message() {
        let repository = InMemoryChatRepository::default();
        let alice = add_human(&repository, "idempotent-alice").await;
        let channel = repository
            .create_channel(CreateChannel {
                actor: alice.clone(),
                slug: ChannelSlug::new("idempotent").unwrap(),
                name: DisplayName::new("Idempotent").unwrap(),
                kind: ChannelKind::Private,
                circle_id: None,
            })
            .await
            .unwrap();
        let first = repository
            .append_message_idempotent(
                SendMessage {
                    actor: alice.clone(),
                    channel_id: channel.id.clone(),
                    parent_message_id: None,
                    body: MessageBody::new("first").unwrap(),
                },
                "request-1".to_owned(),
            )
            .await
            .unwrap();
        let repeated = repository
            .append_message_idempotent(
                SendMessage {
                    actor: alice.clone(),
                    channel_id: channel.id.clone(),
                    parent_message_id: None,
                    body: MessageBody::new("first").unwrap(),
                },
                "request-1".to_owned(),
            )
            .await
            .unwrap();
        assert_eq!(first, repeated);
        let mismatch = repository
            .append_message_idempotent(
                SendMessage {
                    actor: alice,
                    channel_id: channel.id.clone(),
                    parent_message_id: None,
                    body: MessageBody::new("must not replace").unwrap(),
                },
                "request-1".to_owned(),
            )
            .await;
        assert_eq!(mismatch, Err(RepositoryError::Conflict));
        assert_eq!(
            repository.latest_sequence(channel.id).await.unwrap(),
            ChannelSequence::first()
        );
    }

    #[tokio::test]
    async fn circle_invitation_is_single_use_and_grants_membership() {
        let repository = InMemoryChatRepository::default();
        let alice = add_human(&repository, "circle-alice").await;
        let bob = add_human(&repository, "circle-bob").await;
        let circle = repository
            .create_circle(CreateCircle {
                actor: alice.clone(),
                slug: ChannelSlug::new("friends").unwrap(),
                name: DisplayName::new("Friends").unwrap(),
            })
            .await
            .unwrap();
        let issued = repository
            .create_circle_invitation(CreateCircleInvitation {
                actor: alice,
                circle_id: circle.id.clone(),
            })
            .await
            .unwrap();
        let membership = repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: bob.clone(),
                token: issued.token.clone(),
            })
            .await
            .unwrap();
        assert_eq!(membership.role, CircleRole::Member);
        assert_eq!(membership.circle_id, circle.id);
        let reused = repository
            .accept_circle_invitation(AcceptCircleInvitation {
                actor: bob.clone(),
                token: issued.token,
            })
            .await;
        assert_eq!(reused, Err(RepositoryError::NotFound));
        let channel = repository
            .create_channel(CreateChannel {
                actor: bob,
                slug: ChannelSlug::new("friends-general").unwrap(),
                name: DisplayName::new("General").unwrap(),
                kind: ChannelKind::Private,
                circle_id: Some(circle.id.clone()),
            })
            .await
            .unwrap();
        assert_eq!(channel.circle_id, Some(circle.id));
    }
}
