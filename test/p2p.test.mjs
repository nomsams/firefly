import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { PeerTransport } from "../extension/p2p.mjs";
import { connectionConfig, newKey, RemoteSession, ShareSession } from "../extension/remote.mjs";
import { createRelay } from "../relay.mjs";

const datachannel = await import("node-datachannel/polyfill").catch(() => null);
const direct = { skip: datachannel ? false : "node-datachannel is not installed" };
const fast = { pollMs: 40, openMs: 4000, gatherMs: 1500 };

// A stand-in for an ntfy server: POST adds a message to a topic, a poll lists the topic's messages.
async function fakeNtfy(t) {
  const topics = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    const topic = url.pathname.split("/")[1];
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const message = Buffer.concat(chunks).toString();
      if (message.length > 4096) {
        res.writeHead(413).end();
        return;
      }
      topics.set(topic, [...(topics.get(topic) ?? []), message]);
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ event: "message", topic, message }));
      return;
    }
    const lines = (topics.get(topic) ?? []).map((message, n) => JSON.stringify({ id: `m${n}`, event: "message", topic, message }));
    res.writeHead(200, { "Content-Type": "application/x-ndjson" }).end(lines.join("\n") + (lines.length ? "\n" : ""));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  return { base: `http://127.0.0.1:${server.address().port}`, topics };
}

// Two in-memory data channels that behave like a connected pair.
function channelPair() {
  const make = () => ({ readyState: "open", bufferedAmount: 0, sent: [], close() { this.readyState = "closed"; } });
  const a = make();
  const b = make();
  a.send = (data) => queueMicrotask(() => b.onmessage?.({ data }));
  b.send = (data) => queueMicrotask(() => a.onmessage?.({ data }));
  return [a, b];
}

test("long messages are cut into pieces and put back together, in order", async () => {
  const [a, b] = channelPair();
  const left = new PeerTransport();
  const right = new PeerTransport();
  left.attach({}, a);
  right.attach({}, b);
  const big = "x".repeat(250000) + "end";
  await left.send({ m: "first" });
  await left.send({ m: big });
  await left.send({ m: "last" });
  const got = [];
  while (got.length < 3) got.push(...(await right.recv({ wait: 500 })).msgs.map(({ m }) => m));
  assert.deepEqual(got.map((m) => m.length), [5, big.length, 4]);
  assert.equal(got[1], big);
});

test("receiving waits for a message, ends when stopped and reports a lost connection", async () => {
  const [a, b] = channelPair();
  const side = new PeerTransport();
  const lost = [];
  side.watch((message) => lost.push(message));
  side.attach({}, b);
  const started = Date.now();
  assert.deepEqual(await side.recv({ wait: 150 }), { msgs: [] });
  assert.ok(Date.now() - started >= 120);
  const waiting = side.recv({ wait: 5000 });
  a.send("0:0:1:hello");
  assert.deepEqual((await waiting).msgs.map(({ m }) => m), ["hello"]);
  const stop = new AbortController();
  const aborted = side.recv({ wait: 5000, signal: stop.signal });
  stop.abort();
  await assert.rejects(aborted);
  b.onclose();
  assert.deepEqual(lost, ["The direct connection closed."]);
  await assert.rejects(side.recv(), /closed/);
});

test("junk, duplicate and oversized frames are ignored", async () => {
  const [, b] = channelPair();
  const side = new PeerTransport();
  side.attach({}, b);
  for (const junk of ["nonsense", "a:b:c:d", "0:5:2:x", "0:0:0:x", "0:0:99999:x", 7, null, "1:0:2:half", "1:0:2:again"]) b.onmessage({ data: junk });
  assert.deepEqual(await side.recv(), { msgs: [] }, "an incomplete message is never delivered");
  b.onmessage({ data: "1:1:2:-done" });
  assert.deepEqual((await side.recv()).msgs.map(({ m }) => m), ["half-done"]);
});

for (const [name, kind] of [["a public ntfy-style service", "ntfy"], ["a relay", "relay"]]) {
  test(`two Firefoxes connect directly, introduced through ${name}`, { ...direct, timeout: 40000 }, async (t) => {
    let service;
    let config;
    if (kind === "ntfy") {
      service = await fakeNtfy(t);
      config = connectionConfig({ method: "p2p", signaling: service.base });
    } else {
      const server = createRelay().listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => { server.close(); server.closeAllConnections(); });
      config = connectionConfig({ method: "p2p", relay: `http://127.0.0.1:${server.address().port}` });
    }
    assert.equal(config.method, "p2p");
    const rtc = { ...config, rtc: datachannel.RTCPeerConnection, stun: [] };
    const huge = "y".repeat(600000);
    const host = new ShareSession(rtc, {
      network: { reset() {} },
      run: async (command) => (command.action === "page.read" ? { text: huge } : { echoed: command.action })
    }, () => {}, () => {}, fast);
    await host.start();
    const controller = await RemoteSession.connect({ ...rtc, key: host.code }, () => {}, fast);
    t.after(() => { controller.stop(); host.stop(); });
    assert.deepEqual(await controller.run({ action: "tabs.list" }), { echoed: "tabs.list" });
    assert.equal((await controller.run({ action: "page.read", tabId: 1 })).text.length, huge.length, "a big result crosses the channel whole");
    if (service) {
      const everything = [...service.topics.values()].flat().join("\n");
      assert.match(everything, /^offer\./m);
      assert.match(everything, /^answer\./m);
      assert.ok(!/candidate|a=|IN IP4|fingerprint/i.test(everything), "the service sees no addresses or keys");
    }
  });
}

test("a controller with the wrong code never finds an offer", { ...direct, timeout: 20000 }, async (t) => {
  const service = await fakeNtfy(t);
  const config = { ...connectionConfig({ method: "p2p", signaling: service.base }), rtc: datachannel.RTCPeerConnection, stun: [] };
  const host = new ShareSession(config, { network: { reset() {} }, run: async () => ({}) }, () => {}, () => {}, fast);
  await host.start();
  t.after(() => host.stop());
  await assert.rejects(
    RemoteSession.connect({ ...config, key: newKey() }, () => {}, { ...fast, totalMs: 1500 }),
    /No offer from the host/
  );
});

test("each side finds out when the other ends the session", { ...direct, timeout: 30000 }, async (t) => {
  const service = await fakeNtfy(t);
  const config = { ...connectionConfig({ method: "p2p", signaling: service.base }), rtc: datachannel.RTCPeerConnection, stun: [] };
  const ended = [];
  const host = new ShareSession(config, { network: { reset() {} }, run: async () => ({ ok: true }) }, () => {}, (message) => ended.push(["host", message]), fast);
  await host.start();
  const controller = await RemoteSession.connect({ ...config, key: host.code }, (message) => ended.push(["controller", message]), fast);
  t.after(() => { controller.stop(); host.stop(); });
  await controller.run({ action: "tabs.list" });
  host.stop("Sharing stopped.");
  for (let n = 0; n < 60 && !ended.some(([who]) => who === "controller"); n += 1) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(ended.some(([who]) => who === "controller"), "the controller noticed");
});

test("an unreachable signaling service is reported when sharing starts", { ...direct }, async () => {
  const config = { ...connectionConfig({ method: "p2p", signaling: "http://127.0.0.1:9" }), rtc: datachannel.RTCPeerConnection, stun: [] };
  const host = new ShareSession(config, { network: { reset() {} }, run: async () => ({}) }, () => {}, () => {}, fast);
  await assert.rejects(host.start(), /signaling service could not be reached/);
});

test("connection settings choose p2p by default and refuse unknown methods", () => {
  assert.equal(connectionConfig().method, "p2p");
  assert.equal(connectionConfig().signalKind, "ntfy");
  assert.equal(connectionConfig({ relay: "https://r.example" }).signalKind, "relay");
  assert.equal(connectionConfig({ method: "relay" }).method, "relay");
  assert.throws(() => connectionConfig({ method: "carrier-pigeon" }), /Choose a connection method/);
});

test("without WebRTC a direct connection fails at once and says so", async () => {
  const config = { ...connectionConfig({ method: "p2p", signaling: "http://127.0.0.1:9" }, newKey()), rtc: undefined };
  const had = globalThis.RTCPeerConnection;
  delete globalThis.RTCPeerConnection;
  try {
    const started = Date.now();
    await assert.rejects(RemoteSession.connect(config, () => {}, fast), /need WebRTC/);
    assert.ok(Date.now() - started < 3000);
    await assert.rejects(new ShareSession(config, { network: { reset() {} }, run: async () => ({}) }, () => {}, () => {}, fast).start(), /need WebRTC/);
  } finally {
    if (had) globalThis.RTCPeerConnection = had;
  }
});
