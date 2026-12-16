// Builds the GitHub Pages install site from a signed release.
// Usage: node pages/build.mjs <tag> <releaseDir> <outDir>
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ADDON_ID = "browser-desk@local-first.tools";

export function parseChecksum(sums, name) {
  for (const line of sums.split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line.trim());
    if (match && match[2] === name) return match[1];
  }
  throw new Error(`No SHA-256 for ${name} in SHA256SUMS`);
}

export function buildUpdates({ version, hash, baseUrl }) {
  return {
    addons: {
      [ADDON_ID]: {
        updates: [
          {
            version,
            update_link: `${baseUrl}/browser-desk-${version}.xpi`,
            update_hash: `sha256:${hash}`,
          },
        ],
      },
    },
  };
}

export function renderPage(template, values) {
  return template.replace(/__([A-Z0-9_]+)__/g, (all, key) => {
    if (!(key in values)) throw new Error(`Unknown placeholder ${all}`);
    return values[key];
  });
}

export function buildSite({ tag, releaseDir, outDir, repo = "nomsams/firefly" }) {
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`Unexpected release tag: ${tag}`);
  const version = tag.slice(1);
  const [owner, name] = repo.split("/");
  const baseUrl = `https://${owner}.github.io/${name}`;
  const hash = parseChecksum(readFileSync(join(releaseDir, "SHA256SUMS"), "utf8"), "browser-desk.xpi");

  mkdirSync(outDir, { recursive: true });
  copyFileSync(join(releaseDir, "browser-desk.xpi"), join(outDir, "browser-desk.xpi"));
  copyFileSync(join(releaseDir, "browser-desk.xpi"), join(outDir, `browser-desk-${version}.xpi`));
  writeFileSync(join(outDir, "updates.json"), `${JSON.stringify(buildUpdates({ version, hash, baseUrl }), null, 2)}\n`);

  const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "index.html"), "utf8");
  writeFileSync(
    join(outDir, "index.html"),
    renderPage(template, {
      VERSION: version,
      SHA256: hash,
      REPO_URL: `https://github.com/${repo}`,
      RELEASE_URL: `https://github.com/${repo}/releases/tag/${tag}`,
    }),
  );
  writeFileSync(join(outDir, ".nojekyll"), "");
  return { version, hash };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [tag, releaseDir, outDir] = process.argv.slice(2);
  if (!tag || !releaseDir || !outDir) {
    console.error("Usage: node pages/build.mjs <tag> <releaseDir> <outDir>");
    process.exit(2);
  }
  const { version } = buildSite({ tag, releaseDir, outDir, repo: process.env.GITHUB_REPOSITORY || "nomsams/firefly" });
  console.log(`Built install site for Browser Desk ${version}`);
}
