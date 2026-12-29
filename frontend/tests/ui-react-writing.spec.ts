import { expect, test, type BrowserContext, type Page } from "@playwright/test";

test.setTimeout(45_000);
const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

/** An iPhone keyboard covers the page: only visualViewport shrinks. An Android one resizes the page. */
type Phone = { name: string; width: number; height: number; keyboard: number; covers: boolean };
const phones: Phone[] = [
  { name: "phone, covering keyboard", width: 390, height: 844, keyboard: 336, covers: true },
  { name: "small phone, covering keyboard", width: 375, height: 600, keyboard: 290, covers: true },
  { name: "small phone, resizing keyboard", width: 360, height: 640, keyboard: 280, covers: false },
  { name: "phone on its side", width: 844, height: 390, keyboard: 200, covers: true },
];

async function prepare(context: BrowserContext, design: "kretsrom" | "editorial", phone: Phone) {
  await context.addInitScript(({ design, width, height }) => {
    localStorage.setItem("sproyt.design.kretsrom.v1", design === "kretsrom" ? "on" : "off");
    const viewport = new EventTarget();
    Object.assign(viewport, { width, height, offsetTop: 0, offsetLeft: 0, pageTop: 0, pageLeft: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  }, { design, ...phone });
  let job: Record<string, unknown> | null = null;
  await context.route(/\/api\/v1\/imagegen(?:\?.*)?$/, route => {
    if (route.request().method() !== "POST") return route.fulfill({ json: { jobs: job ? [job] : [] } });
    const request = route.request().postDataJSON();
    job = { id: "writing-job", channel_id: request.channel_id, prompt: request.prompt, mode: request.mode, state: "ready", profile: request.profile, visual_references: [] };
    return route.fulfill({ json: { job } });
  });
  await context.route(/\/api\/v1\/imagegen\/profiles/, route => route.fulfill({ json: { schema: "imagegen-profile/v1", profiles: [{ id: "default", settings: "Qwen", hash: "a".repeat(64) }] } }));
  await context.route(/\/api\/v1\/imagegen\/writing-job\/preview/, route => route.fulfill({ contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="800"><rect width="800" height="800" fill="#7a9"/></svg>' }));
}

async function visible(page: Page, height: number) {
  await page.evaluate(height => {
    Object.assign(window.visualViewport!, { height });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  }, height);
}
async function keyboard(page: Page, phone: Phone, open: boolean) {
  const height = phone.height - (open ? phone.keyboard : 0);
  if (!phone.covers) await page.setViewportSize({ width: phone.width, height });
  await visible(page, height);
}

/** The field and Send are on the visible screen with nothing on top of them. */
async function expectWritable(page: Page, height: number, step: string) {
  await expect.poll(() => page.locator("#sproyt-react-preview .sp-channel-pane .sp-draft-composer").evaluate((form, height) => {
    const reachable = (element: Element) => {
      const box = element.getBoundingClientRect();
      if (box.top < 0 || box.bottom > height + .5) return `utanfor: ${Math.round(box.top)}–${Math.round(box.bottom)} av ${height}`;
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit && element.contains(hit) ? "" : `dekt av ${hit?.className}`;
    };
    return reachable(form.querySelector("textarea")!) || reachable(form.querySelector("[type=submit]")!);
  }, height), { message: step }).toBe("");
}

for (const design of ["kretsrom", "editorial"] as const) for (const phone of phones) test(`writing stays on the screen in ${design} on a ${phone.name}`, async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: { width: phone.width, height: phone.height }, hasTouch: true, isMobile: true });
  await prepare(context, design, phone);
  const page = await context.newPage();
  await page.goto(`/?participant=writing-${design}-${phone.width}-${phone.keyboard}-${Date.now()}&ui=react`);
  const app = page.locator("#sproyt-react-preview"), pane = app.locator(".sp-channel-pane");
  const field = pane.getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(field).toBeEnabled({ timeout: 15_000 });
  const left = phone.height - phone.keyboard;

  await field.focus();
  await keyboard(page, phone, true);
  await expectWritable(page, left, "tomt felt");
  expect((await field.boundingBox())!.height).toBeLessThanOrEqual(45);
  await field.fill("Ei lengre melding om turen.\n".repeat(9));
  await expectWritable(page, left, "lang tekst");
  await pane.getByRole("button", { name: "Skriveverktøy", exact: true }).click();
  await expectWritable(page, left, "verktøy");
  await pane.locator('.sp-draft-composer input[type="file"]').first().setInputFiles([1, 2, 3, 4].map(index => ({ name: `bilete-${index}.png`, mimeType: "image/png", buffer: pixel })));
  await expect(pane.locator(".sp-draft-attachment")).toHaveCount(4);
  await expectWritable(page, left, "fire vedlegg");
  // Every file is one drag away, on the same row.
  const rows = await pane.locator(".sp-draft-attachment").evaluateAll(items => new Set(items.map(item => Math.round(item.getBoundingClientRect().top + item.getBoundingClientRect().height / 2))).size);
  expect(rows).toBe(1);
  for (let index = 4; index > 0; index--) await pane.getByRole("button", { name: `Fjern bilete-${index}.png`, exact: true }).click();

  await field.fill('/imagegen "Utsikt over fjorden"');
  await pane.getByRole("button", { name: "Send ↑", exact: true }).click();
  const workshop = app.getByRole("region", { name: "Private biletmeldingar" });
  await expect(workshop).toBeVisible();
  await field.focus();
  await expectWritable(page, left, "biletverkstad med tastatur");
  await field.fill("Ei lengre melding om turen.\n".repeat(6));
  await expectWritable(page, left, "biletverkstad og lang tekst");
  // While writing, the workshop is one line. "Vis" puts the keyboard away.
  expect((await workshop.boundingBox())!.height).toBeLessThanOrEqual(48);
  await expect(workshop.getByRole("button", { name: "Skjul", exact: true })).toBeHidden();
  await workshop.getByRole("button", { name: "Vis", exact: true }).click();
  await expect(field).not.toBeFocused();
  await keyboard(page, phone, false);
  await expect(workshop.getByRole("button", { name: "Skjul", exact: true })).toBeVisible();
  const accept = workshop.getByRole("button", { name: "Godta", exact: true });
  // On its side a phone has room for the heading only, so the answer is one scroll away.
  if (phone.height < 500) await accept.scrollIntoViewIfNeeded();
  await expect(accept).toBeInViewport({ ratio: 1 });
  await expectWritable(page, phone.height, "biletverkstad utan tastatur");
  await context.close();
});

test("navigation rows step aside only while the keyboard is up", async ({ browser, baseURL }) => {
  const phone = phones[0]!;
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: { width: phone.width, height: phone.height }, hasTouch: true, isMobile: true });
  await prepare(context, "kretsrom", phone);
  const page = await context.newPage();
  await page.goto(`/?participant=writing-rows-${Date.now()}&ui=react`);
  const app = page.locator("#sproyt-react-preview"), field = app.getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(field).toBeEnabled({ timeout: 15_000 });
  const mast = app.locator(".kr-mast"), room = app.locator(".kr-room-header");
  await field.focus();
  await expect(mast).toBeVisible();
  await keyboard(page, phone, true);
  await expect(mast).toBeHidden();
  await expect(room).toBeVisible();
  // Reaching for the draft's own tools must not make the page jump.
  await app.getByRole("button", { name: "Skriveverktøy", exact: true }).focus();
  await expect(mast).toBeHidden();
  await keyboard(page, phone, false);
  await expect(mast).toBeVisible();

  // Resuming the app can change the height without a resize event.
  await page.evaluate(() => { Object.assign(window.visualViewport!, { height: 700 }); window.dispatchEvent(new PageTransitionEvent("pageshow")); });
  await expect.poll(() => page.locator("html").evaluate(element => element.style.getPropertyValue("--app-height"))).toBe("700px");
  await page.evaluate(() => { window.dispatchEvent(new PageTransitionEvent("pageshow")); Object.assign(window.visualViewport!, { height: 844 }); });
  await expect.poll(() => page.locator("html").evaluate(element => element.style.getPropertyValue("--app-height"))).toBe("844px");
  await context.close();
});
