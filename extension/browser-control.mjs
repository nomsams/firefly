import { validateCommand, webUrl } from "./protocol.mjs";
import { NetworkCapture } from "./network.mjs";

const isWeb = (url) => /^https?:\/\//i.test(url || "");
const publicTab = (tab) => ({
  id: tab.id, windowId: tab.windowId, title: tab.title || "Untitled", url: tab.url || "", active: tab.active
});
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Actions that can open a tab as a side effect (links, popups, Enter on a form).
const OPENS_TABS = new Set(["page.click", "page.dblclick", "page.rightclick", "page.clickAt", "page.key", "page.type"]);
const SETTLE_MS = 200;

// Many commands may run together; a screenshot needs the tab in front, so it runs alone.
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

export class BrowserControl {
  network = new NetworkCapture();
  #gate = new Gate();

  // `windowIds` is one window id or a list of them. The first is where new tabs open by default.
  constructor(windowIds, { remote = false, shareNetwork = false } = {}) {
    const list = [].concat(windowIds);
    this.windowIds = new Set(list);
    this.defaultWindowId = list[0];
    this.remote = remote;
    this.shareNetwork = shareNetwork;
  }

  async #tab(id, pageOnly = false) {
    const tab = await browser.tabs.get(id);
    if (!this.#canUse(tab)) throw new Error("That tab is outside this session.");
    if (pageOnly && !isWeb(tab.url)) throw new Error("Open an HTTP or HTTPS page first.");
    return tab;
  }

  #canUse(tab) {
    return this.windowIds.has(tab.windowId) && !tab.incognito &&
      (!this.remote || isWeb(tab.url) || tab.url === "about:blank");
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
          if (this.#canUse(tab)) found.push(publicTab(tab));
        } catch {
          // The tab closed again.
        }
      }
      return { found, loading };
    };
    return {
      stop: () => api.removeListener(listener),
      async report() {
        await sleep(SETTLE_MS);
        let result = await collect();
        if (result.loading) {
          await sleep(SETTLE_MS);
          result = await collect();
        }
        return result.found;
      }
    };
  }

  run(command, signal) {
    if (!validateCommand(command)) return Promise.reject(new Error("Unsupported browser command."));
    return this.#gate.run(command.action === "page.screenshot", () => this.#execute(command, signal));
  }

  async #screenshot(tabId, signal) {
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
      const image = await browser.tabs.captureTab(tabId, { format: "jpeg", quality: 70 });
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
    if (action.startsWith("network.") && this.remote && !this.shareNetwork) {
      throw new Error("The host did not enable network sharing for this session.");
    }
    switch (action) {
      case "tabs.list": {
        const lists = await Promise.all([...this.windowIds].map((windowId) => browser.tabs.query({ windowId })));
        return lists.flat().filter((tab) => this.#canUse(tab)).map(publicTab);
      }
      case "tabs.create": {
        const windowId = command.windowId ?? this.defaultWindowId;
        if (!this.windowIds.has(windowId)) throw new Error("That window is not part of this session.");
        return publicTab(await browser.tabs.create({
          windowId, url: command.url ? webUrl(command.url) : "about:blank"
        }));
      }
      case "tabs.navigate":
        await this.#tab(tabId);
        signal?.throwIfAborted();
        await browser.tabs.update(tabId, { url: webUrl(command.url) });
        return { message: "Navigating the tab." };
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
        return this.network.read();
      case "network.stop":
        return this.network.stop();
      case "network.start":
        await this.#tab(tabId, true);
        signal?.throwIfAborted();
        return this.network.start(tabId);
      case "page.screenshot":
        return this.#screenshot(tabId, signal);
      default: {
        const tab = await this.#tab(tabId, true);
        try {
          await browser.scripting.executeScript({ target: { tabId }, files: ["keys.js", "page.js"] });
        } catch {
          throw new Error("Firefox could not access this page. Check website access and Firefox's restricted sites.");
        }
        const current = await this.#tab(tabId, true);
        if (current.url !== tab.url) throw new Error("The tab navigated. Inspect the page and try again.");
        signal?.throwIfAborted();
        const watch = OPENS_TABS.has(action) ? this.#watchNewTabs() : undefined;
        try {
          let result = await browser.tabs.sendMessage(tabId, {
            ...command, channel: "browser-desk-page", expectedUrl: tab.url
          }, { frameId: 0 });
          if (!result || result.error) throw new Error(result?.error || "The page changed. Try again.");
          if (action === "page.inspect" || action === "page.wait") {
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
