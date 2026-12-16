import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const agent = fileURLToPath(new URL("../agent.mjs", import.meta.url));

test("the stdio agent routes actions to named Firefox windows", { timeout: 15000 }, async (t) => {
  const stub = `
    globalThis.fetch = async (target, options) => {
      const { hostname, pathname } = new URL(target);
      if (pathname === "/v1/controller/connect") return Response.json({ token: "c".repeat(64) });
      if (pathname === "/v1/controller/action") {
        return Response.json({ data: { hostname, ...JSON.parse(options.body) } });
      }
      return Response.json({});
    };
  `;
  const preload = `data:text/javascript;base64,${Buffer.from(stub).toString("base64")}`;
  const process = spawn(globalThis.process.execPath, ["--import", preload, agent], {
    stdio: ["pipe", "pipe", "inherit"], windowsHide: true
  });
  t.after(() => process.kill());
  const output = createInterface({ input: process.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function rpc(method, params = {}) {
    process.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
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
  const code = "b".repeat(64);
  for (const session of ["local", "staging"]) {
    const result = await call("firefox_connect", { session, code, relay: `https://${session}.example` });
    assert.equal(result.isError, undefined);
  }
  const listed = await call("firefox_sessions");
  assert.deepEqual(JSON.parse(listed.content[0].text).sessions, ["local", "staging"]);
  const result = await call("firefox_act", {
    session: "staging", action: "page.fill", tabId: 7, index: 0, snapshot: "observed", value: "events"
  });
  assert.equal(JSON.parse(result.content[0].text).hostname, "staging.example");
  const tabs = await call("firefox_read", { session: "local", action: "tabs.list" });
  assert.equal(JSON.parse(tabs.content[0].text).hostname, "local.example");
  const rejected = await call("firefox_read", { session: "local", action: "tabs.close", tabId: 7 });
  assert.equal(rejected.isError, true);
  const exit = once(process, "exit");
  process.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});
