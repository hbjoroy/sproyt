import type { Channel, ChatMessage, Circle, ThreadSummary } from "../types";
import type { RuntimeSnapshot } from "./runtime";

export type ConversationTimelineItem =
  | Readonly<{ type: "message"; message: ChatMessage }>
  | Readonly<{ type: "system"; text: string }>;

/** The existing application remains the state owner. This input has no commands,
 * transport, DOM nodes, or presentation-library types. */
export interface ConversationSnapshotSource {
  readonly directoryReady?: boolean;
  readonly directoryError?: string;
  readonly channels: readonly Channel[];
  readonly circles: ReadonlyMap<string, Circle>;
  readonly activeChannelId: string | null;
  readonly activeCircleId: string | null;
  readonly activeRootScope: "shared" | "circle" | "direct";
  readonly activeInboxKind: "unread" | "mentions" | "tasks" | null;
  readonly query: string;
  readonly timeline: readonly ConversationTimelineItem[];
  readonly threadReplies: ReadonlyMap<string, readonly ChatMessage[]>;
  readonly threadRoots: ReadonlyMap<string, ChatMessage>;
  readonly threadSummaries: ReadonlyMap<string, ThreadSummary>;
  readonly threadPreviewGeneration?: number;
  readonly threadSummaryStatus?: Readonly<{ ready: boolean; loading: boolean; error: string }>;
  readonly activeThreadRootId: string | null;
  readonly historyLoading: boolean;
  readonly historyHasMore: boolean;
  readonly historyError?: string;
  readonly waitingForMessageLink?: boolean;
  readonly connection: RuntimeSnapshot["connection"];
  readonly channelNotificationIds: ReadonlySet<string>;
  readonly pendingChannelNotificationIds: ReadonlySet<string>;
  readonly channelNotificationErrors?: ReadonlyMap<string, string>;
  readonly directChannelLabel: (channel: Channel) => string;
}

export interface ConversationEntry {
  readonly id: string;
  readonly name: string;
  readonly unread: number;
  readonly channel: Readonly<Channel>;
  readonly notifications: Readonly<{ enabled: boolean; pending: boolean; error?: string }> | null;
}

/** Structurally compatible with the React adapter's ConversationGroup. */
export interface ConversationSnapshotGroup {
  readonly id: string;
  readonly name: string;
  readonly circle: Readonly<Circle> | null;
  readonly conversations: readonly ConversationEntry[];
}

/** The channels a person can be notified about, by circle. The order never follows the choice,
 * so a switch stays where it was, and the search in the side list does not hide any. */
export interface NotificationGroup {
  readonly id: string;
  readonly name: string;
  readonly channels: readonly (NonNullable<ConversationEntry["notifications"]> & { readonly id: string; readonly name: string })[];
}

function copyMessage(message: ChatMessage): Readonly<ChatMessage> {
  return Object.freeze({ ...message });
}

function orderedMessages(messages: readonly ChatMessage[], channelId: string | null, parentId: string | null) {
  return Object.freeze(messages
    .filter(message => message.channel_id === channelId && message.parent_message_id === parentId)
    .slice().sort((left, right) => left.sequence - right.sequence)
    .map(copyMessage));
}

/** Summaries can include tombstones. A fully loaded thread supplies the exact
 * answer; until then keep its navigation available without claiming a count. */
export function hasThreadContext(loadedReplies: readonly ChatMessage[] | undefined, replyCount: number): boolean {
  return loadedReplies ? loadedReplies.some(message => !message.deleted_at) : replyCount > 0;
}

/** A detached, immutable point-in-time projection. Call after state changes and
 * pass the resulting props to the view; this is not a useSyncExternalStore getter
 * (each call produces a new snapshot). No unread/read markers are advanced here. */
export function projectConversationSnapshot(source: ConversationSnapshotSource) {
  const channels = Object.freeze(source.channels.map(channel => Object.freeze({ ...channel })));
  const circles = Object.freeze([...source.circles.values()].map(circle => Object.freeze({ ...circle })));
  const query = source.query.trim().toLocaleLowerCase();
  const matches = (text: string) => !query || text.toLocaleLowerCase().includes(query);
  const groups: ConversationSnapshotGroup[] = [];
  const channelChoices: Readonly<{ id: string; name: string; role: Channel["role"] }>[] = [];
  const notificationGroups: NotificationGroup[] = [];
  const appendGroup = (id: string, name: string, circle: Readonly<Circle> | null, members: readonly Channel[]) => {
    const allConversations = members.map(channel => {
      const label = channel.is_direct ? source.directChannelLabel(channel) : `# ${channel.name}`;
      return Object.freeze({
        id: channel.id, name: label, unread: Math.max(0, channel.latest_sequence - channel.last_read_sequence),
        channel, notifications: channel.is_direct ? null : Object.freeze({
          enabled: source.channelNotificationIds.has(channel.id),
          pending: source.pendingChannelNotificationIds.has(channel.id),
          error: source.channelNotificationErrors?.get(channel.id)
        })
      });
    });
    // Destination pickers must not inherit the sidebar's current search.
    channelChoices.push(...allConversations.map(item => Object.freeze({ id: item.id, name: `${name} · ${item.name}`, role: item.channel.role })));
    const notified = allConversations.flatMap(({ channel, notifications }) => notifications && !channel.is_personal
      ? [Object.freeze({ id: channel.id, name: channel.name, ...notifications })] : []);
    if (notified.length) notificationGroups.push(Object.freeze({ id, name, channels: Object.freeze(notified) }));
    const conversations = allConversations.filter(item => matches(`${item.name} ${name}`))
      // Stable partition within the existing scope. Notification preference is
      // independent of unread counts, selection, pending commands and direct chat.
      .sort((left, right) => Number(right.notifications?.enabled ?? false)
        - Number(left.notifications?.enabled ?? false));
    // Empty member circles still have create/discover actions in the host.
    if (conversations.length || (circle && matches(name))) {
      groups.push(Object.freeze({ id, name, circle, conversations: Object.freeze(conversations) }));
    }
  };
  appendGroup("scope:shared", "Felles", null, channels.filter(channel => !channel.circle_id && !channel.is_direct && !channel.is_personal));
  for (const circle of circles) {
    appendGroup(`circle:${circle.id}`, circle.name, circle,
      channels.filter(channel => channel.circle_id === circle.id && !channel.is_direct));
  }
  // Membership and channel lists can arrive independently. Keep such channels
  // reachable without using their eventual display name as identity.
  for (const circleId of new Set(channels.filter(channel => channel.circle_id && !channel.is_direct).map(channel => channel.circle_id!))) {
    if (!source.circles.has(circleId)) appendGroup(`circle:${circleId}`, "Vennekrets", null,
      channels.filter(channel => channel.circle_id === circleId && !channel.is_direct));
  }
  appendGroup("scope:direct", "Direkte", null, channels.filter(channel => channel.is_direct));

  const timelineMessages = source.timeline.flatMap(item => item.type === "message" ? [item.message] : []);
  const retainedDeletedRootIds = Object.freeze(timelineMessages.filter(message => message.deleted_at
    && message.parent_message_id === null && hasThreadContext(
      source.threadRoots.has(message.id) ? source.threadReplies.get(message.id) ?? [] : undefined,
      source.threadSummaries.get(message.id)?.reply_count ?? 0)).map(message => message.id));
  const timelineItems: readonly ConversationTimelineItem[] = Object.freeze(source.timeline.reduce<ConversationTimelineItem[]>((items, item) => {
    if (item.type === "system") items.push(Object.freeze({ type: "system", text: item.text }));
    else if (item.message.channel_id === source.activeChannelId && item.message.parent_message_id === null) {
      items.push(Object.freeze({ type: "message", message: copyMessage(item.message) }));
    }
    return items;
  }, []));
  const activeChannel = channels.find(channel => channel.id === source.activeChannelId) ?? null;
  const rootId = source.activeThreadRootId;
  const rootCandidate = rootId ? timelineMessages.find(message => message.id === rootId) ?? source.threadRoots.get(rootId) : undefined;
  const root = rootCandidate && rootCandidate.parent_message_id === null && rootCandidate.channel_id === source.activeChannelId
    ? copyMessage(rootCandidate) : null;
  const thread = rootId ? Object.freeze({
    rootMessageId: rootId,
    channelId: source.activeChannelId,
    root,
    replies: orderedMessages(source.threadReplies.get(rootId) ?? [], source.activeChannelId, rootId),
    summary: source.threadSummaries.has(rootId) ? Object.freeze({ ...source.threadSummaries.get(rootId)! }) : null
  }) : null;

  return Object.freeze({
    directory: Object.freeze({ ready: source.directoryReady ?? true, error: source.directoryError ?? "" }),
    channels, circles, groups: Object.freeze(groups), channelChoices: Object.freeze(channelChoices), notificationGroups: Object.freeze(notificationGroups), query: source.query,
    selection: Object.freeze({ channelId: source.activeChannelId, circleId: source.activeCircleId,
      rootScope: source.activeRootScope, inboxKind: source.activeInboxKind }),
    activeChannel,
    title: activeChannel ? (activeChannel.is_personal ? activeChannel.name : activeChannel.is_direct
      ? source.directChannelLabel(activeChannel) : `# ${activeChannel.name}`) : "Prat",
    timeline: Object.freeze({ channelId: source.activeChannelId,
      retainedDeletedRootIds,
      messages: orderedMessages(timelineMessages, source.activeChannelId, null),
      items: timelineItems,
      notices: Object.freeze(source.timeline.flatMap(item => item.type === "system" ? [item.text] : [])),
      loading: source.historyLoading, hasOlder: source.historyHasMore, error: source.historyError,
      waitingForMessageLink: source.waitingForMessageLink ?? false }),
    thread,
    threadSummaries: Object.freeze([...source.threadSummaries.values()].map(summary => Object.freeze({ ...summary }))),
    threadPreviewGeneration: source.threadPreviewGeneration ?? 0,
    threadSummaryStatus: Object.freeze({ ready: source.threadSummaryStatus?.ready ?? false,
      loading: source.threadSummaryStatus?.loading ?? false, error: source.threadSummaryStatus?.error ?? "" }),
    connection: Object.freeze({ ...source.connection })
  });
}

export type ConversationSnapshot = ReturnType<typeof projectConversationSnapshot>;
