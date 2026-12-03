import { expect, test } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { createChannelViaUi } from "./support/channel-setup";

for (const width of [390, 1280]) test(`factory message menu ${width}: exact binding, unknown reply and same-source retry`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const bundle = await readFile(new URL("../dist/app.js", import.meta.url));
  if (process.env.SPROYT_E2E_EMBEDDED_CLIENT !== "1") {
    await page.route(/\/assets\/app\/[^/]+\/app.js$/, route => route.fulfill({ contentType: "text/javascript", body: bundle }));
  }
  let bound = true;
  const sent: string[] = [];
  await page.route(/\/process-applications\?process_key=software-delivery/, route => route.fulfill({ json: bound ? [{
    id: "00000000-0000-4000-8000-000000000001", key: "programvarefabrikk", name: "Programvarefabrikk"
  }] : [] }));
  // No legacy product-handler task route is configured.
  await page.route(/\/work-items\/applications/, route => route.fulfill({ json: [] }));
  await page.route(/\/software-factory\/message-cases$/, async route => {
    sent.push(route.request().postData()!);
    expect(await route.request().headerValue("x-sproyt-account")).toMatch(/^[0-9a-f-]{36}$/);
    if (sent.length === 1) return route.abort("failed");
    await route.fulfill({ json: { id: "00000000-0000-4000-8000-000000000002", status: "waiting" } });
  });
  await page.goto(`/?participant=factory-message-${width}&ui=react`);
  const app = page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
  const channel = await createChannelViaUi(page, `Fabrikksak-${width}-${Date.now()}`);
  const source = `Avklar den konkrete fabrikkleveransen ${width}`;
  await app.getByRole("textbox", { name: "Skriv melding", exact: true }).fill(source);
  await app.getByRole("button", { name: /^Send / }).click();
  const row = app.locator("[data-message-id]").filter({ hasText: source }).first();
  await expect(row).toBeVisible();
  const sourceId = await row.getAttribute("data-message-id");
  for (let attempt = 0; attempt < 2; attempt++) {
    await row.getByRole("button", { name: "Fleire meldingsval", exact: true }).click();
    await row.getByRole("button", { name: "Start fabrikksak", exact: true }).click();
    await expect(row.getByRole("status").filter({ hasText: attempt === 0 ? "Kunne ikkje stadfeste opptaket" : "Saka er teken inn" })).toBeVisible();
  }
  expect(sent).toHaveLength(2);
  expect(sent[0]).toBe(sent[1]);
  expect(JSON.parse(sent[0]!)).toEqual({ channel_id: channel, source_message_id: sourceId });
  bound = false;
  await page.reload();
  await expect(row).toBeVisible();
  await row.getByRole("button", { name: "Fleire meldingsval", exact: true }).click();
  await expect(row.getByRole("button", { name: "Start fabrikksak", exact: true })).toHaveCount(0);
});
