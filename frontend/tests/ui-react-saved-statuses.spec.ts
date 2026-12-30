import { fillStatus, saveProfile } from "./support/profile";
import { destinationSurface } from "./support/destination-surface";
import { expect, test } from "@playwright/test";

test("saved statuses survive reload, prefill without publishing, and can be forgotten independently", async ({ page }) => {
  const participant = `saved-status-${Date.now()}`;
  let saves = 0;
  page.on("websocket", socket => socket.on("framesent", frame => {
    try { if (JSON.parse(String(frame.payload)).type === "set_status") saves++; } catch {}
  }));
  const open = async () => {
    const preview = page.locator("#sproyt-react-preview");
    const profile = destinationSurface(preview, "Profil og status", true);
    if (new URL(page.url()).searchParams.get("section") === "profile") {
      await expect(profile).toBeVisible();
      await expect(preview.locator("[data-workspace-page], dialog[open]")).toHaveCount(1);
      return profile;
    }
    await expect(preview.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled({ timeout: 15000 });
    const settings = preview.getByRole("button", { name: "Innstillingar", exact: true });

    await settings.click();
    await preview.getByRole("button", { name: "Profil og status", exact: true }).click();
    return profile;
  };
  await page.goto(`/?participant=${participant}&ui=react`);
  let dialog = await open();
  const save = async (text: string) => {
    await fillStatus(dialog, text, "☀️");
    await saveProfile(dialog);
    await expect(dialog.getByRole("button", { name: `Bruk status: ☀️ ${text}`, exact: true, includeHidden: true })).toBeAttached();
  };
  await save("På tur"); await save("Heime");
  await page.reload(); dialog = await open();
  const before = saves;
  await dialog.getByRole("button", { name: "Bruk status: ☀️ På tur", exact: true }).click();
  await expect(dialog.getByLabel("Statusmelding", { exact: true })).toHaveValue("På tur");
  expect(saves).toBe(before);
  await save("På tur");
  await expect(dialog.getByRole("group", { name: "Tidlegare statusar" }).getByRole("listitem").first()).toContainText("På tur");
  await dialog.getByRole("button", { name: "Rydd i statusane", exact: true }).click();
  await dialog.getByRole("button", { name: "Gløym status: ☀️ På tur", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Bruk status: ☀️ På tur", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Ferdig", exact: true }).click();
  await page.reload(); dialog = await open();
  await expect(dialog.getByLabel("Statusmelding", { exact: true })).toHaveValue("På tur");
  await expect(dialog.getByRole("button", { name: "Bruk status: ☀️ Heime", exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Fjern statusen no", exact: true }).click();
  await expect(dialog).toContainText("Statusen er fjerna.");
  await expect(dialog.getByRole("button", { name: "Bruk status: ☀️ Heime", exact: true })).toBeVisible();
});
