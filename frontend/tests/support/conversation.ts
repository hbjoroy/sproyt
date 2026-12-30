import { expect, type Locator } from "@playwright/test";

/** Opens the list of conversations. On a Kretsrom phone its tabs share the top
 * row with the open conversation, so the list itself is what has to be seen. */
export async function openDirectory(app: Locator): Promise<Locator> {
  const directory = app.getByRole("navigation", { name: "Samtalar", exact: true });
  const list = directory.locator(".sp-product-navigation");
  if (!await list.isVisible()) await app.getByRole("button", { name: /^(?:Samtalar|Tilbake til (?:kretsane|direktemeldingane))$/ })
    .filter({ visible: true }).first().click();
  await expect(list).toBeVisible();
  return directory;
}

/** The search field in the list. Kretsrom keeps it behind the magnifying glass. */
export async function conversationSearch(app: Locator): Promise<Locator> {
  const field = app.getByRole("searchbox", { name: "Finn samtale", exact: true });
  const open = app.getByRole("button", { name: "Søk i samtalar", exact: true });
  await expect(field.or(open).filter({ visible: true }).first()).toBeVisible();
  if (!await field.isVisible()) await open.click();
  await expect(field).toBeVisible();
  return field;
}

/** Rare choices for the whole list: a menu in Kretsrom, buttons below the list in the editorial edition. */
export async function chooseInDirectory(app: Locator, name: string): Promise<void> {
  const directory = await openDirectory(app);
  const menu = directory.getByRole("button", { name: "Fleire samtaleval", exact: true });
  if (await menu.isVisible()) await menu.click();
  await directory.getByRole("button", { name, exact: true }).click();
}

/** On a Kretsrom phone the actions for a message stay behind its ⋯ until they are asked for. */
export async function showMessageActions(message: Locator): Promise<void> {
  const show = message.getByRole("button", { name: "Vis meldingshandlingar", exact: true });
  const reaction = message.getByRole("button", { name: "Legg til reaksjon", exact: true });
  await expect(show.or(reaction).filter({ visible: true }).first()).toBeVisible();
  if (await show.isVisible() && await show.getAttribute("aria-expanded") !== "true") await show.click();
}

/** Opens the row of reactions. On a Kretsrom phone it comes with the actions behind ⋯. */
export async function openReactions(message: Locator): Promise<void> {
  const show = message.getByRole("button", { name: "Vis meldingshandlingar", exact: true });
  const reaction = message.getByRole("button", { name: "Legg til reaksjon", exact: true });
  await expect(show.or(reaction).filter({ visible: true }).first()).toBeVisible();
  if (!await show.isVisible()) return reaction.click();
  if (await show.getAttribute("aria-expanded") === "true") await show.click();
  await show.click();
}

/** Opens a thread the way a person does, also where the actions wait behind ⋯. */
export async function replyInThread(message: Locator): Promise<void> {
  await showMessageActions(message);
  // Once there are replies, the count is the way in.
  await message.getByRole("button", { name: /^(?:Svar i tråd$|Opne tråd)/ }).filter({ visible: true }).first().click();
}

/** Everything that can be done with one message. */
export async function openMessageMenu(message: Locator): Promise<void> {
  await showMessageActions(message);
  await message.getByRole("button", { name: "Fleire meldingsval", exact: true }).click();
}

/** Behind the room name in Kretsrom and on a narrow editorial screen, otherwise beside it. */
export async function goToLatest(app: Locator): Promise<void> {
  const name = app.locator(".kr-room-name, .sp-mobile-conversation-title").filter({ visible: true });
  if (await name.count()) await name.click();
  await app.getByRole("button", { name: "Gå til siste", exact: true }).filter({ visible: true }).click();
}

/** A circle is a favourite through its star in the editorial list, and through its own menu in Kretsrom. */
export async function toggleFavorite(group: Locator, circle: string, pinned: boolean): Promise<void> {
  const star = group.locator(".sp-product-nav-pin");
  if (await star.count()) return star.and(group.getByRole("button", { name: pinned ? `Fest ${circle} som favoritt` : `Løys ${circle} frå favorittar`, exact: true })).click();
  await group.getByRole("button", { name: `Val for ${circle}`, exact: true }).click();
  await group.getByRole("button", { name: pinned ? `Fest ${circle} som favoritt` : `Løys ${circle} frå favorittar`, exact: true }).click();
}

export async function expectFavorite(group: Locator, circle: string, pinned: boolean): Promise<void> {
  const star = group.locator(".sp-product-nav-pin");
  const menu = group.getByRole("button", { name: `Val for ${circle}`, exact: true });
  await expect(star.or(menu).first()).toBeAttached();
  if (await star.count()) {
    await expect(star).toHaveAccessibleName(pinned ? `Løys ${circle} frå favorittar` : `Fest ${circle} som favoritt`);
    return expect(star).toHaveAttribute("aria-pressed", String(pinned));
  }
  await menu.click();
  await expect(group.getByRole("button", { name: pinned ? `Løys ${circle} frå favorittar` : `Fest ${circle} som favoritt`, exact: true })).toBeVisible();
  await menu.press("Escape");
}
