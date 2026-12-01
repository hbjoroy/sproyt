import assert from "node:assert/strict";
import test from "node:test";
import { isMessageContinuation } from "../src/message-continuation";
import type { ChatMessage } from "../src/types";
const message = (sequence: number, seconds: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: String(sequence), channel_id: "channel", parent_message_id: null, sender_id: "person", sender_display_name: "Same name",
  body: "Independent message", sequence, sent_at: new Date(Date.UTC(2026, 11, 1, 12) + seconds * 1000).toISOString(),
  edited_at: null, deleted_at: null, ...extra
});
const entry = (value: ChatMessage) => ({ type: "message" as const, message: value });
test("adjacent gaps under 90 seconds continue, including a run longer than 90 seconds", () => {
  const a = message(1, 0), b = message(2, 89.999), c = message(3, 179.998);
  assert.equal(isMessageContinuation(entry(a), b), true);
  assert.equal(isMessageContinuation(entry(b), c), true);
  assert.equal(isMessageContinuation(entry(a), message(2, 90)), false);
  assert.equal(isMessageContinuation(entry(a), message(2, 91)), false);
  assert.equal(isMessageContinuation(entry(a), message(2, 0)), true);
});
test("identity and conversation scope, not display names, control runs", () => {
  const a = message(1, 0);
  for (const change of [{ sender_id: "other" }, { channel_id: "other" }, { parent_message_id: "thread" }, { sender_id: "" }]) {
    assert.equal(isMessageContinuation(entry(a), message(2, 10, change)), false);
  }
  assert.equal(isMessageContinuation(entry(message(1, 0, { parent_message_id: "thread" })), message(2, 10, { parent_message_id: "thread" })), true);
});
test("system, unread and search boundaries retain a full identity", () => {
  const a = message(1, 0), b = message(2, 10);
  assert.equal(isMessageContinuation(undefined, b), false);
  assert.equal(isMessageContinuation({ type: "system", text: "Boundary" }, b), false);
  assert.equal(isMessageContinuation(entry(a), b, { unreadAfterSequence: 1 }), false);
  assert.equal(isMessageContinuation(entry(a), b, { unreadAfterSequence: 2 }), true);
  assert.equal(isMessageContinuation(entry(a), b, { searchResults: true }), false);
});
test("deleted messages, invalid or backwards clocks and local midnight break the run", () => {
  const a = message(1, 0);
  assert.equal(isMessageContinuation(entry({ ...a, deleted_at: a.sent_at }), message(2, 10)), false);
  assert.equal(isMessageContinuation(entry(a), message(2, 10, { deleted_at: a.sent_at })), false);
  assert.equal(isMessageContinuation(entry(a), message(2, -1)), false);
  assert.equal(isMessageContinuation(entry(a), message(2, 0, { sent_at: "invalid" })), false);
  const midnight = new Date(2026, 11, 1, 23, 59, 50);
  const before = { ...a, sent_at: midnight.toISOString() };
  const after = message(2, 0, { sent_at: new Date(midnight.getTime() + 15_000).toISOString() });
  assert.equal(isMessageContinuation(entry(before), after), false);
});
