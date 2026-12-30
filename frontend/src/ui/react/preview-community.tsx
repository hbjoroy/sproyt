import { DestinationPage } from "./workspace-page";
import { ChannelDirectory, NewChannel } from "./channel-directory";
import { ChannelPage, DirectConversationPage, type ChannelNotifications, type ChannelSettingsSection } from "./channel-page";
import { CircleMembers } from "./circle-page";
import { useOperation } from "./use-operation";
import { Icon } from "./icons";
import channelSettingsCss from "./channel-settings.css";
import { Button, Form, PersonList, Section, Status, TextField } from "@sproyt/ui/react";
import { eventDate, eventMoment } from "../../event-time";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { CircleChatAgentApi } from "../../chat-agents";
import type { AgentMemoryApi } from "../../agent-memory";
import type { CircleProcessApi } from "../../circle-processes";
import type { Circle, UserProfile } from "../../types";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import { DirectMessagePicker } from "./direct-message-picker";

import type { CommunityDestination } from "../../application/management-target";
export type { CommunityDestination } from "../../application/management-target";
export type { ChannelNotifications, ChannelSettingsSection } from "./channel-page";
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
  createChannel(circleId: string | null, name: string, kind: "public" | "local" | "private", purpose?: string): Promise<void>;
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

function CreateCircle({ host, onClose }: { host: CommunityHost; onClose(): void }) {
  const [name, setName] = useState(""); const op = useOperation();
  return <Form onSubmit={event => { event.preventDefault(); void op.run(async () => { await host.createCircle(name.trim()); onClose(); }); }}>
    <TextField label="Namn på vennekrets" hint="Kretsen får ein kanal som heiter «Prat», så de kan byrje med ein gong. Etterpå inviterer du folk og lagar fleire kanalar." autoFocus value={name} required minLength={2} onChange={event => setName(event.target.value)} />
    {op.feedback}
    <div className="sp-form-actions"><Button type="submit" variant="primary" busy={op.busy} disabled={name.trim().length < 2}>Opprett vennekrets</Button>
      <Button variant="quiet" onClick={onClose}>Avbryt</Button></div>
  </Form>;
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

function CircleAdmin({ host, circles, onSelect }: { host: CommunityHost; circles: readonly Readonly<Circle>[]; onSelect(circleId: string): void }) {
  const [token, setToken] = useState(""); const op = useOperation();
  return <><Form onSubmit={event => { event.preventDefault(); void op.run(async () => { await host.accept(token); setToken(""); }, "Invitasjonen er godteken. Samtalane blir lasta inn."); }}>
    <TextField label="Invitasjonskode eller lenkje" value={token} onChange={event => setToken(event.target.value)} required />
    <Button type="submit" variant="primary" busy={op.busy} disabled={!token.trim()}>Godta invitasjon</Button>
  </Form>{circles.map(circle => <section key={circle.id}><h3>{circle.name}</h3><Button onClick={() => onSelect(circle.id)}>Administrer {circle.name}</Button></section>)}{op.feedback}</>;
}

/** A link someone else will open. It is shown where it was made, ready to copy. */
function InvitationLink({ url, expires, subject }: { url: string; expires?: string; subject: string }) {
  const op = useOperation();
  const end = expires ? eventMoment(expires) : null, label = expires ? "Lenkja i e-posten" : "Invitasjonslenkje";
  return <section className="sp-invitation-link" aria-label={label}>
    <TextField label={label} readOnly value={url} hint={expires && end ? `Kjem ikkje e-posten fram, kan du sende lenkja sjølv. Ho gjeld til ${eventDate(expires)} kl. ${end.time}.` : undefined} onFocus={event => event.target.select()} />
    <div className="sp-form-actions"><Button onClick={() => void op.run(() => navigator.clipboard.writeText(url), "Lenkja er kopiert.")}>Kopier lenkje</Button>
      {typeof navigator.share === "function" && <Button variant="quiet" onClick={() => void op.run(async () => { try { await navigator.share({ title: `Invitasjon til ${subject}`, url }); } catch (error) { if (!(error instanceof DOMException && error.name === "AbortError")) throw error; } })}>Del lenkje</Button>}</div>
    {op.feedback}
  </section>;
}

const firstPeople = 6;
function Invite({ host, circle }: { host: CommunityHost; circle: Readonly<Circle> }) {
  const [people, setPeople] = useState<UserProfile[] | null>(null); const [query, setQuery] = useState(""); const [everyone, setEveryone] = useState(false);
  const [invited, setInvited] = useState<ReadonlySet<string>>(new Set());
  const [email, setEmail] = useState(""); const [name, setName] = useState("");
  const [link, setLink] = useState(""); const [sent, setSent] = useState<{ url: string; expires: string } | null>(null);
  const directory = useOperation(), direct = useOperation(), shared = useOperation(), mail = useOperation();
  const load = () => directory.run(async () => {
    const [users, members] = await Promise.all([host.users(), host.circleMembers(circle.id)]);
    setPeople(users.filter(person => person.id !== host.selfId() && !members.some(member => member.id === person.id)));
  });
  useEffect(() => { void load(); }, [circle.id]);
  if (!["owner", "moderator"].includes(circle.role)) return <Status>Berre eigarar og moderatorar kan invitere til vennekretsen.</Status>;
  const found = (people ?? []).filter(person => `${person.display_name} ${person.handle ?? ""}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const shown = everyone || query.trim() ? found : found.slice(0, firstPeople);
  return <>
    <Section title="Folk på Sprøyt" description="Dei får invitasjonen som direktemelding frå deg.">
      <TextField label="Finn person å invitere" type="search" value={query} onChange={event => setQuery(event.target.value)} />
      {directory.error ? <>{directory.feedback}<Button busy={directory.busy} onClick={() => void load()}>Prøv igjen</Button></> : !people ? <Status>Hentar folk …</Status>
        : <PersonList people={shown.map(person => ({ id: person.id, name: person.display_name }))} emptyLabel={people.length ? "Ingen passar søket." : "Alle på Sprøyt er med i kretsen alt."}
          actions={person => invited.has(person.id) ? <span className="sp-help">Invitert</span> : <Button variant="quiet" aria-label={`Inviter ${person.name}`} disabled={direct.busy}
            onClick={() => void direct.run(async () => { await host.invite(circle.id, undefined, person.id); setInvited(previous => new Set([...previous, person.id])); }, `Invitasjonen til ${person.name} er sendt i direktemelding.`)}>Inviter</Button>} />}
      {shown.length < found.length && <Button variant="quiet" onClick={() => setEveryone(true)}>Vis alle {found.length}</Button>}
      {direct.feedback}
    </Section>
    <Section title="Invitasjonslenkje" description={`Alle som får lenkja, kan bli med i ${circle.name} dei neste sju dagane.`}>
      {link ? <InvitationLink url={link} subject={circle.name} /> : <Button busy={shared.busy} onClick={() => void shared.run(async () => setLink(await host.invite(circle.id)))}>Lag kretslenkje</Button>}
      {shared.feedback}
    </Section>
    <Section title="Inviter på e-post" description="Til éin person, anten han er på Sprøyt frå før eller ikkje.">
      <Form onSubmit={event => { event.preventDefault(); void mail.run(async () => { const result = await host.enroll(circle.id, email.trim(), name.trim()); setSent({ url: result.url, expires: result.expiresAt }); }, "Invitasjonen er sendt på e-post."); }}>
        <TextField label="E-postadresse" type="email" autoComplete="off" required value={email} onChange={event => setEmail(event.target.value)} />
        <TextField label="Namn (valfritt)" hint="Blir brukt når personen er ny på Sprøyt." autoComplete="off" value={name} onChange={event => setName(event.target.value)} />
        <Button type="submit" variant="primary" busy={mail.busy}>Send invitasjon</Button>
      </Form>
      {mail.feedback}{sent && <InvitationLink url={sent.url} expires={sent.expires} subject={circle.name} />}
    </Section>
  </>;
}

function GlobalInvite({ host }: { host: CommunityHost }) {
  const [email, setEmail] = useState(""); const [name, setName] = useState(""); const [sent, setSent] = useState<{ url: string; expires: string } | null>(null);
  const op = useOperation();
  return <>
    <p className="sp-help">Den du inviterer, får tilgang til Sprøyt og kanalane i Felles. Vennekretsar må ein inviterast til for seg.</p>
    <Form onSubmit={event => { event.preventDefault(); void op.run(async () => { const result = await host.enrollGlobal(email.trim(), name.trim()); setSent({ url: result.url, expires: result.expiresAt }); }, "Invitasjonen er sendt på e-post."); }}>
      <TextField label="E-postadresse" type="email" autoComplete="off" required value={email} onChange={event => setEmail(event.target.value)} />
      <TextField label="Namn (valfritt)" autoComplete="off" value={name} onChange={event => setName(event.target.value)} />
      <Button type="submit" variant="primary" busy={op.busy}>Send invitasjon</Button>
    </Form>
    {op.feedback}{sent && <InvitationLink url={sent.url} expires={sent.expires} subject="Sprøyt" />}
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
  const title = destination.kind === "circle-members" ? `Medlemmer i ${circle?.name ?? "kretsen"}` : destination.kind === "rename-circle" ? "Endre kretsnamn" : destination.kind === "create-channel" ? `Ny kanal i ${circle?.name ?? "Felles"}` : destination.kind === "people" ? "Ny direktemelding" : destination.kind === "channel" ? channel?.is_direct ? "Om samtalen" : `Om ${channel?.name ?? "kanalen"}` : destination.kind === "create-circle" ? "Ny vennekrets" : destination.kind === "circles" ? "Kretsadministrasjon og invitasjonskode" : destination.kind === "global-channels" ? "Kanalar i Felles" : destination.kind === "global-invite" ? "Inviter ny brukar til Sprøyt" : destination.kind === "channels" ? `Kanalar i ${circle?.name ?? "vennekretsen"}` : `Inviter til ${circle?.name ?? "vennekretsen"}`;
  const creates = destination.kind === "global-channels" ? { circleId: null, name: "Felles" } : destination.kind === "channels" && circle ? { circleId: circle.id, name: circle.name } : undefined;
  return <DestinationPage open title={title} closeLabel="Lukk" onClose={onClose} focusHeading={!focusMemberAction}
    actions={creates && <Button aria-label={`Ny kanal i ${creates.name}`} onClick={() => onNavigate({ kind: "create-channel", circleId: creates.circleId })}><Icon name="plus" />Ny kanal</Button>}>
    <div className="sp-community-dialog">
      <style>{channelSettingsCss}</style>
      {destination.kind === "people" && <DirectMessagePicker key={host.selfId()} host={host} snapshot={snapshot} onClose={onClose} onSelectChannel={onSelectChannel} />}
      {destination.kind === "channel" && (!channel ? <Status>Kanalen er ikkje lenger tilgjengeleg.</Status>
        : channel.is_direct ? <DirectConversationPage key={`${host.selfId()}:${channel.id}`} host={host} channel={channel} snapshot={snapshot} onClose={onClose} onSelectChannel={onSelectChannel} />
        : <ChannelPage key={`${host.selfId()}:${channel.id}:${channel.role}:${channel.kind}:${snapshot.circles.find(item => item.id === channel.circle_id)?.role}`} host={host} channel={channel} snapshot={snapshot}
          onClose={onClose} onNavigate={onNavigate} onSelectChannel={onSelectChannel} focusMemberAction={focusMemberAction} onOpenChannelAgents={onOpenChannelAgents}
          notifications={channelNotifications} initialSection={initialSection} onSectionChange={onSectionChange} />)}
      {destination.kind === "create-circle" && <CreateCircle host={host} onClose={onClose} />}
      {destination.kind === "circle-members" && circle && <CircleMembers host={host} circle={circle} />}
      {destination.kind === "rename-circle" && (circle ? <RenameCircle host={host} circle={circle} onClose={onClose} /> : <Status>Kretsen er ikkje lenger tilgjengeleg.</Status>)}
      {destination.kind === "circles" && <CircleAdmin host={host} circles={snapshot.circles} onSelect={circleId => onNavigate({ kind: "channels", circleId })} />}
      {destination.kind === "global-channels" && <ChannelDirectory host={host} channels={snapshot.channels} onNavigate={onNavigate} onSelectChannel={onSelectChannel} />}
      {destination.kind === "create-channel" && (!destination.circleId || circle) && <NewChannel host={host} circle={circle} onClose={onClose} />}
      {destination.kind === "global-invite" && <GlobalInvite host={host} />}
      {destination.kind === "channels" && circle && <ChannelDirectory host={host} circle={circle} channels={snapshot.channels} onNavigate={onNavigate} onSelectChannel={onSelectChannel} />}
      {destination.kind === "invite" && circle && <Invite host={host} circle={circle} />}
    </div>
  </DestinationPage>;
}
