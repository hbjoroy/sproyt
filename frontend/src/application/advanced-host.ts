import type { AgentApi, IntegrationApi, ProcessApi, ProcessView } from "../api";
import type { Channel, Circle } from "../types";

/** Agent keys are returned to the open form only. Management metadata lives on the server. */
export function createAdvancedHost(deps: {
  agents: AgentApi; integrations: IntegrationApi; processes: ProcessApi;
  channels(): readonly Channel[]; circles(): ReadonlyMap<string, Circle>;
  capabilities(): { agent: boolean; heart: boolean };
}) {
  let agentBusy = false;
  let revision = 0;
  const listeners = new Set<() => void>();
  const publish = () => { revision++; for (const listener of listeners) listener(); };
  let processId = "";
  const channel = (id: string, manager = false) => {
    const value = deps.channels().find(item => item.id === id);
    if (!value || (manager && !["owner", "moderator"].includes(value.role))) throw new Error("Du har ikkje rettar til denne handlinga i kanalen.");
    return value;
  };
  const heart = () => { if (!deps.capabilities().heart) throw new Error("Heart er ikkje tilgjengeleg."); };
  return {
    revision: () => revision,
    subscribe: (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    listAgents: () => deps.agents.list(),
    agentBusy: () => agentBusy,
    async createAgent(channelId: string, name: string, scheduled: boolean, send: boolean) {
      if (!deps.capabilities().agent) throw new Error("Agenttilgang er ikkje tilgjengeleg.");
      channel(channelId, true);
      if (!name.trim()) throw new Error("Skriv eit namn på agenten.");
      if (agentBusy) throw new Error("Vent til førre handling er ferdig.");
      agentBusy = true;
      publish();
      try {
        const lifetime = scheduled ? 180 * 24 * 60 * 60_000 : 30 * 60_000;
        const expiresAt = new Date(Date.now() + lifetime).toISOString();
        const created = await deps.agents.create({
          displayName: name.trim(), provider: "sproyt-owner-ui", serviceIdentity: crypto.randomUUID(),
          purpose: `MCP-tilgang til kanal ${channelId}`, rateLimitPerMinute: 30, expiresAt
        });
        try {
          await deps.agents.grant(created.agentId, channelId, "read_history", expiresAt);
          if (send) await deps.agents.grant(created.agentId, channelId, "send_messages", expiresAt);
        } catch (error) {
          try { await deps.agents.revoke(created.agentId); }
          catch { throw new Error("Kanalrettane kunne ikkje opprettast, og tilbakekalling feila. Trekk tilbake agenttilgangen før du prøver igjen."); }
          throw error;
        }
        return created;
      } finally { agentBusy = false; publish(); }
    },
    rotateAgent: (id: string) => deps.agents.rotate(id),
    revokeAgent: (id: string) => deps.agents.revoke(id),
    async createGrafana(channelId: string) {
      const value = channel(channelId, true);
      if (value.is_direct) throw new Error("Grafana er ikkje tilgjengeleg i direktemeldingar.");
      return deps.integrations.createGrafana(channelId);
    },
    processId: () => processId,
    async setHeart(circleId: string, enabled: boolean) {
      heart();
      if (deps.circles().get(circleId)?.role !== "owner") throw new Error("Berre kretseigaren kan endre event-planlegging.");
      await deps.processes.setHeartFeature(circleId, enabled);
    },
    async startProcess(channelId: string, title: string) {
      heart();
      const value = channel(channelId);
      if (!value.circle_id || value.is_direct) throw new Error("Vel ein kretskanal før du startar planlegging.");
      processId = await deps.processes.startEventPlanning({ channelId, title: title.trim() || "Event-planlegging", requestId: crypto.randomUUID() });
      return processId;
    },
    async getProcess(id: string): Promise<ProcessView> { heart(); processId = id; return deps.processes.get(id); },
    async inspectProcess(id: string) { heart(); await deps.processes.inspect(id, crypto.randomUUID()); },
    async answerProcess(id: string, answer: "yes" | "no") { heart(); await deps.processes.answer(id, crypto.randomUUID(), answer); }
  };
}
export type AdvancedHost = ReturnType<typeof createAdvancedHost>;
