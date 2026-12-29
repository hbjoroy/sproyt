import { DestinationPage } from "./workspace-page";
import { Button, Form, SelectField, Status, TextField } from "@sproyt/ui/react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { AdvancedHost } from "../../application/advanced-host";
import type { ConversationSnapshot } from "../../application/conversation-snapshot";
import type { CreatedGrafanaIntegration, OwnedAgent, ProcessView } from "../../api";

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
  return <div>
    <TextField ref={input} label={label} value={value} readOnly autoComplete="off" spellCheck={false} />
    <Button onClick={() => void op.run(async () => {
      try { await navigator.clipboard.writeText(value); }
      catch { input.current?.focus(); input.current?.select(); throw new Error("Merk og kopier verdien manuelt."); }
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
    {channels.length > 0 && <Form onSubmit={event => {
      event.preventDefault();
      void op.run(async () => {
        const result = await host.createAgent(channelId, name, scheduled, send);
        if (op.mounted.current) setKey({ id: result.agentId, name: name.trim(), value: result.credential });
      }, "Tilgangen er klar.");
    }}>
      <h3>Ny agenttilgang</h3>
      <SelectField label="Kanal" value={channelId} onChange={event => setChannelId(event.target.value)} required>
        <option value="">Vel kanal</option>
        {channels.map(item => <option key={item.id} value={item.id}>{item.name} · {snapshot.circles.find(circle => circle.id === item.circle_id)?.name ?? item.slug}</option>)}
      </SelectField>
      <TextField label="Namn på agenten" value={name} required onChange={event => setName(event.target.value)} />
      <SelectField label="Kanalrettar" value={send ? "send" : "read"} onChange={event => setSend(event.target.value === "send")}>
        <option value="read">Les historikk</option><option value="send">Les historikk og send meldingar</option>
      </SelectField>
      <SelectField label="Varigheit" value={scheduled ? "scheduled" : "short"} onChange={event => setScheduled(event.target.value === "scheduled")}>
        <option value="short">30 minutt</option><option value="scheduled">180 dagar · planlagde jobbar</option>
      </SelectField>
      {scheduled && <p>Nøkkelen varer i 90 dagar. Roter han før utløp for å halde jobben i gang.</p>}
      <Button type="submit" variant="primary" disabled={busy || !name.trim() || !channels.some(item => item.id === channelId)}>
        {scheduled ? "Lag tilgang for planlagd jobb" : "Lag kortliva tilgang"}
      </Button>
    </Form>}
    {op.feedback}
    {key && <section><h3>Nøkkel for {key.name}</h3><p>Kopier nøkkelen no. Han blir berre vist denne gongen.</p>
      <Secret label="Agentcredential" value={key.value} /></section>}
    <section><h3>Dine agenttilgangar</h3>
      {loadError && <><Status tone="error">{loadError}</Status><Button onClick={() => setRefresh(n => n + 1)}>Prøv igjen</Button></>}
      {!loadError && !agents?.length && <p>{agents ? "Du har ingen agenttilgangar." : "Hentar agenttilgangar …"}</p>}
      {agents?.map(agent => <article key={agent.id}>
        <h4>{agent.name}</h4><p>Agent-ID <code>{agent.id}</code></p>
        {agent.grants.length === 0 && <p>Ingen kanalrettar.</p>}
        {agent.grants.map(grant => <p key={`${grant.channelId}:${grant.scope}`}>
          {snapshot.channels.find(item => item.id === grant.channelId)?.name ?? grant.channelId} ·
          {" "}{grant.scope === "read_history" ? "Les historikk" : grant.scope === "send_messages" ? "Send meldingar" : grant.scope} ·
          {" "}{grant.effectiveUntil ? `Gjeld til ${new Date(grant.effectiveUntil).toLocaleString(["nn-NO", "nb-NO"])}` : "Ingen gyldig nøkkel"}
        </p>)}
        <Button disabled={busy || (agent.profileExpiresAt !== null && Date.parse(agent.profileExpiresAt) <= Date.now())}
          onClick={() => void op.run(async () => {
            const value = await host.rotateAgent(agent.id);
            if (op.mounted.current) { setKey({ id: agent.id, name: agent.name, value }); setRefresh(n => n + 1); }
          }, "Ny nøkkel er klar. Den gamle er trekt tilbake.")}>Roter nøkkel</Button>
        <Button variant="danger" disabled={busy} onClick={() => void op.run(async () => {
          await host.revokeAgent(agent.id);
          if (op.mounted.current) { setKey(previous => previous?.id === agent.id ? null : previous); setRefresh(n => n + 1); }
        }, "Agenttilgangen er trekt tilbake.")}>Trekk tilbake</Button>
      </article>)}
    </section>
  </div>;
}

export function PreviewGrafana({ host, channelId }: { host: AdvancedHost; channelId: string }) {
  const [secret, setSecret] = useState<CreatedGrafanaIntegration | null>(null);
  const op = useOperation();
  return <section aria-label="Grafana-integrasjon">
    <h3>Grafana-varsel</h3>
    <p>Lag ein nøkkel for å sende Grafana-varsel til denne kanalen. Tokenet blir berre vist her fram til du lukkar kanaldetaljane.</p>
    <Button busy={op.busy} disabled={Boolean(secret)} onClick={() => void op.run(async () => {
      const created = await host.createGrafana(channelId);
      if (op.mounted.current) setSecret(created);
    })}>Lag Grafana-nøkkel</Button>
    {secret && <>
      <p>Nøkkelen gjeld til {new Date(secret.credentialExpiresAt).toLocaleString(["nn-NO", "nb-NO"])}.</p>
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
  return <div style={{ display: "grid", gap: 12 }}>
    <SelectField label="Vennekrets" id="heart-circle" value={circleId} onChange={event => setCircleId(event.target.value)}><option value="">Vel vennekrets</option>{snapshot.circles.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</SelectField>
    {circle?.role === "owner" && <div className="sp-form-actions">
      <Button disabled={op.busy} onClick={() => void op.run(() => host.setHeart(circleId, true), "Event-planlegging er slått på for kretsen.")}>Slå på event-planlegging</Button>
      <Button disabled={op.busy} onClick={() => void op.run(() => host.setHeart(circleId, false), "Event-planlegging er slått av for kretsen.")}>Slå av event-planlegging</Button>
    </div>}
    <Form onSubmit={event => { event.preventDefault(); void op.run(async () => {
      const created = await host.startProcess(channel!.id, title); if (op.mounted.current) setId(created); await load(created);
    }); }}>
      <p>Ny planlegging blir starta i {channel?.name ?? "vald kanal"}.</p>
      <TextField label="Tittel på planlegging" value={title} onChange={event => setTitle(event.target.value)} />
      <Button type="submit" variant="primary" busy={op.busy} disabled={!channel?.circle_id || channel.is_direct}>Start planlegging</Button>
    </Form>
    <TextField label="Prosess-ID" value={id} onChange={event => { setId(event.target.value); setView(null); }} />
    <div className="sp-form-actions">
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => load(id.trim()))}>Oppdater status</Button>
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => host.inspectProcess(id.trim()), "Heart-status er lagd i den varige køen. Oppdater status om litt.")}>Inspiser Heart</Button>
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => host.answerProcess(id.trim(), "yes"), "Svaret «ja» er lagd i den varige køen.")}>Svar ja</Button>
      <Button disabled={!id.trim() || op.busy} onClick={() => void op.run(() => host.answerProcess(id.trim(), "no"), "Svaret «nei» er lagd i den varige køen.")}>Svar nei</Button>
    </div>
    {view && <section aria-label="Prosessstatus"><h3>{view.process.definitionName}: {view.process.status}</h3>{view.events.map((event, index) => <article key={index}><p>{event.eventType} · {event.actorId}</p><pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{JSON.stringify(event.payload, null, 2)}</pre></article>)}</section>}
    {op.feedback}
  </div>;
}

export function PreviewAdvanced({ kind, host, snapshot, onClose }: { kind: "agent" | "heart"; host: AdvancedHost; snapshot: ConversationSnapshot; onClose(): void }) {
  return <DestinationPage open title={kind === "agent" ? "Agenttilgang" : "Heart og planlegging"} closeLabel="Lukk" onClose={onClose}>
    {kind === "agent" ? <Agent host={host} snapshot={snapshot} /> : <Heart host={host} snapshot={snapshot} />}
  </DestinationPage>;
}
