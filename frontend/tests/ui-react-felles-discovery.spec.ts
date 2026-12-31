import { randomUUID } from "node:crypto";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { openChannelMenu } from "./support/channel-menu";
import { createChannelViaUi } from "./support/channel-setup";
import { destinationSurface } from "./support/destination-surface";
import { useEditorialEdition } from "./support/edition";

async function enter(page: Page, participant: string) {
  await page.goto(`/?participant=${participant}&ui=react`);
  const app = page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled({ timeout: 15_000 });
  return app;
}

test("Finn kanalar i Felles discovers an open channel and joins it from another account", async ({ page }) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 390, height: 844 });
  const suffix = Date.now();
  const participant = `felles-creator-${suffix}`;
  const publicName = `Open Felles ${suffix}`;
  const privateName = `Privat Felles ${suffix}`;
  const circleName = `Krets ${suffix}`;
  const circleChannel = `Open kretskanal ${suffix}`;
  const creator = await enter(page, participant);
  const publicId = await createChannelViaUi(page, publicName);
  await createChannelViaUi(page, privateName, { kind: "private" });
  await page.goto(`/?participant=${participant}&ui=react&view=settings&section=community&task=create-circle`);
  const createCircle = destinationSurface(creator, "Ny vennekrets");
  await createCircle.getByLabel("Namn på vennekrets").fill(circleName);
  await createCircle.getByRole("button", { name: "Opprett vennekrets" }).click();
  await expect(createCircle).toHaveCount(0);
  await enter(page, participant);
  await createChannelViaUi(page, circleChannel, { circleName });

  const scopes: unknown[] = [];
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
    const command = JSON.parse(String(payload));
    if (command.type === "list_joinable_channels") scopes.push(command.payload.circle_id);
  }));
  const viewer = await enter(page, `felles-viewer-${suffix}`);
  const openDiscovery = async () => {
    const back = viewer.getByRole("button", { name: "Samtalar", exact: true });
    if (await back.isVisible()) await back.click();
    const tab = viewer.getByRole("tab", { name: /^Kretsar/ });
    if (await tab.getAttribute("aria-selected") !== "true") await tab.click();
    const shared = viewer.locator('[data-conversation-group="scope:shared"]');
    await shared.getByRole("button", { name: "Val for Felles", exact: true }).click();
    await shared.getByRole("button", { name: "Finn kanalar i Felles", exact: true }).click();
    return destinationSurface(viewer, "Kanalar i Felles");
  };
  const channels = await openDiscovery();
  const discovery = channels.getByRole("region", { name: "Opne kanalar du kan bli med i" });
  const join = discovery.getByRole("button", { name: `Bli med i ${publicName}`, exact: true });
  await expect(join).toBeVisible();
  expect(scopes).toContain(null);
  await expect(discovery).not.toContainText(privateName);
  await expect(discovery).not.toContainText(circleChannel);
  await join.click();
  await expect.poll(() => new URL(page.url()).searchParams.get("channel")).toBe(publicId);
  await expect(viewer.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
  await page.goBack();
  await expect(channels.getByRole("button", { name: publicName, exact: true })).toBeVisible();
  await expect(channels.getByText("Hentar opne kanalar …")).toHaveCount(0);
  await expect(join).toHaveCount(0);
});

async function command(request: APIRequestContext, participant: string, type: string, payload?: unknown) {
  const response = await request.post(`/api/v1/commands?participant=${encodeURIComponent(participant)}`, {
    data: { protocol: "sproyt.chat.v1", request_id: randomUUID(), type, ...(payload === undefined ? {} : { payload }) }
  });
  const result = await response.json();
  expect(result.type, JSON.stringify(result)).not.toBe("error");
  return result.payload;
}

/** Two circles with a newcomer: in one she is in «Prat» only, in the other in no channel yet. */
async function newcomer(request: APIRequestContext) {
  const suffix = randomUUID().slice(0, 8), owner = `finn-eigar-${suffix}`, member = `finn-ny-${suffix}`;
  for (const participant of [owner, member]) expect((await request.get(`/api/v1/me/emojis?participant=${participant}`)).ok()).toBeTruthy();
  const circle = async (name: string, channels: readonly (readonly [string, "public" | "private"])[]) => {
    const id = (await command(request, owner, "create_circle", { slug: `${name.toLowerCase()}-${suffix}`, name })).circle.id as string;
    const made: Record<string, string> = {};
    for (const [channel, kind] of channels) made[channel] = (await command(request, owner, "create_channel",
      { slug: `${channel.toLowerCase()}-${name.toLowerCase()}-${suffix}`, name: channel, kind, circle_id: id })).channel.id;
    const token = (await command(request, owner, "create_circle_invitation", { circle_id: id })).invitation.token;
    await command(request, member, "accept_circle_invitation", { token });
    return made;
  };
  const tour = await circle("Turlaget", [["Prat", "public"], ["Helgeturar", "public"], ["Utstyr", "public"], ["Styret", "private"]]);
  await circle("Bokklubben", [["Lesesirkel", "public"]]);
  await command(request, member, "join_channel", { channel: { type: "id", value: tour.Prat } });
  return { member, tour };
}

for (const edition of ["Kretsrom", "editorial"] as const) test(`${edition} shows the channels one can join where the circle's own channels are`, async ({ page, request }) => {
  const { member, tour } = await newcomer(request);
  if (edition === "editorial") await useEditorialEdition(page);
  await page.setViewportSize(edition === "Kretsrom" ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  await page.goto(`/?participant=${member}&ui=react&channel=${tour.Prat}`);
  const app = page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled({ timeout: 15_000 });
  if (edition === "Kretsrom") await app.getByRole("button", { name: "Samtalar", exact: true }).click();
  const circle = app.locator("[data-conversation-group]", { has: page.getByRole("button", { name: "Turlaget", exact: false }) }).filter({ hasText: "Prat" });
  const more = circle.getByRole("button", { name: /^Kanalar du kan bli med i: / });
  await expect(more).toHaveAccessibleName("Kanalar du kan bli med i: Helgeturar, Utstyr. Turlaget");
  await expect(more).toHaveText(/2$/);
  // A circle without a channel of one's own opens by itself, and says what is there.
  await expect(app.getByRole("button", { name: "Kanal du kan bli med i: Lesesirkel. Bokklubben", exact: true })).toBeVisible();
  await more.click();
  const directory = destinationSurface(app, "Kanalar i Turlaget");
  await directory.getByRole("button", { name: "Bli med i Helgeturar", exact: true }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("channel")).toBe(tour.Helgeturar);
  await expect(app.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled();
  if (edition === "Kretsrom") {
    // Every button at the top answers where it is drawn; the history has no arrow under the search.
    const covered = await app.locator(".kr-mast, .kr-directory-controls").locator("button:visible, summary:visible").evaluateAll(items => items.filter(item => {
      const box = item.getBoundingClientRect(), hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return hit?.closest("button, summary") !== item;
    }).map(item => item.getAttribute("aria-label") ?? item.textContent));
    expect(covered).toEqual([]);
  }
  // The name of the channel leads to the others too, and back to one she is in.
  await (await openChannelMenu(app)).getByRole("button", { name: "Byt eller finn kanal i Turlaget", exact: true }).click();
  await expect(directory.getByRole("button", { name: "Bli med i Utstyr", exact: true })).toBeVisible();
  await expect(directory.getByRole("button", { name: "Bli med i Helgeturar", exact: true })).toHaveCount(0);
  await directory.getByRole("button", { name: /^Prat/ }).click();
  await expect.poll(() => new URL(page.url()).searchParams.get("channel")).toBe(tour.Prat);
});

test("the row for more channels follows membership, and stays a way in when the lookup fails", async ({ page, request }) => {
  const { member, tour } = await newcomer(request);
  await page.setViewportSize({ width: 1280, height: 800 });
  let refuse = false;
  const asked: unknown[] = [];
  await page.routeWebSocket(/\/ws/, socket => {
    const server = socket.connectToServer();
    socket.onMessage(message => {
      const sent = JSON.parse(String(message));
      if (sent.type === "list_joinable_channels") {
        asked.push(sent.payload.circle_id);
        if (refuse) { socket.send(JSON.stringify({ protocol: "sproyt.chat.v1", request_id: sent.request_id, type: "error", payload: { code: "storage_error", message: "Prøv igjen." } })); return; }
      }
      server.send(message);
    });
  });
  await page.goto(`/?participant=${member}&ui=react&channel=${tour.Prat}`);
  const app = page.locator("#sproyt-react-preview");
  await expect(app.getByRole("button", { name: "Kanalar du kan bli med i: Helgeturar, Utstyr. Turlaget", exact: true })).toBeVisible({ timeout: 15_000 });
  // A circle or Felles that is folded has not been asked about.
  expect(asked).not.toContain(null);
  refuse = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  // What was known stays; it is not replaced by an error.
  await expect(app.getByRole("button", { name: "Kanalar du kan bli med i: Helgeturar, Utstyr. Turlaget", exact: true })).toBeVisible();
  await app.locator('[data-conversation-group="scope:shared"]').getByRole("button", { name: /^F?\s*Felles/ }).first().click();
  await expect(app.getByRole("button", { name: "Finn fleire kanalar i Felles", exact: true })).toBeVisible();
  refuse = false;
  await command(request, member, "join_channel", { channel: { type: "id", value: tour.Helgeturar } });
  await command(request, member, "join_channel", { channel: { type: "id", value: tour.Utstyr } });
  await page.reload();
  await expect(app.locator(".sp-conversation", { hasText: "Utstyr" })).toBeVisible({ timeout: 15_000 });
  // Nothing remains to join, and the private channel is not given away.
  await expect(app.getByRole("button", { name: /Lesesirkel/ })).toBeVisible();
  await expect(app.getByRole("button", { name: /du kan bli med i.*Turlaget/ })).toHaveCount(0);
  await expect(app.getByText("Styret")).toHaveCount(0);
});
