import { expect, type Locator } from "@playwright/test";

/** Fills in the status form. The emoji comes from the same picker as in the conversation. */
export async function fillStatus(surface: Locator, text: string, emoji?: string) {
  const choice = surface.getByRole("button", { name: /statusemoji/i });
  // Choosing the current emoji again takes it away.
  if (emoji && !(await choice.getAttribute("aria-label"))!.includes(emoji)) {
    await choice.click();
    const picker = surface.page().getByRole("dialog", { name: "Vel statusemoji", exact: true });
    await picker.getByRole("searchbox", { name: "Finn emoji" }).fill(emoji);
    await picker.locator(`.sp-emoji[value="${emoji}"]`).filter({ visible: true }).first().click();
    await expect(picker).toHaveCount(0);
  }
  await surface.getByLabel("Statusmelding", { exact: true }).fill(text);
}

/** `notice` is «Profilen er lagra.» on the page and «Statusen er lagra.» in the small dialog. */
export async function saveProfile(surface: Locator, notice = "Profilen er lagra.") {
  await surface.getByRole("button", { name: "Lagre", exact: true }).click();
  await expect(surface).toContainText(notice);
}
