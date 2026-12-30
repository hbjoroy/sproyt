import { openPersonMenu } from "./support/person-menu";
import { destinationSurface } from "./support/destination-surface";
import { expect, test, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { openMessageMenu, openReactions, replyInThread } from "./support/conversation";
import { skipDesktopOnIphone } from "./support/variants";

const circleId = "00000000-0000-7000-8000-000000000001";
const channelId = "00000000-0000-7000-8000-000000000002";
type Role = "owner" | "moderator" | "member";
async function showNavigation(preview: Locator) {
  const back = preview.getByRole("button", { name: "Samtalar", exact: true });
  if (await back.isVisible()) await back.click();
  await expect(preview.getByRole("navigation", { name: "Samtalar", exact: true })).toBeVisible();
}
async function fixture(page: Page, initialRole: Role, messageId = "peer-message", hasThreadReplies = false) {
  let role = initialRole;
  let peerRole: Role = "member";
  let socket: WebSocketRoute;
  let kind = "public";
  const commands: any[] = [];
  const circle = { id: circleId, slug: "moderator-circle", name: "Testkrets", created_by: "owner", created_at: "2026-01-01T00:00:00Z" };
  const channels = () => ({ channels: [{ id: channelId, slug: "moderator-prat", name: "Prat", kind, circle_id: circleId, direct_user_id: null, is_direct: false, description: "", role: "member", last_read_sequence: 1, latest_sequence: 1 }] });
  const profile = (id: string, name: string) => ({ id,kind:"human",display_name:name,handle:null,external_provider:null,external_subject:null,created_at:"2026-01-01T00:00:00Z",status_text:"",status_emoji:"",status_expires_at:null });
  const emit = (type: string, payload?: unknown, request_id?: string) => socket.send(JSON.stringify({ protocol: "sproyt.chat.v1", type, ...(payload === undefined ? {} : { payload }), ...(request_id ? { request_id } : {}) }));
  await page.route(/\/api\/v1\/circles\/[^/]+\/chat-agents$/, route=>route.fulfill({json:{agents:[],worker_available:false}}));
  await page.routeWebSocket(/\/ws(?:\?|$)/, route => {
    socket = route;
    route.onMessage(data => {
      const command = JSON.parse(String(data)); commands.push(command);
      const reply = (type: string, payload?: unknown) => emit(type, payload, command.request_id);
      switch (command.type) {
        case "hello": reply("hello", { participant_id: initialRole }); break;
        case "ping": reply("pong"); break;
        case "list_users": reply("users_listed", { users: [] }); break;
        case "list_circle_users": reply("circle_users_listed", { circle_id: circleId, users: [] }); break;
        case "create_invitation": reply("invitation_created", { invitation: { target: command.payload.target, token: "moderator-circle-token", expires_at: "2027-01-01T00:00:00Z" } }); break;
        case "list_my_circles": reply("circles_listed", { circles: [[circle, role]] }); break;
        case "list_circle_members": reply("circle_members_listed",{circle_id:circleId,members:[[profile("owner","Eigaren"),"owner"],[profile("peer","Kari"),peerRole]]});break;
        case "set_circle_member_role": peerRole=command.payload.role; reply("circle_member_role_changed",{membership:{circle_id:circleId,user_id:"peer",role:peerRole,joined_at:"2026-01-01T00:00:00Z"}});emit("circles_changed");break;
        case "list_mentions": reply("mentions_listed", { mentions: [] }); break;
        case "list_tasks": reply("tasks_listed", { tasks: [] }); break;
        case "list_my_channels": reply("channels_listed",channels()); break;
        case "subscribe_channel": reply("subscription_started",{channel_id:channelId,history:[{id:messageId,channel_id:channelId,sequence:1,sender_id:"peer",sender_display_name:"Kari",body:"Melding frå Kari",sent_at:"2026-01-01T00:00:00Z"}]}); break;
        case "list_thread_summaries": reply("thread_summaries_listed",{channel_id:channelId,summaries:hasThreadReplies ? [{root_message_id:messageId,reply_count:1,unread_count:0,latest_sequence:2}] : []});break;
        case "load_thread": reply("thread_loaded", {root_message_id:messageId,messages:[
          {id:messageId,channel_id:channelId,sequence:1,sender_id:"peer",sender_display_name:"Kari",body:"Melding frå Kari",sent_at:"2026-01-01T00:00:00Z",parent_message_id:null},
          {id:"peer-reply",channel_id:channelId,sequence:2,sender_id:"peer",sender_display_name:"Kari",body:"Svar frå Kari",sent_at:"2026-01-01T00:01:00Z",parent_message_id:messageId}
        ]});break;
        case "list_channel_reactions": reply("channel_reactions_listed",{channel_id:channelId,reactions:[]});break;
        case "load_recent_messages": reply("messages_loaded",{channel_id:channelId,messages:[]});break;
      }
    });
  });
  await page.goto(`/?participant=moderators-${initialRole}&channel=${channelId}`);
  const preview=page.locator("#sproyt-react-preview");
  await expect(preview.getByRole("textbox",{name:"Skriv melding",exact:true})).toBeEnabled();
  return {preview,commands,role:(value:Role)=>{role=value;emit("circles_changed");},private:()=>{kind="private";emit("membership_joined",{membership:{channel_id:channelId,user_id:initialRole,role:"member",joined_at:"2026-01-01T00:00:00Z",last_read_sequence:1}});}};
}

for (const width of [1280,390]) {
  test(`owner appoints and removes an existing human moderator from compact people rows at ${width}px`,async({page})=>{
    skipDesktopOnIphone(width);
    await page.setViewportSize({width,height:844});
    const server=await fixture(page,"owner");
    await showNavigation(server.preview);
    await server.preview.getByRole("button",{name:"Val for Testkrets",exact:true}).click();
    const menu=server.preview.getByRole("group",{name:"Val for Testkrets",exact:true});
    // Grouped, and about half the height of a phone.
    expect((await menu.boundingBox())!.height).toBeLessThan(430);
    for(const action of await menu.getByRole("button").all()) expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await server.preview.getByRole("button",{name:"Medlemmer i Testkrets",exact:true}).click();
    const dialog=destinationSurface(server.preview, "Medlemmer i Testkrets", true);
    await expect(dialog).toContainText("Eigaren");
    await expect(dialog.getByRole("button", { name: "Vis personkort for Eigaren", exact: true })).toBeVisible();
    await expect((await openPersonMenu(dialog, "Eigaren")).getByRole("button", { name: /moderator/i })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    // The role action belongs to Kari: same row, and never left of the name's own column.
    const row=dialog.locator(".sp-person").filter({hasText:"Kari"}), role=row.getByRole("button",{name:"Val for Kari",exact:true});
    const rowBox=(await row.boundingBox())!, nameBox=(await row.locator(".sp-person-info").boundingBox())!, roleBox=(await role.boundingBox())!;
    expect(roleBox.x).toBeGreaterThanOrEqual(nameBox.x-9);
    expect(roleBox.x+roleBox.width).toBeLessThanOrEqual(rowBox.x+rowBox.width+9);
    expect(roleBox.y+roleBox.height).toBeLessThanOrEqual(rowBox.y+rowBox.height+1);
    await (await openPersonMenu(dialog, "Kari")).getByRole("button",{name:"Gjer til moderator",exact:true}).click();
    await expect(row).toContainText("Moderator");
    await expect(dialog).toContainText("Kari er moderator.");
    await (await openPersonMenu(dialog, "Kari")).getByRole("button",{name:"Fjern som moderator",exact:true}).click();
    await expect(dialog).toContainText("Kari er ikkje lenger moderator.");
    await expect(row).not.toContainText("Moderator");
    expect(server.commands.filter(command=>command.type==="set_circle_member_role").map(command=>command.payload)).toEqual([{circle_id:circleId,user_id:"peer",role:"moderator"},{circle_id:circleId,user_id:"peer",role:"member"}]);
    expect(await dialog.evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
  });

  test(`moderator has delete-only open-channel rights and loses agent UI on live demotion at ${width}px`,async({page})=>{
    skipDesktopOnIphone(width);
    await page.setViewportSize({width,height:844});
    const server=await fixture(page,"moderator");
    const message=server.preview.locator('[data-message-id="peer-message"]');
    await openMessageMenu(message);
    await expect(message.getByRole("button",{name:"Slett",exact:true})).toHaveCount(1);
    await expect(message.getByRole("button",{name:"Rediger",exact:true})).toHaveCount(0);
    server.private();
    await expect(message.getByRole("button",{name:"Slett",exact:true})).toHaveCount(0);
    await page.keyboard.press("Escape");
    await showNavigation(server.preview);
    await server.preview.getByRole("button",{name:"Val for Testkrets",exact:true}).click();
    await expect(server.preview.getByRole("button",{name:/Endre namn på/})).toHaveCount(0);
    await expect(server.preview.getByRole("button",{name:"Inviter til Testkrets",exact:true})).toBeVisible();
    await server.preview.getByRole("button",{name:"Medlemmer i Testkrets",exact:true}).click();
    const people=destinationSurface(server.preview, "Medlemmer i Testkrets", true);
    await expect(people).toContainText("Kari");
    await expect((await openPersonMenu(people, "Kari")).getByRole("button",{name:/moderator/})).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.keyboard.press("Escape");
    await expect(people).toHaveCount(0);
    await server.preview.getByRole("button",{name:"Val for Testkrets",exact:true}).click();
    await server.preview.getByRole("button",{name:"Agentar i Testkrets",exact:true}).click();
    await expect(destinationSurface(server.preview, "Agentar i Testkrets", true)).toBeVisible();
    server.role("member");
    await expect(destinationSurface(server.preview, "Agentar i Testkrets", true)).toHaveCount(0);
    const unavailable = destinationSurface(server.preview, "Ikkje tilgjengeleg", true);
    await expect(unavailable).toContainText("Du har ikkje tilgang til denne sida no.");
    await unavailable.getByRole("button", { name: "Tilbake", exact: true }).click();
    await expect(unavailable).toHaveCount(0);
    await server.preview.getByRole("button",{name:"Val for Testkrets",exact:true}).click();
    await expect(server.preview.getByRole("button",{name:"Agentar i Testkrets",exact:true})).toHaveCount(0);
    await page.keyboard.press("Escape");
    await page.reload();
    await expect(server.preview.getByRole("button", { name: "Val for Testkrets", exact: true, includeHidden: true })).toBeAttached();
    await showNavigation(server.preview);
    await server.preview.getByRole("button",{name:"Val for Testkrets",exact:true}).click();
    await expect(server.preview.getByRole("button",{name:"Agentar i Testkrets",exact:true})).toHaveCount(0);
  });
}


for (const width of [1280, 390]) test(`moderator sends scoped email invitations without owner powers at ${width}px`, async ({ page }) => {
  skipDesktopOnIphone(width);
  await page.setViewportSize({ width, height: 844 });
  const requests: { url: string; body: unknown }[] = [];
  await page.route("**/api/v1/circles/*/enrollment-invitations?*", route => {
    requests.push({ url: route.request().url(), body: route.request().postDataJSON() });
    return route.fulfill({ json: { url: "https://auth.example.org/invitation/scoped", expires_at: "2027-01-01T00:00:00Z" } });
  });
  const server = await fixture(page, "moderator");
  await showNavigation(server.preview);
  await server.preview.getByRole("button", { name: "Val for Testkrets", exact: true }).click();
  await expect(server.preview.getByRole("button", { name: /Endre namn på/ })).toHaveCount(0);
  await server.preview.getByRole("button", { name: "Inviter til Testkrets", exact: true }).click();
  const invite = destinationSurface(server.preview, "Inviter til Testkrets", true);
  await expect(invite.getByRole("heading", { name: "Inviter på e-post", exact: true })).toBeVisible();
  await invite.getByLabel("E-postadresse", { exact: true }).fill("existing@example.org");
  // Existing users do not need a new display name or account.
  await invite.getByRole("button", { name: "Send invitasjon", exact: true }).click();
  await expect(invite).toContainText("Invitasjonen er sendt på e-post.");
  await expect(invite.getByRole("textbox", { name: "Lenkja i e-posten", exact: true })).toHaveValue("https://auth.example.org/invitation/scoped");
  expect(requests).toHaveLength(1);
  expect(new URL(requests[0]!.url).pathname).toBe(`/api/v1/circles/${circleId}/enrollment-invitations`);
  expect(requests[0]!.body).toEqual({ email: "existing@example.org", display_name: null });
  expect(await invite.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await invite.getByRole("button", { name: "Lag kretslenkje", exact: true }).click();
  await expect(invite.getByRole("textbox", { name: "Invitasjonslenkje", exact: true })).toHaveValue(/invite=moderator-circle-token$/);
  expect(server.commands.filter(command => command.type === "create_invitation").map(command => command.payload)).toEqual([{ target: { type: "circle", circle_id: circleId } }]);
  await page.keyboard.press("Escape");
  server.role("member");
  await server.preview.getByRole("button", { name: "Val for Testkrets", exact: true }).click();
  await expect(server.preview.getByRole("button", { name: "Inviter til Testkrets", exact: true })).toHaveCount(0);
  await expect(server.preview.getByRole("button", { name: /Endre namn på/ })).toHaveCount(0);
  expect(server.commands.filter(command => ["rename_circle", "delete_circle", "set_circle_member_role"].includes(command.type))).toHaveLength(0);
});

for (const hasReplies of [false, true]) test(`ordinary members have useful overflow menus without mutation powers (${hasReplies ? "existing thread" : "new thread"})`, async ({ page }) => {
  await page.route(/\/work-items\/applications(?:\?|$)/, route => route.fulfill({ json: [] }));
  await page.route(/\/work-items\/source\//, route => route.fulfill({ json: [] }));
  await page.route(/\/feedback-issue(?:\/(?:intake|activation))?(?:\?|$)/, route => route.fulfill({ json: null }));
  const server = await fixture(page, "member", "peer-message", hasReplies);
  const message = server.preview.locator('[data-message-id="peer-message"]');
  await openReactions(message);
  await expect(server.preview.getByRole("dialog", { name: "Reager på meldinga", exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  const expectMenu = async (entry: Locator, threadAction?: string) => {
    await openMessageMenu(entry);
    const menu = entry.getByRole("dialog", { name: "Meldingsval", exact: true });
    await expect(menu.getByRole("button", { name: "Kopier lenkje til meldinga", exact: true })).toBeVisible();
    await expect(menu.getByRole("button", { name: "Ta vare på", exact: true })).toBeVisible();
    await expect(menu.getByRole("button", { name: "Rediger", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("button", { name: "Slett", exact: true })).toHaveCount(0);
    await expect(menu.getByRole("button", { name: "Arbeidssaker", exact: true })).toHaveCount(0);
    const buttons = menu.locator(".sp-message-menu-dialog").getByRole("button");
    await expect(buttons).toHaveCount(threadAction ? 3 : 2);
    if (threadAction) await expect(menu.getByRole("button", { name: threadAction, exact: true })).toBeVisible();
    else {
      await expect(menu.getByRole("button", { name: "Start tråd", exact: true })).toHaveCount(0);
      await expect(menu.getByRole("button", { name: "Svar i tråd", exact: true })).toHaveCount(0);
    }
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  };
  await expectMenu(message, hasReplies ? "Svar i tråd" : "Start tråd");
  await replyInThread(message);
  const parent = server.preview.locator(".sp-thread-parent");
  await expect(parent).toBeVisible();
  await expectMenu(parent);
  // Escape can also close the thread pane after dismissing the parent's menu.
  if (!await parent.isVisible()) await replyInThread(message);
  const reply = server.preview.locator('[data-message-id="peer-reply"]');
  await expect(reply).toBeVisible();
  await expectMenu(reply);
});

test("a read-only message with a registered case keeps its meaningful menu after process is disabled", async ({ page }) => {
  const source = "00000000-0000-7000-8000-000000000272";
  await page.route(/\/work-items\/applications(?:\?|$)/, route => route.fulfill({ json: [] }));
  await page.route(/\/work-items\/source\//, route => route.fulfill({ json: [{
    id: "00000000-0000-7000-8000-000000000273", source_message_id: source,
    revision: 1, title: "Eksisterande sak", description: "Informasjon frå Kari",
    application_name: "Sprøyt", status: "reviewing", can_supplement: false, supplements: []
  }] }));
  const server = await fixture(page, "member", source);
  const message = server.preview.locator(`[data-message-id="${source}"]`);
  await openMessageMenu(message);
  const menu = message.getByRole("dialog", { name: "Meldingsval", exact: true });
  await expect(menu.getByRole("button", { name: "Rediger", exact: true })).toHaveCount(0);
  await expect(menu.getByRole("button", { name: "Slett", exact: true })).toHaveCount(0);
  await menu.getByRole("button", { name: "Arbeidssaker", exact: true }).click();
  await expect(server.preview.getByRole("dialog", { name: "Arbeidssaker", exact: true })).toContainText("Eksisterande sak");
});
