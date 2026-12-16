import assert from "node:assert/strict";
import { test } from "node:test";
import { annotateResult, checkNavigation, parseConfig, routeFor } from "../routing.mjs";

const config = parseConfig(JSON.stringify({
  rules: [
    { hosts: ["github.com"], use: "nightly", note: "work account" },
    { hosts: ["google.com"], use: "regular" },
    { hosts: ["mail.google.com", "Cloudflare.com."], use: "regular" },
    { hosts: ["gist.github.com"], use: "regular" }
  ],
  accounts: [{ site: "github.com", browser: "nightly", account: "octocat" }]
}));

test("a host pattern covers its subdomains and the most specific pattern wins", () => {
  assert.equal(routeFor("https://github.com/x", config).use, "nightly");
  assert.equal(routeFor("https://www.github.com/", config).use, "nightly");
  assert.equal(routeFor("https://gist.github.com/a", config).use, "regular", "specific beats general");
  assert.equal(routeFor("https://dash.cloudflare.com/", config).use, "regular");
  assert.equal(routeFor("https://notgithub.com/", config).use, undefined, "a different domain is not covered");
  assert.equal(routeFor("https://github.com.evil.example/", config).use, undefined, "a lookalike is not covered");
  assert.equal(routeFor("https://GITHUB.com:8443/a?b#c", config).pattern, "github.com");
  assert.deepEqual(routeFor("https://github.com/", config).accounts.map((entry) => entry.account), ["octocat"]);
  assert.equal(routeFor("file:///etc/passwd", config), undefined);
  assert.equal(routeFor("https://user:pw@github.com/", config), undefined, "embedded credentials are refused");
});

test("navigation in the wrong browser is refused, in the right one allowed", () => {
  const nav = (url, action = "tabs.navigate") => ({ action, tabId: 1, url });
  assert.throws(() => checkNavigation(nav("https://github.com/"), "regular", config, ["regular", "nightly"]), /belongs in the "nightly" browser.*Use the "nightly" session/);
  assert.throws(() => checkNavigation(nav("https://github.com/", "tabs.create"), "regular", config, ["regular"]), /not connected.*connect it as "nightly"/);
  assert.equal(checkNavigation(nav("https://github.com/"), "nightly", config, ["nightly"]), undefined);
  assert.equal(checkNavigation(nav("https://example.org/"), "regular", config, ["regular"]), undefined, "no rule, no limit");
  assert.equal(checkNavigation({ action: "page.click", tabId: 1, index: 0, snapshot: "s" }, "regular", config, []), undefined);
  const warn = parseConfig(JSON.stringify({ mode: "warn", rules: [{ hosts: ["github.com"], use: "nightly" }] }));
  assert.match(checkNavigation(nav("https://github.com/"), "regular", warn, ["regular"]).warning, /nightly/);
});

test("results that show a tab on a site for another browser carry a note", () => {
  const tabs = [{ id: 1, url: "https://github.com/a" }, { id: 2, url: "https://example.org/" }, { id: 3, url: "https://mail.google.com/" }];
  const noted = annotateResult({ action: "tabs.list" }, "regular", tabs, config);
  assert.match(noted[0].rule, /nightly/);
  assert.equal(noted[1].rule, undefined);
  assert.equal(noted[2].rule, undefined, "already in the right browser");
  assert.match(annotateResult({ action: "page.inspect" }, "regular", { url: "https://github.com/", text: "" }, config).rule, /nightly/);
});

test("the config can name sites and browsers but never hold secrets", () => {
  for (const bad of [
    { rules: [{ hosts: ["github.com"], use: "nightly", password: "hunter2" }] },
    { accounts: [{ site: "github.com", browser: "nightly", account: "me", token: "ghp_x" }] },
    { passwords: { "github.com": "x" } },
    { rules: [{ hosts: ["https://github.com/login"], use: "nightly" }] },
    { rules: [{ hosts: ["*.github.com"], use: "nightly" }] },
    { rules: [{ hosts: [], use: "nightly" }] },
    { rules: [{ hosts: ["github.com"], use: "" }] },
    { mode: "off" },
    []
  ]) assert.throws(() => parseConfig(JSON.stringify(bad)), /Browser Desk config/, JSON.stringify(bad));
  assert.throws(() => parseConfig("{nope"), /not valid JSON/);
  assert.throws(() => parseConfig(JSON.stringify({ rules: [{ hosts: ["github.com"], use: "x", password: "p" }] })), /cannot hold passwords/);
  assert.deepEqual(parseConfig("{}"), { mode: "enforce", rules: [], accounts: [] });
});
