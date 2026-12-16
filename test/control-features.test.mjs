import assert from "node:assert/strict";
import { test } from "node:test";
import { BrowserControl } from "../extension/browser-control.mjs";

const tab = (id, windowId, url, extra = {}) => ({ id, windowId, title: `Tab ${id}`, url, active: false, ...extra });

function fakeFirefox(tabs, { send } = {}) {
  const calls = [];
  const listeners = new Set();
  const messages = [];
  const api = {
    calls, messages, listeners, tabs,
    tabs_: null,
    tabs: {
      get: async (id) => {
        const found = tabs.find((item) => item.id === id);
        if (!found) throw new Error("No tab");
        return { ...found };
      },
      query: async ({ windowId, active } = {}) => tabs.filter((item) =>
        (windowId === undefined || item.windowId === windowId) && (active === undefined || item.active === active)),
      create: async (properties) => {
        const created = tab(100 + calls.length, properties.windowId, properties.url);
        tabs.push(created);
        calls.push(["create", properties]);
        return created;
      },
      update: async (id, properties) => {
        calls.push(["update", id, properties]);
        if (properties.active) for (const item of tabs) if (item.windowId === tabs.find((x) => x.id === id).windowId) item.active = item.id === id;
      },
      reload: async (id) => { calls.push(["reload", id]); },
      remove: async (id) => { calls.push(["remove", id]); },
      captureTab: async (id, details) => { calls.push(["capture", id, details]); return "data:image/jpeg;base64,AAAA"; },
      sendMessage: async (id, message) => {
        messages.push(message);
        return send ? send(message) : { message: "done" };
      },
      onCreated: { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) }
    },
    scripting: { executeScript: async () => {} }
  };
  delete api.tabs_;
  return api;
}

function use(t, api) {
  globalThis.browser = api;
  t.after(() => { delete globalThis.browser; });
}

const github = "https://github.com/x";
const docs = "https://docs.example/a";

test("a batch runs its steps in order, stops at the first failure and can continue", async (t) => {
  const tabs = [tab(1, 2, docs, { active: true })];
  use(t, fakeFirefox(tabs));
  const control = new BrowserControl(2);
  const done = await control.run({ action: "batch", steps: [{ action: "tabs.list" }, { action: "page.scroll", tabId: 1, direction: "down" }] });
  assert.equal(done.completed, 2);
  assert.deepEqual(done.results.map((entry) => entry.ok), [true, true]);
  const stopped = await control.run({ action: "batch", steps: [{ action: "tabs.reload", tabId: 99 }, { action: "tabs.list" }] });
  assert.equal(stopped.completed, 1);
  assert.equal(stopped.total, 2);
  assert.equal(stopped.results[0].ok, false);
  const went = await control.run({ action: "batch", continueOnError: true, steps: [{ action: "tabs.reload", tabId: 99 }, { action: "tabs.list" }] });
  assert.deepEqual(went.results.map((entry) => entry.ok), [false, true]);
  await assert.rejects(control.run({ action: "batch", steps: [{ action: "batch", steps: [{ action: "tabs.list" }] }] }), /Unsupported/);
  await assert.rejects(control.run({ action: "batch", steps: [] }), /Unsupported/);
});

test("steps inside a batch are logged with their summaries and the batch is not logged twice", async (t) => {
  use(t, fakeFirefox([tab(1, 2, docs, { active: true })]));
  let changes = 0;
  const control = new BrowserControl(2, { onChange: () => { changes += 1; } });
  await control.run({ action: "batch", summary: "Look around", steps: [{ action: "tabs.list", summary: "List tabs" }, { action: "tabs.reload", tabId: 1 }] });
  assert.deepEqual(control.activity.map((entry) => [entry.action, entry.summary ?? "", entry.ok]), [["tabs.list", "List tabs", true], ["tabs.reload", "", true]]);
  assert.ok(changes > 0);
  const typed = control.activity;
  await control.run({ action: "page.type", tabId: 1, text: "secret words" });
  assert.equal(typed.at(-1).detail, "12 characters", "typed text is never copied into the log");
});

test("in ask mode a site needs approval, and approval is per host, covers subdomains and expires", async (t) => {
  const tabs = [tab(1, 2, github, { active: true }), tab(2, 2, docs), tab(3, 2, "about:blank")];
  use(t, fakeFirefox(tabs));
  const control = new BrowserControl(2, { remote: true, siteMode: "ask", allowedSites: ["docs.example"] });
  assert.deepEqual((await control.run({ action: "tabs.list" })).map((entry) => entry.id), [2, 3], "unapproved tabs are not listed");
  await assert.rejects(control.run({ action: "page.inspect", tabId: 1 }), /not approved github\.com yet.*sidebar/);
  assert.deepEqual(control.pendingSites().map((entry) => entry.host), ["github.com"]);
  await assert.rejects(control.run({ action: "tabs.create", url: "https://gist.github.com/" }), /not approved gist\.github\.com/);
  await assert.rejects(control.run({ action: "tabs.navigate", tabId: 2, url: "https://github.com/" }), /not approved github\.com/);
  await assert.rejects(control.run({ action: "tabs.close", tabId: 1 }), /not approved/);
  assert.ok((await control.run({ action: "tabs.create", url: "https://sub.docs.example/" })).id, "a subdomain of an approved site is covered");
  control.approve("github.com", 80);
  assert.equal(control.pendingSites().length, 0);
  assert.ok((await control.run({ action: "tabs.create", url: "https://gist.github.com/" })).id);
  assert.ok((await control.run({ action: "tabs.list" })).some((entry) => entry.id === 1));
  await new Promise((resolve) => setTimeout(resolve, 120));
  await assert.rejects(control.run({ action: "tabs.reload", tabId: 1 }), /not approved github\.com/, "the approval expired");
  control.deny("github.com");
  assert.equal(control.pendingSites().length, 0);
  control.approve("github.com");
  control.revoke("github.com");
  assert.deepEqual(control.approvedSites().map((entry) => entry.host).sort(), ["docs.example"]);
});

test("any-website mode and local control never ask", async (t) => {
  use(t, fakeFirefox([tab(1, 2, github, { active: true })]));
  assert.ok((await new BrowserControl(2, { remote: true, siteMode: "any" }).run({ action: "tabs.list" })).length);
  assert.ok((await new BrowserControl(2, { siteMode: "ask" }).run({ action: "tabs.list" })).length, "only remote sessions are limited");
});

test("tab scope own shows only tabs the controller opened, was handed or got from a click", async (t) => {
  const tabs = [tab(1, 2, docs, { active: true }), tab(2, 2, docs)];
  const api = fakeFirefox(tabs);
  use(t, api);
  const control = new BrowserControl(2, { remote: true, tabScope: "own" });
  assert.deepEqual(await control.run({ action: "tabs.list" }), []);
  await assert.rejects(control.run({ action: "tabs.reload", tabId: 1 }), /outside this session/);
  const created = await control.run({ action: "tabs.create", url: "https://new.example/" });
  assert.deepEqual((await control.run({ action: "tabs.list" })).map((entry) => entry.id), [created.id]);
  control.handOver(1);
  assert.deepEqual((await control.run({ action: "tabs.list" })).map((entry) => entry.id).sort(), [1, created.id].sort());
  api.tabs.sendMessage = async () => {
    const popup = tab(77, 2, "https://popup.example/");
    tabs.push(popup);
    for (const fn of api.listeners) fn(popup);
    return { message: "Clicked." };
  };
  const clicked = await control.run({ action: "page.click", tabId: 1, index: 0, snapshot: "s" });
  assert.deepEqual(clicked.newTabs.map((entry) => entry.id), [77]);
  assert.ok((await control.run({ action: "tabs.list" })).some((entry) => entry.id === 77), "the popup is now the controller's");
});

test("a tab opened by a click on an unapproved site is reported without its address", async (t) => {
  const tabs = [tab(1, 2, docs, { active: true })];
  const api = fakeFirefox(tabs);
  use(t, api);
  api.tabs.sendMessage = async () => {
    const popup = tab(77, 2, "https://secret-site.example/private");
    tabs.push(popup);
    for (const fn of api.listeners) fn(popup);
    return { message: "Clicked." };
  };
  const control = new BrowserControl(2, { remote: true, siteMode: "ask", allowedSites: ["docs.example"] });
  const result = await control.run({ action: "page.click", tabId: 1, index: 0, snapshot: "s" });
  assert.equal(result.newTabs[0].url, "(site not approved)");
  assert.ok(!JSON.stringify(result).includes("secret-site"));
});

test("pausing refuses every command until it is resumed", async (t) => {
  use(t, fakeFirefox([tab(1, 2, docs, { active: true })]));
  const control = new BrowserControl(2, { remote: true });
  control.setPaused(true);
  await assert.rejects(control.run({ action: "tabs.list" }), /paused control/);
  await assert.rejects(control.run({ action: "batch", steps: [{ action: "tabs.list" }] }), /paused control/);
  control.setPaused(false);
  assert.equal((await control.run({ action: "tabs.list" })).length, 1);
});

test("uploads and console or HTTP capture need the host's consent for remote sessions only", async (t) => {
  const tabs = [tab(1, 2, docs, { active: true })];
  const upload = { action: "page.upload", tabId: 1, index: 0, snapshot: "s", files: [{ name: "a.txt", data: "aGk=" }] };
  use(t, fakeFirefox(tabs));
  const closed = new BrowserControl(2, { remote: true });
  await assert.rejects(closed.run(upload), /did not allow file uploads/);
  await assert.rejects(closed.run({ action: "console.start", tabId: 1 }), /did not enable HTTP and console sharing/);
  await assert.rejects(closed.run({ action: "network.read" }), /did not enable HTTP and console sharing/);
  const open = new BrowserControl(2, { remote: true, allowUploads: true, shareNetwork: true });
  assert.equal((await open.run(upload)).message, "done");
  assert.equal((await open.run({ action: "console.start", tabId: 1 })).message, "done");
  assert.equal((await new BrowserControl(2).run(upload)).message, "done", "local control is the user themselves");
});

test("screenshots can be scaled, cropped to a region or to one control", async (t) => {
  const tabs = [tab(1, 2, docs, { active: true })];
  const api = fakeFirefox(tabs, {
    send: (message) => message.action === "page.metrics"
      ? { scrollX: 10, scrollY: 300, dpr: 2, ...(message.index !== undefined ? { rect: { x: 50, y: 400, width: 120, height: 30 } } : {}) }
      : { message: "ok" }
  });
  use(t, api);
  const control = new BrowserControl(2);
  const details = async (command) => {
    api.calls.length = 0;
    await control.run({ action: "page.screenshot", tabId: 1, ...command });
    return api.calls.find((call) => call[0] === "capture")[2];
  };
  assert.deepEqual(await details({}), { format: "jpeg", quality: 70 });
  assert.deepEqual(await details({ scale: 0.5, quality: 40 }), { format: "jpeg", quality: 40, scale: 0.5 });
  assert.deepEqual(await details({ region: { x: 5, y: 6, width: 100, height: 80 }, scale: 0.5 }),
    { format: "jpeg", quality: 70, rect: { x: 15, y: 306, width: 100, height: 80 }, scale: 1 }, "regions are viewport pixels turned into page pixels; scale follows the display density");
  assert.deepEqual(await details({ index: 3, snapshot: "s" }), { format: "jpeg", quality: 70, rect: { x: 50, y: 400, width: 120, height: 30 } });
  assert.equal(api.messages.at(-1).action, "page.metrics");
});

test("a failing display or a flood of site requests cannot break control", async (t) => {
  const tabs = [tab(1, 2, docs, { active: true })];
  use(t, fakeFirefox(tabs));
  const control = new BrowserControl(2, { remote: true, siteMode: "ask", onChange: () => { throw new Error("sidebar broke"); } });
  control.approve("docs.example");
  assert.equal((await control.run({ action: "tabs.list" })).length, 1, "a throwing onChange does not fail the command");
  for (let n = 0; n < 60; n += 1) {
    await control.run({ action: "tabs.create", url: `https://site${n}.example/` }).catch(() => {});
  }
  assert.ok(control.pendingSites().length <= 20, "pending requests are capped");
  assert.equal(control.pendingSites().at(-1).host, "site59.example", "the newest request is kept");
});
