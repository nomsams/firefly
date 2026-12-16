import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserControl } from "../extension/browser-control.mjs";

const original = { id: 1, windowId: 2, url: "https://example.com/", active: true };

function useBrowser(t, api) {
  globalThis.browser = api;
  t.after(() => { delete globalThis.browser; });
}

test("closing the last remote tab keeps the shared window open", async (t) => {
  const calls = [];
  useBrowser(t, {
    tabs: {
      get: async () => original,
      query: async () => [original],
      create: async (properties) => calls.push(properties),
      remove: async (id) => calls.push(id)
    }
  });
  const control = new BrowserControl(2, { remote: true });
  await control.run({ action: "tabs.close", tabId: 1 });
  assert.deepEqual(calls, [{ windowId: 2, url: "about:blank", active: false }, 1]);
});

test("a page command stops if the tab leaves its shared window while the script loads", async (t) => {
  const tab = { ...original };
  const sendMessage = t.mock.fn();
  useBrowser(t, {
    tabs: { get: async () => ({ ...tab }), sendMessage },
    scripting: { executeScript: async () => { tab.windowId = 3; } }
  });
  const control = new BrowserControl(2, { remote: true });
  await assert.rejects(
    control.run({ action: "page.click", tabId: 1, index: 0, snapshot: "observed" }),
    /outside this session/
  );
  assert.equal(sendMessage.mock.callCount(), 0);
});
