import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpClient } from "../src/api";
import { connectSoftwareFactory } from "../src/factory-setup";

test("a lost binding reply recovers through readback without issuing the administrative writes twice", async () => {
  let bound = false;
  let writes = 0;
  const application = {id: "00000000-0000-4000-8000-000000000001", key: "programvarefabrikk"};
  const http = new HttpClient({fetch: async (path, init) => {
    if (init?.method !== "POST") return Response.json({connected: bound});
    writes++;
    if (String(path).endsWith("/work-applications")) return Response.json(application);
    if (String(path).endsWith("/process-bindings")) return new Response(null, {status: 204});
    bound = true;
    throw new TypeError("connection lost after binding was committed");
  }});
  const connect = () => connectSoftwareFactory(http, "00000000-0000-4000-8000-000000000111", "00000000-0000-4000-8000-000000000222", "00000000-0000-4000-8000-000000000333", () => true);
  await assert.rejects(connect());
  await connect();
  assert.equal(writes, 3);
});

test("an account switch during setup stops all subsequent owner writes", async () => {
  let admitted = true;
  const http = new HttpClient({fetch: async (path, init) => {
    if (init?.method !== "POST") return Response.json({connected: false});
    assert.ok(String(path).endsWith("/work-applications"));
    admitted = false;
    return Response.json({id: "some-id", key: "programvarefabrikk"});
  }});
  await assert.rejects(connectSoftwareFactory(http, "00000000-0000-4000-8000-000000000111", "00000000-0000-4000-8000-000000000222", "00000000-0000-4000-8000-000000000333", () => admitted));
});
