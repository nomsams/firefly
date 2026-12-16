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
export const REF_ACTIONS = ["page.click", "page.dblclick", "page.rightclick", "page.hover", "page.scrollTo", "page.selectText"];
export const MAX_BATCH = 20;
export const BATCH_MS = 40000;
export const MAX_UPLOAD_FILES = 5;
export const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_READ_CHARS = 40000;
export const DEFAULT_READ_CHARS = 12000;
export const FIND_ROLES = ["button", "link", "textbox", "checkbox", "radio", "select", "tab", "menuitem", "option", "switch"];

const tabId = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value, limit) => typeof value === "string" && value.length <= limit;
const optional = (value, check) => value === undefined || check(value);
const range = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;
const ref = (command) => tabId(command.tabId) && text(command.snapshot, 100) && range(command.index, 0, MAX_TARGETS - 1);
const modifierList = (list) => Array.isArray(list) && list.length <= 4 &&
  new Set(list).size === list.length && list.every((item) => MODIFIERS.includes(item));
const base64 = (value) => typeof value === "string" && value.length > 0 && value.length <= Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 &&
  /^[A-Za-z0-9+/]+={0,2}$/.test(value) && value.length % 4 === 0;
const uploads = (files) => Array.isArray(files) && files.length >= 1 && files.length <= MAX_UPLOAD_FILES &&
  files.every((file) => file && typeof file === "object" && text(file.name, 120) && file.name.length > 0 &&
    !/[\\/\u0000-\u001f]/.test(file.name) && optional(file.type, (type) => text(type, 100)) && base64(file.data)) &&
  files.reduce((total, file) => total + file.data.length * 0.75, 0) <= MAX_UPLOAD_BYTES;
const region = (value) => value && typeof value === "object" && range(value.x, 0, 100000) && range(value.y, 0, 100000) &&
  range(value.width, 1, 20000) && range(value.height, 1, 20000);
const keyName = (value) => typeof value === "string" &&
  (value === "Space" || NAMED_KEYS.includes(value) || (Array.from(value).length === 1 && !/[\u0000-\u001f\u007f]/.test(value)));

// Commands in the same lane run one after another; different lanes can run at the same time.
export function commandLane(command) {
  if (command?.action === "batch") return "global";
  if (Number.isSafeInteger(command?.tabId)) return `tab:${command.tabId}`;
  return String(command?.action).startsWith("network.") ? "network" : "global";
}

// How long a host or controller waits for one command before giving up.
export function commandBudget(command) {
  if (command?.action === "batch") return COMMAND_MS * 6;
  return command?.action === "page.screenshot" ? COMMAND_MS * 2 : COMMAND_MS;
}

export const MAX_PARALLEL = 6;

export function validateCommand(command, nested = false) {
  if (!optional(command?.summary, (summary) => text(summary, 120))) return false;
  switch (command?.action) {
    case "batch":
      return !nested && Array.isArray(command.steps) && command.steps.length >= 1 && command.steps.length <= MAX_BATCH &&
        command.steps.every((step) => validateCommand(step, true)) &&
        optional(command.continueOnError, (flag) => typeof flag === "boolean");
    case "tabs.list":
    case "network.stop":
      return true;
    case "network.read":
      return optional(command.urlContains, (value) => text(value, 200)) &&
        optional(command.clear, (flag) => typeof flag === "boolean") &&
        optional(command.limit, (value) => range(value, 1, 40));
    case "tabs.create":
      return text(command.url, 4096) && optional(command.windowId, (id) => tabId(id));
    case "tabs.navigate":
      return tabId(command.tabId) && text(command.url, 4096) && command.url.length > 0;
    case "tabs.switch":
    case "tabs.close":
    case "tabs.reload":
    case "tabs.back":
    case "tabs.forward":
    case "network.start":
    case "console.stop":
      return tabId(command.tabId);
    case "page.screenshot":
      return tabId(command.tabId) &&
        optional(command.scale, (scale) => typeof scale === "number" && scale >= 0.1 && scale <= 1) &&
        optional(command.quality, (quality) => range(quality, 20, 90)) &&
        optional(command.region, region) &&
        (command.index === undefined ? command.snapshot === undefined : ref(command)) &&
        !(command.region !== undefined && command.index !== undefined);
    case "console.start":
      return tabId(command.tabId);
    case "console.read":
      return tabId(command.tabId) && optional(command.contains, (value) => text(value, 200)) &&
        optional(command.onlyErrors, (flag) => typeof flag === "boolean") &&
        optional(command.clear, (flag) => typeof flag === "boolean") &&
        optional(command.limit, (value) => range(value, 1, 200));
    case "page.read":
      return tabId(command.tabId) && optional(command.offset, (value) => range(value, 0, 5000000)) &&
        optional(command.maxChars, (value) => range(value, 200, MAX_READ_CHARS)) &&
        optional(command.section, (value) => text(value, 100) && value.length > 0);
    case "page.find":
      return tabId(command.tabId) && text(command.query, 200) && command.query.trim().length > 0 &&
        optional(command.role, (role) => FIND_ROLES.includes(role)) &&
        optional(command.limit, (value) => range(value, 1, 50));
    case "page.metrics":
      return tabId(command.tabId) && (command.index === undefined ? command.snapshot === undefined : ref(command));
    case "page.upload":
      return ref(command) && uploads(command.files);
    case "page.drag":
      return tabId(command.tabId) && optional(command.modifiers, modifierList) && (
        command.index !== undefined
          ? ref(command) && (command.toIndex !== undefined
            ? range(command.toIndex, 0, MAX_TARGETS - 1) && command.toX === undefined && command.toY === undefined
            : range(command.toX, 0, 20000) && range(command.toY, 0, 20000))
          : range(command.x, 0, 20000) && range(command.y, 0, 20000) && range(command.toX, 0, 20000) &&
            range(command.toY, 0, 20000) && command.toIndex === undefined && command.snapshot === undefined
      );
    case "page.inspect":
      return tabId(command.tabId) && optional(command.query, (query) => text(query, 100));
    case "page.scroll":
      return tabId(command.tabId) && SCROLL_DIRECTIONS.includes(command.direction) &&
        optional(command.amount, (amount) => range(amount, 1, 20000));
    case "page.click":
    case "page.dblclick":
    case "page.rightclick":
    case "page.hover":
      return ref(command) && optional(command.modifiers, modifierList);
    case "page.scrollTo":
    case "page.selectText":
      return ref(command);
    case "page.fill":
      return ref(command) && text(command.value, 4000);
    case "page.type":
      return tabId(command.tabId) && text(command.text, 4000) && command.text.length > 0 &&
        optional(command.clear, (clear) => typeof clear === "boolean") &&
        (command.index === undefined ? command.snapshot === undefined : ref(command));
    case "page.key":
      return tabId(command.tabId) && keyName(command.key) &&
        optional(command.modifiers, modifierList);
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
