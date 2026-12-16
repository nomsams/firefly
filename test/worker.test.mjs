import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { relayConfig, RemoteSession, ShareSession } from "../extension/remote.mjs";
import worker, { Room } from "../worker/relay-worker.mjs";

const room = "a".repeat(64);
const lane = "c-0123456789abcdef";

// Runs the Worker the way Cloudflare does: a front door that hands each session to its own Room object.
function cloudflare() {
  const rooms = new Map();
  const env = {
    ROOMS: {
      idFromName: (name) => name,
      get: (id) => {
        if (!rooms.has(id)) rooms.set(id, new Room());
        return { fetch: (url, init) => rooms.get(id).fetch(new Request(url, init)) };
      }
    }
  };
  return createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
    const request = new Request(`http://${req.headers.host}${req.url}`, {
      method: req.method, headers, body: req.method === "POST" ? Buffer.concat(chunks) : undefined
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
}

async function setup(t) {
  const server = cloudflare().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, data, { origin, type = "application/json", method = "POST" } = {}) => {
    const headers = { "Content-Type": type };
    if (origin) headers.Origin = origin;
    const response = await fetch(`${base}/v2/${route}`, { method, headers, body: method === "POST" ? JSON.stringify(data) : undefined });
    return { status: response.status, body: await response.json() };
  };
  return { base, call };
}

test("the Worker stores messages per mailbox until they are acknowledged", async (t) => {
  const { call } = await setup(t);
  assert.deepEqual((await call("send", { sid: room, to: "h", m: "one" })).body, { i: 1 });
  assert.deepEqual((await call("send", { sid: room, to: "h", m: "two" })).body, { i: 2 });
  assert.deepEqual((await call("recv", { sid: room, as: lane })).body, { msgs: [] });
  assert.deepEqual((await call("recv", { sid: room, as: "h" })).body.msgs.map((entry) => entry.m), ["one", "two"]);
  assert.deepEqual((await call("recv", { sid: room, as: "h", ack: 1 })).body.msgs.map((entry) => entry.m), ["two"]);
  assert.deepEqual((await call("recv", { sid: room, as: "h", ack: 2 })).body, { msgs: [] });
  assert.deepEqual((await call("recv", { sid: "b".repeat(64), as: "h" })).body, { msgs: [] }, "another session");
});

test("a waiting receiver is released by a message, a newer receiver, a close or its timeout", async (t) => {
  const { call } = await setup(t);
  const waiting = call("recv", { sid: room, as: "h", wait: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  await call("send", { sid: room, to: "h", m: "hello" });
  assert.deepEqual((await waiting).body.msgs.map((entry) => entry.m), ["hello"]);
  const first = call("recv", { sid: room, as: "h", ack: 1, wait: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 100));
  const second = call("recv", { sid: room, as: "h", ack: 1, wait: 5000 });
  assert.deepEqual((await first).body, { msgs: [] }, "the older receiver is released empty");
  await new Promise((resolve) => setTimeout(resolve, 100));
  await call("close", { sid: room });
  assert.deepEqual((await second).body, { msgs: [], closed: true });
  const started = Date.now();
  assert.deepEqual((await call("recv", { sid: "c".repeat(64), as: "h", wait: 300 })).body, { msgs: [] });
  assert.ok(Date.now() - started >= 250);
});

test("the Worker refuses bad requests and strangers' browsers", async (t) => {
  const { call, base } = await setup(t);
  assert.equal((await call("send", { sid: "short", to: "h", m: "x" })).status, 400);
  assert.equal((await call("send", { sid: room, to: "x", m: "x" })).status, 400);
  assert.equal((await call("send", { sid: room, to: "h", m: "" })).status, 413);
  assert.equal((await call("send", { sid: room, to: "h", m: "x" }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await call("send", { sid: room, to: "h", m: "x" }, { origin: "moz-extension://abc" })).status, 200);
  assert.equal((await call("send", { sid: room, to: "h", m: "x" }, { type: "text/plain" })).status, 415);
  assert.equal((await call("nothing", { sid: room })).status, 404);
  assert.equal((await call("recv", { sid: room, as: "h" }, { method: "GET" }).catch(() => ({ status: 405 }))).status, 405);
  assert.equal((await fetch(`${base}/`)).status, 200, "a browser visiting the address sees what it is");
  const notObject = await fetch(`${base}/v2/send`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "[1]" });
  assert.equal(notObject.status, 400);
  for (let n = 0; n < 256; n += 1) await call("send", { sid: room, to: lane, m: "x" });
  assert.equal((await call("send", { sid: room, to: lane, m: "x" })).status, 429, "a mailbox holds a bounded number of messages");
  for (let n = 0; n < 8; n += 1) await call("recv", { sid: "d".repeat(64), as: `c-${String(n).repeat(16)}` });
  assert.equal((await call("recv", { sid: "d".repeat(64), as: "h" })).status, 429, "a session has a bounded number of mailboxes");
});

test("the encrypted client pairs and runs a command through the Worker", { timeout: 30000 }, async (t) => {
  const { base } = await setup(t);
  const host = new ShareSession(relayConfig(base), {
    network: { reset() {} },
    run: async (command) => ({ echoed: command.action })
  }, () => {}, () => {});
  await host.start();
  const controller = await RemoteSession.connect(relayConfig(base, host.code), () => {});
  t.after(() => {
    controller.stop();
    host.stop();
  });
  assert.deepEqual(await controller.run({ action: "tabs.list" }), { echoed: "tabs.list" });
  assert.deepEqual(await controller.run({ action: "tabs.list" }), { echoed: "tabs.list" });
});
