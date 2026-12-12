import type { ConversationTimelineItem } from "./application/conversation-snapshot";
import type { ChatMessage } from "./types";

/** Only adjacent, visible messages form a run; the host keeps all message IDs. */
export function isMessageContinuation(previous: ConversationTimelineItem | undefined, message: ChatMessage, options: {
  readonly unreadAfterSequence?: number;
  readonly searchResults?: boolean;
} = {}): boolean {
  if (options.searchResults || previous?.type !== "message") return false;
  const before = previous.message;
  if (!message.sender_id || before.sender_id !== message.sender_id
    || before.channel_id !== message.channel_id || before.parent_message_id !== message.parent_message_id
    || before.deleted_at || message.deleted_at) return false;
  const beforeTime = Date.parse(before.sent_at), currentTime = Date.parse(message.sent_at);
  const gap = currentTime - beforeTime;
  if (!Number.isFinite(gap) || gap < 0 || gap >= 90_000
    || new Date(beforeTime).toDateString() !== new Date(currentTime).toDateString()) return false;
  return options.unreadAfterSequence === undefined
    || !(before.sequence <= options.unreadAfterSequence && message.sequence > options.unreadAfterSequence);
}
