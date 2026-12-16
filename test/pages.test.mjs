import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ADDON_ID, buildSite, buildUpdates, parseChecksum, renderPage } from "../pages/build.mjs";

const HASH = "a".repeat(64);

test("parseChecksum finds a file's hash and rejects missing files", () => {
  const sums = `${"b".repeat(64)}  browser-desk-relay.zip\n${HASH}  browser-desk.xpi\n`;
  assert.equal(parseChecksum(sums, "browser-desk.xpi"), HASH);
  assert.throws(() => parseChecksum(sums, "other.xpi"));
});

test("buildUpdates matches the extension's update manifest format", () => {
  const updates = buildUpdates({ version: "1.2.3", hash: HASH, baseUrl: "https://o.github.io/r" });
  assert.deepEqual(updates.addons[ADDON_ID].updates, [
    { version: "1.2.3", update_link: "https://o.github.io/r/browser-desk-1.2.3.xpi", update_hash: `sha256:${HASH}` },
  ]);
});

test("renderPage fills placeholders and refuses unknown ones", () => {
  assert.equal(renderPage("v__VERSION__", { VERSION: "1" }), "v1");
  assert.throws(() => renderPage("__NOPE__", {}));
});

test("buildSite writes the install page, updates.json and both XPI copies", () => {
  const releaseDir = mkdtempSync(join(tmpdir(), "rel-"));
  const outDir = join(mkdtempSync(join(tmpdir(), "out-")), "site");
  writeFileSync(join(releaseDir, "browser-desk.xpi"), "xpi");
  writeFileSync(join(releaseDir, "SHA256SUMS"), `${HASH}  browser-desk.xpi\n`);
  buildSite({ tag: "v0.2.0", releaseDir, outDir, repo: "nomsams/firefly" });
  for (const f of ["browser-desk.xpi", "browser-desk-0.2.0.xpi", "updates.json", "index.html"]) {
    assert.ok(existsSync(join(outDir, f)), f);
  }
  const page = readFileSync(join(outDir, "index.html"), "utf8");
  assert.ok(page.includes("0.2.0") && page.includes(HASH) && !page.includes("__"));
  assert.throws(() => buildSite({ tag: "latest", releaseDir, outDir }));
  const manifest = JSON.parse(readFileSync(new URL("../extension/manifest.json", import.meta.url), "utf8"));
  assert.equal(manifest.browser_specific_settings.gecko.update_url, "https://nomsams.github.io/firefly/updates.json");
});
