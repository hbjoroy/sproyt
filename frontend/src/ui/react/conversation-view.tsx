import { exactTime, longDate } from "../../event-time";
import { KretsromContext, KretsromLayout } from "./kretsrom-layout";
import { Fragment, useContext, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, Ref } from "react";
import { AppShell, Button, ConversationList, KretsromMessage, Message, Status, TextField, Theme } from "@sproyt/ui/react";
import type { Conversation, ThemeMode } from "@sproyt/ui/react";
import type { ApplicationRuntime } from "../../application/runtime";
import type { ConversationTimelineItem } from "../../application/conversation-snapshot";
import type { ChatMessage } from "../../types";
import { ProductConversationNavigation } from "./conversation-navigation";
import { WorkspacePageOutlet, WorkspacePageProvider } from "./workspace-page";
import { ConversationImageGallery } from "./conversation-image-gallery";
import { ProfileAvatar } from "./profile-avatar";
import { isMessageContinuation } from "../../message-continuation";
import { PersonCardButton, PersonCards, type PersonCardScope } from "./person-card";
import { PanelResizers } from "./panel-resizers";
import { PersonalSpacePanes } from "./personal-space";
import type { PersonalSpaceLayout } from "./personal-space";

/** IDs belong to the application. Two circles may have the same display name. */
export interface ConversationGroup {
  readonly id: string;
  readonly name: string;
  readonly conversations: readonly (Omit<Conversation, "group"> & { readonly action?: ReactNode; readonly directActivity?: import("../../types").DirectActivity | null; readonly excerpt?: string | null; readonly directGroup?: boolean; readonly hidden?: boolean })[];
  readonly actions?: ReactNode;
  /** What the group holds beyond the conversations listed. It reads nothing until the group is open. */
  readonly more?: (open: boolean) => ReactNode;
}

export interface ConversationNavigationProps {
  readonly hasUnread?: boolean;
  readonly markAllRead?: (owner: string) => Promise<void>;
  readonly favorites?: import("../../circle-favorites").CircleFavorites;
  readonly ownerId?: string;
  readonly directoryScope?: "circles" | "direct";
  readonly onDirectoryScopeChange?: (scope: "circles" | "direct") => void;
  readonly recentChannelIds?: readonly string[];
  readonly groups: readonly ConversationGroup[];
  readonly selectedId: string | null;
  readonly directoryReady?: boolean;
  readonly directoryError?: string;
  readonly onFindChannels?: () => void;
  readonly onInvitation?: () => void;
  readonly onGuide?: () => void;
  readonly query: string;
  readonly onQueryChange: (query: string) => void;
  readonly onSelect: (id: string) => void;
  readonly personalShortcut?: ReactNode;
  readonly actions?: ReactNode;
  readonly footer?: ReactNode;
}

/** Filtering, labels, membership and notification policy remain host-owned. */
export function ConversationNavigation(props: ConversationNavigationProps) {
  return <ProductConversationNavigation {...props} />;
}

export interface TimelineProps {
  readonly id?: string;
  readonly hidden?: boolean;
  readonly channelId: string | null;
  readonly parentMessageId?: string | null;
  readonly messages: readonly ChatMessage[];
  /** Deleted roots survive only as navigation to an existing thread. */
  readonly retainedDeletedRootIds?: readonly string[];
  /** Ordered host timeline. Keep system notices at their original position. */
  readonly items?: readonly ConversationTimelineItem[];
  readonly loading?: boolean;
  readonly error?: string;
  readonly onRetry?: () => void;
  readonly hasOlder?: boolean;
  readonly onLoadOlder?: () => void;
  readonly unreadAfterSequence?: number;
  /** Host keeps scroll/read policy, including media resize and older-page anchoring. */
  readonly viewportRef?: Ref<HTMLDivElement>;
  readonly onScroll?: () => void;
  readonly notices?: readonly string[];
  /** Search results keep server order and can include both roots and replies. */
  readonly matches?: Readonly<{ label: string; onOpen: (message: ChatMessage, anchor: HTMLElement) => void }>;
  readonly formatTime: (sentAt: string) => string;
  readonly formatAuthor?: (message: ChatMessage) => string;
  /** Marks the first 50 members in the conversation. */
  readonly hasPersonCard?: (message: ChatMessage) => boolean;
  readonly earlyAdopter?: (message: ChatMessage) => boolean;
  readonly renderAuthorStatus?: (message: ChatMessage) => ReactNode;
  /** Render safe React-owned message content. */
  readonly renderContent: (message: ChatMessage) => ReactNode;
  /** Permission checks, replies, reaction counts, edit and delete stay with the host. */
  readonly renderActions?: (message: ChatMessage, context?: { readonly threadParent: boolean }) => ReactNode;
  /** Reaction badges and feedback below the message body; mutations stay host-owned. */
  readonly renderReactions?: (message: ChatMessage) => ReactNode;
  /** A compact link below a root message, when a thread exists. */
  readonly renderThreadSummary?: (message: ChatMessage) => ReactNode;
  readonly messageStatus?: (message: ChatMessage) => string | undefined;
  /** Returns a close function. `done` is called when a reaction has been chosen. */
  readonly onReactionRequest?: (message: ChatMessage, anchor: HTMLElement, done?: () => void) => (() => void) | void;
}

export function messagesForTimeline(props: Pick<TimelineProps, "messages" | "channelId" | "parentMessageId" | "retainedDeletedRootIds">): ChatMessage[] {
  const parentId = props.parentMessageId ?? null;
  return props.messages.filter(message => message.channel_id === props.channelId
    && message.parent_message_id === parentId
    && (!message.deleted_at || (!parentId && props.retainedDeletedRootIds?.includes(message.id))))
    .sort((a, b) => a.sequence - b.sequence);
}

function kretsromDayLabel(sentAt: string) {
  const date = new Date(sentAt);
  const today = new Date();
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  const relative = date.toDateString() === today.toDateString() ? "I dag"
    : date.toDateString() === yesterday.toDateString() ? "I går" : "";
  const label = longDate(sentAt, today);
  return relative ? `${relative} · ${label}` : label;
}

export function ConversationTimeline(props: TimelineProps) {
  const matches = props.matches;
  const messages = matches
    ? props.messages.filter(message => message.channel_id === props.channelId && !message.deleted_at)
    : messagesForTimeline(props);
  const entries: readonly ConversationTimelineItem[] = props.items ?? [
    ...(props.notices ?? []).map(text => ({ type: "system" as const, text })),
    ...messages.map(message => ({ type: "message" as const, message }))
  ];
  const visibleIds = new Set(messages.map(message => message.id));
  const kretsrom = useContext(KretsromContext);
  const visibleEntries = entries.filter(item => item.type === "system"
    || visibleIds.has(item.message.id));
  const loadOlder = props.hasOlder && !props.error && props.onLoadOlder && <Button busy={props.loading}
    disabled={props.loading} onClick={props.onLoadOlder}>{matches ? "Last eldre treff" : "Last eldre meldingar"}</Button>;
  const timeline = <div className="sp-timeline" id={props.id} hidden={props.hidden} ref={props.viewportRef} onScroll={props.onScroll}
    aria-label={matches?.label ?? (props.parentMessageId ? "Svar i tråden" : "Meldingar")} aria-busy={props.loading || undefined}>
    {!matches && loadOlder}
    {props.error && <Status tone="error">{props.error}{props.onRetry && <Button onClick={props.onRetry}>Prøv igjen</Button>}</Status>}
    {props.loading && <Status>{matches ? "Lastar emnetreff …" : "Lastar meldingar …"}</Status>}
    {!props.loading && !props.error && !props.hasOlder && visibleEntries.length === 0 && <Status>{matches ? "Ingen meldingar med dette emnet." : "Ingen meldingar enno."}</Status>}
    {!kretsrom && !matches && !props.loading && !props.error && !props.hasOlder && messages.length > 0 && props.onLoadOlder && <Status>Starten på samtalen</Status>}
    {visibleEntries.map((item, index) => item.type === "system"
      ? <Status key={`notice-${index}`}>{item.text}</Status>
      : <Fragment key={item.message.id}><ConversationMessage message={item.message} {...props}
          continuation={isMessageContinuation(visibleEntries[index - 1], item.message, { unreadAfterSequence: props.unreadAfterSequence, searchResults: Boolean(matches) })}
          unreadBoundary={props.unreadAfterSequence !== undefined && item.message.sequence > props.unreadAfterSequence
            && !visibleEntries.slice(0, index).some(entry => entry.type === "message" && entry.message.sequence > props.unreadAfterSequence!)}
          dateLabel={index === 0 || (() => {
            const previous = visibleEntries.slice(0, index).reverse().find(entry => entry.type === "message");
            return previous?.type !== "message" || new Date(previous.message.sent_at).toLocaleDateString(["nn-NO", "nb-NO"])
              !== new Date(item.message.sent_at).toLocaleDateString(["nn-NO", "nb-NO"]);
          })() ? new Date(item.message.sent_at).toLocaleDateString(["nn-NO", "nb-NO"], { day: "numeric", month: "long", year: "numeric" }) : undefined} />
          {matches && <Button className="sp-topic-open-message" variant="quiet" data-topic-open={item.message.id}
            onClick={event => matches.onOpen(item.message, event.currentTarget)}>
            {item.message.parent_message_id ? "Opne i tråden" : "Opne i samtalen"}
          </Button>}
        </Fragment>)}
    {matches && loadOlder}
  </div>;
  if (props.parentMessageId) return timeline;
  const oldest = props.messages.reduce<number | undefined>((first, message) =>
    first === undefined || message.sequence < first ? message.sequence : first, undefined);
  return <ConversationImageGallery key={props.channelId} oldest={oldest} loading={props.loading} hasOlder={props.hasOlder}
    error={props.error} onLoadOlder={props.onLoadOlder}>{timeline}</ConversationImageGallery>;
}

export type MessagePresentation = Pick<TimelineProps, "formatTime" | "formatAuthor" | "hasPersonCard" | "earlyAdopter" | "renderAuthorStatus" | "renderContent" | "renderActions" | "renderReactions" | "renderThreadSummary" | "messageStatus" | "onReactionRequest">;

export function formatMessageDateTime(sentAt: string): string {
  return exactTime(sentAt);
}

/** The thread parent uses the same safe rendering and permission policy as replies. */
export function ConversationMessage(props: MessagePresentation & { readonly message: ChatMessage; readonly threadParent?: boolean; readonly continuation?: boolean; readonly dateLabel?: string; readonly unreadBoundary?: boolean }) {
  const kretsrom = useContext(KretsromContext);
  const Row = kretsrom ? KretsromMessage : Message;
  const message = props.message;
  const wrapper = useRef<HTMLDivElement>(null);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const currentMessage = useRef(message);
  currentMessage.current = message;
  const reactionRequest = useRef(props.onReactionRequest);
  reactionRequest.current = props.onReactionRequest;
  const showMobileMenu = kretsrom && !message.deleted_at && Boolean(props.renderActions);
  useEffect(() => {
    const row = wrapper.current;
    const trigger = menuTrigger.current;
    if (!showMobileMenu || !row || !trigger) return;
    const interactive = "button,a,input,textarea,select,summary,[role=button],[contenteditable=true],video,audio";
    let timer: number | undefined;
    let startX = 0, startY = 0;
    let held = false;
    const cancel = () => window.clearTimeout(timer);
    const down = (event: PointerEvent) => {
      cancel();
      held = false;
      const target = event.target;
      if (!trigger.getClientRects().length || event.pointerType === "mouse" || !event.isPrimary ||
          !(target instanceof Element) || !target.closest(".kr-body") ||
          (target.closest(interactive) && !target.closest(".sp-media-open"))) return;
      startX = event.clientX;
      startY = event.clientY;
      timer = window.setTimeout(() => {
        held = true;
        setActionsOpen(true);
      }, 500);
    };
    const move = (event: PointerEvent) => {
      if (Math.hypot(event.clientX - startX, event.clientY - startY) > 10) cancel();
    };
    const click = (event: MouseEvent) => {
      if (held) {
        held = false;
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const target = event.target;
      if (trigger.getClientRects().length && target instanceof Element && target.closest(".kr-body") &&
          !target.closest(interactive) && !window.getSelection()?.toString()) setActionsOpen(open => !open);
    };
    const context = (event: MouseEvent) => {
      if (trigger.getClientRects().length && event.target instanceof Element &&
          event.target.closest(".sp-media-open")) event.preventDefault();
    };
    row.addEventListener("pointerdown", down);
    row.addEventListener("pointermove", move);
    row.addEventListener("pointerup", cancel);
    row.addEventListener("pointercancel", cancel);
    row.addEventListener("pointerleave", cancel);
    row.addEventListener("click", click, true);
    row.addEventListener("contextmenu", context);
    return () => {
      cancel();
      row.removeEventListener("pointerdown", down);
      row.removeEventListener("pointermove", move);
      row.removeEventListener("pointerup", cancel);
      row.removeEventListener("pointercancel", cancel);
      row.removeEventListener("pointerleave", cancel);
      row.removeEventListener("click", click, true);
      row.removeEventListener("contextmenu", context);
    };
  }, [showMobileMenu, props.continuation]);
  // On a phone, one press shows both the reactions and the other actions.
  useEffect(() => {
    const trigger = menuTrigger.current;
    if (!actionsOpen || !trigger?.getClientRects().length) return;
    // The last message sits right above the writing field, which would cover its new actions.
    wrapper.current?.scrollIntoView({ block: "nearest" });
    return reactionRequest.current?.(currentMessage.current, trigger, () => setActionsOpen(false));
  }, [actionsOpen]);
  useEffect(() => {
    if (!actionsOpen) return;
    // Folding the actions away moves everything below them. Wait until the press has landed,
    // or the finger misses what it was on. A press on plain text may never become a click.
    let timer: number | undefined;
    const outside = (event: Event) => {
      if (!(event.target instanceof Element) || event.target.closest("dialog") || wrapper.current?.contains(event.target)) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setActionsOpen(false), event.type === "click" ? 0 : 400);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) {
        setActionsOpen(false);
        menuTrigger.current?.focus();
      }
    };
    document.addEventListener("pointerup", outside, true);
    document.addEventListener("click", outside, true);
    document.addEventListener("keydown", escape);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("pointerup", outside, true);
      document.removeEventListener("click", outside, true);
      document.removeEventListener("keydown", escape);
    };
  }, [actionsOpen]);
  const fullTimestamp = formatMessageDateTime(message.sent_at);
  const accessibilityId = useId();
  const timestampTooltipId = `message-time-${accessibilityId}`;
  const earlyAdopter = props.earlyAdopter?.(message) ?? false;
  const earlyAdopterTooltipId = `early-adopter-${accessibilityId}`;
  const deliveryStatus = props.messageStatus?.(message);
  const visibleStatus = deliveryStatus === "Sendt" ? undefined : deliveryStatus?.replace(/^Sendt · /, "");
  useEffect(() => {
    const time = wrapper.current?.querySelector("time");
    if (time) {
      time.title = fullTimestamp;
      time.tabIndex = 0;
      time.setAttribute("role", "button");
      time.setAttribute("aria-label", `Sendt ${fullTimestamp}. Trykk for å vise eller skjule tidspunktet.`);
      time.setAttribute("aria-describedby", timestampTooltipId);
      time.setAttribute("aria-expanded", String(wrapper.current?.dataset.timeOpen === "true"));
      // The timestamp owns its action; the message body keeps native selection.
      const keepTimestampGesture = (event: Event) => event.stopPropagation();
      let ignoreClickAfterTouch = false;
      let openedFromTouch = false;
      const toggleTimestamp = () => {
        const owner = wrapper.current;
        if (!owner) return;
        const open = owner.dataset.timeOpen !== "true";
        if (open) owner.dataset.timeOpen = "true";
        else {
          delete owner.dataset.timeOpen;
          time.blur();
          openedFromTouch = false;
        }
        time.setAttribute("aria-expanded", String(open));
      };
      const toggleTimestampFromTouch = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        ignoreClickAfterTouch = true;
        openedFromTouch = true;
        time.focus({ preventScroll: true });
        toggleTimestamp();
      };
      const toggleTimestampFromClick = () => {
        if (ignoreClickAfterTouch) {
          ignoreClickAfterTouch = false;
          return;
        }
        openedFromTouch = false;
        toggleTimestamp();
      };
      const toggleTimestampFromKeyboard = (event: Event) => {
        if (!(event instanceof KeyboardEvent) || (event.key !== "Enter" && event.key !== " ")) return;
        event.preventDefault();
        openedFromTouch = false;
        toggleTimestamp();
      };
      const closeTimestamp = () => {
        if (wrapper.current) delete wrapper.current.dataset.timeOpen;
        time.setAttribute("aria-expanded", "false");
      };
      const closeTimestampAfterFocus = () => {
        if (!openedFromTouch) closeTimestamp();
      };
      const closeTimestampFromOutside = (event: Event) => {
        if (event.target instanceof Node && time.contains(event.target)) return;
        openedFromTouch = false;
        closeTimestamp();
      };
      time.addEventListener("pointerdown", keepTimestampGesture);
      time.addEventListener("touchend", toggleTimestampFromTouch);
      time.addEventListener("click", toggleTimestampFromClick);
      time.addEventListener("keydown", toggleTimestampFromKeyboard);
      time.addEventListener("blur", closeTimestampAfterFocus);
      document.addEventListener("pointerdown", closeTimestampFromOutside, true);
      return () => {
        time.removeEventListener("pointerdown", keepTimestampGesture);
        time.removeEventListener("touchend", toggleTimestampFromTouch);
        time.removeEventListener("click", toggleTimestampFromClick);
        time.removeEventListener("keydown", toggleTimestampFromKeyboard);
        time.removeEventListener("blur", closeTimestampAfterFocus);
        document.removeEventListener("pointerdown", closeTimestampFromOutside, true);
      };
    }
  }, [fullTimestamp, timestampTooltipId, props.continuation]);
  useEffect(() => {
    const author = wrapper.current?.querySelector(".sp-message-early-adopter");
    if (!(author instanceof HTMLElement)) return;
    if (!earlyAdopter) return;
    author.setAttribute("aria-describedby", earlyAdopterTooltipId);
    author.setAttribute("aria-expanded", "false");
    const stopGesture = (event: Event) => event.stopPropagation();
    const toggle = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault(); event.stopPropagation();
      const owner = wrapper.current;
      if (!owner) return;
      const open = owner.dataset.earlyAdopterOpen !== "true";
      if (open) owner.dataset.earlyAdopterOpen = "true";
      else delete owner.dataset.earlyAdopterOpen;
      author.setAttribute("aria-expanded", String(open));
    };
    const close = (event: Event) => {
      if (event.target instanceof Node && author.contains(event.target)) return;
      if (wrapper.current) delete wrapper.current.dataset.earlyAdopterOpen;
      author.setAttribute("aria-expanded", "false");
    };
    author.addEventListener("pointerdown", stopGesture);
    author.addEventListener("click", toggle);
    author.addEventListener("keydown", toggle);
    document.addEventListener("pointerdown", close, true);
    return () => {
      author.removeEventListener("pointerdown", stopGesture);
      author.removeEventListener("click", toggle);
      author.removeEventListener("keydown", toggle);
      document.removeEventListener("pointerdown", close, true);
    };
  }, [earlyAdopter, earlyAdopterTooltipId, message.sender_display_name, props.formatAuthor, props.continuation]);
  const author = props.formatAuthor?.(message) ?? message.sender_display_name;
  const boundary = (props.dateLabel || props.unreadBoundary) && <div className="sp-reading-boundary">
    {props.dateLabel && <div className="sp-date sp-kicker">{kretsrom ? kretsromDayLabel(message.sent_at) : props.dateLabel}</div>}
    {props.unreadBoundary && <div className="sp-unread-boundary" role="separator" aria-label={kretsrom ? "Nytt sidan sist" : "Uleste meldingar"}>{kretsrom ? "Nytt sidan sist" : "Uleste meldingar"}</div>}
  </div>;
  if (message.deleted_at && !props.threadParent) return <>
    {boundary}
    <div className="sp-thread-deleted-root" data-message-id={message.id} data-message-sequence={message.sequence}>
      <span>Meldinga er sletta.</span>
      {props.renderThreadSummary?.(message) ?? props.renderActions?.(message, { threadParent: false })}
    </div>
  </>;
  return <>{boundary}
    <div ref={wrapper} data-mobile-actions={showMobileMenu ? (actionsOpen ? "open" : "closed") : undefined} data-avatar-tone={kretsrom ? (message.sender_id.charCodeAt(message.sender_id.length - 1) % 4) : undefined} data-message-id={message.id} data-message-sequence={message.sequence} data-date-start={props.dateLabel ? "true" : undefined}>
    <Row author={author} continuation={props.continuation} avatar={props.hasPersonCard?.(message) ? <ProfileAvatar person={message.sender_id} fallback={Array.from(message.sender_display_name.trim())[0]} /> : Array.from(message.sender_display_name.trim())[0]} authorContent={<>
        {!kretsrom && props.hasPersonCard?.(message) && <ProfileAvatar person={message.sender_id} />}
        <strong>{props.hasPersonCard?.(message)
          ? <PersonCardButton className="sp-person-card-name" id={message.sender_id} name={message.sender_display_name}>{author}</PersonCardButton>
          : author}</strong>
        {kretsrom && props.renderAuthorStatus?.(message)}
        {earlyAdopter && <button type="button" className="sp-message-early-adopter"
          aria-label="Blant dei første 50 på Sprøyt" title="Blant dei første 50 på Sprøyt">✨</button>}
        {!kretsrom && props.renderAuthorStatus?.(message)}
      </>} headerActions={showMobileMenu && <button ref={menuTrigger} className="kr-mobile-menu-trigger" type="button"
          aria-label="Vis meldingshandlingar" aria-expanded={actionsOpen}
          onClick={() => setActionsOpen(open => !open)}>⋯</button>} dateTime={message.sent_at}
        time={props.formatTime(message.sent_at)}
        status={message.deleted_at ? "Sletta" : visibleStatus ?? (message.edited_at ? "Redigert" : undefined)}
        actions={props.renderActions?.(message, { threadParent: Boolean(props.threadParent) })}
        reactions={props.renderReactions?.(message)}>
        {message.deleted_at ? <p>Meldinga er sletta.</p> : props.renderContent(message)}
        {!props.threadParent && props.renderThreadSummary?.(message)}
    </Row>
    <span id={timestampTooltipId} className="sp-message-time-tooltip" role="tooltip">{fullTimestamp}</span>
    {earlyAdopter && <span id={earlyAdopterTooltipId} className="sp-early-adopter-tooltip" role="tooltip">Blant dei første 50 på Sprøyt</span>}
  </div></>;
}

export interface ConversationViewProps {
  readonly kretsrom?: boolean;
  readonly runtime: Pick<ApplicationRuntime, "getSnapshot" | "subscribe">;
  readonly theme: ThemeMode;
  readonly view: "list" | "detail";
  readonly header: ReactNode;
  readonly navigation: ConversationNavigationProps;
  readonly title: string;
  readonly context?: string;
  readonly contextActions?: ReactNode;
  /** Kretsrom gathers the actions under the name; the menu keeps its dialogs mounted while closed. */
  /** One choice about the conversation that stays in sight beside its name. */
  readonly roomAction?: ReactNode;
  readonly roomMenu?: (open: boolean, close: () => void) => ReactNode;
  readonly personCards?: PersonCardScope;
  readonly personalSpace?: PersonalSpaceLayout;
  readonly isPersonal?: boolean;
  readonly onBack: () => void;
  readonly timeline: TimelineProps;
  readonly renderTimeline?: (timeline: TimelineProps) => ReactNode;
  readonly renderChannel?: (chat: ReactNode, timeline: TimelineProps, composer: ReactNode) => ReactNode;
  readonly renderDiscussion?: (discussion: ReactNode) => ReactNode;
  /** Host-owned composer adapter preserves drafts and attachment-only sending. */
  readonly composer: ReactNode;
  /** Supply a ThreadPane; the channel stays mounted underneath on narrow views. */
  readonly thread?: ReactNode;
  readonly overlays?: ReactNode;
  readonly emptyContent?: ReactNode;
  readonly pageKey?: string;
}

export function ConversationView(props: ConversationViewProps) {
  const snapshot = useSyncExternalStore(props.runtime.subscribe, props.runtime.getSnapshot, props.runtime.getSnapshot);
  // A channel/account boundary can replace this node. Observers and portal
  // targets must follow that replacement rather than retaining a detached pane.
  const [discussion, setDiscussion] = useState<HTMLDivElement | null>(null);
  const timeline = props.renderTimeline?.(props.timeline) ?? <ConversationTimeline {...props.timeline} />;
  const content = <div ref={setDiscussion} className="sp-discussion" data-thread-open={props.thread ? "true" : "false"}
        hidden={!!props.pageKey} inert={!!props.pageKey} aria-hidden={props.pageKey ? true : undefined}>
        <section className="sp-channel-pane" aria-label={props.title}>
          {!props.kretsrom && !props.emptyContent && <header className="sp-context">
            <Button className="sp-only-compact" onClick={props.onBack}>← Samtalar</Button>
            <div className="sp-conversation-title">{props.context && <p className="sp-kicker">{props.context}</p>}<h1 className="sp-heading">{props.title}</h1></div>
            <div className="sp-conversation-toolbar">{props.contextActions}</div>
          </header>}
          <PersonalSpacePanes space={props.personalSpace} active={Boolean(props.personalSpace && props.isPersonal)}
            chat={props.emptyContent == null && (props.renderChannel?.(timeline, props.timeline, props.composer) ?? <>{timeline}{props.composer}</>)} />
          {props.emptyContent}
        </section>
        {props.thread}
      </div>;
  const masthead = <>{props.header}<span className="sp-sr" role="status" aria-atomic="true">{snapshot.connection.status}</span></>;
  const directory = <ConversationNavigation {...props.navigation} />;
  const view = props.pageKey ? "detail" : props.view;
  const room = <><WorkspacePageOutlet />{props.renderDiscussion?.(content) ?? content}</>;
  return <Theme mode={props.theme} accent="citron" design={props.kretsrom ? "kretsrom" : "editorial"} style={{ height: "100%", minHeight: 0 }}>
    <PersonCards scope={props.personCards}><WorkspacePageProvider pageKey={props.pageKey}>
    {props.kretsrom ? <KretsromLayout view={view} masthead={masthead} directory={directory}
      roomId={props.timeline.channelId} title={props.title} context={props.context} menu={props.roomMenu} action={props.roomAction}
      showRoom={!props.emptyContent && !props.pageKey} backLabel={props.navigation.directoryScope === "direct" ? "Tilbake til direktemeldingane" : "Tilbake til kretsane"}
      onBack={props.onBack}>{room}<PanelResizers discussion={discussion} threadOpen={Boolean(props.thread) && !props.pageKey} /></KretsromLayout>
      : <AppShell view={view} navigationLabel="Samtalar" navigation={directory} header={masthead}>
        {room}<PanelResizers discussion={discussion} threadOpen={Boolean(props.thread) && !props.pageKey} />
      </AppShell>}
    {props.overlays}
    </WorkspacePageProvider></PersonCards>
  </Theme>;
}
