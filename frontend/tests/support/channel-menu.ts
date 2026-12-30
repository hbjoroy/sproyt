import { expect, type Locator } from "@playwright/test";

/** Kretsrom gathers everything about a conversation under its name. */
export async function openRoomOptions(app: Locator): Promise<void> {
  const name = app.locator(".kr-room-name");
  if (await name.isVisible() && await name.getAttribute("aria-expanded") !== "true") await name.click();
}

/** The same menu in both editions: under the name in Kretsrom and on a narrow
 * editorial screen, and behind ⋯ where the editorial heading has a toolbar. */
export async function openChannelMenu(app: Locator): Promise<Locator> {
  const menu = app.getByRole("group", { name: /^Kanalval:/ });
  const title = app.locator(".sp-mobile-conversation-title");
  // Which of them is there is only known once the conversation is drawn.
  await expect(app.locator(".kr-room-name:visible, .sp-mobile-conversation-title:visible, button[aria-label=Kanalval]:visible").first()).toBeVisible();
  if (await app.locator(".kr-room-name").isVisible()) await openRoomOptions(app);
  else if (await title.isVisible()) {
    if (await title.getAttribute("aria-expanded") !== "true") await title.click();
  } else await app.getByRole("button", { name: "Kanalval", exact: true }).click();
  await expect(menu).toBeVisible();
  return menu;
}
