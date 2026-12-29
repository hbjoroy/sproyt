import { expect, test, type Page } from "@playwright/test";
import { createChannelViaUi } from "./support/channel-setup";
import { destinationSurface } from "./support/destination-surface";
import { openPersonMenu } from "./support/person-menu";

async function enter(page: Page, participant: string) {
  await page.goto(`/?participant=${participant}&ui=react`);
  const app = page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled({ timeout: 15_000 });
  return app;
}

async function createCircle(page: Page, participant: string, name: string) {
  await page.goto(`/?participant=${participant}&ui=react&view=settings&section=community&task=create-circle`);
  const form = destinationSurface(page.locator("#sproyt-react-preview"), "Ny vennekrets");
  await form.getByLabel("Namn på vennekrets").fill(name);
  await form.getByRole("button", { name: "Opprett vennekrets", exact: true }).click();
  await expect(form).toHaveCount(0);
}

async function openCircle(page: Page, name: string) {
  const app = page.locator("#sproyt-react-preview");
  await app.getByRole("button", { name: "Innstillingar", exact: true }).click();
  await app.getByRole("button", { name: "Administrer krets", exact: true }).click();
  await destinationSurface(app, "Vel krets").getByRole("button", { name, exact: true }).click();
  const circle = destinationSurface(app, name);
  await expect(circle).toBeVisible();
  return circle;
}

const fits = (page: Page) => page.locator("[data-workspace-page]").evaluate(element =>
  document.documentElement.scrollWidth <= innerWidth && element.scrollWidth <= element.clientWidth + 1);

for (const [edition, width] of [["on", 320], ["on", 1280], ["off", 390]] as const) test(`everything about a circle starts on its own page, with Kretsrom ${edition} at ${width}px`, async ({ page }) => {
  await page.addInitScript(value => localStorage.setItem("sproyt.design.kretsrom.v1", value), edition);
  await page.setViewportSize({ width, height: 844 });
  const participant = `circle-page-${edition}-${width}-${Date.now()}`, name = `Turlaget ${width}`;
  await createCircle(page, participant, name);
  await enter(page, participant);
  await createChannelViaUi(page, "Fjelltur", { kind: "private", circleName: name });
  const app = await enter(page, participant);
  const circle = await openCircle(page, name);
  await expect(circle).toContainText("1 medlem · du er eigar og med i 2 kanalar");
  expect(await fits(page)).toBe(true);
  // The latest activity names the channel, and the whole row opens it.
  await expect(circle.getByRole("region", { name: "Kanalar", exact: true }).getByRole("button", { name: "Fjelltur", exact: true })).toContainText("Berre inviterte");
  await expect(circle.getByRole("region", { name: "Medlemmer", exact: true }).getByRole("listitem")).toContainText("Eigar");
  for (const action of ["Inviter", "Ny kanal", "Alle kanalar", "Alle medlemmer", "Emojiar", "Endre kretsnamn", "Slett kretsen"])
    await expect(circle.getByRole("button", { name: action, exact: true })).toBeVisible();

  // Escape belongs to the open menu, and focus returns to the row it came from.
  const menu = await openPersonMenu(circle, participant);
  await expect(menu.getByRole("button", { name: "Personkort", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(circle).toBeVisible();
  await expect(circle.getByRole("button", { name: `Val for ${participant}`, exact: true })).toBeFocused();

  // Every page returns to the control that opened it.
  await circle.getByRole("button", { name: "Alle kanalar", exact: true }).click();
  const channels = destinationSurface(app, `Kanalar i ${name}`);
  await expect(channels.getByRole("region", { name: "Du er med i", exact: true }).getByRole("button", { name: "Fjelltur", exact: true })).toBeVisible();
  await expect(channels).toContainText(`Du er med i alle dei opne kanalane i ${name}.`);
  expect(await fits(page)).toBe(true);
  await page.keyboard.press("Escape");
  await expect(circle.getByRole("button", { name: "Alle kanalar", exact: true })).toBeFocused();
  await circle.getByRole("button", { name: "Fjelltur", exact: true }).click();
  await expect(circle).toHaveCount(0);
  await expect(app.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
});

test("a new channel says who can join, and what it is for", async ({ page }) => {
  const participant = `circle-page-channel-${Date.now()}`;
  const commands: { type: string; payload?: Record<string, unknown> }[] = [];
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => commands.push(JSON.parse(String(payload)))));
  await createCircle(page, participant, "Skrivelaget");
  const app = await enter(page, participant);
  const circle = await openCircle(page, "Skrivelaget");
  await circle.getByRole("button", { name: "Ny kanal", exact: true }).click();
  const form = destinationSurface(app, "Ny kanal i Skrivelaget");
  await expect(form.getByRole("radio", { name: "Berre inviterte", exact: true })).toBeChecked();
  await expect(form.getByRole("radio", { name: "Alle i Skrivelaget", exact: true })).toHaveAccessibleDescription("Medlemmene kan finne kanalen og bli med sjølve.");
  await form.getByRole("textbox", { name: "Kanalnamn", exact: true }).fill("Bokprat");
  await form.getByRole("textbox", { name: "Kva er kanalen til? (valfritt)", exact: true }).fill("Bøkene vi les no");
  await form.getByRole("radio", { name: "Alle i Skrivelaget", exact: true }).check();
  await form.getByRole("button", { name: "Opprett kanal", exact: true }).click();
  await expect(form).toHaveCount(0);
  const created = commands.find(command => command.type === "create_channel" && command.payload?.name === "Bokprat");
  expect(created?.payload).toMatchObject({ kind: "public" });
  const channel = new URL(page.url()).searchParams.get("channel");
  await page.goto(`/?participant=${participant}&ui=react&view=settings&section=community&task=channel&channel=${channel}`);
  await expect(destinationSurface(app, "Kanaldetaljar: Bokprat")).toContainText("Bøkene vi les no");
});
