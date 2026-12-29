import assert from "node:assert/strict";
import { test } from "node:test";
import { emojiToken, findEmoji } from "../src/emoji-completion";

test("emoji lookup uses system Unicode names and Norwegian descriptions only", () => {
  assert.equal(findEmoji("thumbsup")[0]?.emoji, "👍");
  assert.equal(findEmoji("+1")[0]?.emoji, "👍");
  assert.equal(findEmoji("SKÅL")[0]?.emoji, "🍻");
  assert.equal(findEmoji("kaffi")[0]?.emoji, "☕");
  assert.equal(findEmoji("cake")[0]?.emoji, "🍰");
  assert.equal(findEmoji("sun")[0]?.emoji, "🌞");
  assert.equal(findEmoji("not-a-system-emoji").length, 0);
  assert.equal(findEmoji("rocket")[0]?.name, "rocket");
  // A lone colon offers the person's own.
  const mine = { mostUsed: () => ["🧀", "👍"], weight: () => 0 };
  assert.deepEqual(findEmoji("", mine).map(choice => [choice.emoji, choice.name]), [["🧀", "cheese"], ["👍", "thumbsup"]]);
});

test("emoji tokens replace only a collapsed token at the caret in UTF-16 drafts", () => {
  const value = "😀 før :smile: etter";
  const caret = value.indexOf(" etter");
  assert.deepEqual(emojiToken(value, caret), { start: value.indexOf(":smile"), end: caret, query: "smile" });
  assert.deepEqual(emojiToken(":", 1), { start: 0, end: 1, query: "" });
  assert.deepEqual(emojiToken("hei :thumbsup", 13), { start: 4, end: 13, query: "thumbsup" });
  assert.equal(emojiToken(value, caret - 3), null);
  assert.equal(emojiToken(value, caret - 1), null);
  assert.equal(emojiToken(value, caret, caret + 1), null);
  assert.equal(emojiToken(value, -1), null);
  assert.equal(emojiToken(value, value.length + 1), null);
});

test("emoji lookup leaves URLs, times, code, unknown text and oversized tokens alone", () => {
  for (const text of ["https://host/:smile", "klokka 12:30", "namn:smile", "\\:smile", "`kode :smile",
    "``kode ` :smile", "```ts\n  :smile", "~~~\n:smile", "    :smile", "\t:smile", ":" + "s".repeat(41)]) {
    assert.equal(emojiToken(text, text.length), null, text);
  }
  assert.equal(emojiToken(":ukjend", 7)?.query, "ukjend");
  assert.equal(findEmoji(emojiToken(":ukjend", 7)!.query).length, 0);
  const afterCode = "```\n:smile\n```\n:kaffi";
  assert.equal(emojiToken(afterCode, afterCode.length)?.query, "kaffi");
  const afterInline = "`kode` :smile";
  assert.equal(emojiToken(afterInline, afterInline.length)?.query, "smile");
  const falseClosingFence = "```\n```js\n:smile";
  assert.equal(emojiToken(falseClosingFence, falseClosingFence.length), null);
});
