import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { createRelay } from "../relay.mjs";
import { relayAddress, webUrl } from "../extension/protocol.mjs";

const ownerKey = "a".repeat(64);
const sessionId = "b".repeat(64);
const code = "c".repeat(64);

async function setup(t, options) {
  const server = createRelay(ownerKey, options).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  async function call(route, { key = ownerKey, id = sessionId, data, origin } = {}) {
    const headers = { Authorization: `Bearer ${key}`, "X-Browser-Desk-Session": id };
    if (origin) headers.Origin = origin;
    if (data) headers["Content-Type"] = "application/json";
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/${route}`, {
      method: "POST", headers, body: data ? JSON.stringify(data) : undefined
    });
    return { status: response.status, body: await response.json() };
  }
  return call;
}

test("pairs once, delivers one validated action, and only returns the matching result", async (t) => {
  const call = await setup(t);
  assert.equal((await call("host/start", { key: code, data: { code } })).status, 401);
  assert.equal((await call("host/start", { data: { code }, origin: "https://example.com" })).status, 403);
  assert.equal((await call("host/start", { data: { code } })).status, 200);
  assert.equal((await call("host/start", { data: { code } })).status, 409);
  assert.equal((await call("host/poll", { id: code })).status, 409);

  const connection = await call("controller/connect", { key: code });
  assert.equal(connection.status, 200);
  const key = connection.body.token;
  assert.equal((await call("controller/connect", { key: code })).status, 401);
  assert.equal((await call("controller/action", { key, data: { action: "evaluate" } })).status, 400);

  const pending = call("controller/action", { key, data: { action: "tabs.list" } });
  let next;
  for (let attempt = 0; attempt < 20 && !next; attempt++) {
    const reply = await call("host/poll");
    assert.equal(reply.body.paired, true);
    next = reply.body.next;
    if (!next) await pause(15);
  }
  assert.deepEqual(next?.command, { action: "tabs.list" });
  assert.equal((await call("host/poll")).body.next, null);
  assert.equal((await call("controller/action", { key, data: { action: "tabs.list" } })).status, 409);
  assert.equal((await call("host/result", { data: { id: "unknown", data: [] } })).status, 409);
  assert.equal((await call("host/result", { data: { id: next.id, data: [{ id: 1 }] } })).status, 200);
  assert.deepEqual(await pending, { status: 200, body: { data: [{ id: 1 }] } });

  assert.equal((await call("host/stop")).status, 200);
  assert.equal((await call("controller/status", { key })).status, 401);
});

test("expires sessions when either sidebar stops polling", async (t) => {
  const call = await setup(t, { leaseMs: 120 });
  await call("host/start", { data: { code } });
  const { body: { token: key } } = await call("controller/connect", { key: code });
  await pause(160);
  assert.equal((await call("controller/status", { key })).status, 401);
  assert.equal((await call("host/poll")).status, 409);
  assert.equal((await call("host/start", { data: { code } })).status, 200);
});

test("rejects privileged navigations and plaintext remote relay addresses", () => {
  assert.equal(webUrl("https://example.com/"), "https://example.com/");
  assert.throws(() => webUrl("javascript:alert(1)"));
  assert.throws(() => webUrl("file:///C:/Users/"));
  assert.throws(() => webUrl("https://user:pass@example.com/"));
  assert.equal(relayAddress("http://127.0.0.1:8765"), "http://127.0.0.1:8765");
  assert.equal(relayAddress("https://relay.example.com"), "https://relay.example.com");
  assert.throws(() => relayAddress("http://192.168.1.2:8765"));
  assert.throws(() => relayAddress("https://relay.example.com/path"));
});
