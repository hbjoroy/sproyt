import assert from "node:assert/strict";
import test from "node:test";
import { HttpClient } from "../src/api";
import { serverMessage } from "../src/server-message";

test("server wording never reaches people, while text written for people passes through", () => {
  // The exact strings from RepositoryError::public_message and TextValidationError.
  for (const raw of ["internal storage error", "permission denied", "resource not found", "resource conflict",
    "events are disabled for this channel", "media storage budget is full", "chat service unavailable",
    "message body cannot be empty", "status cannot exceed 160 bytes", "invalid channel id", "circle_id must be a UUID".replace("_", " ")]) {
    const shown = serverMessage(raw);
    assert.notEqual(shown, raw);
    assert.match(shown, /^[A-ZÆØÅ].*\.$/u);
  }
  assert.equal(serverMessage("Utkastet har endra seg."), "Utkastet har endra seg.");
});

test("an empty or proxied error page keeps its status for support without showing markup", async () => {
  assert.match(serverMessage("", 502), /HTTP 502/u);
  const error = await HttpClient.error(new Response("<html><body>Bad gateway</body></html>", { status: 502 }));
  assert.equal(error.status, 502);
  assert.match(error.message, /HTTP 502/u);
  assert.doesNotMatch(error.message, /</u);
  assert.equal((await HttpClient.error(new Response("permission denied", { status: 403 }))).message, "Du har ikkje tilgang til dette.");
});

test("a lost connection is told in Nynorsk, and a cancelled request stays cancelled", async () => {
  const offline = new HttpClient({ fetch: async () => { throw new TypeError("Failed to fetch"); } });
  await assert.rejects(offline.request("/api/v1/me"), { name: "TypeError", message: "Får ikkje kontakt med Sprøyt. Sjå om du er på nett, og prøv igjen." });
  const cancelled = new HttpClient({ fetch: async () => { throw new DOMException("Aborted", "AbortError"); } });
  await assert.rejects(cancelled.request("/api/v1/me"), { name: "AbortError" });
});
