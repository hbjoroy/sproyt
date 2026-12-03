import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

type Scope = { owner: string; channel: string; epoch: number };
type Harness = { render(scope: Scope): void; close(): void; resolve(index: number, value: boolean): void;
  pending(): number; failSync(): void; clicks(): number; failures(): number };
declare global { interface Window { factoryMenuHarness: Harness } }

const fixture = `
import { createRoot } from "react-dom/client";
import { FactoryMessageMenuAction } from "./ui/react/factory-message-action";
const root = createRoot(document.getElementById("fixture"));
let current = { owner: "", channel: "", epoch: 0 };
let pending = [], failSync = false, clicks = 0, failures = 0;
const api = { available() { if (failSync) { failSync = false; failures++; throw new Error("synchronous capability failure"); }
  return new Promise(resolve => pending.push(resolve)); } };
window.factoryMenuHarness = {
  render(scope) { current = scope; root.render(<FactoryMessageMenuAction api={api} {...scope} accountEpoch={scope.epoch}
    busy={false} admitted={() => current.owner === scope.owner && current.channel === scope.channel && current.epoch === scope.epoch}
    onStart={() => clicks++} />); },
  close() { root.render(null); }, resolve(index, value) { pending[index](value); },
  pending() { return pending.length; }, failSync() { failSync = true; }, clicks() { return clicks; }, failures() { return failures; }
};`;

test("factory capability cannot cross account/channel/close boundaries or crash on a synchronous API error", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  const result = await build({ stdin: { contents: fixture, resolveDir: fileURLToPath(new URL("../src", import.meta.url)), loader: "tsx" },
    bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", loader: { ".css": "text" } });
  await page.goto("about:blank");
  await page.setContent('<p id="chat">Ordinary chat stays mounted</p><div id="fixture"></div>');
  await page.addScriptTag({ content: result.outputFiles[0]!.text });
  const action = page.getByRole("button", { name: "Start fabrikksak", exact: true });
  await page.evaluate(() => window.factoryMenuHarness.render({ owner: "A", channel: "one", epoch: 1 }));
  await expect.poll(() => page.evaluate(() => window.factoryMenuHarness.pending())).toBe(1);
  await page.evaluate(() => window.factoryMenuHarness.render({ owner: "B", channel: "one", epoch: 2 }));
  await expect.poll(() => page.evaluate(() => window.factoryMenuHarness.pending())).toBe(2);
  await page.evaluate(() => window.factoryMenuHarness.resolve(0, true));
  await expect(action).toHaveCount(0);
  await page.evaluate(() => window.factoryMenuHarness.resolve(1, true));
  await expect(action).toBeVisible();
  await action.click();
  expect(await page.evaluate(() => window.factoryMenuHarness.clicks())).toBe(1);
  await page.evaluate(() => window.factoryMenuHarness.render({ owner: "B", channel: "two", epoch: 2 }));
  await expect.poll(() => page.evaluate(() => window.factoryMenuHarness.pending())).toBe(3);
  await expect(action).toHaveCount(0);
  await page.evaluate(() => window.factoryMenuHarness.close());
  await page.evaluate(() => window.factoryMenuHarness.resolve(2, true));
  await expect(action).toHaveCount(0);
  await page.evaluate(() => { window.factoryMenuHarness.failSync(); window.factoryMenuHarness.render({ owner: "C", channel: "three", epoch: 3 }); });
  await expect.poll(() => page.evaluate(() => window.factoryMenuHarness.failures())).toBe(1);
  await expect(page.locator("#chat")).toBeVisible();
  await expect(action).toHaveCount(0);
  expect(errors).toEqual([]);
});
