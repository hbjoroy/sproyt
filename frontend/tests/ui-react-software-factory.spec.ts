import { expect, test } from "@playwright/test";
import { createChannelViaUi } from "./support/channel-setup";

const link = "00000000-0000-4000-8000-000000000001";
const first = "00000000-0000-4000-8000-000000000002";
const second = "00000000-0000-4000-8000-000000000003";
const message = "00000000-0000-4000-8000-000000000004";
const instance = "00000000-0000-4000-8000-000000000005";

for (const theme of ["light", "dark"] as const) test(`factory ${theme} mobile: lost reply, reload and a fresh loop activation`, async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: theme });
  let channel = "";
  let round = 1;
  let committed = false;
  let denyRetry = true;
  let accepted: Record<string, unknown> | null = null;
  const posts: string[] = [];
  const task = (id: string) => ({ id, message_id: message, process_link_id: link, instance_id: instance,
    title: id === first ? "Mi oppgåve: Meldingsprøve" : "Mi oppgåve: Prøv rettinga",
    instructions: "Send ei melding til ein annan brukar.", criteria: ["Begge kan lese meldinga"],
    status: id === first && committed ? "completed" : "pending", process_status: "waiting",
    can_complete: !(id === first && committed), accepted_result: id === first && committed ? accepted : null });
  await page.route(/\/api\/v1\/me\/process-tasks\?/, route => route.fulfill({ json: { tasks: [], next_cursor: null } }));
  await page.route(/\/api\/v1\/channels\/[^/]+\/processes\?/, route => route.fulfill({ json: { processes: [], next_cursor: null } }));
  await page.route(/\/api\/v1\/me\/factory-tasks\?/, async route => {
    channel = new URL(route.request().url()).searchParams.get("channel_id") ?? channel;
    expect(await route.request().headerValue("x-sproyt-account")).toMatch(/^[0-9a-f-]{36}$/);
    await route.fulfill({ json: { tasks: committed && round === 1 ? [] : [{ kind: "factory", channel_id: channel, channel_name: "Programvarefabrikk", circle_id: null, circle_name: "Rocket-admins", task: task(round === 1 ? first : second) }], next_cursor: null } });
  });
  await page.route(/\/api\/v1\/software-factory\/cases\//, async route => {
    const request = route.request();
    const id = request.url().includes(second) ? second : first;
    if (request.method() === "POST") {
      posts.push(request.postData()!);
      const body = request.postDataJSON();
      accepted = body.result;
      if (!committed) { committed = true; return route.abort("failed"); }
      if (denyRetry) return route.fulfill({ status: 503 });
      round = 2;
    }
    await route.fulfill({ json: task(id) });
  });
  await page.goto(`/?participant=factory-${theme}&ui=react`);
  const app = page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox", { name: "Skriv melding" })).toBeEnabled({ timeout: 15_000 });
  await createChannelViaUi(page, `Fabrikk-${theme}-${Date.now()}`);
  await app.getByRole("tab", { name: "Arbeid", exact: true }).click();
  const mine = app.getByRole("region", { name: "Mine oppgåver", exact: true });
  let row = mine.locator("details").filter({ hasText: "Mi oppgåve: Meldingsprøve" });
  await row.locator("summary").click();
  await row.getByRole("textbox", { name: "Svaret ditt" }).fill("Prøvd med ein annan brukar. Begge ser meldinga.");
  await row.getByRole("button", { name: "Send svaret mitt", exact: true }).click();
  await expect(row).toContainText("Svaret er ikkje stadfesta");
  await expect(row.getByRole("textbox", { name: "Svaret ditt" })).toBeDisabled();
  await row.getByRole("button", { name: "Avklar lagra svar" }).click();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toBe(posts[0]);
  await page.reload();
  await app.getByRole("tab", { name: "Arbeid", exact: true }).click();
  await expect(mine).toContainText("Det lagra svaret er stadfesta.");
  // A matching authoritative result on reload clears only the old activation.
  const stored = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("sproyt:factory:completion:")));
  expect(stored).toHaveLength(0);
  round = 2; denyRetry = false;
  await mine.getByRole("button", { name: "Oppdater fabrikkoppgåver" }).click();
  row = mine.locator("details").filter({ hasText: "Mi oppgåve: Prøv rettinga" });
  await row.locator("summary").focus(); await page.keyboard.press("Enter");
  await expect(row.getByRole("textbox", { name: "Svaret ditt" })).toBeEmpty();
  await expect(row.getByRole("combobox", { name: "Resultat" })).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `test-results/factory-${theme}-mobile.png`, fullPage: true });
});

for (const difference of ["answer", "outcome"] as const) test(`factory recovery shows a conflict for a different accepted ${difference}`, async ({ page }) => {
  let owner="";
  const local={outcome:"done",answer:"Mitt svar"};
  const registered={outcome:difference==="outcome"?"needs-more-work":"done",answer:difference==="answer"?"Eit anna svar":"Mitt svar"};
  await page.route(/\/api\/v1\/me\/process-tasks\?/,route=>route.fulfill({json:{tasks:[],next_cursor:null}}));
  await page.route(/\/api\/v1\/me\/factory-tasks\?/,async route=>{
    owner=(await route.request().headerValue("x-sproyt-account"))!;
    return route.fulfill({json:{tasks:[],next_cursor:null}});
  });
  await page.route(/\/api\/v1\/software-factory\/cases\//,route=>route.fulfill({json:{id:first,message_id:message,process_link_id:link,instance_id:instance,title:"Mi oppgåve: Konflikt",instructions:"Prøv funksjonen",criteria:["Prøvd"],status:"completed",process_status:"waiting",can_complete:false,accepted_result:registered}}));
  await page.goto(`/?participant=factory-conflict-${difference}&ui=react`);
  const app=page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox",{name:"Skriv melding"})).toBeEnabled();
  await app.getByRole("button",{name:"Området mitt",exact:true}).click();
  await app.getByRole("tab",{name:"Mine oppgåver",exact:true}).click();
  await expect.poll(()=>owner).toMatch(/^[0-9a-f-]{36}$/);
  const key=`sproyt:factory:completion:${owner}:${link}:${first}`;
  await page.evaluate(({key,local,first})=>localStorage.setItem(key,JSON.stringify({request_id:first,result:local})),{key,local,first});
  await app.getByRole("button",{name:"Oppdater fabrikkoppgåver"}).click();
  const recovery=app.locator("details").filter({hasText:"Avklar lagra svar:"});
  await recovery.locator("summary").click();
  await expect(recovery).toContainText("Ditt lagra svar er ikkje stadfesta");
  await expect(recovery).toContainText(registered.answer);
  await expect(recovery.getByText("Svaret er stadfesta. Agentarbeidet tek over.",{exact:true})).toHaveCount(0);
  expect(await page.evaluate(key=>localStorage.getItem(key),key)).not.toBeNull();
});

for (const failure of ["storage-full", "multibyte"] as const) test(`factory ${failure} sends nothing and retains the draft`,async({page})=>{
  let posts=0;
  await page.route(/\/api\/v1\/me\/process-tasks\?/,route=>route.fulfill({json:{tasks:[],next_cursor:null}}));
  await page.route(/\/api\/v1\/channels\/[^/]+\/processes\?/,route=>route.fulfill({json:{processes:[],next_cursor:null}}));
  await page.route(/\/api\/v1\/me\/factory-tasks\?/,route=>{
    const channel=new URL(route.request().url()).searchParams.get("channel_id");
    return route.fulfill({json:{next_cursor:null,tasks:[{kind:"factory",channel_id:channel,channel_name:"Programvarefabrikk",circle_id:null,circle_name:null,task:{id:first,message_id:message,process_link_id:link,instance_id:instance,title:"Mi oppgåve: Lagring",instructions:"Prøv funksjonen",criteria:["Prøvd"],status:"pending",process_status:"waiting",can_complete:true,accepted_result:null}}]}});
  });
  await page.route(/\/api\/v1\/software-factory\/cases\//,route=>{posts++;return route.fulfill({status:500});});
  await page.goto(`/?participant=factory-${failure}&ui=react`);
  const app=page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox",{name:"Skriv melding"})).toBeEnabled();
  await createChannelViaUi(page,`Lagring-${failure}-${Date.now()}`);
  await app.getByRole("tab",{name:"Arbeid",exact:true}).click();
  const row=app.locator("details").filter({hasText:"Mi oppgåve: Lagring"});
  await row.locator("summary").click();
  const draft=failure==="multibyte"?"æ".repeat(4097):"Svar som må bevarast";
  await row.getByRole("textbox",{name:"Svaret ditt"}).fill(draft);
  if(failure==="storage-full") await page.evaluate(()=>{
    const original=Storage.prototype.setItem;
    Storage.prototype.setItem=function(key,value){if(key.startsWith("sproyt:factory:completion:"))throw new Error("quota");original.call(this,key,value);};
  });
  await row.getByRole("button",{name:"Send svaret mitt",exact:true}).click();
  await expect(row).toContainText("Ingen nye svar vart sende");
  await expect(row.getByRole("textbox",{name:"Svaret ditt"})).toHaveValue(draft);
  await expect(row.getByRole("textbox",{name:"Svaret ditt"})).toBeEnabled();
  expect(posts).toBe(0);
  await expect(row.getByText("Svaret er ikkje stadfesta",{exact:false})).toHaveCount(0);
});

test("factory pagination keeps one form for a journalled activation on an earlier page",async({page})=>{
  let channel="";let seeded=false;
  const task=(id:string)=>({id,message_id:message,process_link_id:link,instance_id:instance,title:id===first?"Mi oppgåve: Første":"Mi oppgåve: Andre",instructions:"Prøv funksjonen",criteria:["Prøvd"],status:"pending",process_status:"waiting",can_complete:true,accepted_result:null});
  await page.route(/\/api\/v1\/me\/process-tasks\?/,route=>route.fulfill({json:{tasks:[],next_cursor:null}}));
  await page.route(/\/api\/v1\/me\/factory-tasks\?/,async route=>{
    if(!seeded){
      seeded=true;
      const owner=(await route.request().headerValue("x-sproyt-account"))!;
      await page.evaluate(({owner,link,first})=>localStorage.setItem(`sproyt:factory:completion:${owner}:${link}:${first}`,JSON.stringify({request_id:first,result:{outcome:"done",answer:"Lagra prøvesvar"}})),{owner,link,first});
    }
    const after=new URL(route.request().url()).searchParams.has("cursor");
    return route.fulfill({json:{tasks:[{kind:"factory",channel_id:channel,channel_name:"Programvarefabrikk",circle_id:null,circle_name:null,task:task(after?second:first)}],next_cursor:after?null:`${link}:${first}`}});
  });
  await page.route(/\/api\/v1\/software-factory\/cases\//,route=>route.fulfill({json:task(first)}));
  await page.goto("/?participant=factory-paging&ui=react");
  const app=page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox",{name:"Skriv melding"})).toBeEnabled();
  channel=await createChannelViaUi(page,`Fabrikk-sider-${Date.now()}`);
  await app.getByRole("button",{name:"Området mitt",exact:true}).click();
  await app.getByRole("tab",{name:"Mine oppgåver",exact:true}).click();
  await app.getByRole("button",{name:"Vis fleire fabrikkoppgåver"}).click();
  await expect(app.locator(".sp-factory-inbox details")).toHaveCount(2);
  const row=app.locator("details").filter({hasText:"Mi oppgåve: Første"});
  await expect(row).toHaveCount(1);
  await row.locator("summary").click();
  await expect(row.getByRole("textbox",{name:"Svaret ditt"})).toHaveValue("Lagra prøvesvar");
  await expect(row.getByRole("textbox",{name:"Svaret ditt"})).toBeDisabled();
});

test("a factory page with no tasks and a continuation never claims the inbox is empty",async({page})=>{
  await page.route(/\/api\/v1\/me\/process-tasks\?/,route=>route.fulfill({json:{tasks:[],next_cursor:null}}));
  await page.route(/\/api\/v1\/channels\/[^/]+\/processes\?/,route=>route.fulfill({json:{processes:[],next_cursor:null}}));
  await page.route(/\/api\/v1\/me\/factory-tasks\?/,route=>route.fulfill({json:{tasks:[],next_cursor:`${link}:${first}`}}));
  await page.goto("/?participant=factory-empty-continuation&ui=react");
  const app=page.locator("#sproyt-react-preview");
  await expect(app.getByRole("textbox",{name:"Skriv melding"})).toBeEnabled();
  await app.getByRole("tab",{name:"Arbeid",exact:true}).click();
  await expect(app.getByRole("button",{name:"Vis fleire fabrikkoppgåver"})).toBeEnabled();
  await expect(app.getByText("Du har ingen opne oppgåver i denne kanalen.",{exact:true})).toHaveCount(0);
  await expect(app.getByText("Ingen opne fabrikkoppgåver.",{exact:true})).toHaveCount(0);
});
