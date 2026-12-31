import { ConversationImageGallery } from "./conversation-image-gallery";
import { messageExcerpt } from "../../message-excerpt";
import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Status, ThreadPane } from "@sproyt/ui/react";
import type { ConversationSnapshot, ConversationSnapshotGroup } from "../../application/conversation-snapshot";
import { ConversationMessage, ConversationTimeline, ConversationView } from "./conversation-view";
import type { ConversationViewProps, MessagePresentation, TimelineProps } from "./conversation-view";
import type { ComposerTarget } from "../../application/composer-controller";
export type { ComposerTarget } from "../../application/composer-controller";

export type TimelineControls = Pick<TimelineProps,
  "viewportRef" | "onScroll" | "error" | "onRetry" | "onLoadOlder" | "unreadAfterSequence">;

/** Commands and feature renderers belong to the host. The adapter neither sends
 * messages nor replaces the host's draft, attachment, reaction or modal state. */
export interface ConversationHostBindings {
  readonly markAllRead?: ConversationViewProps["navigation"]["markAllRead"];
  readonly favorites?: ConversationViewProps["navigation"]["favorites"];
  readonly personCards?: ConversationViewProps["personCards"];
  readonly ownerId?: string;
  readonly directoryScope?: "circles" | "direct";
  readonly onDirectoryScopeChange?: (scope: "circles" | "direct") => void;
  readonly recentChannelIds?: readonly string[];
  readonly kretsrom?: boolean;
  readonly runtime: ConversationViewProps["runtime"];
  readonly theme: ConversationViewProps["theme"];
  readonly view: ConversationViewProps["view"];
  readonly pageKey?: string;
  readonly header: ReactNode;
  readonly onBack: () => void;
  readonly onQueryChange: (query: string) => void;
  readonly onSelect: (channelId: string) => void;
  readonly onCloseThread: () => void;
  /** Scope/inbox/create/discover commands remain available outside channel rows. */
  readonly navigationActions: ReactNode;
  readonly personalShortcut?: ReactNode;
  readonly navigationFooter?: ReactNode;
  /** Includes circle membership and each channel's notification controls. */
  readonly renderGroupActions?: (group: ConversationSnapshotGroup) => ReactNode;
  readonly renderGroupMore?: (group: ConversationSnapshotGroup, open: boolean) => ReactNode;
  readonly renderConversationAction?: (conversation: ConversationSnapshotGroup["conversations"][number]) => ReactNode;
  readonly contextActions?: ReactNode;
  readonly roomAction?: ReactNode;
  readonly roomMenu?: (open: boolean, close: () => void) => ReactNode;
  readonly personalSpace?: ConversationViewProps["personalSpace"];
  readonly emptyContent?: ReactNode;
  readonly onFindChannels?: () => void;
  readonly onInvitation?: () => void;
  readonly onGuide?: () => void;
  readonly message: MessagePresentation;
  readonly timeline?: TimelineControls;
  readonly renderTimeline?: ConversationViewProps["renderTimeline"];
  readonly renderChannel?: ConversationViewProps["renderChannel"];
  readonly renderDiscussion?: ConversationViewProps["renderDiscussion"];
  readonly threadTimeline?: TimelineControls & { readonly loading?: boolean; readonly hasOlder?: boolean };
  /** Must preserve accepted-send clearing, retries and attachment-only sending.
   * No bundled text-only Composer is silently substituted by this adapter. */
  readonly renderComposer: (target: ComposerTarget) => ReactNode;
  /** Dialogs, invitations, media viewers and reaction pickers remain explicit. */
  readonly overlays: ReactNode;
}

/** ThreadPane scrolls its parent+replies wrapper, not the inner timeline. Expose
 * that actual viewport to the same host read-marker and scroll-anchor policy. */
function ThreadTimeline(props: TimelineProps) {
  const inner = useRef<HTMLDivElement>(null);
  const { viewportRef, onScroll } = props;
  useLayoutEffect(() => {
    const viewport = inner.current?.parentElement;
    if (!(viewport instanceof HTMLDivElement)) return;
    const releaseRef = typeof viewportRef === "function" ? viewportRef(viewport) : undefined;
    if (viewportRef && typeof viewportRef !== "function") viewportRef.current = viewport;
    if (onScroll) viewport.addEventListener("scroll", onScroll);
    return () => {
      if (onScroll) viewport.removeEventListener("scroll", onScroll);
      if (typeof releaseRef === "function") releaseRef();
      else if (typeof viewportRef === "function") viewportRef(null);
      else if (viewportRef) viewportRef.current = null;
    };
  }, [viewportRef, onScroll]);
  return <ConversationTimeline {...props} viewportRef={inner} onScroll={undefined} />;
}

/** Pass getConversationSnapshot() after host changes, not as a store getter.
 * The only subscribed store remains the existing application's stable runtime. */
export function createConversationViewProps(snapshot: ConversationSnapshot, host: ConversationHostBindings): ConversationViewProps {
  const channelId = snapshot.selection.channelId;
  const channel = snapshot.activeChannel;
  const context = channel?.is_personal ? "Privat chatlogg" : channel?.is_direct ? channel.direct_user_id ? "Direkte" : "Gruppesamtale" : channel?.circle_id
    ? snapshot.circles.find(circle => circle.id === channel.circle_id)?.name ?? "Vennekrets"
    : channel ? "Felles" : undefined;
  const thread = snapshot.thread;
  const threadVisible = thread !== null && channelId !== null && thread.channelId === channelId;
  return {
    kretsrom: host.kretsrom, runtime: host.runtime, theme: host.theme, view: host.view, pageKey: host.pageKey, header: host.header,
    title: snapshot.title, context, emptyContent: host.emptyContent,
    personCards: host.personCards, contextActions: host.contextActions, roomMenu: host.roomMenu, roomAction: host.roomAction, onBack: host.onBack, personalSpace: host.personalSpace, isPersonal: channel?.is_personal,
    navigation: {
      markAllRead: host.markAllRead,
      hasUnread: snapshot.channels.some(channel => channel.has_unread_thread_replies ||
        (host.kretsrom ? channel.latest_incoming_root_sequence ?? channel.latest_sequence : channel.latest_sequence) > channel.last_read_sequence),
      favorites: host.favorites,
      directoryReady: snapshot.directory.ready, directoryError: snapshot.directory.error,
      onFindChannels: host.onFindChannels, onInvitation: host.onInvitation, onGuide: host.onGuide,
      ownerId: host.ownerId,
      directoryScope: host.directoryScope, onDirectoryScopeChange: host.onDirectoryScopeChange,
      recentChannelIds: host.recentChannelIds,
      groups: snapshot.groups.map(group => ({
        id: group.id, name: group.name,
        // Notification subscriptions are not a mute policy. Do not map disabled
        // notifications to the library's `muted` appearance.
        conversations: group.conversations.map(item => ({ id: item.id, name: item.name, unread: !host.kretsrom ? item.unread
          // Only messages from others light the dot; the number is what assistive technology reads out.
          : item.channel.has_unread_thread_replies || (item.channel.latest_incoming_root_sequence ?? item.channel.latest_sequence) > item.channel.last_read_sequence
            ? Math.max(1, item.unread) : 0,
          excerpt: item.channel.latest_excerpt && messageExcerpt(item.channel.latest_excerpt), directActivity: item.channel.direct_activity, hidden: item.channel.hidden,
          directGroup: !!item.channel.is_direct && !item.channel.direct_user_id,
          action: host.renderConversationAction?.(item) })),
        actions: host.renderGroupActions?.(group),
        more: host.renderGroupMore && (open => host.renderGroupMore!(group, open))
      })),
      selectedId: channelId, query: snapshot.query, onQueryChange: host.onQueryChange,
      onSelect: host.onSelect, actions: host.navigationActions, footer: host.navigationFooter, personalShortcut: host.personalShortcut
    },
    timeline: {
      ...host.message, ...host.timeline,
      channelId: snapshot.timeline.channelId, messages: snapshot.timeline.messages,
      items: snapshot.timeline.items,
      retainedDeletedRootIds: snapshot.timeline.retainedDeletedRootIds,
      loading: snapshot.timeline.loading, hasOlder: snapshot.timeline.hasOlder, error: snapshot.timeline.error, notices: snapshot.timeline.notices
    },
    renderTimeline: host.renderTimeline, renderChannel: host.renderChannel, renderDiscussion: host.renderDiscussion,
    composer: channelId !== null && snapshot.activeChannel !== null
      ? host.renderComposer({ channelId, parentMessageId: null }) : null,
    thread: threadVisible ? <ConversationImageGallery key={thread.rootMessageId}><ThreadPane title="Tråd" context={snapshot.title} closeLabel="Lukk tråden"
      onClose={host.onCloseThread}
      parent={thread.root ? <ConversationMessage message={thread.root} {...host.message} threadParent />
        : <Status>Den opphavlege meldinga er ikkje lasta.</Status>}
      composer={snapshot.activeChannel !== null ? host.renderComposer({ channelId, parentMessageId: thread.rootMessageId }) : null}>
      <ThreadTimeline {...host.message} {...host.threadTimeline}
        channelId={channelId} parentMessageId={thread.rootMessageId} messages={thread.replies} />
    </ThreadPane></ConversationImageGallery> : null,
    overlays: host.overlays
  };
}

export function ConversationHost({ snapshot, host }: { readonly snapshot: ConversationSnapshot; readonly host: ConversationHostBindings }) {
  return <ConversationView {...createConversationViewProps(snapshot, host)} />;
}
