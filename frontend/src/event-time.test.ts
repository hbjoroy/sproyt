import assert from "node:assert/strict";
import test from "node:test";
import { eventLeaf, eventMoment, eventWhen, exactTime, longDate } from "./event-time";

const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const now = new Date("2027-01-02T12:00:00Z");

test("an event reads as a Nynorsk date with the weekday first", () => {
  assert.equal(eventWhen({ starts_at: "2027-01-09T09:00:00Z", ends_at: "2027-01-09T15:00:00Z", timezone: "Europe/Oslo" }, now).replace(/ \(tidssone.*/u, ""), "laurdag 9. januar kl. 10:00–16:00");
  assert.equal(eventWhen({ starts_at: "2028-06-30T16:00:00Z", ends_at: "2028-07-02T10:00:00Z", timezone: "Europe/Oslo" }, now).replace(/ \(tidssone.*/u, ""), "fredag 30. juni 2028 kl. 18:00 til sundag 2. juli 2028 kl. 12:00");
});

test("the timezone is only named when the reader's clock shows something else", () => {
  assert.doesNotMatch(eventWhen({ starts_at: "2027-01-09T09:00:00Z", ends_at: null, timezone: zone }, now), /tidssone/u);
  const other = zone === "Asia/Tokyo" ? "Europe/Oslo" : "Asia/Tokyo";
  assert.match(eventWhen({ starts_at: "2027-01-09T09:00:00Z", ends_at: null, timezone: other }, now), new RegExp(`\\(tidssone ${other}\\)$`, "u"));
});

test("an unknown timezone shows what the server sent, and the calendar leaf keeps short months whole", () => {
  assert.equal(eventWhen({ starts_at: "2027-01-09T09:00:00Z", ends_at: null, timezone: "Ukjend/Stad" }, now), "2027-01-09T09:00:00Z (Ukjend/Stad)");
  assert.deepEqual(eventLeaf(eventMoment("2027-05-17T10:00:00Z", "Europe/Oslo")!), { month: "mai", day: "17" });
  assert.deepEqual(eventLeaf(eventMoment("2027-01-09T10:00:00Z", "Europe/Oslo")!), { month: "jan.", day: "9" });
});

test("a day in the conversation is named in Nynorsk, with the year only when it is another one", () => {
  assert.equal(longDate(new Date(2027, 0, 9, 12).toISOString(), now), "laurdag 9. januar");
  assert.equal(longDate(new Date(2026, 11, 29, 12).toISOString(), now), "tysdag 29. desember 2026");
  assert.equal(exactTime(new Date(2027, 0, 10, 8, 5, 7).toISOString()), "sundag 10. januar 2027 kl. 08:05:07");
  assert.equal(longDate("ikkje ein dato", now), "");
});
