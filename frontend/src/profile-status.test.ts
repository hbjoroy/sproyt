import assert from "node:assert/strict";
import test from "node:test";
import { nextStatusExpiry, statusEnd, statusEndLabel, withoutExpiredStatus } from "./profile-status";
import type { UserProfile } from "./types";

const person = (id: string, expires: string | null): UserProfile => ({
  id, kind: "human", display_name: id, handle: id, external_provider: null, external_subject: null, created_at: "2026-01-01T00:00:00Z",
  status_text: "Ute", status_emoji: "🌻", status_expires_at: expires, early_adopter: false
});

test("an expired status is cleared while the others stay", () => {
  const now = Date.parse("2026-05-01T12:00:00Z");
  const people = [person("a", "2026-05-01T12:00:00Z"), person("b", "2026-05-01T12:00:01Z"), person("c", null)];
  const visible = withoutExpiredStatus(people, now);
  assert.deepEqual(visible.map(item => item.status_text), ["", "Ute", "Ute"]);
  assert.deepEqual([visible[0]!.status_emoji, visible[0]!.status_expires_at], ["", null]);
  assert.equal(visible[1], people[1]);
  assert.equal(nextStatusExpiry(visible), Date.parse("2026-05-01T12:00:01Z"));
  assert.equal(withoutExpiredStatus(visible, now), visible);
  assert.equal(nextStatusExpiry([person("c", null)]), null);
});

test("the end of a status follows the reader's clock", () => {
  const now = new Date(2026, 4, 1, 22, 30);
  assert.equal(statusEnd("open", now), null);
  assert.equal(statusEnd("hour", now), new Date(2026, 4, 1, 23, 30).toISOString());
  assert.equal(statusEnd("today", now), new Date(2026, 4, 2, 0, 0).toISOString());
  assert.equal(statusEnd("week", now), new Date(2026, 4, 8, 22, 30).toISOString());
  assert.equal(statusEndLabel(statusEnd("today", now)!, now), "til midnatt");
  assert.match(statusEndLabel(statusEnd("hour", now)!, now), /^til kl\. 23[:.]30$/);
  assert.match(statusEndLabel(statusEnd("week", now)!, now), /^til fredag 8\. mai kl\. 22[:.]30$/);
});
