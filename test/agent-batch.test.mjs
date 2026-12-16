import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ShareSession } from "../extension/remote.mjs";
import { createRelay } from "../relay.mjs";

const agent = fileURLToPath(new URL("../agent.mjs", import.meta.url));

test("the agent batches steps, turns screenshots into images and sends only allowed files", { timeout: 30000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bd-batch-"));
  const folder = join(dir, "send");
  mkdirSync(folder);
  writeFileSync(join(folder, "cv.txt"), "my cv");
  writeFileSync(join(dir, "private.txt"), "no");
  const configFile = join(dir, "config.json");
  writeFileSync(configFile, JSON.stringify({ rules: [{ hosts: ["github.com"], use: "other" }], uploads: [folder] }));
  const server = createRelay().listen(0, "127.0.0.1");
  await once(server, "listening");
  const relay = `http://127.0.0.1:${server.address().port}`;
  const seen = [];
  const control = {
    network: { reset() {} },
    run: async (command) => {
      seen.push(command);
      if (command.action === "batch") {
        return {
          completed: command.steps.length, total: command.steps.length,
          results: command.steps.map((step) => step.action === "page.screenshot"
            ? { ok: true, result: { image: "data:image/jpeg;base64,QUJD", title: "T" } }
            : { ok: true, result: { ran: step.action } })
        };
      }
      return command.action === "page.screenshot" ? { image: "data:image/jpeg;base64,QUJD", title: "T" } : { ran: command.action };
    }
  };
  const host = new ShareSession({ base: relay }, control, () => {}, () => {});
  await host.start();
  const child = spawn(process.execPath, [agent], {
    stdio: ["pipe", "pipe", "inherit"], windowsHide: true, env: { ...process.env, BROWSER_DESK_CONFIG: configFile }
  });
  t.after(() => {
    child.kill();
    host.stop();
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true });
  });
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(name, args = {}) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) + "\n");
    const message = JSON.parse((await output.next()).value);
    assert.equal(message.id, id);
    return message.result;
  }
  const first = (result) => JSON.parse(result.content[0].text);
  await call("firefox_connect", { session: "main", code: host.code, method: "relay", relay });

  const batch = await call("firefox_batch", {
    session: "main", summary: "Tour",
    steps: [{ action: "tabs.list" }, { action: "page.screenshot", tabId: 1, scale: 0.5 }, { action: "page.scroll", tabId: 1, direction: "down" }]
  });
  assert.equal(batch.isError, undefined);
  const body = first(batch);
  assert.equal(body.completed, 3);
  assert.deepEqual(body.results.map((entry) => entry.ok), [true, true, true]);
  assert.deepEqual(body.results[1].result, { screenshot: "image 1", title: "T" });
  assert.deepEqual(batch.content[1], { type: "image", mimeType: "image/jpeg", data: "QUJD" });
  assert.equal(seen.at(-1).summary, "Tour");

  // One bad step stops the whole batch before anything runs.
  const before = seen.length;
  const refused = await call("firefox_batch", { session: "main", steps: [{ action: "tabs.list" }, { action: "tabs.create", url: "https://github.com/" }] });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /Step 2:.*other/);
  const invalid = await call("firefox_batch", { session: "main", steps: [{ action: "page.click", tabId: 1 }] });
  assert.equal(invalid.isError, true);
  assert.match(invalid.content[0].text, /Step 1/);
  assert.equal((await call("firefox_batch", { session: "main", steps: [] })).isError, true);
  assert.equal(seen.length, before, "nothing ran");

  // A single screenshot comes back as an image block only.
  const shot = await call("firefox_read", { session: "main", action: "page.screenshot", tabId: 1 });
  assert.deepEqual(shot.content, [{ type: "image", mimeType: "image/jpeg", data: "QUJD" }]);

  // Files leave the machine only from the listed folder.
  const upload = { session: "main", action: "page.upload", tabId: 1, index: 0, snapshot: "s" };
  const sent = await call("firefox_act", { ...upload, paths: [join(folder, "cv.txt")] });
  assert.equal(sent.isError, undefined);
  assert.deepEqual(seen.at(-1).files.map(({ name, type, data }) => [name, type, data]), [["cv.txt", "text/plain", Buffer.from("my cv").toString("base64")]]);
  assert.equal(seen.at(-1).paths, undefined, "paths stay on this machine");
  const stolen = await call("firefox_act", { ...upload, paths: [join(dir, "private.txt")] });
  assert.equal(stolen.isError, true);
  assert.match(stolen.content[0].text, /outside the folders/);
  const batchUpload = await call("firefox_batch", { session: "main", steps: [{ ...upload, paths: [join(dir, "private.txt")] }] });
  assert.equal(batchUpload.isError, true);
  assert.ok(!seen.some((command) => JSON.stringify(command).includes("private")));

  // Writes cannot be sent through the read tool.
  assert.equal((await call("firefox_read", { session: "main", action: "page.click", ...{ tabId: 1, index: 0, snapshot: "s" } })).isError, true);
  const tools = JSON.parse(await new Promise((resolve) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 999, method: "tools/list" }) + "\n");
    output.next().then((line) => resolve(JSON.stringify(JSON.parse(line.value).result.tools.map((tool) => tool.name))));
  }));
  assert.ok(tools.includes("firefox_batch"));
});

test("the agent keeps serving after garbage, odd shapes and a closed pipe", { timeout: 20000 }, async (t) => {
  const child = spawn(process.execPath, [agent], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  t.after(() => child.kill());
  const output = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const ask = async (line) => {
    child.stdin.write(`${line}\n`);
    return JSON.parse((await output.next()).value);
  };
  assert.equal((await ask("not json")).error.code, -32700);
  assert.equal((await ask("null")).error.code, -32600);
  assert.equal((await ask("[1,2]")).error.code, -32600);
  assert.equal((await ask('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":"text"}')).error.code, -32602);
  assert.equal((await ask('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"firefox_batch","arguments":[]}}')).result.isError, true);
  const nullStep = await ask('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"firefox_batch","arguments":{"session":"x","steps":[null]}}}');
  assert.equal(nullStep.result.isError, true);
  const route = await ask('{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"firefox_route","arguments":{"url":{"a":1}}}}');
  assert.equal(route.result.isError, true);
  const alive = await ask('{"jsonrpc":"2.0","id":5,"method":"ping"}');
  assert.deepEqual(alive.result, {});
  assert.equal(child.exitCode, null, "still running");
});
