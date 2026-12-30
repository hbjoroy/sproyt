import { expect, test } from "@playwright/test";
import { createChannelViaUi } from "./support/channel-setup";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { useEditorialEdition } from "./support/edition";
import { showAs } from "./support/variants";

const evidence = resolve("../.local/ui-restoration-20260917");
const prose = ["Takk for turen! Skal vi samlast til middag på laurdag?", "Gjerne! Eg kan ta med noko til dessert.",
  "Det høyrest fint ut. Eg tek med brød!", "Vi møtest klokka seks.", "Flott, vi sjåast!"];

test("editorial rhythm, growing draft and compact tools in every size and theme", async ({ page, isMobile }) => {
  test.setTimeout(60_000); // Several variants share this page.
  await useEditorialEdition(page);
  await mkdir(evidence, { recursive: true });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?participant=visual-sizes");
  const app = page.locator("#sproyt-react-preview");
  const pane = app.locator(".sp-channel-pane");
  const field = pane.getByRole("textbox", { name: "Skriv melding" });
  await expect(field).toBeEnabled();
  const name = `Maritim ${Date.now()} engineering`;
  await createChannelViaUi(page, name);
  for (const body of prose) {
    await field.fill(body);
    if (isMobile) await pane.getByRole("button", { name: "Send ↑" }).tap();
    else await field.press("Enter");
    await expect(field).toHaveValue("");
  }
  for (const { width, height } of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 1440, height: 900 }]) for (const theme of ["light", "dark"] as const) await test.step(`${width}px ${theme}`, async () => {
    await showAs(page, { width, height, theme });
    await field.fill("");
    if (width <= 900) {
      await expect(pane.getByRole("heading", { name: `# ${name}`, exact: true })).toBeHidden();
      const compactTitle = app.locator(".sp-mobile-conversation-title");
      await expect(compactTitle).toBeVisible();
      await expect(compactTitle).toHaveAttribute("aria-label", new RegExp(`# ${name}`));
      await expect(compactTitle).toContainText(`# ${name}`);
    } else {
      await expect(pane.getByRole("heading", { name: `# ${name}`, exact: true })).toBeVisible();
    }
    expect(await app.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(await app.evaluate(element => element.clientWidth));
    const messages = pane.locator("[data-message-id]").filter({ hasText: prose[0] });
    await expect(messages).toBeVisible();
    await expect(app.locator(".sp-main")).toHaveCSS("background-color", theme === "light" ? "rgb(250, 249, 245)" : "rgb(25, 27, 24)");
    await expect(messages.locator(".sp-message-meta")).toHaveCSS("padding-left", "6px");
    await expect(messages.locator(".sp-message-meta")).toHaveCSS("padding-block-start", "0px");
    await expect(messages.locator(".sp-message-meta")).toHaveCSS("border-bottom-width", "0px");
    await expect(messages).not.toContainText("Sendt");
    const rule = await pane.locator('.sp-message:not([data-continuation])').first().evaluate(element => {
      const style = getComputedStyle(element, "::before");
      const body = element.querySelector('.sp-message-body')!.getBoundingClientRect();
      const message = element.getBoundingClientRect();
      return { width: parseFloat(style.width), height: parseFloat(style.height), content: style.content,
        messageWidth: message.width, headerHeight: body.top - message.top,
        borders: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth],
        shadow: style.boxShadow, background: style.backgroundColor, pointerEvents: style.pointerEvents };
    });
    expect(rule.width).toBeCloseTo(rule.messageWidth, 0);
    expect(rule.height).toBeCloseTo(rule.headerHeight, 0);
    expect(rule.borders).toEqual(["1px", "1px", "1px", "1px"]);
    expect(rule.shadow).not.toBe("none");
    expect(rule.background).not.toBe("rgba(0, 0, 0, 0)");
    expect(rule.pointerEvents).toBe("none");
    expect(rule.content).toBe('""');
    const continuation = pane.locator('.sp-message[data-continuation]').first();
    await expect(continuation).toBeVisible();
    expect(await continuation.evaluate(element => getComputedStyle(element, "::before").display)).toBe("none");
    await expect(continuation.locator(".sp-time")).toHaveCount(1);
    await expect(continuation.locator(".sp-message-actions")).toHaveCount(1);
    await field.blur();
    await page.screenshot({ path: `${evidence}/app-${width}-${theme}.png` });
    const resting = (await field.boundingBox())!;
    await field.fill("Eit lengre utkast som skal ha god plass til teksten.\n".repeat(9));
    await expect(pane.getByRole("toolbar", { name: "Skriveverktøy" })).toBeHidden();
    expect((await field.boundingBox())!.height).toBeGreaterThan(resting.height * 2);
    expect((await field.boundingBox())!.width).toBeGreaterThan(width < 500 ? width * .55 : 500);
    await expect(pane.getByRole("button", { name: "Send ↑" })).toBeInViewport();
    await page.screenshot({ path: `${evidence}/draft-${width}-${theme}.png` });
  });
});

test("the open channel is readable in the Kretsrom directory in both themes", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => localStorage.setItem("sproyt.design.kretsrom.v1", "on"));
  await page.goto("/?participant=readable-directory");
  const open = page.locator("#sproyt-react-preview .kr-directory .sp-conversation[aria-current=page] .sp-conversation-name");
  await expect(open).toBeVisible({ timeout: 15_000 });
  for (const theme of ["light", "dark"] as const) await test.step(theme, async () => {
    await showAs(page, { width: 1440, height: 900, theme });
    const contrast = await open.evaluate(name => {
      const light = (color: string) => {
        const [r, g, b] = color.match(/[\d.]+/g)!.slice(0, 3).map(part => { const c = Number(part) / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4; });
        return .2126 * r! + .7152 * g! + .0722 * b!;
      };
      const pair = [getComputedStyle(name).color, getComputedStyle(name.closest("button")!).backgroundColor].map(light).sort((a, b) => b - a);
      return (pair[0]! + .05) / (pair[1]! + .05);
    });
    expect(contrast).toBeGreaterThanOrEqual(4.5);
  });
});
