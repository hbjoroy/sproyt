import { openChannelMenu } from "./support/channel-menu";
import { destinationSurface } from "./support/destination-surface";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { conversationSearch, openMessageMenu, replyInThread, showMessageActions } from "./support/conversation";
import { useEditorialEdition } from "./support/edition";
import { showAs, skipDesktopOnIphone } from "./support/variants";

async function enterDirect(page: Page, participant: string) {
  await page.goto(`/?participant=${participant}&ui=react`);
  const preview = page.locator("#sproyt-react-preview");
  await expect(preview.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled({ timeout: 15_000 });
  return preview;
}

for (const width of [1280, 390]) test(`new direct message is discoverable before any DM at ${width}px`, async ({ page, context }, testInfo) => {
  skipDesktopOnIphone(width);
  // Two real users plus native modal/retry interactions are slower in Windows WebKit.
  test.setTimeout(180_000);
  await page.setViewportSize({ width, height: 844 });
  await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light" });
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    let rejected = false;
    window.WebSocket = class extends NativeWebSocket {
      send(data: string) {
        const command = JSON.parse(data);
        if (command.type === "open_direct_channel" && !rejected) {
          rejected = true;
          setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
            protocol: "sproyt.chat.v1", request_id: command.request_id, type: "error",
            payload: { code: "validation_error", message: "Direktemeldinga feila, prøv igjen" }
          }) })), 30);
        } else super.send(data);
      }
    };
  });
  const suffix = `${width}-${Date.now()}`;
  const peer = await context.newPage();
  const peerName = `new-dm-peer-${suffix}`;
  await enterDirect(peer, peerName);
  const preview = await enterDirect(page, `new-dm-owner-${suffix}`);
  await preview.getByRole("textbox", { name: "Skriv melding" }).fill("utkast før ny direktemelding");
  if (width === 390) await preview.getByRole("button", { name: "Samtalar", exact: true }).click();
  await expect(preview.locator('[data-conversation-group="scope:direct"]')).toHaveCount(0);
  await preview.getByRole("tab", { name: /^Direktemeldingar/ }).click();
  const action = preview.getByRole("button", { name: "Ny direktemelding", exact: true });
  await expect(action).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("new-direct-message.png") });
  await (await conversationSearch(preview)).fill("ingen treff her");
  await action.focus();
  await page.keyboard.press("Enter");
  const people = destinationSurface(preview, "Ny direktemelding", false);
  await expect(people.getByRole("searchbox", { name: "Finn person" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(action).toBeFocused();
  await action.click();
  await people.getByRole("searchbox", { name: "Finn person" }).fill(peerName);
  const start = people.getByRole("button", { name: `Start samtale med ${peerName}` });
  await start.click();
  await expect(people).toContainText("Direktemeldinga feila, prøv igjen");
  await expect(people.getByRole("searchbox", { name: "Finn person" })).toHaveValue(peerName);
  await expect(preview.getByRole("textbox", { name: "Skriv melding", includeHidden: true })).toHaveValue("utkast før ny direktemelding");
  await start.click();
  await expect(people).toHaveCount(0);
  await expect(preview.getByRole("textbox", { name: "Skriv melding" })).toBeVisible();
  await expect(preview.getByRole("textbox", { name: "Skriv melding" })).toHaveValue("");
  await expect(preview.locator(".sp-context, .kr-room-header")).toContainText(peerName);
  if (width === 390) await preview.getByRole("button", { name: "Samtalar", exact: true }).click();
  await (await conversationSearch(preview)).fill("");
  await preview.getByRole("tab", { name: /^Kretsar/ }).click();
  const shared = preview.locator('[data-conversation-group="scope:shared"]');
  const disclosure = shared.locator(".sp-product-nav-disclosure");
  if (await disclosure.getAttribute("aria-expanded") !== "true") await disclosure.click();
  await preview.getByRole("button", { name: /^# General/ }).click();
  await expect(preview.getByRole("textbox", { name: "Skriv melding" })).toHaveValue("utkast før ny direktemelding");
});


test("touch navigation exposes Felles actions, restores modal focus and preserves the channel draft", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await page.goto(`/?participant=scope-touch-${Date.now()}`);
    const app = page.locator("#sproyt-react-preview");
    const composer = app.getByRole("textbox", { name: "Skriv melding" });
    await expect(composer).toBeEnabled({ timeout: 15_000 });
    await composer.fill("utkast etter kanaloversikt");
    await app.getByRole("button", { name: "Samtalar", exact: true }).tap();
    const navigation = app.getByRole("navigation", { name: "Samtalar", exact: true });
    expect(await navigation.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    const scopeMenu = navigation.getByRole("button", { name: "Val for Felles", exact: true });
    await scopeMenu.tap();
    const create = navigation.getByRole("button", { name: "Ny kanal i Felles", exact: true });
    await create.tap();
    const dialog = destinationSurface(app, "Ny kanal i Felles", true);
    await expect(dialog.getByLabel("Kanalnamn")).toBeFocused();
    await dialog.getByRole("button", { name: "Lukk", exact: true }).tap();
    await expect(scopeMenu).toBeFocused();
    await scopeMenu.tap();
    await navigation.getByRole("button", { name: "Finn kanalar i Felles", exact: true }).tap();
    await destinationSurface(app, "Kanalar i Felles", true).getByRole("button", { name: /^general$/i }).tap();
    await expect(composer).toHaveValue("utkast etter kanaloversikt");
  } finally { await context.close(); }
});

async function expectUsableConversation(page: Page, pane: Locator, minimumTimeline: number) {
  const viewport = page.viewportSize()!;
  const timeline = await pane.locator(".sp-thread-replies").count()
    ? pane.locator(".sp-thread-replies") : pane.locator(".sp-timeline");
  await expect.poll(async () => (await timeline.boundingBox())?.height ?? 0).toBeGreaterThan(minimumTimeline);
  const input = pane.locator("textarea");
  const send = pane.getByRole("button", { name: "Send ↑", exact: true });
  for (const control of [input, send]) {
    const rect = await control.boundingBox();
    expect(rect).not.toBeNull();
    expect(rect!.x).toBeGreaterThanOrEqual(0);
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(viewport.width + 1);
    expect(rect!.y + rect!.height).toBeLessThanOrEqual(viewport.height + 1);
  }
  expect(await page.locator("#sproyt-react-preview").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
}

// The short portrait viewport also covers space remaining above a mobile keyboard.
for (const edition of ["Kretsrom", "editorial"] as const) test(`${edition} conversation reserves space for messages on every phone size`, async ({ browser, baseURL }) => {
  test.setTimeout(60_000); // Several variants share this page.
  const viewports = [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 667, height: 375 }, { width: 320, height: 360 }];
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: viewports[0]!, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  if (edition === "editorial") await useEditorialEdition(page);
  await page.goto("/?participant=playwright-mobile-sizes", { waitUntil: "domcontentloaded" });
  const app = page.locator("#sproyt-react-preview");
  const channel = app.locator(".sp-channel-pane");
  const composer = channel.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  for (const viewport of viewports) await test.step(`${viewport.width}x${viewport.height}`, async () => {
    await showAs(page, viewport);
    await composer.fill("");
    await composer.blur();
    await expectUsableConversation(page, channel, viewport.height * .45);
    const message = `Mobilmelding ${viewport.width} ${Date.now()}`;
    await composer.fill(message);
    await expectUsableConversation(page, channel, viewport.height * .3);
    await channel.getByRole("button", { name: "Send ↑", exact: true }).click();
    const sent = channel.locator("[data-message-id]").filter({ hasText: message });
    await expect(sent).toBeVisible();
    const timestamp = sent.locator("time");
    await expect(timestamp).toHaveAttribute("aria-label", /^Sendt .+ Trykk for å vise eller skjule tidspunktet\.$/);
    await expect(timestamp).toHaveAttribute("title", /\d{4}/);
    const timestampTooltip = sent.getByRole("tooltip");
    await timestamp.tap();
    await expect(timestamp).toHaveAttribute("aria-expanded", "true");
    await expect(timestampTooltip).toBeVisible();
    await composer.tap();
    await expect(timestamp).toHaveAttribute("aria-expanded", "false");
    await expect(timestampTooltip).toBeHidden();
    await expect(composer).toHaveValue("");
    await composer.fill("Kanalutkast som skal bli verande");
    const compactHeader = app.locator(".sp-mobile-conversation-context, .kr-room-header");
    await expect(compactHeader).toBeVisible();
    const logo = app.getByRole("button", { name: "Samtalar", exact: true });
    await expect(logo.locator("img")).toHaveCount(1);
    expect((await logo.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await logo.click();
    const navigation = app.getByRole("navigation", { name: "Samtalar", exact: true });
    await expect(navigation).toBeVisible();
    await navigation.locator("button[aria-current=page]").click();
    await expect(composer).toHaveValue("Kanalutkast som skal bli verande");
    await replyInThread(sent);
    const thread = app.locator(".sp-thread-pane");
    await expect(channel).toBeHidden();
    const parent = thread.locator(".sp-thread-parent");
    await expect(parent.locator("[data-thread-trigger]")).toHaveCount(0);
    await showMessageActions(parent);
    await expect(parent.getByRole("button", { name: "Legg til reaksjon", exact: true })).toBeVisible();
    await openMessageMenu(parent);
    await expect(parent.getByRole("button", { name: "Rediger", exact: true })).toBeVisible();
    await expect(parent.getByRole("button", { name: "Slett", exact: true })).toBeVisible();
    await parent.getByRole("button", { name: "Lukk meldingsvala" }).click();
    const reply = thread.getByRole("textbox", { name: "Svar i tråden" });
    await reply.fill("Trådutkast");
    await expectUsableConversation(page, thread, viewport.height * .25);
    await thread.getByRole("button", { name: "Lukk tråden" }).click();
    await expect(composer).toHaveValue("Kanalutkast som skal bli verande");
  });
  await context.close();
});

test("compact toolbar and writing tools stay accessible without shrinking the conversation", async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: "block", viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  await useEditorialEdition(page);
  await page.goto("/?participant=playwright-mobile-controls", { waitUntil: "domcontentloaded" });
  const app = page.locator("#sproyt-react-preview");
  const channel = app.locator(".sp-channel-pane");
  const composer = channel.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  await expect(app.locator(".sp-sproyt-brand img:visible")).toHaveCount(1);
  await expect(app.locator(".sp-sproyt-brand-label")).toBeHidden();
  await expect(channel.locator(":scope > .sp-context")).toBeHidden();
  const compactTitle = app.locator(".sp-mobile-conversation-title");
  await expect(compactTitle).toBeVisible();
  await compactTitle.click();
  await expect(app.locator(".sp-mobile-conversation-name")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(app.locator(".sp-mobile-conversation-name")).toBeHidden();
  await expect(compactTitle).toBeFocused();
  await compactTitle.click();
  await expect(app.locator(".sp-mobile-conversation-name")).toBeVisible();
  await composer.fill("Bevar mobilutkastet");
  const height = (await channel.locator(".sp-timeline").boundingBox())!.height;
  const channelMenu = await openChannelMenu(app);
  await expect(channelMenu.getByRole("button", { name: "Om kanalen", exact: true })).toBeVisible();
  await app.getByRole("button", { name: "Innstillingar", exact: true }).click();
  await app.getByRole("button", { name: "Utsjånad", exact: true }).click();
  await app.getByRole("radio", { name: "Mørkt", exact: true }).check();
  await app.getByRole("button", { name: "Tilbake til innstillingar", exact: true }).click();
  const dialog = destinationSurface(app, "Innstillingar", false);
  await dialog.getByRole("button", { name: "Lukk innstillingane" }).click();
  await expect(composer).toHaveValue("Bevar mobilutkastet");
  expect((await channel.locator(".sp-timeline").boundingBox())!.height).toBeGreaterThanOrEqual(height - 1);
  await composer.click();
  const tools = channel.getByRole("toolbar", { name: "Skriveverktøy" });
  await expect(tools).toBeHidden();
  await channel.getByRole("button", { name: "Skriveverktøy", exact: true }).click();
  await expect(tools).toBeVisible();
  await expect(tools.getByRole("button")).toHaveCount(5);
  await expect(tools.getByRole("button", { name: "Del posisjon med agent", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await tools.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(await tools.evaluate(element => element.clientWidth));
  await expect(channel.getByRole("button", { name: "Biletegenerering", exact: true })).toBeInViewport({ ratio: 1 });
  await channel.getByRole("button", { name: "Biletegenerering", exact: true }).click();
  await expect(channel.getByRole("region", { name: "Private biletmeldingar" })).toBeVisible();
  await context.close();
});

test("visual-only keyboard fallback positions the composer from visual viewport coordinates", async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL, serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const viewport = new EventTarget();
    Object.assign(viewport, {
      height: 844, width: 390, offsetTop: 0, offsetLeft: 0,
      pageTop: 0, pageLeft: 0, scale: 1, onresize: null, onscroll: null
    });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
  });
  await page.goto("/?participant=playwright-android-keyboard", { waitUntil: "domcontentloaded" });
  const app = page.locator("#sproyt-react-preview");
  const composer = app.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  await composer.focus();

  const keyboardViewport = { height: 411.4, offsetTop: 37.2 };
  await page.evaluate(({ height, offsetTop }) => {
    const viewport = window.visualViewport!;
    Object.assign(viewport, { height, offsetTop, pageTop: offsetTop });
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  }, keyboardViewport);

  await expect.poll(async () => app.evaluate((element, viewport) => {
    const bounds = element.getBoundingClientRect();
    return Math.max(
      Math.abs(bounds.top - viewport.offsetTop),
      Math.abs(bounds.height - viewport.height),
      Math.abs(bounds.bottom - viewport.offsetTop - viewport.height)
    );
  }, keyboardViewport)).toBeLessThan(.05);
  expect(await app.evaluate(element => element.style.bottom)).toBe("auto");
  const composerBounds = await composer.boundingBox();
  expect(composerBounds).not.toBeNull();
  expect(composerBounds!.y + composerBounds!.height)
    .toBeLessThanOrEqual(keyboardViewport.offsetTop + keyboardViewport.height);
  expect(await page.locator("html").evaluate(element => ({
    height: element.style.getPropertyValue("--app-height"),
    offsetTop: element.style.getPropertyValue("--app-offset-top"),
    mode: element.dataset.appViewport
  }))).toEqual({ height: "411.4px", offsetTop: "37.2px", mode: "visual" });
  await context.close();
});

test("layout-resize keyboard mode uses matching layout viewport geometry", async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL, serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    let layoutHeight = 844;
    const viewport = new EventTarget();
    Object.assign(viewport, {
      height: 844, width: 390, offsetTop: 0, offsetLeft: 0,
      pageTop: 0, pageLeft: 0, scale: 1, onresize: null, onscroll: null
    });
    Object.defineProperty(window, "innerHeight", { configurable: true, get: () => layoutHeight });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    Object.defineProperty(window, "__setLayoutViewportHeight", {
      configurable: true,
      value: (height: number) => { layoutHeight = height; }
    });
  });
  await page.goto("/?participant=playwright-layout-keyboard", { waitUntil: "domcontentloaded" });
  await expect(page.locator('meta[name="viewport"]')).toHaveAttribute("content", /interactive-widget=resizes-content/);
  const app = page.locator("#sproyt-react-preview");
  const composer = app.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  await composer.focus();

  const keyboardHeight = 325.9;
  await page.evaluate((height) => {
    (window as typeof window & { __setLayoutViewportHeight: (next: number) => void }).__setLayoutViewportHeight(height);
    const viewport = window.visualViewport!;
    Object.assign(viewport, { height, offsetTop: 0, pageTop: 0 });
    window.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("resize"));
  }, keyboardHeight);

  await expect.poll(async () => app.evaluate((element, height) => {
    const bounds = element.getBoundingClientRect();
    return Math.max(Math.abs(bounds.top), Math.abs(bounds.height - height), Math.abs(bounds.bottom - height));
  }, keyboardHeight)).toBeLessThan(.05);
  const composerBounds = await composer.boundingBox();
  expect(composerBounds).not.toBeNull();
  expect(composerBounds!.y + composerBounds!.height).toBeLessThanOrEqual(keyboardHeight);
  expect(await page.locator("html").evaluate(element => ({
    height: element.style.getPropertyValue("--app-height"),
    offsetTop: element.style.getPropertyValue("--app-offset-top"),
    mode: element.dataset.appViewport
  }))).toEqual({ height: "325.9px", offsetTop: "0px", mode: "layout-match" });
  await context.close();
});

test("browser layout resize keeps the composer inside the new viewport", async ({ browser, baseURL }) => {
  const context = await browser.newContext({
    baseURL, serviceWorkers: "block", viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true
  });
  const page = await context.newPage();
  await page.goto("/?participant=playwright-browser-layout-resize", { waitUntil: "domcontentloaded" });
  const app = page.locator("#sproyt-react-preview");
  const composer = app.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15_000 });
  await page.setViewportSize({ width: 390, height: 326 });
  await expect.poll(async () => app.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return Math.max(Math.abs(bounds.top), Math.abs(bounds.height - 326), Math.abs(bounds.bottom - 326));
  })).toBeLessThan(.05);
  const composerBounds = await composer.boundingBox();
  expect(composerBounds).not.toBeNull();
  expect(composerBounds!.y + composerBounds!.height).toBeLessThanOrEqual(326);
  await context.close();
});

test("opt-in viewport diagnostics report geometry without changing layout or exposing drafts", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?participant=viewport-diagnostics");
  const input = page.getByRole("textbox", { name: "Skriv melding" });
  await expect(input).toBeEnabled();
  await expect(page.locator("#sproyt-viewport-diagnostics")).toHaveCount(0);
  const original = await input.boundingBox();
  await page.goto("/?participant=viewport-diagnostics&viewport-debug=1");
  await expect(input).toBeEnabled();
  expect(await input.boundingBox()).toEqual(original);
  await input.fill("Private draft not for diagnostics");
  const panel = page.locator("#sproyt-viewport-diagnostics");
  await expect(panel).toContainText("focus=true");
  await expect(panel).toContainText("app viewport=");
  await expect(panel).toContainText("outline extent=");
  await expect(panel).not.toContainText("Private draft");
  await expect(input).toBeFocused();
  await expect(panel).toHaveCSS("pointer-events", "none");
});

test("channel overflow keeps notification and confirmed leave actions together", async ({ page }) => {
  await page.goto("/?participant=preview-channel-overflow&ui=react");
  const preview = page.locator("#sproyt-react-preview");
  await expect(preview.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled({ timeout: 15_000 });
  await openChannelMenu(preview);
  const menu = preview.getByRole("group", { name: /Kanalval:/ });
  await expect(menu.getByRole("button", { name: /^Slå (?:på|av) varsel for / })).toBeVisible();
  await menu.getByRole("button", { name: "Forlat kanalen", exact: true }).click();
  await expect(menu).toBeHidden();
  const confirmation = preview.getByRole("dialog", { name: /^Forlate / });
  await expect(confirmation).toContainText("Meldingane dine blir ståande.");
  await expect(confirmation.getByRole("button", { name: "Forlat kanalen", exact: true })).toBeVisible();
  await confirmation.getByRole("button", { name: "Avbryt", exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await openChannelMenu(preview);
  await expect(menu.getByRole("button", { name: "Forlat kanalen", exact: true })).toBeVisible();
});