import assert from "node:assert/strict";
import test from "node:test";
import { commandBudget, commandLane, MAX_BATCH, MAX_UPLOAD_FILES, validateCommand } from "../extension/protocol.mjs";

const ref = { tabId: 1, snapshot: "s", index: 0 };
const ok = (command) => assert.ok(validateCommand(command), JSON.stringify(command));
const bad = (command, why) => assert.ok(!validateCommand(command), why ?? JSON.stringify(command));

test("reading and finding commands validate their options", () => {
  ok({ action: "page.read", tabId: 1 });
  ok({ action: "page.read", tabId: 1, offset: 100, maxChars: 2000, section: "Pricing" });
  bad({ action: "page.read", tabId: 1, maxChars: 10 }, "too small");
  bad({ action: "page.read", tabId: 1, maxChars: 999999 }, "too large");
  bad({ action: "page.read", tabId: 1, offset: -1 });
  ok({ action: "page.find", tabId: 1, query: "save button", role: "button", limit: 5 });
  bad({ action: "page.find", tabId: 1 }, "needs a description");
  bad({ action: "page.find", tabId: 1, query: "x", role: "gizmo" });
});

test("screenshots, network and console reads take bounded options", () => {
  ok({ action: "page.screenshot", tabId: 1, scale: 0.5, quality: 40, region: { x: 0, y: 0, width: 100, height: 50 } });
  ok({ action: "page.screenshot", tabId: 1, ...ref });
  bad({ action: "page.screenshot", tabId: 1, scale: 2 });
  bad({ action: "page.screenshot", tabId: 1, quality: 5 });
  bad({ action: "page.screenshot", tabId: 1, region: { x: 0, y: 0, width: 0, height: 5 } });
  ok({ action: "network.read", urlContains: "/api/", limit: 10, clear: true });
  ok({ action: "console.start", tabId: 1 });
  ok({ action: "console.read", tabId: 1, contains: "oops", onlyErrors: true, limit: 20, clear: true });
  ok({ action: "console.stop", tabId: 1 });
  bad({ action: "console.read" }, "needs a tab");
});

test("drag, select, upload and modifiers validate", () => {
  ok({ action: "page.drag", ...ref, toIndex: 2 });
  ok({ action: "page.drag", tabId: 1, x: 5, y: 6, toX: 50, toY: 60 });
  bad({ action: "page.drag", ...ref }, "needs a destination");
  ok({ action: "page.selectText", ...ref });
  ok({ action: "page.click", ...ref, modifiers: ["ctrl"] });
  bad({ action: "page.click", ...ref, modifiers: ["hyper"] });
  const file = { name: "a.txt", type: "text/plain", data: "aGk=" };
  ok({ action: "page.upload", ...ref, files: [file] });
  bad({ action: "page.upload", ...ref, files: [] });
  bad({ action: "page.upload", ...ref, files: Array(MAX_UPLOAD_FILES + 1).fill(file) });
  bad({ action: "page.upload", ...ref, files: [{ ...file, name: "../a.txt" }], }, "no path separators in names");
  bad({ action: "page.upload", ...ref, files: [{ ...file, data: "not base64!" }] });
  ok({ action: "page.click", ...ref, summary: "Press save" });
  bad({ action: "page.click", ...ref, summary: "x".repeat(500) });
});

test("batches validate every step, cannot nest and get more time than one command", () => {
  const steps = [{ action: "tabs.list" }, { action: "page.scroll", tabId: 1, direction: "down" }];
  ok({ action: "batch", steps });
  ok({ action: "batch", steps, continueOnError: true, summary: "Tour" });
  bad({ action: "batch", steps: [] });
  bad({ action: "batch", steps: Array(MAX_BATCH + 1).fill({ action: "tabs.list" }) });
  bad({ action: "batch", steps: [{ action: "tabs.list" }, { action: "page.click", tabId: 1 }] }, "a bad step spoils the batch");
  bad({ action: "batch", steps: [{ action: "batch", steps }] }, "no nesting");
  assert.ok(commandBudget({ action: "batch", steps }) > commandBudget({ action: "tabs.list" }));
  assert.equal(commandLane({ action: "page.click", ...ref }), commandLane({ action: "page.read", tabId: 1 }));
  assert.notEqual(commandLane({ action: "page.read", tabId: 2 }), commandLane({ action: "page.read", tabId: 1 }));
});

import { BATCH_MS, COMMAND_MS } from "../extension/protocol.mjs";

test("the last step of a batch always ends before the host's watchdog fires", () => {
  const worstStep = commandBudget({ action: "page.screenshot", tabId: 1 });
  assert.ok(BATCH_MS + worstStep + 1000 < commandBudget({ action: "batch" }) + 1000);
  assert.ok(COMMAND_MS > 0);
});
