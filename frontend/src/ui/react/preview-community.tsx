import { PersonCardButton } from "./person-card";
import { DestinationPage } from "./workspace-page";
import { ChannelChatAgentsPanel } from "./channel-chat-agents";
import channelSettingsCss from "./channel-settings.css";
import { Button, CheckField, Form, PersonList, SelectField, Status, TextAreaField, TextField } from "@sproyt/ui/react";
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import type { CircleChatAgentApi } from "../../chat-agents";
import type { AgentMemoryApi } from "../../agent-memory";
import type { CircleProcessApi } from "../../circle-processes";
import type { Channel, Circle, UserProfile } from "../../types";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import { MarkdownContent } from "./markdown-content";
import { directConversationTitle, existingDirectChannel } from "../../direct-conversation";
import { DirectMessagePicker, useCommunityViewScope } from "./direct-message-picker";

import type { CommunityDestination } from "../../application/management-target";
export type { CommunityDestination } from "../../application/management-target";
export interface CommunityHost {
  factoryConnection?(channelId: string, admitted: () => boolean): Promise<import("../../factory-setup").FactoryConnection>;
  connectFactory?(circleId: string, channelId: string, admitted: () => boolean): Promise<void>;
  channelGovernance?(channelId: string): Promise<import("../../channel-governance").ChannelGovernance>;
  setEventsEnabled?(channelId: string, enabled: boolean): Promise<import("../../channel-governance").ChannelGovernance>;
  hideChannel?(channelId: string, hidden: boolean): Promise<import("../../channel-governance").ChannelGovernance>;
  channelMemberRole?(channelId: string, userId: string, role: "member" | "moderator"): Promise<import("../../channel-governance").ChannelGovernance>;
  chatAgents?: CircleChatAgentApi;
  agentMemory?: AgentMemoryApi;
  circleEmojis?: import("../../circle-emojis").CircleEmojiStore;
  circleProcesses?: CircleProcessApi;
  selfId(): string | null;
  users(): Promise<UserProfile[]>;
  members(channelId: string): Promise<UserProfile[]>;
  circleMembers(circleId: string): Promise<UserProfile[]>;
  openDirect(userId: string): Promise<void>;
  createCircle(name: string): Promise<void>;
  managedCircleMembers(circleId: string): Promise<[UserProfile, Circle["role"]][]>;
  setCircleMemberRole(circleId: string, userId: string, role: "member" | "moderator"): Promise<void>;
  renameCircle(circleId: string, name: string): Promise<void>;
  createChannel(circleId: string | null, name: string, kind: "public" | "local" | "private"): Promise<void>;
  joinable(circleId: string | null): Promise<Array<{ id: string; name: string; description: string }>>;
  join(channelId: string): Promise<void>;
  leaveChannel(channelId: string): Promise<void>;
  leaveCircle(circleId: string): Promise<void>;
  deleteCircle(circleId: string): Promise<void>;
  description(channelId: string, description: string): Promise<void>;
  addMember(channelId: string, userId: string): Promise<void>;
  invite(circleId: string, channelId?: string, userId?: string): Promise<string>;
  accept(value: string): Promise<void>;
  enroll(circleId: string, email: string, name: string): Promise<{ url: string; expiresAt: string }>;
  enrollGlobal(email: string, name: string): Promise<{ url: string; expiresAt: string }>;
  renderIntegration?: (channelId: string) => ReactNode;
  renderTopicSetting?: (channelId: string) => ReactNode;
}

function useOperation(capture?: () => () => boolean) {
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const run = async (action: (admitted: () => boolean) => Promise<unknown>, success = "") => {
    const admitted = capture?.() ?? (() => true);
    if (pending.current || !admitted()) return;
    pending.current = true;
    setBusy(true); setError(""); setNotice("");
    try { await action(admitted); if (admitted()) setNotice(success); }
    catch (error) { if (admitted()) setError(error instanceof Error ? error.message : "Handlinga feila. Prøv igjen."); }
    finally { pending.current = false; if (admitted()) setBusy(false); }
  };
  return { busy, error, run, feedback: <>{error && <Status tone="error">{error}</Status>}{notice && <Status>{notice}</Status>}</> };
}

function Markdown({ text }: { text: string }) {
  return <MarkdownContent source={text} />;
}

export type ChannelSettingsSection = "about" | "members" | "agents" | "notifications";
const channelSections: Array<[ChannelSettingsSection, string]> = [["about", "Om"], ["members", "Medlemmer"], ["agents", "Agentar"], ["notifications", "Varsel"]];
export interface ChannelNotifications { enabled: boolean; busy?: boolean; error?: string; toggle(): void }

function FactorySetup({host, circle, channel}: {host: CommunityHost; circle: Readonly<Circle>; channel: Readonly<Channel>}) {
  const scope = useCommunityViewScope(host, JSON.stringify([channel.id, circle.id, circle.role]));
  const [connection, setConnection] = useState<import("../../factory-setup").FactoryConnection>();
  const op = useOperation(scope.capture);
  useEffect(() => {
    const admitted = scope.capture();
    let live = true;
    setConnection(undefined);
    void Promise.resolve().then(() => host.factoryConnection?.(channel.id, admitted)).then(value => {
      if (live && admitted()) setConnection(value);
    }).catch(() => { /* Setup discovery must never interrupt ordinary channel settings. */ });
    return () => { live = false; };
  }, [host, scope.owner, channel.id, circle.id, circle.role]);
  if (!connection?.setup_allowed || !host.connectFactory) return null;
  return <div>{connection.connected ? <Status>Programvarefabrikken er kopla til kanalen.</Status> :
    <Button variant="quiet" busy={op.busy} onClick={() => void op.run(async admitted => {
      await host.connectFactory!(circle.id, channel.id, admitted);
      if (admitted()) setConnection({connected: true, setup_allowed: true});
    }, "Programvarefabrikken er kopla til. Vel «Start fabrikksak» på ei melding.")}>Kople Programvarefabrikken til {circle.name} → {channel.name}</Button>}{op.feedback}</div>;
}

function ChannelPeople({ host, channel, snapshot, onClose, onSelectChannel, focusMemberAction = false, onOpenChannelAgents, channelNotifications, initialSection, onSectionChange }: {
  host: CommunityHost; channel: Readonly<Channel>; snapshot: ConversationSnapshot;
  onClose(): void; onSelectChannel?: (channelId: string) => void; focusMemberAction?: boolean;
  onOpenChannelAgents?: (channelId: string, agentId?: string) => void; channelNotifications?: ChannelNotifications;
  initialSection?: ChannelSettingsSection; onSectionChange?: (section: ChannelSettingsSection) => void;
}) {
  const scope = useCommunityViewScope(host, JSON.stringify([channel.id, channel.role, channel.kind, channel.circle_id, channel.is_direct]));
  const [people, setPeople] = useState<UserProfile[]>([]);
  const [eligible, setEligible] = useState<UserProfile[]>([]);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState("");
  const [description, setDescription] = useState(channel.description);
  const [loaded, setLoaded] = useState(false);
  const governanceKey = JSON.stringify([channel.id, channel.role, channel.hidden, channel.events_enabled, scope.owner]);
  const latestGovernanceKey = useRef(governanceKey);
  latestGovernanceKey.current = governanceKey;
  const [governanceState, setGovernanceState] = useState<{ key: string; value: import("../../channel-governance").ChannelGovernance }>();
  const governance = governanceState?.key === governanceKey ? governanceState.value : undefined;
  const setGovernance = (value: import("../../channel-governance").ChannelGovernance | undefined) => {
    // A mutation can refresh channel props before its promise resolves. Do not
    // overwrite the new key's authoritative read with that older callback.
    if (latestGovernanceKey.current !== governanceKey) return;
    setGovernanceState(value ? { key: governanceKey, value } : undefined);
  };
  const [governanceError, setGovernanceError] = useState("");
  const [confirmLeave, setConfirmLeave] = useState(false);
  const op = useOperation(scope.capture);
  const memberField = useRef<HTMLSelectElement>(null);
  const memberActionFocused = useRef(false);
  const [section, setSection] = useState<ChannelSettingsSection>(focusMemberAction ? "members" : initialSection ?? "about");
  const [agentsVisited, setAgentsVisited] = useState(section === "agents");
  const sectionId = useId();
  useEffect(() => { setSection(focusMemberAction ? "members" : initialSection ?? "about"); }, [initialSection, focusMemberAction]);
  useEffect(() => { if (section === "agents") setAgentsVisited(true); }, [section]);
  const circle = snapshot.circles.find(item => item.id === channel.circle_id);
  const circleManager = !!circle && ["owner", "moderator"].includes(circle.role);
  const canManageAgents = !!channel.circle_id && !channel.is_direct
    && (["owner", "moderator"].includes(channel.role) || (channel.kind !== "private" && circleManager));
  const agentScope = useCommunityViewScope(host, JSON.stringify([channel.id, channel.role, channel.kind, channel.circle_id, circle?.role]));
  const agentTicket = agentScope.capture();
  const scopedAgents = useMemo(() => host.chatAgents && agentScope.owner
    ? host.chatAgents.forOwner(agentScope.owner, agentTicket) : undefined,
    [host.chatAgents, agentScope.owner, channel.id, channel.role, channel.kind, channel.circle_id, circle?.role]);
  const chooseSection = (next: ChannelSettingsSection) => {
    if (!scope.capture()()) return;
    setSection(next); onSectionChange?.(next);
  };
  const direct = !!channel.is_direct;
  const manager = !direct && ["owner", "moderator"].includes(channel.role);
  const currentRole = governance?.members.find(member => member.user_id === scope.owner)?.role;
  const roleLabel = (id: string) => {
    const role = direct ? undefined : governance?.members.find(member => member.user_id === id)?.role;
    return role === "owner" ? "Eigar" : role === "moderator" ? "Moderator" : "";
  };
  const governanceManager = !direct && (currentRole === "owner" || currentRole === "moderator");
  useEffect(() => {
    let disposed = false, generation = 0;
    const admitted = scope.capture();
    const refresh = async () => {
      const request = ++generation;
      setGovernance(undefined);
      if (direct || !host.channelGovernance) return;
      try {
        const result = await host.channelGovernance(channel.id);
        if (!disposed && request === generation && admitted()) { setGovernance(result); setGovernanceError(""); }
      } catch (error) {
        if (!disposed && request === generation && admitted()) setGovernanceError(error instanceof Error ? error.message : "Kunne ikkje hente kanalrettane.");
      }
    };
    void refresh();
    const timer = window.setInterval(() => void refresh(), 10_000);
    window.addEventListener("focus", refresh);
    return () => { disposed = true; window.clearInterval(timer); window.removeEventListener("focus", refresh); };
  }, [channel.id, channel.role, channel.hidden, channel.events_enabled, scope.owner]);
  useEffect(() => {
    if (!focusMemberAction || section !== "members" || !loaded || op.busy || memberActionFocused.current || direct) return;
    const frame = requestAnimationFrame(() => {
      if (!memberField.current) return;
      memberActionFocused.current = true;
      memberField.current.scrollIntoView({ block: "nearest" });
      memberField.current.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusMemberAction, section, loaded, op.busy, direct]);
  const load = () => op.run(async admitted => {
    const members = await host.members(channel.id);
    if (!admitted()) return;
    setPeople(members); setLoaded(true);
    if (manager) {
      const candidates = channel.circle_id ? await host.circleMembers(channel.circle_id) : await host.users();
      if (!admitted()) return;
      setEligible(candidates.filter(person => person.id !== scope.owner && !members.some(member => member.id === person.id)));
    }
  });
  useEffect(() => { void load(); }, [channel.id, scope.owner]);
  const visible = people.filter(person => `${person.display_name} ${person.handle ?? ""}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()));
  const openPerson = (userId: string) => op.run(async admitted => {
    const existing = existingDirectChannel(snapshot.channels, userId);
    if (existing && onSelectChannel) onSelectChannel(existing.id);
    else await host.openDirect(userId);
    if (admitted()) onClose();
  });
  return <>
    {!direct && <div role="tablist" aria-label="Kanalinnstillingar" className="sp-channel-section-nav">
      {channelSections.map(([id, label], index) => <Button key={id} id={`${sectionId}-tab-${id}`} role="tab" variant="quiet"
        aria-selected={section === id} aria-controls={`${sectionId}-panel-${id}`} tabIndex={section === id ? 0 : -1}
        onClick={() => chooseSection(id)} onKeyDown={event => {
          const next = event.key === "ArrowRight" ? (index + 1) % 4 : event.key === "ArrowLeft" ? (index + 3) % 4 : event.key === "Home" ? 0 : event.key === "End" ? 3 : null;
          if (next === null) return;
          const nextSection = channelSections[next];
          if (!nextSection) return;
          event.preventDefault(); chooseSection(nextSection[0]);
          document.getElementById(`${sectionId}-tab-${nextSection[0]}`)?.focus();
        }}>{label}</Button>)}
    </div>}
    {direct ? <section aria-label="Om samtalen">
      <h3 className="sp-direct-conversation-heading">{directConversationTitle(channel, people)}</h3>
      <p className="sp-direct-conversation-kind">{channel.direct_user_id ? "Direktemelding" : "Gruppesamtale"}</p>
      <p>Dette er ei samtale mellom medlemmene nedanfor. Vanlege kanaltypar og kanalroller gjeld ikkje her.</p>
      <p>Om du nemner ein ny person med @, kan du starte ei ny gruppesamtale. Den opphavlege samtalen og meldingane hennar blir bevarte.</p>
      {host.renderTopicSetting?.(channel.id)}
    </section> : <section aria-label="Kanalomtale" role="tabpanel" id={`${sectionId}-panel-about`} aria-labelledby={`${sectionId}-tab-about`} hidden={section !== "about"} tabIndex={0}>
      <h3>Om {channel.name}</h3>
      {governance?.hidden && <p>Kanalen er gøymd for alle. Medlemskap, meldingar og varsel er bevarte.</p>}
      {governanceManager && host.hideChannel && <section aria-label="Synlegheit for kanalen">
        <Button variant="quiet" disabled={op.busy} onClick={() => void op.run(async admitted => {
          const hidden = !governance!.hidden;
          const result = await host.hideChannel!(channel.id, hidden);
          if (admitted()) setGovernance(result);
        }, governance?.hidden ? "Kanalen er synleg att." : "Kanalen er gøymd for alle.")}>{governance?.hidden ? "Ta fram kanal" : "Gøym kanalen for alle"}</Button>
        <p>Gøymde kanalar ligg under «Andre kanalar» i sin eigen krets. Ta fram kanalen her for å vise han i den vanlege kanallista att. Varsel og tilgang blir bevarte.</p>
      </section>}
      {governanceError && <Status tone="error">{governanceError}</Status>}
      {governanceManager && !channel.is_personal && host.setEventsEnabled && <section className="sp-settings-group" aria-label="Arrangement i kanalen">
        <h3>Arrangement</h3>
        <CheckField toggle label="Arrangement" hint="Vis arrangementsoversikt og filter i denne kanalen. Når du slår av, blir arrangement, bilete og svar bevarte som eit lesbart arkiv." checked={governance!.events_enabled ?? false} disabled={op.busy} onChange={event => {
          const enabled = event.currentTarget.checked;
          void op.run(async admitted => {
            const result = await host.setEventsEnabled!(channel.id, enabled);
            if (admitted()) setGovernance(result);
          }, enabled ? "Arrangement er slått på." : "Arrangement er slått av. Tidlegare arrangement og svar er bevarte.");
        }} />
      </section>}
      {channel.description ? <Markdown text={channel.description} /> : <p>Ingen kanalomtale enno.</p>}
      {channel.role === "owner" && <Form onSubmit={event => { event.preventDefault(); void op.run(() => host.description(channel.id, description), "Omtalen er lagra."); }}>
        <TextAreaField label="Kanalomtale (Markdown)" id="community-description" value={description} onChange={event => setDescription(event.target.value)} rows={4} />
        <Button type="submit" variant="primary" busy={op.busy}>Lagre omtale</Button>
      </Form>}
      {section === "about" && host.renderTopicSetting?.(channel.id)}
      {section === "about" && circle?.role === "owner" && <FactorySetup
        key={JSON.stringify([scope.owner, channel.id, circle.role])} host={host} circle={circle} channel={channel} />}
    </section>}
    <section aria-label="Kanalmedlemmer" role={direct ? undefined : "tabpanel"} id={`${sectionId}-panel-members`} aria-labelledby={direct ? undefined : `${sectionId}-tab-members`} hidden={!direct && section !== "members"} tabIndex={0}>
    {!direct && <h3>Medlemmer</h3>}
    <TextField label={direct ? "Finn medlem" : "Finn kanalmedlem"} type="search" value={query} onChange={event => setQuery(event.target.value)} />
    {(!direct || op.error) && <Button variant="quiet" onClick={() => void load()} busy={op.busy}>{direct ? "Prøv igjen" : "Last personlista på nytt"}</Button>}
    {!loaded && !op.error && <Status>Hentar medlemmer …</Status>}
    {loaded && <PersonList people={visible.map(person => ({ id: person.id, name: person.display_name, detail: [roleLabel(person.id), person.handle ? `@${person.handle}` : "", person.status_emoji, person.status_text].filter(Boolean).join(" · ") }))}
      emptyLabel="Ingen personar passar søket." actions={person => <>
        <PersonCardButton id={person.id} name={person.name} />
        {person.id !== scope.owner && <Button className="sp-community-direct" variant="quiet" aria-label={`${existingDirectChannel(snapshot.channels, person.id) ? "Opne" : "Start"} samtale med ${person.name}`} title={`${existingDirectChannel(snapshot.channels, person.id) ? "Opne" : "Start"} samtale med ${person.name}`} disabled={op.busy} onClick={() => void openPerson(person.id)}>↗</Button>}
        {(() => {
          const role = governance?.members.find(member => member.user_id === person.id)?.role;
          if (!role || direct) return null;
          const grant = governanceManager && role !== "owner" && role !== "moderator";
          const revoke = role === "moderator" && (currentRole === "owner" || (person.id === scope.owner && currentRole === "moderator"));
          return <>{(grant || revoke) && host.channelMemberRole && <Button variant="quiet" disabled={op.busy}
              aria-label={grant ? `Gjer ${person.name} til moderator` : person.id === scope.owner ? "Tre ut som moderator" : `Fjern moderatorrettar for ${person.name}`} onClick={() => void op.run(async admitted => {
              setGovernance(undefined);
              const result = await host.channelMemberRole!(channel.id, person.id, grant ? "moderator" : "member");
              if (admitted()) setGovernance(result);
            }, grant ? "Moderatorrettane er tildelte." : "Moderatorrettane er fjerna.")}>{grant ? "Gjer til moderator" : person.id === scope.owner ? "Tre ut som moderator" : "Fjern moderator"}</Button>}</>;
        })()}
      </>} />}

    {manager && <section className="sp-form" aria-label="Legg til kanalmedlem">
      <h3>Legg til kanalmedlem</h3>
      <SelectField label="Vel person" ref={memberField} id="community-member" value={selected} onChange={event => setSelected(event.target.value)}><option value="">Vel person</option>{eligible.map(person => <option key={person.id} value={person.id}>{person.display_name}</option>)}</SelectField>
      <div className="sp-form-actions"><Button variant="primary" disabled={!selected || op.busy} onClick={() => void op.run(async admitted => {
        await host.addMember(channel.id, selected);
        if (!admitted()) return;
        const members = await host.members(channel.id);
        if (!admitted()) return;
        setPeople(members); setEligible(eligible.filter(person => person.id !== selected)); setSelected("");
      }, "Personen er lagd til.")}>Legg til</Button>
      {channel.circle_id && <Button disabled={!selected || op.busy} onClick={() => void op.run(() => host.invite(channel.circle_id!, channel.id, selected), "Invitasjonen er sendt i direktemelding.")}>Inviter i direktemelding</Button>}</div>
    </section>}
    </section>
    {!direct && <section hidden={section !== "about"}>
      <Button variant="danger" disabled={op.busy} onClick={() => setConfirmLeave(true)}>Forlat kanalen</Button>
      {confirmLeave && <div role="group" aria-label="Stadfest at du vil forlate kanalen"><p>Vil du forlate {channel.name}? Meldingane dine blir ståande.</p><Button onClick={() => setConfirmLeave(false)}>Avbryt</Button><Button variant="danger" disabled={op.busy} onClick={() => void op.run(async admitted => { await host.leaveChannel(channel.id); if (admitted()) onClose(); })}>Ja, forlat kanalen</Button></div>}
    </section>}
    {!direct && <section aria-label="Agentar i kanalen" role="tabpanel" id={`${sectionId}-panel-agents`} aria-labelledby={`${sectionId}-tab-agents`} hidden={section !== "agents"} tabIndex={0}>
      <h3>Agentar</h3>
      {canManageAgents && scopedAgents ? <>
        {(agentsVisited || section === "agents") && <ChannelChatAgentsPanel api={scopedAgents} channelId={channel.id} privateChannel={channel.kind === "private"} admitted={agentTicket}
          onOpenAgent={circleManager && onOpenChannelAgents ? agentId => { if (agentScope.capture()()) onOpenChannelAgents(channel.id, agentId); } : undefined} />}
      </> : <p>{channel.circle_id ? "Agenttilgang krev kanalrolle som eigar eller moderator. I opne kretskanalar kan kretsleiinga òg administrere tilgangen." : "Kretsagentar er tilgjengelege i kanalar som høyrer til ein vennekrets."}</p>}
      {circleManager && canManageAgents && onOpenChannelAgents && <Button variant="quiet" onClick={() => { if (agentScope.capture()()) onOpenChannelAgents(channel.id); }}>Opne agentoppsett for denne kanalen</Button>}
    </section>}
    {!direct && <section aria-label="Dine varsel for denne kanalen" role="tabpanel" id={`${sectionId}-panel-notifications`} aria-labelledby={`${sectionId}-tab-notifications`} hidden={section !== "notifications"} tabIndex={0}>
      <h3>Dine varsel for denne kanalen</h3>
      {channelNotifications?.error && <Status tone="error">{channelNotifications.error}</Status>}
      {channelNotifications ? <><p>{channelNotifications.enabled ? "Varsel er på for denne kanalen." : "Varsel er av for denne kanalen."}</p>
        <Button variant="quiet" disabled={channelNotifications.busy} aria-pressed={channelNotifications.enabled}
          onClick={() => { if (scope.capture()()) channelNotifications.toggle(); }}>{channelNotifications.enabled ? "Slå av kanalvarsel" : "Slå på kanalvarsel"}</Button></>
        : <p>Kanalvarsel er ikkje tilgjengelege her enno.</p>}
    </section>}
    {manager && <div hidden={section !== "about"}>{host.renderIntegration?.(channel.id)}</div>}
    {op.feedback}
  </>;
}

function CreateCircle({ host, onClose }: { host: CommunityHost; onClose(): void }) {
  const [name, setName] = useState(""); const op = useOperation();
  return <Form onSubmit={event => { event.preventDefault(); void op.run(async () => { await host.createCircle(name.trim()); onClose(); }); }}>
    <p>Prat blir laga automatisk.</p>
    <TextField label="Namn på vennekrets" value={name} required minLength={2} onChange={event => setName(event.target.value)} />
    <Button type="submit" variant="primary" busy={op.busy} disabled={name.trim().length < 2}>Opprett vennekrets</Button>{op.feedback}
  </Form>;
}

function CirclePeople({ host, circle }: { host: CommunityHost; circle: Readonly<Circle> }) {
  const [members,setMembers]=useState<[UserProfile,Circle["role"]][]>([]); const [loaded,setLoaded]=useState(false); const op=useOperation();
  const load=async()=>{setMembers(await host.managedCircleMembers(circle.id));setLoaded(true);};
  useEffect(()=>{void op.run(load);},[circle.id]);
  return <section aria-label="Kretsmedlemmer og roller"><p>Moderatorar kan slette meldingar i opne kretskanalar dei deltek i og konfigurere kretsagentar. Private kanalar har eigne rettar.</p>
    <Button variant="quiet" busy={op.busy} onClick={()=>void op.run(load)}>Last medlemslista på nytt</Button>
    {loaded && <PersonList people={members.map(([person,role])=>({id:person.id,name:person.display_name,detail:role==="owner"?"Eigar":role==="moderator"?"Moderator":"Medlem"}))}
      emptyLabel="Ingen medlemmer." actions={item=>{
        const [person,role]=members.find(([person])=>person.id===item.id)!;
        return <><PersonCardButton id={person.id} name={person.display_name} />
          {circle.role==="owner" && person.kind==="human" && role!=="owner" && <Button variant="quiet" disabled={op.busy}
          aria-label={role==="moderator"?`Fjern moderatorrolla frå ${person.display_name}`:`Gjer ${person.display_name} til moderator`}
          onClick={()=>void op.run(async()=>{await host.setCircleMemberRole(circle.id,person.id,role==="moderator"?"member":"moderator");await load();},"Rolla er oppdatert.")}>{role==="moderator"?"Fjern moderator":"Gjer til moderator"}</Button>}</>;
      }} />}{op.feedback}</section>;
}

function RenameCircle({ host, circle, onClose }: { host: CommunityHost; circle: Readonly<Circle>; onClose(): void }) {
  const [name, setName] = useState(circle.name);
  const field = useRef<HTMLInputElement>(null);
  const op = useOperation();
  useEffect(() => { const frame = requestAnimationFrame(() => { field.current?.focus(); field.current?.select(); }); return () => cancelAnimationFrame(frame); }, []);
  if (circle.role !== "owner") return <Status>Berre eigaren kan endre kretsnamnet.</Status>;
  const valid = name.trim().length > 0 && [...name.trim()].length <= 120;
  return <Form onSubmit={event => { event.preventDefault(); void op.run(async () => { await host.renameCircle(circle.id, name); onClose(); }); }}>
    <TextField ref={field} label="Kretsnamn" hint="1–120 teikn" value={name} required disabled={op.busy} onChange={event => setName(event.target.value)} />
    <div className="sp-form-actions"><Button type="submit" variant="primary" busy={op.busy} disabled={!valid}>Lagre namn</Button>
      <Button variant="quiet" onClick={onClose}>Avbryt</Button></div>{op.feedback}
  </Form>;
}

function ScopeChannels({ host, circle, channels, onClose, onNavigate, onSelectChannel, createOnly = false }: {
  host: CommunityHost; circle?: Readonly<Circle>; channels: readonly Readonly<Channel>[]; onClose(): void; onNavigate(destination: CommunityDestination): void;
  onSelectChannel?: (channelId: string) => void; createOnly?: boolean;
}) {
  const [name, setName] = useState(""); const [kind, setKind] = useState<"public" | "local" | "private">("private");
  const nameField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!createOnly) return;
    // React autofocus precedes native showModal(), which otherwise focuses
    // the dialog's close button. Focus once after the modal is open.
    const frame = requestAnimationFrame(() => nameField.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [createOnly]);
  const [joinable, setJoinable] = useState<Array<{ id: string; name: string; description: string }>>();
  const [confirm, setConfirm] = useState(false);
  const circleId = circle?.id ?? null;
  const scope = useCommunityViewScope(host, circleId ?? "Felles");
  const op = useOperation(scope.capture);
  const load = () => op.run(async admitted => {
    const channels = await host.joinable(circleId);
    if (admitted()) setJoinable(channels);
  });
  useEffect(() => { if (!createOnly && scope.owner) void load(); }, [circleId, createOnly, scope.owner]);
  const scopeName = circle?.name ?? "Felles";
  return <>
    {!createOnly && <><h3>Kanalar du er med i</h3><div className="sp-community-channel-list">{channels.filter(channel => !channel.is_direct && !channel.is_personal && channel.circle_id === circleId).map(channel => <div className="sp-community-channel-row" key={channel.id}>
      <Button variant="quiet" onClick={() => onSelectChannel ? onSelectChannel(channel.id) : onNavigate({ kind: "channel", channelId: channel.id })}><span># {channel.name}</span><span>{onSelectChannel ? "Gå inn" : "Vis medlemmer"}</span></Button>
      {onSelectChannel && <Button variant="quiet" aria-label={`Medlemmer i ${channel.name}`} title={`Medlemmer i ${channel.name}`} onClick={() => onNavigate({ kind: "channel", channelId: channel.id })}><span aria-hidden="true">⋯</span></Button>}
    </div>)}</div></>}
    {!createOnly && <section aria-label="Finn opne kanalar"><h3>Finn opne kanalar</h3>
      <Button onClick={() => void load()} busy={op.busy}>Last kanalar på nytt</Button>
      {!joinable && !op.error && <Status>Hentar opne kanalar …</Status>}
      {joinable?.length === 0 && !op.busy && !op.error && <p>Ingen fleire opne kanalar akkurat no.</p>}
      {joinable?.map(channel => <section key={channel.id}><h4>{channel.name}</h4><Markdown text={channel.description} />
        <Button disabled={op.busy} onClick={() => void op.run(async admitted => {
          await host.join(channel.id);
          // The routed host opens the joined channel after refreshing memberships.
          if (!onSelectChannel && admitted()) onClose();
        })}>Bli med i {channel.name}</Button>
      </section>)}
    </section>}
    {onSelectChannel && !createOnly ? <Button variant="quiet" onClick={() => onNavigate({ kind: "create-channel", circleId: circle?.id ?? null })}>Ny kanal i {scopeName}</Button> : <section aria-label="Ny kanal">{!createOnly && <h3>Ny kanal i {scopeName}</h3>}<Form onSubmit={event => { event.preventDefault(); void op.run(async () => { await host.createChannel(circle?.id ?? null, name.trim(), kind); onClose(); }); }}>
      <TextField ref={nameField} label="Kanalnamn" value={name} required onChange={event => setName(event.target.value)} />
      <SelectField label="Kanaltype" id="community-kind" value={kind} onChange={event => setKind(event.target.value as typeof kind)}><option value="private">Privat</option><option value="public">Open</option><option value="local">Lokal</option></SelectField>
      <Button type="submit" variant="primary" busy={op.busy} disabled={!name.trim()}>Opprett kanal</Button>
    </Form></section>}
    {!createOnly && !circle && <section aria-label="Registreringsinvitasjon til Sprøyt"><h3>Inviter ny brukar til Sprøyt</h3>
      <Button onClick={() => onNavigate({ kind: "global-invite" })}>Lag registreringsinvitasjon</Button>
    </section>}
    {!createOnly && circle && <>
      <Button variant="danger" disabled={op.busy} onClick={() => setConfirm(true)}>{circle.role === "owner" ? "Slett vennekrets" : "Forlat vennekrets"}</Button>
      {confirm && <div role="group" aria-label="Stadfest kretsendring"><p>{circle.role === "owner" ? `Slett ${circle.name} og all chat- og prosesshistorikk permanent?` : `Forlat ${circle.name}? Du mistar tilgang til kanalane i kretsen.`}</p><Button onClick={() => setConfirm(false)}>Avbryt</Button><Button variant="danger" disabled={op.busy} onClick={() => void op.run(async () => { await (circle.role === "owner" ? host.deleteCircle(circle.id) : host.leaveCircle(circle.id)); onClose(); })}>Ja, {circle.role === "owner" ? "slett kretsen" : "forlat kretsen"}</Button></div>}</>}
    {op.feedback}
  </>;
}

function CircleAdmin({ host, circles, onSelect }: { host: CommunityHost; circles: readonly Readonly<Circle>[]; onSelect(circleId: string): void }) {
  const [token, setToken] = useState(""); const op = useOperation();
  return <><Form onSubmit={event => { event.preventDefault(); void op.run(async () => { await host.accept(token); setToken(""); }, "Invitasjonen er godteken. Samtalane blir lasta inn."); }}>
    <TextField label="Invitasjonskode eller lenkje" value={token} onChange={event => setToken(event.target.value)} required />
    <Button type="submit" variant="primary" busy={op.busy} disabled={!token.trim()}>Godta invitasjon</Button>
  </Form>{circles.map(circle => <section key={circle.id}><h3>{circle.name}</h3><Button onClick={() => onSelect(circle.id)}>Administrer {circle.name}</Button></section>)}{op.feedback}</>;
}

function Invite({ host, circle }: { host: CommunityHost; circle: Readonly<Circle> }) {
  const [people, setPeople] = useState<UserProfile[]>([]); const [query, setQuery] = useState("");
  const [email, setEmail] = useState(""); const [name, setName] = useState(""); const [url, setUrl] = useState(""); const [expires, setExpires] = useState("");
  const op = useOperation();
  const load = () => op.run(async () => {
    const [users, members] = await Promise.all([host.users(), host.circleMembers(circle.id)]);
    setPeople(users.filter(person => person.id !== host.selfId() && !members.some(member => member.id === person.id)));
  });
  useEffect(() => { void load(); }, [circle.id]);
  if (!["owner", "moderator"].includes(circle.role)) return <Status>Berre eigarar og moderatorar kan invitere til vennekretsen.</Status>;
  return <>
    <h3>Inviter ein person som er på Sprøyt</h3>
    <TextField label="Finn person å invitere" type="search" value={query} onChange={event => setQuery(event.target.value)} />
    <Button busy={op.busy} onClick={() => void load()}>Last personlista på nytt</Button>
    <PersonList people={people.filter(person => `${person.display_name} ${person.handle ?? ""}`.toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(person => ({ id: person.id, name: person.display_name }))} emptyLabel="Ingen nye personar passar søket." actions={person => <Button disabled={op.busy} onClick={() => void op.run(() => host.invite(circle.id, undefined, person.id), `Invitasjonen til ${person.name} er sendt i direktemelding.`)}>Inviter {person.name}</Button>} />
    <h3>Del invitasjonslenkje</h3><Button busy={op.busy} onClick={() => void op.run(async () => { setUrl(await host.invite(circle.id)); setExpires(""); }, "Invitasjonslenkja er klar.")}>Lag kretslenkje</Button>
    <h3>Inviter på e-post</h3><p>For både nye og eksisterande brukarar. Invitasjonen gjev medlemskap i denne kretsen.</p><Form onSubmit={event => { event.preventDefault(); void op.run(async () => { const result = await host.enroll(circle.id, email.trim(), name.trim()); setUrl(result.url); setExpires(result.expiresAt); }, "Invitasjonen er sendt på e-post."); }}>
      <TextField label="E-postadresse" type="email" required value={email} onChange={event => setEmail(event.target.value)} />
      <TextField label="Namn (valfritt for nye brukarar)" value={name} onChange={event => setName(event.target.value)} />
      <Button type="submit" variant="primary" busy={op.busy}>Send invitasjon</Button>
    </Form>
    {url && <section aria-label="Invitasjonslenkje"><TextField label="Invitasjonslenkje" readOnly value={url} onFocus={event => event.target.select()} />{expires && <p>Gyldig til {new Date(expires).toLocaleString("nn-NO")}</p>}
      <Button onClick={() => void op.run(() => navigator.clipboard.writeText(url), "Lenkja er kopiert.")}>Kopier lenkje</Button>
      {typeof navigator.share === "function" && <Button onClick={() => void op.run(async () => { try { await navigator.share({ title: `Invitasjon til ${circle.name}`, url }); } catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) throw error; } })}>Del lenkje</Button>}
    </section>}{op.feedback}
  </>;
}

function GlobalInvite({ host }: { host: CommunityHost }) {
  const [email, setEmail] = useState(""); const [name, setName] = useState(""); const [url, setUrl] = useState(""); const [expires, setExpires] = useState("");
  const op = useOperation();
  return <>
    <p>Invitasjonen gjev tilgang til Sprøyt og Felles.</p>
    <Form onSubmit={event => { event.preventDefault(); void op.run(async () => { const result = await host.enrollGlobal(email.trim(), name.trim()); setUrl(result.url); setExpires(result.expiresAt); }, "Registreringsinvitasjonen er sendt på e-post."); }}>
      <TextField label="E-postadresse" type="email" required value={email} onChange={event => setEmail(event.target.value)} />
      <TextField label="Namn på ny brukar" value={name} onChange={event => setName(event.target.value)} />
      <Button type="submit" variant="primary" busy={op.busy}>Send registreringsinvitasjon</Button>
    </Form>
    {url && <section aria-label="Invitasjonslenkje"><TextField label="Invitasjonslenkje" readOnly value={url} onFocus={event => event.target.select()} />{expires && <p>Gyldig til {new Date(expires).toLocaleString("nn-NO")}</p>}
      <Button onClick={() => void op.run(() => navigator.clipboard.writeText(url), "Lenkja er kopiert.")}>Kopier lenkje</Button>
      {typeof navigator.share === "function" && <Button onClick={() => void op.run(async () => { try { await navigator.share({ title: "Invitasjon til Sprøyt", url }); } catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) throw error; } })}>Del lenkje</Button>}
    </section>}{op.feedback}
  </>;
}

export function PreviewCommunity({ destination, snapshot, host, onClose, onNavigate, onSelectChannel, focusMemberAction, onOpenChannelAgents, channelNotifications, initialSection, onSectionChange }: {
  destination: CommunityDestination; snapshot: ConversationSnapshot; host: CommunityHost; onClose(): void; onNavigate(destination: CommunityDestination): void;
  onSelectChannel?: (channelId: string) => void;
  focusMemberAction?: boolean;
  onOpenChannelAgents?: (channelId: string, agentId?: string) => void; channelNotifications?: ChannelNotifications;
  initialSection?: ChannelSettingsSection; onSectionChange?: (section: ChannelSettingsSection) => void;
}) {
  const circle = "circleId" in destination ? snapshot.circles.find(item => item.id === destination.circleId) : undefined;
  const channel = destination.kind === "channel" ? snapshot.channels.find(item => item.id === destination.channelId) : undefined;
  const title = destination.kind === "circle-members" ? "Kretsmedlemmer og roller" : destination.kind === "rename-circle" ? "Endre kretsnamn" : destination.kind === "create-channel" ? `Ny kanal i ${circle?.name ?? "Felles"}` : destination.kind === "people" ? "Ny direktemelding" : destination.kind === "channel" ? channel?.is_direct ? "Om samtalen" : `Kanaldetaljar: ${channel?.name ?? "Kanal"}` : destination.kind === "create-circle" ? "Ny vennekrets" : destination.kind === "circles" ? "Kretsadministrasjon og invitasjonskode" : destination.kind === "global-channels" ? "Kanalar i Felles" : destination.kind === "global-invite" ? "Inviter ny brukar til Sprøyt" : destination.kind === "channels" ? `Kanalar i ${circle?.name ?? "vennekretsen"}` : `Inviter til ${circle?.name ?? "vennekretsen"}`;
  return <DestinationPage open title={title} closeLabel="Lukk" onClose={onClose} focusHeading={!focusMemberAction}>
    <div className="sp-community-dialog">
      <style>{channelSettingsCss}</style>
      {destination.kind === "people" && <DirectMessagePicker key={host.selfId()} host={host} snapshot={snapshot} onClose={onClose} onSelectChannel={onSelectChannel} />}
      {destination.kind === "channel" && (channel ? <ChannelPeople key={`${host.selfId()}:${channel.id}:${channel.role}:${channel.kind}:${channel.is_direct}:${snapshot.circles.find(item => item.id === channel.circle_id)?.role}`} host={host} channel={channel} snapshot={snapshot} onClose={onClose} onSelectChannel={onSelectChannel} focusMemberAction={focusMemberAction} onOpenChannelAgents={onOpenChannelAgents} channelNotifications={channelNotifications} initialSection={initialSection} onSectionChange={onSectionChange} /> : <Status>Kanalen er ikkje lenger tilgjengeleg.</Status>)}
      {destination.kind === "create-circle" && <CreateCircle host={host} onClose={onClose} />}
      {destination.kind === "circle-members" && circle && <CirclePeople host={host} circle={circle} />}
      {destination.kind === "rename-circle" && (circle ? <RenameCircle host={host} circle={circle} onClose={onClose} /> : <Status>Kretsen er ikkje lenger tilgjengeleg.</Status>)}
      {destination.kind === "circles" && <CircleAdmin host={host} circles={snapshot.circles} onSelect={circleId => onNavigate({ kind: "channels", circleId })} />}
      {destination.kind === "global-channels" && <ScopeChannels host={host} channels={snapshot.channels} onClose={onClose} onNavigate={onNavigate} onSelectChannel={onSelectChannel} />}
      {destination.kind === "create-channel" && (!destination.circleId || circle) && <ScopeChannels createOnly host={host} circle={circle} channels={snapshot.channels} onClose={onClose} onNavigate={onNavigate} />}
      {destination.kind === "global-invite" && <GlobalInvite host={host} />}
      {destination.kind === "channels" && circle && <ScopeChannels host={host} circle={circle} channels={snapshot.channels} onClose={onClose} onNavigate={onNavigate} onSelectChannel={onSelectChannel} />}
      {destination.kind === "invite" && circle && <Invite host={host} circle={circle} />}
    </div>
  </DestinationPage>;
}
