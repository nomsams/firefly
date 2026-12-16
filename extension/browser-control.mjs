import { BATCH_MS, validateCommand, webUrl } from "./protocol.mjs";
import { NetworkCapture } from "./network.mjs";

const isWeb = (url) => /^https?:\/\//i.test(url || "");
const publicTab = (tab) => ({
  id: tab.id, windowId: tab.windowId, title: tab.title || "Untitled", url: tab.url || "", active: tab.active
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const hostname = (url) => {
  try {
    return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return "";
  }
};
const covers = (pattern, name) => name === pattern || name.endsWith(`.${pattern}`);

// Actions that can open a tab as a side effect (links, popups, Enter on a form).
const OPENS_TABS = new Set(["page.click", "page.dblclick", "page.rightclick", "page.clickAt", "page.key", "page.type", "page.drag"]);
const SETTLE_MS = 200;
const MAX_PENDING_SITES = 20;
export const LOG_LIMIT = 60;

// Many commands may run together; a screenshot or a batch needs the browser to itself, so it runs alone.
export class Gate {
  #readers = 0;
  #writer = false;
  #waiting = [];

  #grant() {
    while (this.#waiting.length) {
      const next = this.#waiting[0];
      if (next.exclusive ? this.#writer || this.#readers : this.#writer) return;
      this.#waiting.shift();
      if (next.exclusive) this.#writer = true;
      else this.#readers += 1;
      next.resolve();
    }
  }

  async run(exclusive, task) {
    await new Promise((resolve) => {
      this.#waiting.push({ exclusive, resolve });
      this.#grant();
    });
    try {
      return await task();
    } finally {
      if (exclusive) this.#writer = false;
      else this.#readers -= 1;
      this.#grant();
    }
  }
}

// A one-line description of what a command did, for the host's activity log. It never repeats typed values.
function describe(command) {
  switch (command.action) {
    case "tabs.create":
    case "tabs.navigate": {
      try {
        const url = new URL(command.url);
        return `${url.origin}${url.pathname}`.slice(0, 120);
      } catch {
        return "";
      }
    }
    case "page.type":
    case "page.fill":
      return `${(command.text ?? command.value ?? "").length} characters`;
    case "page.key":
      return [...(command.modifiers ?? []), command.key].join("+");
    case "page.find":
      return command.query.slice(0, 60);
    case "page.upload":
      return command.files.map((file) => file.name).join(", ").slice(0, 100);
    case "batch":
      return `${command.steps.length} steps`;
    default:
      return "";
  }
}

export class BrowserControl {
  network = new NetworkCapture();
  paused = false;
  #gate = new Gate();
  #approved = new Map();
  #pending = new Map();
  #owned = new Set();
  #log = [];

  // `windowIds` is one window id or a list of them. The first is where new tabs open by default.
  constructor(windowIds, options = {}) {
    const list = [].concat(windowIds);
    this.windowIds = new Set(list);
    this.defaultWindowId = list[0];
    this.remote = Boolean(options.remote);
    this.shareNetwork = Boolean(options.shareNetwork);
    this.allowUploads = Boolean(options.allowUploads);
    this.siteMode = options.siteMode === "ask" ? "ask" : "any";
    this.tabScope = options.tabScope === "own" ? "own" : "window";
    this.onChange = typeof options.onChange === "function" ? () => { try { options.onChange(); } catch { /* the display must not break control */ } } : undefined;
    for (const site of options.allowedSites ?? []) this.approve(site, Infinity, true);
  }

  // ---- What the person sharing has allowed -----------------------------------

  approve(site, ms = Infinity, quiet = false) {
    const host = hostname(`https://${site}`) || String(site).toLowerCase();
    this.#approved.set(host, ms === Infinity ? Infinity : Date.now() + ms);
    // Requests for this site and its subdomains are answered by the same approval.
    for (const waiting of this.#pending.keys()) if (covers(host, waiting)) this.#pending.delete(waiting);
    if (!quiet) this.onChange?.();
  }

  deny(host) {
    this.#pending.delete(host);
    this.onChange?.();
  }

  revoke(host) {
    this.#approved.delete(host);
    this.onChange?.();
  }

  pendingSites() {
    return [...this.#pending.values()];
  }

  approvedSites() {
    this.#expire();
    return [...this.#approved.entries()].map(([host, until]) => ({ host, until }));
  }

  setPaused(flag) {
    this.paused = Boolean(flag);
    this.onChange?.();
  }

  handOver(tabId) {
    this.#owned.add(tabId);
    this.onChange?.();
  }

  get activity() {
    return this.#log;
  }

  #expire() {
    const now = Date.now();
    for (const [host, until] of this.#approved) if (until <= now) this.#approved.delete(host);
  }

  #isApproved(host) {
    this.#expire();
    for (const pattern of this.#approved.keys()) if (covers(pattern, host)) return true;
    return false;
  }

  // In "ask" mode a site must be approved before the controller can touch it.
  #checkSite(url) {
    if (!this.remote || this.siteMode !== "ask" || !isWeb(url)) return;
    const host = hostname(url);
    if (!host || this.#isApproved(host)) return;
    if (!this.#pending.has(host)) {
      // A controller that tries endless sites cannot flood the sidebar: only the newest requests are kept.
      while (this.#pending.size >= MAX_PENDING_SITES) this.#pending.delete(this.#pending.keys().next().value);
      this.#pending.set(host, { host, since: Date.now() });
      this.onChange?.();
    }
    throw new Error(`The person sharing this browser has not approved ${host} yet. Ask them to approve it in the Browser Desk sidebar (Connection), then try again.`);
  }

  #siteAllowed(url) {
    return !this.remote || this.siteMode !== "ask" || !isWeb(url) || this.#isApproved(hostname(url));
  }

  // ---- Tabs ---------------------------------------------------------------------

  async #tab(id, pageOnly = false) {
    const tab = await browser.tabs.get(id);
    if (!this.#canUse(tab)) throw new Error("That tab is outside this session.");
    this.#checkSite(tab.url);
    if (pageOnly && !isWeb(tab.url)) throw new Error("Open an HTTP or HTTPS page first.");
    return tab;
  }

  #canUse(tab, scoped = true) {
    return this.windowIds.has(tab.windowId) && !tab.incognito &&
      (!this.remote || isWeb(tab.url) || tab.url === "about:blank") &&
      (!scoped || !this.remote || this.tabScope === "window" || this.#owned.has(tab.id));
  }

  // Collects tabs that open while an action runs, such as target=_blank links and popups.
  #watchNewTabs() {
    const api = browser.tabs.onCreated;
    if (!api) return undefined;
    const ids = new Set();
    const listener = (tab) => {
      if (this.windowIds.has(tab.windowId)) ids.add(tab.id);
    };
    api.addListener(listener);
    const collect = async () => {
      const found = [];
      let loading = false;
      for (const id of ids) {
        try {
          const tab = await browser.tabs.get(id);
          if (!tab.url) loading = true;
          if (this.#canUse(tab, false)) found.push(tab);
        } catch {
          // The tab closed again.
        }
      }
      return { found, loading };
    };
    return {
      stop: () => api.removeListener(listener),
      report: async () => {
        await sleep(SETTLE_MS);
        let result = await collect();
        if (result.loading) {
          await sleep(SETTLE_MS);
          result = await collect();
        }
        return result.found.map((tab) => {
          this.#owned.add(tab.id);
          // The address of a site that is not approved stays with the person sharing.
          return this.#siteAllowed(tab.url) ? publicTab(tab) : { id: tab.id, windowId: tab.windowId, title: "", url: "(site not approved)", active: tab.active };
        });
      }
    };
  }

  // ---- Running commands ----------------------------------------------------------

  run(command, signal) {
    if (!validateCommand(command)) return Promise.reject(new Error("Unsupported browser command."));
    const exclusive = command.action === "page.screenshot" || command.action === "batch";
    return this.#gate.run(exclusive, () => this.#logged(command, signal));
  }

  async #logged(command, signal) {
    if (this.paused) throw new Error("The person sharing this browser paused control. Ask them to resume.");
    let detail = "";
    try {
      detail = describe(command);
    } catch {
      // A description is only a convenience.
    }
    const entry = { at: Date.now(), action: command.action, tabId: command.tabId, summary: command.summary, detail };
    try {
      const result = await this.#execute(command, signal);
      entry.ok = true;
      return result;
    } catch (error) {
      entry.ok = false;
      entry.error = String(error.message).slice(0, 200);
      throw error;
    } finally {
      if (command.action !== "batch") {
        this.#log.push(entry);
        if (this.#log.length > LOG_LIMIT) this.#log.shift();
        this.onChange?.();
      }
    }
  }

  // Loads the page script, checks the tab did not move, and sends it one message.
  async #page(tab, message) {
    try {
      await browser.scripting.executeScript({ target: { tabId: tab.id }, files: ["keys.js", "reader.js", "page.js"] });
    } catch {
      throw new Error("Firefox could not access this page. Check website access and Firefox's restricted sites.");
    }
    const current = await this.#tab(tab.id, true);
    if (current.url !== tab.url) throw new Error("The tab navigated. Inspect the page and try again.");
    const result = await browser.tabs.sendMessage(tab.id, {
      ...message, channel: "browser-desk-page", expectedUrl: tab.url
    }, { frameId: 0 });
    if (!result || result.error) throw new Error(result?.error || "The page changed. Try again.");
    return result;
  }

  async #screenshot(command, signal) {
    const { tabId } = command;
    const tab = await this.#tab(tabId, true);
    signal?.throwIfAborted();
    let restore;
    if (!tab.active) {
      const [front] = await browser.tabs.query({ windowId: tab.windowId, active: true });
      await browser.tabs.update(tabId, { active: true });
      if (front && front.id !== tabId) restore = front.id;
      await sleep(250);
    }
    try {
      signal?.throwIfAborted();
      const details = { format: "jpeg", quality: command.quality ?? 70 };
      let density = globalThis.devicePixelRatio || 1;
      if (command.region || command.index !== undefined) {
        const metrics = await this.#page(tab, command.index !== undefined
          ? { action: "page.metrics", index: command.index, snapshot: command.snapshot }
          : { action: "page.metrics" });
        density = metrics.dpr || density;
        details.rect = command.region
          ? { x: metrics.scrollX + command.region.x, y: metrics.scrollY + command.region.y, width: command.region.width, height: command.region.height }
          : metrics.rect;
        await sleep(60);
      }
      if (command.scale) details.scale = Math.max(0.1, command.scale * density);
      const image = await browser.tabs.captureTab(tabId, details);
      const current = await this.#tab(tabId, true);
      if (current.url !== tab.url) throw new Error("The tab navigated during capture. Try again.");
      return { image, title: current.title };
    } finally {
      if (restore !== undefined) await browser.tabs.update(restore, { active: true }).catch(() => {});
    }
  }

  async #execute(command, signal) {
    signal?.throwIfAborted();
    const { action, tabId } = command;
    if ((action.startsWith("network.") || action.startsWith("console.")) && this.remote && !this.shareNetwork) {
      throw new Error("The host did not enable HTTP and console sharing for this session.");
    }
    if (action === "page.upload" && this.remote && !this.allowUploads) {
      throw new Error("The person sharing this browser did not allow file uploads.");
    }
    switch (action) {
      case "batch": {
        const deadline = Date.now() + BATCH_MS;
        const results = [];
        for (const step of command.steps) {
          if (Date.now() > deadline) {
            results.push({ ok: false, error: "The batch time limit was reached." });
            break;
          }
          signal?.throwIfAborted();
          try {
            results.push({ ok: true, result: await this.#logged(step, signal) });
          } catch (error) {
            results.push({ ok: false, error: error.message });
            if (!command.continueOnError) break;
          }
        }
        return { results, completed: results.length, total: command.steps.length };
      }
      case "tabs.list": {
        const lists = await Promise.all([...this.windowIds].map((windowId) => browser.tabs.query({ windowId })));
        return lists.flat().filter((tab) => this.#canUse(tab) && this.#siteAllowed(tab.url)).map(publicTab);
      }
      case "tabs.create": {
        const windowId = command.windowId ?? this.defaultWindowId;
        if (!this.windowIds.has(windowId)) throw new Error("That window is not part of this session.");
        const url = command.url ? webUrl(command.url) : "about:blank";
        this.#checkSite(url);
        const tab = await browser.tabs.create({ windowId, url });
        this.#owned.add(tab.id);
        return publicTab(tab);
      }
      case "tabs.navigate": {
        await this.#tab(tabId);
        const url = webUrl(command.url);
        this.#checkSite(url);
        signal?.throwIfAborted();
        await browser.tabs.update(tabId, { url });
        return { message: "Navigating the tab." };
      }
      case "tabs.switch":
        await this.#tab(tabId);
        signal?.throwIfAborted();
        await browser.tabs.update(tabId, { active: true });
        return { message: "Tab switched." };
      case "tabs.close": {
        const tab = await this.#tab(tabId);
        if (this.remote) {
          const tabs = await browser.tabs.query({ windowId: tab.windowId });
          if (tabs.length === 1 && tabs[0].id === tabId) {
            signal?.throwIfAborted();
            await browser.tabs.create({ windowId: tab.windowId, url: "about:blank", active: false });
          }
          await this.#tab(tabId);
        }
        signal?.throwIfAborted();
        if (this.network.tabId === tabId) this.network.reset();
        await browser.tabs.remove(tabId);
        return { message: "Tab closed." };
      }
      case "tabs.reload":
        await this.#tab(tabId, true);
        signal?.throwIfAborted();
        await browser.tabs.reload(tabId);
        return { message: "Reloading the tab." };
      case "tabs.back":
      case "tabs.forward":
        await this.#tab(tabId, true);
        signal?.throwIfAborted();
        try {
          await (action === "tabs.back" ? browser.tabs.goBack(tabId) : browser.tabs.goForward(tabId));
        } catch {
          throw new Error(`Firefox has no page to go ${action === "tabs.back" ? "back" : "forward"} to in this tab.`);
        }
        return { message: action === "tabs.back" ? "Went back." : "Went forward." };
      case "network.read":
        return this.network.read(command);
      case "network.stop":
        return this.network.stop();
      case "network.start":
        await this.#tab(tabId, true);
        signal?.throwIfAborted();
        return this.network.start(tabId);
      case "page.screenshot":
        return this.#screenshot(command, signal);
      default: {
        const tab = await this.#tab(tabId, true);
        signal?.throwIfAborted();
        const watch = OPENS_TABS.has(action) ? this.#watchNewTabs() : undefined;
        try {
          let result = await this.#page(tab, command);
          if (action === "page.inspect" || action === "page.wait" || action === "page.read" || action === "page.find") {
            const after = await this.#tab(tabId, true);
            if (after.url !== tab.url) throw new Error("The tab navigated. Inspect the page and try again.");
          }
          const opened = await watch?.report();
          if (opened?.length) result = { ...result, newTabs: opened };
          return result;
        } finally {
          watch?.stop();
        }
      }
    }
  }
}
