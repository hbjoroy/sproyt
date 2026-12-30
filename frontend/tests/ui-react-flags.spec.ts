import { expect, test, type Page } from "@playwright/test";

const font = "/assets/fonts/flags-v1.woff2";

async function writeFlags(page: Page, participant: string) {
  const fetched: string[] = [];
  page.on("request", request => { if (request.url().endsWith(font)) fetched.push(request.url()); });
  await page.goto(`/?participant=${participant}-${Date.now()}`);
  const app = page.locator("#sproyt-react-preview"), field = app.getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(field).toBeEnabled({ timeout: 15_000 });
  // Nobody pays for the font before there is a flag to show.
  expect(fetched).toEqual([]);
  const flags = `Heia 🇳🇴 🇸🇪 🇬🇷 ${participant}`;
  await field.fill(flags);
  await app.locator(".sp-composer").getByRole("button", { name: /^Send/ }).click();
  await expect(app.locator("[data-message-id]").filter({ hasText: flags })).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  return { app, fetched };
}

test("a device without country flags gets them from Sprøyt", async ({ page }) => {
  // Windows writes the letters NO. Here the test drawing stays empty, which means the same.
  await page.addInitScript(() => { CanvasRenderingContext2D.prototype.fillText = () => undefined; });
  const response = page.waitForResponse(answer => answer.url().endsWith(font));
  const { app, fetched } = await writeFlags(page, "flagg-manglar");
  expect((await response).status()).toBe(200);
  expect(fetched).toHaveLength(1);
  const drawn = (text: string) => page.evaluate(text => [...document.fonts].filter(face => face.family.includes("Sproyt Flags") && face.status === "loaded").length === 1
    && document.fonts.check('16px "Sproyt Flags"', text), text);
  await expect.poll(() => drawn("🇳🇴🇸🇪🇬🇷")).toBe(true);

  // Every place that shows what people write or choose names the font first.
  for (const place of [app.locator(".sp-message-content").last(), app.getByRole("textbox", { name: "Skriv melding", exact: true })])
    expect(await place.evaluate(element => getComputedStyle(element).fontFamily)).toMatch(/^"?Sproyt Flags"?,/u);
  const tools = app.getByRole("button", { name: "Skriveverktøy", exact: true }), open = app.getByRole("button", { name: "Set inn emoji", exact: true });
  if (!await open.isVisible()) await tools.click();
  await open.click();
  const picker = app.getByRole("dialog", { name: "Set inn emoji", exact: true });
  for (const [word, name] of [["norge", "🇳🇴"], ["sverige", "🇸🇪"], ["hellas", "🇬🇷"]] as const) {
    await picker.getByRole("searchbox", { name: "Finn emoji" }).fill(word);
    const found = picker.getByRole("button").filter({ hasText: name }).first();
    await expect(found).toBeVisible();
    expect(await found.evaluate(element => getComputedStyle(element).fontFamily)).toMatch(/^"?Sproyt Flags"?,/u);
  }
});

test("a device with its own flags keeps them", async ({ page }) => {
  const { fetched } = await writeFlags(page, "flagg-finst");
  expect(fetched).toEqual([]);
  expect(await page.evaluate(() => [...document.fonts].some(face => face.family.includes("Sproyt Flags")))).toBe(false);
});
