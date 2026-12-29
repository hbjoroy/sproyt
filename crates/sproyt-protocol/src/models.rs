use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::{
    ChannelId, ChannelSequence, ChannelSlug, CircleId, DisplayName, Handle, InvitationId,
    MessageBody, MessageId, UserId,
};

pub const PORTABLE_USER_EXPORT_FORMAT: &str = "sproyt.user-export.v1";

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrincipalKind {
    Human,
    Agent,
}

impl PrincipalKind {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Human => "human",
            Self::Agent => "agent",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "human" => Some(Self::Human),
            "agent" => Some(Self::Agent),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct User {
    pub id: UserId,
    pub kind: PrincipalKind,
    pub display_name: DisplayName,
    /// Human users have a unique handle; system agents may intentionally not.
    pub handle: Option<Handle>,
    pub external_provider: Option<String>,
    pub external_subject: Option<String>,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct UserProfile {
    #[serde(flatten)]
    pub user: User,
    /// Whether this human account was among the first 50 private sign-ups.
    /// The exact ordinal is available separately on the authenticated person card.
    #[serde(default)]
    pub early_adopter: bool,
    pub status_text: String,
    pub status_emoji: String,
    pub status_expires_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChannelKind {
    Public,
    Local,
    Private,
}

impl ChannelKind {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Local => "local",
            Self::Private => "private",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "public" => Some(Self::Public),
            "local" => Some(Self::Local),
            "private" => Some(Self::Private),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MembershipRole {
    Owner,
    Moderator,
    Member,
    Observer,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CircleRole {
    Owner,
    Moderator,
    Member,
}

impl CircleRole {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Moderator => "moderator",
            Self::Member => "member",
        }
    }
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "owner" => Some(Self::Owner),
            "moderator" => Some(Self::Moderator),
            "member" => Some(Self::Member),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Circle {
    pub id: CircleId,
    pub slug: ChannelSlug,
    pub name: DisplayName,
    pub created_by: UserId,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct CircleMembership {
    pub circle_id: CircleId,
    pub user_id: UserId,
    pub role: CircleRole,
    pub joined_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct CircleInvitation {
    pub id: InvitationId,
    pub circle_id: CircleId,
    pub invited_by: UserId,
    pub expires_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct IssuedInvitation {
    pub invitation: CircleInvitation,
    pub token: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InvitationTarget {
    Circle {
        circle_id: CircleId,
    },
    Channel {
        circle_id: CircleId,
        channel_id: ChannelId,
    },
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InvitationResponse {
    Declined,
    Accepted,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct InvitationPreview {
    pub target: InvitationTarget,
    pub circle_name: DisplayName,
    pub channel_name: Option<DisplayName>,
    pub invited_by: UserId,
    pub invited_by_name: DisplayName,
    pub expires_at: DateTime<Utc>,
    pub response: Option<InvitationResponse>,
    pub accepted_count: u32,
    pub declined_count: u32,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct IssuedChatInvitation {
    pub target: InvitationTarget,
    pub token: String,
    pub expires_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AcceptedChatInvitation {
    pub target: InvitationTarget,
    pub channel: Channel,
}

impl MembershipRole {
    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Moderator => "moderator",
            Self::Member => "member",
            Self::Observer => "observer",
        }
    }

    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "owner" => Some(Self::Owner),
            "moderator" => Some(Self::Moderator),
            "member" => Some(Self::Member),
            "observer" => Some(Self::Observer),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Channel {
    pub id: ChannelId,
    pub slug: ChannelSlug,
    pub name: DisplayName,
    pub kind: ChannelKind,
    pub circle_id: Option<CircleId>,
    pub created_by: UserId,
}

/// Server-computed activity across the full history of a direct conversation.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DirectActivity {
    pub last_message_at: Option<DateTime<Utc>>,
    pub score: f64,
    pub calculated_at: DateTime<Utc>,
}

impl PartialEq for DirectActivity {
    fn eq(&self, other: &Self) -> bool {
        self.last_message_at == other.last_message_at
            && self.score.total_cmp(&other.score).is_eq()
            && self.calculated_at == other.calculated_at
    }
}
impl Eq for DirectActivity {}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ChannelSummary {
    /// Includes replies by other senders beyond this member's per-thread marker.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub has_unread_thread_replies: bool,
    /// Latest visible top-level message from another sender, for independent channel and thread indicators.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_incoming_root_sequence: Option<ChannelSequence>,
    /// Latest undeleted top-level message in this membership's channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latest_excerpt: Option<String>,
    /// Effective channel event availability; absent on older servers.
    #[serde(default)]
    pub events_enabled: bool,
    /// Globally hidden from the ordinary directory, without changing access.
    #[serde(default)]
    pub hidden: bool,
    pub id: ChannelId,
    pub slug: ChannelSlug,
    pub name: DisplayName,
    pub kind: ChannelKind,
    pub circle_id: Option<CircleId>,
    #[serde(default)]
    pub direct_user_id: Option<UserId>,
    /// True for both one-to-one and group direct conversations.  `direct_user_id`
    /// remains populated only for one-to-one conversations.
    #[serde(default)]
    pub is_direct: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_personal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direct_activity: Option<DirectActivity>,
    #[serde(default)]
    pub description: String,
    pub role: MembershipRole,
    #[serde(default)]
    pub last_read_sequence: ChannelSequence,
    #[serde(default)]
    pub latest_sequence: ChannelSequence,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ChannelGovernance {
    #[serde(default)]
    pub events_enabled: bool,
    pub hidden: bool,
    pub members: Vec<ChannelMemberRole>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ChannelMemberRole {
    pub user_id: UserId,
    pub role: MembershipRole,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct DiscoverableChannel {
    pub channel: Channel,
    #[serde(default)]
    pub description: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct Membership {
    pub channel_id: ChannelId,
    pub user_id: UserId,
    pub role: MembershipRole,
    pub last_read_sequence: ChannelSequence,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: MessageId,
    pub channel_id: ChannelId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_message_id: Option<MessageId>,
    pub sender_id: UserId,
    pub sender_display_name: DisplayName,
    pub body: MessageBody,
    pub sequence: ChannelSequence,
    pub sent_at: DateTime<Utc>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_at: Option<DateTime<Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deleted_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ThreadSummary {
    pub root_message_id: MessageId,
    pub reply_count: u32,
    pub unread_count: u32,
    pub latest_sequence: ChannelSequence,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct MessageReactionSummary {
    pub message_id: MessageId,
    pub emoji: String,
    pub count: u32,
    pub reacted_by_me: bool,
    pub user_ids: Vec<UserId>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct MessageReactionChange {
    pub message_id: MessageId,
    pub channel_id: ChannelId,
    pub user_id: UserId,
    pub emoji: String,
    pub added: bool,
    pub count: u32,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct MediaObject {
    pub id: super::MediaId,
    pub owner_id: UserId,
    pub channel_id: ChannelId,
    pub original_filename: String,
    pub content_type: String,
    pub size_bytes: u64,
    pub sha256: String,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub duration_ms: Option<u64>,
    pub alt_text: String,
    pub analysis_status: String,
    pub analysis_metadata: serde_json::Value,
    pub created_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MediaVariant {
    pub content_type: String,
    pub width: u32,
    pub height: u32,
    pub content: Vec<u8>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MediaUpload {
    pub actor: UserId,
    pub channel_id: ChannelId,
    pub filename: String,
    pub content_type: String,
    pub content: Vec<u8>,
    pub dimensions: Option<(u32, u32)>,
    pub preview: Option<MediaVariant>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct InboxMention {
    pub message: ChatMessage,
    pub channel_name: DisplayName,
    pub read: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct UserTask {
    pub id: uuid::Uuid,
    pub source_message_id: MessageId,
    pub channel_id: ChannelId,
    pub channel_name: DisplayName,
    pub assignee_id: UserId,
    pub created_by: UserId,
    pub process_link_id: Option<uuid::Uuid>,
    pub title: String,
    pub status: String,
    pub created_at: DateTime<Utc>,
    pub completed_at: Option<DateTime<Utc>>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SavedStatus {
    pub text: String,
    pub emoji: String,
    pub save_count: i64,
    pub last_used_at: DateTime<Utc>,
}

/// One emoji in an account's own ranking. `points` were counted at `used_at` and halve every two weeks.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct EmojiUse {
    pub emoji: String,
    pub points: i64,
    pub used_at: DateTime<Utc>,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct PersonalNote {
    pub markdown: String,
    pub revision: i64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PortableUserExport {
    pub format: String,
    pub exported_at: DateTime<Utc>,
    pub user: User,
    /// The exported account's own early-adopter number. It is intentionally
    /// absent from public profile DTOs.
    pub signup_ordinal: Option<u64>,
    #[serde(default)]
    pub saved_emojis: Vec<String>,
    /// Most used first.
    #[serde(default)]
    pub emoji_use: Vec<EmojiUse>,
    /// Emojis the account has made for a circle, with their drawings.
    #[serde(default)]
    pub emojis_created: Vec<serde_json::Value>,
    #[serde(default)]
    pub saved_statuses: Vec<SavedStatus>,
    /// Private account preference; membership deletion removes the favorite.
    #[serde(default)]
    pub favorite_circles: Vec<CircleId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub personal_note: Option<PersonalNote>,
    pub circles: Vec<ExportedCircle>,
    pub channels: Vec<ExportedChannel>,
    /// Own agent memory, filtered by current source-channel access in the same
    /// snapshot as the rest of the account export.
    #[serde(default)]
    pub agent_memories: Vec<serde_json::Value>,
    #[serde(default)]
    pub events_created: Vec<serde_json::Value>,
    #[serde(default)]
    pub event_responses: Vec<serde_json::Value>,
    #[serde(default)]
    pub event_image_contributions: Vec<serde_json::Value>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ExportedCircle {
    pub circle: Circle,
    pub role: CircleRole,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ExportedChannel {
    pub channel: ChannelSummary,
    pub messages: Vec<ChatMessage>,
}
