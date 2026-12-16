import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { commandLane, MAX_TARGETS, NAMED_KEYS, validateCommand } from "../extension/protocol.mjs";

const context = {};
runInNewContext(readFileSync(new URL("../extension/keys.js", import.meta.url), "utf8"), context);
const { keyInfo, pathPoints, NAMED } = context.browserDeskKeys;
const ref = { tabId: 1, snapshot: "s", index: 0 };

test("every page action validates its required arguments", () => {
  for (const action of ["page.click", "page.dblclick", "page.rightclick", "page.hover", "page.scrollTo"]) {
    assert.ok(validateCommand({ action, ...ref }), action);
    assert.ok(!validateCommand({ action, tabId: 1 }), `${action} needs a ref`);
    assert.ok(validateCommand({ action, ...ref, index: MAX_TARGETS - 1 }));
    assert.ok(!validateCommand({ action, ...ref, index: MAX_TARGETS }));
  }
  assert.ok(validateCommand({ action: "page.type", tabId: 1, text: "hello" }));
  assert.ok(validateCommand({ action: "page.type", ...ref, text: "hello", clear: true }));
  assert.ok(!validateCommand({ action: "page.type", tabId: 1, text: "" }));
  assert.ok(!validateCommand({ action: "page.type", tabId: 1, text: "x", index: 1 }), "index needs a snapshot");
  assert.ok(validateCommand({ action: "page.key", tabId: 1, key: "Enter", modifiers: ["ctrl", "shift"] }));
  assert.ok(!validateCommand({ action: "page.key", tabId: 1, key: "Enter", modifiers: ["ctrl", "ctrl"] }));
  assert.ok(!validateCommand({ action: "page.key", tabId: 1, key: "Hyper" }));
  assert.ok(validateCommand({ action: "page.clickAt", tabId: 1, x: 10, y: 20 }));
  assert.ok(!validateCommand({ action: "page.clickAt", tabId: 1, x: -1, y: 20 }));
  assert.ok(validateCommand({ action: "page.wait", tabId: 1, text: "Done", gone: true, timeoutMs: 8000 }));
  assert.ok(!validateCommand({ action: "page.wait", tabId: 1, timeoutMs: 9000 }));
  assert.ok(validateCommand({ action: "page.scroll", tabId: 1, direction: "left", amount: 300 }));
  assert.ok(!validateCommand({ action: "page.scroll", tabId: 1, direction: "sideways" }));
  assert.ok(validateCommand({ action: "page.inspect", tabId: 1, query: "save" }));
  assert.ok(validateCommand({ action: "tabs.back", tabId: 1 }));
  assert.ok(!validateCommand({ action: "page.eval", tabId: 1, code: "1" }));
});

test("commands are ordered per tab and may overlap across tabs", () => {
  assert.equal(commandLane({ action: "page.click", tabId: 4 }), "tab:4");
  assert.equal(commandLane({ action: "tabs.close", tabId: 4 }), "tab:4");
  assert.notEqual(commandLane({ action: "page.click", tabId: 4 }), commandLane({ action: "page.click", tabId: 5 }));
  assert.equal(commandLane({ action: "tabs.list" }), "global");
  assert.equal(commandLane({ action: "network.read" }), "network");
  assert.ok(validateCommand({ action: "tabs.create", url: "https://a.example/", windowId: 3 }));
  assert.ok(!validateCommand({ action: "tabs.create", url: "https://a.example/", windowId: -1 }));
  assert.ok(!validateCommand({ action: "tabs.create", url: "https://a.example/", windowId: "3" }));
});

test("page key helpers agree with the protocol", () => {
  assert.deepEqual([...NAMED], NAMED_KEYS);
  for (const key of NAMED_KEYS) assert.ok(keyInfo(key), key);
  assert.deepEqual({ ...keyInfo("a") }, { key: "a", code: "KeyA", printable: true });
  assert.equal(keyInfo("7").code, "Digit7");
  assert.equal(keyInfo("Space").key, " ");
  assert.equal(keyInfo("ab"), null);
  assert.equal(keyInfo("\u0007"), null);
});

test("pointer paths are deterministic and end on the target", () => {
  const first = pathPoints({ x: 0, y: 0 }, { x: 100, y: 40 }, 4);
  assert.deepEqual(first, pathPoints({ x: 0, y: 0 }, { x: 100, y: 40 }, 4));
  assert.deepEqual({ ...first.at(-1) }, { x: 100, y: 40 });
  assert.equal(first.length, 4);
});
