import { expect, test, type Locator, type Page } from "@playwright/test";

test.setTimeout(45_000);
const app = (page: Page) => page.locator("#sproyt-react-preview");
const reactions = (page: Page) => app(page).getByRole("dialog", { name: "Reager på meldinga", exact: true });
const writing = (page: Page) => app(page).getByRole("dialog", { name: "Set inn emoji", exact: true });
const place = (locator: Locator) => locator.evaluate(element => {
  const box = element.getBoundingClientRect(); return [box.left, box.top, box.right, box.bottom].map(Math.round);
});

async function enter(page: Page, actor: string, design: "kretsrom" | "editorial" = "editorial") {
  await page.addInitScript(on => localStorage.setItem("sproyt.design.kretsrom.v1", on), design === "kretsrom" ? "on" : "off");
  await page.goto(`/?participant=${actor}&ui=react`);
  const field = app(page).getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(field).toBeEnabled({ timeout: 15_000 });
  return field;
}

async function send(page: Page, field: Locator, body: string) {
  await field.fill(body);
  await field.press("Control+Enter");
  const message = app(page).locator(".sp-channel-pane [data-message-id]").filter({ hasText: body }).last();
  await expect(message).toBeVisible();
  return message;
}

async function openWriting(page: Page) {
  const control = app(page).getByRole("button", { name: "Set inn emoji", exact: true });
  if (!await control.isVisible()) await app(page).getByRole("button", { name: "Skriveverktøy", exact: true }).click();
  await control.click();
  await expect(writing(page)).toBeVisible();
}

/** Two presses at most: a phone in Kretsrom opens the row together with the actions. */
async function openRow(page: Page, message: Locator) {
  const menu = message.getByRole("button", { name: "Vis meldingshandlingar" });
  await (await menu.isVisible() ? menu : message.getByRole("button", { name: "Legg til reaksjon", exact: true })).click();
  await expect(reactions(page)).toHaveCSS("opacity", "1");
}

test("writing and reacting share one memory, and it follows the account to another device", async ({ page, browser, baseURL }) => {
  const actor = `emoji-memory-${Date.now()}`;
  const field = await enter(page, actor);
  await field.fill("Krabbe til middag ");
  for (let time = 0; time < 2; time++) {
    await openWriting(page);
    await writing(page).getByRole("searchbox").fill("krabbe");
    await writing(page).getByRole("searchbox").press("Enter");
    await expect(field).toBeFocused();
  }
  await expect(field).toHaveValue("Krabbe til middag 🦀🦀");
  await field.press("Control+Enter");
  const message = app(page).locator(".sp-channel-pane [data-message-id]").filter({ hasText: "Krabbe til middag" }).last();
  await openRow(page, message);
  await expect(reactions(page).locator(".sp-emoji").first()).toHaveText("👍");
  await expect(reactions(page).getByRole("button", { name: "Krabbe", exact: true })).toBeVisible();
  await reactions(page).getByRole("button", { name: "Krabbe", exact: true }).click();
  await expect(message.getByRole("button", { name: "🦀: 1 reaksjonar" })).toHaveAttribute("aria-pressed", "true");

  const device = await browser.newContext({ baseURL });
  const phone = await device.newPage();
  const learned = phone.waitForResponse(response => response.url().includes("/api/v1/me/emoji-use"));
  await enter(phone, actor);
  await learned;
  await openRow(phone, app(phone).locator("[data-message-id]").filter({ hasText: "Krabbe til middag" }).last());
  await expect(reactions(phone).getByRole("button", { name: "Krabbe", exact: true })).toBeVisible();
  await phone.keyboard.press("Escape");
  await openWriting(phone);
  await expect(writing(phone).locator(".sp-emoji").first()).toHaveText("🦀");
  await device.close();
});

for (const design of ["editorial", "kretsrom"] as const) test(`nothing in the ${design} picker moves while someone looks for an emoji`, async ({ page }) => {
  const field = await enter(page, `emoji-still-${design}-${Date.now()}`, design);
  const message = await send(page, field, `Stå i ro ${Date.now()}`);
  await openRow(page, message);
  const row = reactions(page), size = page.viewportSize()!;
  const order = await row.locator(".sp-emoji").allTextContents();
  expect(order).toEqual(["👍", "❤️", "🔥", "😂", "🎉", "😮", "🙏"]);
  const [left, top, right, bottom] = await place(row) as [number, number, number, number];
  expect(left).toBeGreaterThanOrEqual(0); expect(top).toBeGreaterThanOrEqual(0);
  expect(right).toBeLessThanOrEqual(size.width); expect(bottom).toBeLessThanOrEqual(size.height);
  // The row must leave the message it belongs to readable.
  expect(bottom).toBeLessThanOrEqual((await place(message.locator(".sp-message-content").first()))[1]!);
  for (const button of await row.getByRole("button").all()) expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);

  await row.getByRole("button", { name: "Fleire emoji" }).click();
  const sheet = await place(row), search = row.getByRole("searchbox");
  const steady = async (step: string) => expect(await place(row), step).toEqual(sheet);
  expect(sheet[0]).toBeGreaterThanOrEqual(0); expect(sheet[3]).toBeLessThanOrEqual(size.height);
  for (const tab of ["Mat og drikke", "Flagg", "Mest brukt"]) {
    await row.getByRole("button", { name: tab, exact: true }).click();
    await expect(row.getByRole("button", { name: tab, exact: true })).toHaveAttribute("aria-current", "true");
    await steady(tab);
  }
  for (const query of ["f", "fjell", "finstikkjaikkje", ""]) { await search.fill(query); await steady(`søk «${query}»`); }
  await search.fill("fjell");
  await expect(row.locator(".sp-emoji:visible").first()).toHaveText("⛰️");
  await search.press("Enter");
  await expect(message.getByRole("button", { name: "⛰️: 1 reaksjonar" })).toBeVisible();

  // One new emoji takes one place. Everything else is where it was.
  await openRow(page, message);
  const after = await row.locator(".sp-emoji").allTextContents();
  expect(after.slice(0, 4)).toEqual(order.slice(0, 4));
  expect(after.filter((emoji, index) => emoji !== order[index])).toEqual(["⛰️"]);
  await page.keyboard.press("Escape");
  await expect(row).toHaveCount(0);
});

test("a pasted emoji answers the search, and pinned emojis stay until released", async ({ page }) => {
  const actor = `emoji-pins-${Date.now()}`;
  const field = await enter(page, actor);
  const message = await send(page, field, `Fest romfararen ${Date.now()}`);
  await openRow(page, message);
  const picker = reactions(page), astronaut = picker.locator(".sp-emoji:visible", { hasText: "🧑🏽‍🚀" });
  await picker.getByRole("button", { name: "Fleire emoji" }).click();
  await picker.getByRole("searchbox").fill("🧑🏽‍🚀");
  await expect(astronaut).toHaveCount(1);
  await picker.getByRole("button", { name: "Fest reaksjonar" }).click();
  await astronaut.click();
  await expect(astronaut).toHaveAttribute("aria-pressed", "true");
  await picker.getByRole("button", { name: "Ferdig" }).click();
  await page.keyboard.press("Escape");
  await expect(picker).toHaveCount(0);
  await expect(message.locator(".sp-message-reaction-row")).toHaveCount(0);

  await page.reload();
  await expect(field).toBeEnabled({ timeout: 15_000 });
  await openRow(page, message);
  await expect(picker.locator(".sp-emoji").filter({ hasText: "🧑🏽‍🚀" })).toBeVisible();
  await picker.getByRole("button", { name: "Fleire emoji" }).click();
  await picker.getByRole("button", { name: "Fest reaksjonar" }).click();
  await astronaut.click();
  await expect(astronaut).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Escape");
  await openRow(page, message);
  await expect(picker.locator(".sp-emoji").filter({ hasText: "🧑🏽‍🚀" })).toHaveCount(0);
});

test("a choice works even when the account cannot be reached, and a pasted emoji counts as used", async ({ page }) => {
  const counted: string[] = [];
  await page.route(/\/api\/v1\/me\/emoji-use(?:\?|$)/, route => {
    if (route.request().method() === "POST") counted.push(route.request().postDataJSON().emoji);
    return route.fulfill({ status: 503, body: "Prøve: ikkje tilgjengeleg" });
  });
  const field = await enter(page, `emoji-offline-${Date.now()}`);
  const message = await send(page, field, `Utan konto ${Date.now()}`);
  await openRow(page, message);
  await reactions(page).getByRole("button", { name: "Flamme", exact: true }).click();
  await expect(message.getByRole("button", { name: "🔥: 1 reaksjonar" })).toBeVisible();
  await field.focus();
  await field.evaluate(element => {
    const clipboardData = new DataTransfer(); clipboardData.setData("text/plain", "🇬🇷");
    element.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, clipboardData }));
  });
  await expect.poll(() => counted).toEqual(["🔥", "🇬🇷"]);
  await openRow(page, message);
  await expect(reactions(page).locator(".sp-emoji").filter({ hasText: "🇬🇷" })).toBeVisible();
});

test("the sheet rests on the keyboard on a phone", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const viewport = new EventTarget();
    Object.assign(viewport, { width: 390, height: 844, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  });
  const message = await send(page, await enter(page, `emoji-keyboard-${Date.now()}`, "kretsrom"), `Tastaturet ${Date.now()}`);
  await openRow(page, message);
  // The last message shows its own actions too, above the writing field.
  const reply = await place(message.getByRole("button", { name: "Svar i tråd", exact: true }));
  expect(reply[3]).toBeLessThanOrEqual((await place(app(page).locator(".sp-channel-pane .sp-composer-dock")))[1]!);
  await reactions(page).getByRole("button", { name: "Fleire emoji" }).tap();
  expect((await place(reactions(page)))[3]).toBe(844);
  await reactions(page).getByRole("searchbox").tap();
  await page.evaluate(() => { Object.assign(window.visualViewport!, { height: 508 }); window.visualViewport!.dispatchEvent(new Event("resize")); });
  const sheet = await place(reactions(page));
  expect(sheet[3]).toBe(508); expect(sheet[1]).toBeGreaterThanOrEqual(0);
  await reactions(page).getByRole("searchbox").fill("hund");
  expect(await place(reactions(page))).toEqual(sheet);
  const found = await place(reactions(page).locator(".sp-emoji:visible").first());
  expect(found[1]).toBeGreaterThan(sheet[1]!); expect(found[3]).toBeLessThan(sheet[3]!);
  await context.close();
});
