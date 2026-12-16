// Verifies an unpacked signed add-on against the committed extension source.
// Usage: node scripts/compare-package.mjs <sourceDir> <packageDir>
// Every source file must be present and identical. Mozilla may add fields while signing, so
// manifest.json only has to contain everything the source declares.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function listFiles(dir, prefix = "") {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...listFiles(join(dir, entry.name), path));
    else found.push(path);
  }
  return found.sort();
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Returns where `expected` is not contained in `actual`, and which keys `actual` adds.
export function compareJson(expected, actual, path = "") {
  const problems = [];
  const added = [];
  if (isObject(expected) && isObject(actual)) {
    for (const key of Object.keys(expected)) {
      const child = `${path}/${key}`;
      if (!(key in actual)) problems.push(`${child} is missing`);
      else {
        const result = compareJson(expected[key], actual[key], child);
        problems.push(...result.problems);
        added.push(...result.added);
      }
    }
    for (const key of Object.keys(actual)) if (!(key in expected)) added.push(`${path}/${key}`);
  } else if (JSON.stringify(expected) !== JSON.stringify(actual)) {
    problems.push(`${path || "/"} differs: source ${JSON.stringify(expected)}, package ${JSON.stringify(actual)}`);
  }
  return { problems, added };
}

export function comparePackage(sourceDir, packageDir) {
  const problems = [];
  const notes = [];
  const source = listFiles(sourceDir);
  const packaged = listFiles(packageDir).filter((name) => !name.startsWith("META-INF/"));
  for (const name of source) if (!packaged.includes(name)) problems.push(`${name} is missing from the package`);
  for (const name of packaged) if (!source.includes(name)) problems.push(`${name} is not in the source`);
  for (const name of source.filter((item) => packaged.includes(item))) {
    const a = readFileSync(join(sourceDir, name));
    const b = readFileSync(join(packageDir, name));
    if (name === "manifest.json") {
      const result = compareJson(JSON.parse(a.toString("utf8")), JSON.parse(b.toString("utf8")));
      problems.push(...result.problems.map((item) => `manifest.json: ${item}`));
      notes.push(...result.added.map((item) => `manifest.json gained ${item}`));
    } else if (!a.equals(b)) {
      problems.push(`${name} differs from the source`);
    }
  }
  return { problems, notes };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [sourceDir, packageDir] = process.argv.slice(2);
  if (!sourceDir || !packageDir) {
    console.error("Usage: node scripts/compare-package.mjs <sourceDir> <packageDir>");
    process.exit(2);
  }
  const { problems, notes } = comparePackage(sourceDir, packageDir);
  for (const note of notes) console.log(`note: ${note}`);
  for (const problem of problems) console.error(`error: ${problem}`);
  if (problems.length) process.exit(1);
  console.log("The signed package matches the committed source.");
}
