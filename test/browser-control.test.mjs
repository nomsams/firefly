import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserControl, Gate } from "../extension/browser-control.mjs";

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

const tab = (id, windowId, extra = {}) => ({ id, windowId, title: `Tab ${id}`, url: `https://site${id}.example/`, active: false, ...extra });

function fakeFirefox(tabs) {
  const calls = [];
  const listeners = new Set();
  return {
    calls, listeners,
    tabs: {
      get: async (id) => {
        const found = tabs.find((item) => item.id === id);
        if (!found) throw new Error("No tab");
        return { ...found };
      },
      query: async ({ windowId, active } = {}) => tabs.filter((item) =>
        (windowId === undefined || item.windowId === windowId) && (active === undefined || item.active === active)),
      create: async (properties) => { calls.push(["create", properties]); return tab(99, properties.windowId, { url: properties.url }); },
      update: async (id, properties) => {
        calls.push(["update", id, properties]);
        if (properties.active) for (const item of tabs) if (item.windowId === tabs.find((x) => x.id === id).windowId) item.active = item.id === id;
      },
      captureTab: async (id) => { calls.push(["capture", id]); return "data:image/jpeg;base64,AAAA"; },
      sendMessage: async () => ({ message: "Clicked." }),
      onCreated: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) }
    },
    scripting: { executeScript: async () => {} }
  };
}

test("shares several windows, labels tabs with their window and refuses everything else", async (t) => {
  const tabs = [tab(1, 2, { active: true }), tab(2, 3), tab(3, 4), tab(4, 2, { incognito: true })];
  const api = fakeFirefox(tabs);
  useBrowser(t, api);
  const control = new BrowserControl([2, 3]);
  const listed = await control.run({ action: "tabs.list" });
  assert.deepEqual(listed.map((item) => [item.id, item.windowId]), [[1, 2], [2, 3]]);
  await control.run({ action: "tabs.create", url: "https://new.example/" });
  await control.run({ action: "tabs.create", url: "https://new.example/", windowId: 3 });
  assert.deepEqual(api.calls.map((call) => call[1].windowId), [2, 3]);
  await assert.rejects(control.run({ action: "tabs.create", url: "https://new.example/", windowId: 4 }), /not part of this session/);
  await assert.rejects(control.run({ action: "tabs.reload", tabId: 3 }), /outside this session/);
  await assert.rejects(control.run({ action: "tabs.reload", tabId: 4 }), /outside this session/);
});

test("a click reports the tabs it opened and nothing else", async (t) => {
  const tabs = [tab(1, 2, { active: true }), tab(7, 2), tab(8, 5)];
  const api = fakeFirefox(tabs);
  api.tabs.sendMessage = async () => {
    for (const fn of api.listeners) {
      fn(tabs[1]);
      fn(tabs[2]);
    }
    return { message: "Clicked." };
  };
  useBrowser(t, api);
  const control = new BrowserControl(2);
  const result = await control.run({ action: "page.click", tabId: 1, index: 0, snapshot: "s" });
  assert.deepEqual(result.newTabs.map((item) => item.id), [7], "tabs in unshared windows are not reported");
  assert.equal(api.listeners.size, 0, "the watcher is removed");
  api.tabs.sendMessage = async () => ({ message: "Clicked." });
  assert.equal((await control.run({ action: "page.hover", tabId: 1, index: 0, snapshot: "s" })).newTabs, undefined);
  assert.equal((await control.run({ action: "page.click", tabId: 1, index: 0, snapshot: "s" })).newTabs, undefined);
});

test("a screenshot of a background tab brings it forward and then restores the previous tab", async (t) => {
  const tabs = [tab(1, 2, { active: true }), tab(2, 2)];
  const api = fakeFirefox(tabs);
  useBrowser(t, api);
  const control = new BrowserControl(2);
  const shot = await control.run({ action: "page.screenshot", tabId: 2 });
  assert.match(shot.image, /^data:image\/jpeg/);
  assert.deepEqual(api.calls, [["update", 2, { active: true }], ["capture", 2], ["update", 1, { active: true }]]);

  assert.equal(tabs[0].active, true, "the original tab is in front again");
  api.calls.length = 0;
  await control.run({ action: "page.screenshot", tabId: 1 });
  assert.deepEqual(api.calls, [["capture", 1]], "the front tab is captured without switching");

  api.tabs.captureTab = async () => { throw new Error("capture failed"); };
  api.calls.length = 0;
  await assert.rejects(control.run({ action: "page.screenshot", tabId: 2 }), /capture failed/);
  assert.deepEqual(api.calls, [["update", 2, { active: true }], ["update", 1, { active: true }]], "the previous tab is restored after a failure");
});

test("commands run side by side but a screenshot waits for them and runs alone", async () => {
  const events = [];
  const gate = new Gate();
  const task = (name, ms) => async () => {
    events.push(`start ${name}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    events.push(`end ${name}`);
  };
  await Promise.all([
    gate.run(false, task("a", 80)),
    gate.run(false, task("b", 40)),
    gate.run(true, task("shot", 20)),
    gate.run(false, task("c", 20))
  ]);
  assert.deepEqual(events.slice(0, 2), ["start a", "start b"], "shared tasks overlap");
  assert.ok(events.indexOf("start shot") > events.indexOf("end a") && events.indexOf("start shot") > events.indexOf("end b"));
  assert.ok(events.indexOf("start c") > events.indexOf("end shot"), "later commands do not jump the waiting screenshot");
});
