export const RELAY_URL = "http://127.0.0.1:8765";
export const RELAY_WAIT_MS = 20000;
export const HEARTBEAT_MS = 3000;
export const PEER_TIMEOUT_MS = 20000;
export const PAIRING_MS = 10 * 60 * 1000;
export const HANDSHAKE_MS = 15000;
export const MAX_MESSAGE_BYTES = 12 * 1024 * 1024;
export const COMMAND_MS = 12000;
export const MAX_RESULT_BYTES = 5 * 1024 * 1024;
export const KEY_PATTERN = /^[a-f0-9]{64}$/;

export const MAX_TARGETS = 200;
export const NAMED_KEYS = [
  "Enter", "Tab", "Escape", "Backspace", "Delete", "ArrowUp", "ArrowDown", "ArrowLeft",
  "ArrowRight", "Home", "End", "PageUp", "PageDown"
];
export const MODIFIERS = ["ctrl", "shift", "alt", "meta"];
export const SCROLL_DIRECTIONS = ["up", "down", "top", "bottom", "left", "right"];
export const REF_ACTIONS = ["page.click", "page.dblclick", "page.rightclick", "page.hover", "page.scrollTo"];

const tabId = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value, limit) => typeof value === "string" && value.length <= limit;
const optional = (value, check) => value === undefined || check(value);
const range = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const ref = (command) => tabId(command.tabId) && text(command.snapshot, 100) && range(command.index, 0, MAX_TARGETS - 1);
const keyName = (value) => typeof value === "string" &&
  (value === "Space" || NAMED_KEYS.includes(value) || (Array.from(value).length === 1 && !/[\u0000-\u001f\u007f]/.test(value)));

// Commands in the same lane run one after another; different lanes can run at the same time.
export function commandLane(command) {
  if (Number.isSafeInteger(command?.tabId)) return `tab:${command.tabId}`;
  return String(command?.action).startsWith("network.") ? "network" : "global";
}

export const MAX_PARALLEL = 6;

export function validateCommand(command) {
  switch (command?.action) {
    case "tabs.list":
    case "network.read":
    case "network.stop":
      return true;
    case "tabs.create":
      return text(command.url, 4096) && optional(command.windowId, (id) => tabId(id));
    case "tabs.navigate":
      return tabId(command.tabId) && text(command.url, 4096) && command.url.length > 0;
    case "tabs.switch":
    case "tabs.close":
    case "tabs.reload":
    case "tabs.back":
    case "tabs.forward":
    case "page.screenshot":
    case "network.start":
      return tabId(command.tabId);
    case "page.inspect":
      return tabId(command.tabId) && optional(command.query, (query) => text(query, 100));
    case "page.scroll":
      return tabId(command.tabId) && SCROLL_DIRECTIONS.includes(command.direction) &&
        optional(command.amount, (amount) => range(amount, 1, 20000));
    case "page.click":
    case "page.dblclick":
    case "page.rightclick":
    case "page.hover":
    case "page.scrollTo":
      return ref(command);
    case "page.fill":
      return ref(command) && text(command.value, 4000);
    case "page.type":
      return tabId(command.tabId) && text(command.text, 4000) && command.text.length > 0 &&
        optional(command.clear, (clear) => typeof clear === "boolean") &&
        (command.index === undefined ? command.snapshot === undefined : ref(command));
    case "page.key":
      return tabId(command.tabId) && keyName(command.key) &&
        optional(command.modifiers, (list) => Array.isArray(list) && list.length <= 4 &&
          new Set(list).size === list.length && list.every((item) => MODIFIERS.includes(item)));
    case "page.clickAt":
      return tabId(command.tabId) && range(command.x, 0, 20000) && range(command.y, 0, 20000);
    case "page.wait":
      return tabId(command.tabId) && optional(command.text, (value) => text(value, 200) && value.length > 0) &&
        optional(command.gone, (gone) => typeof gone === "boolean") &&
        optional(command.timeoutMs, (ms) => range(ms, 100, 8000));
    default:
      return false;
  }
}

// The relay only carries end-to-end encrypted messages, so plain HTTP is acceptable for any host.
export function relayAddress(input) {
  const url = new URL(input.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.pathname !== "/" ||
      url.username || url.password || url.search || url.hash) {
    throw new Error("Enter the relay's address as http://host:port or https://host.");
  }
  return url.origin;
}

export function webUrl(input) {
  const url = new URL(input);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Use an HTTP or HTTPS address without embedded credentials.");
  }
  return url.href;
}
