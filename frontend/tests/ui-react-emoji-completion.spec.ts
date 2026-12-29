import { expect, test, type Locator, type Page } from "@playwright/test";
import { replyInThread } from "./support/conversation";

async function enter(page: Page, participant: string) {
  await page.goto(`/?participant=${participant}&ui=react`, { waitUntil: "domcontentloaded" });
  await expect(page.locator("#status")).toHaveText(/Tilkopla/, { timeout: 15_000 });
  return page.locator("#sproyt-react-preview");
}

async function activeOption(input: Locator, page: Page) {
  const controls = await input.getAttribute("aria-controls");
  const active = await input.getAttribute("aria-activedescendant");
  expect(controls).toBeTruthy(); expect(active).toBeTruthy();
  const result = page.locator(`[id="${active}"]`);
  await expect(page.locator(`[id="${controls}"]`)).toHaveAttribute("aria-label", "Emojiforslag");
  await expect(result).toBeVisible();
  await expect(result).toHaveAttribute("aria-selected", "true");
  return result;
}

test("colon lookup replaces the caret token without sending or saving personal emoji", async ({ page }) => {
  const sends: string[] = []; const saved: string[] = [];
  page.on("request", request => { if (request.method() !== "GET" && /\/api\/v1\/me\/emojis(?:\?|$)/.test(request.url())) saved.push(request.url()); });
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
    const frame = JSON.parse(String(payload));
    if (frame.type === "send_message" || frame.type === "send_thread_reply") sends.push(frame.payload.body);
  }));
  const app = await enter(page, "emoji-colon-keyboard");
  const input = app.getByRole("textbox", { name: "Skriv melding" });
  await input.fill("Hei :thumb");
  await expect(await activeOption(input, page)).toContainText(":thumbsup:");
  await input.press("Enter");
  await expect(input).toHaveValue("Hei 👍");
  expect(sends).toEqual([]); expect(saved).toEqual([]);
  await input.fill("😀 før :kaffi etter");
  await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(field.value.indexOf(" etter"), field.value.indexOf(" etter")));
  await expect(await activeOption(input, page)).toContainText(":coffee:");
  await input.press("Tab");
  await expect(input).toHaveValue("😀 før ☕ etter");
  await input.press("x");
  await expect(input).toHaveValue("😀 før ☕x etter");
  // A lone colon offers what this person used last and most, then the fixed ones.
  await input.fill(":");
  await expect(await activeOption(input, page)).toContainText(":coffee:");
  await input.press("ArrowDown");
  await expect(await activeOption(input, page)).toContainText(":thumbsup:");
  await input.press("ArrowDown");
  await expect(await activeOption(input, page)).toContainText(":heart:");
  await input.press("Enter");
  await expect(input).toHaveValue("❤️");
  expect(sends).toEqual([]);
  await input.fill("kolon-emoji-keyboard ❤️");
  await app.getByRole("button", { name: "Send ↑", exact: true }).click();
  await expect.poll(() => sends.length).toBe(1);
  const root = app.locator("[data-message-id]").filter({ hasText: "kolon-emoji-keyboard ❤️" });
  await replyInThread(root);
  const thread = app.locator(".sp-thread-pane");
  const reply = thread.getByRole("textbox", { name: "Svar i tråden" });
  await reply.fill(":smile");
  await reply.press("Escape");
  await expect(thread).toBeVisible();
  await expect(thread.getByRole("listbox", { name: "Emojiforslag" })).toHaveCount(0);
  await expect(reply).toHaveValue(":smile");
  await reply.fill(":smile:");
  await expect(await activeOption(reply, page)).toContainText(":smile:");
  await thread.getByRole("option").first().click();
  await expect(reply).toHaveValue("😄");
  await expect(reply).toBeFocused();
  expect(sends.length).toBe(1); expect(saved).toEqual([]);
});

test("colon suggestions preserve send modifiers, composition and literal text", async ({ page }) => {
  const app = await enter(page, "emoji-colon-modifiers");
  const input = app.getByRole("textbox", { name: "Skriv melding" });
  for (const text of ["https://host/:smile", "klokka 12:30", "`kode :smile", "```\n:smile", ":ukjent"]) {
    await input.fill(text);
    await expect(app.getByRole("listbox", { name: "Emojiforslag" })).toHaveCount(0);
    await expect(input).toHaveValue(text);
  }
  await input.fill(":thumb");
  await input.dispatchEvent("compositionstart");
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", keyCode: 229, isComposing: true });
  await expect(input).toHaveValue(":thumb");
  await expect(app.getByRole("listbox", { name: "Emojiforslag" })).toHaveCount(0);
  await input.dispatchEvent("compositionend");
  await expect(await activeOption(input, page)).toContainText(":thumbsup:");
  await input.press("Shift+Enter");
  await expect(input).toHaveValue(":thumb\n");
  await input.fill(":thumb");
  await input.press("Shift+Tab");
  await expect(input).toHaveValue(":thumb");
  await expect(app.getByRole("listbox", { name: "Emojiforslag" })).toHaveCount(0);
  await input.focus();
  await input.press("Control+Enter");
  await expect(input).toHaveValue("");
  await expect(app.locator("[data-message-id]").filter({ hasText: ":thumb" })).toBeVisible();
});

for (const width of [320, 390]) test(`colon choices stay visible and touchable at ${width}px in dark mode`, async ({ page }) => {
  await page.setViewportSize({ width, height: 740 });
  await page.emulateMedia({ colorScheme: "dark" });
  const app = await enter(page, `emoji-colon-mobile-${width}`);
  const input = app.getByRole("textbox", { name: "Skriv melding" });
  await input.fill("før\n\n\n\n:beers");
  const choice = await activeOption(input, page);
  const bounds = await choice.boundingBox();
  expect(bounds).toBeTruthy(); expect(bounds!.width).toBeLessThanOrEqual(width);
  expect(bounds!.height).toBeGreaterThanOrEqual(44);
  expect(bounds!.x).toBeGreaterThanOrEqual(0);
  expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
  await choice.click();
  await expect(input).toHaveValue("før\n\n\n\n🍻");
  await expect(input).toBeFocused();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("an emoji draft survives reload and a rejected send before an ordinary retry", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    let rejectFirst = true;
    window.WebSocket = class extends NativeWebSocket {
      send(data: string): void {
        const command = JSON.parse(data);
        if (command.type === "send_message" && rejectFirst) {
          rejectFirst = false;
          window.setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
            protocol: "sproyt.chat.v1", type: "error", request_id: command.request_id,
            payload: { code: "forbidden", message: "Prøva avviste emoji-sendinga" }
          }) })), 20);
          return;
        }
        super.send(data);
      }
    };
  });
  const app = await enter(page, "emoji-colon-rejected");
  const input = app.getByRole("textbox", { name: "Skriv melding" });
  await input.fill("behald :thumbsup");
  await input.press("Tab");
  await expect(input).toHaveValue("behald 👍");
  await page.reload();
  await expect(input).toBeEnabled({ timeout: 15_000 });
  await expect(input).toHaveValue("behald 👍");
  await app.getByRole("button", { name: "Send ↑", exact: true }).click();
  await expect(app).toContainText("Prøva avviste emoji-sendinga");
  await expect(input).toHaveValue("behald 👍");
  await expect(input).toBeEnabled();
  await app.getByRole("button", { name: "Send ↑", exact: true }).click();
  await expect(app.getByText("behald 👍", { exact: true })).toBeVisible();
  await expect(input).toHaveValue("");
});

test("colon lookup updates the current private DM draft", async ({ page, context }) => {
  const viewport = page.viewportSize();
  // Legacy participant setup exposes its people button only in the wide layout.
  // Restore the actual project viewport before exercising the React composer.
  await page.setViewportSize({ width: 1440, height: 900 });
  const peer = await context.newPage();
  await peer.goto("/?participant=emoji-colon-dm-peer&ui=legacy");
  await expect(peer.locator("#status")).toHaveText(/Tilkopla/, { timeout: 15_000 });
  await page.goto("/?participant=emoji-colon-dm-owner&ui=legacy");
  await expect(page.locator("#status")).toHaveText(/Tilkopla/, { timeout: 15_000 });
  await page.locator("#channel-people").click();
  await page.locator("#channel-member-list").getByRole("button", { name: "Start direktesamtale med emoji-colon-dm-peer", exact: true }).click();
  await expect(page.locator("#conversation-circle")).toHaveText("Direktemelding");
  if (viewport) await page.setViewportSize(viewport);
  const app = await enter(page, "emoji-colon-dm-owner");
  const input = app.getByRole("textbox", { name: "Skriv melding" });
  await input.fill("privat :coffee");
  await input.press("Tab");
  await expect(input).toHaveValue("privat ☕");
  await expect(input).toBeFocused();
  await page.reload();
  await expect(input).toHaveValue("privat ☕");
});
