import { expect, test } from "@playwright/test";
import { useEditorialEdition } from "./support/edition";
import { openChannelMenu } from "./support/channel-menu";
import { destinationSurface } from "./support/destination-surface";

test("quiet bells reorder only their scope after success while preserving focus, selection and draft", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const ids = ["00000000-0000-7000-8000-000000000011", "00000000-0000-7000-8000-000000000012"];
  const commands: string[] = [];
  await page.route("**/api/v1/me/notifications**", route => route.fulfill({ json: {
    enabled: true, channel_ids: [ids[1]], preferences: { mode: "instant", direct_messages: true, mentions: true }
  } }));
  let reject = true;
  let hold = false;
  let release = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/v1/channels/*/notifications**", async route => {
    if (reject) { reject = false; return route.fulfill({ status: 503, body: "Try again" }); }
    if (hold) await gate;
    return route.fulfill({ status: 204 });
  });
  await page.routeWebSocket(/\/ws(?:\?|$)/, socket => socket.onMessage(data => {
    const command = JSON.parse(String(data)); commands.push(command.type);
    const reply = (type: string, payload?: unknown) => socket.send(JSON.stringify({ protocol: "sproyt.chat.v1", type, request_id: command.request_id, payload }));
    switch (command.type) {
      case "hello": reply("hello", { participant_id: "quiet-bells" }); break;
      case "ping": reply("pong"); break;
      case "list_users": reply("users_listed", { users: [] }); break;
      case "list_my_circles": reply("circles_listed", { circles: [] }); break;
      case "list_mentions": reply("mentions_listed", { mentions: [] }); break;
      case "list_tasks": reply("tasks_listed", { tasks: [] }); break;
      case "list_my_channels": reply("channels_listed", { channels: ids.map((id, index) => ({ id, slug: `quiet-${index}`, name: index ? "Enabled" : "Muted", kind: "public", circle_id: null, direct_user_id: null, is_direct: false, description: "", role: "member", last_read_sequence: 0, latest_sequence: 0 })) }); break;
      case "subscribe_channel": reply("subscription_started", { channel_id: command.payload.channel_id, history: [] }); break;
      case "list_thread_summaries": reply("thread_summaries_listed", { channel_id: command.payload.channel_id, summaries: [] }); break;
      case "list_channel_reactions": reply("channel_reactions_listed", { channel_id: command.payload.channel_id, reactions: [] }); break;
      case "load_recent_messages": reply("messages_loaded", { channel_id: command.payload.channel_id, messages: [] }); break;
    }
  }));
  await useEditorialEdition(page); // Kretsrom has the switch in the menu of the channel, not in the list.
  await page.goto(`/?participant=quiet-bells&channel=${ids[0]}`);
  const app = page.locator("#sproyt-react-preview");
  const composer = app.getByRole("textbox", { name: "Skriv melding" });
  await expect(composer).toBeEnabled(); await composer.fill("Keep my draft");
  await app.getByRole("button", { name: "Samtalar", exact: true }).click();
  const group = app.locator('[data-conversation-group="scope:shared"]');
  const rows = group.locator(".sp-conversation-row");
  await expect(rows.locator(".sp-conversation-name")).toHaveText(["# Enabled", "# Muted"]);
  const enabled = group.getByRole("button", { name: "Slå av varsel for Enabled" });
  const muted = group.getByRole("button", { name: "Slå på varsel for Muted" });
  for (const colorScheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme });
    const style = (element: HTMLElement) => { const css = getComputedStyle(element); return { background: css.backgroundColor, shadow: css.boxShadow, color: css.color }; };
    expect(await enabled.evaluate(style)).toEqual(await muted.evaluate(style));
    expect(await enabled.evaluate(element => getComputedStyle(element).boxShadow)).toBe("none");
  }
  expect(await enabled.locator("path").count()).toBe(2); expect(await muted.locator("path").count()).toBe(4);
  const subscriptions = commands.filter(command => command === "subscribe_channel").length;
  await enabled.click();
  await expect(group.getByRole("alert")).toContainText("Try again");
  await expect(rows.locator(".sp-conversation-name")).toHaveText(["# Enabled", "# Muted"]);
  await enabled.click();
  const off = group.getByRole("button", { name: "Slå på varsel for Enabled" });
  await expect(off).toHaveAttribute("aria-pressed", "false"); await expect(off).toBeFocused();
  await expect(rows.locator(".sp-conversation-name")).toHaveText(["# Muted", "# Enabled"]);
  hold = true;
  await off.click(); await expect(off).toBeDisabled();
  const search = app.getByRole("searchbox", { name: "Finn samtale" });
  await search.focus(); release();
  await expect(enabled).toHaveAttribute("aria-pressed", "true");
  await expect(search).toBeFocused();
  expect(commands.filter(command => command === "subscribe_channel").length).toBe(subscriptions);
  await group.getByRole("button", { name: "# Muted", exact: true }).click();
  await expect(composer).toHaveValue("Keep my draft");
});

for (const edition of ["Kretsrom", "editorial"] as const) test(`${edition} changes channel notifications with host pending and local retry`, async ({ page }) => {
  if (edition === "editorial") await useEditorialEdition(page);
  let releaseFailure = () => {};
  const failureGate = new Promise<void>(resolve => { releaseFailure = resolve; });
  const methods: string[] = [];
  let attempts = 0;
  await page.route("**/api/v1/channels/*/notifications**", async route => {
    methods.push(route.request().method());
    attempts++;
    if (attempts === 1) {
      await failureGate;
      await route.fulfill({ status: 503, contentType: "text/plain", body: "Mellombels utilgjengeleg" });
      return;
    }
    await route.continue();
  });

  await page.goto("/?participant=playwright-preview-channel-notifications&ui=react", { waitUntil: "domcontentloaded" });
  const preview = page.locator("#sproyt-react-preview");
  await expect(page.locator("#status")).toHaveText(/Tilkopla/, { timeout: 15_000 });
  // Which layout is shown can only be read once the page has been drawn.
  await expect(preview.getByRole("textbox", { name: "Skriv melding", exact: true })).toBeEnabled();
  if (edition === "Kretsrom") {
    await openChannelMenu(preview);
  } else if (await preview.locator(".sp-sproyt-brand-action").isVisible()) {
    await preview.getByRole("button", { name: "Samtalar", exact: true }).click();
  }
  const toggle = (edition === "Kretsrom" ? preview.getByRole("group", { name: /^Kanalval:/ }) : preview)
    .getByRole("button", { name: /Slå (?:på|av) varsel for general/i });
  await expect(toggle).toBeVisible();
  const initial = await toggle.getAttribute("aria-pressed");
  const expectedMethod = initial === "true" ? "DELETE" : "PUT";

  await toggle.click();
  if (edition === "editorial") await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute("aria-busy", "true");
  releaseFailure();
  const error = preview.getByRole("alert").filter({ hasText: "Kunne ikkje endre kanalvarsel" })
    .and(edition === "Kretsrom" ? preview.getByRole("group", { name: /^Kanalval:/ }).getByRole("alert") : preview.getByRole("alert"));
  await expect(error).toContainText("Mellombels utilgjengeleg");
  await expect(toggle).toHaveAttribute("aria-pressed", initial ?? "false");
  await expect(toggle).toBeEnabled();

  if (edition === "Kretsrom") await toggle.click(); // The row in the menu is its own retry.
  else await error.getByRole("button", { name: "Prøv igjen" }).click();
  await expect(error).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-pressed", initial === "true" ? "false" : "true");
  expect(methods).toEqual([expectedMethod, expectedMethod]);
});

for (const [size, width] of [["phone", 390], ["desktop", 1280]] as const) test(`the bell beside the channel name takes one tap and says what is still missing on a ${size}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  const participant = `channel-bell-${size}-${Date.now()}`, methods: string[] = [];
  await page.route("**/api/v1/channels/*/notifications**", route => {
    methods.push(route.request().method());
    return methods.length === 1 ? route.fulfill({ status: 503, contentType: "text/plain", body: "Mellombels utilgjengeleg" }) : route.continue();
  });
  await page.goto(`/?participant=${participant}&ui=react`);
  const preview = page.locator("#sproyt-react-preview"), composer = preview.getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(composer).toBeEnabled();
  await composer.fill("utkastet står");
  const bell = preview.getByRole("button", { name: /^Slå (på|av) varsel for general$/i }), note = preview.locator(".kr-bell-note");
  await expect(bell).toHaveAttribute("aria-pressed", "false");
  await bell.click();
  await expect(note).toContainText("Mellombels utilgjengeleg");
  await expect(bell).toHaveAttribute("aria-pressed", "false");
  await note.getByRole("button", { name: "Prøv igjen", exact: true }).click();
  await expect(bell).toHaveAttribute("aria-pressed", "true");
  // The channel is on, but this browser is not signed up, so silence would be a riddle.
  await expect(note).toContainText("men denne eininga får ikkje varsel enno");
  const box = (await note.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(width);
  await note.getByRole("button", { name: "Ordne varsel", exact: true }).click();
  const settings = destinationSurface(preview, "Varsel", true), general = settings.getByRole("region", { name: "Felles", exact: true }).getByRole("switch", { name: /^#general$/i });
  await expect(general).toBeChecked();
  await general.click();
  await expect(general).not.toBeChecked();
  await settings.getByRole("switch", { name: "Varsel frå Sprøyt", exact: true }).click();
  await expect(general).toBeDisabled();
  await page.goto(`/?participant=${participant}&ui=react`);
  await expect(composer).toBeEnabled();
  await expect(bell).toHaveAttribute("aria-pressed", "false");
  await bell.click();
  await expect(note).toContainText("men varsel frå Sprøyt er slått av på kontoen din");
  await note.getByRole("button", { name: "Lukk meldinga om varsel", exact: true }).click();
  await expect(note).toHaveCount(0);
  await bell.click();
  await expect(note).toContainText("Du får ikkje lenger varsel om alle meldingar i #");
  await expect(bell).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(note).toHaveCount(0);
  await expect(composer).toHaveValue("utkastet står");
  expect(methods).toEqual(["PUT", "PUT", "DELETE", "PUT", "DELETE"]);
});
