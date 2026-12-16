import { BrowserControl } from "./browser-control.mjs";
import { RELAY_URL } from "./protocol.mjs";
import { connectionConfig, RemoteSession, ShareSession } from "./remote.mjs";

const $ = (id) => document.getElementById(id);
const nav = [...document.querySelectorAll("nav button")];
const scrollButtons = [...document.querySelectorAll("[data-scroll]")];
const broadAccess = { origins: ["<all_urls>"] };
const { gecko } = browser.runtime.getManifest().browser_specific_settings;
const sharingConsent = { data_collection: gecko.data_collection_permissions.optional };
const windowId = (await browser.windows.getCurrent()).id;
const local = new BrowserControl(windowId);
let remote;
let share;
let view = "browser";
let access = false;
let busy = false;
let refreshing = false;
let tabs = [];
let current;
let tabRefresh = 0;
let pageRevision = 0;
let recording = null;
let lastNetwork = "";
let refreshTimer;
let shareControl;
let shareInvite = "";
let shareRenderTimer;
const SITES_KEY = "browser-desk-allowed-sites";

const RELAY_KEY = "browser-desk-relay";
const METHOD_KEY = "browser-desk-method";
let lastRelay = RELAY_URL;
try {
  lastRelay = localStorage.getItem(RELAY_KEY) || RELAY_URL;
} catch {
  // Without storage the default address is used each time.
}
$("host-url").value = lastRelay;
$("join-url").value = lastRelay;
let lastMethod = "p2p";
try {
  lastMethod = localStorage.getItem(METHOD_KEY) || "p2p";
} catch {
  // The default is a direct connection.
}
for (const prefix of ["host", "join"]) {
  if (![...$(`${prefix}-method`).options].some((option) => option.value === lastMethod)) lastMethod = "p2p";
  $(`${prefix}-method`).value = lastMethod;
  $(`${prefix}-method`).addEventListener("change", () => showMethod(prefix));
  showMethod(prefix);
}

// Direct connections need no address unless a relay does the introducing; a relay always needs one.
function showMethod(prefix) {
  const needsRelay = $(`${prefix}-method`).value !== "p2p";
  $(`${prefix}-url-label`).hidden = !needsRelay;
  $(`${prefix}-url`).required = needsRelay;
}

// What the form chose, in the words the agent uses.
function chosenConnection(prefix) {
  const choice = $(`${prefix}-method`).value;
  const relay = $(`${prefix}-url`).value.trim();
  if (choice === "p2p") return { method: "p2p" };
  return { method: choice === "relay" ? "relay" : "p2p", relay };
}

function describeConnection(settings, config) {
  if (settings.method === "relay") return `Connection method: relay
Relay address: ${config.base}`;
  return settings.relay
    ? `Connection method: p2p (direct)
Relay address (for introductions): ${config.base}`
    : "Connection method: p2p (direct, the default)";
}
try {
  $("allowed-sites").value = localStorage.getItem(SITES_KEY) ?? "";
} catch {
  // Storage can be unavailable; the field simply starts empty.
}
// The relay address is the one thing a remote user would otherwise have to retype.
function rememberRelay(settings, base) {
  try {
    localStorage.setItem(METHOD_KEY, settings.method === "relay" ? "relay" : settings.relay ? "p2p-relay" : "p2p");
    if (settings.relay) localStorage.setItem(RELAY_KEY, base);
  } catch {
    // Not remembering is harmless.
  }
}

function node(tag, value) {
  const element = document.createElement(tag);
  if (value !== undefined) element.textContent = value;
  return element;
}

function status(message, error = false) {
  const element = $("status");
  element.textContent = message;
  element.hidden = !message;
  element.classList.toggle("error", error);
}

function render() {
  const connected = Boolean(share || remote);
  $("mode").textContent = share ? "Sharing" : remote ? "Remote" : "Local";
  $("grant-card").hidden = access || Boolean(remote);
  $("pairing").hidden = connected;
  $("connected").hidden = !connected;
  for (const button of nav) {
    const section = button.dataset.view;
    button.disabled = Boolean(share) && section !== "connection";
    button.setAttribute("aria-pressed", String(section === view));
    $(`${section}-view`).hidden = section !== view;
  }
  const canOperate = Boolean(current && (access || remote) && /^https?:\/\//i.test(current.url));
  for (const button of [$("inspect"), $("screenshot"), ...scrollButtons]) button.disabled = !canOperate;
  $("reload").disabled = !canOperate;
  $("network-start").disabled = !canOperate || recording !== null;
  $("network-stop").disabled = recording === null;
  $("network-reload").disabled = recording === null;
}

function navigate(section) {
  view = section;
  render();
  if (section === "connection") renderWindows().catch(() => {});
}

// Lists the Firefox windows that can be shared. Only this window is ticked at first.
async function renderWindows() {
  const list = $("window-list");
  const windows = (await browser.windows.getAll({ populate: true, windowTypes: ["normal"] })).filter((win) => !win.incognito);
  const first = !list.childElementCount;
  const ticked = new Set([...list.querySelectorAll("input:checked")].map((box) => Number(box.value)));
  const rows = windows.map((win, index) => {
    const row = node("label");
    row.className = "check";
    const box = node("input");
    box.type = "checkbox";
    box.value = String(win.id);
    box.checked = first ? win.id === windowId : ticked.has(win.id);
    const front = win.tabs?.find((tab) => tab.active);
    const title = (front?.title || "").slice(0, 40);
    row.append(box, document.createTextNode(
      `${win.id === windowId ? "This window" : `Window ${index + 1}`} · ${win.tabs?.length ?? 0} tab${win.tabs?.length === 1 ? "" : "s"}${title ? ` · ${title}` : ""}`
    ));
    return row;
  });
  list.replaceChildren(...rows);
}

function clearedPage() {
  pageRevision++;
  $("snapshot").hidden = true;
  $("controls").replaceChildren();
  $("page-text").textContent = "";
  $("capture").hidden = true;
  $("image").removeAttribute("src");
  $("download").removeAttribute("href");
}

async function operation(task) {
  if (busy) {
    status("A browser action is still running.");
    return;
  }
  const session = remote;
  busy = true;
  status("");
  try {
    await task();
  } catch (error) {
    if (!session || session === remote) status(error.message, true);
  } finally {
    busy = false;
    render();
  }
}

async function refreshInBackground(task) {
  if (busy || refreshing) return;
  refreshing = true;
  try {
    await task();
  } catch {
    // The next refresh or the session status check will update the sidebar.
  } finally {
    refreshing = false;
    render();
  }
}

function updateTabs(list) {
  if (JSON.stringify(tabs) === JSON.stringify(list) && $("tabs").childElementCount) return;
  const next = list.find((tab) => tab.active);
  if (current?.id !== next?.id || current?.url !== next?.url) clearedPage();
  current = next;
  tabs = list;
  $("target").textContent = current?.title || "No web tab selected";
  $("target").title = current?.url || "";
  const items = tabs.map((tab) => {
    const item = node("li");
    const select = node("button", tab.title);
    select.className = "tab-select";
    select.title = tab.url;
    select.setAttribute("aria-current", String(tab.active));
    select.addEventListener("click", () => operation(async () => {
      await mutateTabs({ action: "tabs.switch", tabId: tab.id });
    }));
    const close = node("button", "×");
    close.className = "tab-close";
    close.setAttribute("aria-label", `Close ${tab.title}`);
    close.addEventListener("click", () => operation(async () => {
      await mutateTabs({ action: "tabs.close", tabId: tab.id });
    }));
    item.append(select, close);
    return item;
  });
  if (!items.length) items.push(node("li", "No tabs in this session."));
  $("tabs").replaceChildren(...items);
  render();
}

async function refreshTabs() {
  const target = remote || local;
  const request = ++tabRefresh;
  const list = await target.run({ action: "tabs.list" });
  if (target === (remote || local) && request === tabRefresh) updateTabs(list);
}

async function mutateTabs(command) {
  const target = remote || local;
  await target.run(command);
  if (target !== (remote || local)) return false;
  await refreshTabs();
  return target === (remote || local);
}

async function networkAction(command) {
  const target = remote || local;
  const result = await target.run(command);
  if (target === (remote || local)) displayNetwork(result);
}

async function pageAction(name, extra = {}) {
  if (!current) throw new Error("Select a web tab first.");
  const target = remote || local;
  const tab = current;
  const revision = pageRevision;
  const result = await target.run({ action: name, tabId: tab.id, ...extra });
  if (target !== (remote || local) || revision !== pageRevision) return;
  if (name === "page.inspect") {
    $("page-text").textContent = result.text || "No page text found.";
    const controls = result.elements.map(({ index, label }) => {
      const item = node("li");
      const button = node("button", label);
      button.addEventListener("click", () => operation(() =>
        pageAction("page.click", { index, snapshot: result.snapshot })
      ));
      item.append(button);
      return item;
    });
    if (!controls.length) controls.push(node("li", "No clickable controls in view."));
    $("controls").replaceChildren(...controls);
    $("snapshot").hidden = false;
  } else if (name === "page.screenshot") {
    if (!result.image?.startsWith("data:image/jpeg;base64,")) throw new Error("Firefox did not return a screenshot.");
    $("image").src = result.image;
    $("download").href = result.image;
    $("capture").hidden = false;
  } else {
    clearedPage();
    status(result.message);
  }
}

function displayNetwork(result) {
  recording = result.tabId;
  $("network-state").textContent = recording === null
    ? "Recording is off."
    : `Recording ${tabs.find((tab) => tab.id === recording)?.title || "the selected tab"}. Reload it to capture its first requests.`;
  const fingerprint = JSON.stringify(result.entries);
  if (fingerprint === lastNetwork) return;
  lastNetwork = fingerprint;
  const opened = new Set([...$("requests").querySelectorAll("[open]")].map((item) => item.dataset.id));
  const entries = result.entries.map((entry) => {
    const details = node("details");
    details.dataset.id = entry.id;
    details.open = opened.has(entry.id);
    const duration = entry.duration === undefined ? "" : ` · ${entry.duration} ms`;
    details.append(node("summary", `${entry.method} ${entry.status ?? (entry.error ? "Failed" : "…")}${duration} · ${entry.url}`));
    if (entry.error) details.append(node("p", entry.error));
    const fields = [
      ["Request headers", entry.requestHeaders?.map((row) => row.join(": ")).join("\n")],
      ["Request preview", entry.request],
      ["Redirect location", entry.redirect],
      ["Response headers", entry.responseHeaders?.map((row) => row.join(": ")).join("\n")],
      ["Response preview", entry.response]
    ];
    for (const [label, value] of fields) if (value) details.append(node("h3", label), node("pre", value));
    return details;
  });
  $("requests").replaceChildren(...entries);
}

// Shows what the controller is waiting for and what it has done, for the person sharing.
function renderShareTools() {
  try {
    drawShareTools();
  } catch (error) {
    console.error("Browser Desk: could not draw the sharing panel", error);
  }
}

function drawShareTools() {
  const control = shareControl;
  $("share-tools").hidden = !control;
  if (!control) return;
  const pending = control.pendingSites();
  $("approvals").hidden = !pending.length;
  $("pending-list").replaceChildren(...pending.map(({ host }) => {
    const row = node("li");
    row.append(node("strong", host));
    for (const [text, ms] of [["Allow 1 hour", 3600000], ["Allow 24 hours", 86400000], ["Allow this session", Infinity]]) {
      const button = node("button", text);
      button.type = "button";
      button.addEventListener("click", () => control.approve(host, ms));
      row.append(button);
    }
    const deny = node("button", "Deny");
    deny.type = "button";
    deny.addEventListener("click", () => control.deny(host));
    row.append(deny);
    return row;
  }));
  const approved = control.approvedSites();
  $("approved").hidden = !approved.length;
  $("approved-list").replaceChildren(...approved.map(({ host, until }) => {
    const row = node("li");
    row.append(node("strong", host), node("span", until === Infinity ? "until this session ends" : `until ${new Date(until).toLocaleTimeString()}`));
    const revoke = node("button", "Revoke");
    revoke.type = "button";
    revoke.addEventListener("click", () => control.revoke(host));
    row.append(revoke);
    return row;
  }));
  $("pause").textContent = control.paused ? "Resume control" : "Pause control";
  $("handover").hidden = control.tabScope !== "own";
  $("activity-log").replaceChildren(...[...control.activity].reverse().slice(0, 40).map((entry) => {
    const row = node("li");
    if (!entry.ok) row.className = "fail";
    const time = node("time", new Date(entry.at).toLocaleTimeString());
    const text = [entry.action, entry.summary || entry.detail, entry.ok ? "" : `failed: ${entry.error}`].filter(Boolean).join(" · ");
    row.append(time, document.createTextNode(text));
    return row;
  }));
}

// Approvals expire on their own, so the list is refreshed while sharing.
setInterval(() => { if (shareControl) renderShareTools(); }, 15000);

function scheduleShareRender() {
  clearTimeout(shareRenderTimer);
  shareRenderTimer = setTimeout(renderShareTools, 80);
}

// Sites can be written as names or addresses; keep only plain host names.
function parseSites(value) {
  return value.split(/[\s,;]+/).map((site) => site.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/:?#].*$/, ""))
    .filter((site) => /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(site) && (site.includes(".") || site === "localhost")).slice(0, 50);
}

function endConnection(message) {
  remote = undefined;
  share = undefined;
  shareControl = undefined;
  renderShareTools();
  $("code").value = "";
  $("code-label").hidden = true;
  $("copy-invite").hidden = true;
  shareInvite = "";
  updateTabs([]);
  displayNetwork({ tabId: local.network.tabId ?? null, entries: [] });
  navigate("connection");
  status(message);
  refreshTabs().catch(() => {});
}

for (const button of nav) button.addEventListener("click", () => navigate(button.dataset.view));
$("grant").addEventListener("click", () => operation(async () => {
  access = await browser.permissions.request(broadAccess);
  if (!access) status("Website access was declined.");
}));
$("refresh-tabs").addEventListener("click", () => operation(refreshTabs));
$("new-tab").addEventListener("submit", (event) => {
  event.preventDefault();
  operation(async () => {
    const input = $("address");
    const url = input.value.trim();
    if (await mutateTabs({ action: "tabs.create", url }) && input.value.trim() === url) input.value = "";
  });
});
$("inspect").addEventListener("click", () => operation(() => pageAction("page.inspect")));
$("screenshot").addEventListener("click", () => operation(() => pageAction("page.screenshot")));
$("reload").addEventListener("click", () => operation(async () => {
  if (!current) return;
  await reload(current.id);
}));
for (const button of scrollButtons) button.addEventListener("click", () =>
  operation(() => pageAction("page.scroll", { direction: button.dataset.scroll }))
);
$("network-start").addEventListener("click", () => operation(async () => {
  if (!current) throw new Error("Select a web tab first.");
  await networkAction({ action: "network.start", tabId: current.id });
}));
$("network-stop").addEventListener("click", () => operation(() => networkAction({ action: "network.stop" })));
$("network-reload").addEventListener("click", () => operation(async () => {
  if (recording === null) return;
  await reload(recording);
}));

async function reload(tabId) {
  const target = remote || local;
  const result = await target.run({ action: "tabs.reload", tabId });
  if (target !== (remote || local)) return;
  if (current?.id === tabId) clearedPage();
  status(result.message);
}

$("join").addEventListener("submit", (event) => {
  event.preventDefault();
  operation(async () => {
    const settings = chosenConnection("join");
    const config = connectionConfig(settings, $("join-key").value);
    const allowed = await browser.permissions.request({ origins: [config.permission] });
    if (!allowed) throw new Error("Firefox did not grant access to the service that connects the two browsers.");
    remote = await RemoteSession.connect(config, endConnection);
    rememberRelay(settings, config.base);
    $("join-key").value = "";
    local.network.reset();
    displayNetwork({ tabId: null, entries: [] });
    updateTabs([]);
    $("connected-title").textContent = "Remote Firefox connected";
    $("connected-description").textContent = "Browser and Network now target the paired window. The connection is end-to-end encrypted.";
    navigate("browser");
    await refreshTabs();
  });
});

$("share").addEventListener("submit", (event) => {
  event.preventDefault();
  operation(async () => {
    const settings = chosenConnection("host");
    const config = connectionConfig(settings);
    const allowed = await browser.permissions.request({ ...broadAccess, ...sharingConsent });
    if (!allowed) throw new Error("Website access and remote sharing consent are required.");
    access = true;
    const shareNetwork = $("share-network").checked;
    const siteMode = $("site-mode").value;
    const tabScope = $("tab-scope").value;
    const allowUploads = $("share-uploads").checked;
    const allowedSites = parseSites($("allowed-sites").value);
    try {
      localStorage.setItem(SITES_KEY, allowedSites.join(", "));
    } catch {
      // Not remembering the list is better than not sharing.
    }
    const chosen = [...$("window-list").querySelectorAll("input:checked")].map((box) => Number(box.value));
    if (!chosen.length) throw new Error("Choose at least one window to share.");
    chosen.sort((a, b) => Number(b === windowId) - Number(a === windowId));
    const control = new BrowserControl(chosen, {
      remote: true, shareNetwork, allowUploads, siteMode, tabScope, allowedSites, onChange: scheduleShareRender
    });
    const windowCount = `${chosen.length} window${chosen.length === 1 ? "" : "s"}`;
    const session = new ShareSession(config, control, (paired) => {
      $("code-label").hidden = paired;
      $("copy-invite").hidden = paired;
      if (paired) {
        $("code").value = "";
        shareInvite = "";
      }
      $("connected-description").textContent = paired
        ? `Controller connected, end-to-end encrypted. Sharing ${windowCount}. ${siteMode === "ask" ? "New sites need your approval." : "Any website is allowed."} HTTP and console capture is ${shareNetwork ? "allowed" : "off"}; uploads are ${allowUploads ? "allowed" : "off"}.`
        : "Give the pairing code to your controller.";
    }, endConnection);
    await session.start();
    share = session;
    shareControl = control;
    renderShareTools();
    local.network.reset();
    displayNetwork({ tabId: null, entries: [] });
    clearedPage();
    $("connected-title").textContent = "Sharing this Firefox window";
    $("connected-description").textContent = `Sharing ${windowCount}. Give the pairing code to your controller. It works once.`;
    rememberRelay(settings, config.base);
    shareInvite = `${describeConnection(settings, config)}
Pairing code: ${session.code}`;
    $("code").value = session.code;
    $("code-label").hidden = false;
    $("copy-invite").hidden = false;
    navigate("connection");
  });
});

$("disconnect").addEventListener("click", () => (share || remote)?.stop());
$("pause").addEventListener("click", () => shareControl?.setPaused(!shareControl.paused));
$("handover").addEventListener("click", () => operation(async () => {
  const [active] = await browser.tabs.query({ active: true, windowId });
  if (!active || !shareControl) throw new Error("There is no active tab to hand over.");
  shareControl.handOver(active.id);
  status("This tab is now available to the controller.");
}));
$("code").addEventListener("focus", () => $("code").select());
$("copy-invite").addEventListener("click", () => operation(async () => {
  await navigator.clipboard.writeText(shareInvite);
  status("Copied. Paste it to your agent; the code works once.");
}));
addEventListener("pagehide", () => {
  (share || remote)?.stop();
  local.network.reset();
});

function changingTab() {
  if (remote || share) return;
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => {
    if (remote || share) return;
    if (busy || refreshing) changingTab();
    else refreshInBackground(refreshTabs);
  }, 200);
}

browser.tabs.onCreated.addListener((tab) => {
  if (tab.windowId === windowId) changingTab();
});
browser.tabs.onActivated.addListener((tab) => {
  if (tab.windowId === windowId) changingTab();
});
browser.tabs.onUpdated.addListener((id, change, tab) => {
  if (remote || share || tab.windowId !== windowId) return;
  if (id === current?.id && change.status === "loading") clearedPage();
  changingTab();
});
function tabLeft(id) {
  if (local.network.tabId === id) {
    local.network.reset();
    if (!remote) displayNetwork(local.network.read());
  }
  if (share?.control.network.tabId === id) share.control.network.reset();
  changingTab();
}
browser.tabs.onRemoved.addListener(tabLeft);
browser.tabs.onDetached.addListener(tabLeft);
browser.permissions.onRemoved.addListener(async () => {
  access = await browser.permissions.contains(broadAccess);
  if (!access) {
    local.network.reset();
    if (!remote) displayNetwork({ tabId: null, entries: [] });
  }
  if (share && (!access || !(await browser.permissions.contains(sharingConsent)))) {
    share.stop("Sharing stopped because Firefox permissions changed.");
  }
  render();
});

setInterval(() => {
  if (share) return;
  if (view === "network" && recording !== null) {
    refreshInBackground(() => networkAction({ action: "network.read" }));
  } else if (remote && view === "browser") {
    refreshInBackground(refreshTabs);
  }
}, 2600);

access = await browser.permissions.contains(broadAccess);
await operation(refreshTabs);
render();
