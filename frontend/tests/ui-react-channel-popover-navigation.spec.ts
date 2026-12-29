import { expect, test } from "@playwright/test";
import { useEditorialEdition } from "./support/edition";

for (const edition of ["Kretsrom", "editorial"] as const) for (const compact of [false, true]) {
  test(`${edition} channel popover dismisses and opens channel settings ${compact ? "on mobile" : "on desktop"}`, async ({ page }) => {
    if (edition === "editorial") await useEditorialEdition(page);
    await page.setViewportSize({ width: compact ? 390 : 1600, height: 1000 });
    await page.goto(`/?participant=channel-popover-${compact}&ui=react`);
    const preview = page.locator("#sproyt-react-preview");
    const composer = preview.getByRole("textbox", { name: "Skriv melding" });
    await expect(composer).toBeEnabled({ timeout: 15_000 });
    await composer.fill("kanalmenyutkast");
    const trigger = edition === "Kretsrom" ? preview.locator(".kr-room-name")
      : compact ? preview.locator(".sp-mobile-conversation-title")
      : preview.getByRole("button", { name: "Kanalval", exact: true });
    const underName = compact && edition === "editorial";
    const menu = underName ? preview.locator(".sp-mobile-conversation-name")
      : preview.getByRole("group", { name: /^Kanalval:/ });
    await trigger.click();
    await expect(menu).toBeVisible();
    if (!underName) await expect(menu.locator("xpath=..")).toHaveAttribute("popover", "auto");
    else await expect(menu.getByRole("group", { name: /^Kanalval:/ })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(composer).toHaveValue("kanalmenyutkast");
    await trigger.click();
    await page.setViewportSize({ width: compact ? 400 : 1580, height: 980 });
    await expect(menu).toBeHidden();
    await trigger.click();
    await menu.getByRole("button", { name: "Om kanalen", exact: true }).click();
    await expect(menu).toBeHidden();
    await expect(preview.locator("[data-workspace-page]")).toBeVisible();
    await expect(preview.getByRole("navigation", { name: "Innstillingskategoriar" })).toHaveCount(0);
  });
}