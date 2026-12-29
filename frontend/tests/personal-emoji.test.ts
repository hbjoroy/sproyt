import assert from "node:assert/strict";
import test from "node:test";
import { HttpClient } from "../src/api";
import { emojiGroups, emojiLabel, searchEmoji } from "../src/emoji-catalog";
import { PersonalEmoji, steadyEmoji } from "../src/personal-emoji";
import { SavedEmojiApi } from "../src/saved-emojis";

const day = 86_400_000;
type Server = { uses: { emoji: string; points: number; used_at: string }[]; pins: string[]; down: boolean; posts: string[] };

/** One account on one server, seen from any number of browsers. */
function browser(server: Server, clock: { now: number }, storage = new Map<string, string>(), owner: { id: string | null } = { id: "A" }) {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value) } });
  const http = new HttpClient({ fetch: async (url, init) => {
    if (server.down) throw new TypeError("offline");
    const emoji = init?.body ? JSON.parse(String(init.body)).emoji as string : "";
    if (String(url).includes("/me/emojis")) {
      if (init?.method === "POST") server.pins.push(emoji);
      if (init?.method === "DELETE") server.pins = server.pins.filter(item => item !== emoji);
      return init?.method ? new Response(null, { status: 204 }) : Response.json(server.pins);
    }
    if (init?.method === "POST") {
      server.posts.push(emoji);
      const before = server.uses.find(item => item.emoji === emoji);
      const kept = before ? before.points * 2 ** (-(clock.now - Date.parse(before.used_at)) / (14 * day)) : 0;
      server.uses = [{ emoji, points: Math.round(kept + 1000), used_at: new Date(clock.now).toISOString() }, ...server.uses.filter(item => item !== before)];
    }
    return Response.json(server.uses);
  } });
  return new PersonalEmoji(http, new SavedEmojiApi(http), () => owner.id, () => clock.now);
}
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
const empty = (): Server => ({ uses: [], pins: [], down: false, posts: [] });

test("one use is enough to be among one's own, and a favourite keeps its place", async () => {
  const server = empty(), clock = { now: 100 * day }, memory = browser(server, clock);
  assert.deepEqual(memory.own(), ["🎉", "😮", "🙏"]);
  memory.remember("🐙");
  assert.deepEqual(memory.own(), ["🎉", "😮", "🐙"]);
  memory.remember("🎉"); memory.remember("🦀");
  assert.deepEqual(memory.own(), ["🎉", "🦀", "🐙"]);
  // Using one of them a lot changes nothing: the places are already learned.
  for (let count = 0; count < 9; count++) memory.remember("🐙");
  assert.deepEqual(memory.own(), ["🎉", "🦀", "🐙"]);
  // An equal does not push anyone out. A clear lead does, and only the weakest moves.
  memory.remember("🌊");
  assert.deepEqual(memory.own(), ["🎉", "🦀", "🐙"]);
  memory.remember("🎉"); memory.remember("🌊");
  assert.deepEqual(memory.own(), ["🎉", "🌊", "🐙"]);
  // The four fixed ones count as used, but never take a second place in the row.
  for (let count = 0; count < 5; count++) memory.remember(steadyEmoji[2]);
  assert.deepEqual(memory.own(), ["🎉", "🌊", "🐙"]);
  assert.deepEqual(memory.mostUsed(3), ["🐙", "🔥", "🌊"]);
  // Old habits fade.
  clock.now += 60 * day;
  memory.remember("🦔"); memory.remember("🦔");
  assert.ok(memory.own().includes("🦔"));
  await settle();
  assert.equal(server.posts.length, 22);
});

test("another device knows the account's favourites, and the last answer wins", async () => {
  const server = empty(), clock = { now: 100 * day };
  const phone = browser(server, clock);
  phone.remember("🐙"); phone.remember("🐙"); await settle();
  const storage = new Map<string, string>(), computer = browser(server, clock, storage);
  computer.refresh(); await settle();
  assert.equal(computer.own()[0], "🐙");
  // The next visit starts from what this browser already knew, before any answer.
  server.down = true;
  const reloaded = browser(server, clock, storage);
  assert.equal(reloaded.own()[0], "🐙");
  reloaded.remember("🦀"); await settle();
  assert.ok(reloaded.own().includes("🦀"));
});

test("pinned emojis come first among one's own and another account sees none of it", async () => {
  const server = empty(), clock = { now: 100 * day }, storage = new Map<string, string>(), owner: { id: string | null } = { id: "A" };
  server.pins = ["🛶", "👍"];
  const memory = browser(server, clock, storage, owner);
  memory.refresh(); await settle();
  for (const emoji of ["🐙", "🐙", "🦀", "🦀", "🌊", "🌊"]) memory.remember(emoji);
  assert.equal(memory.own().includes("🛶"), true);
  assert.equal(memory.own().includes("👍"), false);
  assert.equal(memory.mostUsed(1)[0], "🛶");
  await memory.togglePin("🍻"); await memory.togglePin("🛶");
  assert.deepEqual(server.pins, ["👍", "🍻"]);
  assert.ok(memory.own().includes("🍻") && !memory.own().includes("🛶"));
  // A released emoji that was never used gives its place back at once.
  await memory.togglePin("🍻");
  assert.ok(!memory.own().includes("🍻"));
  server.down = true;
  await assert.rejects(memory.togglePin("🦔"));
  assert.ok(!memory.pins().includes("🦔"));
  owner.id = "B";
  assert.deepEqual(memory.own(), ["🎉", "😮", "🙏"]);
  owner.id = null;
  assert.deepEqual(memory.own(), ["🎉", "😮", "🙏"]);
  assert.equal([...storage.keys()].every(key => /^sproyt\.account\.v1\.[^.]+\.emoji$/.test(key)), true);
});

test("the search understands everyday Norwegian words and puts the exact one first", () => {
  const first = (query: string) => searchEmoji(query)[0]?.emoji;
  const wanted: Record<string, string> = { hund: "🐕", regn: "🌧️", pizza: "🍕", fjell: "⛰️", "skål": "🍻", bursdag: "🎂", flamme: "🔥", takk: "🙏", noreg: "🇳🇴", hjarte: "❤️",
    ":rocket:": "🚀", "+1": "👍", thumbsup: "👍", "raudt hjarte": "❤️", ski: "🎿", vaffel: "🧇" };
  for (const [query, emoji] of Object.entries(wanted)) assert.equal(first(query), emoji, query);
  assert.ok(searchEmoji("fjell").some(item => item.emoji === "🏔️"));
  assert.deepEqual(searchEmoji("   "), []);
  assert.deepEqual(searchEmoji("kvalfangstmuseum"), []);
  // Equally good answers follow the person's own use.
  assert.equal(searchEmoji("hjarte", emoji => emoji === "💙" ? 3 : 0).findIndex(item => item.emoji === "💙"), 1);
});

test("the catalogue is complete, named and grouped once", () => {
  const all = emojiGroups.flatMap(group => group.items);
  assert.ok(all.length > 1800);
  assert.equal(new Set(all.map(([emoji]) => emoji)).size, all.length);
  assert.ok(all.every(([, label]) => label.trim() && label[0] === label[0]!.toLocaleUpperCase("nb")));
  assert.equal(emojiLabel("👍"), "Tommel opp");
  assert.equal(emojiLabel("👍🏽"), "👍🏽");
});
