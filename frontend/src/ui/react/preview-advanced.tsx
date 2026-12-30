import { DestinationPage } from "./workspace-page";
import { Button, ChoiceField, Form, Section, SelectField, Status, TextField } from "@sproyt/ui/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Icon } from "./icons";
import type { AdvancedHost } from "../../application/advanced-host";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import type { CreatedGrafanaIntegration, OwnedAgent, ProcessView } from "../../api";
import { eventDate, eventMoment } from "../../event-time";

/** «9. januar 2027 kl. 10:00», in the reader's own timezone. */
const until = (instant: string) => {
  const moment = eventMoment(instant);
  return moment ? `${eventDate(instant)} ${moment.year} kl. ${moment.time}` : instant;
};

function useOperation() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const run = async (action: () => Promise<void>, message = "") => {
    if (pending.current) return;
    pending.current = true; setBusy(true); setError(""); setNotice("");
    try { await action(); if (mounted.current) setNotice(message); }
    catch (error) { if (mounted.current) setError(error instanceof Error ? error.message : "Handlinga feila. Prøv igjen."); }
    finally { pending.current = false; if (mounted.current) setBusy(false); }
  };
  return { busy, mounted, run, feedback: <>{error && <Status tone="error">{error}</Status>}{notice && <Status>{notice}</Status>}</> };
}

function Secret({ label, value }: { label: string; value: string }) {
  const input = useRef<HTMLInputElement>(null);
  const op = useOperation();
  return <div className="sp-secret">
    <TextField ref={input} label={label} value={value} readOnly autoComplete="off" spellCheck={false} />
    <Button onClick={() => void op.run(async () => {
      try { await navigator.clipboard.writeText(value); }
      catch { input.current?.focus(); input.current?.select(); throw new Error("Kopieringa gjekk ikkje. Verdien er merkt, så du kan kopiere han sjølv."); }
    }, `${label} er kopiert.`)}>Kopier {label.toLocaleLowerCase()}</Button>{op.feedback}
  </div>;
}

function Agent({ host, snapshot }: { host: AdvancedHost; snapshot: ConversationSnapshot }) {
  const revision = useSyncExternalStore(host.subscribe, host.revision, host.revision);
  const channels = snapshot.channels.filter(item => ["owner", "moderator"].includes(item.role));
  const [channelId, setChannelId] = useState(channels.find(item => item.id === snapshot.activeChannel?.id)?.id ?? "");
  const [name, setName] = useState("MCP-agent");
  const [scheduled, setScheduled] = useState(false);
  const [send, setSend] = useState(false);
  const [key, setKey] = useState<{ id: string; name: string; value: string } | null>(null);
  const [agents, setAgents] = useState<OwnedAgent[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const op = useOperation();
  const busy = host.agentBusy() || op.busy;
  useEffect(() => {
    let current = true;
    if (!host.agentBusy()) host.listAgents().then(result => {
      if (current) { setAgents(result); setLoadError(""); }
    }).catch(() => { if (current) setLoadError("Kunne ikkje hente agenttilgangane."); });
    return () => { current = false; };
  }, [host, revision, refresh]);
  return <div className="sp-settings-page">
    <p className="sp-help">Slepp eit program du styrer sjølv, til dømes Claude eller eit skript, inn i ein kanal. Det koplar seg til Sprøyt over MCP med ein nøkkel du lagar her.</p>
    {!channels.length && <p>Du må vere eigar eller moderator i ein kanal for å gi tilgang til han.</p>}
    {channels.length > 0 && <Section title="Ny tilgang"><Form onSubmit={event => {
      event.preventDefault();
      void op.run(async () => {
        const result = await host.createAgent(channelId, name, scheduled, send);
        if (op.mounted.current) setKey({ id: result.agentId, name: name.trim(), value: result.credential });
      }, "Tilgangen er klar.");
    }}>
      <SelectField label="Kanal" value={channelId} onChange={event => setChannelId(event.target.value)} required>
        <option value="">Vel kanal</option>
        {channels.map(item => <option key={item.id} value={item.id}>{item.name} · {snapshot.circles.find(circle => circle.id === item.circle_id)?.name ?? item.slug}</option>)}
      </SelectField>
      <TextField label="Namn på agenten" value={name} required onChange={event => setName(event.target.value)} />
      <ChoiceField label="Kva får agenten gjere?" value={send ? "send" : "read"} onChange={value => setSend(value === "send")}
        options={[{ value: "read", label: "Lese kanalen" }, { value: "send", label: "Lese og skrive i kanalen" }]} />
      <ChoiceField label="Kor lenge?" value={scheduled ? "scheduled" : "short"} onChange={value => setScheduled(value === "scheduled")}
        options={[{ value: "short", label: "30 minutt", hint: "Til å prøve noko, eller gjere éin ting." },
          { value: "scheduled", label: "180 dagar", hint: "Til faste jobbar. Nøkkelen må fornyast innan 90 dagar." }]} />
      <Button type="submit" variant="primary" disabled={busy || !name.trim() || !channels.some(item => item.id === channelId)}>
        Lag nøkkel
      </Button>
    </Form></Section>}
    {op.feedback}
    {key && <Section title={`Nøkkel for ${key.name}`} description="Kopier nøkkelen no. Han blir berre vist denne gongen.">
      <Secret label="Nøkkel" value={key.value} /></Section>}
    <Section title="Tilgangane dine">
      {loadError && <><Status tone="error">{loadError}</Status><Button onClick={() => setRefresh(n => n + 1)}>Prøv igjen</Button></>}
      {!loadError && !agents?.length && <p className="sp-help">{agents ? "Ingen enno." : "Hentar …"}</p>}
      {agents?.map(agent => <article key={agent.id} className="sp-owned-agent">
        <h4><Icon name="key" />{agent.name}</h4>
        {agent.grants.length === 0 && <p>Slepp ikkje inn i nokon kanal.</p>}
        {agent.grants.map(grant => <p key={`${grant.channelId}:${grant.scope}`}>
          {snapshot.channels.find(item => item.id === grant.channelId)?.name ?? grant.channelId} ·
          {" "}{grant.scope === "read_history" ? "Lese" : grant.scope === "send_messages" ? "Skrive" : grant.scope} ·
          {" "}{grant.effectiveUntil ? `Gjeld til ${until(grant.effectiveUntil)}` : "Ingen gyldig nøkkel"}
        </p>)}
        <p className="sp-help">Agent-ID <code>{agent.id}</code></p>
        <div className="sp-form-actions"><Button disabled={busy || (agent.profileExpiresAt !== null && Date.parse(agent.profileExpiresAt) <= Date.now())}
          onClick={() => void op.run(async () => {
            const value = await host.rotateAgent(agent.id);
            if (op.mounted.current) { setKey({ id: agent.id, name: agent.name, value }); setRefresh(n => n + 1); }
          }, "Ny nøkkel er klar. Den gamle verkar ikkje lenger.")}>Forny nøkkelen</Button>
        <Button variant="danger" disabled={busy} onClick={() => void op.run(async () => {
          await host.revokeAgent(agent.id);
          if (op.mounted.current) { setKey(previous => previous?.id === agent.id ? null : previous); setRefresh(n => n + 1); }
        }, "Tilgangen er trekt tilbake.")}>Trekk tilbake</Button></div>
      </article>)}
    </Section>
  </div>;
}

export function PreviewGrafana({ host, channelId }: { host: AdvancedHost; channelId: string }) {
  const [secret, setSecret] = useState<CreatedGrafanaIntegration | null>(null);
  const op = useOperation();
  return <section aria-label="Grafana-integrasjon">
    <h3>Grafana-varsel</h3>
    <p className="sp-help">Lag ein nøkkel for å sende Grafana-varsel til denne kanalen. Han blir berre vist til du lukkar sida.</p>
    <Button busy={op.busy} disabled={Boolean(secret)} onClick={() => void op.run(async () => {
      const created = await host.createGrafana(channelId);
      if (op.mounted.current) setSecret(created);
    })}>Lag Grafana-nøkkel</Button>
    {secret && <>
      <p>Nøkkelen gjeld til {until(secret.credentialExpiresAt)}.</p>
      <Secret label="Webhook-adresse" value={`${window.location.origin}/api/v1/integrations/grafana/alerts`} />
      <Secret label="Grafana-token" value={secret.credential} />
    </>}{op.feedback}
  </section>;
}

function Heart({ host, snapshot }: { host: AdvancedHost; snapshot: ConversationSnapshot }) {
  const [circleId, setCircleId] = useState(snapshot.activeChannel?.circle_id ?? snapshot.circles[0]?.id ?? "");
  const [title, setTitle] = useState("");
  const [id, setId] = useState(host.processId());
  const [view, setView] = useState<ProcessView | null>(null);
  const op = useOperation();
  const circle = snapshot.circles.find(item => item.id === circleId);
  const channel = snapshot.activeChannel;
  const load = async (value: string) => { const result = await host.getProcess(value); if (op.mounted.current) setView(result); };
  return <div className="sp-settings-page">
    <p className="sp-help">Heart er planleggingsmotoren bak dei faste prosessane i Sprøyt. Denne sida er til feilsøking; til vanleg startar og svarar du på planlegging i kanalen.</p>
    <Section title="Planlegging i kretsen">
    <SelectField label="Vennekrets" id="heart-circle" value={circleId} onChange={event => setCircleId(event.target.value)}><option value="">Vel vennekrets</option>{snapshot.circles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</SelectField>
    {circle?.role === "owner" && <div className="sp-form-actions">
      <Button disabled={op.busy} onClick={() => void op.run(() => host.setHeart(circleId, true), "Event-planlegging er slått på for kretsen.")}>Slå på event-planlegging</Button>
      <Button disabled={op.busy} onClick={() => void op.run(() => host.setHeart(circleId, false), "Event-planlegging er slått av for kretsen.")}>Slå av event-planlegging</Button>
    </div>}</Section>
    <Section title="Start planlegging"><Form onSubmit={event => { event.preventDefault(); void op.run(async () => {
      const created = await host.startProcess(channel!.id, title); if (op.mounted.current) setId(created); await load(created);
    }); }}>
      <p className="sp-help">Startar i {channel?.name ?? "vald kanal"}.</p>
      <TextField label="Tittel på planlegging" value={title} onChange={event => setTitle(event.target.value)} />
      <Button type="submit" variant="primary" busy={op.busy} disabled={!channel?.circle_id || channel.is_direct}>Start planlegging</Button>
    </Form></Section>
    <Section title="Følg ein prosess"><TextField label="Prosess-ID" value={id} onChange={event => { setId(event.target.value); setView(null); }} />
    <div className="sp-form-actions">
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => load(id.trim()))}>Oppdater status</Button>
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => host.inspectProcess(id.trim()), "Heart er spurd. Oppdater status om litt.")}>Inspiser Heart</Button>
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => host.answerProcess(id.trim(), "yes"), "Svaret «ja» er sendt.")}>Svar ja</Button>
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => host.answerProcess(id.trim(), "no"), "Svaret «nei» er sendt.")}>Svar nei</Button>
    </div></Section>
    {view && <section aria-label="Prosessstatus"><h3>{view.process.definitionName}: {view.process.status}</h3>{view.events.map((event, index) => <article key={index}><p>{event.eventType} · {event.actorId}</p><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(event.payload, null, 2)}</pre></article>)}</section>}
    {op.feedback}
  </div>;
}

export function PreviewAdvanced({ kind, host, snapshot, onClose }: { kind: "agent" | "heart"; host: AdvancedHost; snapshot: ConversationSnapshot; onClose(): void }) {
  return <DestinationPage open title={kind === "agent" ? "Tilgang for eksterne agentar" : "Heart og planlegging"} closeLabel="Lukk" onClose={onClose}>
    {kind === "agent" ? <Agent host={host} snapshot={snapshot} /> : <Heart host={host} snapshot={snapshot} />}
  </DestinationPage>;
}
