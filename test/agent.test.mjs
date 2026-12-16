import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ShareSession } from "../extension/remote.mjs";
import { createRelay } from "../relay.mjs";

const agent = fileURLToPath(new URL("../agent.mjs", import.meta.url));

test("the stdio agent routes actions to named Firefox windows over the encrypted relay", { timeout: 30000 }, async (t) => {
  const server = createRelay().listen(0, "127.0.0.1");
  await once(server, "listening");
  const relay = `http://127.0.0.1:${server.address().port}`;
  const hosts = {};
  for (const name of ["local", "staging"]) {
    const control = { network: { reset() {} }, run: async (command) => ({ name, command }) };
    hosts[name] = new ShareSession({ base: relay }, control, () => {}, () => {});
    await hosts[name].start();
  }
  const child = spawn(process.execPath, [agent], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  t.after(async () => {
    child.kill();
    for (const host of Object.values(hosts)) host.stop();
    server.close();
    server.closeAllConnections();
  });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const line = await output.next();
    assert.equal(line.done, false);
    const message = JSON.parse(line.value);
    assert.equal(message.id, id);
    assert.equal(message.error, undefined);
    return message.result;
  }
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  const initialize = await rpc("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(initialize.protocolVersion, "2025-03-26");
  assert.ok((await rpc("tools/list")).tools.some(({ name }) => name === "firefox_act"));

  for (const session of ["local", "staging"]) {
    const result = await call("firefox_connect", { session, code: hosts[session].code, method: "relay", relay });
    assert.equal(result.isError, undefined, result.content?.[0]?.text);
  }
  const listed = await call("firefox_sessions");
  assert.deepEqual(JSON.parse(listed.content[0].text).sessions, ["local", "staging"]);
  const result = await call("firefox_act", {
    session: "staging", action: "page.type", tabId: 7, index: 0, snapshot: "observed", text: "events"
  });
  const reply = JSON.parse(result.content[0].text);
  assert.equal(reply.name, "staging");
  assert.equal(reply.command.text, "events");
  const tabs = await call("firefox_read", { session: "local", action: "tabs.list" });
  assert.equal(JSON.parse(tabs.content[0].text).name, "local");
  const rejected = await call("firefox_read", { session: "local", action: "tabs.close", tabId: 7 });
  assert.equal(rejected.isError, true);
  const exit = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});
