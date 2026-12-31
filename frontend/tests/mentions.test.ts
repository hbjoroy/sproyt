import assert from "node:assert/strict";
import { test } from "node:test";
import { mentionedHandles } from "../src/mentions";
import cases from "./fixtures/mentions.json";

test("a draft addresses the same people as the message the server receives", () => {
  assert.ok(cases.length > 20);
  for (const [text, expected] of cases as [string, string[]][]) {
    const found = mentionedHandles(text);
    assert.deepEqual(["rolf", "rolf.berg", "kari-2", "åse", "olaeksempel.no"].filter(name => found.has(name)).sort(), [...expected].sort(), text);
  }
});
