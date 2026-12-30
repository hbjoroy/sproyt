import { DestinationPage } from "./workspace-page";
import { Button, CheckField, SelectField, Status } from "@sproyt/ui/react";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CircleChatAgent, CircleChatAgentApi, ChannelChatAgents } from "../../chat-agents";
import type { Channel } from "../../types";
import type { AgentSettingsPanel, ManagementTarget } from "../../application/management-target";
import { AgentHandoff } from "./agent-handoff";
import { ChannelChatAgentsPanel } from "./channel-chat-agents";
import { AgentSettingsDrafts, type AgentEditorPart } from "./agent-settings-drafts";
import { AgentSettingsEditor, agentPartTitles, type AgentCatalogue } from "./agent-settings-editor";
import { Icon } from "./icons";
import { SettingsRow, SettingsSection, SettingsSummary } from "./settings-presentation";

type AgentTarget = Extract<ManagementTarget, { kind: "chat-agents" }>;
const errorText = (cause: unknown) => cause instanceof Error ? cause.message : "Kunne ikkje hente oppsettet.";
const editorParts = Object.keys(agentPartTitles) as AgentEditorPart[];

/** «@Turpraten, «tur» eller «fjell»», shortened when the list is long. */
const wakesOn = (agent: CircleChatAgent) => {
  const words = [`@${agent.displayName}`, ...agent.triggerWords.slice(0, 2).map(word => `«${word}»`)], more = agent.triggerWords.length - 2;
  return more > 0 ? `${words.join(", ")} og ${more} til` : words.length === 1 ? words[0]! : `${words.slice(0, -1).join(", ")} eller ${words.at(-1)}`;
};

/** Read one circle list, then details for the addressed agent. Channel access
 * is fetched for one selected channel, never as an agent/channel matrix. */
export function CircleChatAgentsDialog({ api, circleId, circleName, channels = [], target, onNavigate, onClose,
  drafts: providedDrafts, ownerId, admitted = () => true, preferredChannelId }: {
  api: CircleChatAgentApi; circleId: string; circleName: string; channels?: readonly Channel[];
  target?: AgentTarget; onNavigate?: (target: AgentTarget, mode?: "push" | "replace") => void; onClose(): void;
  drafts?: AgentSettingsDrafts; ownerId?: string; admitted?: () => boolean; preferredChannelId?: string;
}) {
  const [localTarget, setLocalTarget] = useState<AgentTarget>({ kind: "chat-agents", circleId });
  const [channelChoiceTouched, setChannelChoiceTouched] = useState(false);
  const [localDrafts] = useState(() => new AgentSettingsDrafts());
  const drafts = providedDrafts ?? localDrafts;
  useSyncExternalStore(drafts.subscribe, drafts.getSnapshot);
  const view = target ?? localTarget, panel = view.panel ?? "overview";
  const key = JSON.stringify(view), viewRef = useRef(key); viewRef.current = key;
  const guard = useRef(admitted); guard.current = admitted;
  const live = useRef(true);
  const scopedApi = useMemo(() => ownerId ? api.forOwner(ownerId, () => guard.current()) : api, [api, ownerId, circleId]);
  const [loadedCatalogue, setCatalogue] = useState<AgentCatalogue | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [actionError, setActionError] = useState<{ agentId: string; message: string } | null>(null);
  const reads = useRef(0);
  const mutation = drafts.successEpoch;
  const catalogue = loadedCatalogue && { ...loadedCatalogue, agents: loadedCatalogue.agents.map(agent => {
    const confirmed = drafts.get(circleId, agent.agentId)?.baseline;
    return confirmed && confirmed.revision > agent.revision ? confirmed : agent;
  }) };
  const navigate = (next: AgentTarget, mode: "push" | "replace" = "push") => { if (!guard.current()) return; if (!target) setLocalTarget(next); onNavigate?.(next, mode); };
  const updateAgent = (saved: CircleChatAgent) => setCatalogue(previous => previous ? { ...previous,
    agents: [...previous.agents.filter(agent => agent.agentId !== saved.agentId), saved].sort((a, b) => a.displayName.localeCompare(b.displayName)) } : previous);
  const refresh = async () => {
    const read = ++reads.current;
    const write = drafts.writeEpoch;
    if (live.current) { setLoading(true); setError(""); }
    try {
      const latest = await scopedApi.list(circleId);
      if (!guard.current() || read !== reads.current || write !== drafts.writeEpoch) return;
      if (latest.agents.some(agent => agent.circleId !== circleId)) throw new Error("Agentlista høyrer ikkje til denne kretsen.");
      for (const agent of latest.agents) drafts.confirmed(circleId, agent);
      if (live.current) { setCatalogue(latest); setActionError(null); }
    } catch (cause) {
      if (guard.current() && live.current && read === reads.current) { setCatalogue(null); setError(errorText(cause)); }
    } finally { if (live.current && read === reads.current) setLoading(false); }
  };
  useEffect(() => {
    live.current = true; void refresh();
    return () => { live.current = false; reads.current++; };
  }, [scopedApi, circleId, mutation]);

  const managedChannels = channels.filter(channel => channel.circle_id === circleId && !channel.is_direct
    && (["owner", "moderator"].includes(channel.role) || (channel.kind !== "private" && channel.role === "member")));
  const selectedChannel = managedChannels.find(channel => channel.id === (view.channelId ?? (!channelChoiceTouched ? preferredChannelId : undefined)));
  const agent = catalogue?.agents.find(agent => agent.agentId === view.agentId) ?? null;
  const draft = view.agentId ? drafts.get(circleId, view.agentId) : undefined;
  const pending = !!draft?.pending || !!draft?.handoff?.pending;
  const openAgent = (agentId: string, next: AgentSettingsPanel = "overview", mode: "push" | "replace" = "push") => {
    if (agentId === "new" && drafts.get(circleId, "new")?.baseline) drafts.remove(circleId, "new");
    const channelId = selectedChannel?.id;
    navigate({ kind: "chat-agents", circleId, agentId, panel: next, ...(channelId ? { channelId } : {}) }, mode);
  };
  const agentList = (): AgentTarget => ({ kind: "chat-agents", circleId, ...(selectedChannel ? { channelId: selectedChannel.id } : {}) });
  const openPart = (next: AgentSettingsPanel) => navigate({ ...view, panel: next }, "replace");
  const back = () => { if (view.agentId && view.agentId !== "new" && panel !== "overview") openPart("overview"); else onClose(); };
  const chooseChannel = (channelId: string) => { setChannelChoiceTouched(true); navigate({ ...view, channelId: channelId || undefined }, "replace"); };
  const canActivate = (item: CircleChatAgent) => !!catalogue?.workerAvailable && item.workerAvailable
    && (!item.weather || catalogue.weatherAvailable) && (!item.seaTemperature || catalogue.seaTemperatureAvailable)
    && (!item.ferryPort || catalogue.ferryAvailable) && (!item.visionEnabled || item.visionAvailable)
    && (!item.imageGeneration?.enabled || item.imageGenerationAvailable);
  const toggle = async (item: CircleChatAgent) => {
    if (!guard.current() || pending || draft?.needsRead || draft?.conflicts.length) return;
    const expected = drafts.get(circleId, item.agentId);
    drafts.pending(circleId, item.agentId); setActionError(null);
    try {
      const saved = await scopedApi.update(circleId, item.agentId, { displayName: item.displayName,
        triggerWords: item.triggerWords, responsePhrases: item.responsePhrases, enabled: !item.enabled, revision: item.revision });
      if (!guard.current()) return;
      if (saved.circleId !== circleId || saved.agentId !== item.agentId) throw new Error("Tenaren stadfesta ikkje den venta agenten. Hent oppsettet på nytt.");
      if (!drafts.confirmed(circleId, saved, "activation", expected)) return;
      if (live.current) updateAgent(saved);
    } catch (cause) {
      if (guard.current()) {
        drafts.failed(circleId, item.agentId, errorText(cause), expected);
        if (live.current) setActionError({ agentId: item.agentId, message: errorText(cause) });
      }
    }
  };
  const skillDetail = (item: CircleChatAgent, part: AgentEditorPart) => {
    switch (part) {
      case "memory": return item.memoryEnabled ? "På · kvar og ein vel sjølv om agenten får hugse" : "Av";
      case "vision": return item.visionEnabled ? item.visionAvailable ? "På" : "På · bilettolking er ikkje tilgjengeleg" : "Av";
      case "images": return item.imageGeneration?.enabled ? item.imageGenerationAvailable ? "På" : "På · biletskaping er ikkje tilgjengeleg" : "Av";
      case "weather": return item.weather ? `${item.weather.location}${catalogue?.weatherAvailable ? "" : " · manglar tenesteoppsett"}` : "Ingen fast stad";
      case "sea": return item.seaTemperature ? `${item.seaTemperature.locations.length} stader${catalogue?.seaTemperatureAvailable ? "" : " · manglar tenesteoppsett"}` : "Ingen stader valde";
      case "ferry": return item.ferryPort ? `Parikia, Paros${catalogue?.ferryAvailable ? "" : " · manglar tenesteoppsett"}` : "Av";
      default: return `Vaknar av ${wakesOn(item)}`;
    }
  };
  const channelPicker = <div className="sp-agent-channel-picker">
    <SelectField label="Kanal" id="agent-settings-channel" value={selectedChannel?.id ?? ""} onChange={event => chooseChannel(event.target.value)}>
      <option value="">Vel kanal</option>
      {managedChannels.map(channel => <option key={channel.id} value={channel.id}>{channel.name}{channel.kind === "private" ? " (privat)" : ""}</option>)}
    </SelectField>
    {!managedChannels.length && <p className="sp-help">Du styrer ingen kanalar her. I private kanalar må du vere eigar eller moderator i sjølve kanalen.</p>}
    {view.channelId && !selectedChannel && <Status>Du kan ikkje vise eller endre agenttilgang til den valde kanalen.</Status>}
  </div>;

  let content;
  if (loading && !catalogue) content = <Status>Lastar agentar …</Status>;
  else if (!catalogue) content = <><Status tone="error">{error || "Oppsettet er ikkje tilgjengeleg."}</Status><Button onClick={() => void refresh()}>Hent agentane på nytt</Button></>;
  else if (view.agentId === "new" && draft?.baseline) content = <><Status>Agenten {draft.baseline.displayName} er oppretta. Ingen ny agent blir oppretta frå dette utkastet.</Status><Button onClick={() => openAgent(draft.baseline!.agentId, "overview", "replace")}>Opne agenten</Button><Button onClick={() => navigate(agentList(), "replace")}>Til agentlista</Button></>;
  else if (view.agentId === "new") content = <AgentSettingsEditor key="new" api={scopedApi} circleId={circleId} agentId="new" agent={null} part="behaviour"
    catalogue={catalogue} drafts={drafts} admitted={() => guard.current()} onBack={back}
    onReload={async () => { await refresh(); if (guard.current() && live.current && viewRef.current === key) navigate(agentList(), "replace"); }}
    onSaved={saved => { if (live.current) updateAgent(saved); if (live.current && viewRef.current === key) openAgent(saved.agentId, "overview", "replace"); }} />;
  else if (view.agentId && !agent) content = <><Status>Agenten finst ikkje her, eller du har ikkje tilgang til han.</Status><Button onClick={() => navigate(agentList(), "replace")}>Til agentlista</Button></>;
  else if (agent && editorParts.includes(panel as AgentEditorPart)) content = <AgentSettingsEditor key={`${agent.agentId}:${panel}`} api={scopedApi}
    circleId={circleId} agentId={agent.agentId} agent={agent} part={panel as AgentEditorPart} catalogue={catalogue} drafts={drafts}
    admitted={() => guard.current()} onBack={back} onReload={refresh}
    onSaved={saved => { if (live.current) updateAgent(saved); if (live.current && viewRef.current === key) openPart("overview"); }} />;
  else if (agent && panel === "handoff") {
    let entry;
    try { entry = drafts.start(circleId, agent.agentId, agent); } catch { /* Report a bounded workspace, rather than discard another draft. */ }
    content = entry ? <AgentHandoff key={agent.agentId} api={scopedApi} circleId={circleId} source={agent} agents={catalogue.agents}
      initialDraft={entry.handoff} admitted={() => guard.current()} onClose={back}
      onDraftChange={(value, expected) => {
        if (!guard.current()) return false;
        const current = drafts.get(circleId, agent.agentId);
        if (!current || (expected && current.handoff !== expected)) return false;
        if (!drafts.handoff(circleId, agent.agentId, value, expected)) return false;
        if (value.policy && value.policy.agentRevision !== current.baseline?.revision) drafts.requireRead(circleId, agent.agentId);
        return true;
      }} onSaved={async () => {
        drafts.requireRead(circleId, agent.agentId); await refresh();
        if (guard.current() && live.current && viewRef.current === key) openPart("overview");
      }} /> : <Status>Kunne ikkje opne utkastet. Fullfør eit anna uferdig agentutkast først.</Status>;
  } else if (panel === "channels") content = <SettingsSection title={agent ? `Kvar ${agent.displayName} får svare` : "Agentar i kvar kanal"}>
    {channelPicker}
    {selectedChannel && <ChannelChatAgentsPanel key={selectedChannel.id} api={scopedApi} channelId={selectedChannel.id}
      privateChannel={selectedChannel.kind === "private"} agentId={agent?.agentId} />}
  </SettingsSection>;
  else if (agent && panel === "skills") content = <SettingsSection title="Ferdigheiter">
    <div className="sp-agent-skill-list">{editorParts.filter(part => part !== "behaviour").map(part => <SettingsRow key={part} label={agentPartTitles[part]}
      detail={skillDetail(agent, part)} onClick={() => openPart(part)} />)}</div>
  </SettingsSection>;
  else if (agent) {
    let entry;
    try { entry = drafts.start(circleId, agent.agentId, agent); } catch { /* Reading remains possible when the draft workspace is full. */ }
    content = <>
      <div className="sp-agent-activation">
        <CheckField toggle label={`På i ${circleName}`} hint={agent.enabled ? "Svarar i kanalane du slepp agenten inn i." : "Avslått i kretsen. Agenten svarar ingen stad."}
          checked={agent.enabled} disabled={pending || !entry || !!entry.needsRead || !!entry.conflicts.length || (!agent.enabled && !canActivate(agent))} onChange={() => void toggle(agent)} />
        {!agent.enabled && !canActivate(agent) && <p className="sp-help">Agenten kan ikkje slåast på enno, fordi noko han treng ikkje er sett opp. Sjå ferdigheitene nedanfor.</p>}
        {actionError?.agentId === agent.agentId && <Status tone="error">{actionError.message}</Status>}
        {entry?.needsRead && <><p>Vi veit ikkje om den siste endringa vart lagra. Hent oppsettet før du endrar meir.</p><Button disabled={pending || loading} onClick={() => void refresh()}>Hent lagra oppsett</Button></>}
      </div>
      {drafts.isDirty(circleId, agent.agentId) && <Status>Du har endringar som ikkje er lagra. Dei ligg klare når du opnar delen dei høyrer til.</Status>}
      <SettingsSection title="Kan agenten svare her?">
        {channelPicker}
        {selectedChannel ? <AgentChannelStatus key={`${agent.agentId}:${selectedChannel.id}:${agent.revision}`} api={scopedApi} channel={selectedChannel} agent={agent}
          modelConfigured={catalogue.workerAvailable} admitted={() => guard.current()} onAccess={() => openPart("channels")} />
          : <p className="sp-help">Vel ein kanal for å sjå om agenten får svare der.</p>}
      </SettingsSection>
      <SettingsSection title="Oppsett">
        <SettingsRow label={agentPartTitles.behaviour} detail={skillDetail(agent, "behaviour")} onClick={() => openPart("behaviour")} />
        <SettingsRow label="Samarbeid" detail="Kven agenten kan sende spørsmål vidare til" onClick={() => openPart("handoff")} />
      </SettingsSection>
      <SettingsSection title="Ferdigheiter">
        <div className="sp-agent-skill-list">{editorParts.filter(part => part !== "behaviour").map(part => <SettingsRow key={part}
          label={agentPartTitles[part]} detail={skillDetail(agent, part)} onClick={() => openPart(part)} />)}</div>
      </SettingsSection>
    </>;
  } else content = <>
    <p className="sp-help">Ein agent svarar når nokon nemner namnet eller eit av orda som vekkjer han. Han må vere på i kretsen og sleppt inn i kanalen.</p>
    {!catalogue.workerAvailable && <Status>Språkmodellen er ikkje kopla til her, så ingen agentar svarar no. Du kan likevel setje dei opp.</Status>}
    <SettingsSection title="Agentar" action={<Button variant="quiet" onClick={() => openAgent("new", "behaviour")}><Icon name="plus" />Ny agent</Button>}>
      {!catalogue.agents.length && <p>Ingen agentar her enno. Gi den første eit namn og nokre stikkord om korleis han skal svare.</p>}
      <div className="sp-agent-overview-list">{catalogue.agents.map(item => <SettingsRow key={item.agentId} label={item.displayName} leading={<Icon name="bot" />}
        detail={`${item.enabled ? `Svarar på ${wakesOn(item)}` : "Avslått – svarar ikkje"}${drafts.isDirty(circleId, item.agentId) ? " · ikkje lagra" : ""}`} onClick={() => openAgent(item.agentId)} />)}</div>
    </SettingsSection>
    <SettingsRow label="Agentar i kvar kanal" leading={<Icon name="hash" />} detail="Vel ein kanal og kven som får lese og svare der" onClick={() => navigate({ kind: "chat-agents", circleId, panel: "channels",
      ...(selectedChannel ? { channelId: selectedChannel.id } : {}) })} />
  </>;
  return <DestinationPage open title={`Agentar i ${circleName}`} closeLabel="Lukk agentar" onClose={back}>
    <div className="sp-agent-settings">
      {view.agentId && <Button className="sp-agent-list-return" variant="quiet" aria-label="Til agentlista" onClick={() => navigate(agentList(), "replace")}><Icon name="chevron-left" />Alle agentane</Button>}
      {agent && <header className="sp-agent-head"><span className="sp-item-leading" aria-hidden="true"><Icon name="bot" /></span><div>
        <h3 className="sp-agent-detail-heading">{agent.displayName}</h3><p className="sp-help">{panel === "channels" ? "Gjeld berre kanalen du vel" : `Gjeld heile ${circleName}`}</p></div></header>}
      {content}
    </div>
  </DestinationPage>;
}

function AgentChannelStatus({ api, channel, agent, modelConfigured, admitted, onAccess }: {
  api: CircleChatAgentApi; channel: Channel; agent: CircleChatAgent; modelConfigured: boolean; admitted(): boolean; onAccess(): void;
}) {
  const [state, setState] = useState<ChannelChatAgents | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const guard = useRef(admitted); guard.current = admitted;
  useEffect(() => {
    let live = true; setState(null); setError("");
    void api.listChannel(channel.id).then(value => { if (live && guard.current()) setState(value); })
      .catch(cause => { if (live && guard.current()) setError(errorText(cause)); });
    return () => { live = false; };
  }, [api, channel.id, reload]);
  const choice = state?.agents.find(item => item.agentId === agent.agentId);
  let status = "Ser etter …";
  if (error) status = "Ukjent";
  else if (state && !state.selectionAvailable) status = "Ukjent – kanalval er ikkje slått på her";
  else if (state && !modelConfigured) status = "Språkmodellen er ikkje kopla til";
  else if (state && !agent.enabled) status = "Avslått i kretsen";
  else if (state && !choice) status = "Agenten er ikkje tilgjengeleg i denne kanalen";
  else if (state && !choice?.enabled) status = "Nei, ikkje sleppt inn";
  else if (state) status = agent.workerAvailable ? "Ja" : "Ja, men ei ferdigheit manglar noko";
  return <>
    <SettingsSummary label={`Kan svare i ${channel.name}`} value={status} tone={error || (state && !choice?.enabled) ? "warning" : "neutral"} />
    {error && <><Status tone="error">Vi fekk ikkje sjekka kanalen.</Status><Button onClick={() => setReload(value => value + 1)}>Prøv igjen</Button></>}
    <SettingsRow label="Endre kanaltilgang" detail={`Slepp agenten inn i ${channel.name}, eller steng han ute`} onClick={onAccess} />
  </>;
}
