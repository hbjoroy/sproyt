import { expect as baseExpect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { ChatMessage } from "../src/types";
import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { replyInThread } from "./support/conversation";
import { skipDesktopOnIphone } from "./support/variants";
const expect = baseExpect.configure({ timeout: 15_000 });
test.setTimeout(60_000);

test("coalesced host publications retain bottom following until the DOM commit", async ({ page }) => {
  await page.setContent('<div id="timeline" style="height:400px;width:400px;overflow:auto"><div data-message-id="first" style="height:2000px"></div></div>');
  await page.addScriptTag({ content: transformSync(readFileSync(new URL("../src/ui/react/timeline-scroll.ts", import.meta.url), "utf8"),
    { loader: "ts", format: "iife", globalName: "ReadingController" }).code });
  const result = await page.evaluate(async () => {
    const api = (window as unknown as { ReadingController: typeof import("../src/ui/react/timeline-scroll") }).ReadingController;
    const controller = api.createTimelineScrollController();
    const timeline = document.getElementById("timeline")!;
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    controller.prepare({ key: "channel:a", messageIds: ["first"] });
    controller.viewportRef(timeline);
    await frame();
    const next = { key: "channel:a", messageIds: ["first", "last"] };
    controller.prepare(next);
    controller.prepare(next);
    const last = document.createElement("div");
    last.dataset.messageId = "last"; last.style.height = "200px";
    timeline.append(last);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const distance = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    last.style.paddingBottom = "160px";
    controller.prepare(next);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    controller.prepare(next);
    await frame();
    const layoutDistance = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    last.style.paddingBottom = "";
    await frame();
    const inputOffsets: number[] = [];
    for (const type of ["keydown", "touchstart", "pointerdown"]) {
      controller.goToLatest();
      await frame();
      const id = `input-${type}`;
      const ids = [...timeline.querySelectorAll<HTMLElement>("[data-message-id]")].map(element => element.dataset.messageId!);
      controller.prepare({ key: "channel:a", messageIds: [...ids, id] });
      const tail = document.createElement("div"); tail.dataset.messageId = id; tail.style.height = "40px";
      timeline.append(tail);
      timeline.dispatchEvent(type === "keydown" ? new KeyboardEvent(type, { key: "PageUp" }) : new Event(type));
      controller.prepare({ key: "channel:a", messageIds: [...ids, id] });
      timeline.scrollTop -= 10;
      controller.onScroll();
      const firstTop = timeline.scrollTop;
      const published = { key: "channel:a", messageIds: [...ids, id] };
      controller.prepare(published);
      const incoming = document.createElement("div"); incoming.dataset.messageId = `incoming-${type}`; incoming.style.height = "20px";
      const incomingPublication = { ...published, messageIds: [...published.messageIds, incoming.dataset.messageId] };
      controller.prepare(incomingPublication);
      timeline.append(incoming);
      await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
      inputOffsets.push(Math.abs(timeline.scrollTop - firstTop));
      controller.prepare(incomingPublication);
      timeline.scrollTop -= 290;
      controller.onScroll();
      const top = timeline.scrollTop;
      await frame();
      inputOffsets.push(Math.abs(timeline.scrollTop - top));
      controller.prepare(incomingPublication);
      timeline.dispatchEvent(type === "keydown" ? new KeyboardEvent(type, { key: "PageUp" }) : new Event(type));
      timeline.scrollTop -= 20;
      controller.onScroll();
      const ordinaryTop = timeline.scrollTop;
      await frame();
      inputOffsets.push(Math.abs(timeline.scrollTop - ordinaryTop));
    }
    controller.dispose();
    return { distance, layoutDistance, inputOffsets };
  });
  expect(result.distance).toBeLessThan(2);
  expect(result.layoutDistance).toBeLessThan(2);
  expect(result.inputOffsets.every(offset => offset < 2)).toBe(true);
});

test("inline pointer interaction defers reconciliation without losing native scroll or new-message following", async ({ page }) => {
  await page.setContent('<div id="timeline" style="height:400px;width:400px;overflow:auto"><div data-message-id="first" style="height:1000px"><button>Send</button></div></div>');
  await page.addScriptTag({ content: transformSync(readFileSync(new URL("../src/ui/react/timeline-scroll.ts", import.meta.url), "utf8"),
    { loader: "ts", format: "iife", globalName: "ReadingController" }).code });
  const result = await page.evaluate(async () => {
    const api = (window as unknown as { ReadingController: typeof import("../src/ui/react/timeline-scroll") }).ReadingController;
    const controller = api.createTimelineScrollController();
    const timeline = document.getElementById("timeline")!;
    const first = timeline.querySelector<HTMLElement>('[data-message-id="first"]')!;
    const button = first.querySelector("button")!;
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const pointer = (name: string, target: EventTarget) => target.dispatchEvent(new PointerEvent(name, { bubbles: true, pointerId: 7, button: 0 }));
    const distance = () => timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    controller.prepare({ key: "channel:a", messageIds: ["first"] }); controller.viewportRef(timeline); await frame();
    // Model a browser scrolling an inline submit button into view as the
    // expanded message grows, before the pending resize is reconciled.
    first.style.height = "1200px"; timeline.scrollTop = 735; controller.onScroll();
    pointer("pointerdown", button);
    const beforeClick = timeline.scrollTop;
    controller.prepare({ key: "channel:a", messageIds: ["first", "last"] });
    const last = document.createElement("div"); last.dataset.messageId = "last"; last.style.height = "200px"; timeline.append(last);
    await frame();
    const duringClick = timeline.scrollTop;
    pointer("pointerup", document.body); // release outside the timeline
    await frame();
    const followedAfterRelease = distance();

    // Shrinking an inline form at the bottom clamps the browser's scrollTop;
    // this is not a choice to stop following later messages.
    controller.goToLatest(); await frame();
    pointer("pointerdown", button);
    last.style.height = "80px"; controller.onScroll();
    const clampedDistance = distance();
    pointer("pointerup", document.body); await frame();
    const extra = document.createElement("div"); extra.dataset.messageId = "extra"; extra.style.height = "100px";
    controller.prepare({ key: "channel:a", messageIds: ["first", "last", "extra"] }); timeline.append(extra); await frame();
    const followedAfterClamp = distance();

    // Genuine upward movement mixed with a layout clamp still wins.
    controller.goToLatest(); await frame();
    pointer("pointerdown", button);
    first.style.height = "1100px";
    timeline.scrollTop -= 120; controller.onScroll();
    const readerTop = timeline.scrollTop;
    pointer("pointercancel", document.body); await frame();
    const next = document.createElement("div"); next.dataset.messageId = "next"; next.style.height = "400px";
    controller.prepare({ key: "channel:a", messageIds: ["first", "last", "extra", "next"] }); timeline.append(next); await frame();
    const readerOffset = Math.abs(timeline.scrollTop - readerTop);

    // Starting away from the bottom and scrolling directly back down also
    // resumes following when a subsequent message arrives.
    pointer("pointerdown", button);
    timeline.scrollTop = timeline.scrollHeight - timeline.clientHeight; controller.onScroll();
    pointer("pointerup", document.body); await frame();
    const down = document.createElement("div"); down.dataset.messageId = "down"; down.style.height = "100px";
    controller.prepare({ key: "channel:a", messageIds: ["first", "last", "extra", "next", "down"] }); timeline.append(down); await frame();
    const followedAfterDown = distance();

    // Scrolling up and then back to the bottom during one gesture resumes
    // following, just as ordinary timeline scroll events do.
    controller.goToLatest(); await frame();
    pointer("pointerdown", button);
    timeline.scrollTop -= 120; controller.onScroll();
    timeline.scrollTop = timeline.scrollHeight - timeline.clientHeight; controller.onScroll();
    pointer("pointerup", document.body); await frame();
    const returned = document.createElement("div"); returned.dataset.messageId = "returned"; returned.style.height = "100px";
    controller.prepare({ key: "channel:a", messageIds: ["first", "last", "extra", "next", "down", "returned"] }); timeline.append(returned); await frame();
    const followedAfterReturn = distance();

    // An explicit message reveal remains pending until the gesture is over.
    const beforeReveal = timeline.scrollTop;
    pointer("pointerdown", button);
    controller.prepare({ key: "channel:a", messageIds: ["first", "last", "extra", "next", "down", "returned"], revealMessageId: "last" });
    await frame();
    const heldReveal = Math.abs(timeline.scrollTop - beforeReveal);
    pointer("pointerup", document.body); await frame();
    const revealed = Math.abs(last.getBoundingClientRect().top - timeline.getBoundingClientRect().top - 24);

    // A channel switch must not be blocked by the old channel's pointer.
    pointer("pointerdown", button);
    controller.prepare({ key: "channel:b", messageIds: ["other"] });
    const other = document.createElement("div"); other.dataset.messageId = "other"; other.style.height = "900px";
    timeline.replaceChildren(other); await frame();
    const switchedBottom = distance();
    pointer("pointerup", document.body); await frame();
    const afterOldRelease = distance();
    controller.dispose();
    return { beforeClick, duringClick, followedAfterRelease, clampedDistance, followedAfterClamp, readerOffset, followedAfterDown, followedAfterReturn, heldReveal, revealed, switchedBottom, afterOldRelease };
  });
  expect(result.beforeClick).toBe(735);
  expect(result.duringClick).toBe(result.beforeClick);
  expect(result.followedAfterRelease).toBeLessThan(2);
  expect(result.clampedDistance).toBeLessThan(2);
  expect(result.followedAfterClamp).toBeLessThan(2);
  expect(result.readerOffset).toBeLessThan(2);
  expect(result.followedAfterDown).toBeLessThan(2);
  expect(result.followedAfterReturn).toBeLessThan(2);
  expect(result.heldReveal).toBeLessThan(2);
  expect(result.revealed).toBeLessThan(2);
  expect(result.switchedBottom).toBeLessThan(2);
  expect(result.afterOldRelease).toBeLessThan(2);
});

test("ordinary restores retain their content anchor across regrouped prepends while user scroll and reveal choose new anchors", async ({ page }) => {
  await page.setContent('<div id="timeline" style="height:400px;width:400px;overflow:auto"><div id="heading" style="height:95px"></div><div data-message-id="162" style="height:125px"></div><div data-message-id="tail" style="height:1200px"></div></div>');
  await page.addScriptTag({ content: transformSync(readFileSync(new URL("../src/ui/react/timeline-scroll.ts", import.meta.url), "utf8"),
    { loader: "ts", format: "iife", globalName: "ReadingController" }).code });
  const result = await page.evaluate(async () => {
    const api = (window as unknown as { ReadingController: typeof import("../src/ui/react/timeline-scroll") }).ReadingController;
    let controller: ReturnType<typeof api.createTimelineScrollController>;
    controller = api.createTimelineScrollController({ onPositionChanged: () => { controller.readingPosition(); } });
    const timeline = document.getElementById("timeline")!;
    const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const ids = () => [...timeline.querySelectorAll<HTMLElement>("[data-message-id]")].map(e => e.dataset.messageId!);
    const publish = () => controller.prepare({ key: "channel:a", messageIds: ids() });
    const offset = () => timeline.querySelector('[data-message-id="162"]')!.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
    publish(); controller.viewportRef(timeline); await frame();
    timeline.dispatchEvent(new WheelEvent("wheel", { deltaY: -1000 })); timeline.scrollTop = 0; controller.onScroll(); await frame();
    const original = offset();
    controller.prepare({ key: "channel:a", messageIds: ["161", "162", "tail"] });
    document.getElementById("heading")!.remove();
    const first = document.createElement("div"); first.dataset.messageId = "161"; first.style.height = "125px";
    timeline.prepend(first); await frame(); controller.readingPosition();
    const firstDelta = Math.abs(offset() - original);
    // Simulate native scroll anchoring while a transient loading row grows.
    // The offset already matches, so no corrective scroll write is needed.
    controller.prepare({ key: "channel:a", messageIds: ids() });
    const loading = document.createElement("div"); loading.style.height = "40px";
    timeline.prepend(loading); timeline.scrollTop = 70; await frame();
    if (controller.readingPosition()?.position.anchorId !== "162") throw new Error("Native anchoring lost the reader");
    controller.prepare({ key: "channel:a", messageIds: ["12", "161", "162", "tail"] });
    const older = document.createElement("div"); older.dataset.messageId = "12"; older.style.height = "500px";
    timeline.prepend(older); first.style.height = "116px"; await frame(); publish(); await frame();
    const secondDelta = Math.abs(offset() - original);
    timeline.dispatchEvent(new WheelEvent("wheel", { deltaY: -120 })); timeline.scrollTop -= 120; controller.onScroll(); await frame();
    const userAnchor = controller.readingPosition()!.position.anchorId;
    controller.prepare({ key: "channel:a", messageIds: ids(), revealMessageId: "tail" }); await frame();
    const revealTop = timeline.scrollTop;
    const tailOffset = () => timeline.querySelector('[data-message-id="tail"]')!.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
    const revealedOffset = tailOffset();
    timeline.append(document.createComment("observer reconciliation")); await frame();
    const observerDrift = Math.abs(tailOffset() - revealedOffset);
    publish(); await frame();
    const revealDrift = Math.abs(timeline.scrollTop - revealTop);
    const publicationDrift = Math.abs(tailOffset() - revealedOffset);
    controller.dispose();
    return { firstDelta, secondDelta, userAnchor, revealedOffset, observerDrift, publicationDrift, revealDrift };
  });
  expect(result.firstDelta).toBeLessThan(3);
  expect(result.secondDelta).toBeLessThan(3);
  expect(result.userAnchor).not.toBe("162");
  expect(result.revealedOffset).toBeGreaterThanOrEqual(0);
  expect(result.revealedOffset).toBeLessThanOrEqual(25);
  expect(result.observerDrift).toBeLessThan(3);
  expect(result.publicationDrift).toBeLessThan(3);
  expect(result.revealDrift).toBeLessThan(3);
});

type Command = { type: string; request_id: string; payload: { channel_id?: string; before?: number; limit?: number; sequence?: number; root_message_id?: string } };
const root = (channel: string, sequence: number): ChatMessage => ({ id: `${channel}-${sequence}`, channel_id: channel,
  parent_message_id: null, sender_id: "reader", sender_display_name: "Lesar", body: `Melding ${sequence} ${"kontekst ".repeat(55)}`,
  sequence, sent_at: "2025-01-01T12:00:00Z", edited_at: null, deleted_at: null });
const viewport = (page: Page) => page.locator("#sproyt-react-preview .sp-channel-pane .sp-timeline[aria-label='Meldingar']");
async function select(page: Page, channel: string) {
  const back = page.getByRole("button", { name: "Samtalar", exact: true });
  if (await back.isVisible()) await back.click();
  await page.getByRole("button", { name: new RegExp(`^# ${channel}(?: \\d+ uleste)?$`) }).click();
}
async function anchor(page: Page) {
  return viewport(page).evaluate(element => {
    const bounds = element.getBoundingClientRect();
    const message = [...element.querySelectorAll<HTMLElement>("[data-message-id]")].find(item => item.getBoundingClientRect().bottom > bounds.top + 1)!;
    return { id: message.dataset.messageId!, offset: message.getBoundingClientRect().top - bounds.top };
  });
}
async function expectAnchor(page: Page, saved: { id: string; offset: number }) {
  await expect.poll(async () => {
    const item = viewport(page).locator(`[data-message-id="${saved.id}"]`);
    if (!await item.count()) return Infinity;
    return Math.abs(await item.evaluate(element => element.getBoundingClientRect().top - element.parentElement!.getBoundingClientRect().top) - saved.offset);
  }).toBeLessThan(3);
}

function readingServer(initialRead = 40, channelMessages?: ChatMessage[], holdReactions = false) {
  const messages = new Map(["a", "b"].map(channel => [channel, Array.from({ length: 160 }, (_, index) => root(channel, index + 1))]));
  if (channelMessages) messages.set("a", channelMessages);
  const reads = new Map([["a", initialRead], ["b", 160]]);
  const sockets = new Map<Page, WebSocketRoute>();
  const acknowledgements: { page: Page; channel: string; sequence: number }[] = [];
  const pages: Command[] = [];
  const threadAcknowledgements: number[] = [];
  const replies = Array.from({ length: 20 }, (_, index) => ({ ...root("a", 161 + index), id: `reply-${index}`, parent_message_id: "a-41" }));
  let hold = false;
  const held: (() => void)[] = [];
  const reactionRequests: Command[] = [];
  const currentReactions: { message_id: string; emoji: string; count: number; reacted_by_me: boolean; user_ids: string[] }[] = [];
  const emit = (socket: WebSocketRoute, type: string, payload: unknown, request_id?: string) => socket.send(JSON.stringify({ protocol: "sproyt.chat.v1", type, payload, request_id }));
  return {
    reads, acknowledgements, threadAcknowledgements, pages, reactionRequests,
    hold: (value: boolean) => { hold = value; },
    release: () => { hold = false; holdReactions = false; held.splice(0).forEach(respond => respond()); },
    disconnect: (page: Page) => sockets.get(page)!.close({ code: 1012, reason: "reading reconnect" }),
    marker: (channel: string, sequence: number) => {
      reads.set(channel, Math.max(reads.get(channel) ?? 0, sequence));
      for (const socket of sockets.values()) emit(socket, "chat", { event: { type: "read_marker_updated", channel_id: channel, user_id: "reader", sequence } });
    },
    append: (channel: string) => {
      const list = messages.get(channel)!;
      const message = root(channel, list.length + 1); list.push(message);
      for (const socket of sockets.values()) emit(socket, "chat", { event: { type: "message_accepted", message } });
      return message;
    },
    reaction: (channel: string, sequence: number) => {
      currentReactions.push({ message_id: `${channel}-${sequence}`, emoji: "👍", count: 1, reacted_by_me: false, user_ids: ["peer"] });
      for (const socket of sockets.values()) emit(socket, "chat", { event: { type: "message_reaction_changed", change: {
        channel_id: channel, message_id: `${channel}-${sequence}`, user_id: "peer", emoji: "👍", added: true, count: 1
      } } });
    },
    appendReply: () => {
      const message = { ...root("a", replies.at(-1)!.sequence + 1), id: `reply-${replies.length}`, parent_message_id: "a-41" };
      replies.push(message);
      for (const socket of sockets.values()) emit(socket, "chat", { event: { type: "message_accepted", message } });
      return message;
    },
    install: async (page: Page, link = "") => {
      await page.routeWebSocket(/\/ws(?:\?|$)/, socket => {
        sockets.set(page, socket);
        socket.onMessage(data => {
          const command = JSON.parse(String(data)) as Command;
          const reply = (type: string, payload: unknown) => emit(socket, type, payload, command.request_id);
          const channel = command.payload?.channel_id ?? "a";
          switch (command.type) {
            case "hello": reply("hello", { participant_id: "reader" }); break;
            case "ping": emit(socket, "pong", undefined); break;
            case "list_users": reply("users_listed", { users: [] }); break;
            case "list_my_circles": reply("circles_listed", { circles: [] }); break;
            case "list_mentions": reply("mentions_listed", { mentions: [] }); break;
            case "list_tasks": reply("tasks_listed", { tasks: [] }); break;
            case "list_my_channels": reply("channels_listed", { channels: [...messages].map(([id, list]) => ({
              id, slug: id, name: id, kind: "public", circle_id: null, direct_user_id: null, is_direct: false,
              description: "", role: "member", last_read_sequence: reads.get(id), latest_sequence: list.length
            })) }); break;
            case "subscribe_channel": reply("subscription_started", { channel_id: channel, history: messages.get(channel)!.slice(-50) }); break;
            case "list_thread_summaries": reply("thread_summaries_listed", { channel_id: channel, summaries: [] }); break;
            case "list_channel_reactions": {
              reactionRequests.push(command);
              const reactions = currentReactions.filter(item => item.message_id.startsWith(`${channel}-`));
              const respond = () => reply("channel_reactions_listed", { channel_id: channel, reactions });
              if (holdReactions) held.push(respond); else respond();
              break;
            }
            case "load_thread": {
              const respond = () => reply("thread_loaded", { root_message_id: "a-41", messages: [root("a", 41), ...replies] });
              if (hold) held.push(respond); else respond();
              break;
            }
            case "mark_thread_read":
              threadAcknowledgements.push(command.payload.sequence!);
              reply("thread_read_updated", { summary: { root_message_id: "a-41", reply_count: replies.length,
                unread_count: 0, latest_sequence: replies.at(-1)!.sequence } }); break;
            case "load_recent_messages": {
              pages.push(command);
              const respond = () => reply("messages_loaded", { channel_id: channel,
                messages: messages.get(channel)!.filter(item => item.sequence < (command.payload.before ?? Infinity)).slice(-(command.payload.limit ?? 50)) });
              if (hold) held.push(respond); else respond();
              break;
            }
            case "mark_read": {
              const sequence = command.payload.sequence!;
              acknowledgements.push({ page, channel, sequence });
              reads.set(channel, Math.max(reads.get(channel) ?? 0, sequence));
              reply("read_marker_updated", { membership: { channel_id: channel, user_id: "reader", role: "member", joined_at: "2025-01-01T00:00:00Z", last_read_sequence: reads.get(channel) } });
              for (const peer of sockets.values()) emit(peer, "chat", { event: { type: "read_marker_updated", channel_id: channel, user_id: "reader", sequence: reads.get(channel) } });
              break;
            }
          }
        });
      });
      await page.goto(`/?participant=reading-regression&channel=a${link}`);
      await expect(page.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
      await page.bringToFront();
    }
  };
}

for (const count of [19, 20, 21, 160]) test(`never-read channel opens at its last 20 roots out of ${count}, with older history on demand`, async ({ page }) => {
  const server = readingServer(0, Array.from({ length: count }, (_, index) => root("a", index + 1)));
  await server.install(page);
  const target = viewport(page).locator(`[data-message-id="a-${Math.max(1, count - 19)}"]`);
  await expect(target).toBeVisible();
  await expect.poll(() => target.evaluate(element => Math.abs(element.getBoundingClientRect().top
    - element.parentElement!.getBoundingClientRect().top))).toBeLessThan(125);
  // Initial newest-page loading is allowed; never backfill to sequence zero.
  expect(server.pages.filter(command => command.payload.before !== undefined)).toHaveLength(0);
  await expect.poll(() => server.reads.get("a")!).toBeGreaterThan(0);
  expect(server.reads.get("a")!).toBeLessThan(count);
  const saved = await anchor(page);
  server.append("a");
  await expectAnchor(page, saved);
  if (count === 160) {
    await expect(viewport(page).locator('[data-message-id="a-1"]')).toHaveCount(0);
    await viewport(page).evaluate(element => { element.dispatchEvent(new Event("wheel")); element.scrollTop = 0; element.dispatchEvent(new Event("scroll")); });
    await expect.poll(() => server.pages.filter(command => command.payload.before !== undefined).length).toBeGreaterThan(0);
  }
});

test("never-read channel pages through reply-only and deleted tails only far enough for 20 roots", async ({ page }) => {
  const messages = Array.from({ length: 160 }, (_, index) => root("a", index + 1));
  messages.push(...Array.from({ length: 100 }, (_, index) => ({ ...root("a", 161 + index),
    parent_message_id: index < 50 ? "a-160" : null, deleted_at: index >= 50 ? "2025-01-02T00:00:00Z" : null })));
  const server = readingServer(0, messages);
  server.hold(true);
  await server.install(page);
  expect(server.acknowledgements).toHaveLength(0);
  server.release();
  const target = viewport(page).locator('[data-message-id="a-141"]');
  await expect(target).toBeVisible();
  await expect.poll(() => target.evaluate(element => element.getBoundingClientRect().top
    - element.parentElement!.getBoundingClientRect().top)).toBeLessThan(125);
  await expect(viewport(page).locator('[data-message-id="a-1"]')).toHaveCount(0);
  expect(server.pages.length).toBeLessThanOrEqual(4);
  await expect.poll(() => server.reads.get("a")!).toBeGreaterThan(0);
  expect(server.reads.get("a")!).toBeLessThan(160);
});

test("a delayed reaction snapshot cannot erase a newer live reaction", async ({ page }) => {
  const server = readingServer(40, undefined, true);
  await server.install(page);
  const message = viewport(page).locator('[data-message-id="a-43"]');
  await expect(message).toHaveCount(1);
  server.reaction("a", 43);
  await expect(message.getByRole("button", { name: "👍: 1 reaksjonar", exact: true })).toHaveCount(1);
  server.release();
  await expect.poll(() => server.reactionRequests.length).toBe(2);
  await expect(message.getByRole("button", { name: "👍: 1 reaksjonar", exact: true })).toHaveCount(1);
});

test("unrelated messages and reactions preserve focused draft, reading anchor and open task details", async ({ page }) => {
  const taskId = "c63ac052-a05a-4b5d-bfff-04429338df90";
  const messages = Array.from({ length: 160 }, (_, index) => root("a", index + 1));
  messages[40] = { ...messages[40]!, body: `[[process-task:${taskId}]]` };
  await page.route(/\/api\/v1\/process-pilot\/tasks\//, route => route.fulfill({ json: {
    id: taskId, message_id: "a-41", instance_id: "instance-1", node_id: "review",
    status: "pending", process_status: "waiting", title: "Oversikt over saka", assignee_id: "reader",
    assignee_name: "Lesar", can_complete: true, delivery_status: "ready"
  } }));
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const server = readingServer(40, messages);
  await server.install(page);
  const preview = page.locator("#sproyt-react-preview");
  const task = viewport(page).locator('[data-message-id="a-41"] .sp-process-task');
  await expect(task.locator("summary")).toContainText("Oversikt over saka");
  await task.locator("summary").click();
  await expect(task.getByRole("button", { name: "Fullfør oppgåva", exact: true })).toBeVisible();
  const composer = preview.getByRole("textbox", { name: "Skriv melding", exact: true });
  const draft = "Eit uferdig utkast medan andre skriv og reagerer";
  await composer.fill(draft);
  await composer.evaluate(element => (element as HTMLTextAreaElement).setSelectionRange(5, 12));
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const saved = await anchor(page);
  const assertContext = async () => {
    await expect(composer).toBeFocused();
    await expect(composer).toHaveValue(draft);
    expect(await composer.evaluate(element => ({ start: (element as HTMLTextAreaElement).selectionStart, end: (element as HTMLTextAreaElement).selectionEnd }))).toEqual({ start: 5, end: 12 });
    await expect(task).toHaveAttribute("open", "");
    await expectAnchor(page, saved);
  };
  await assertContext();
  server.append("b");
  await expect(preview.getByRole("button", { name: /^# b\b.* 1 uleste$/, includeHidden: true })).toHaveCount(1);
  await assertContext();
  server.append("a");
  await expect(viewport(page).locator('[data-message-id="a-161"]')).toHaveCount(1);
  await assertContext();
  server.reaction("b", 159);
  server.reaction("a", 43);
  await expect(viewport(page).locator('[data-message-id="a-43"]').getByRole("button", { name: "👍: 1 reaksjonar", exact: true })).toHaveCount(1);
  await assertContext();
  expect(errors).toEqual([]);
});

test("opening pages acknowledges only visible messages; reload restores the view and a fresh tab uses the watermark", async ({ page }) => {
  const server = readingServer(); server.hold(true);
  await server.install(page);
  expect(server.acknowledgements).toHaveLength(0);
  await expect.poll(() => server.pages.length).toBe(1);
  expect(server.acknowledgements).toHaveLength(0);
  server.release();
  await expect(viewport(page).locator('[data-message-id="a-41"]')).toHaveCount(1);
  await expect.poll(() => viewport(page).locator('[data-message-id="a-41"]').evaluate(element => element.getBoundingClientRect().top - element.parentElement!.getBoundingClientRect().top)).toBeGreaterThan(40);
  await expect.poll(() => server.reads.get("a")!).toBeGreaterThan(40);
  expect(server.reads.get("a")).toBeLessThan(50);
  await expect(viewport(page).getByRole("separator", { name: /^(?:Uleste meldingar|Nytt sidan sist)$/ })).toBeVisible();
  const persisted = server.reads.get("a")!;
  const beforeReload = await anchor(page);
  await page.reload();
  await expectAnchor(page, beforeReload);
  expect(server.reads.get("a")).toBeGreaterThanOrEqual(persisted);
  const fresh = await page.context().newPage();
  const latestRead = server.reads.get("a")!;
  await server.install(fresh);
  await expect.poll(() => viewport(fresh).locator(`[data-message-id="a-${latestRead + 1}"]`).evaluate(element => {
    const top = element.getBoundingClientRect().top - element.parentElement!.getBoundingClientRect().top;
    return top > 40 && top < 140;
  })).toBe(true);
  await fresh.close();
});

for (const width of [390, 1440]) test.describe(`native thread scrolling at ${width}px`, () => {
test.use({ isMobile: false, hasTouch: false });
test(`native wheel over thread messages scrolls the thread at ${width}px`, async ({ page }) => {
  skipDesktopOnIphone(width);
  await page.setViewportSize({ width, height: 700 });
  const server = readingServer(); await server.install(page);
  await replyInThread(viewport(page).locator('[data-message-id="a-41"]'));
  const thread = page.locator("#sproyt-react-preview .sp-thread-replies");
  await expect(thread.locator('[data-message-id="reply-19"]')).toHaveCount(1);
  await expect.poll(() => thread.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(2);
  const before = await thread.evaluate(element => element.scrollTop);
  expect(before).toBeGreaterThan(250);
  const box = (await thread.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -300);
  await expect.poll(() => thread.evaluate(element => element.scrollTop), { timeout: 3000 }).toBeLessThan(before - 100);
  await expect(page.locator(".sp-thread-pane").getByRole("textbox", { name: "Svar i tråden" })).toBeInViewport();
});
});

for (const height of [700, 360]) test(`native touch over thread messages scrolls the mobile thread at ${height}px height`, async ({ browser, browserName, baseURL }) => {
  test.skip(browserName !== "chromium", "Trusted swipe injection uses Chromium's input protocol.");
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height }, hasTouch: true, isMobile: true, serviceWorkers: "block" });
  try {
    const page = await context.newPage();
    const server = readingServer(); await server.install(page);
    await replyInThread(viewport(page).locator('[data-message-id="a-41"]'));
    const thread = page.locator("#sproyt-react-preview .sp-thread-replies");
    await expect(thread.locator('[data-message-id="reply-19"]')).toHaveCount(1);
    await expect.poll(() => thread.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)).toBeLessThan(2);
    const before = await thread.evaluate(element => element.scrollTop);
    const box = (await thread.boundingBox())!;
    const input = await context.newCDPSession(page);
    const point = { x: box.x + box.width / 2, y: box.y + box.height * .25 };
    const moveTo = (step: number) => input.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: point.x, y: point.y + step * box.height * .045 }] });
    // A swipe leaves the spot at once. A finger that rests there is a long press, which opens the message's actions.
    await Promise.all([input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] }), moveTo(1), moveTo(2)]);
    for (let step = 3; step <= 12; step++) {
      await moveTo(step);
      if (step === 6) server.appendReply();
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    }
    await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect(thread.locator('[data-message-id="reply-20"]')).toHaveCount(1);
    await expect.poll(() => thread.evaluate(element => element.scrollTop), { timeout: 3000 }).toBeLessThan(before - Math.min(100, box.height * .25));
  } finally { await context.close(); }
});

test("loading a hidden thread does not mark replies read and a peer reply preserves the visible thread position", async ({ page }) => {
  const server = readingServer(); await server.install(page);
  await expect.poll(() => server.reads.get("a")!).toBeGreaterThan(40);
  server.hold(true);
  await replyInThread(viewport(page).locator('[data-message-id="a-41"]'));
  // Mobile and desktop both hide the conversation through the compact list view.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Samtalar", exact: true }).click();
  const before = server.reads.get("a");
  server.release();
  await expect(page.locator('.sp-thread-replies [data-message-id="reply-19"]')).toHaveCount(1);
  expect(server.threadAcknowledgements).toHaveLength(0);
  expect(server.reads.get("a")).toBe(before);
  await select(page, "a");
  await expect.poll(() => server.threadAcknowledgements.at(-1)).toBe(180);
  const thread = page.locator("#sproyt-react-preview .sp-thread-replies");
  await thread.evaluate(element => { element.scrollTop = element.scrollHeight / 3; element.dispatchEvent(new Event("scroll")); });
  const saved = await thread.evaluate(element => {
    const top = element.getBoundingClientRect().top;
    const item = [...element.querySelectorAll<HTMLElement>("[data-message-id]")].find(item => item.getBoundingClientRect().bottom > top + 1)!;
    return { id: item.dataset.messageId!, offset: item.getBoundingClientRect().top - top };
  });
  server.appendReply();
  await expect(thread.locator('[data-message-id="reply-20"]')).toHaveCount(1);
  await expect(viewport(page).locator('[data-message-id="a-41"]').getByRole("button", { name: /^Opne tråd/, includeHidden: true })).toHaveCount(1);
  await expect.poll(async () => Math.abs(await thread.locator(`[data-message-id="${saved.id}"]`).evaluate(element =>
    element.getBoundingClientRect().top - element.closest(".sp-thread-replies")!.getBoundingClientRect().top) - saved.offset)).toBeLessThan(3);
  expect(server.threadAcknowledgements.at(-1)).toBe(180);
  expect(server.reads.get("a")).toBe(180);
});

test("returning across two channels restores an older message and offset, including reconnect and later layout changes", async ({ page }) => {
  const server = readingServer(); await server.install(page);
  await expect.poll(() => server.reads.get("a")!).toBeGreaterThan(40);
  const saved = await anchor(page);
  await select(page, "b");
  await expect.poll(() => anchor(page).then(value => value.id)).toContain("b-");
  await select(page, "a");
  await expectAnchor(page, saved);
  server.disconnect(page);
  await expect(page.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled({ timeout: 15_000 });
  await expectAnchor(page, saved);
  // Late media/reaction layout above the reader must retain the content anchor.
  await viewport(page).locator('[data-message-id="a-11"]').evaluate(element => {
    const image = document.createElement("img"); image.alt = "Seint bilete";
    image.src = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='300'%3E%3C/svg%3E";
    image.style.height = "300px"; element.append(image);
  });
  await expectAnchor(page, saved);
  const before = server.reads.get("a"); server.append("a");
  await expect(viewport(page).locator('[data-message-id="a-161"]')).toHaveCount(1);
  await expectAnchor(page, saved);
  expect(server.reads.get("a")).toBe(before);
  const latest = page.getByRole("button", { name: "Gå til siste", exact: true }).filter({ visible: true });
  if (!await latest.count()) await page.locator(".kr-room-name").click();
  await latest.click();
  await expect.poll(() => server.reads.get("a")).toBe(161);
  server.append("a");
  await expect.poll(() => server.reads.get("a")).toBe(162);
});

test("a second client and late lower read markers update badges without moving the first client", async ({ page, context }) => {
  const server = readingServer(); await server.install(page);
  await expect.poll(() => server.reads.get("a")!).toBeGreaterThan(40);
  const saved = await anchor(page);
  const second = await context.newPage();
  await server.install(second, "&message=a-80&sequence=80");
  await second.bringToFront();
  await expect.poll(() => server.reads.get("a")!).toBeGreaterThanOrEqual(80);
  expect(server.reads.get("a")).toBeLessThan(90);
  await page.bringToFront();
  await expectAnchor(page, saved);
  server.marker("a", 10);
  await expectAnchor(page, saved);
  // This entry restores its position; a genuinely new tab uses the furthest marker.
  const persisted = server.reads.get("a")!;
  await page.reload();
  await expectAnchor(page, saved);
  expect(server.reads.get("a")).toBeGreaterThanOrEqual(persisted);
  const fresh = await context.newPage();
  const latestRead = server.reads.get("a")!;
  await server.install(fresh);
  await expect.poll(() => viewport(fresh).locator(`[data-message-id="a-${latestRead + 1}"]`).evaluate(element => {
    const top = element.getBoundingClientRect().top - element.parentElement!.getBoundingClientRect().top;
    return top > 40 && top < 140;
  })).toBe(true);
  await fresh.close();
  await second.close();
});

test("returning from another channel keeps an anchor near the old bottom when new messages arrived", async ({ page }) => {
  const server = readingServer(160); await server.install(page);
  await expect.poll(() => viewport(page).evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  const saved = await anchor(page);
  await select(page, "b");
  await expect.poll(() => anchor(page).then(value => value.id)).toContain("b-");
  for (let index = 0; index < 5; index++) server.append("a");
  await select(page, "a");
  await expectAnchor(page, saved);
  expect(server.reads.get("a")).toBe(160);
  await expect(page.getByRole("button", { name: /^# a\b.* 5 uleste$/, includeHidden: true })).toHaveCount(1);
});

test("channel return waits for a media-clamped anchor instead of following the temporary bottom", async ({ page, isMobile }) => {
  const media = "00000000-0000-7000-8000-000000000045";
  const messages = Array.from({ length: 45 }, (_, index) => ({ ...root("a", index + 1),
    body: `Bilete ${index + 1} [[media:${media}|image/svg+xml|image.svg]]` }));
  const server = readingServer(45, messages);
  let holdMedia = false;
  const heldMedia: (() => void)[] = [];
  await page.route(/\/api\/v1\/media\//, async route => {
    if (holdMedia) await new Promise<void>(resolve => heldMedia.push(resolve));
    await route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="500" height="500"><rect width="500" height="500" fill="green"/></svg>' });
  });
  await server.install(page);
  await expect.poll(() => viewport(page).locator("img").last().evaluate(image => (image as HTMLImageElement).naturalHeight)).toBeGreaterThan(0);
  await expect.poll(() => viewport(page).evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  // Model native scroll anchoring when media above and below the visible
  // content grows, before the ResizeObserver callback. No user input occurred.
  await viewport(page).evaluate(element => {
    const top = element.scrollTop;
    const messages = element.querySelectorAll<HTMLElement>("[data-message-id]");
    messages[0]!.style.paddingBottom = "100px";
    messages[messages.length - 1]!.style.paddingBottom = "160px";
    element.scrollTop = top + 100;
    element.dispatchEvent(new Event("scroll"));
  });
  await expect.poll(() => viewport(page).evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  // Remove the fixture layout before saving the return anchor.
  await viewport(page).evaluate(element => element.querySelectorAll<HTMLElement>("[data-message-id]").forEach(message => { message.style.paddingBottom = ""; }));
  await expect.poll(() => viewport(page).evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  const theme = page.getByRole("radio", { name: "Mørkt", exact: true });
  await page.getByRole("button", { name: "Innstillingar", exact: true }).click();
  await page.getByRole("button", { name: "Utsjånad", exact: true }).click();
  await expect(theme).toBeVisible();
  // Theme changes publish synchronously through the real host. A publication
  // before ResizeObserver must not save this temporary distance from bottom.
  await theme.evaluate(button => {
    const timeline = document.querySelector<HTMLElement>("#sproyt-react-preview .sp-channel-pane .sp-timeline[aria-label='Meldingar']")!;
    [...timeline.querySelectorAll<HTMLElement>("[data-message-id]")].at(-1)!.style.paddingBottom = "160px";
    (button as HTMLInputElement).click();
  });
  await viewport(page).evaluate(element => element.querySelectorAll<HTMLElement>("[data-message-id]").forEach(message => { message.style.paddingBottom = ""; }));
  await page.getByRole("button", { name: "Tilbake til innstillingar", exact: true }).click();
  await page.getByRole("button", { name: "Lukk innstillingane", exact: true }).click();
  await expect.poll(() => viewport(page).evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  if (isMobile) {
    await viewport(page).evaluate(async element => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      element.scrollTop -= 450;
      element.dispatchEvent(new Event("scroll"));
    });
  } else {
    // A real key must still win when a media resize happens during its input
    // event, before the scroll/resize callbacks can update their geometry.
    await viewport(page).evaluate(element => element.addEventListener("keydown", () => {
      (element.querySelectorAll<HTMLElement>("[data-message-id]").item(44)).style.paddingBottom = "100px";
    }, { once: true }));
    await viewport(page).locator("[data-message-id]").last().getByRole("button", { name: "Fleire meldingsval", exact: true }).press("PageUp");
  }
  await expect.poll(() => viewport(page).evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeGreaterThan(300);
  // PageUp is animated by the browser. Capture only after its scroll settles.
  await expect.poll(async () => {
    const before = await anchor(page);
    await page.waitForTimeout(100);
    const after = await anchor(page);
    return before.id === after.id && Math.abs(before.offset - after.offset) < 1;
  }).toBe(true);
  const saved = await anchor(page);
  await select(page, "b");
  await expect.poll(() => anchor(page).then(value => value.id)).toContain("b-");
  server.append("a");
  // A new media URL avoids WebKit's decoded-image cache while preserving the
  // same final geometry, so both engines exercise an actual delayed layout.
  messages.forEach(message => { message.body = message.body.replace(media, "00000000-0000-7000-8000-000000000046"); });
  holdMedia = true;
  await select(page, "a");
  await expect.poll(() => heldMedia.length).toBeGreaterThan(0);
  await expect(viewport(page).locator('[data-message-id="a-46"]')).toHaveCount(1);
  // Committed wrappers at a clamped bottom must not mark the new tail read.
  expect(server.reads.get("a")).toBe(45);
  holdMedia = false;
  heldMedia.splice(0).forEach(resolve => resolve());
  await expect.poll(() => viewport(page).locator("img").last().evaluate(image => (image as HTMLImageElement).naturalHeight)).toBeGreaterThan(0);
  await expectAnchor(page, saved);
  expect(server.reads.get("a")).toBe(45);
  // A genuinely shorter history may make the old offset impossible. Even a
  // wheel down at the already-clamped bottom must supersede the restore.
  await select(page, "b");
  await expect.poll(() => anchor(page).then(value => value.id)).toContain("b-");
  messages.forEach(message => { message.body = "Kort melding"; });
  await select(page, "a");
  await expect(viewport(page).locator('[data-message-id="a-46"]')).toHaveCount(1);
  expect(server.reads.get("a")).toBe(45);
  await expect.poll(() => viewport(page).evaluate(element => element.scrollHeight - element.scrollTop - element.clientHeight)).toBeLessThan(2);
  const clampedTop = await viewport(page).evaluate(element => element.scrollTop);
  if (isMobile) {
    // Playwright's mobile WebKit has no wheel support; End at the same bottom
    // exercises the identical no-scroll-event input boundary.
    await viewport(page).locator("[data-message-id]").last().getByRole("button", { name: "Vis meldingshandlingar", exact: true }).press("End");
  } else {
    await viewport(page).hover();
    await page.mouse.wheel(0, 120);
  }
  await expect.poll(() => server.reads.get("a")).toBe(46);
  expect(await viewport(page).evaluate(element => element.scrollTop)).toBe(clampedTop);
  server.append("a");
  await expect.poll(() => server.reads.get("a")).toBe(47);
});
