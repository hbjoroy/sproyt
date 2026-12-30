import { fillStatus, saveProfile } from "./support/profile";
import { destinationSurface } from "./support/destination-surface";
import { expect, test, type Page } from "@playwright/test";

async function settings(page: Page, label: "Profil og status" | "Varsel") {
  const preview = page.locator("#sproyt-react-preview");

  await preview.getByRole("button", { name: "Innstillingar", exact: true }).click();
  await preview.getByRole("button", { name: label, exact: true }).click();
  return destinationSurface(preview, label, true);
}

test("profile saves name and status, clears status and retains the chat draft without reconnecting", async ({ page }) => {
  let sockets = 0;
  page.on("websocket", () => sockets++);
  await page.goto("/?participant=preview-profile-save&ui=react");
  const preview = page.locator("#sproyt-react-preview");
  const composer = preview.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled({ timeout: 15000 });
  await composer.fill("utkast medan profilen endrast");
  const dialog = await settings(page, "Profil og status");
  await dialog.getByRole("textbox", { name: "Visingsnamn", exact: true }).fill("Nytt profilnamn");
  await saveProfile(dialog);
  await fillStatus(dialog, "Ute i sola", "🌻");
  await saveProfile(dialog);
  await page.keyboard.press("Escape");
  await preview.getByRole("button", { name: "Profil og status", exact: true }).click();
  await expect(dialog.getByLabel("Visingsnamn", { exact: true })).toHaveValue("Nytt profilnamn");
  await expect(dialog.getByLabel("Statusmelding", { exact: true })).toHaveValue("Ute i sola");
  await dialog.getByRole("button", { name: "Fjern statusen no", exact: true }).click();
  await expect(dialog).toContainText("Statusen er fjerna.");
  await expect(dialog.getByRole("button", { name: "Vel statusemoji", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Fjern statusen no", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(destinationSurface(preview, "Innstillingar", true)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(preview.locator("[data-workspace-page], dialog[open]")).toHaveCount(0);
  await expect(composer).toHaveValue("utkast medan profilen endrast");
  expect(sockets).toBe(1);
  expect(new URL(page.url()).searchParams.get("ui")).toBe("react");
});

test("profile server rejection keeps the entered name and allows retry", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    let first = true;
    window.WebSocket = class extends NativeWebSocket {
      send(data: string) {
        const command = JSON.parse(data);
        if (command.type === "update_profile" && first) {
          first = false;
          setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({
            protocol: "sproyt.chat.v1", type: "error", request_id: command.request_id,
            payload: { code: "validation_error", message: "Profilen vart avvist" }
          }) })), 50);
        } else super.send(data);
      }
    };
  });
  await page.goto("/?participant=preview-profile-retry&ui=react");
  await expect(page.locator("#sproyt-react-preview").getByRole("textbox", { name: "Skriv melding" })).toBeEnabled();
  const dialog = await settings(page, "Profil og status");
  await dialog.getByLabel("Visingsnamn", { exact: true }).fill("Prøv dette namnet");
  await dialog.getByRole("button", { name: "Lagre", exact: true }).click();
  await expect(dialog).toContainText("Profilen vart avvist");
  await expect(dialog.getByLabel("Visingsnamn", { exact: true })).toHaveValue("Prøv dette namnet");
  await saveProfile(dialog);
});

test("notification switches save at once, stay put when the server says no and persist", async ({ page }) => {
  await page.goto("/?participant=preview-notification-settings&ui=react");
  await expect(page.locator("#sproyt-react-preview").getByRole("textbox", { name: "Skriv melding" })).toBeEnabled();
  let fail = true;
  await page.route("**/api/v1/me/notifications?*", route => {
    if (route.request().method() === "PUT" && fail) {
      fail = false;
      return route.fulfill({ status: 503, body: "Mellombels varslingsfeil" });
    }
    return route.continue();
  });
  const dialog = await settings(page, "Varsel");
  const everything = dialog.getByRole("switch", { name: "Varsel frå Sprøyt", exact: true });
  const direct = dialog.getByRole("switch", { name: "Direktemeldingar", exact: true });
  const mentions = dialog.getByRole("switch", { name: "Når nokon nemner deg", exact: true });
  // A switch shows what the account has, so a rejected change leaves it where it was.
  await direct.click();
  await expect(dialog).toContainText("Mellombels varslingsfeil");
  await expect(direct).toBeChecked();
  await direct.click();
  await expect(direct).not.toBeChecked();
  await expect(dialog).not.toContainText("Mellombels varslingsfeil");
  await mentions.click();
  await expect(mentions).not.toBeChecked();
  await everything.click();
  await expect(everything).not.toBeChecked();
  await expect(direct).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.locator("#sproyt-react-preview").getByRole("button", { name: "Varsel", exact: true }).click();
  await expect(everything).not.toBeChecked();
  await everything.click();
  await expect(everything).toBeChecked();
  await expect(direct).not.toBeChecked();
  await expect(mentions).not.toBeChecked();
  await expect(dialog).toContainText("Varsel er ikkje sette opp på denne serveren");
  await expect(dialog.getByRole("button", { name: "Slå på", exact: true })).toHaveCount(0);
});

test("raw text toggle retains markdown source and returns to safe formatted content", async ({ page }) => {
  await page.goto("/?participant=preview-raw-content&ui=react");
  const preview = page.locator("#sproyt-react-preview");
  const input = preview.getByRole("textbox", { name: "Skriv melding" });
  await expect(input).toBeEnabled();
  const source = `**råtekst ${Date.now()}** <script>window.unsafe=true</script>`;
  await input.fill(source); await input.press("Enter");
  const message = preview.locator("[data-message-id]").filter({ hasText: /råtekst/ }).last();
  await expect(message.locator(".sp-message-content strong")).toHaveText(/råtekst/);
  await preview.getByRole("button", { name: "Innstillingar", exact: true }).click();
  await preview.getByRole("button", { name: "Utsjånad", exact: true }).click();
  await preview.getByRole("switch", { name: "Vis meldingane som råtekst", exact: true }).check();
  await preview.getByRole("button", { name: "Tilbake til innstillingar", exact: true }).click();
  await preview.getByRole("button", { name: "Lukk innstillingane", exact: true }).click();
  await expect(message.locator("pre")).toHaveText(source);
  await expect(message.locator("script")).toHaveCount(0);
  await preview.getByRole("button", { name: "Innstillingar", exact: true }).click();
  await preview.getByRole("button", { name: "Utsjånad", exact: true }).click();
  await preview.getByRole("switch", { name: "Vis meldingane som råtekst", exact: true }).uncheck();
  await preview.getByRole("button", { name: "Tilbake til innstillingar", exact: true }).click();
  await preview.getByRole("button", { name: "Lukk innstillingane", exact: true }).click();
  await expect(message.locator(".sp-message-content strong")).toHaveText(/råtekst/);
});

test("notification load can be retried and push uses the host registration after explicit consent", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    const subscription = { toJSON: () => ({ endpoint: "https://push.example.test/device", keys: { p256dh: "key", auth: "auth" } }) };
    const registration = { pushManager: { getSubscription: async () => subscription } };
    Object.defineProperty(navigator, "serviceWorker", { value: Object.assign(new EventTarget(), {
      register: async () => registration, ready: Promise.resolve(registration)
    }) });
    Object.defineProperty(Notification, "permission", { configurable: true, get: () => "default" });
    Notification.requestPermission = async () => {
      document.documentElement.dataset.pushConsent = "requested";
      Object.defineProperty(Notification, "permission", { configurable: true, get: () => "granted" });
      return "granted";
    };
  });
  let failure = false;
  let registrations = 0;
  await page.route("**/api/v1/me/notifications?*", route => {
    if (failure) { failure = false; return route.fulfill({ status: 503, body: "Varslingsoppsettet kunne ikkje lastast" }); }
    return route.fulfill({ json: {
      enabled: true, subscriptions: registrations, public_key: "test", channel_ids: [],
      preferences: { mode: "instant", direct_messages: true, mentions: true }
    } });
  });
  await page.route("**/api/v1/me/push-subscriptions?*", route => {
    registrations++;
    expect(route.request().postDataJSON().endpoint).toBe("https://push.example.test/device");
    return route.fulfill({ status: 204 });
  });
  await page.route("**/api/v1/me/push-subscriptions/check?*", route => route.fulfill({ json: { registered: registrations > 0 } }));
  await page.goto("/?participant=preview-push-registration&ui=react");
  await expect(page.locator("#sproyt-react-preview").getByRole("textbox", { name: "Skriv melding" })).toBeEnabled();
  // The host loads once at startup; fail only the settings dialog's read.
  await expect(page.locator("#notification-notice")).toContainText("Varsel er ikkje slått på");
  failure = true;
  const dialog = await settings(page, "Varsel");
  await expect(dialog).toContainText("Varslingsoppsettet kunne ikkje lastast");
  await dialog.getByRole("button", { name: "Prøv igjen", exact: true }).click();
  await expect(dialog.getByRole("switch", { name: "Varsel frå Sprøyt", exact: true })).toBeVisible();
  expect(registrations).toBe(0);
  await expect(dialog).toContainText("Denne eininga får ikkje varsel enno");
  await dialog.getByRole("button", { name: "Slå på", exact: true }).click();
  await expect(dialog).toContainText("Denne eininga får varsel");
  await expect(dialog.getByRole("button", { name: "Slå på", exact: true })).toHaveCount(0);
  expect(registrations).toBe(1);
  await expect(page.locator("html")).toHaveAttribute("data-push-consent", "requested");
  expect(pageErrors).toEqual([]);
});

test("tapping the writing field as settings close keeps the keyboard and the text", async ({ page }) => {
  await page.goto(`/?participant=focus-return-${Date.now()}&ui=react`);
  const preview = page.locator("#sproyt-react-preview"), composer = preview.getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(composer).toBeEnabled();
  await preview.getByRole("button", { name: "Innstillingar", exact: true }).click();
  // Focus the field in the very frame where the closing page gives focus back.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const field = document.querySelector<HTMLTextAreaElement>("#sproyt-react-preview .sp-composer textarea");
      if (document.querySelector("[data-workspace-page]") || !field?.getClientRects().length) return;
      observer.disconnect(); field.focus();
    });
    observer.observe(document.querySelector("#sproyt-react-preview")!, { subtree: true, childList: true, attributes: true });
  });
  await preview.getByRole("button", { name: "Lukk innstillingane", exact: true }).click();
  await expect(preview.locator("[data-workspace-page]")).toHaveCount(0);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(composer).toBeFocused();
  await page.keyboard.type("Kjem straks");
  await expect(composer).toHaveValue("Kjem straks");
});

test("a status can end by itself, and an open window clears it when the time is up", async ({ page }) => {
  await page.clock.install({ time: new Date() });
  await page.goto(`/?participant=status-end-${Date.now()}&ui=react`);
  const preview = page.locator("#sproyt-react-preview");
  await expect(preview.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled();
  const dialog = await settings(page, "Profil og status");
  await fillStatus(dialog, "Tek ein pause", "☕");
  await dialog.getByLabel("Fjern statusen", { exact: true }).selectOption({ label: "Om ein time" });
  await saveProfile(dialog);
  await expect(dialog.getByLabel("Fjern statusen", { exact: true }).locator("option:checked")).toHaveText(/^Står til kl\. \d\d[.:]\d\d$|^Står til .+ kl\. \d\d[.:]\d\d$|^Står til midnatt$/);
  await dialog.getByRole("button", { name: "Tilbake til menyen", exact: true }).click();
  const profile = preview.getByRole("button", { name: "Profil og status", exact: true });
  await expect(profile).toHaveAccessibleDescription(/☕ Tek ein pause/);
  await page.clock.fastForward(61 * 60_000);
  await expect(profile).not.toHaveAccessibleDescription(/Tek ein pause/);
});

test("someone who chose the unfinished weekly overview is told that nothing arrives", async ({ page }) => {
  const saved: unknown[] = [];
  await page.route("**/api/v1/me/notifications?*", route => {
    if (route.request().method() === "PUT") { saved.push(route.request().postDataJSON().mode); return route.fulfill({ status: 204 }); }
    return route.fulfill({ json: { enabled: false, subscriptions: 0, public_key: "", channel_ids: [], preferences: { mode: "weekly", direct_messages: true, mentions: true } } });
  });
  await page.goto("/?participant=preview-weekly&ui=react&view=settings&section=notifications");
  const page_ = destinationSurface(page.locator("#sproyt-react-preview"), "Varsel", true);
  const everything = page_.getByRole("switch", { name: "Varsel frå Sprøyt", exact: true });
  await expect(everything).not.toBeChecked();
  await expect(page_).toContainText("vekeoversikta er ikkje laga enno");
  await everything.click();
  await expect(everything).toBeChecked();
  expect(saved).toEqual(["instant"]);
});

test("a portrait is drawn, reviewed and taken into use from the profile", async ({ page }) => {
  const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
  let draft: { id: string; state: string } | null = null;
  const calls: string[] = [];
  await page.route(/\/api\/v1\/me\/avatar(\/|\?)/, route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/preview")) return route.fulfill({ contentType: "image/png", body: pixel });
    if (path.includes("/generate/")) { calls.push(path.split("/generate/")[1]!.split("/")[0]!); draft = { id: "11111111-1111-7111-8111-111111111111", state: "ready" }; }
    if (path.endsWith("/review")) { calls.push(`review:${route.request().postDataJSON().approve}`); draft = null; return route.fulfill({ status: 204 }); }
    return route.fulfill({ json: draft });
  });
  await page.goto("/?participant=preview-portrait&ui=react&view=settings&section=profile");
  const profile = destinationSurface(page.locator("#sproyt-react-preview"), "Profil og status", true);
  const portrait = profile.getByRole("region", { name: "Portrett", exact: true });
  await expect(portrait.getByLabel("Foto av deg sjølv")).toHaveCount(0);
  await portrait.getByRole("button", { name: "Lag nytt portrett", exact: true }).click();
  await expect(portrait).toContainText("Ingen fil vald");
  await portrait.getByLabel("Foto av deg sjølv").setInputFiles({ name: "meg.png", mimeType: "image/png", buffer: pixel });
  await expect(portrait).toContainText("meg.png");
  await portrait.getByLabel("Stil").selectOption("oil");
  await portrait.getByRole("button", { name: "Teikn portrettet", exact: true }).click();
  await expect(portrait.getByRole("img", { name: "Førehandsvising av det nye portrettet" })).toBeVisible();
  await portrait.getByRole("button", { name: "Bruk portrettet", exact: true }).click();
  await expect(portrait).toContainText("Portrettet er i bruk.");
  await expect(portrait.getByRole("button", { name: "Lag nytt portrett", exact: true })).toBeVisible();
  expect(calls).toEqual(["oil", "review:true"]);
});
