import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectionConfig, ShareSession } from "../extension/remote.mjs";

const datachannel = await import("node-datachannel/polyfill").catch(() => null);
const agent = fileURLToPath(new URL("../agent.mjs", import.meta.url));

test("the agent connects to a Firefox directly by default", { skip: datachannel ? false : "node-datachannel is not installed", timeout: 40000 }, async (t) => {
  const topics = new Map();
  const ntfy = createServer(async (req, res) => {
    const topic = new URL(req.url, "http://x").pathname.split("/")[1];
    if (req.method === "POST") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      topics.set(topic, [...(topics.get(topic) ?? []), Buffer.concat(chunks).toString()]);
      res.writeHead(200).end("{}");
      return;
    }
    res.writeHead(200).end((topics.get(topic) ?? []).map((message) => JSON.stringify({ event: "message", message })).join("\n"));
  }).listen(0, "127.0.0.1");
  await once(ntfy, "listening");
  const signaling = `http://127.0.0.1:${ntfy.address().port}`;
  const host = new ShareSession({ ...connectionConfig({ method: "p2p", signaling }), rtc: datachannel.RTCPeerConnection, stun: [] },
    { network: { reset() {} }, run: async (command) => ({ via: "direct", action: command.action }) }, () => {}, () => {}, { pollMs: 50, gatherMs: 1500 });
  await host.start();
  const child = spawn(process.execPath, [agent], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true, env: { ...process.env, BROWSER_DESK_STUN: "" } });
  t.after(() => {
    child.kill();
    host.stop();
    ntfy.close();
    ntfy.closeAllConnections();
  });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  const call = async (name, args) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    return JSON.parse((await output.next()).value).result;
  };
  const connected = await call("firefox_connect", { session: "far", code: host.code, signaling });
  assert.equal(connected.isError, undefined, connected.content[0].text);
  const listed = await call("firefox_read", { session: "far", action: "tabs.list" });
  assert.deepEqual(JSON.parse(listed.content[0].text), { via: "direct", action: "tabs.list" });
  const wrong = await call("firefox_connect", { session: "bad", code: host.code, method: "carrier-pigeon" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /Choose a connection method/);
});
