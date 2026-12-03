import type { HttpClient } from "./api";
import { isRecord } from "./types";

export type FactoryAnswer = Readonly<{ outcome: "done" | "needs-more-work"; answer: string }>;
export type FactoryCommand = Readonly<{ request_id: string; result: FactoryAnswer }>;
export type FactoryTask = Readonly<{
  id: string; message_id: string; process_link_id: string; instance_id: string;
  title: string; instructions: string; criteria: readonly string[];
  status: "pending" | "completed" | "cancelled"; process_status: string;
  can_complete: boolean; accepted_result: FactoryAnswer | null;
}>;
export type FactoryEntry = Readonly<{
  kind: "factory"; channel_id: string; channel_name: string;
  circle_id: string | null; circle_name: string | null; task: FactoryTask;
}>;
export type FactoryPage = Readonly<{ tasks: readonly FactoryEntry[]; next_cursor: string | null }>;

const text = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const nullableText = (v: unknown): v is string | null => v === null || text(v);
const uuid = (v: unknown): v is string => typeof v === "string" && /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(v);
const invalid = () => new Error("Kunne ikkje lese oppgåva frå Programvarefabrikken.");

function answer(v: unknown): FactoryAnswer {
  if (!isRecord(v) || !["done", "needs-more-work"].includes(String(v.outcome)) || !text(v.answer)) throw invalid();
  return { outcome: v.outcome as FactoryAnswer["outcome"], answer: v.answer };
}
export function decodeFactoryTask(v: unknown): FactoryTask {
  if (!isRecord(v) || !uuid(v.id) || !uuid(v.message_id) || !uuid(v.process_link_id) || !uuid(v.instance_id)
    || !text(v.title) || !text(v.instructions) || !Array.isArray(v.criteria) || !v.criteria.length || v.criteria.length > 8
    || !v.criteria.every(text) || !["pending", "completed", "cancelled"].includes(String(v.status))
    || !["running", "waiting", "completed", "cancelled", "failed"].includes(String(v.process_status)) || typeof v.can_complete !== "boolean") throw invalid();
  const accepted = v.accepted_result === null ? null : answer(v.accepted_result);
  if (v.can_complete && (v.status !== "pending" || !["running", "waiting"].includes(String(v.process_status)))) throw invalid();
  if (v.status === "completed" && accepted === null) throw invalid();
  return { id: v.id, message_id: v.message_id, process_link_id: v.process_link_id, instance_id: v.instance_id,
    title: v.title, instructions: v.instructions, criteria: v.criteria, status: v.status as FactoryTask["status"],
    process_status: String(v.process_status), can_complete: v.can_complete, accepted_result: accepted };
}
export function decodeFactoryPage(v: unknown): FactoryPage {
  if (!isRecord(v) || !Array.isArray(v.tasks) || v.tasks.length > 100 || !nullableText(v.next_cursor)) throw invalid();
  return { next_cursor: v.next_cursor, tasks: v.tasks.map((entry): FactoryEntry => {
    if (!isRecord(entry) || entry.kind !== "factory" || !uuid(entry.channel_id) || !text(entry.channel_name)
      || !nullableText(entry.circle_id) || !nullableText(entry.circle_name)) throw invalid();
    return { kind: "factory", channel_id: entry.channel_id, channel_name: entry.channel_name,
      circle_id: entry.circle_id, circle_name: entry.circle_name, task: decodeFactoryTask(entry.task) };
  }) };
}
export function sameFactoryAnswer(a: FactoryAnswer | null, b: FactoryAnswer): boolean {
  return a?.outcome === b.outcome && a.answer === b.answer;
}

// The journal belongs to one account and one activation. A lost HTTP response
// must not create a new command or silently replace the answer on retry.
export class FactoryJournal {
  constructor(private readonly storage: Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">) {}
  private key(owner: string, link: string, task: string): string {
    if (![owner, link, task].every(uuid)) throw invalid();
    return `sproyt:factory:completion:${owner}:${link}:${task}`;
  }
  read(owner: string, link: string, task: string): FactoryCommand | null {
    const raw = this.storage.getItem(this.key(owner, link, task));
    if (raw === null) return null;
    const v: unknown = JSON.parse(raw);
    if (!isRecord(v) || !uuid(v.request_id)) throw invalid();
    return { request_id: v.request_id, result: answer(v.result) };
  }
  pending(owner: string): readonly Readonly<{ link: string; task: string }>[] {
    if (!uuid(owner)) throw invalid();
    const prefix = `sproyt:factory:completion:${owner}:`;
    const pending: { link: string; task: string }[] = [];
    for (let i = 0; i < this.storage.length; i++) {
      const key = this.storage.key(i);
      if (!key?.startsWith(prefix)) continue;
      const [link, task, extra] = key.slice(prefix.length).split(":");
      if (!uuid(link) || !uuid(task) || extra !== undefined) throw invalid();
      this.read(owner, link, task);
      pending.push({ link, task });
    }
    return pending;
  }
  prepare(owner: string, link: string, task: string, result: FactoryAnswer): FactoryCommand {
    if (!result.answer.trim() || new TextEncoder().encode(result.answer).length > 8192) throw invalid();
    const existing = this.read(owner, link, task);
    if (existing) {
      if (!sameFactoryAnswer(existing.result, result)) throw new Error("Det førre svaret må avklarast før du kan sende eit anna.");
      return existing;
    }
    const command = { request_id: crypto.randomUUID(), result };
    const key = this.key(owner, link, task);
    this.storage.setItem(key, JSON.stringify(command));
    // Refuse the write if storage failed to retain the exact command.
    if (JSON.stringify(this.read(owner, link, task)) !== JSON.stringify(command)) throw invalid();
    return command;
  }
  acknowledge(owner: string, task: FactoryTask): boolean {
    const pending = this.read(owner, task.process_link_id, task.id);
    if (!pending || task.status !== "completed" || !sameFactoryAnswer(task.accepted_result, pending.result)) return false;
    this.storage.removeItem(this.key(owner, task.process_link_id, task.id));
    return true;
  }
}

export class SoftwareFactoryApi {
  constructor(private readonly http: HttpClient) {}
  available(owner: string, channel: string, admitted: () => boolean): Promise<boolean> {
    if (![owner, channel].every(uuid)) throw invalid();
    return this.http.json(`/api/v1/channels/${channel}/process-applications?process_key=software-delivery`, v => {
      if (!Array.isArray(v) || !v.every(item => isRecord(item) && uuid(item.id) && text(item.key) && text(item.name))) throw invalid();
      return v.some(item => item.key === "programvarefabrikk");
    }, { headers: { "x-sproyt-account": owner } }, admitted);
  }
  startMessage(owner: string, channel: string, message: string, admitted: () => boolean): Promise<{ id: string; status: string }> {
    if (![owner, channel, message].every(uuid)) throw invalid();
    return this.http.json("/api/v1/software-factory/message-cases", v => {
      if (!isRecord(v) || !uuid(v.id) || !text(v.status)) throw invalid();
      return { id: v.id, status: v.status };
    }, { method: "POST", headers: { "content-type": "application/json", "x-sproyt-account": owner },
      body: JSON.stringify({ channel_id: channel, source_message_id: message }) }, admitted);
  }
  tasks(owner: string, channel: string | undefined, cursor: string | null, signal: AbortSignal, admitted: () => boolean): Promise<FactoryPage> {
    const query = new URLSearchParams({ limit: "25" });
    if (channel) query.set("channel_id", channel);
    if (cursor) query.set("cursor", cursor);
    return this.http.json(`/api/v1/me/factory-tasks?${query}`, v => {
      const page = decodeFactoryPage(v);
      if (channel && page.tasks.some(t => t.channel_id !== channel)) throw invalid();
      return page;
    }, { signal, headers: { "x-sproyt-account": owner } }, admitted);
  }
  private path(link: string, task: string): string {
    if (!uuid(link) || !uuid(task)) throw invalid();
    return `/api/v1/software-factory/cases/${link}/tasks/${task}`;
  }
  task(owner: string, link: string, task: string, signal: AbortSignal, admitted: () => boolean): Promise<FactoryTask> {
    return this.http.json(this.path(link, task), v => this.exact(v, link, task), { signal, headers: { "x-sproyt-account": owner } }, admitted);
  }
  complete(owner: string, link: string, task: string, command: FactoryCommand, admitted: () => boolean): Promise<FactoryTask> {
    return this.http.json(`${this.path(link, task)}/complete`, v => {
      const result = this.exact(v, link, task);
      if (result.status !== "completed" || !sameFactoryAnswer(result.accepted_result, command.result)) throw invalid();
      return result;
    }, { method: "POST", headers: { "content-type": "application/json", "x-sproyt-account": owner }, body: JSON.stringify(command) }, admitted);
  }
  private exact(value: unknown, link: string, task: string): FactoryTask {
    const decoded = decodeFactoryTask(value);
    if (decoded.id !== task || decoded.process_link_id !== link) throw invalid();
    return decoded;
  }
}
