import { validateCommand, webUrl } from "./protocol.mjs";
import { NetworkCapture } from "./network.mjs";

const isWeb = (url) => /^https?:\/\//i.test(url || "");
const publicTab = (tab) => ({
  id: tab.id, title: tab.title || "Untitled", url: tab.url || "", active: tab.active
});

export class BrowserControl {
  network = new NetworkCapture();

  constructor(windowId, { remote = false, shareNetwork = false } = {}) {
    this.windowId = windowId;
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
    return tab.windowId === this.windowId && !tab.incognito &&
      (!this.remote || isWeb(tab.url) || tab.url === "about:blank");
  }

  async run(command, signal) {
    if (!validateCommand(command)) throw new Error("Unsupported browser command.");
    signal?.throwIfAborted();
    const { action, tabId } = command;
    if (action.startsWith("network.") && this.remote && !this.shareNetwork) {
      throw new Error("The host did not enable network sharing for this session.");
    }
    switch (action) {
      case "tabs.list": {
        const tabs = await browser.tabs.query({ windowId: this.windowId });
        return tabs.filter((tab) => this.#canUse(tab)).map(publicTab);
      }
      case "tabs.create":
        return publicTab(await browser.tabs.create({
          windowId: this.windowId, url: command.url ? webUrl(command.url) : "about:blank"
        }));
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
        await this.#tab(tabId);
        if (this.remote) {
          const tabs = await browser.tabs.query({ windowId: this.windowId });
          if (tabs.length === 1 && tabs[0].id === tabId) {
            signal?.throwIfAborted();
            await browser.tabs.create({ windowId: this.windowId, url: "about:blank", active: false });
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
      case "page.screenshot": {
        const tab = await this.#tab(tabId, true);
        signal?.throwIfAborted();
        const image = await browser.tabs.captureTab(tabId, { format: "jpeg", quality: 70 });
        const current = await this.#tab(tabId, true);
        if (current.url !== tab.url) throw new Error("The tab navigated during capture. Try again.");
        return { image, title: current.title };
      }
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
        const result = await browser.tabs.sendMessage(tabId, {
          ...command, channel: "browser-desk-page", expectedUrl: tab.url
        }, { frameId: 0 });
        if (!result || result.error) throw new Error(result?.error || "The page changed. Try again.");
        if (action === "page.inspect" || action === "page.wait") {
          const after = await this.#tab(tabId, true);
          if (after.url !== tab.url) throw new Error("The tab navigated. Inspect the page and try again.");
        }
        return result;
      }
    }
  }
}
