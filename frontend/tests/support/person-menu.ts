import { expect, type Locator } from "@playwright/test";

/** A row in a list of people has one menu with everything that can be done with that person. */
export async function openPersonMenu(surface: Locator, name: string): Promise<Locator> {
  const label = `Val for ${name}`;
  await surface.getByRole("button", { name: label, exact: true }).click();
  const menu = surface.getByRole("group", { name: label, exact: true });
  await expect(menu).toBeVisible();
  return menu;
}
