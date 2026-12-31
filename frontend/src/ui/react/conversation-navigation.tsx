import { KretsromContext } from "./kretsrom-layout";
import { useContext, useEffect, useLayoutEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { KeyboardEvent } from "react";
import { Button, MenuItem, Status, TextField } from "@sproyt/ui/react";
import { ActionMenu } from "./action-menu";
import { Icon } from "./icons";
import { GroupFavoriteContext } from "./navigation-scope-actions";
import type { ConversationGroup, ConversationNavigationProps } from "./conversation-view";
import { conversationPreferenceKey, MAX_PINNED_CIRCLES, partitionNavigationCircles, readConversationPreferences,
  recordCircleSelection, setCircleExpanded, toggleCirclePinned, writeConversationPreferences } from "../../conversation-preferences";
import type { ConversationPreferences, ConversationPreferenceStorage } from "../../conversation-preferences";
import { emptyCircleFavorites } from "../../circle-favorites";
import { rankDirectConversations, retainDirectOrder } from "../../direct-activity";
import { DirectoryEmptyState } from "./getting-started";

const noSubscription = () => () => {};
const emptyFavoritesSnapshot = () => emptyCircleFavorites;

type NavigationProps = ConversationNavigationProps & {
  readonly ownerId?: string;
  /** Legacy navigation history; deliberately does not influence DM ranking. */
  readonly recentChannelIds?: readonly string[];
};
type Scope = "circles" | "direct";
const directGroupId = "scope:direct";

function browserStorage(): ConversationPreferenceStorage | null {
  try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; }
}

function unreadCount(groups: readonly ConversationGroup[]): number {
  return groups.reduce((total, group) => total + group.conversations.reduce((count, item) =>
    count + (typeof item.unread === "number" && Number.isFinite(item.unread) ? Math.max(0, item.unread) : 0), 0), 0);
}

function UnreadBadge({ count }: { readonly count: number }) {
  const kretsrom = useContext(KretsromContext);
  if (kretsrom && count > 0) return <span role="img" aria-label={`${count} uleste`} className="kr-unread-dot" />;
  return count > 0 ? <span className="sp-badge" aria-label={`${count} uleste`}>{count > 999 ? "999+" : count}</span> : null;
}

/** The keyed inner component prevents the previous account's choices flashing
 * or being written under a new owner during account changes. */
export function ProductConversationNavigation(props: NavigationProps) {
  return <AccountNavigation key={conversationPreferenceKey(props.ownerId) ?? "unscoped"} {...props} />;
}

function AccountNavigation(props: NavigationProps) {
  const navigation = useRef<HTMLDivElement>(null);
  const [, setRankingClock] = useState(Date.now);
  const rankingClock = Date.now();
  const [directOrder, setDirectOrder] = useState<readonly string[]>([]);
  const rankedDirects = rankDirectConversations(props.groups.filter(group => group.id === directGroupId).flatMap(group => group.conversations), rankingClock);
  const rankKey = JSON.stringify(rankedDirects.map(item => item.id));
  useLayoutEffect(() => {
    setDirectOrder(previous => {
      const next = retainDirectOrder(rankedDirects, previous).map(item => item.id);
      return JSON.stringify(previous) === JSON.stringify(next) ? previous : next;
    });
  }, [rankKey]);
  useEffect(() => {
    const timer = window.setInterval(() => setRankingClock(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const apply = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        const active = document.activeElement;
        // Do not move a pointer/keyboard target, or distract someone composing.
        const composing = active instanceof HTMLTextAreaElement ? active.value.length > 0
          : active instanceof HTMLElement && active.isContentEditable && !!active.textContent;
        if (navigation.current?.matches(":hover") || (active && navigation.current?.contains(active)) || composing) return;
        setDirectOrder(previous => JSON.stringify(previous) === rankKey ? previous : JSON.parse(rankKey) as string[]);
      }, 250);
    };
    const nav = navigation.current;
    apply();
    nav?.addEventListener("pointerleave", apply);
    document.addEventListener("focusout", apply);
    document.addEventListener("keyup", apply);
    document.addEventListener("pointerup", apply);
    return () => {
      clearTimeout(timer);
      nav?.removeEventListener("pointerleave", apply);
      document.removeEventListener("focusout", apply);
      document.removeEventListener("keyup", apply);
      document.removeEventListener("pointerup", apply);
    };
  }, [rankKey]);
  const storage = useRef(browserStorage());
  const [localPreferences, setPreferences] = useState(() => readConversationPreferences(storage.current, props.ownerId));
  const saved = useSyncExternalStore(props.favorites?.subscribe ?? noSubscription,
    props.favorites?.getSnapshot ?? emptyFavoritesSnapshot, emptyFavoritesSnapshot);
  const profileReady = !props.favorites || (saved.ownerId === props.ownerId && saved.loaded);
  const pinned = new Set(saved.ownerId === props.ownerId ? saved.ids.map(id => `circle:${id}`) : []);
  const preferences: ConversationPreferences = props.favorites ? { ...localPreferences, entries: [
    ...localPreferences.entries.map(entry => ({ ...entry, pinned: pinned.has(entry.id) })),
    ...[...pinned].filter(id => !localPreferences.entries.some(entry => entry.id === id)).map(id => ({ id, pinned: true, uses: 0 }))
  ] } : localPreferences;
  const selectedGroup = props.groups.find(group => group.conversations.some(item => item.id === props.selectedId));
  const selectedScope: Scope | undefined = selectedGroup ? selectedGroup.id === directGroupId ? "direct" : "circles" : undefined;
  const [localScope, setScope] = useState<Scope>(() => selectedScope ?? "circles");
  const scope = props.directoryScope ?? localScope;
  const [revealedGroup, setRevealedGroup] = useState<string | undefined>(() => selectedGroup?.id);
  const selection = useRef(props.selectedId);
  const id = useId();
  const searching = props.query.trim().length > 0;
  const legacyPins = props.favorites && profileReady ? localPreferences.entries.filter(entry => entry.pinned && !pinned.has(entry.id)
    && props.groups.some(group => group.id === entry.id)).map(entry => entry.id) : [];
  const directGroups = props.groups.filter(group => group.id === directGroupId);
  const hiddenCount = props.groups.filter(group => group.id !== directGroupId)
    .reduce((count, group) => count + group.conversations.filter(item => item.hidden).length, 0);
  const selectedHiddenGroup = selectedGroup?.conversations.some(item => item.id === props.selectedId && item.hidden)
    ? selectedGroup.id : undefined;
  const [hiddenOpenGroups, setHiddenOpenGroups] = useState<ReadonlySet<string>>(() => new Set(selectedHiddenGroup ? [selectedHiddenGroup] : []));
  useEffect(() => {
    if (selectedHiddenGroup) setHiddenOpenGroups(previous => new Set([...previous, selectedHiddenGroup]));
  }, [props.selectedId, selectedHiddenGroup]);
  const sharedGroups = props.groups.filter(group => group.id === "scope:shared");
  const circles = props.groups.filter(group => group.id !== directGroupId && group.id !== "scope:shared");
  const { preferred, others } = partitionNavigationCircles(circles, preferences, selectedGroup?.id);
  const foldOthers = circles.length > 7 && others.length > 0;
  const othersOpen = searching || preferences.othersExpanded;

  useEffect(() => {
    if (selection.current === props.selectedId) return;
    if (props.selectedId && !selectedGroup) return;
    selection.current = props.selectedId;
    if (selectedScope) setScope(selectedScope);
    setRevealedGroup(selectedGroup?.id);
  }, [props.selectedId, selectedScope, selectedGroup?.id]);

  useEffect(() => {
    const key = conversationPreferenceKey(props.ownerId);
    const changed = (event: StorageEvent) => {
      if (event.key === null || event.key === key) setPreferences(readConversationPreferences(storage.current, props.ownerId));
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [props.ownerId]);

  useEffect(() => {
    if (!props.favorites || !profileReady || !localPreferences.entries.some(entry => entry.pinned && pinned.has(entry.id))) return;
    const local = { ...localPreferences, entries: localPreferences.entries.map(entry => ({ ...entry, pinned: entry.pinned && !pinned.has(entry.id) })) };
    setPreferences(local);
    writeConversationPreferences(storage.current, props.ownerId, local);
  }, [props.favorites, props.ownerId, profileReady, saved.ids, localPreferences]);

  function update(next: ConversationPreferences) {
    // Retain untransferred legacy pins; server pins are never written back as
    // local import candidates, which could resurrect a removal on another device.
    const local = props.favorites ? { ...next, entries: next.entries.map(entry => ({ ...entry,
      pinned: localPreferences.entries.some(old => old.id === entry.id && old.pinned) && !pinned.has(entry.id) })) } : next;
    setPreferences(local);
    writeConversationPreferences(storage.current, props.ownerId, local);
  }

  function select(group: ConversationGroup, channelId: string) {
    if (group.id.startsWith("circle:")) update(recordCircleSelection(preferences, group.id));
    if (kretsrom && searchOpen) {
      setSearchOpen(false);
      props.onQueryChange("");
    }
    props.onSelect(channelId);
  }

  function rows(group: ConversationGroup) {
    const conversations = group.id === directGroupId
      ? retainDirectOrder(rankDirectConversations(group.conversations, rankingClock), directOrder)
      : group.conversations;
    return conversations.length ? <div className="sp-conversations">
      {conversations.map(item => <div className="sp-conversation-row" key={item.id}>
        <button type="button" className="sp-conversation" aria-current={item.id === props.selectedId ? "page" : undefined}
          aria-describedby={kretsrom && item.excerpt ? `${id}-excerpt-${item.id}` : undefined}
          onClick={() => select(group, item.id)}>
          {item.directGroup && <svg width="16" height="16" viewBox="0 0 24 24" role="img" aria-label="Gruppesamtale" className="sp-direct-group-icon"><circle cx="9" cy="8" r="3" /><path d="M3 21v-3a6 6 0 0112 0v3M16 5a3 3 0 010 6M18 15a5 5 0 013 4v2" /></svg>}
          <span className="sp-conversation-name">{kretsrom && item.name.startsWith("# ") ? <><span className="kr-hash">#</span>{item.name.slice(1)}</> : item.name}
            {/* The latest message describes the channel; it is not part of its name. */}
            {kretsrom && item.excerpt && <small className="kr-excerpt" id={`${id}-excerpt-${item.id}`} aria-hidden="true">{item.excerpt}</small>}</span><UnreadBadge count={item.unread ?? 0} />
        </button>
        {!kretsrom && item.action && <div className="sp-conversation-actions">{item.action}</div>}
      </div>)}
    </div> : <p className="sp-product-nav-empty">{group.id === directGroupId ? "Ingen direktemeldingar enno." : "Du er ikkje med i nokon kanal her enno."}</p>;
  }

  function groupSection(group: ConversationGroup) {
    const visible = { ...group, conversations: group.conversations.filter(item => !item.hidden) };
    const hidden = { ...group, conversations: group.conversations.filter(item => item.hidden) };
    const hiddenOpen = searching || hiddenOpenGroups.has(group.id);
    const preference = preferences.entries.find(entry => entry.id === group.id);
    const isCircle = group.id.startsWith("circle:");
    // A circle the reader is in, without a channel of theirs, has only its other channels to show.
    const open = searching || revealedGroup === group.id || (preference?.expanded ?? (selectedGroup?.id === group.id || (!!group.more && !group.conversations.length)));
    const panelId = `${id}-group-${encodeURIComponent(group.id)}`;
    const pinLimit = !preference?.pinned && preferences.entries.filter(entry => entry.pinned).length >= MAX_PINNED_CIRCLES;
    const saving = saved.ownerId === props.ownerId && saved.pending.includes(group.id.slice("circle:".length));
    const favorite = {
      pinned: preference?.pinned ?? false, disabled: pinLimit || !profileReady || saving,
      title: pinLimit ? `Du kan feste opptil ${MAX_PINNED_CIRCLES} kretsar` : undefined,
      toggle: () => { if (props.favorites) void props.favorites.set(group.id.slice("circle:".length), !preference?.pinned, props.ownerId); else update(toggleCirclePinned(preferences, group.id)); }
    };
    return <section className="sp-product-nav-group" key={group.id} data-conversation-group={group.id}>
      <div className="sp-product-nav-heading">
        <h2><button type="button" title={group.name} className="sp-product-nav-disclosure" aria-expanded={open} aria-controls={panelId} aria-disabled={searching || undefined}
          onClick={() => { if (searching) return; setRevealedGroup(undefined); update(setCircleExpanded(preferences, group.id, !open)); }}>
          <span className="sp-product-nav-chevron" aria-hidden="true">{open ? "⌄" : "›"}</span>
          <span className="sp-kretsrom-circle-mark" aria-hidden="true">{Array.from(group.name.trim())[0]}</span>
          <span className="sp-product-nav-name">{group.name}</span><UnreadBadge count={unreadCount([group])} />
        </button></h2>
        {isCircle && !kretsrom && <button type="button" className="sp-product-nav-pin" aria-pressed={favorite.pinned}
          aria-label={favorite.pinned ? `Løys ${group.name} frå favorittar` : `Fest ${group.name} som favoritt`}
          title={favorite.title} disabled={favorite.disabled} aria-busy={saving || undefined} onClick={favorite.toggle}>
          <span aria-hidden="true">{favorite.pinned ? "★" : "☆"}</span>
        </button>}
        {group.actions && <div className="sp-product-nav-group-actions">
          <GroupFavoriteContext.Provider value={isCircle && kretsrom ? favorite : null}>{group.actions}</GroupFavoriteContext.Provider></div>}
      </div>
      <div id={panelId} hidden={!open}>
        {(visible.conversations.length > 0 || (hidden.conversations.length === 0 && (searching || !group.more))) && rows(visible)}
        {hidden.conversations.length > 0 && <div className="sp-product-nav-others">
          <button type="button" className="sp-product-nav-disclosure" aria-expanded={hiddenOpen} aria-controls={`${panelId}-hidden`}
            aria-disabled={searching || undefined}
            onClick={() => { if (searching) return; setHiddenOpenGroups(previous => {
              const next = new Set(previous);
              if (next.has(group.id)) next.delete(group.id); else next.add(group.id);
              return next;
            }); }}>
            <span className="sp-product-nav-chevron" aria-hidden="true">{hiddenOpen ? "⌄" : ">"}</span>
            <span className="sp-product-nav-name">Skjulte kanalar ({hidden.conversations.length})</span><UnreadBadge count={unreadCount([hidden])} />
          </button>
          <div id={`${panelId}-hidden`} hidden={!hiddenOpen}>{rows(hidden)}</div>
        </div>}
        {group.more?.(open && !searching)}
      </div>
    </section>;
  }

  function tabKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next: Scope = event.key === "Home" ? "circles" : event.key === "End" ? "direct" : scope === "circles" ? "direct" : "circles";
    setScope(next);
    props.onDirectoryScopeChange?.(next);
    event.currentTarget.parentElement?.querySelector<HTMLButtonElement>(`[data-scope="${next}"]`)?.focus();
  }

  const kretsrom = useContext(KretsromContext);
  const [marking, setMarking] = useState(false);
  const [markError, setMarkError] = useState(false);
  async function markAllRead() {
    if (marking || !props.ownerId || !props.markAllRead) return;
    setMarking(true);
    setMarkError(false);
    try { await props.markAllRead(props.ownerId); }
    catch { setMarkError(true); }
    finally { setMarking(false); }
  }
  const [searchOpen, setSearchOpen] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);
  const searchField = <TextField ref={searchInput} label="Finn samtale" type="search" value={props.query}
      onChange={event => props.onQueryChange(event.currentTarget.value)} />;
  const tabs = <div className="sp-product-nav-tabs" role="tablist" aria-label="Samtalar">
    {(["circles", "direct"] as const).map(value => <button key={value} type="button" role="tab"
      id={`${id}-${value}-tab`} data-scope={value} aria-selected={scope === value} aria-controls={`${id}-${value}-panel`}
      tabIndex={scope === value ? 0 : -1} onKeyDown={tabKey} onClick={() => { setScope(value); props.onDirectoryScopeChange?.(value); }}>
      <span>{value === "circles" ? "Kretsar" : <>Direkte<span className="kr-long">meldingar</span></>}</span>
      <UnreadBadge count={unreadCount(value === "circles" ? [...sharedGroups, ...circles] : directGroups)} />
      {searching && <span className="sp-product-nav-match-count" aria-label="søkjetreff">
        {(value === "circles" ? [...sharedGroups, ...circles] : directGroups).reduce((count, group) => count + group.conversations.length, 0)}
      </span>}
    </button>)}
  </div>;
  const markStatus = markError && <Status tone="error">Klarte ikkje å markere som lese. Prøv igjen.</Status>;
  const canMarkRead = !!props.ownerId && !!props.markAllRead && props.directoryReady !== false && (props.hasUnread || marking);
  const canFind = !!props.onFindChannels && !(scope === "circles" && props.directoryReady !== false && !searching && sharedGroups.length + circles.length === 0);
  const directory = <div className="sp-product-navigation">
    {kretsrom && <><div className="kr-directory-heading">
      <span>{scope === "circles" ? "Vennekretsar" : "Direktemeldingar"}</span>
      {marking && <span role="status" className="kr-marking">Markerer som lese …</span>}
      <ActionMenu label="Fleire samtaleval">{close => <>
        {props.ownerId && props.markAllRead && <MenuItem icon={<Icon name="check-check" />} disabled={!canMarkRead || marking}
          onClick={() => { close(); void markAllRead(); }}>Marker alt som lese</MenuItem>}
        {canFind && <MenuItem icon={<Icon name="compass" />} onClick={() => { close(); props.onFindChannels!(); }}>Finn kretsar og kanalar</MenuItem>}
        {props.onInvitation && <MenuItem icon={<Icon name="key" />} onClick={() => { close(); props.onInvitation!(); }}>Bruk ein invitasjon</MenuItem>}
        {props.onGuide && <MenuItem icon={<Icon name="circle-help" />} onClick={() => { close(); props.onGuide!(); }}>Kom i gang</MenuItem>}
        {props.footer && <><hr className="sp-menu-rule" />{props.footer}</>}
      </>}</ActionMenu>
    </div>{markStatus}</>}
    {!kretsrom && canMarkRead && <div className="sp-mark-all-read">
        <Button variant="quiet" disabled={marking} onClick={() => void markAllRead()}
          title="Marker meldingar i alle kanalar, direktemeldingar og trådar som lesne">
          {marking ? "Markerer som lese …" : "Marker alt som lese"}
        </Button>
        {markStatus}
      </div>}
    {!kretsrom && searchField}
    {!kretsrom && tabs}
    <div role="tabpanel" id={`${id}-circles-panel`} aria-labelledby={`${id}-circles-tab`} hidden={scope !== "circles"}>
      {saved.ownerId === props.ownerId && saved.error && <Status tone="error">{saved.error} <button type="button" onClick={() => props.favorites?.retry(props.ownerId)}>Prøv favorittane på nytt</button></Status>}
      {legacyPins.length > 0 && <details className="sp-product-nav-legacy-pins"><summary>Tidlegare lokale favorittar</summary>
        <p>Desse vart berre lagra i denne nettlesaren. Du kan overføre dei til kontoen din.</p>
        <Button variant="quiet" disabled={saved.pending.length > 0} onClick={() => {
          if (props.ownerId) void props.favorites?.transfer(props.ownerId, legacyPins.map(id => id.slice("circle:".length)));
        }}>Overfør lokale favorittar</Button>
      </details>}
      {props.directoryReady === false ? <Status>{props.directoryError || "Hentar samtalane dine …"}</Status> : <>
      {props.directoryError && <Status tone="error">{props.directoryError}</Status>}
      {sharedGroups.map(groupSection)}
      {(foldOthers ? preferred : circles).map(groupSection)}
      {foldOthers && <div className="sp-product-nav-others">
        <button type="button" className="sp-product-nav-disclosure" aria-expanded={othersOpen} aria-controls={`${id}-others`} aria-disabled={searching || undefined}
          onClick={() => { if (!searching) update({ ...preferences, othersExpanded: !othersOpen }); }}>
          <span className="sp-product-nav-chevron" aria-hidden="true">{othersOpen ? "⌄" : "›"}</span>
          <span className="sp-product-nav-name">Andre kretsar ({others.length})</span><UnreadBadge count={unreadCount(others)} />
        </button>
        <div id={`${id}-others`} hidden={!othersOpen}>{others.map(groupSection)}</div>
      </div>}
      {sharedGroups.length + circles.length === 0 && hiddenCount === 0 && <DirectoryEmptyState scope="circles" searching={searching} onFindChannels={props.onFindChannels} onInvitation={props.onInvitation}
        onGuide={kretsrom ? props.onGuide : undefined} />}
      {sharedGroups.length + circles.length > 0 && hiddenCount === 0 && !searching && [...sharedGroups, ...circles].every(group => !group.conversations.length)
        && ![...sharedGroups, ...circles].some(group => group.more)
        && <p className="sp-product-nav-empty">Du er ikkje med i nokon kanal enno. Opne menyen ved ein krets for å finne eller opprette ein kanal.</p>}
      </>}
    </div>
    <div role="tabpanel" id={`${id}-direct-panel`} aria-labelledby={`${id}-direct-tab`} hidden={scope !== "direct"}>
      {props.directoryReady === false ? <Status>{props.directoryError || "Hentar samtalane dine …"}</Status> : <>
      <div className="sp-product-nav-direct-actions">{props.actions}</div>
      {directGroups.map(group => <section key={group.id} data-conversation-group={group.id} aria-label="Direktemeldingar">
        {group.actions}{rows(group)}
      </section>)}
      {directGroups.length === 0 && <DirectoryEmptyState scope="direct" searching={searching} />}
      </>}
    </div>
    {!kretsrom && <>
      {props.onGuide && <Button variant="quiet" className="sp-product-nav-guide" onClick={props.onGuide}>Kom i gang</Button>}
      {canFind && <Button variant="quiet" className="sp-product-nav-guide" onClick={props.onFindChannels}>Finn kretsar og kanalar</Button>}
      {props.footer && <div className="sp-product-nav-footer">{props.footer}</div>}
    </>}
  </div>;
  return <div ref={navigation} className="sp-product-nav-layout">
    {kretsrom && <div className="kr-directory-controls">
      <div className="kr-directory-switcher">
        {tabs}
        <button className="kr-directory-search" type="button" aria-label="Søk i samtalar" title="Søk i samtalar"
          aria-expanded={searchOpen} aria-controls={`${id}-search`} onClick={() => {
            if (searchOpen) props.onQueryChange("");
            else props.onDirectoryScopeChange?.(scope);
            setSearchOpen(!searchOpen);
          }}>
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="10" cy="10" r="6" /><path d="m15 15 6 6" />
          </svg>
        </button>
      </div>
      <div id={`${id}-search`} hidden={!searchOpen}>{searchField}</div>
    </div>}
    {directory}
    {props.personalShortcut && <div className="sp-product-nav-shortcut">{props.personalShortcut}</div>}
  </div>;
}
