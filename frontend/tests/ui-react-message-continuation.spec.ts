import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import type { ChatMessage } from "../src/types";
import { replyInThread } from "./support/conversation";

const channel = "continuation", author = "Ein person med eit særs langt og tydeleg namn";
const message = (sequence: number, seconds: number, sender = "actor"): ChatMessage => ({
  id: "continuation-" + sequence, channel_id: channel, parent_message_id: null, sender_id: sender,
  sender_display_name: author, body: "Melding " + sequence + ". Kvar melding har eigne handlingar.",
  sequence, sent_at: new Date(Date.UTC(2026, 11, 1, 12) + seconds * 1000).toISOString(), edited_at: null, deleted_at: null
});
async function fixture(page: Page, kretsrom: boolean, theme: string) {
  await page.addInitScript(({ kretsrom, theme }) => {
    localStorage.setItem("sproyt.design.kretsrom.v1", kretsrom ? "on" : "off");
    localStorage.setItem("sproyt.theme.v1", theme);
  }, { kretsrom, theme });
  const first = message(1, 0);
  const history = [message(2, 30), message(3, 119.999), message(4, 209.999), message(5, 210, "other"), message(6, 215, "third"), message(7, 220, "third"),
    ...Array.from({ length: 44 }, (_, i) => message(i + 8, 400 + i * 100, i % 2 ? "other" : "actor"))];
  let socket: WebSocketRoute, pending: (() => void) | undefined;
  const replies = [message(60, 0), message(61, 30), message(62, 120)].map(m => ({ ...m, parent_message_id: history[1]!.id }));
  await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
    socket = route;
    route.onMessage(data => {
      const command = JSON.parse(String(data));
      const reply = (type: string, payload: unknown) => route.send(JSON.stringify({ protocol: "sproyt.chat.v1", type, request_id: command.request_id, payload }));
      switch (command.type) {
        case "hello": reply("hello", { participant_id: "actor" }); break;
        case "ping": reply("pong", {}); break;
        case "list_users": reply("users_listed", { users: [] }); break;
        case "list_my_circles": reply("circles_listed", { circles: [] }); break;
        case "list_my_channels": reply("channels_listed", { channels: [{ id: channel, slug: channel, name: "Samla meldingar", kind: "public", circle_id: null,
          is_direct: false, direct_user_id: null, description: "", role: "member", last_read_sequence: 51, latest_sequence: 51 }] }); break;
        case "list_mentions": reply("mentions_listed", { mentions: [] }); break;
        case "list_tasks": reply("tasks_listed", { tasks: [] }); break;
        case "subscribe_channel": reply("subscription_started", { channel_id: channel, history }); break;
        case "list_thread_summaries": reply("thread_summaries_listed", { channel_id: channel, summaries: [] }); break;
        case "list_channel_reactions": reply("channel_reactions_listed", { channel_id: channel, reactions: [] }); break;
        case "load_recent_messages":
          pending = () => reply("messages_loaded", { channel_id: channel, messages: [first] }); break;
        case "load_thread": reply("thread_loaded", { root_message_id: history[1]!.id, messages: [history[1], ...replies] }); break;
      }
    });
  });
  await page.goto("/?participant=continuation-fixture&channel=" + channel);
  const app = page.locator("#sproyt-react-preview"), timeline = app.locator(".sp-channel-pane .sp-timeline");
  const composer = app.getByRole("textbox", { name: "Skriv melding", exact: true, includeHidden: true });
  await expect(composer).toBeEnabled();
  await expect(app.locator(".sp-theme").first()).toHaveAttribute("data-theme", theme);
  return { app, timeline, composer, pending: () => Boolean(pending), prepend: () => pending!(),
    removeFirst: () => socket.send(JSON.stringify({ protocol: "sproyt.chat.v1", type: "chat", payload: { event: { type: "message_deleted", message: { ...first, body: "", deleted_at: first.sent_at } } } })) };
}

for (const kretsrom of [false, true]) for (const { width, theme } of [
  { width: 390, theme: "light" }, { width: 390, theme: "dark" }, { width: 1440, theme: "light" }, { width: 1440, theme: "dark" }, { width: 320, theme: "light" }
]) test.describe((kretsrom ? "Kretsrom" : "editorial") + " " + width + " " + theme, () => {
  test.use({ viewport: { width, height: 900 }, hasTouch: width < 600 });
  test("groups by adjacent identity/time and keeps controls after history regrouping", async ({ page }, testInfo) => {
    const f = await fixture(page, kretsrom, theme);
    const row = (n: number) => f.timeline.locator('[data-message-id="continuation-' + n + '"]');
    const article = (n: number) => row(n).locator("article");
    await expect(article(2)).not.toHaveAttribute("data-continuation");
    await expect(article(3)).toHaveAttribute("data-continuation", "true");
    await expect(article(4)).not.toHaveAttribute("data-continuation");
    await expect(article(5)).not.toHaveAttribute("data-continuation");
    await expect(article(6)).not.toHaveAttribute("data-continuation");
    await expect(article(7)).toHaveAttribute("data-continuation", "true");
    await expect(article(3).locator("strong")).toHaveCount(0);
    await expect(article(3)).toHaveAttribute("aria-label", "Du");
    expect(await article(3).evaluate(e => {
      const body = e.querySelector(".kr-body,.sp-message-body")!;
      return body.getBoundingClientRect().top - e.getBoundingClientRect().top;
    })).toBeLessThan(6);

    await f.composer.fill("Utkastet og markeringa skal stå");
    await f.composer.evaluate((e: HTMLTextAreaElement) => e.setSelectionRange(3, 9));
    // Keep the first visible message node while older history changes its presentation.
    await row(2).locator("time").evaluate(e => { (globalThis as any).continuationTime = e; });
    await f.timeline.evaluate(e => {
      e.dispatchEvent(new WheelEvent("wheel", { deltaY: -600 }));
      e.scrollTop = 0; e.dispatchEvent(new Event("scroll"));
    });
    await expect.poll(f.pending).toBe(true);
    await f.timeline.evaluate(e => {
      e.dispatchEvent(new WheelEvent("wheel", { deltaY: 100 }));
      const first = e.querySelector<HTMLElement>('[data-message-id="continuation-2"]')!;
      e.scrollTop += first.getBoundingClientRect().top - e.getBoundingClientRect().top + 5;
      e.dispatchEvent(new Event("scroll"));
    });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await f.timeline.evaluate(e => [...e.querySelectorAll<HTMLElement>("[data-message-id]")].find(m => m.getBoundingClientRect().bottom > e.getBoundingClientRect().top + 1)?.dataset.messageId)).toBe("continuation-2");
    const protectedTime = row(2).locator("time");
    await protectedTime.focus(); await protectedTime.press("Enter");
    await expect(protectedTime).toHaveAttribute("aria-expanded", "true");
    const anchor = await row(2).evaluate(e => e.getBoundingClientRect().top - e.closest(".sp-timeline")!.getBoundingClientRect().top);
    f.prepend();
    await expect(article(2)).toHaveAttribute("data-continuation", "true");
    expect(await row(2).locator("time").evaluate(e => (globalThis as any).continuationTime === e)).toBe(true);
    await expect.poll(() => row(2).evaluate((e, offset) => Math.abs(e.getBoundingClientRect().top - e.closest(".sp-timeline")!.getBoundingClientRect().top - offset), anchor)).toBeLessThan(2);
    expect(await f.composer.evaluate((e: HTMLTextAreaElement) => [e.selectionStart, e.selectionEnd])).toEqual([3, 9]);
    await expect(protectedTime).toBeFocused();
    await expect(protectedTime).toHaveAttribute("aria-expanded", "true");
    await expect(row(2).getByRole("tooltip").first()).toBeVisible();
    // The controller protects the first visible message, not an arbitrary row.
    expect(await f.timeline.evaluate(e => [...e.querySelectorAll<HTMLElement>("[data-message-id]")].find(m => m.getBoundingClientRect().bottom > e.getBoundingClientRect().top + 1)?.dataset.messageId)).toBe("continuation-2");
    f.removeFirst();
    await expect(article(2)).not.toHaveAttribute("data-continuation");
    expect(await row(2).locator("time").evaluate(e => (globalThis as any).continuationTime === e)).toBe(true);
    await expect.poll(() => row(2).evaluate((e, offset) => Math.abs(e.getBoundingClientRect().top - e.closest(".sp-timeline")!.getBoundingClientRect().top - offset), anchor)).toBeLessThan(2);
    await expect(protectedTime).toBeFocused();
    await expect(protectedTime).toHaveAttribute("aria-expanded", "true");
    await expect(row(2).getByRole("tooltip").first()).toBeVisible();
    const time = row(3).locator("time");
    await time.focus(); await time.press("Enter");
    await expect(row(3).getByRole("tooltip").first()).toBeVisible();
    await f.composer.focus();
    if (width < 600) {
      await time.tap(); await expect(row(3).getByRole("tooltip").first()).toBeVisible();
      if (kretsrom) {
        const menu = row(3).getByRole("button", { name: "Vis meldingshandlingar" });
        await expect(menu).toBeVisible(); await menu.tap(); await expect(menu).toHaveAttribute("aria-expanded", "true");
      }
    }
    // On a phone the reaction row is already open together with the actions.
    if (!await f.app.getByRole("dialog").count()) await row(3).getByRole("button", { name: "Legg til reaksjon", exact: true }).click();
    await expect(f.app.getByRole("dialog")).toBeVisible(); await page.keyboard.press("Escape");
    if (width === 320) await page.addStyleTag({ content: "#sproyt-react-preview .sp-message-content{font-size:24px!important}" });
    expect(await f.timeline.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("continuation-channel.png") });
    await replyInThread(row(3));
    const thread = f.app.locator(".sp-thread-pane");
    await expect(thread.locator('[data-message-id="continuation-61"] article')).toHaveAttribute("data-continuation", "true");
    await expect(thread.locator('[data-message-id="continuation-62"] article')).not.toHaveAttribute("data-continuation");
    await expect(f.composer).toHaveValue("Utkastet og markeringa skal stå");
    expect(await f.app.evaluate(e => e.scrollWidth <= e.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("continuation.png") });
  });
});
