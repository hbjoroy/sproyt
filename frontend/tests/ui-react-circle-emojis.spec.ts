import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";

test.setTimeout(60_000);
const app = (page: Page) => page.locator("#sproyt-react-preview");
const workshop = (page: Page) => app(page).getByRole("dialog", { name: /^Lag emoji til/u });
const field = (page: Page) => app(page).getByRole("textbox", { name: "Skriv melding", exact: true });
const logo = (name: string, body = '<circle cx="200" cy="200" r="150" fill="#1b6fc2"/><path d="M90 230q55-70 110 0t110 0v30H90z" fill="#fff3c4"/>') =>
  ({ name: `${name}.svg`, mimeType: "image/svg+xml", buffer: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 400">${body}</svg>`) });
const size = (image: Locator) => image.evaluate(element => { const box = element.getBoundingClientRect(); return [Math.round(box.width), Math.round(box.height)]; });

async function command(request: APIRequestContext, participant: string, type: string, payload?: unknown) {
  const response = await request.post(`/api/v1/commands?participant=${encodeURIComponent(participant)}`, {
    data: { protocol: "sproyt.chat.v1", request_id: randomUUID(), type, ...(payload === undefined ? {} : { payload }) }
  });
  const result = await response.json();
  expect(result.type, JSON.stringify(result)).not.toBe("error");
  return result.payload;
}

/** A circle with an owner and a member, and one channel they both use. */
async function circleOfTwo(request: APIRequestContext) {
  const suffix = randomUUID().slice(0, 8), owner = `emoji-owner-${suffix}`, member = `emoji-member-${suffix}`;
  for (const participant of [owner, member]) expect((await request.get(`/api/v1/me/emojis?participant=${participant}`)).ok()).toBeTruthy();
  const ids = { owner: (await command(request, owner, "hello")).participant_id, member: (await command(request, member, "hello")).participant_id };
  const circle = (await command(request, owner, "create_circle", { slug: `smia-${suffix}`, name: "Smiekretsen" })).circle.id as string;
  const token = (await command(request, owner, "create_circle_invitation", { circle_id: circle })).invitation.token;
  await command(request, member, "accept_circle_invitation", { token });
  const channel = (await command(request, owner, "create_channel", { slug: `smia-${suffix}`, name: "Smia", kind: "public", circle_id: circle })).channel.id as string;
  await command(request, member, "join_channel", { channel: { type: "id", value: channel } });
  return { owner, member, ids, circle, channel };
}

async function enter(page: Page, participant: string, query: string, design: "on" | "off" = "off") {
  await page.addInitScript(on => localStorage.setItem("sproyt.design.kretsrom.v1", on), design);
  await page.goto(`/?participant=${participant}&ui=react&${query}`);
}
async function openPicker(page: Page) {
  const control = app(page).getByRole("button", { name: "Set inn emoji", exact: true });
  if (!await control.isVisible()) await app(page).getByRole("button", { name: "Skriveverktøy", exact: true }).click();
  await control.click();
  await expect(app(page).getByRole("button", { name: "Mest brukt", exact: true })).toBeVisible();
}
async function openWorkshop(page: Page) {
  await openPicker(page);
  await app(page).getByRole("button", { name: "Lag emoji", exact: true }).click();
  await expect(workshop(page)).toBeVisible();
}

test("a circle makes an emoji from a logo, and it is small everywhere it is used", async ({ page, browser, baseURL, request }) => {
  const { owner, member, circle, channel } = await circleOfTwo(request);
  const other = await browser.newContext({ baseURL }), theirs = await other.newPage();
  await Promise.all([enter(page, owner, `channel=${channel}`), enter(theirs, member, `channel=${channel}`)]);
  await expect(field(page)).toBeEnabled({ timeout: 15_000 }); await expect(field(theirs)).toBeEnabled({ timeout: 15_000 });

  await field(page).fill("Hei");
  await openWorkshop(page);
  await workshop(page).getByLabel("Vel logo", { exact: true }).last().setInputFiles(logo("Sjø Laget"));
  await expect(workshop(page).getByRole("img", { name: /Slik blir emojien/u })).toBeVisible();
  await expect(workshop(page).getByRole("textbox", { name: "Namn", exact: true })).toHaveValue("sjø-laget");
  await expect(workshop(page).getByRole("button", { name: /Santorini/u })).toHaveCount(0);
  await workshop(page).getByRole("textbox", { name: "Søkjeord", exact: true }).fill("bølgje båt");
  await workshop(page).getByRole("button", { name: "Lagre emoji", exact: true }).click();
  await expect(workshop(page)).toHaveCount(0);
  await expect(field(page)).toHaveValue("Hei :sjø-laget: ");
  await expect(field(page)).toBeFocused();
  await field(page).pressSequentially("er vår");
  await field(page).press("Control+Enter");

  // The other browser fetched the circle's emojis before this one existed.
  for (const view of [page, theirs]) {
    const image = app(view).locator(".sp-channel-pane [data-message-id]").last().getByRole("img", { name: ":sjø-laget:" });
    await expect(image).toBeVisible();
    const [width, height] = await size(image);
    expect(width).toBeLessThanOrEqual(26); expect(height).toBe(width);
    expect(await image.evaluate((element: HTMLImageElement) => [element.width > 0, element.naturalWidth])).toEqual([true, 64]);
  }

  // Search by word, react, and see the same small drawing in the badge.
  const message = app(theirs).locator(".sp-channel-pane [data-message-id]").last();
  await message.getByRole("button", { name: "Legg til reaksjon", exact: true }).click();
  await app(theirs).getByRole("button", { name: "Fleire emoji", exact: true }).click();
  const sheet = app(theirs).getByRole("dialog", { name: "Reager på meldinga", exact: true });
  await sheet.getByRole("searchbox").fill("båt");
  const found = sheet.getByRole("button", { name: "Sjø laget", exact: true });
  await expect(found).toBeVisible(); expect((await size(found.locator("img")))[0]).toBeLessThanOrEqual(28);
  await found.click();
  const badge = app(page).locator(".sp-channel-pane [data-message-id]").last().getByRole("button", { name: "Sjø laget: 1 reaksjonar" });
  await expect(badge).toBeVisible(); expect((await size(badge.locator("img")))[0]).toBeLessThanOrEqual(24);

  // The full name is already an emoji, so Enter sends it. Part of the name offers it.
  await field(theirs).fill(":sjø-la"); await expect(app(theirs).getByRole("listbox", { name: "Emojiforslag" }).getByRole("option").first()).toContainText("Sjø laget");
  await field(theirs).fill(":sjø-laget:"); await expect(app(theirs).getByRole("listbox", { name: "Emojiforslag" })).toHaveCount(0);

  // A member removes only their own; the owner removes any, and the messages keep the name.
  await enter(theirs, member, `view=settings&section=emojis&circle=${circle}`);
  await expect(app(theirs).getByText(":sjø-laget:", { exact: false }).first()).toBeVisible();
  await expect(app(theirs).getByRole("button", { name: "Fjern :sjø-laget:" })).toHaveCount(0);
  await enter(page, owner, `view=settings&section=circle&circle=${circle}`);
  await app(page).getByRole("button", { name: /^Emojiar/u }).click();
  await app(page).getByRole("button", { name: "Fjern :sjø-laget:" }).click();
  await app(page).getByRole("button", { name: "Ja, fjern", exact: true }).click();
  await expect(app(page).getByText("Kretsen har ingen eigne emojiar enno.")).toBeVisible();
  await enter(page, owner, `channel=${channel}`);
  await expect(app(page).locator(".sp-channel-pane [data-message-id]").last()).toContainText("Hei :sjø-laget: er vår");
  await other.close();
});

test("Santorini sees the logo only when asked, and its drawing is a choice", async ({ page, request }) => {
  const { owner, circle, channel } = await circleOfTwo(request);
  const sent: { path: string; type: string | undefined; bytes: number }[] = [];
  await page.route(`**/api/v1/circles/${circle}/emojis*`, async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch(); return route.fulfill({ response, json: { ...await response.json(), assistant: true } });
  });
  await page.route(`**/api/v1/circles/${circle}/emojis/*`, route => {
    const asked = route.request(), path = new URL(asked.url()).pathname.split("/").at(-1)!;
    sent.push({ path, type: asked.headers()["content-type"], bytes: asked.postDataBuffer()?.length ?? 0 });
    return route.fulfill(path === "suggestion" ? { json: { name: "bølgja", words: "hav sjø" } }
      : { json: { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><circle cx="32" cy="32" r="28" fill="#c2371b"/></svg>' } });
  });
  await enter(page, owner, `channel=${channel}`);
  await expect(field(page)).toBeEnabled({ timeout: 15_000 });
  await openWorkshop(page);
  await workshop(page).getByLabel("Vel logo", { exact: true }).last().setInputFiles(logo("logo"));
  await expect(workshop(page).getByRole("slider", { name: "Fargar" })).toBeVisible();
  expect(sent).toEqual([]);
  await workshop(page).getByRole("button", { name: "La Santorini teikne" }).click();
  await expect(workshop(page).getByRole("radio", { name: "Teikna av Santorini" })).toBeChecked();
  await workshop(page).getByRole("button", { name: /namn og søkjeord/u }).click();
  await expect(workshop(page).getByRole("textbox", { name: "Namn", exact: true })).toHaveValue("bølgja");
  expect(sent.map(item => [item.path, item.type])).toEqual([["drawing", "image/png"], ["suggestion", "image/png"]]);
  expect(Math.max(...sent.map(item => item.bytes))).toBeLessThan(2 * 1024 * 1024);
  await workshop(page).getByRole("button", { name: "Lagre emoji", exact: true }).click();
  await expect(field(page)).toHaveValue(":bølgja: ");
  const stored = await (await request.get(`/api/v1/circles/${circle}/emojis?participant=${owner}`, { headers: { "x-sproyt-account": (await command(request, owner, "hello")).participant_id } })).json();
  expect(stored.emojis[0].svg).toContain("#c2371b"); expect(stored.assistant).toBe(false);
});

test("the workshop fits a phone, explains a bad file or name, and is not offered in direct messages", async ({ page, request }) => {
  const { owner, ids, channel } = await circleOfTwo(request);
  await page.setViewportSize({ width: 390, height: 664 });
  await enter(page, owner, `channel=${channel}`, "on");
  await expect(field(page)).toBeEnabled({ timeout: 15_000 });
  await openWorkshop(page);
  const input = workshop(page).getByLabel("Vel logo", { exact: true }).last();
  await input.setInputFiles({ name: "notat.txt", mimeType: "text/plain", buffer: Buffer.from("ikkje eit bilete") });
  await expect(workshop(page).getByRole("alert")).toContainText("Kunne ikkje lese logoen");
  // A logo with a name beside it: only the symbol can be seen at this size.
  await input.setInputFiles(logo("logo", '<circle cx="60" cy="200" r="50" fill="#0b7a53"/><g fill="#1d2433"><rect x="140" y="180" width="30" height="40"/><rect x="180" y="180" width="30" height="40"/><rect x="220" y="180" width="30" height="40"/><rect x="260" y="180" width="30" height="40"/><rect x="300" y="180" width="30" height="40"/></g>'));
  await expect(workshop(page).getByRole("checkbox", { name: /Berre symbolet/u })).toBeChecked();
  const name = workshop(page).getByRole("textbox", { name: "Namn", exact: true }), save = workshop(page).getByRole("button", { name: "Lagre emoji", exact: true });
  await name.fill("7"); await save.click();
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await name.fill("Turlaget!"); await save.scrollIntoViewIfNeeded();
  const box = (await workshop(page).boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(390); expect(box.y + box.height).toBeLessThanOrEqual(664);
  expect(await workshop(page).evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await save.click();
  await expect(field(page)).toHaveValue(":turlaget: ");

  await openWorkshop(page);
  await workshop(page).getByLabel("Vel logo", { exact: true }).last().setInputFiles(logo("Turlaget"));
  await workshop(page).getByRole("textbox", { name: "Namn", exact: true }).fill("turlaget"); await workshop(page).getByRole("button", { name: "Lagre emoji", exact: true }).click();
  await expect(workshop(page).getByRole("alert")).toContainText("alt ein emoji");
  await workshop(page).getByRole("button", { name: "Lukk", exact: true }).click();

  const direct = (await command(request, owner, "open_direct_channel", { user_id: ids.member })).channel.id;
  await enter(page, owner, `channel=${direct}`, "on");
  await expect(field(page)).toBeEnabled({ timeout: 15_000 });
  await openPicker(page);
  await expect(app(page).getByRole("button", { name: "Lag emoji", exact: true })).toHaveCount(0);
});

test("an emoji made for everyone works in Felles and direct messages, and can be taken back", async ({ page, browser, baseURL, request }) => {
  const { owner, ids, circle, channel } = await circleOfTwo(request);
  const suffix = randomUUID().slice(0, 8), name = `delt-${suffix}`, stranger = `emoji-stranger-${suffix}`;
  const felles = (await command(request, owner, "create_channel", { slug: `felles-${suffix}`, name: `Prat ${suffix}`, kind: "public", circle_id: null })).channel.id as string;
  expect((await request.get(`/api/v1/me/emojis?participant=${stranger}`)).ok()).toBeTruthy();
  await command(request, stranger, "join_channel", { channel: { type: "id", value: felles } });
  await command(request, owner, "send_message", { channel_id: felles, body: `Før :${name}:` });
  const other = await browser.newContext({ baseURL }), theirs = await other.newPage();
  await Promise.all([enter(page, owner, `channel=${channel}`), enter(theirs, stranger, `channel=${felles}`)]);
  await expect(field(page)).toBeEnabled({ timeout: 15_000 }); await expect(field(theirs)).toBeEnabled({ timeout: 15_000 });
  const last = (view: Page) => app(view).locator(".sp-channel-pane [data-message-id]").last();
  await expect(last(theirs)).toContainText(`Før :${name}:`);

  await openWorkshop(page);
  await workshop(page).getByLabel("Vel logo", { exact: true }).last().setInputFiles(logo(name));
  const everyone = workshop(page).getByRole("checkbox", { name: "Gjer tilgjengeleg for alle kretsar" });
  await expect(everyone).not.toBeChecked(); await everyone.check();
  await workshop(page).getByRole("button", { name: "Lagre emoji", exact: true }).click();
  await expect(field(page)).toHaveValue(`:${name}: `);

  // Someone outside the circle finds it in Felles, writes it and reacts with it. There is no circle to make one for there.
  await theirs.reload(); await expect(field(theirs)).toBeEnabled({ timeout: 15_000 });
  await expect(last(theirs).getByRole("img", { name: `:${name}:` })).toBeVisible();
  await openPicker(theirs);
  await expect(app(theirs).getByRole("button", { name: "Lag emoji", exact: true })).toHaveCount(0);
  await app(theirs).getByRole("button", { name: "For alle", exact: true }).click();
  await app(theirs).getByRole("button", { name: `Delt ${suffix}`, exact: true }).click();
  await expect(field(theirs)).toHaveValue(`:${name}: `);
  await theirs.keyboard.press("Escape");
  await last(theirs).getByRole("button", { name: "Legg til reaksjon", exact: true }).click();
  await app(theirs).getByRole("button", { name: "Fleire emoji", exact: true }).click();
  const sheet = app(theirs).getByRole("dialog", { name: "Reager på meldinga", exact: true });
  await sheet.getByRole("searchbox").fill(suffix); await sheet.getByRole("button", { name: `Delt ${suffix}`, exact: true }).click();
  await expect(last(theirs).getByRole("button", { name: `Delt ${suffix}: 1 reaksjonar` }).locator("img")).toBeVisible();

  const direct = (await command(request, owner, "open_direct_channel", { user_id: ids.member })).channel.id;
  await command(request, owner, "send_message", { channel_id: direct, body: `Sjå :${name}:` });
  await enter(page, owner, `channel=${direct}`);
  await expect(last(page).getByRole("img", { name: `:${name}:` })).toBeVisible({ timeout: 15_000 });

  // Back to the circle only: Felles is left with the name as text.
  await enter(page, owner, `view=settings&section=emojis&circle=${circle}`);
  const row = app(page).getByRole("list", { name: "Emojiane til kretsen" }).getByRole("listitem");
  await expect(row).toContainText("For alle kretsar");
  await row.getByRole("button", { name: `Slutt å dele :${name}: med andre kretsar` }).click();
  await expect(row).not.toContainText("For alle kretsar");
  await expect(row.getByRole("button", { name: `Del :${name}: med alle kretsar` })).toBeVisible();
  await theirs.reload(); await expect(field(theirs)).toBeEnabled({ timeout: 15_000 });
  await expect(last(theirs)).toContainText(`Før :${name}:`);
  await expect(last(theirs).getByRole("img", { name: `:${name}:` })).toHaveCount(0);
  await other.close();
});
