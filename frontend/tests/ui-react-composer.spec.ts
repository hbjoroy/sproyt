import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { replyInThread } from "./support/conversation";
import { openChannelMenu } from "./support/channel-menu";

// Development participants have no public handles. Supply handles on their
// genuine server profiles so the tests exercise the normal suggestion policy.
async function withHandles(page: Page) {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket;
    window.WebSocket = class extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        let dispatching = false;
        this.addEventListener("message", event => {
          if (dispatching) return;
          const frame = JSON.parse(String(event.data));
          if (!["users_listed", "circle_users_listed", "channel_users_listed"].includes(frame.type)) return;
          event.stopImmediatePropagation();
          frame.payload.users = frame.payload.users.map((user: { display_name: string }) => ({ ...user,
            handle: user.display_name.startsWith("mention-") ? user.display_name : null
          }));
          dispatching = true;
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
          dispatching = false;
        });
      }
    };
  });
}

async function enter(page: Page, participant: string, preview = true) {
  await page.goto(`/?participant=${participant}&ui=${preview ? "react" : "legacy"}`, { waitUntil: "domcontentloaded" });
  await expect(page.locator("#status")).toHaveText(/Tilkopla/, { timeout: 15_000 });
}

test("the compact composer closes an explicitly opened tool tray after its draft is sent or cleared", async ({ page }) => {
  await enter(page, "composer-compact-tools");
  const preview = page.locator("#sproyt-react-preview");
  const input = preview.getByRole("textbox", { name: "Skriv melding" });
  const toggle = preview.getByRole("button", { name: "Skriveverktøy", exact: true });
  const tray = preview.locator(".sp-composer-tools");

  await toggle.click();
  await expect(tray).toBeVisible();
  await input.fill("rydde vekk verktøy");
  await input.press("Enter");
  await expect(input).toHaveValue("");
  await expect(tray).toBeHidden();

  await toggle.click();
  await expect(tray).toBeVisible();
  await input.fill("mellombels tekst");
  await input.fill("");
  await expect(tray).toBeHidden();
});

test("emoji replaces the current selection and restores the caret in channel and thread drafts", async ({ page }) => {
  await enter(page, "emoji-composer");
  const preview = page.locator("#sproyt-react-preview");
  const input = preview.getByRole("textbox", { name: "Skriv melding" });
  await expect(input).toBeEnabled();
  await input.fill("før gammal etter");
  await preview.getByRole("button", { name: "Skriveverktøy", exact: true }).click();
  await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(4, 10));
  await preview.getByRole("button", { name: "Set inn emoji", exact: true }).click();
  await preview.getByRole("dialog", { name: "Set inn emoji" }).getByRole("button", { name: "Tommel opp", exact: true }).first().click();
  await expect(input).toHaveValue("før 👍 etter");
  await expect(input).toBeFocused();
  await input.press("x");
  await expect(input).toHaveValue("før 👍x etter");
  await input.press("Enter");
  const root = preview.locator("[data-message-id]").filter({ hasText: "før 👍x etter" });
  await replyInThread(root);
  const thread = preview.locator(".sp-thread-pane");
  const reply = thread.getByRole("textbox", { name: "Svar i tråden" });
  await reply.fill("trådtekst");
  await thread.getByRole("button", { name: "Skriveverktøy", exact: true }).click();
  await reply.press("Home");
  await thread.getByRole("button", { name: "Set inn emoji", exact: true }).click();
  await preview.getByRole("dialog", { name: "Set inn emoji" }).getByRole("button", { name: "Tommel opp", exact: true }).first().click();
  await expect(reply).toHaveValue("👍trådtekst");
  await expect(reply).toBeFocused();
  await expect(input).toHaveValue("");
});

test("mention arrows and Enter select before sending, Tab replaces at cursor, Escape dismisses and IME does not send", async ({ page, context }) => {
  const peer = await context.newPage();
  await enter(peer, "mention-anna", false);
  const secondPeer = await context.newPage();
  await enter(secondPeer, "mention-brita", false);
  await withHandles(page);
  const sends: string[] = [];
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
    const command = JSON.parse(String(payload));
    if (command.type === "send_message") sends.push(command.payload.body);
  }));
  await enter(page, "composer-mentions");
  const preview = page.locator("#sproyt-react-preview");
  const input = preview.getByRole("textbox", { name: "Skriv melding" });
  await expect(input).toBeEnabled();
  await input.fill("Hei @mention-");
  await expect(preview.getByRole("option")).toHaveCount(2);
  await input.press("ArrowDown");
  await input.press("Enter");
  await expect(input).toHaveValue("Hei @mention-brita ");
  expect(sends).toEqual([]);
  await input.fill("før @mention-a etter");
  await input.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(14, 14));
  await expect(preview.getByRole("option", { name: /mention-anna/ })).toBeVisible();
  await input.press("Tab");
  await expect(input).toHaveValue("før @mention-anna  etter");
  await input.fill("@mention-a");
  await input.dispatchEvent("compositionstart");
  await input.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true });
  expect(sends).toEqual([]);
  await input.dispatchEvent("compositionend");
  await expect(preview.getByRole("option")).toHaveCount(1);
  await input.press("Escape");
  await expect(preview.getByRole("option")).toHaveCount(0);
  await input.press("Enter");
  await expect.poll(() => sends).toEqual(["@mention-a"]);
  await expect(input).toHaveValue("");
  await expect(preview).toBeVisible();
  await replyInThread(preview.locator("[data-message-id]").filter({ hasText: "@mention-a" }));
  const thread = preview.locator(".sp-thread-pane");
  const reply = thread.getByRole("textbox", { name: "Svar i tråden" });
  await reply.fill("Svar @mention-b");
  await reply.press("Tab");
  await expect(reply).toHaveValue("Svar @mention-brita ");
  expect(sends).toEqual(["@mention-a"]);
  await reply.press("Enter");
  await expect.poll(() => sends).toEqual(["@mention-a", "Svar @mention-brita"]);
  await expect(thread.getByText("Svar @mention-brita", { exact: true })).toBeVisible();
});

test("somebody outside the channel is marked in the picker and in the draft, and a full stop does not lose the mention", async ({ page, request }) => {
  const suffix = randomUUID().slice(0, 8), owner = `eigar-${suffix}`, inside = `omtale-inne-${suffix}`, outside = `omtale-borte-${suffix}`;
  const command = async (participant: string, type: string, payload?: unknown) => {
    const result = await (await request.post(`/api/v1/commands?participant=${participant}`, {
      data: { protocol: "sproyt.chat.v1", request_id: randomUUID(), type, ...(payload === undefined ? {} : { payload }) } })).json();
    expect(result.type, JSON.stringify(result)).not.toBe("error");
    return result.payload;
  };
  for (const participant of [owner, inside, outside]) expect((await request.get(`/api/v1/me/emojis?participant=${participant}`)).ok()).toBeTruthy();
  const circle = (await command(owner, "create_circle", { slug: `omtale-${suffix}`, name: "Omtalelaget" })).circle.id;
  const channel = (await command(owner, "create_channel", { slug: `turar-${suffix}`, name: "Turar", kind: "public", circle_id: circle })).channel.id;
  for (const participant of [inside, outside]) {
    const invitation = await command(owner, "create_circle_invitation", { circle_id: circle });
    await command(participant, "accept_circle_invitation", { token: invitation.token ?? invitation.invitation?.token });
  }
  await command(inside, "join_channel", { channel: { type: "id", value: channel } });
  await page.goto(`/?participant=${owner}&ui=react&channel=${channel}`);
  const preview = page.locator("#sproyt-react-preview"), input = preview.getByRole("textbox", { name: "Skriv melding", exact: true });
  await expect(input).toBeEnabled();
  await input.fill("Hei @omtale-");
  // Those who are told come first; the other one says so before the name is chosen.
  await expect(preview.getByRole("option")).toHaveText([new RegExp(`^${inside} · @${inside}\\s*$`), new RegExp(`^${outside} · @${outside}\\s+· ikkje med i kanalen$`)]);
  await preview.getByRole("option").last().click();
  await expect(input).toHaveValue(`Hei @${outside} `);
  const notice = preview.getByText(`${outside} er ikkje med i kanalen og får ikkje varsel om dette.`, { exact: true });
  await expect(notice).toBeVisible();
  // Adding the person on the member page settles it. The draft is still there, without the notice.
  await openChannelMenu(preview).then(menu => menu.getByRole("button", { name: "Medlemmer i Turar", exact: true }).click());
  await expect(preview.locator("[data-workspace-page]")).toBeVisible();
  await command(owner, "add_channel_member", { channel_id: channel, user_id: (await command(owner, "list_users")).users.find((user: { display_name: string }) => user.display_name === outside).id });
  await page.keyboard.press("Escape");
  await expect(input).toHaveValue(`Hei @${outside} `);
  await expect(notice).toHaveCount(0);
  await input.fill("Dette gjeld (@omtale-i");
  await preview.getByRole("option", { name: inside }).click();
  await expect(input).toHaveValue(`Dette gjeld (@${inside} `);
  await input.fill(`Dette gjeld (@${inside}).`);
  await preview.getByRole("button", { name: "Send ↑", exact: true }).click(); // Enter is a new line on a phone.
  await expect(input).toHaveValue("");
  await expect.poll(async () => (await command(inside, "list_mentions")).mentions.length).toBe(1);
  expect((await command(outside, "list_mentions")).mentions).toEqual([]);
});

test("DM expansion requires confirmation and preserves the original private draft", async ({ page, context }) => {
  for (const name of ["mention-dm-peer", "mention-new-person"]) {
    const peer = await context.newPage();
    await enter(peer, name, false);
  }
  await withHandles(page);
  const expansions: { channel_id: string; user_id: string }[] = [];
  page.on("websocket", socket => socket.on("framesent", ({ payload }) => {
    const command = JSON.parse(String(payload));
    if (command.type === "expand_direct_channel") expansions.push(command.payload);
  }));
  await enter(page, "mention-dm-actor", false);
  await page.locator("#channel-people").click();
  await page.locator("#channel-member-list").getByRole("button", { name: "Start direktesamtale med mention-dm-peer", exact: true }).click();
  await expect(page.locator("#conversation-circle")).toHaveText("Direktemelding");
  await page.locator("#body").fill("privat utkast @mention-new");
  await enter(page, "mention-dm-actor");
  const preview = page.locator("#sproyt-react-preview");
  const input = preview.getByRole("textbox", { name: "Skriv melding" });
  await expect(input).toHaveValue("privat utkast @mention-new");
  await input.focus();
  await input.press("End");
  await expect(preview.getByRole("option", { name: /mention-new-person/ })).toBeVisible();
  await input.press("Enter");
  const dialog = preview.getByRole("dialog", { name: "Ny gruppesamtale" });
  await expect(dialog).toContainText("Den gamle direkte samtalen held fram privat.");
  expect(expansions).toEqual([]);
  await dialog.getByRole("button", { name: "Avbryt" }).click();
  await expect(input).toHaveValue("privat utkast @mention-new");
  await input.press("a");
  await input.press("Backspace");
  await input.press("Enter");
  await dialog.getByRole("button", { name: "Start gruppesamtale" }).click();
  await expect.poll(() => expansions.length).toBe(1);
  await expect(input).toHaveValue("");
  await expect(preview).toBeVisible();
  const original = preview.getByRole("button", { name: "mention-dm-peer", exact: true });
  await original.click();
  await expect(input).toHaveValue("privat utkast @mention-new");
});
