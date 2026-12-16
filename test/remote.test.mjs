import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as pause } from "node:timers/promises";
import { test } from "node:test";
import { relayCall, RemoteSession, ShareSession } from "../extension/remote.mjs";
import { createRelay } from "../relay.mjs";

test("keeps a slow command alive and sends the next command in order", async (t) => {
  const key = "a".repeat(64);
  const server = createRelay(key, { leaseMs: 3700, commandMs: 8000 }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const events = [];
  const control = {
    network: { reset() {} },
    async run({ action }) {
      events.push(`start ${action}`);
      if (action === "tabs.list") await pause(4150);
      events.push(`end ${action}`);
      return action;
    }
  };
  const host = new ShareSession({ base, key }, control, () => {}, () => {});
  let controller;
  t.after(() => new Promise((resolve) => {
    controller?.stop();
    host.stop();
    server.close(resolve);
    server.closeAllConnections();
  }));
  await host.start();
  controller = await RemoteSession.connect({ base, key: host.code }, () => {});
  const results = await Promise.all([
    controller.run({ action: "tabs.list" }),
    controller.run({ action: "tabs.reload", tabId: 1 })
  ]);
  assert.deepEqual(results, ["tabs.list", "tabs.reload"]);
  assert.deepEqual(events, ["start tabs.list", "end tabs.list", "start tabs.reload", "end tabs.reload"]);
});

test("reports a non-relay reply from a reverse proxy instead of claiming success", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("<h1>Proxy homepage</h1>"));
  await assert.rejects(
    relayCall({ base: "https://relay.example", key: "a".repeat(64) }, "host/start"),
    /did not return a Browser Desk relay response/
  );
});
