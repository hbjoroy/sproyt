import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { HttpClient } from "../src/api";
import { CircleEmojiStore, everywhere, emojiName, tidyEmojiName, validEmojiName, type CircleEmoji } from "../src/circle-emojis";
import { findEmoji } from "../src/emoji-completion";
import { findSymbol, traceEmoji, type Pixels } from "../src/emoji-trace";
import { PersonalEmoji } from "../src/personal-emoji";
import { CircleEmojiProvider, drawnEmoji, usableEmoji } from "../src/ui/react/circle-emoji";
import { MarkdownContent } from "../src/ui/react/markdown-content";

const row = (name: string, words = "", shared = false) => ({ shared, own: true, id: `id-${name}`, name, words, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>`, created_by: "kari", created_by_name: "Kari", created_at: "2026-12-29T12:00:00Z" });
function setup(first = [row("turlaget", "fjell tur")]) {
  const state = { rows: first, owner: "kari" as string | null, now: 1_000_000, calls: [] as string[], fail: false };
  const http = new HttpClient({ fetch: async (input, init) => {
    state.calls.push(`${init?.method ?? "GET"} ${String(input)}`);
    if (state.fail) return new Response("nede", { status: 503 });
    if (init?.method === "POST") { const sent = JSON.parse(String(init.body)), made = row(sent.name, "", sent.shared); state.rows = [...state.rows, made]; return Response.json(made, { status: 201 }); }
    if (init?.method === "PATCH") {
      const { shared } = JSON.parse(String(init.body)); state.rows = state.rows.map(item => String(input).endsWith(item.id) ? { ...item, shared } : item);
      return Response.json(state.rows.find(item => String(input).endsWith(item.id)));
    }
    if (String(input) === "/api/v1/emojis") return Response.json({ emojis: state.rows.filter(item => item.shared).map(item => ({ ...item, own: false, created_by: null, created_by_name: null })), assistant: false });
    if (init?.method === "DELETE") { state.rows = state.rows.filter(item => !String(input).endsWith(item.id)); return new Response(null, { status: 204 }); }
    return Response.json({ emojis: state.rows, assistant: true });
  } });
  return { state, store: new CircleEmojiStore(http, () => state.owner, () => 1, () => state.now) };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

test("a circle's emojis are fetched at most once a minute, and once more for a new name", async () => {
  const { state, store } = setup();
  let told = 0; const stop = store.subscribe(() => told++);
  assert.equal(store.get("krins").ready, false);
  await store.refresh("krins"); await store.refresh("krins");
  assert.equal(state.calls.length, 1);
  assert.equal(store.get("krins"), store.get("krins"), "a snapshot must be stable for React");
  assert.deepEqual(store.get("krins").emojis.map(item => item.name), ["turlaget"]);
  assert.ok(store.get("krins").emojis[0]!.image.startsWith("data:image/svg+xml"));

  state.rows = [...state.rows, row("ny")];
  store.miss("krins", "ny"); await settle();
  assert.deepEqual(store.get("krins").emojis.map(item => item.name), ["ny", "turlaget"]);
  store.miss("krins", "finst-ikkje"); await settle(); store.miss("krins", "finst-ikkje"); await settle();
  assert.equal(state.calls.length, 3, "an unknown word in a message must not keep asking");
  assert.equal(told, 3); stop();
  await store.remove("krins", "id-ny");
  assert.deepEqual(store.get("krins").emojis.map(item => item.name), ["turlaget"]); assert.equal(told, 3);
});

test("a failed fetch keeps what is known, and another account starts empty", async () => {
  const { state, store } = setup();
  await store.refresh("krins"); state.fail = true; await store.refresh("krins", true);
  assert.equal(store.get("krins").emojis.length, 1); assert.match(store.get("krins").error, /Kunne ikkje/u);
  state.owner = "ola";
  assert.equal(store.get("krins").emojis.length, 0); assert.equal(store.get("krins").ready, false);
  state.owner = null; await assert.rejects(store.create("krins", "x1", "", "<svg/>", false), /Logg inn/u);
});

test("a shared emoji reaches Felles and direct messages at once, and leaves again", async () => {
  const { state, store } = setup(), names = () => store.get(everywhere).emojis.map(item => item.name);
  await store.refresh("krins"); await store.refresh(everywhere);
  assert.deepEqual(names(), []); assert.equal(state.calls.at(-1), "GET /api/v1/emojis");
  // Someone wrote the name in Felles before it could be seen there.
  store.miss(everywhere, "fisk"); await settle();
  const made = await store.create("krins", "fisk", "", "<svg/>", true);
  assert.equal(made.shared, true);
  await store.refresh(everywhere);
  assert.deepEqual(names(), ["fisk"], "the minute between fetches does not hold it back");
  assert.deepEqual(store.get(everywhere).emojis.map(item => [item.own, item.createdBy, item.createdByName]), [[false, null, null]]);
  await store.share("krins", made.id, false);
  assert.equal(state.calls.at(-1), `PATCH /api/v1/circles/krins/emojis/${made.id}`);
  assert.deepEqual(store.get("krins").emojis.map(item => [item.name, item.shared]), [["fisk", false], ["turlaget", false]]);
  await store.refresh(everywhere); assert.deepEqual(names(), []);
  store.miss(everywhere, "fisk"); const calls = state.calls.length; await settle();
  assert.equal(state.calls.length, calls + 1, "an earlier miss is asked about again after a change");
});

test("an older server's emojis count as the circle's own", async () => {
  const old = Object.fromEntries(Object.entries(row("turlaget")).filter(([key]) => key !== "own" && key !== "shared")) as ReturnType<typeof row>;
  const { store } = setup([old]); await store.refresh("krins");
  assert.deepEqual(store.get("krins").emojis.map(item => [item.own, item.shared]), [[true, false]]);
});

test("names follow the server's rule and are tidied while typing", () => {
  assert.equal(tidyEmojiName("Fjell Laget 2"), "fjell-laget-2");
  assert.equal(tidyEmojiName(" 2025_Bølgja!"), "bølgja-");
  assert.equal(tidyEmojiName("A".repeat(40)).length, 24);
  for (const name of ["tur", "bølgje_2", "a-b"]) assert.ok(validEmojiName(name), name);
  for (const name of ["t", "Tur", "2tur", "tur laget", ":tur:", "æ".repeat(16)]) assert.ok(!validEmojiName(name), name);
  assert.equal(emojiName(":tur:"), "tur");
  for (const text of ["tur", ":tur", "👍", ":10:", ":a:", ":tur::tur:"]) assert.equal(emojiName(text), undefined, text);
});

const drawn = [{ ...row("turlaget", "fjell tur"), image: "data:x", createdBy: null, createdByName: null, createdAt: "" }].map(item => drawnEmoji(item as CircleEmoji));
test("the circle's own emojis are found by name and by word, and come first among equals", () => {
  assert.deepEqual([drawn[0]!.emoji, drawn[0]!.label], [":turlaget:", "Turlaget"]);
  assert.equal(findEmoji("turl", undefined, drawn)[0]?.emoji, ":turlaget:");
  assert.ok(findEmoji("fjell", undefined, drawn).some(item => item.emoji === ":turlaget:"));
  assert.ok(!findEmoji("turl").some(item => item.emoji === ":turlaget:"));
});

test("a favourite from another circle lends its place without losing it", () => {
  const uses = [[":turlaget:", 9], ["🧀", 5], ["🍕", 4], ["🌮", 3]] as const;
  Object.assign(globalThis, { localStorage: { getItem: () => JSON.stringify({ uses: uses.map(([emoji, points]) => ({ emoji, points: points * 1000, usedAt: 0 })) }), setItem() {} } });
  try {
    const memory = new PersonalEmoji({} as HttpClient, {} as never, () => "kari", () => 0);
    const here = usableEmoji({ set: { circleId: "krins", ready: true, error: "", assistant: false, emojis: [{ name: "turlaget" } as CircleEmoji] } } as never), there = usableEmoji(undefined);
    assert.deepEqual(memory.own(here), [":turlaget:", "🧀", "🍕"]);
    assert.deepEqual(memory.own(there), ["🌮", "🧀", "🍕"], "the others must not move");
    assert.deepEqual(memory.own(here), [":turlaget:", "🧀", "🍕"]);
    assert.ok(!memory.mostUsed(24, there).includes(":turlaget:")); assert.equal(memory.mostUsed(24, here)[0], ":turlaget:");
  } finally { Reflect.deleteProperty(globalThis, "localStorage"); }
});

test("a message shows the circle's emoji small, and leaves everything else as written", async () => {
  const { store } = setup(); await store.refresh("krins");
  const show = (source: string) => renderToStaticMarkup(<CircleEmojiProvider store={store} circleId="krins" create={() => {}}><MarkdownContent source={source} /></CircleEmojiProvider>);
  const image = /<img class="sp-emoji-image" src="data:image\/svg\+xml[^"]*" width="20" height="20" alt=":turlaget:" title=":turlaget:"/gu;
  assert.equal([...show("Hei :turlaget: og **:turlaget:**, (:turlaget:)!").matchAll(image)].length, 3);
  assert.equal(show("Hei :ukjend: klokka 10:30:45"), "<div><p>Hei :ukjend: klokka 10:30:45</p></div>");
  for (const source of ["`:turlaget:`", "```\n:turlaget:\n```", "\\:turlaget:", "https://x.no/:turlaget:/a", "a:turlaget:b", "[:turlaget:](https://x.no)"]) assert.ok(!show(source).includes("<img"), source);
  const mixed = show("\\:turlaget: men :turlaget:"); assert.equal([...mixed.matchAll(image)].length, 1); assert.ok(mixed.includes("<p>:turlaget: men <img"), mixed);
  assert.equal(renderToStaticMarkup(<MarkdownContent source=":turlaget:" />), "<div><p>:turlaget:</p></div>", "no circle, no picture");
});

/** Draws with a function instead of a canvas, which Node does not have. */
function picture(width: number, height: number, at: (x: number, y: number) => readonly number[] | null): Pixels {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) data.set([...(at(x, y) ?? [255, 255, 255]), 255], (y * width + x) * 4);
  return { width, height, data };
}
const disc = (x: number, y: number, cx: number, cy: number, r: number) => (x - cx) ** 2 + (y - cy) ** 2 < r * r;
const fills = (svg: string) => [...svg.matchAll(/fill="(#[0-9a-f]{6})"/gu)].map(match => match[1]!);

test("a logo becomes flat shapes in its own colours, centred in 64 units", () => {
  const made = traceEmoji(picture(200, 200, (x, y) => disc(x, y, 100, 100, 40) ? [240, 200, 40] : disc(x, y, 100, 100, 80) ? [30, 110, 200] : null))!;
  assert.equal(made.colours, 2); assert.equal(made.rim, false); assert.equal(made.rough, false);
  assert.match(made.svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*viewBox="0 0 64 64"/u);
  assert.ok(made.svg.length < 2500, `${made.svg.length} bytes for two circles`);
  assert.deepEqual(fills(made.svg).length, 2);
  const [blue, yellow] = fills(made.svg).map(hex => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16)));
  assert.ok(blue![2]! > 180 && blue![0]! < 60, "the largest shape comes first"); assert.ok(yellow![0]! > 220 && yellow![2]! < 70);
  assert.equal(traceEmoji(picture(200, 200, (x, y) => disc(x, y, 100, 100, 40) ? [240, 200, 40] : disc(x, y, 100, 100, 80) ? [30, 110, 200] : null), { colours: 1 })!.colours, 1);
});

test("a logo that would vanish on light or dark gets a rim, and only when it needs one", () => {
  const ring = (colour: readonly number[], ground: readonly number[]) => picture(120, 120, (x, y) => disc(x, y, 60, 60, 45) ? colour : ground);
  assert.equal(traceEmoji(ring([20, 20, 24], [255, 255, 255]))!.rim, true);
  assert.equal(traceEmoji(ring([255, 255, 255], [40, 90, 160]))!.rim, true);
  assert.equal(traceEmoji(ring([215, 60, 50], [255, 255, 255]))!.rim, false);
  assert.equal(traceEmoji(ring([20, 20, 24], [255, 255, 255]), { rim: false })!.rim, false);
  assert.equal(traceEmoji(picture(80, 80, () => null)), null, "an empty picture has nothing to draw");
});

test("the symbol is found beside a name, but a sun over a mountain belongs to the motif", () => {
  const letters = (x: number, y: number) => x > 110 && x < 290 && y > 45 && y < 75 && x % 20 < 12;
  const found = findSymbol(picture(300, 120, (x, y) => disc(x, y, 50, 60, 40) || letters(x, y) ? [20, 120, 90] : null))!;
  assert.ok(Math.abs(found.left - 10) < 4 && Math.abs(found.width - 80) < 6 && Math.abs(found.height - 80) < 6, JSON.stringify(found));
  assert.equal(findSymbol(picture(200, 200, (x, y) => disc(x, y, 100, 30, 22) ? [250, 200, 40] : y > 80 && y < 180 && Math.abs(x - 100) < (y - 70) ? [40, 130, 60] : null)), undefined);
});
