import { readFileSync as readBytes, realpathSync, statSync } from "node:fs";
import { basename, extname, isAbsolute, relative, sep } from "node:path";
import { MAX_UPLOAD_BYTES, MAX_UPLOAD_FILES, webUrl } from "./extension/protocol.mjs";

// Which paired Firefox should handle which website. The file holds no secrets:
// it names sites, browsers and (optionally) a plain label of the signed-in account.
export const MAX_RULES = 200;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const SESSION = /^\S(.{0,38}\S)?$/;
const RULE_KEYS = new Set(["hosts", "use", "note"]);
const ACCOUNT_KEYS = new Set(["site", "browser", "account", "note"]);

const fail = (message) => { throw new Error(`Browser Desk config: ${message}`); };
const object = (value, where) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail(`${where} must be an object.`);
  return value;
};
const short = (value, where, max = 200) => {
  if (typeof value !== "string" || !value.trim() || value.length > max) fail(`${where} must be 1-${max} characters of text.`);
  return value.trim();
};
const onlyKeys = (value, allowed, where) => {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) fail(`${where} has an unknown field "${key}". The config names sites and browsers only; it cannot hold passwords, codes or tokens.`);
  }
};
const host = (value, where) => {
  const name = short(value, where, 253).toLowerCase().replace(/\.$/, "");
  if (!HOST.test(name)) fail(`${where} must be a bare host name such as github.com (no https://, path or wildcard).`);
  return name;
};
const session = (value, where) => {
  const name = short(value, where, 40);
  if (!SESSION.test(name)) fail(`${where} must be a session name of 1-40 characters.`);
  return name;
};

export function parseConfig(source) {
  let data;
  try {
    data = JSON.parse(source);
  } catch {
    fail("the file is not valid JSON.");
  }
  object(data, "the file");
  onlyKeys(data, new Set(["mode", "rules", "accounts", "uploads"]), "the file");
  const mode = data.mode ?? "enforce";
  if (mode !== "enforce" && mode !== "warn") fail('"mode" must be "enforce" or "warn".');
  const rawRules = data.rules ?? [];
  const rawAccounts = data.accounts ?? [];
  if (!Array.isArray(rawRules) || rawRules.length > MAX_RULES) fail(`"rules" must be a list of at most ${MAX_RULES} rules.`);
  if (!Array.isArray(rawAccounts) || rawAccounts.length > MAX_RULES) fail(`"accounts" must be a list of at most ${MAX_RULES} entries.`);
  const rules = rawRules.map((raw, index) => {
    const where = `rules[${index}]`;
    object(raw, where);
    onlyKeys(raw, RULE_KEYS, where);
    if (!Array.isArray(raw.hosts) || !raw.hosts.length || raw.hosts.length > 50) fail(`${where}.hosts must list 1-50 host names.`);
    return {
      hosts: raw.hosts.map((item, i) => host(item, `${where}.hosts[${i}]`)),
      use: session(raw.use, `${where}.use`),
      note: raw.note === undefined ? undefined : short(raw.note, `${where}.note`)
    };
  });
  const accounts = rawAccounts.map((raw, index) => {
    const where = `accounts[${index}]`;
    object(raw, where);
    onlyKeys(raw, ACCOUNT_KEYS, where);
    return {
      site: host(raw.site, `${where}.site`),
      browser: session(raw.browser, `${where}.browser`),
      account: short(raw.account, `${where}.account`),
      note: raw.note === undefined ? undefined : short(raw.note, `${where}.note`)
    };
  });
  const rawUploads = data.uploads ?? [];
  if (!Array.isArray(rawUploads) || rawUploads.length > 20) fail('"uploads" must list at most 20 folders.');
  const uploads = rawUploads.map((folder, index) => {
    const where = `uploads[${index}]`;
    const path = short(folder, where, 300);
    if (!isAbsolute(path) && !/^[A-Za-z]:[\\/]/.test(path)) fail(`${where} must be an absolute folder path.`);
    if (path.split(/[\\/]+/).includes("..")) fail(`${where} must not contain "..".`);
    return path;
  });
  return { mode, rules, accounts, uploads };
}

export const emptyConfig = () => ({ mode: "enforce", rules: [], accounts: [], uploads: [] });

// A missing file means "no rules". A broken file is reported, never silently ignored.
export function loadConfig(path) {
  if (!path) return { config: emptyConfig() };
  let source;
  try {
    source = readBytes(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { config: emptyConfig() };
    return { config: emptyConfig(), error: `Browser Desk config could not be read: ${error.message}` };
  }
  try {
    return { config: parseConfig(source.replace(/^\uFEFF/, "")) };
  } catch (error) {
    return { config: emptyConfig(), error: error.message };
  }
}

export function hostOf(url) {
  try {
    return new URL(webUrl(url)).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return undefined;
  }
}

const covers = (pattern, name) => name === pattern || name.endsWith(`.${pattern}`);

// "github.com" covers github.com and its subdomains. The most specific matching pattern wins.
export function routeFor(url, config) {
  const name = hostOf(url);
  if (!name) return undefined;
  let best;
  for (const rule of config.rules) {
    for (const pattern of rule.hosts) {
      if (covers(pattern, name) && (!best || pattern.length > best.pattern.length)) best = { pattern, rule };
    }
  }
  if (!best) return { host: name, accounts: accountsFor(name, config) };
  return {
    host: name, use: best.rule.use, pattern: best.pattern, note: best.rule.note,
    accounts: accountsFor(name, config)
  };
}

function accountsFor(name, config) {
  return config.accounts.filter((entry) => covers(entry.site, name));
}

// Blocks (or, in warn mode, flags) agent-initiated navigation on the wrong browser.
export function checkNavigation(command, label, config, connected) {
  if (command.action !== "tabs.create" && command.action !== "tabs.navigate") return undefined;
  if (!command.url) return undefined;
  const route = routeFor(command.url, config);
  if (!route?.use || route.use === label) return undefined;
  const where = connected.includes(route.use)
    ? `Use the "${route.use}" session for it.`
    : `The "${route.use}" browser is not connected: ask the user to share that Firefox and connect it as "${route.use}".`;
  const message = `Rule: ${route.pattern} belongs in the "${route.use}" browser (it has the accounts for it), not "${label}". ${where}`;
  if (config.mode === "warn") return { warning: message };
  throw new Error(message);
}

// Adds a note to results that show a tab on a site that belongs to a different browser.
export function annotateResult(command, label, result, config) {
  const flag = (item) => {
    const route = item && typeof item.url === "string" ? routeFor(item.url, config) : undefined;
    if (!route?.use || route.use === label) return item;
    return { ...item, rule: `${route.pattern} belongs in the "${route.use}" browser` };
  };
  if (command.action === "tabs.list" && Array.isArray(result)) return result.map(flag);
  if ((command.action === "page.inspect" || command.action === "page.read") && result && typeof result === "object") return flag(result);
  return result;
}

const mimeTypes = {
  ".txt": "text/plain", ".md": "text/markdown", ".csv": "text/csv", ".json": "application/json", ".html": "text/html",
  ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".svg": "image/svg+xml", ".zip": "application/zip", ".xml": "application/xml"
};

// Reads files for page.upload, but only from folders the user listed in the config.
export function readUploads(paths, config) {
  if (!Array.isArray(paths) || !paths.length || paths.length > MAX_UPLOAD_FILES) {
    throw new Error(`Give 1-${MAX_UPLOAD_FILES} file paths in "paths".`);
  }
  if (!config.uploads?.length) {
    throw new Error('File uploads are off. The user can allow a folder by adding it under "uploads" in the Browser Desk config file.');
  }
  const folders = config.uploads.flatMap((folder) => {
    try {
      return [realpathSync.native(folder)];
    } catch {
      return [];
    }
  });
  let total = 0;
  return paths.map((path) => {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error("Upload paths must be absolute.");
    let real;
    try {
      real = realpathSync.native(path);
    } catch {
      throw new Error(`The file ${basename(path)} does not exist.`);
    }
    const inside = folders.some((folder) => {
      const from = relative(folder, real);
      return from !== "" && from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
    });
    if (!inside) throw new Error(`${basename(path)} is outside the folders allowed for uploads.`);
    const info = statSync(real);
    if (!info.isFile()) throw new Error(`${basename(path)} is not a file.`);
    total += info.size;
    if (total > MAX_UPLOAD_BYTES * 0.9) throw new Error(`Uploads are limited to ${Math.round(MAX_UPLOAD_BYTES / 1048576)} MB in total.`);
    const name = basename(real);
    return { name, type: mimeTypes[extname(name).toLowerCase()] || "application/octet-stream", data: readBytes(real).toString("base64") };
  });
}
