import { Button, Dialog, Form, MenuItem, Row, Section, TextField } from "@sproyt/ui/react";
import { useState, type ReactNode } from "react";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import type { ManagementTarget } from "../../application/management-target";
import type { Circle, UserProfile } from "../../types";
import { ChannelRow } from "./channel-directory";
import { useCommunityViewScope } from "./direct-message-picker";
import { Icon } from "./icons";
import { byRoleAndName, matchesPerson, PeopleList } from "./people-list";
import { useOpenPersonCard } from "./person-card";
import type { CommunityHost } from "./preview-community";
import { useOperation } from "./use-operation";
import { useReading } from "./use-reading";
import { DestinationPage } from "./workspace-page";

const administrator = (role: Circle["role"]) => role === "owner" || role === "moderator";
const position = (role: Circle["role"]) => role === "owner" ? "eigar" : role === "moderator" ? "moderator" : "medlem";
const count = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;
/** Enough to recognise the circle; the full lists have their own pages. */
const preview = 5;

/** Circle members with their roles, and what the reader may do with each of them. */
export function useCircleMembers(host: CommunityHost, circle: Readonly<Circle>) {
  const scope = useCommunityViewScope(host, JSON.stringify([circle.id, circle.role]));
  const members = useReading(`${scope.owner}:${circle.id}`, scope.capture, () => host.managedCircleMembers(circle.id));
  const op = useOperation(scope.capture);
  const openCard = useOpenPersonCard();
  const roles = new Map((members.value ?? []).map(([person, role]) => [person.id, role]));
  const people = (members.value ?? []).map(([person]) => person).sort(byRoleAndName(person => roles.get(person.id)));
  const menu = (person: UserProfile, close: () => void) => {
    const role = roles.get(person.id);
    const editable = circle.role === "owner" && person.kind === "human" && role !== "owner";
    if (!openCard && !editable) return null;
    return <>
      {openCard && <MenuItem icon={<Icon name="user" />} onClick={() => { close(); openCard(person.id); }}>Personkort</MenuItem>}
      {editable && <MenuItem icon={<Icon name="shield" />} disabled={op.busy} onClick={() => {
        close();
        void op.run(async admitted => {
          await host.setCircleMemberRole(circle.id, person.id, role === "moderator" ? "member" : "moderator");
          if (admitted()) await members.reload();
        }, role === "moderator" ? `${person.display_name} er ikkje lenger moderator.` : `${person.display_name} er moderator.`);
      }}>{role === "moderator" ? "Fjern som moderator" : "Gjer til moderator"}</MenuItem>}
    </>;
  };
  return { loaded: members.value !== undefined, people, failure: members.failure, feedback: op.feedback, selfId: scope.owner,
    role: (person: UserProfile) => roles.get(person.id), menu };
}

export function CircleMembers({ host, circle }: { readonly host: CommunityHost; readonly circle: Readonly<Circle> }) {
  const members = useCircleMembers(host, circle);
  const [query, setQuery] = useState("");
  return <section aria-label={`Medlemmer i ${circle.name}`}>
    {members.people.length > 8 && <TextField label="Finn medlem" type="search" value={query} onChange={event => setQuery(event.target.value)} />}
    {members.failure}
    {!members.loaded && !members.failure && <p className="sp-help" role="status">Hentar medlemmene …</p>}
    {members.loaded && <PeopleList people={members.people.filter(person => matchesPerson(person, query))} selfId={members.selfId} role={members.role}
      emptyLabel="Ingen medlemmer passar søket." menu={members.menu} />}
    {members.feedback}
    <p className="sp-help">Moderatorar kan invitere folk, setje opp agentar og slette meldingar i dei opne kanalane dei er med i. Private kanalar har eigne rettar.</p>
  </section>;
}

/** Everything that belongs to one circle, with the most used first. */
export function CirclePage({ circle, snapshot, host, link, onSelectChannel, onClose, processes }: {
  readonly circle: Readonly<Circle>; readonly snapshot: ConversationSnapshot; readonly host: CommunityHost;
  /** Registers the control, so focus returns to it when the destination closes. */
  readonly link: (target: ManagementTarget, name: string) => { ref: (element: HTMLButtonElement | null) => void; onClick: (event: { currentTarget: HTMLButtonElement }) => void };
  readonly onSelectChannel?: (channelId: string) => void; readonly onClose: () => void;
  readonly processes?: ReactNode;
}) {
  const members = useCircleMembers(host, circle);
  const admin = administrator(circle.role), owner = circle.role === "owner";
  const [ending, setEnding] = useState(false);
  const [showProcesses, setShowProcesses] = useState(false);
  const mine = snapshot.channels.filter(channel => channel.circle_id === circle.id && !channel.is_direct && !channel.is_personal);
  const visible = mine.filter(channel => !channel.hidden);
  const people = members.people.filter(person => person.kind === "human").length;
  const community = (destination: Extract<ManagementTarget, { kind: "community" }>["destination"]): ManagementTarget => ({ kind: "community", destination });
  const channelsLink = link(community({ kind: "channels", circleId: circle.id }), "Alle kanalar");
  const membersLink = link(community({ kind: "circle-members", circleId: circle.id }), "Alle medlemmer");
  return <DestinationPage open title={circle.name} closeLabel="Tilbake til kretsane" onClose={onClose}>
    <div className="sp-settings-page sp-circle-page">
      <p className="sp-circle-summary">{members.loaded && `${count(people, "medlem", "medlemmer")} · `}du er {position(circle.role)} og med i {count(mine.length, "kanal", "kanalar")}</p>
      <div className="sp-circle-actions">
        {admin && <Button variant="primary" {...link(community({ kind: "invite", circleId: circle.id }), "Inviter")}><Icon name="user-plus" />Inviter</Button>}
        <Button {...link(community({ kind: "create-channel", circleId: circle.id }), "Ny kanal")}><Icon name="plus" />Ny kanal</Button>
      </div>
      <Section title="Kanalar" action={<Button variant="quiet" aria-label="Alle kanalar" {...channelsLink}>Vis alle</Button>}>
        {visible.length ? <div>{visible.slice(0, preview).map(channel => <ChannelRow key={channel.id} channel={channel} onOpen={() => onSelectChannel?.(channel.id)} />)}</div>
          : <p className="sp-help">Du er ikkje med i nokon kanal her enno. Vel «Vis alle» for å sjå dei opne.</p>}
      </Section>
      <Section title="Medlemmer" action={<Button variant="quiet" aria-label="Alle medlemmer" {...membersLink}>Vis alle</Button>}>
        {members.failure}
        {!members.loaded && !members.failure && <p className="sp-help" role="status">Hentar medlemmene …</p>}
        {members.loaded && <PeopleList people={members.people.slice(0, preview)} selfId={members.selfId} role={members.role} emptyLabel="Ingen medlemmer enno." menu={members.menu} />}
        {members.feedback}
      </Section>
      <Section title="Meir">
        <div>
          {admin && <Row label="Agentar" leading={<Icon name="bot" />} detail="Kven dei er, kva dei kan, og kvar dei svarar" {...link({ kind: "chat-agents", circleId: circle.id }, "Agentar")} />}
          {host.circleEmojis && <Row label="Emojiar" leading={<Icon name="smile-plus" />} detail="Lag og sjå emojiane til kretsen" {...link({ kind: "emojis", circleId: circle.id }, "Emojiar")} />}
          {host.agentMemory && <Row label="Mitt agentminne" leading={<Icon name="notebook-pen" />} detail="Det agentane hugsar om deg. Berre du ser det." {...link({ kind: "memory", circleId: circle.id }, "Mitt agentminne")} />}
          {owner && <Row label="Endre kretsnamn" leading={<Icon name="pencil" />} detail="Namnet alle medlemmene ser" {...link(community({ kind: "rename-circle", circleId: circle.id }), "Endre kretsnamn")} />}
          <Row tone="danger" label={owner ? "Slett kretsen" : "Forlat kretsen"} leading={<Icon name={owner ? "trash-2" : "log-out"} />}
            detail={owner ? "Kanalane og meldingane blir borte for alle" : "Du mistar tilgangen til kanalane i kretsen"} onClick={() => setEnding(true)} />
        </div>
      </Section>
      {processes && <details className="sp-fold" onToggle={event => setShowProcesses(event.currentTarget.open)}>
        <summary><Icon name="activity" />Prosessar i kretsen</summary>{showProcesses && processes}
      </details>}
    </div>
    {ending && <EndCircle circle={circle} host={host} people={people} onClose={() => setEnding(false)} onDone={onClose} />}
  </DestinationPage>;
}

function EndCircle({ circle, host, people, onClose, onDone }: {
  readonly circle: Readonly<Circle>; readonly host: CommunityHost; readonly people: number;
  readonly onClose: () => void; readonly onDone: () => void;
}) {
  const [name, setName] = useState("");
  const op = useOperation();
  const owner = circle.role === "owner";
  const end = () => void op.run(async () => {
    await (owner ? host.deleteCircle(circle.id) : host.leaveCircle(circle.id));
    onClose(); onDone();
  });
  const confirmed = !owner || name.trim() === circle.name.trim();
  return <Dialog open title={owner ? `Slette ${circle.name}?` : `Forlate ${circle.name}?`} closeLabel="Lukk" onClose={onClose}>
    <Form onSubmit={event => { event.preventDefault(); if (confirmed) end(); }}>
      {owner ? <>
        <p>Alle kanalane, meldingane og prosessane i kretsen blir sletta{people > 1 ? ` for alle dei ${people} medlemmene` : ""}. Det kan ikkje gjerast om.</p>
        <TextField label={`Skriv «${circle.name}» for å stadfeste`} value={name} autoComplete="off" onChange={event => setName(event.target.value)} />
      </> : <p>Du mistar tilgangen til kanalane i kretsen. For å kome inn att må nokon invitere deg.</p>}
      <div className="sp-form-actions"><Button type="submit" variant="danger" busy={op.busy} disabled={!confirmed}>{owner ? "Slett kretsen" : "Forlat kretsen"}</Button>
        <Button onClick={onClose}>Avbryt</Button></div>
      {op.feedback}
    </Form>
  </Dialog>;
}
