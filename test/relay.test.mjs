import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { createRelay } from "../relay.mjs";
import { relayAddress, webUrl } from "../extension/protocol.mjs";

const room = "a".repeat(64);
const lane = "c-0123456789abcdef";

async function setup(t, options) {
  const server = createRelay(options).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return async function call(route, data, { origin, type = "application/json", method = "POST" } = {}) {
    const headers = { "Content-Type": type };
    if (origin) headers.Origin = origin;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/v2/${route}`, {
      method, headers, body: method === "POST" ? JSON.stringify(data) : undefined
    });
    return { status: response.status, body: await response.json() };
  };
}

test("stores messages per mailbox until they are acknowledged", async (t) => {
  const call = await setup(t);
  assert.deepEqual((await call("send", { sid: room, to: "h", m: "one" })).body, { i: 1 });
  assert.deepEqual((await call("send", { sid: room, to: "h", m: "two" })).body, { i: 2 });
  assert.deepEqual((await call("recv", { sid: room, as: lane })).body, { msgs: [] }, "the other mailbox is separate");
  assert.deepEqual((await call("recv", { sid: room, as: "h" })).body.msgs.map((entry) => entry.m), ["one", "two"]);
  assert.deepEqual((await call("recv", { sid: room, as: "h" })).body.msgs.map((entry) => entry.m), ["one", "two"], "unacknowledged messages repeat");
  assert.deepEqual((await call("recv", { sid: room, as: "h", ack: 1 })).body.msgs.map((entry) => entry.m), ["two"]);
  assert.deepEqual((await call("recv", { sid: room, as: "h", ack: 2 })).body, { msgs: [] });
  assert.deepEqual((await call("recv", { sid: "b".repeat(64), as: "h" })).body, { msgs: [] }, "another room");
});

test("a waiting receiver is released as soon as a message arrives", async (t) => {
  const call = await setup(t);
  const waiting = call("recv", { sid: room, as: lane, wait: 5000 });
  await pause(60);
  await call("send", { sid: room, to: lane, m: "hi" });
  const started = Date.now();
  assert.deepEqual((await waiting).body.msgs.map((entry) => entry.m), ["hi"]);
  assert.ok(Date.now() - started < 1000);
  const quiet = Date.now();
  assert.deepEqual((await call("recv", { sid: room, as: "h", wait: 150 })).body, { msgs: [] });
  assert.ok(Date.now() - quiet >= 120);
});

test("closing a mailbox releases waiters and drops stored messages", async (t) => {
  const call = await setup(t);
  await call("send", { sid: room, to: "h", m: "kept?" });
  const waiting = call("recv", { sid: room, as: lane, wait: 5000 });
  await pause(60);
  await call("close", { sid: room });
  assert.deepEqual((await waiting).body, { msgs: [], closed: true });
  assert.deepEqual((await call("recv", { sid: room, as: "h" })).body, { msgs: [] });
});

test("rejects malformed, foreign and oversized requests", async (t) => {
  const call = await setup(t, { maxRooms: 2 });
  assert.equal((await call("send", { sid: "short", to: "h", m: "x" })).status, 400);
  assert.equal((await call("send", { sid: room, to: "x", m: "x" })).status, 400);
  assert.equal((await call("send", { sid: room, to: "h", m: "" })).status, 413);
  assert.equal((await call("send", { sid: room, to: "h", m: 5 })).status, 413);
  assert.equal((await call("send", ["not", "an", "object"])).status, 400);
  assert.equal((await call("send", { sid: room, to: "h", m: "x" }, { origin: "https://example.com" })).status, 403);
  assert.equal((await call("send", { sid: room, to: "h", m: "x" }, { type: "text/plain" })).status, 415);
  assert.equal((await call("send", {}, { method: "GET" })).status, 405);
  assert.equal((await call("nothing", {})).status, 404);
  await call("send", { sid: "b".repeat(64), to: "h", m: "x" });
  await call("send", { sid: "c".repeat(64), to: "h", m: "x" });
  assert.equal((await call("send", { sid: "d".repeat(64), to: "h", m: "x" })).status, 429, "room limit");
});

test("gives each controller lane its own queue and limits how many exist", async (t) => {
  const call = await setup(t);
  const other = "c-fedcba9876543210";
  await call("send", { sid: room, to: lane, m: "for the first" });
  assert.deepEqual((await call("recv", { sid: room, as: other, ack: 99 })).body, { msgs: [] }, "another lane sees nothing and cannot acknowledge it away");
  assert.deepEqual((await call("recv", { sid: room, as: lane })).body.msgs.map((entry) => entry.m), ["for the first"]);
  assert.equal((await call("send", { sid: room, to: "c", m: "x" })).status, 400, "the old shared lane is gone");
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await call("send", { sid: room, to: `c-${String(index).padStart(16, "0")}`, m: "x" })).status, 200);
  }
  assert.equal((await call("send", { sid: room, to: "c-aaaaaaaaaaaaaaaa", m: "x" })).status, 429, "too many controller lanes");
});

test("forgets idle mailboxes", async (t) => {
  const call = await setup(t, { roomIdleMs: 100 });
  await call("send", { sid: room, to: "h", m: "old" });
  await pause(1300);
  assert.deepEqual((await call("recv", { sid: room, as: "h" })).body, { msgs: [] });
});

test("accepts any http or https relay address but nothing that carries credentials or paths", () => {
  assert.equal(webUrl("https://example.com/"), "https://example.com/");
  assert.throws(() => webUrl("javascript:alert(1)"));
  assert.throws(() => webUrl("file:///C:/Users/"));
  assert.throws(() => webUrl("https://user:pass@example.com/"));
  assert.equal(relayAddress("http://127.0.0.1:8765"), "http://127.0.0.1:8765");
  assert.equal(relayAddress("http://192.168.1.2:8765"), "http://192.168.1.2:8765");
  assert.equal(relayAddress("https://relay.example.com"), "https://relay.example.com");
  assert.throws(() => relayAddress("https://relay.example.com/path"));
  assert.throws(() => relayAddress("https://user:pass@relay.example.com"));
  assert.throws(() => relayAddress("ftp://relay.example.com"));
});
