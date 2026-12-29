import { Button, CheckField, Dialog, Form, MenuItem, Row, Section, Status, TextAreaField, TextField } from "@sproyt/ui/react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import type { ChannelGovernance } from "../../channel-governance";
import { directConversationTitle, existingDirectChannel } from "../../direct-conversation";
import type { Channel, Circle, UserProfile } from "../../types";
import { ChannelChatAgentsPanel } from "./channel-chat-agents";
import { useCommunityViewScope } from "./direct-message-picker";
import { Icon } from "./icons";
import { MarkdownContent } from "./markdown-content";
import { byRoleAndName, matchesPerson, PeopleList, type PersonRole } from "./people-list";
import { useOpenPersonCard } from "./person-card";
import type { CommunityDestination, CommunityHost } from "./preview-community";
import { useOperation } from "./use-operation";
import { useReading } from "./use-reading";

/** "notifications" is an older address for the switch that now lives in the overview. */
export type ChannelSettingsSection = "about" | "members" | "agents" | "notifications";
export interface ChannelNotifications { enabled: boolean; busy?: boolean; error?: string; toggle(): void }

type Tab = "about" | "members" | "agents";
const tabs: readonly (readonly [Tab, string])[] = [["about", "Oversikt"], ["members", "Medlemmer"], ["agents", "Agentar"]];
const tabOf = (section: ChannelSettingsSection | undefined): Tab => section === "members" || section === "agents" ? section : "about";
const administrator = (role: string | undefined) => role === "owner" || role === "moderator";
/** A short list needs no search field. */
const searchable = 8;

interface PageProps {
  readonly host: CommunityHost; readonly channel: Readonly<Channel>; readonly snapshot: ConversationSnapshot;
  readonly onClose: () => void; readonly onSelectChannel?: (channelId: string) => void;
}

function useOpenDirect({ host, snapshot, onClose, onSelectChannel }: Omit<PageProps, "channel">, op: ReturnType<typeof useOperation>) {
  return (person: UserProfile) => void op.run(async admitted => {
    const existing = existingDirectChannel(snapshot.channels, person.id);
    if (existing && onSelectChannel) onSelectChannel(existing.id);
    else await host.openDirect(person.id);
    if (admitted()) onClose();
  });
}

/** Who takes part in a direct or group conversation. It has no roles or channel settings. */
export function DirectConversationPage({ host, channel, snapshot, onClose, onSelectChannel }: PageProps) {
  const scope = useCommunityViewScope(host, channel.id);
  const people = useReading(`${scope.owner}:${channel.id}`, scope.capture, () => host.members(channel.id));
  const op = useOperation(scope.capture);
  const openCard = useOpenPersonCard();
  const openDirect = useOpenDirect({ host, snapshot, onClose, onSelectChannel }, op);
  const [query, setQuery] = useState("");
  const everyone = [...people.value ?? []].sort((a, b) => a.display_name.localeCompare(b.display_name, "nb"));
  const group = !channel.direct_user_id;
  return <>
    <section aria-label="Om samtalen" className="sp-direct-summary">
      <h3>{directConversationTitle(channel, everyone)}</h3>
      <p>{group ? "Gruppesamtale" : "Direktemelding"}</p>
    </section>
    <Section title="Med i samtalen" description="Nemner du ein ny person med @, kan du starte ei ny gruppesamtale. Denne blir verande slik ho er.">
      {everyone.length > searchable && <TextField label="Finn medlem" type="search" value={query} onChange={event => setQuery(event.target.value)} />}
      {people.failure}
      {people.value === undefined && !people.failure && <p className="sp-help" role="status">Hentar medlemmene …</p>}
      {people.value && <PeopleList people={everyone.filter(person => matchesPerson(person, query))} selfId={scope.owner} label="Med i samtalen" emptyLabel="Ingen personar passar søket."
        menu={(person, close) => {
          const message = group && person.id !== scope.owner;
          if (!openCard && !message) return null;
          return <>
            {openCard && <MenuItem icon={<Icon name="user" />} onClick={() => { close(); openCard(person.id); }}>Personkort</MenuItem>}
            {message && <MenuItem icon={<Icon name="message-square" />} disabled={op.busy} onClick={() => { close(); openDirect(person); }}>Send direktemelding</MenuItem>}
          </>;
        }} />}
      {op.feedback}
    </Section>
    {host.renderTopicSetting?.(channel.id)}
  </>;
}

/** Reads who may do what here. Rights are kept while they are read again, and dropped when that fails. */
function useGovernance(host: CommunityHost, channel: Readonly<Channel>, scope: ReturnType<typeof useCommunityViewScope>) {
  const key = JSON.stringify([channel.id, channel.role, channel.hidden, channel.events_enabled, scope.owner]);
  const latestKey = useRef(key); latestKey.current = key;
  const [state, setState] = useState<{ key: string; value: ChannelGovernance }>();
  const [error, setError] = useState("");
  const set = (value: ChannelGovernance | undefined) => {
    // A mutation can refresh channel props before its promise resolves. Do not
    // overwrite the new key's authoritative read with that older callback.
    if (latestKey.current === key) setState(value && { key, value });
  };
  useEffect(() => {
    let disposed = false, generation = 0;
    const admitted = scope.capture();
    const refresh = async () => {
      const request = ++generation;
      if (!host.channelGovernance) return;
      const live = () => !disposed && request === generation && admitted();
      try { const value = await host.channelGovernance(channel.id); if (live()) { set(value); setError(""); } }
      catch (cause) { if (live()) { set(undefined); setError(cause instanceof Error ? cause.message : "Kunne ikkje hente kanalrettane."); } }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10_000);
    window.addEventListener("focus", refresh);
    return () => { disposed = true; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [key]);
  return { value: state?.key === key ? state.value : undefined, set, error };
}

/** Circle owners may connect the software factory. A failed lookup must never disturb ordinary settings. */
function useFactory(host: CommunityHost, circle: Readonly<Circle> | undefined, channel: Readonly<Channel>) {
  const scope = useCommunityViewScope(host, JSON.stringify([channel.id, circle?.id, circle?.role]));
  const [connection, setConnection] = useState<import("../../factory-setup").FactoryConnection>();
  const op = useOperation(scope.capture);
  useEffect(() => {
    let live = true;
    const admitted = scope.capture();
    setConnection(undefined);
    if (circle?.role === "owner") void Promise.resolve().then(() => host.factoryConnection?.(channel.id, admitted)).then(value => {
      if (live && admitted()) setConnection(value);
    }).catch(() => {});
    return () => { live = false; };
  }, [host, scope.owner, channel.id, circle?.id, circle?.role]);
  if (!circle || !connection?.setup_allowed || !host.connectFactory) return null;
  return <Section title="Programvarefabrikken">
    {connection.connected ? <p>Programvarefabrikken er kopla til kanalen. Vel «Start fabrikksak» på ei melding.</p>
      : <div><Button busy={op.busy} onClick={() => void op.run(async admitted => {
        await host.connectFactory!(circle.id, channel.id, admitted);
        if (admitted()) setConnection({ connected: true, setup_allowed: true });
      })}>Kople Programvarefabrikken til {circle.name} → {channel.name}</Button></div>}
    {op.feedback}
  </Section>;
}

function Purpose({ host, channel, op }: { readonly host: CommunityHost; readonly channel: Readonly<Channel>; readonly op: ReturnType<typeof useOperation> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(channel.description);
  const field = useRef<HTMLTextAreaElement>(null), edit = useRef<HTMLButtonElement>(null);
  const opened = useRef(false);
  useEffect(() => {
    if (editing) { opened.current = true; field.current?.focus(); } else if (opened.current) edit.current?.focus();
  }, [editing]);
  const owner = channel.role === "owner";
  return <Section title="Kva kanalen er til" action={owner && !editing && <Button ref={edit} variant="quiet" onClick={() => { setText(channel.description); setEditing(true); }}>{channel.description ? "Rediger" : "Skriv noko"}</Button>}>
    {editing ? <Form onSubmit={event => { event.preventDefault(); void op.run(async admitted => {
      await host.description(channel.id, text); if (admitted()) setEditing(false);
    }); }}>
      <TextAreaField ref={field} label="Kva er kanalen til?" hint="Du kan bruke Markdown." rows={4} value={text} onChange={event => setText(event.target.value)} />
      <div className="sp-form-actions"><Button type="submit" variant="primary" busy={op.busy}>Lagre</Button><Button onClick={() => setEditing(false)}>Avbryt</Button></div>
    </Form> : channel.description ? <div className="sp-channel-purpose"><MarkdownContent source={channel.description} /></div>
      : <p className="sp-help">{owner ? "Ei setning om kva kanalen er til, hjelper andre å finne rett stad." : "Ingen har skrive noko om kanalen enno."}</p>}
  </Section>;
}

function AddPeople({ host, channel, circle, members, onNavigate, onAdded, onDone }: {
  readonly host: CommunityHost; readonly channel: Readonly<Channel>; readonly circle?: Readonly<Circle>; readonly members: readonly UserProfile[];
  readonly onNavigate?: (destination: CommunityDestination) => void; readonly onAdded: () => Promise<void>; readonly onDone: () => void;
}) {
  const scope = useCommunityViewScope(host, JSON.stringify([channel.id, channel.role]));
  const candidates = useReading(`${scope.owner}:${channel.id}:add`, scope.capture, () => channel.circle_id ? host.circleMembers(channel.circle_id) : host.users());
  const op = useOperation(scope.capture);
  const [query, setQuery] = useState("");
  const field = useRef<HTMLInputElement>(null), done = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => field.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);
  const remaining = (candidates.value ?? []).filter(person => person.id !== scope.owner && !members.some(member => member.id === person.id))
    .sort((a, b) => a.display_name.localeCompare(b.display_name, "nb"));
  const place = circle?.name ?? "Sprøyt";
  return <Section title="Legg til folk" action={<Button ref={done} variant="quiet" onClick={onDone}>Ferdig</Button>}
    description={circle ? `Du kan leggje til medlemmer i ${circle.name}.` : undefined}>
    <TextField ref={field} label="Finn person" type="search" value={query} onChange={event => setQuery(event.target.value)} />
    {candidates.failure}
    {candidates.value === undefined && !candidates.failure && <p className="sp-help" role="status">Hentar personar …</p>}
    {candidates.value && <PeopleList people={remaining.filter(person => matchesPerson(person, query))} selfId={scope.owner} label="Personar du kan leggje til"
      emptyLabel={remaining.length ? "Ingen personar passar søket." : `Alle i ${place} er alt med i kanalen.`}
      action={person => <Button disabled={op.busy} aria-label={`Legg til ${person.display_name}`} onClick={() => void op.run(async admitted => {
        await host.addMember(channel.id, person.id);
        if (!admitted()) return;
        await onAdded();
        // The row that was pressed is gone, so keep the keyboard in this list.
        requestAnimationFrame(() => { if (admitted() && document.activeElement === document.body) done.current?.focus(); });
      }, `${person.display_name} er med i kanalen.`)}>Legg til</Button>}
      menu={channel.circle_id ? (person, close) => <MenuItem icon={<Icon name="message-square" />} disabled={op.busy} onClick={() => {
        close();
        void op.run(() => host.invite(channel.circle_id!, channel.id, person.id), `Invitasjonen til ${person.display_name} er send i direktemelding.`);
      }}>Send invitasjon i staden</MenuItem> : undefined} />}
    {op.feedback}
    {circle && administrator(circle.role) && onNavigate && <p className="sp-help sp-aside"><span>Er personen ikkje med i {circle.name}?</span><Button variant="quiet" onClick={() => onNavigate({ kind: "invite", circleId: circle.id })}>Inviter til kretsen</Button></p>}
  </Section>;
}

/** Everything about one channel: what it is, my choices, the shared choices, its people and its agents. */
export function ChannelPage({ host, channel, snapshot, onClose, onNavigate, onSelectChannel, focusMemberAction = false, onOpenChannelAgents, notifications, initialSection, onSectionChange }: PageProps & {
  readonly onNavigate?: (destination: CommunityDestination) => void; readonly focusMemberAction?: boolean;
  readonly onOpenChannelAgents?: (channelId: string, agentId?: string) => void; readonly notifications?: ChannelNotifications;
  readonly initialSection?: ChannelSettingsSection; readonly onSectionChange?: (section: ChannelSettingsSection) => void;
}) {
  const id = useId();
  const circle = snapshot.circles.find(item => item.id === channel.circle_id);
  const scope = useCommunityViewScope(host, JSON.stringify([channel.id, channel.role, channel.kind, channel.circle_id]));
  const op = useOperation(scope.capture);
  const governance = useGovernance(host, channel, scope);
  const factory = useFactory(host, circle, channel);
  const openCard = useOpenPersonCard();
  const openDirect = useOpenDirect({ host, snapshot, onClose, onSelectChannel }, op);
  const members = useReading(`${scope.owner}:${channel.id}`, scope.capture, () => host.members(channel.id));
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(focusMemberAction);
  const [leaving, setLeaving] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const addButton = useRef<HTMLButtonElement>(null);
  const requested = focusMemberAction ? "members" : tabOf(initialSection);
  const [tab, setTab] = useState<Tab>(requested);
  const [agentsVisited, setAgentsVisited] = useState(tab === "agents");
  useEffect(() => { setTab(requested); if (focusMemberAction) setAdding(true); }, [requested, focusMemberAction]);
  useEffect(() => { if (tab === "agents") setAgentsVisited(true); }, [tab]);
  const choose = (next: Tab) => { if (scope.capture()()) { setTab(next); onSectionChange?.(next); } };

  const manager = administrator(channel.role);
  const circleManager = administrator(circle?.role);
  const roles = new Map((governance.value?.members ?? []).map(member => [member.user_id, member.role]));
  const ownRole = scope.owner ? roles.get(scope.owner) : undefined;
  // The directory can be older than the rights the server just returned.
  const governs = administrator(ownRole);
  const role = (person: UserProfile) => roles.get(person.id) as PersonRole | undefined;
  const people = [...members.value ?? []].sort(byRoleAndName(role));

  const canManageAgents = !!channel.circle_id && (manager || channel.kind !== "private" && circleManager);
  const agentScope = useCommunityViewScope(host, JSON.stringify([channel.id, channel.role, channel.kind, channel.circle_id, circle?.role]));
  const agentTicket = agentScope.capture();
  const scopedAgents = useMemo(() => host.chatAgents && agentScope.owner ? host.chatAgents.forOwner(agentScope.owner, agentTicket) : undefined,
    [host.chatAgents, agentScope.owner, channel.id, channel.role, channel.kind, channel.circle_id, circle?.role]);

  const memberMenu = (person: UserProfile, close: () => void) => {
    const own = person.id === scope.owner, current = roles.get(person.id);
    const grant = governs && !!current && !administrator(current);
    const revoke = current === "moderator" && (ownRole === "owner" || own);
    const change = (grant || revoke) && !!host.channelMemberRole;
    if (!openCard && own && !change) return null;
    return <>
      {openCard && <MenuItem icon={<Icon name="user" />} onClick={() => { close(); openCard(person.id); }}>Personkort</MenuItem>}
      {!own && <MenuItem icon={<Icon name="message-square" />} disabled={op.busy} onClick={() => { close(); openDirect(person); }}>Send direktemelding</MenuItem>}
      {change && <MenuItem icon={<Icon name="shield" />} disabled={op.busy} onClick={() => {
        close();
        void op.run(async admitted => {
          const value = await host.channelMemberRole!(channel.id, person.id, grant ? "moderator" : "member");
          if (admitted()) governance.set(value);
        }, grant ? `${person.display_name} er moderator.` : own ? "Du er ikkje lenger moderator." : `${person.display_name} er ikkje lenger moderator.`);
      }}>{grant ? "Gjer til moderator" : own ? "Tre av som moderator" : "Fjern som moderator"}</MenuItem>}
    </>;
  };
  const tabProps = (name: Tab) => ({ role: "tabpanel", id: `${id}-panel-${name}`, "aria-labelledby": `${id}-tab-${name}`, hidden: tab !== name, tabIndex: 0 });
  const place = circle ? ` i ${circle.name}` : channel.is_personal ? "" : " i Felles";
  const hidden = !!governance.value?.hidden;
  const showAdvanced = manager && !!host.renderIntegration || !!factory;
  // A private channel outside a circle has nobody to pick from.
  const canAdd = manager && (!!channel.circle_id || channel.kind !== "private");
  return <>
    <p className="sp-channel-summary"><Icon name={channel.kind === "private" ? "lock" : "hash"} />
      <span>{channel.kind === "private" ? "Privat kanal" : "Open kanal"}{place}{members.value && ` · ${people.length} ${people.length === 1 ? "medlem" : "medlemmer"}`}</span></p>
    <div role="tablist" aria-label="Om kanalen" className="sp-tabs">{tabs.map(([name, label], index) =>
      <Button key={name} id={`${id}-tab-${name}`} role="tab" variant="quiet" aria-selected={tab === name} aria-controls={`${id}-panel-${name}`} tabIndex={tab === name ? 0 : -1}
        onClick={() => choose(name)} onKeyDown={event => {
          const last = tabs.length - 1;
          const next = tabs[event.key === "ArrowRight" ? (index + 1) % tabs.length : event.key === "ArrowLeft" ? (index + last) % tabs.length : event.key === "Home" ? 0 : event.key === "End" ? last : -1];
          if (!next) return;
          event.preventDefault(); choose(next[0]);
          document.getElementById(`${id}-tab-${next[0]}`)?.focus();
        }}>{label}</Button>)}
    </div>

    <div {...tabProps("about")}>
      {hidden && <p className="sp-notice"><Icon name="eye-off" /><span>Kanalen er gøymd for alle og ligg under «Skjulte kanalar». Medlemmer, meldingar og varsel står som før.</span></p>}
      <Purpose host={host} channel={channel} op={op} />
      <Section title="For deg">
        {notifications ? <CheckField toggle label="Varsel frå denne kanalen" hint="Gjeld alle nye meldingar. Når nokon nemner deg, gjeld vala dine under Varslingsinnstillingar."
          checked={notifications.enabled} disabled={notifications.busy} onChange={() => { if (scope.capture()()) notifications.toggle(); }} />
          : <p className="sp-help">Du kan ikkje velje varsel for denne kanalen enno.</p>}
        {notifications?.error && <Status tone="error">{notifications.error}</Status>}
      </Section>
      {governance.error && <Status tone="error">{governance.error}</Status>}
      {manager && !channel.is_personal && <Section title="For alle i kanalen">
        {governs && host.setEventsEnabled && <CheckField toggle label="Arrangement" hint="Oversikt over arrangement, med påmelding. Slår du av, blir dei gamle ståande som eit arkiv."
          checked={governance.value!.events_enabled ?? false} disabled={op.busy} onChange={event => {
            const enabled = event.currentTarget.checked;
            void op.run(async admitted => {
              const value = await host.setEventsEnabled!(channel.id, enabled);
              if (admitted()) governance.set(value);
            }, enabled ? "Arrangement er slått på." : "Arrangement er slått av. Tidlegare arrangement og svar er bevarte.");
          }} />}
        {tab === "about" && host.renderTopicSetting?.(channel.id)}
      </Section>}
      {(!manager || channel.is_personal) && tab === "about" && host.renderTopicSetting?.(channel.id)}
      {showAdvanced && <details className="sp-fold" onToggle={event => setAdvanced(event.currentTarget.open)}>
        <summary><Icon name="wrench" />Avansert</summary>
        {advanced && <>{factory}{manager && host.renderIntegration?.(channel.id)}</>}
      </details>}
      {!channel.is_personal && <div className="sp-channel-endings">
        {governs && host.hideChannel && <Row leading={<Icon name={hidden ? "eye" : "eye-off"} />} label={hidden ? "Ta fram kanalen" : "Gøym kanalen for alle"} disabled={op.busy}
          detail={hidden ? "Kjem tilbake i den vanlege kanallista" : "Ligg då under «Skjulte kanalar». Ingen mistar tilgangen."} onClick={() => void op.run(async admitted => {
            const value = await host.hideChannel!(channel.id, !governance.value!.hidden);
            if (admitted()) governance.set(value);
          }, hidden ? "Kanalen er synleg att." : "Kanalen er gøymd for alle.")} />}
        <Row tone="danger" leading={<Icon name="log-out" />} label="Forlat kanalen" detail="Meldingane dine blir ståande" onClick={() => setLeaving(true)} />
      </div>}
    </div>

    <div {...tabProps("members")}>
      {adding && canAdd ? <AddPeople host={host} channel={channel} circle={circle} members={people} onNavigate={onNavigate} onAdded={members.reload}
        onDone={() => { setAdding(false); requestAnimationFrame(() => addButton.current?.focus()); }} />
        : <Section title="Medlemmer" aria-label="Kanalmedlemmer" action={canAdd && <Button ref={addButton} variant="quiet" onClick={() => setAdding(true)}><Icon name="user-plus" />Legg til</Button>}>
          {people.length > searchable && <TextField label="Finn medlem" type="search" value={query} onChange={event => setQuery(event.target.value)} />}
          {members.failure}
          {members.value === undefined && !members.failure && <p className="sp-help" role="status">Hentar medlemmene …</p>}
          {members.value && <PeopleList people={people.filter(person => matchesPerson(person, query))} selfId={scope.owner} role={role} emptyLabel="Ingen medlemmer passar søket." menu={memberMenu} />}
        </Section>}
    </div>

    <div {...tabProps("agents")}>
      <Section title="Agentar" aria-label="Agentar i kanalen" action={circleManager && canManageAgents && onOpenChannelAgents
        && <Button variant="quiet" onClick={() => { if (agentScope.capture()()) onOpenChannelAgents(channel.id); }}>Opne agentoppsettet</Button>}>
        {canManageAgents && scopedAgents ? agentsVisited && <ChannelChatAgentsPanel api={scopedAgents} channelId={channel.id} privateChannel={channel.kind === "private"} admitted={agentTicket}
          onOpenAgent={circleManager && onOpenChannelAgents ? agentId => { if (agentScope.capture()()) onOpenChannelAgents(channel.id, agentId); } : undefined} />
          : <p>{channel.circle_id ? `Eigarar og moderatorar i kanalen vel kva agentar som får svare her.${channel.kind === "private" ? "" : " I opne kanalar kan også dei som styrer kretsen gjere det."}`
            : "Agentane høyrer til kretsane, og er ikkje med i denne kanalen."}</p>}
      </Section>
    </div>
    {op.feedback}
    {leaving && <LeaveChannel host={host} channel={channel} onClose={() => setLeaving(false)} onDone={onClose} />}
  </>;
}

/** The same question wherever a person can leave the channel. */
export function LeaveChannel({ host, channel, onClose, onDone }: {
  readonly host: Pick<CommunityHost, "selfId" | "leaveChannel">; readonly channel: Readonly<Channel>; readonly onClose: () => void; readonly onDone?: () => void;
}) {
  const scope = useCommunityViewScope(host, JSON.stringify([channel.id, channel.role]));
  const op = useOperation(scope.capture);
  return <Dialog open title={`Forlate ${channel.name}?`} closeLabel="Lukk" onClose={onClose}><div className="sp-form">
    <p>Meldingane dine blir ståande. {channel.kind === "private" ? "For å kome inn att må nokon i kanalen leggje deg til." : "Du finn kanalen att under «Opne kanalar du kan bli med i»."}</p>
    <div className="sp-form-actions"><Button variant="danger" busy={op.busy} onClick={() => void op.run(async admitted => {
      await host.leaveChannel(channel.id); if (admitted()) { onClose(); onDone?.(); }
    })}>Forlat kanalen</Button><Button onClick={onClose}>Avbryt</Button></div>
    {op.feedback}
  </div></Dialog>;
}
