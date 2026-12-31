import { DestinationNavigation, DestinationPage, WideDestination } from "./workspace-page";
import { Button, Form, Row, Status, TextField } from "@sproyt/ui/react";
import { useEffect, useLayoutEffect, useId, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import { managementParent, type ManagementTarget } from "../../application/management-target";
import { PreviewProfile, PreviewSettingsPage, type PreviewSettingsHost } from "./preview-settings";
import { PreviewCommunity, type CommunityHost, type ChannelNotifications } from "./preview-community";
import { PreviewAdvanced } from "./preview-advanced";
import { isWriting } from "./writing-focus";
import type { AdvancedHost } from "../../application/advanced-host";
import type { CircleChatAgentApi } from "../../chat-agents";
import { CircleChatAgentsDialog } from "./circle-chat-agents";
import { AgentMemoryDialog } from "./agent-memory";
import type { AppUpdate, UpdatePosition } from "../../app-update";
import { AppUpdateAction } from "./app-update-action";
import { AgentSettingsDrafts } from "./agent-settings-drafts";
import { GettingStarted } from "./getting-started";
import { ThreadDirectory } from "./thread-directory";
import type { ThreadPreviewApi } from "../../thread-previews";
import { CirclePage } from "./circle-page";
import { CircleProcesses } from "./circle-processes";
import { CircleEmojisPage } from "./circle-emojis-page";
import { Icon, type IconName } from "./icons";

export type { ManagementTarget } from "../../application/management-target";
type SettingsRow = { label: string; detail: string; target: ManagementTarget; aliases?: string; icon?: IconName };
const circlesLabel = "Kretsar og kanalar";
const directory: ManagementTarget = { kind: "community", destination: { kind: "circles" } };
const administrator = (role: string) => role === "owner" || role === "moderator";
const roleName = (role: string) => role === "owner" ? "Eigar" : role === "moderator" ? "Moderator" : "Medlem";
// Process projections can include work whose source and task channels differ.
// Fence every circle membership, rather than only a row's displayed channel.
const processMembershipScope = (snapshot: ConversationSnapshot, circleId: string) => JSON.stringify(
  snapshot.channels.filter(channel => channel.circle_id === circleId)
    .map(channel => [channel.id, channel.role]).sort((a, b) => a[0]!.localeCompare(b[0]!)));

/** A single controlled destination, with a local fallback for standalone previews.
 * Opening this directory creates no invitation, credential or process. */
export function PreviewManagement({ snapshot, capabilities, settings, community, advanced, chatAgents, appUpdate, captureUpdatePosition, target, onNavigate, onBack, onSelectChannel, onRetryDirectory, appearanceContent, appearanceSummary, helpContent, hideTrigger = false, focusMemberAction = false, channelNotificationsFor, setChannelNotifications, threadPreviews, onRetryThreadSummaries, onOpenThread }: {
  snapshot: ConversationSnapshot;
  capabilities: { agent: boolean; heart: boolean };
  settings: PreviewSettingsHost;
  community: CommunityHost;
  advanced: AdvancedHost;
  chatAgents: CircleChatAgentApi;
  appUpdate: AppUpdate;
  captureUpdatePosition: () => readonly UpdatePosition[];
  target?: ManagementTarget | null;
  onNavigate?: (target: ManagementTarget | null, mode?: "push" | "replace") => void;
  onBack?: () => void;
  onSelectChannel?: (channelId: string) => void;
  onRetryDirectory?: () => void;
  appearanceContent?: ReactNode;
  appearanceSummary?: string;
  helpContent?: ReactNode;
  hideTrigger?: boolean;
  focusMemberAction?: boolean;
  channelNotificationsFor?: (channelId: string) => ChannelNotifications | undefined;
  setChannelNotifications?: (channelId: string, enabled: boolean) => void;
  threadPreviews?: ThreadPreviewApi;
  onRetryThreadSummaries?: () => void;
  onOpenThread?: (channelId: string, rootId: string) => void;
}) {
  const [localTarget, setLocalTarget] = useState<ManagementTarget | null>(null);
  const selfId = community.selfId();
  const boundary = useRef({ owner: selfId, generation: 0 });
  const circleScopes = useRef({ clock: 0, entries: new Map<string, { role: string; epoch: number }>() });
  const workspace = useRef({ owner: selfId, drafts: new AgentSettingsDrafts() });
  if (boundary.current.owner !== selfId) {
    boundary.current = { owner: selfId, generation: boundary.current.generation + 1 };
    workspace.current.drafts.forget();
    workspace.current = { owner: selfId, drafts: new AgentSettingsDrafts() };
  }
  const generation = boundary.current.generation, agentDrafts = workspace.current.drafts;
  const nextScopes = new Map<string, { role: string; epoch: number }>();
  for (const circle of snapshot.circles) {
    const previous = circleScopes.current.entries.get(circle.id);
    nextScopes.set(circle.id, previous?.role === circle.role ? previous : { role: circle.role, epoch: ++circleScopes.current.clock });
  }
  for (const [circleId, previous] of circleScopes.current.entries) {
    if (nextScopes.get(circleId)?.epoch !== previous.epoch) agentDrafts.invalidateCircle(circleId, false);
  }
  circleScopes.current.entries = nextScopes;
  const latestSnapshot = useRef(snapshot); latestSnapshot.current = snapshot;
  const agentScopeCurrent = (circleId: string, accessEpoch: number | undefined) => community.selfId() === selfId && boundary.current.owner === selfId
    && boundary.current.generation === generation && circleScopes.current.entries.get(circleId)?.epoch === accessEpoch
    && latestSnapshot.current.circles.some(circle => circle.id === circleId && administrator(circle.role));
  useEffect(() => {
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (community.selfId() === selfId && agentDrafts.hasChanges()) { event.preventDefault(); event.returnValue = ""; }
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [agentDrafts, selfId, community]);
  useEffect(() => {
    // Unknown during reconnect is not evidence that an authored draft should
    // be deleted. A known revoked role still discards the privileged workspace.
    agentDrafts.prune(circleId => !snapshot.circles.some(circle => circle.id === circleId && !administrator(circle.role)));
  }, [snapshot.circles, agentDrafts]);
  const [owner, setOwner] = useState(selfId);
  const [query, setQuery] = useState("");
  /** A wide overview opens with the profile beside the list. */
  const [profileBeside, setProfileBeside] = useState(false);
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [portalHost, setPortalHost] = useState<Element | null>(null);
  useLayoutEffect(() => { setPortalHost(trigger.current?.closest(".sp-theme") ?? null); }, []);
  const openedFromTrigger = useRef(false);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const entries = useRef(new Map<string, string>());
  const returnFocus = useRef<string | undefined>(undefined);
  const current = target === undefined ? localTarget : target;
  // Gate immediately: the old account's form must not survive until an effect.
  const active = owner === selfId && selfId ? current : null;
  const navigate = (next: ManagementTarget | null, mode?: "push" | "replace") => {
    if (target === undefined) setLocalTarget(next);
    onNavigate?.(next, mode);
  };
  useEffect(() => {
    if (owner === selfId) return;
    setOwner(selfId); setQuery(""); returnFocus.current = undefined; entries.current.clear();
    if (target === undefined) setLocalTarget(null);
    if (owner !== null) onNavigate?.(null);
  }, [selfId, owner, target === undefined, onNavigate]);
  const activeKey = JSON.stringify(active);
  const previousTarget = useRef(activeKey);
  useEffect(() => {
    const previous = previousTarget.current;
    previousTarget.current = activeKey;
    const frame = requestAnimationFrame(() => {
      const isReturn = previous !== "null" && JSON.stringify(managementParent(JSON.parse(previous) as ManagementTarget, snapshot)) === activeKey;
      const focusKey = returnFocus.current ?? (isReturn ? entries.current.get(previous) : undefined);
      const button = focusKey ? rows.current.get(focusKey) : undefined;
      if (!active && isWriting()) { openedFromTrigger.current = false; return; }
      if (button?.isConnected && button.getClientRects().length) { button.focus({ preventScroll: true }); returnFocus.current = undefined; }
      else if (!active && previous !== "null") {
        if (openedFromTrigger.current && !hideTrigger) trigger.current?.focus({ preventScroll: true });
        openedFromTrigger.current = false;
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [activeKey, hideTrigger]);
  const close = () => {
    if (!active) return;
    returnFocus.current = entries.current.get(JSON.stringify(active));
    if (onBack) onBack();
    else navigate(managementParent(active, snapshot));
  };
  /** Any control that opens a destination: focus returns to it when the destination closes. */
  const link = (destination: ManagementTarget, label: string, scope = "content") => {
    const key = JSON.stringify(destination), entryKey = `${scope}:${key}:${label}`;
    return {
      ref: (element: HTMLButtonElement | null) => { if (element) rows.current.set(entryKey, element); else rows.current.delete(entryKey); },
      onClick: (event: { currentTarget: HTMLButtonElement }) => {
        event.currentTarget.focus({ preventScroll: true }); entries.current.set(key, entryKey);
        const layout = event.currentTarget.closest(".sp-settings-workspace-layout");
        const navigation = layout?.querySelector<HTMLElement>(".sp-settings-workspace-navigation");
        const content = layout?.querySelector<HTMLElement>(".sp-workspace-page-body");
        // Peer categories share a desktop detail slot. Preserve the overview's
        // history entry, and keep compact overview-to-detail navigation pushed.
        const replace = scope === "navigation" && active?.kind !== "overview"
          && !!navigation?.getClientRects().length && !!content?.getClientRects().length;
        navigate(destination, replace ? "replace" : "push");
      }
    };
  };
  const row = ({ label, detail, target: destination, icon }: SettingsRow, scope = "content") => {
    const key = JSON.stringify(destination);
    const circleAdministration = active?.kind === "circle" || active?.kind === "memory" || active?.kind === "emojis" || active?.kind === "chat-agents"
      || (active?.kind === "community" && (active.destination.kind === "circles" || "circleId" in active.destination && Boolean(active.destination.circleId)));
    const selected = label === circlesLabel ? circleAdministration
      : JSON.stringify(destination) === JSON.stringify(directory) ? false
        : JSON.stringify(active) === key || profileBeside && active?.kind === "overview" && destination.kind === "profile";
    return <Row key={`${scope}:${key}:${label}`} label={label} detail={detail} leading={icon && <Icon name={icon} />} aria-current={selected ? "page" : undefined} {...link(destination, label, scope)} />;
  };
  const circle = active && "circleId" in active ? snapshot.circles.find(circle => circle.id === active.circleId) : undefined;
  const threadChannelId = active?.kind === "community" && active.destination.kind === "channel-threads"
    ? active.destination.channelId : null;
  const accessEpoch = circle ? circleScopes.current.entries.get(circle.id)?.epoch : undefined;
  const processMembership = circle ? processMembershipScope(snapshot, circle.id) : "";
  let available = true;
  if (active && "circleId" in active) {
    available = Boolean(circle) && (active.kind !== "chat-agents" || administrator(circle!.role))
      && (active.kind !== "memory" || Boolean(community.agentMemory)) && (active.kind !== "emojis" || Boolean(community.circleEmojis));
  } else if (active?.kind === "community") {
    const destination = active.destination;
    if ("circleId" in destination && destination.circleId) {
      const scopedCircle = snapshot.circles.find(circle => circle.id === destination.circleId);
      available = Boolean(scopedCircle) && (destination.kind !== "invite" || administrator(scopedCircle!.role))
        && (destination.kind !== "rename-circle" || scopedCircle!.role === "owner");
    } else if (destination.kind === "channel" || destination.kind === "channel-threads") {
      available = snapshot.channels.some(channel => channel.id === destination.channelId);
    }
  } else if (active?.kind === "advanced") {
    const channel = snapshot.channels.find(channel => channel.id === active.channelId);
    available = capabilities[active.feature] && (active.feature === "agent" || Boolean(channel));
  }
  const isDirectory = active?.kind === "community" && (active.destination.kind === "circles" || active.destination.kind === "accept-invitation");
  const profile = settings.profile();
  const groups: { title: string; rows: SettingsRow[] }[] = [
    { title: "Deg", rows: [
      { label: "Profil og status", detail: profile ? [profile.display_name, [profile.status_emoji, profile.status_text].filter(Boolean).join(" ")].filter(Boolean).join(" · ") : "Namn, portrett og status", target: { kind: "profile" }, aliases: "namn emoji portrett avatar bilete", icon: "user" },
      { label: "Varsel", detail: "Kva du får vite om, og på kva einingar", target: { kind: "notifications" }, aliases: "bjelle varsling varslingsinnstillingar push", icon: "bell" },
      { label: "Utsjånad", detail: appearanceSummary ?? "Tema og drakt", target: { kind: "appearance" }, aliases: "tema mørk lys drakt kretsrom redaksjonell råtekst bruk", icon: "palette" },
      ...(community.agentMemory ? [{ label: "Agentminne og personvern", detail: "Kva agentane hugsar om deg, krets for krets", target: directory, aliases: "minne samtykke personvern mitt", icon: "shield" } as SettingsRow] : [])
    ] },
    { title: "Kretsane dine", rows: [
      { label: circlesLabel, detail: snapshot.circles.length === 1 ? "Éin krets" : `${snapshot.circles.length} kretsar`, target: directory, aliases: "administrer kretsadministrasjon medlemmer bot agent invitere", icon: "users" }
    ] },
    { title: "Sprøyt", rows: [
      { label: "Hjelp og om Sprøyt", detail: "Kom i gang, versjon og tilkopling", target: { kind: "help" }, aliases: "hjelp help om versjon oppdatering samband tilkopling", icon: "circle-help" }
    ] }
  ];
  // Preserve old entry points as searchable, resource-bound destinations. The
  // normal overview stays personal; this index creates no operations on render.
  const shortcuts: { title: string; rows: SettingsRow[] }[] = [
    { title: "Kretsar og Felles", rows: [
      { label: "Kanalar i Felles", detail: "Finn og opprett kanalar i fellesområdet", target: { kind: "community", destination: { kind: "global-channels" } } },
      { label: "Inviter ny brukar til Sprøyt", detail: "Registreringsinvitasjon til Sprøyt og Felles", target: { kind: "community", destination: { kind: "global-invite" } }, aliases: "invitere" },
      { label: "Ny vennekrets", detail: "Opprett ein krets for ei gruppe du kjenner", target: { kind: "community", destination: { kind: "create-circle" } } },
      { label: "Bruk invitasjonskode", detail: "Bli med i ein krets med kode eller lenkje", target: directory }
    ] },
    { title: "Samtalar", rows: [
      { label: "Ny direktemelding", detail: "Finn ein person og start ei samtale", target: { kind: "community", destination: { kind: "people" } } },
      ...(snapshot.activeChannel ? [{ label: "Om kanalen", aliases: "kanaldetaljar kanalinnstillingar medlemmer varsel agentar integrasjonar", detail: `${snapshot.activeChannel.circle_id ? snapshot.circles.find(circle => circle.id === snapshot.activeChannel!.circle_id)?.name ?? "Krets" : "Felles"} / ${snapshot.activeChannel.name}`, target: { kind: "community", destination: { kind: "channel", channelId: snapshot.activeChannel.id } } } as SettingsRow] : [])
    ] },
    { title: "Integrasjonar og prosessar", rows: [
      ...(capabilities.agent ? [{ label: "Tilgang for eksterne agentar", detail: "Slepp program du styrer sjølv inn i ein kanal", target: { kind: "advanced", feature: "agent", channelId: snapshot.activeChannel?.id }, aliases: "agenttilgang credential mcp nøkkel kanalrettar" } as SettingsRow] : []),
      ...(capabilities.heart && snapshot.activeChannel ? [{ label: "Heart og planlegging", detail: `Prosessar i ${snapshot.activeChannel.name}`, target: { kind: "advanced", feature: "heart", channelId: snapshot.activeChannel.id }, aliases: "prosess event" } as SettingsRow] : [])
    ] },
    { title: "Snarvegar", rows: [
      { label: "Kom i gang", detail: "Finn folk, kretsar og samtalar", target: { kind: "welcome" }, aliases: "hjelp guide" }
    ] }
  ];
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const scopedResults: SettingsRow[] = normalizedQuery ? snapshot.circles.flatMap(circle => [
    { label: circle.name, detail: `Krets · ${roleName(circle.role)}`, target: { kind: "circle", circleId: circle.id } } as SettingsRow,
    ...(administrator(circle.role) ? [{ label: `Agentar i ${circle.name}`, detail: `Krets · ${roleName(circle.role)}`, target: { kind: "chat-agents", circleId: circle.id }, aliases: "bot agent" } as SettingsRow,
      { label: `Inviter til ${circle.name}`, detail: "Inviter personar og nye brukarar", target: { kind: "community", destination: { kind: "invite", circleId: circle.id } }, aliases: "invitere" } as SettingsRow] : []),
    ...(community.circleEmojis ? [{ label: `Emojiar i ${circle.name}`, detail: "Lag og sjå emojiane til kretsen", target: { kind: "emojis", circleId: circle.id }, aliases: "emoji smie logo reaksjon" } as SettingsRow] : []),
    ...(community.agentMemory ? [{ label: `Mitt agentminne i ${circle.name}`, detail: "Personleg · berre ditt eige minne", target: { kind: "memory", circleId: circle.id }, aliases: "minne personvern samtykke" } as SettingsRow] : [])
  ]) : [];
  const matches = (item: SettingsRow) => `${item.label} ${item.detail} ${item.aliases ?? ""}`.toLocaleLowerCase().includes(normalizedQuery);
  const matchedGroups = (normalizedQuery ? [...groups, ...shortcuts, { title: "I kretsane dine", rows: scopedResults }] : groups).map(group => ({ ...group, rows: group.rows.filter(matches) })).filter(group => group.rows.length);
  const settingsNavigation = (
      <div className="sp-settings-page">
        <TextField label="Søk i innstillingar" type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Søk, til dømes varsel" />
        {matchedGroups.map(group => <section className="sp-settings-group" aria-label={group.title} key={group.title}><h3>{group.title}</h3>{group.rows.map(item => row(item, "navigation"))}</section>)}
        {!matchedGroups.length && <p role="status">Ingen innstillingar passar søket.</p>}
        {!normalizedQuery && <a className="sp-item sp-settings-logout" href="/auth/logout"><span className="sp-item-leading" aria-hidden="true"><Icon name="log-out" /></span><span className="sp-item-copy"><span className="sp-item-label">Logg ut</span></span></a>}
      </div>
  );
  return <>
    {hideTrigger ? <button ref={trigger} type="button" hidden tabIndex={-1} aria-hidden="true" /> : <Button ref={trigger} onClick={event => {
      event.currentTarget.focus({ preventScroll: true }); openedFromTrigger.current = true; setQuery(""); navigate({ kind: "overview" });
    }}>Innstillingar</Button>}
    {portalHost && createPortal(<DestinationNavigation navigation={active?.kind === "advanced" || active?.kind === "chat-agents" || (active?.kind === "community" && (active.destination.kind === "channel" || active.destination.kind === "channel-threads")) ? null : settingsNavigation} overview={active?.kind === "overview"}>
    {active && !available && <DestinationPage open title="Ikkje tilgjengeleg" closeLabel="Tilbake" onClose={close}>
      <div className="sp-settings-page"><Status>Du har ikkje tilgang til denne sida no. Kretsen, kanalen eller rettane dine kan ha endra seg.</Status><Button onClick={() => navigate({ kind: "overview" })}>Til innstillingar</Button></div>
    </DestinationPage>}
    {active?.kind === "overview" && <DestinationPage open title="Innstillingar" closeLabel="Lukk innstillingane" onClose={close}>
      <WideDestination onShow={setProfileBeside}><h2>Profil og status</h2><PreviewProfile key={selfId ?? ""} host={settings} /></WideDestination>
    </DestinationPage>}
    {active?.kind === "appearance" && <DestinationPage open title="Utsjånad" closeLabel="Tilbake til innstillingar" onClose={close}>
      <div className="sp-settings-page">{appearanceContent}</div>
    </DestinationPage>}
    {active?.kind === "help" && <DestinationPage open title="Hjelp og om Sprøyt" closeLabel="Tilbake til innstillingar" onClose={close}>
      <div className="sp-settings-page">
        {helpContent}
        <section className="sp-settings-group" aria-label="Kom i gang"><h3>Kom i gang</h3>{row({ label: "Kom i gang", detail: "Finn folk, kretsar og samtalar", target: { kind: "welcome" } })}</section>
        <section className="sp-settings-group" aria-label="Versjon og oppdatering"><h3>Versjon og oppdatering</h3><AppUpdateAction update={appUpdate} capture={captureUpdatePosition} /></section>
      </div>
    </DestinationPage>}
    {active?.kind === "welcome" && <DestinationPage open title="Kom i gang" closeLabel="Tilbake" onClose={close}>
      <GettingStarted mode="help" onFindChannels={() => navigate(directory)}
        onNewDirect={() => navigate({ kind: "community", destination: { kind: "people" } })}
        onInvitation={() => navigate({ kind: "community", destination: { kind: "accept-invitation" } })} onProfile={() => navigate({ kind: "profile" })} />
    </DestinationPage>}
    {active?.kind === "circle" && available && circle && <CirclePage key={`${selfId}:${circle.id}`} circle={circle} snapshot={snapshot} host={community} link={link}
      onSelectChannel={onSelectChannel} onClose={close}
      processes={administrator(circle.role) && community.circleProcesses && selfId ? <CircleProcesses
        key={`${selfId}:${circle.id}:${accessEpoch}:${processMembership}`} api={community.circleProcesses} circleId={circle.id} owner={selfId}
        admitted={() => agentScopeCurrent(circle.id, accessEpoch)
          && processMembershipScope(latestSnapshot.current, circle.id) === processMembership} /> : undefined} />}
    {isDirectory && available && <CircleDirectory key={`${selfId}:${activeKey}`} onRetry={onRetryDirectory} invitationOnly={active?.kind === "community" && active.destination.kind === "accept-invitation"} snapshot={snapshot} host={community} onClose={close} row={row} />}
    {active && available && (active.kind === "profile" || active.kind === "notifications") && <PreviewSettingsPage key={`${selfId}:${active.kind}`} kind={active.kind} host={settings} onClose={close}
      {...(setChannelNotifications ? { channels: { groups: snapshot.notificationGroups, onChange: setChannelNotifications } } : {})} />}
    {threadChannelId && available && threadPreviews && selfId &&
      <ThreadDirectory key={`${selfId}:${threadChannelId}`} owner={selfId} channelId={threadChannelId}
        channelName={snapshot.channels.find(channel => channel.id === threadChannelId)?.name ?? "Samtale"}
        summaries={snapshot.activeChannel?.id === threadChannelId ? snapshot.threadSummaries : []}
        status={snapshot.activeChannel?.id === threadChannelId ? snapshot.threadSummaryStatus : { ready: false, loading: true, error: "" }}
        previewGeneration={snapshot.threadPreviewGeneration} api={threadPreviews}
        admitted={() => community.selfId() === selfId && boundary.current.owner === selfId && boundary.current.generation === generation
          && latestSnapshot.current.activeChannel?.id === threadChannelId
          && latestSnapshot.current.channels.some(channel => channel.id === threadChannelId)}
        onRetrySummaries={() => onRetryThreadSummaries?.()}
        onOpen={rootId => onOpenThread?.(threadChannelId, rootId)} onClose={close} />}
    {active?.kind === "community" && active.destination.kind !== "channel-threads" && !isDirectory && available && <PreviewCommunity key={active.destination.kind === "channel" ? `${selfId}:channel:${active.destination.channelId}` : `${selfId}:${activeKey}`} destination={active.destination} snapshot={snapshot} host={community} onSelectChannel={onSelectChannel}
      focusMemberAction={active.destination.kind === "channel" && focusMemberAction}
      initialSection={active.destination.kind === "channel" ? active.destination.channelSection : undefined}
      channelNotifications={active.destination.kind === "channel" ? channelNotificationsFor?.(active.destination.channelId) : undefined}
      onSectionChange={section => {
        if (active.destination.kind === "channel") navigate({ kind: "community", destination: { ...active.destination, channelSection: section } }, "replace");
      }}
      onOpenChannelAgents={(channelId, agentId) => {
        if (active.destination.kind !== "channel" || active.destination.channelId !== channelId || community.selfId() !== selfId) return;
        const channel = latestSnapshot.current.channels.find(item => item.id === channelId);
        const circle = latestSnapshot.current.circles.find(item => item.id === channel?.circle_id);
        if (!channel || !circle || !administrator(circle.role) || channel.is_direct
          || !(administrator(channel.role) || (channel.kind !== "private" && channel.role === "member"))) return;
        navigate({ kind: "chat-agents", circleId: circle.id, channelId,
          ...(agentId ? { agentId, panel: "overview" as const } : {}) });
      }}
      onNavigate={destination => navigate({ kind: "community", destination })} onClose={close} />}
    {active?.kind === "advanced" && available && <PreviewAdvanced key={`${selfId}:${activeKey}`} kind={active.feature} host={advanced}
      snapshot={{ ...snapshot, activeChannel: snapshot.channels.find(channel => channel.id === active.channelId) ?? null,
        circles: active.feature === "agent" ? snapshot.circles : snapshot.circles.filter(circle => circle.id === snapshot.channels.find(channel => channel.id === active.channelId)?.circle_id) }} onClose={close} />}
    {active?.kind === "memory" && available && circle && community.agentMemory && <AgentMemoryDialog key={`${selfId}:${circle.id}`} api={community.agentMemory} circleId={circle.id} circleName={circle.name}
      channels={snapshot.channels.filter(channel => channel.circle_id === circle.id)} onClose={close} />}
    {active?.kind === "emojis" && available && circle && community.circleEmojis && selfId && <CircleEmojisPage key={`${selfId}:${circle.id}`} store={community.circleEmojis}
      circleId={circle.id} circleName={circle.name} selfId={selfId} moderator={administrator(circle.role)} onClose={close} />}
    {active?.kind === "chat-agents" && available && circle && <CircleChatAgentsDialog key={`${selfId}:${circle.id}:${accessEpoch}`} api={chatAgents} circleId={circle.id} circleName={circle.name}
      channels={snapshot.channels.filter(channel => channel.circle_id === circle.id)} preferredChannelId={snapshot.activeChannel?.id}
      target={active} onNavigate={navigate} ownerId={selfId!} drafts={agentDrafts}
      admitted={() => agentScopeCurrent(circle.id, accessEpoch)} onClose={close} />}
    </DestinationNavigation>, portalHost)}
  </>;
}

function CircleDirectory({ snapshot, host, onClose, row, invitationOnly = false, onRetry }: {
  onRetry?: () => void;
  invitationOnly?: boolean;
  snapshot: ConversationSnapshot; host: CommunityHost; onClose(): void; row(item: SettingsRow): ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const visible = snapshot.circles.filter(circle => circle.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const invitation = <>
      <Form onSubmit={async event => {
        event.preventDefault(); if (busy) return; setBusy(true); setError(""); setNotice("");
        try { await host.accept(token); if (live.current) { setToken(""); setNotice("Invitasjonen er godteken. Samtalane blir lasta inn."); } }
        catch (error) { if (live.current) setError(error instanceof Error ? error.message : "Kunne ikkje godta invitasjonen. Prøv igjen."); }
        finally { if (live.current) setBusy(false); }
      }}><TextField label="Invitasjonskode eller lenkje" hint="Lim inn heile lenkja du fekk, eller berre koden." autoFocus={invitationOnly} value={token} onChange={event => setToken(event.target.value)} required />
        <Button type="submit" variant="primary" busy={busy} disabled={!token.trim()}>Godta invitasjon</Button>
      </Form>
      {error && <Status tone="error">{error}</Status>}{notice && <Status>{notice}</Status>}
  </>;
  return <DestinationPage open title={invitationOnly ? "Bruk invitasjon" : "Vel krets"} closeLabel="Tilbake til innstillingar" onClose={onClose}><div className="sp-settings-page">
    {!invitationOnly && <>
    <p className="sp-settings-intro">Vel kva krets du vil sjå. Du finn medlemmer, kanalar, agentar og ditt eige agentminne inne i kretsen.</p>
    {!snapshot.directory.ready || snapshot.directory.error ? <><Status tone={snapshot.directory.error ? "error" : "info"}>{snapshot.directory.error || "Hentar kretsane dine …"}</Status>{onRetry && <Button variant="quiet" onClick={onRetry}>Prøv igjen</Button>}</> : <>
    <TextField label="Finn vennekrets" type="search" value={query} onChange={event => setQuery(event.target.value)} />
    <section className="sp-settings-group" aria-label="Vennekretsar">{visible.map(circle => row({ label: circle.name, detail: `Krets · ${roleName(circle.role)}`, target: { kind: "circle", circleId: circle.id } }))}</section>
    {!visible.length && <p role="status">{snapshot.circles.length ? "Ingen kretsar passar søket." : "Du er ikkje med i ein krets enno. Opprett ein krets eller bruk ein invitasjonskode."}</p>}
    {row({ label: "Kanalar i Felles", detail: "Samtalar utanfor vennekretsane", target: { kind: "community", destination: { kind: "global-channels" } } })}
    {row({ label: "Ny vennekrets", detail: "Samle folk i din eigen krets", target: { kind: "community", destination: { kind: "create-circle" } } })}
    </>}
    </>}
    {invitationOnly ? invitation : <details className="sp-settings-invitation"><summary>Bruk invitasjonskode</summary>{invitation}</details>}
  </div></DestinationPage>;
}
