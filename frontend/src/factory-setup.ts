import type { HttpClient } from "./api";
import { SoftwareFactoryApi } from "./software-factory";

// Each domain endpoint verifies the authenticated circle owner's permission.
export async function connectSoftwareFactory(http: HttpClient, circle: string, channel: string, account: string, admitted: () => boolean) {
  const prefix = `/api/v1/channels/${encodeURIComponent(channel)}`;
  const process = "software-delivery";
  const headers = {"x-sproyt-account": account, "content-type": "application/json"};
  const post = (body: object) => ({method: "POST", headers, body: JSON.stringify(body)});
  const connected = () => new SoftwareFactoryApi(http).available(account, channel, admitted);
  if (await connected()) return;
  const application = await http.json(`/api/v1/circles/${encodeURIComponent(circle)}/work-applications`, value => {
    if (!value || typeof value !== "object" || !("id" in value) || typeof value.id !== "string"
        || !("key" in value) || value.key !== "programvarefabrikk") throw new Error("Uventa svar for Programvarefabrikken.");
    return value.id;
  }, post({key: "programvarefabrikk", name: "Programvarefabrikk", enabled: true}), admitted);
  await http.empty(`${prefix}/process-bindings`, post({process_key: process, namespace: "programvarefabrikk",
    definition_name: process, definition_version: "1.0.0", enabled: true}), admitted);
  await http.empty(`${prefix}/process-applications`, post({process_key: process, application_id: application, enabled: true}), admitted);
  if (!await connected()) throw new Error("Koplinga til kanalen kunne ikkje stadfestast. Prøv igjen.");
}

export type FactoryConnection = { connected: boolean; setup_allowed: boolean };
export async function factoryConnection(http: HttpClient, channel: string, account: string, admitted: () => boolean): Promise<FactoryConnection> {
  return http.json(`/api/v1/channels/${encodeURIComponent(channel)}/software-factory/connection`, value => {
    if (!value || typeof value !== "object" || !("connected" in value) || typeof value.connected !== "boolean"
      || !("setup_allowed" in value) || typeof value.setup_allowed !== "boolean") throw new Error("Kunne ikkje lese fabrikkoppsettet.");
    return { connected: value.connected, setup_allowed: value.setup_allowed };
  }, { headers: { "x-sproyt-account": account } }, admitted);
}
