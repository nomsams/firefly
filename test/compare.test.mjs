import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compareJson, comparePackage } from "../scripts/compare-package.mjs";

function tree(files) {
  const dir = mkdtempSync(join(tmpdir(), "cmp-"));
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, ".."), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

test("compareJson accepts fields added by signing but not changed or removed ones", () => {
  assert.deepEqual(compareJson({ a: 1, b: { c: [1, 2] } }, { a: 1, b: { c: [1, 2], d: true }, e: 2 }),
    { problems: [], added: ["/b/d", "/e"] });
  assert.equal(compareJson({ a: 1 }, { a: 2 }).problems.length, 1);
  assert.equal(compareJson({ a: 1 }, {}).problems.length, 1);
  assert.equal(compareJson({ a: [1, 2] }, { a: [1] }).problems.length, 1);
});

test("comparePackage ignores META-INF, tolerates manifest additions and catches tampering", () => {
  const source = tree({ "manifest.json": '{"version":"1"}', "page.js": "ok", "sub/x.js": "x" });
  const signed = tree({ "manifest.json": '{ "version": "1", "extra": 1 }', "page.js": "ok", "sub/x.js": "x", "META-INF/sig": "s" });
  assert.deepEqual(comparePackage(source, signed), { problems: [], notes: ["manifest.json gained /extra"] });
  const tampered = tree({ "manifest.json": '{"version":"1"}', "page.js": "evil", "sub/x.js": "x", "new.js": "n" });
  const { problems } = comparePackage(source, tampered);
  assert.ok(problems.includes("page.js differs from the source"));
  assert.ok(problems.includes("new.js is not in the source"));
});
