import { Button, ChoiceField, Form, Row, Section, TextAreaField, TextField } from "@sproyt/ui/react";
import { useEffect, useRef, useState } from "react";
import type { Channel, Circle } from "../../types";
import { messageExcerpt } from "../../message-excerpt";
import { useCommunityViewScope } from "./direct-message-picker";
import { Icon } from "./icons";
import { MarkdownContent } from "./markdown-content";
import type { CommunityDestination, CommunityHost } from "./preview-community";
import { useOperation } from "./use-operation";
import { useReading } from "./use-reading";

const hasNews = (channel: Readonly<Channel>) => !!channel.has_unread_thread_replies
  || (channel.latest_incoming_root_sequence ?? channel.latest_sequence) > channel.last_read_sequence;

/** The whole row opens the channel. What was said last tells more than the kind of channel. */
export function ChannelRow({ channel, onOpen }: { readonly channel: Readonly<Channel>; readonly onOpen: () => void }) {
  const detail = [channel.hidden ? "Gøymd for alle" : "", channel.kind === "private" ? "Berre inviterte" : "",
    channel.latest_excerpt ? messageExcerpt(channel.latest_excerpt) : ""].filter(Boolean).join(" · ");
  return <Row className="sp-channel-item" label={channel.name} detail={detail || undefined} leading={<Icon name={channel.kind === "private" ? "lock" : "hash"} />}
    trailing={hasNews(channel) ? <span className="sp-new">Nytt</span> : undefined} onClick={onOpen} />;
}

/** The channels of a circle, or of Felles: those the reader is in, and the open ones that remain. */
export function ChannelDirectory({ host, circle, channels, onNavigate, onSelectChannel }: {
  readonly host: CommunityHost; readonly circle?: Readonly<Circle>; readonly channels: readonly Readonly<Channel>[];
  readonly onNavigate: (destination: CommunityDestination) => void; readonly onSelectChannel?: (channelId: string) => void;
}) {
  const circleId = circle?.id ?? null, name = circle?.name ?? "Felles";
  const scope = useCommunityViewScope(host, circleId ?? "Felles");
  const open = useReading(`${scope.owner}:${circleId}`, scope.capture, () => host.joinable(circleId));
  const op = useOperation(scope.capture);
  const [query, setQuery] = useState("");
  const matches = (value: string) => value.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase());
  const mine = channels.filter(channel => !channel.is_direct && !channel.is_personal && channel.circle_id === circleId)
    .sort((a, b) => Number(!!a.hidden) - Number(!!b.hidden));
  const joined = new Set(mine.map(channel => channel.id));
  const others = open.value?.filter(channel => !joined.has(channel.id));
  const details = (channelId: string) => onNavigate({ kind: "channel", channelId });
  return <>
    {mine.length + (others?.length ?? 0) > 8 && <TextField label="Finn kanal" type="search" value={query} onChange={event => setQuery(event.target.value)} />}
    <Section title="Du er med i">
      {mine.length ? <div>{mine.filter(channel => matches(channel.name)).map(channel => <div className="sp-item-pair" key={channel.id}>
        <ChannelRow channel={channel} onOpen={() => onSelectChannel ? onSelectChannel(channel.id) : details(channel.id)} />
        {onSelectChannel && <Button variant="symbol" className="sp-action-menu-trigger" aria-label={`Om ${channel.name}`} title={`Om ${channel.name}`} onClick={() => details(channel.id)}><Icon name="settings" /></Button>}
      </div>)}</div> : <p className="sp-help">Du er ikkje med i nokon kanal her enno.</p>}
    </Section>
    <Section title="Opne kanalar du kan bli med i">
      {open.failure}
      {!others && !open.failure && <p className="sp-help" role="status">Hentar opne kanalar …</p>}
      {others?.length === 0 && <p className="sp-help">{circle ? `Du er med i alle dei opne kanalane i ${name}.` : "Du er med i alle dei opne kanalane i Felles."}</p>}
      {!!others?.length && <div>{others.filter(channel => matches(channel.name)).map(channel => <div className="sp-open-channel" key={channel.id}>
        <div className="sp-item-copy"><span className="sp-item-label">{channel.name}</span>
          {channel.description && <div className="sp-item-detail"><MarkdownContent source={channel.description} /></div>}</div>
        <Button disabled={op.busy} aria-label={`Bli med i ${channel.name}`} onClick={() => void op.run(async admitted => {
          await host.join(channel.id);
          // The routed host opens the joined channel after refreshing memberships.
          if (admitted() && !onSelectChannel) details(channel.id);
        })}>Bli med</Button>
      </div>)}</div>}
    </Section>
    {!circle && <Section title="Folk"><Row label="Inviter ny brukar til Sprøyt" leading={<Icon name="user-plus" />} detail="Gjev tilgang til Sprøyt og Felles"
      onClick={() => onNavigate({ kind: "global-invite" })} /></Section>}
    {op.feedback}
  </>;
}

export function NewChannel({ host, circle, onClose }: { readonly host: CommunityHost; readonly circle?: Readonly<Circle>; readonly onClose: () => void }) {
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [kind, setKind] = useState<"public" | "private">(circle ? "private" : "public");
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => {
    // React autofocus precedes native showModal(), which otherwise focuses
    // the dialog's close button. Focus once after the modal is open.
    const frame = requestAnimationFrame(() => field.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, []);
  const op = useOperation();
  const options = circle ? [
    { value: "public" as const, label: `Alle i ${circle.name}`, hint: "Medlemmene kan finne kanalen og bli med sjølve." },
    { value: "private" as const, label: "Berre inviterte", hint: "Andre i kretsen ser ikkje at kanalen finst." }
  ] : [
    { value: "public" as const, label: "Alle på Sprøyt", hint: "Kven som helst kan finne kanalen og bli med." },
    { value: "private" as const, label: "Berre du", hint: "Vil du ha med nokre få, lag heller kanalen i ein krets." }
  ];
  return <Form onSubmit={event => { event.preventDefault(); void op.run(async () => { await host.createChannel(circle?.id ?? null, name.trim(), kind, purpose.trim()); onClose(); }); }}>
    <TextField ref={field} label="Kanalnamn" value={name} required autoComplete="off" onChange={event => setName(event.target.value)} />
    <TextAreaField label="Kva er kanalen til? (valfritt)" hint="Hjelper andre å finne rett stad. Du kan endre det seinare." value={purpose} rows={2} onChange={event => setPurpose(event.target.value)} />
    <ChoiceField label="Kven kan bli med?" options={options} value={kind} onChange={setKind} disabled={op.busy} />
    <div className="sp-form-actions"><Button type="submit" variant="primary" busy={op.busy} disabled={!name.trim()}>Opprett kanal</Button>
      <Button variant="quiet" onClick={onClose}>Avbryt</Button></div>
    {op.feedback}
  </Form>;
}
