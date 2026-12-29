import { expect, test, type Locator, type Page } from "@playwright/test";
import { createChannelViaUi } from "./support/channel-setup";
import { destinationSurface } from "./support/destination-surface";

const kretsrom = "sproyt.design.kretsrom.v1";

async function openApp(page: Page, participant: string, query = "") {
  await page.goto(`/?participant=${participant}&ui=react${query}`);
  const app = page.locator("#sproyt-react-preview");
  await expect(app.locator(".sp-theme").first()).toBeVisible({ timeout: 15_000 });
  return app;
}

/** Exposes the server-rendered capability for external agents, with real users and channels underneath. */
async function enableAgentAccess(page: Page) {
  await page.route(/\/\?participant=/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace(/(<meta name="sproyt-capabilities" content=")[^"]*(")/, "$1agent heart$2").replace('class="agent-access" hidden', 'class="agent-access"').replace('class="advanced-tools" hidden', 'class="advanced-tools"') });
  });
}

/** Everything visible in the surface, except what a scroll container clips, stays inside the screen. */
async function outside(surface: Locator) {
  return surface.evaluate(root => [...root.querySelectorAll<HTMLElement>("*")].filter(element => {
    const box = element.getBoundingClientRect();
    if (!box.width || !box.height || (box.right <= innerWidth + 1 && box.left >= -1)) return false;
    for (let parent = element.parentElement; parent && parent !== root; parent = parent.parentElement)
      if (/auto|scroll|hidden|clip/.test(getComputedStyle(parent).overflowX)) return false;
    return true;
  }).map(element => `${element.tagName}.${element.className} ${element.textContent?.slice(0, 40)}`));
}

test("opening Sprøyt leaves no focus frame on a header button", async ({ page }) => {
  const app = await openApp(page, `foundation-focus-${Date.now()}`);
  await expect(app.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
  await expect(app.getByRole("button", { name: "Innstillingar", exact: true })).toBeVisible();
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => document.activeElement?.closest(".sp-mast")?.tagName ?? null)).toBeNull();
});

for (const width of [320, 390]) test(`external agent access and a new channel fit the screen at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 700 });
  const participant = `foundation-access-${width}-${Date.now()}`;
  let app = await openApp(page, participant);
  await expect(app.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
  await createChannelViaUi(page, `ein-uvanleg-lang-kanal-for-smal-skjerm-${Date.now()}`, { kind: "private" });
  await enableAgentAccess(page);
  app = await openApp(page, participant, "&view=settings&section=advanced&feature=agent");
  const access = destinationSurface(app, "Agenttilgang", true);
  await expect(access.getByLabel("Kanalrettar", { exact: true })).toBeVisible();
  expect(await outside(access)).toEqual([]);

  app = await openApp(page, participant, "&view=settings&section=notifications");
  const notifications = destinationSurface(app, "Varslingsinnstillingar", true);
  const mode = notifications.getByLabel("Varslingsmodus", { exact: true });
  await expect(mode).toBeVisible();
  // A label sits above its control, and the control fills the form.
  const label = (await notifications.getByText("Varslingsmodus", { exact: true }).boundingBox())!, control = (await mode.boundingBox())!;
  expect(label.y + label.height).toBeLessThanOrEqual(control.y + 1);
  expect(Math.abs(label.x - control.x)).toBeLessThanOrEqual(1);
  expect(control.height).toBeGreaterThanOrEqual(44);
  expect(await outside(notifications)).toEqual([]);
});

for (const design of ["editorial", "kretsrom"] as const) test(`dialogs, links and a long status follow the ${design} edition on a phone`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(([key, on]) => { localStorage.setItem(key!, on!); localStorage.setItem("sproyt.theme.v1", "light"); }, [kretsrom, design === "kretsrom" ? "on" : "off"]);
  const participant = `foundation-${design}-${Date.now()}`;
  let app = await openApp(page, participant, "&view=settings&section=profile");
  const profile = destinationSurface(app, "Profil og status", true);
  await profile.getByRole("textbox", { name: "Visningsnamn", exact: true }).fill("Ingrid Marie");
  await profile.getByRole("button", { name: "Lagre namn", exact: true }).click();
  await expect(profile).toContainText(/lagra/i);
  await profile.getByRole("textbox", { name: "Statusmelding", exact: true }).fill("Heime med sjukt barn heile veka");
  await profile.getByRole("button", { name: "Lagre status", exact: true }).click();
  await expect(profile.getByRole("button", { name: "Tøm status", exact: true })).toBeEnabled();

  // Everyone meets in the first channel in Felles; somebody else reads what Ingrid Marie wrote.
  app = await openApp(page, participant);
  const field = app.getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(field).toBeEnabled();
  const route = `ruta ${participant}`;
  await field.fill(`Sjå https://www.ut.no for ${route}`);
  await app.locator(".sp-composer").getByRole("button", { name: /^Send/ }).click();
  await expect(app.locator("[data-message-id]").filter({ hasText: route })).toBeVisible();
  app = await openApp(page, `${participant}-lesar`);
  const message = app.locator("[data-message-id]").filter({ hasText: route }), link = message.getByRole("link", { name: "https://www.ut.no" });
  await expect(link).toBeVisible();
  expect(await link.evaluate(element => getComputedStyle(element).color)).not.toBe("rgb(0, 0, 238)");
  await expect(message).toContainText("Heime med sjukt barn");
  const author = message.locator(".sp-person-card-name");
  const lines = await author.evaluate(element => { const range = document.createRange(); range.selectNodeContents(element); return new Set([...range.getClientRects()].map(box => Math.round(box.top))).size; });
  expect(lines).toBe(1);

  await author.click();
  const dialog = page.getByRole("dialog").filter({ hasText: "Siste meldingar" });
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(element => element.closest<HTMLElement>("[data-design]")?.dataset.design)).toBe(design);
  expect(await dialog.evaluate(element => parseFloat(getComputedStyle(element).borderTopLeftRadius))).toBe(design === "kretsrom" ? 14 : 0);
});

for (const width of [390, 820, 900, 1440]) test(`the Kretsrom room menu opens on the screen at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 800 });
  await page.addInitScript(key => localStorage.setItem(key, "on"), kretsrom);
  const app = await openApp(page, `foundation-room-${width}-${Date.now()}`);
  await expect(app.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
  await app.locator(".kr-room-options > summary").click();
  const menu = app.locator(".kr-room-menu"), box = (await menu.boundingBox())!;
  await expect(menu).toBeVisible();
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(width);
});
