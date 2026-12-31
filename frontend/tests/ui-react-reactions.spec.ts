import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

test("incoming reactions refresh the open channel without navigation", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        (window as unknown as { reactionSocket: WebSocket }).reactionSocket = this;
      }
      send(data: string) {
        const command = JSON.parse(data);
        if (command.type === "list_channel_reactions")
          (window as unknown as { reactionChannel: string }).reactionChannel = command.payload.channel_id;
        super.send(data);
      }
    };
  });
  const { message, composer } = await prepareMessage(page, "playwright-reaction-live-refresh");
  const messageId = await message.getAttribute("data-message-id");
  await expect(page.locator(`#messages [data-message-id="${messageId}"]`)).toHaveCount(1);
  await composer.fill("utkast som skal bli verande");
  await composer.focus();
  // Do not let startup responses accidentally refresh the UI for this event.
  await page.waitForTimeout(1500);
  for (const [envelope, added] of [["chat", true], ["message_reaction_changed", false]] as const) {
    await page.evaluate(({ messageId, envelope, added }) => {
      const channelId = (window as unknown as { reactionChannel: string }).reactionChannel;
      const socket = (window as unknown as { reactionSocket: WebSocket }).reactionSocket;
      const change = { message_id: messageId, channel_id: channelId, user_id: "peer", emoji: "👍", added, count: added ? 1 : 0 };
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
        protocol: "sproyt.chat.v1", type: envelope,
        payload: envelope === "chat" ? { event: { type: "message_reaction_changed", change } } : { change }
      }) }));
    }, { messageId, envelope, added });
    await expect(message.getByRole("button", { name: "👍: 1 reaksjonar" })).toHaveCount(added ? 1 : 0);
    await expect(composer).toHaveValue("utkast som skal bli verande");
    await expect(composer).toBeFocused();
  }
});

async function prepareMessage(page: Page, participant: string) {
  await page.goto(`/?participant=${participant}&ui=react`, { waitUntil: "domcontentloaded" });
  const preview = page.locator("#sproyt-react-preview");
  const composer = preview.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  const body = `reaksjonstest ${participant} ${Date.now()}`;
  await composer.fill(body);
  await preview.getByRole("button", { name: "Send ↑", exact: true }).click();
  const message = preview.locator(".sp-channel-pane [data-message-id]").filter({ hasText: body });
  await expect(message).toBeVisible();
  return { preview, message, body, composer };
}

test("React reactions support keyboard popup, several badges, Unicode and live server counts", async ({ page, browser }) => {
  let sockets = 0;
  const commands: unknown[] = [];
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("websocket", socket => {
    sockets++;
    socket.on("framesent", ({ payload }) => {
      const command = JSON.parse(String(payload));
      if (command.type === "toggle_message_reaction") commands.push(command.payload);
    });
  });
  const { preview, message, body } = await prepareMessage(page, "playwright-react-reactions");
  const add = message.getByRole("button", { name: "Legg til reaksjon", exact: true });
  await add.focus();
  await add.press("Enter");
  const picker = preview.getByRole("dialog", { name: "Reager på meldinga" });
  const thumb = picker.getByRole("button", { name: "Tommel opp", exact: true });
  await expect(thumb).toBeFocused();
  await thumb.press("ArrowRight");
  await expect(picker.getByRole("button", { name: "Raudt hjarte", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await page.keyboard.press("Enter");
  await expect(message.getByRole("button", { name: "👍: 1 reaksjonar" })).toHaveAttribute("aria-pressed", "true");
  await expect(add).toBeFocused();
  await add.click();
  await picker.getByRole("button", { name: "Raudt hjarte", exact: true }).click();
  await expect(message.getByRole("button", { name: "❤️: 1 reaksjonar" })).toHaveAttribute("aria-pressed", "true");
  await add.click();
  await expect(thumb).toHaveAttribute("aria-pressed", "true");
  await expect(picker.getByRole("button", { name: "Raudt hjarte", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(add).toBeFocused();

  await add.click();
  await picker.getByRole("button", { name: "Fleire emoji", exact: true }).click();
  await picker.getByRole("searchbox", { name: "Finn emoji" }).fill("krabbe");
  await page.keyboard.press("Enter");
  await expect(message.getByRole("button", { name: "🦀: 1 reaksjonar" })).toBeVisible();

  const peerContext = await browser.newContext();
  const other = await peerContext.newPage();
  await other.goto("/?participant=playwright-react-reactions-peer&ui=react", { waitUntil: "domcontentloaded" });
  const peerMessage = other.locator("#sproyt-react-preview [data-message-id]").filter({ hasText: body });
  await peerMessage.getByRole("button", { name: "👍: 1 reaksjonar" }).click();
  await page.bringToFront();
  await expect(message.getByRole("button", { name: "👍: 2 reaksjonar" })).toHaveAttribute("aria-pressed", "true");
  await message.getByRole("button", { name: "👍: 2 reaksjonar" }).click();
  await expect(message.getByRole("button", { name: "👍: 1 reaksjonar" })).toHaveAttribute("aria-pressed", "false");
  const heart = message.getByRole("button", { name: "❤️: 1 reaksjonar" });
  await heart.hover();
  await expect(message.getByRole("tooltip")).toContainText("❤️ Du");
  await page.mouse.move(0, 0);
  await expect(message.getByRole("tooltip")).toHaveCount(0);
  expect(commands).toHaveLength(4);
  expect(sockets).toBe(1);
  expect(errors).toEqual([]);
  await peerContext.close();
});

test("React reaction failure leaves server badges intact and can be retried", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    let fail = true;
    window.WebSocket = class extends NativeWebSocket {
      send(data: string): void {
        const command = JSON.parse(data);
        if (command.type === "toggle_message_reaction" && fail) {
          fail = false;
          setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
            protocol: "sproyt.chat.v1", type: "error", request_id: command.request_id,
            payload: { code: "forbidden", message: "Reaksjonen vart avvist i prøva" }
          }) })), 20);
          return;
        }
        super.send(data);
      }
    };
  });
  const { preview, message } = await prepareMessage(page, "playwright-react-reaction-failure");
  const add = message.getByRole("button", { name: "Legg til reaksjon" });
  await add.click();
  await preview.getByRole("dialog", { name: "Reager på meldinga" }).getByRole("button", { name: "Tommel opp", exact: true }).click();
  await expect(message).toContainText("Reaksjonen vart avvist i prøva");
  await expect(message.getByRole("button", { name: "👍: 1 reaksjonar" })).toHaveCount(0);
  await add.click();
  await preview.getByRole("dialog", { name: "Reager på meldinga" }).getByRole("button", { name: "Tommel opp", exact: true }).click();
  await expect(message.getByRole("button", { name: "👍: 1 reaksjonar" })).toHaveAttribute("aria-pressed", "true");
  await expect(message).not.toContainText("Reaksjonen vart avvist i prøva");
});

test("Kretsrom shows the fixed four and the pinned ones, and keeps counts beside the message actions", async ({ page }) => {
  const bundle = await readFile(new URL("../dist/app.js", import.meta.url));
  await page.route(/\/assets\/app\/[^/]+\/app.js$/, route => route.fulfill({ contentType: "text/javascript", body: bundle }));
  await page.addInitScript(() => localStorage.setItem("sproyt.design.kretsrom.v1", "on"));
  await page.route("**/api/v1/me/emojis*", route => route.fulfill({ json: ["🛶", "🍻"] }));
  await page.goto(`/?participant=kretsrom-reactions-${Date.now()}&ui=react`);
  const pane = page.locator(".kr-shell .sp-channel-pane");
  const composer = pane.getByRole("textbox", { name: "Skriv melding" });
  const body = `Reaksjonar i Kretsrom ${Date.now()}`;
  // Until the conversation can be written in, the file field is there but takes nothing.
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  await pane.locator('input[type="file"]').setInputFiles({
    name: "test.png", mimeType: "image/png",
    buffer: Buffer.from(await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]!), "base64"),
  });
  await expect(pane.getByRole("region", { name: "Valde vedlegg" })).toContainText("klar til å sendast");
  await composer.fill(body);
  await composer.press("Control+Enter");
  const message = pane.locator("[data-message-id]").filter({ hasText: body });
  const add = message.getByRole("button", { name: "Legg til reaksjon", exact: true });
  const trigger = message.getByRole("button", { name: "Vis meldingshandlingar" });
  const mobileMenu = await trigger.isVisible();
  if (mobileMenu) {
    await expect(add).toBeHidden();
    await message.locator(".sp-media-open").click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
  }
  // On a phone the same press opens the actions and the row, so a reaction takes two presses.
  const open = () => (mobileMenu ? trigger : add).click();
  await open();
  const picker = page.getByRole("dialog", { name: "Reager på meldinga" });
  if (mobileMenu) await expect(message.getByRole("button", {name:"Fleire meldingsval"})).toBeVisible();
  const choices = picker.locator(".sp-emoji");
  await expect(choices).toHaveText(["👍", "❤️", "🔥", "😂", "🛶", "🍻", "🎉"]);
  await choices.nth(5).click();
  await expect(picker).toHaveCount(0);
  const badge = message.getByRole("button", { name: "🍻: 1 reaksjonar" });
  await expect(badge).toHaveAttribute("aria-pressed", "true");
  const caption = message.locator("figcaption");
  const touch = await page.evaluate(() => matchMedia("(pointer: coarse)").matches);
  expect((await caption.boundingBox())!.height).toBeLessThanOrEqual(touch ? 32 : 24);
  expect((await badge.locator(".sp-reaction-count").boundingBox())!.height).toBe(20);
  if (mobileMenu) { await expect(trigger).toHaveAttribute("aria-expanded", "false"); await open(); }
  const [chip, action, reply] = await Promise.all([badge.boundingBox(), add.boundingBox(), message.getByRole("button", { name: "Svar i tråd", exact: true }).boundingBox()]);
  if (mobileMenu) expect(action!.y).toBeGreaterThanOrEqual(chip!.y + chip!.height);
  else for (const box of [action!, reply!]) expect(Math.abs(chip!.y + chip!.height / 2 - box.y - box.height / 2)).toBeLessThan(5);
  if (!mobileMenu) await open();
  await picker.getByRole("button", { name: "Fleire emoji", exact: true }).click();
  await expect(picker.getByRole("button", { name: "Fest reaksjonar" })).toBeVisible();
  await expect(picker.getByRole("searchbox")).toBeVisible();
  await picker.getByRole("button", { name: "Lukk reaksjonsveljaren" }).click();
  await expect(mobileMenu ? trigger : add).toBeFocused();
  if (mobileMenu) {
    if (await trigger.getAttribute("aria-expanded") === "true") await trigger.click();
    await expect(add).toBeHidden();
    await expect(badge).toBeVisible();
    const photo = message.locator(".sp-media-open");
    await photo.evaluate(el => el.dispatchEvent(new PointerEvent("pointerdown", {bubbles:true, pointerType:"touch", isPrimary:true, pointerId:7})));
    await expect(picker).toBeVisible();
    await photo.evaluate(el => el.dispatchEvent(new PointerEvent("pointerup", {bubbles:true, pointerType:"touch", isPrimary:true, pointerId:7})));
    await photo.dispatchEvent("click");
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await message.getByRole("button", {name:"Fleire meldingsval"}).click();
    await expect(page.getByRole("dialog", {name:"Meldingsval"})).toBeVisible();
    await page.keyboard.press("Escape");
    await message.getByRole("button", {name:"Svar i tråd", exact:true}).click();
    await expect(page.locator(".sp-thread-pane textarea").first()).toBeVisible();
  }
});
