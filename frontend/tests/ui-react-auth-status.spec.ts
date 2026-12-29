import { expect, test } from "@playwright/test";
import { replyInThread } from "./support/conversation";

test("React preview keeps routine accepted status out of the message rhythm", async ({ page }) => {
  await page.goto("/?participant=playwright-react-delivery&ui=react", { waitUntil: "domcontentloaded" });
  const preview = page.locator("#sproyt-react-preview");
  const composer = preview.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  const body = `leveringsstatus ${Date.now()}`;
  await composer.fill(body);
  await composer.press("Enter");
  const message = preview.locator("[data-message-id]").filter({ hasText: body });
  await expect(message).toBeVisible();
  await expect(message.getByText("Sendt", { exact: true })).toHaveCount(0);
});

test("React reauthentication action persists channel and thread drafts before login", async ({ page }) => {
  let sockets = 0;
  let ownerId: string | undefined;
  const rootBody = `reauth rot ${Date.now()}`;
  let rootAccepted = false;
  page.on("websocket", socket => {
    sockets += 1;
    socket.on("framereceived", ({ payload }) => {
      const event = JSON.parse(String(payload));
      if (event.type === "hello") ownerId = event.payload.participant_id;
      if (event.type === "message_accepted" && event.payload.message.body === rootBody) rootAccepted = true;
    });
  });
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        (window as typeof window & { __sproytTestSocket?: WebSocket }).__sproytTestSocket = this;
      }
    };
  });
  await page.goto("/?participant=playwright-react-reauth&ui=react", { waitUntil: "domcontentloaded" });
  const preview = page.locator("#sproyt-react-preview");
  const channelComposer = preview.locator(".sp-channel-pane").getByRole("textbox", { name: "Skriv melding" });
  await expect(channelComposer).toBeEnabled({ timeout: 15_000 });

  await channelComposer.fill(rootBody);
  await channelComposer.press("Enter");
  // Durable persistence and server delivery precede rendering. Keep their
  // network deadline separate from the ordinary 5s DOM/reveal assertion.
  await expect.poll(() => rootAccepted, { timeout: 15_000 }).toBe(true);
  const root = preview.locator(".sp-channel-pane [data-message-id]").filter({ hasText: rootBody });
  await expect(root).toBeVisible();
  const rootId = await root.getAttribute("data-message-id");
  expect(rootId).toBeTruthy();
  await replyInThread(root);

  const channelDraft = "kanalutkast før ny innlogging";
  const threadDraft = "trådutkast før ny innlogging";
  await channelComposer.fill(channelDraft);
  const threadComposer = preview.locator(".sp-thread-pane").getByRole("textbox", { name: "Svar i tråden" });
  await threadComposer.fill(threadDraft);

  let loginRequests = 0;
  await page.route(/\/auth\/session(?:\?.*)?$/, route => route.fulfill({ status: 401 }));
  await page.route(/\/auth\/refresh(?:\?.*)?$/, route => route.fulfill({ status: 401 }));
  await page.route(/\/auth\/login(?:\?.*)?$/, async route => {
    loginRequests += 1;
    await route.fulfill({ contentType: "text/html", body: "reauth" });
  });
  await page.evaluate(() => {
    const socket = (window as typeof window & { __sproytTestSocket?: WebSocket }).__sproytTestSocket;
    if (!socket) throw new Error("test socket was not captured");
    socket.dispatchEvent(new CloseEvent("close", { code: 1008, reason: "authentication required", wasClean: false }));
  });

  const reauthenticate = preview.getByRole("button", { name: "Logg inn på nytt" });
  await expect(reauthenticate).toBeVisible({ timeout: 15_000 });
  await expect(preview).toContainText("Utkasta dine blir lagra først");
  expect(sockets).toBe(1);
  await reauthenticate.click();
  await expect.poll(() => loginRequests).toBe(1);

  expect(ownerId).toBeTruthy();
  const drafts = await page.evaluate(({ expectedRootId, owner }) => {
    const prefix = `sproyt.account.v1.${encodeURIComponent(owner)}.`;
    const channelId = localStorage.getItem(`${prefix}sproyt.active-channel.v1`);
    return {
      channel: channelId ? localStorage.getItem(`${prefix}sproyt.channel-draft.v1.${channelId}`) : null,
      thread: channelId && expectedRootId ? localStorage.getItem(`${prefix}sproyt.thread-draft.v1.${channelId}.${expectedRootId}`) : null
    };
  }, { expectedRootId: rootId, owner: ownerId! });
  expect(drafts).toEqual({ channel: channelDraft, thread: threadDraft });
});
