import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpClient } from "../src/api";
import { FactoryJournal, SoftwareFactoryApi, decodeFactoryTask } from "../src/software-factory";

const ids = Array.from({ length: 9 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
const [owner, link, task, nextTask, other] = ids as [string, string, string, string, string];
const answer = { outcome: "done" as const, answer: "Prøvd med ein annan brukar." };
class MemoryStorage {
  data = new Map<string, string>();
  get length() { return this.data.size; }
  key(i: number) { return [...this.data.keys()][i] ?? null; }
  getItem(key: string) { return this.data.get(key) ?? null; }
  setItem(key: string, value: string) { this.data.set(key, value); }
  removeItem(key: string) { this.data.delete(key); }
}
const dto = (overrides = {}) => ({ id: task, message_id: ids[5], process_link_id: link, instance_id: ids[6],
  title: "Mi oppgåve", instructions: "Prøv meldinga", criteria: ["Mottakar ser svaret"], status: "pending", process_status: "waiting",
  can_complete: true, accepted_result: null, ...overrides });

test("factory journals survive reload and keep the exact command separate for account and activation", () => {
  const storage = new MemoryStorage();
  const first = new FactoryJournal(storage).prepare(owner, link, task, answer);
  const reloaded = new FactoryJournal(storage);
  assert.deepEqual(reloaded.prepare(owner, link, task, answer), first);
  assert.deepEqual(reloaded.pending(owner), [{ link, task }]);
  assert.equal(reloaded.read(other, link, task), null);
  assert.equal(reloaded.read(owner, link, nextTask), null);
  assert.throws(() => reloaded.prepare(owner, link, task, { ...answer, answer: "Endra" }));
  assert.equal(reloaded.acknowledge(owner, decodeFactoryTask(dto({ status: "completed", can_complete: false, accepted_result: { ...answer, answer: "Noko anna" } }))), false);
  assert.equal(reloaded.acknowledge(owner, decodeFactoryTask(dto({ id: nextTask, status: "completed", can_complete: false, accepted_result: answer }))), false);
  assert.equal(reloaded.acknowledge(owner, decodeFactoryTask(dto({ status: "completed", can_complete: false, accepted_result: answer }))), true);
  assert.equal(reloaded.read(owner, link, task), null);
});

test("factory refuses missing or corrupt local persistence before sending", () => {
  const storage = new MemoryStorage();
  storage.setItem = () => { throw new Error("quota"); };
  assert.throws(() => new FactoryJournal(storage).prepare(owner, link, task, answer));
  storage.data.set(`sproyt:factory:completion:${owner}:${link}:${task}`, "not-json");
  assert.throws(() => new FactoryJournal(storage).prepare(owner, link, task, answer));
  assert.throws(() => decodeFactoryTask(dto({ status: "completed", can_complete: false })));
  assert.throws(() => decodeFactoryTask(dto({ status: "cancelled", can_complete: true })));
});

test("a lost completion response retries the same key and body; a different activation is rejected", async () => {
  const sent: RequestInit[] = [];
  const http = new HttpClient({ fetch: async (_path, init) => {
    sent.push(init!);
    if (sent.length === 1) throw new Error("reply lost after commit");
    return Response.json(dto({ status: "completed", can_complete: false, accepted_result: answer }));
  } });
  const journal = new FactoryJournal(new MemoryStorage());
  const api = new SoftwareFactoryApi(http);
  const command = journal.prepare(owner, link, task, answer);
  await assert.rejects(api.complete(owner, link, task, command, () => true));
  assert.deepEqual(journal.read(owner, link, task), command);
  const accepted = await api.complete(owner, link, task, journal.prepare(owner, link, task, answer), () => true);
  assert.equal(sent[0]!.body, sent[1]!.body);
  assert.equal(new Headers(sent[1]!.headers).get("x-sproyt-account"), owner);
  assert.equal(journal.acknowledge(owner, accepted), true);
  const wrong = new SoftwareFactoryApi(new HttpClient({ fetch: async () => Response.json(dto({ id: nextTask })) }));
  await assert.rejects(wrong.task(owner, link, task, new AbortController().signal, () => true));
  await assert.rejects(api.complete(owner, link, task, command, () => false));
  assert.equal(sent.length, 2);
});

test("message admission sends only source identity and the current account on every retry", async () => {
  const sent: RequestInit[] = [];
  const http = new HttpClient({ fetch: async (_path, init) => {
    sent.push(init!);
    if (sent.length === 1) throw new Error("unknown response");
    return new Response(JSON.stringify({ id: link, instance_id: task, status: "waiting" }), { status: 200 });
  }});
  const api = new SoftwareFactoryApi(http);
  await assert.rejects(api.startMessage(owner, ids[3]!, ids[4]!, () => true));
  await api.startMessage(owner, ids[3]!, ids[4]!, () => true);
  assert.equal(sent[0]!.body, sent[1]!.body);
  assert.deepEqual(JSON.parse(String(sent[0]!.body)), { channel_id: ids[3], source_message_id: ids[4] });
  assert.equal(new Headers(sent[0]!.headers).get("x-sproyt-account"), owner);
});

test("unsupported fixture identities have no factory capability and make no request", async () => {
  let calls = 0;
  const api = new SoftwareFactoryApi(new HttpClient({ fetch: async () => { calls++; return Response.json({ connected: true }); } }));
  assert.equal(await api.available("events-viewer", ids[3]!, () => true), false);
  assert.equal(await api.available(owner, "legacy-channel", () => true), false);
  assert.equal(calls, 0);
});
