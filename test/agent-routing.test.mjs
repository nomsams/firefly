import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ShareSession } from "../extension/remote.mjs";
import { createRelay } from "../relay.mjs";

const agent = fileURLToPath(new URL("../agent.mjs", import.meta.url));

test("the agent keeps each site in the browser its rules name", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bd-rules-"));
  const configFile = join(dir, "config.json");
  writeFileSync(configFile, JSON.stringify({
    rules: [{ hosts: ["github.com"], use: "nightly", note: "work account" }, { hosts: ["supabase.com"], use: "regular" }],
    accounts: [{ site: "github.com", browser: "nightly", account: "octocat" }]
  }));
  const server = createRelay().listen(0, "127.0.0.1");
  await once(server, "listening");
  const relay = `http://127.0.0.1:${server.address().port}`;
  const hosts = {};
  for (const name of ["regular", "nightly"]) {
    const control = {
      network: { reset() {} },
      run: async (command) => command.action === "tabs.list"
        ? [{ id: 1, url: "https://github.com/a" }, { id: 2, url: "https://example.org/" }]
        : { name, command }
    };
    hosts[name] = new ShareSession({ base: relay }, control, () => {}, () => {});
    await hosts[name].start();
  }
  const child = spawn(process.execPath, [agent], {
    stdio: ["pipe", "pipe", "inherit"], windowsHide: true, env: { ...process.env, BROWSER_DESK_CONFIG: configFile }
  });
  t.after(() => {
    child.kill();
    for (const host of Object.values(hosts)) host.stop();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(name, args = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    const line = await output.next();
    const message = JSON.parse(line.value);
    assert.equal(message.id, id);
    return message.result;
  }
  const data = (result) => JSON.parse(result.content[0].text);

  // Only "regular" is connected so far.
  assert.equal((await call("firefox_connect", { session: "regular", code: hosts.regular.code, method: "relay", relay })).isError, undefined);
  const listed = data(await call("firefox_sessions"));
  assert.deepEqual(listed.sessions, ["regular"]);
  assert.deepEqual(listed.notConnected, ["nightly"]);
  assert.equal(listed.rules.length, 2);
  assert.equal(listed.configError, undefined);

  const away = await call("firefox_act", { session: "regular", action: "tabs.create", url: "https://github.com/login" });
  assert.equal(away.isError, true);
  assert.match(away.content[0].text, /nightly.*not connected/);
  const route = data(await call("firefox_route", { url: "https://github.com/me" }));
  assert.equal(route.use, "nightly");
  assert.equal(route.connected, false);
  assert.equal(route.accounts[0].account, "octocat");

  assert.equal((await call("firefox_connect", { session: "nightly", code: hosts.nightly.code, method: "relay", relay })).isError, undefined);
  const wrong = await call("firefox_act", { session: "regular", action: "tabs.navigate", tabId: 1, url: "https://github.com/" });
  assert.equal(wrong.isError, true);
  assert.match(wrong.content[0].text, /Use the "nightly" session/);
  const right = await call("firefox_act", { session: "nightly", action: "tabs.navigate", tabId: 1, url: "https://github.com/" });
  assert.equal(right.isError, undefined);
  assert.equal(data(right).name, "nightly");
  const free = await call("firefox_act", { session: "regular", action: "tabs.create", url: "https://example.org/" });
  assert.equal(free.isError, undefined, "sites without a rule are not limited");
  assert.equal(data(await call("firefox_route", { url: "https://example.org/" })).use, null);

  const tabs = data(await call("firefox_read", { session: "regular", action: "tabs.list" }));
  assert.match(tabs[0].rule, /nightly/, "a GitHub tab in the wrong browser is flagged");
  assert.equal(tabs[1].rule, undefined);

  // Edits apply without restarting, and a broken file blocks navigation but not clicks.
  writeFileSync(configFile, "{ not json");
  assert.match(data(await call("firefox_sessions")).configError, /not valid JSON/);
  const blocked = await call("firefox_act", { session: "regular", action: "tabs.navigate", tabId: 1, url: "https://example.org/" });
  assert.equal(blocked.isError, true);
  assert.equal((await call("firefox_act", { session: "regular", action: "page.scroll", tabId: 1, direction: "down" })).isError, undefined);
  writeFileSync(configFile, JSON.stringify({ rules: [{ hosts: ["github.com"], use: "nightly", password: "x" }] }));
  assert.match(data(await call("firefox_sessions")).configError, /cannot hold passwords/);

  const exit = once(child, "exit");
  child.stdin.end();
  assert.deepEqual(await exit, [0, null]);
});
