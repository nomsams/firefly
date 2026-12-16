export const RELAY_URL = "http://127.0.0.1:8765";
export const LEASE_MS = 8500;
export const COMMAND_MS = 12000;
export const MAX_RESULT_BYTES = 5 * 1024 * 1024;
export const KEY_PATTERN = /^[a-f0-9]{64}$/;

const tabId = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value, limit) => typeof value === "string" && value.length <= limit;

export function validateCommand(command) {
  switch (command?.action) {
    case "tabs.list":
    case "network.read":
    case "network.stop":
      return true;
    case "tabs.create":
      return text(command.url, 4096);
    case "tabs.navigate":
      return tabId(command.tabId) && text(command.url, 4096) && command.url.length > 0;
    case "tabs.switch":
    case "tabs.close":
    case "tabs.reload":
    case "page.inspect":
    case "page.screenshot":
    case "network.start":
      return tabId(command.tabId);
    case "page.scroll":
      return tabId(command.tabId) && ["up", "down", "top", "bottom"].includes(command.direction);
    case "page.click":
    case "page.fill":
      return tabId(command.tabId) && text(command.snapshot, 100) &&
        Number.isInteger(command.index) && command.index >= 0 && command.index < 60 &&
        (command.action === "page.click" || text(command.value, 4000));
    default:
      return false;
  }
}

export function relayAddress(input) {
  const url = new URL(input.trim());
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.pathname !== "/" || url.username || url.password || url.search || url.hash) {
    throw new Error("Enter an HTTPS origin or a loopback HTTP address.");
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
