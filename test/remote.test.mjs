import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { newKey, relayCall, RemoteSession, ShareSession } from "../extension/remote.mjs";
import { createRelay } from "../relay.mjs";

const fast = { heartbeatMs: 100, peerTimeoutMs: 700 };

async function startRelay(t) {
  const server = createRelay().listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return { server, config: { base: `http://127.0.0.1:${server.address().port}` } };
}

function fakeControl(run) {
  return { network: { reset() {} }, run };
}

async function share(t, config, run = async (command) => command.action, timing = fast) {
  const ends = [];
  const host = new ShareSession(config, fakeControl(run), () => {}, (message) => ends.push(message), timing);
  t.after(() => host.stop());
  await host.start();
  return { host, ends };
}

async function join(t, config, code, timing = fast) {
  const ends = [];
  const controller = await RemoteSession.connect({ ...config, key: code }, (message) => ends.push(message), timing);
  t.after(() => controller.stop());
  return { controller, ends };
}

test("runs commands in order through the relay and the relay only ever sees ciphertext", async (t) => {
  const original = globalThis.fetch;
  const bodies = [];
  t.mock.method(globalThis, "fetch", (url, init) => {
    bodies.push(String(init?.body));
    return original(url, init);
  });
  const { config } = await startRelay(t);
  const events = [];
  const { host } = await share(t, config, async ({ action }) => {
    events.push(`start ${action}`);
    if (action === "page.inspect") await pause(400);
    events.push(`end ${action}`);
    return { action, text: "SECRET page text" };
  });
  const { controller } = await join(t, config, host.code);
  const results = await Promise.all([
    controller.run({ action: "page.inspect", tabId: 1 }),
    controller.run({ action: "tabs.reload", tabId: 1 })
  ]);
  assert.deepEqual(results.map((result) => result.action), ["page.inspect", "tabs.reload"]);
  assert.deepEqual(events, ["start page.inspect", "end page.inspect", "start tabs.reload", "end tabs.reload"]);
  const wire = bodies.join("\n");
  assert.ok(bodies.length > 10, "traffic was captured");
  for (const secret of [host.code, "SECRET", "page.inspect", "tabs.reload", "action"]) {
    assert.ok(!wire.includes(secret), `the relay saw "${secret}"`);
  }
});

test("commands for different tabs overlap while one tab's commands stay in order", async (t) => {
  const { config } = await startRelay(t);
  const events = [];
  const { host } = await share(t, config, async ({ action, tabId }) => {
    events.push(`start ${action} ${tabId ?? "-"}`);
    await pause(300);
    events.push(`end ${action} ${tabId ?? "-"}`);
    return { action, tabId };
  });
  const { controller } = await join(t, config, host.code);
  const started = Date.now();
  const results = await Promise.all([
    controller.run({ action: "page.click", tabId: 1, index: 0, snapshot: "a" }),
    controller.run({ action: "page.click", tabId: 2, index: 0, snapshot: "b" }),
    controller.run({ action: "page.key", tabId: 1, key: "Enter" }),
    controller.run({ action: "page.key", tabId: 3, key: "Enter" })
  ]);
  const elapsed = Date.now() - started;
  assert.deepEqual(results.map((result) => [result.action, result.tabId]),
    [["page.click", 1], ["page.click", 2], ["page.key", 1], ["page.key", 3]]);
  assert.ok(elapsed >= 580, "the same tab runs its commands one after another");
  assert.ok(events.indexOf("start page.key 1") > events.indexOf("end page.click 1"));
  assert.ok(events.indexOf("start page.click 2") < events.indexOf("end page.click 1"), "tab 2 did not wait for tab 1");
  assert.ok(events.indexOf("start page.key 3") < events.indexOf("end page.click 1"), "tab 3 did not wait for tab 1");
});

test("a host error reaches the controller and an invalid command never leaves it", async (t) => {
  const { config } = await startRelay(t);
  const { host } = await share(t, config, async () => { throw new Error("Open an HTTP or HTTPS page first."); });
  const { controller } = await join(t, config, host.code);
  await assert.rejects(controller.run({ action: "page.inspect", tabId: 1 }), /Open an HTTP or HTTPS page first/);
  await assert.rejects(controller.run({ action: "page.evaluate", code: "1" }), /Unsupported browser command/);
});

test("the pairing code only works for the first controller and not at all when wrong", async (t) => {
  const { config } = await startRelay(t);
  const { host } = await share(t, config);
  const statuses = [];
  host.onStatus = (paired) => statuses.push(paired);
  await assert.rejects(
    RemoteSession.connect({ ...config, key: newKey() }, () => {}, { ...fast, handshakeMs: 700 }),
    /host did not answer/
  );
  const { controller } = await join(t, config, host.code);
  assert.equal(await controller.run({ action: "tabs.list" }), "tabs.list");
  const started = Date.now();
  await assert.rejects(
    RemoteSession.connect({ ...config, key: host.code }, () => {}, { ...fast, handshakeMs: 5000 }),
    /already used/
  );
  assert.ok(Date.now() - started < 2000, "a used code is refused straight away");
  assert.equal(await controller.run({ action: "tabs.list" }), "tabs.list", "the first controller is unaffected");
  assert.deepEqual(statuses, [true]);
});

test("a second controller cannot disturb the first or flood the relay", async (t) => {
  const original = globalThis.fetch;
  let requests = 0;
  t.mock.method(globalThis, "fetch", (url, init) => {
    requests += 1;
    return original(url, init);
  });
  const { config } = await startRelay(t);
  const { host } = await share(t, config, async ({ action }) => action, { heartbeatMs: 300, peerTimeoutMs: 5000 });
  const { controller } = await join(t, config, host.code, { heartbeatMs: 300, peerTimeoutMs: 5000 });
  requests = 0;
  const intruder = RemoteSession.connect({ ...config, key: host.code }, () => {}, { handshakeMs: 4000 });
  await assert.rejects(intruder, /already used/);
  for (let round = 0; round < 6; round += 1) {
    assert.equal(await controller.run({ action: "tabs.list" }), "tabs.list");
    await pause(150);
  }
  assert.ok(requests < 120, `expected a calm connection, saw ${requests} requests`);
});

test("either side can end the session and the other finds out", async (t) => {
  const { config } = await startRelay(t);
  const first = await share(t, config);
  const a = await join(t, config, first.host.code);
  a.controller.stop();
  await pause(300);
  assert.deepEqual(first.ends, ["The controller disconnected."]);

  const second = await share(t, config);
  const b = await join(t, config, second.host.code);
  second.host.stop("Done sharing.");
  await pause(300);
  assert.deepEqual(b.ends, ["The host ended the session."]);
  await assert.rejects(b.controller.run({ action: "tabs.list" }), /disconnected/);
});

test("both sides give up when the other stops responding", async (t) => {
  const { server, config } = await startRelay(t);
  const hostSide = await share(t, config);
  const controllerSide = await join(t, config, hostSide.host.code);
  assert.equal(await controllerSide.controller.run({ action: "tabs.list" }), "tabs.list");
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  await pause(1600);
  assert.deepEqual(hostSide.ends, ["The other side stopped responding."]);
  assert.deepEqual(controllerSide.ends, ["The other side stopped responding."]);
});

test("an unused pairing code expires", async (t) => {
  const { config } = await startRelay(t);
  const { ends } = await share(t, config, async () => "x", { ...fast, pairingMs: 200 });
  await pause(400);
  assert.deepEqual(ends, ["The pairing code expired. Start sharing again."]);
});

test("reports a non-relay reply from a reverse proxy instead of claiming success", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("<h1>Proxy homepage</h1>"));
  await assert.rejects(
    relayCall({ base: "https://relay.example" }, "send", { body: {} }),
    /did not return a Browser Desk relay response/
  );
});
