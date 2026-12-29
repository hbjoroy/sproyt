import { expect, test } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const fixture = `
import { createRoot } from "react-dom/client";
import { PreviewCommunity } from "./ui/react/preview-community";
import { ViewHistory } from "./view-history";
const root = createRoot(document.getElementById("fixture"));
let owner = "owner", pending = [], writes = 0;
const channel = {id:"00000000-0000-4000-8000-000000000222", circle_id:"circle", name:"Programvarefabrikk", role:"member", kind:"private", description:"", is_direct:false};
const host = { selfId:()=>owner, members:async()=>[], circleMembers:async()=>[], users:async()=>[],
 factoryConnection:()=>new Promise(resolve=>pending.push(resolve)), connectFactory:async()=>{writes++;} };
window.setupHarness = {
 render(account="owner", role="owner", id=channel.id) { owner=account;
   root.render(<PreviewCommunity host={host} destination={{kind:"channel",channelId:id}} snapshot={{channels:[{...channel,id}],circles:[{id:"circle",name:"Rocket-admins",role}]}} onClose={()=>{}} onNavigate={()=>{}}/>); },
 resolve(index,value) {pending[index](value);}, pending:()=>pending.length, writes:()=>writes,
 navigate() { const h=new ViewHistory({history:window.history,href:()=>location.href,storage:sessionStorage});h.bindOwner(owner);h.navigate({kind:"management",page:{kind:"community",destination:{kind:"channel",channelId:channel.id}}}); }
};`;

for (const width of [390,1280]) test(`normal owner setup survives canonical navigation at ${width}px and stays scoped`, async ({page})=>{
 await page.setViewportSize({width,height:900});
 const errors:string[]=[];page.on("pageerror",e=>errors.push(e.message));
 const result=await build({stdin:{contents:fixture,resolveDir:fileURLToPath(new URL("../src",import.meta.url)),loader:"tsx"},bundle:true,write:false,format:"iife",platform:"browser",jsx:"automatic",loader:{".css":"text"}});
 await page.route("**/__factory-setup-fixture?*", route=>route.fulfill({contentType:"text/html",body:'<div id="fixture"></div>'}));
 await page.goto("/__factory-setup-fixture?factory_setup=00000000-0000-4000-8000-000000000222");
 await page.addScriptTag({content:result.outputFiles[0]!.text});
 const run=async(code:string)=>page.evaluate(code);
 await run('setupHarness.navigate();setupHarness.render()');
 await expect.poll(()=>page.evaluate(()=>new URL(location.href).searchParams.has("factory_setup"))).toBe(false);
 await expect.poll(()=>run('setupHarness.pending()')).toBe(1);
 await run('setupHarness.resolve(0,{connected:false,setup_allowed:true})');
 await page.locator("summary",{hasText:"Avansert"}).click();
 const action=page.getByRole("button",{name:/Kople Programvarefabrikken/});await expect(action).toBeVisible();
 expect(await run('setupHarness.writes()')).toBe(0);await action.click();
 await expect(page.getByText("Programvarefabrikken er kopla til kanalen.")).toBeVisible();
 expect(await run('setupHarness.writes()')).toBe(1);
 await run('setupHarness.render("other","owner","other-channel")');await expect(action).toHaveCount(0);
 await expect.poll(()=>run('setupHarness.pending()')).toBe(2);
 await run('setupHarness.render("third","owner","third-channel")');
 await expect.poll(()=>run('setupHarness.pending()')).toBe(3);
 await run('setupHarness.resolve(1,{connected:false,setup_allowed:true})');await expect(action).toHaveCount(0);
 await run('setupHarness.resolve(2,{connected:false,setup_allowed:false})');await expect(action).toHaveCount(0);
 await run('setupHarness.render("third","member","third-channel")');await expect(action).toHaveCount(0);
 expect(await run('setupHarness.pending()')).toBe(3);expect(errors).toEqual([]);
});
