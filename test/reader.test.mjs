import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../extension/reader.js", import.meta.url), "utf8");
const context = {};
runInNewContext(source, context);
const reader = context.browserDeskReader;
const plain = (value) => JSON.parse(JSON.stringify(value));

// A tiny stand-in for the DOM: enough structure for the reader to walk.
const text = (value) => ({ nodeType: 3, nodeValue: value });
function el(tag, attrs = {}, ...kids) {
  const node = {
    nodeType: 1, tagName: tag.toUpperCase(), hidden: Boolean(attrs.hidden), href: attrs.href,
    childNodes: kids.map((kid) => (typeof kid === "string" ? text(kid) : kid)),
    getAttribute: (name) => attrs[name] ?? null
  };
  Object.defineProperty(node, "textContent", {
    get: () => node.childNodes.map((child) => (child.nodeType === 3 ? child.nodeValue : child.textContent)).join("")
  });
  return node;
}

const page = el("body", {},
  el("header", {}, el("a", { href: "https://site.example/" }, "Logo"), el("nav", {}, el("a", { href: "https://site.example/p" }, "Pricing"))),
  el("div", { id: "cookies" }, "Cookie banner ", el("button", {}, "Accept")),
  el("main", {},
    el("article", {},
      el("header", {}, el("h1", {}, "How to brew tea"), el("p", {}, "By Sam")),
      el("p", {}, "Tea is ", el("strong", {}, "simple"), ". Read the ", el("a", { href: "https://example.org/guide" }, "full guide"),
        " or ", el("a", { href: "#top" }, "jump up"), ".", el("span", { hidden: true }, "SECRET-HIDDEN"), el("span", { "aria-hidden": "true" }, "ARIA-HIDDEN")),
      el("h2", {}, "Water"),
      el("ul", {}, el("li", {}, "Boil it"), el("li", {}, "Cool", el("ul", {}, el("li", {}, "one minute")))),
      el("h2", {}, "Steeping"),
      el("ol", {}, el("li", {}, "Add leaves"), el("li", {}, "Wait")),
      el("table", {}, el("tr", {}, el("th", {}, "Tea"), el("th", {}, "Time")), el("tr", {}, el("td", {}, "Green"), el("td", {}, "2 min"))),
      el("pre", {}, "kettle.on()\n  steep(3)"),
      el("blockquote", {}, "Patience."),
      el("aside", {}, "Related: coffee"),
      el("p", {}, "x".repeat(50))
    )
  ),
  el("footer", {}, "Copyright"));

test("reading mode keeps the content, drops page chrome and formats it compactly", () => {
  const { text: out, outline } = reader.readText(reader.pickRoot({
    querySelector: (selector) => (selector.startsWith("main") ? page.childNodes[2] : null), body: page, querySelectorAll: () => []
  }), { pageUrl: "https://example.com/a" });
  assert.match(out, /^# How to brew tea\n\nBy Sam\n\nTea is simple\. Read the \[full guide\]\(https:\/\/example\.org\/guide\) or jump up\./);
  assert.match(out, /## Water\n\n- Boil it\n- Cool\n  - one minute\n\n## Steeping\n\n1\. Add leaves\n2\. Wait\n\n\| Tea \| Time \|\n\| Green \| 2 min \|\n\n```\nkettle\.on\(\)\n {2}steep\(3\)\n```\n\n> Patience\./);
  for (const gone of ["Logo", "Pricing", "Cookie", "Accept", "Related", "Copyright", "SECRET-HIDDEN", "ARIA-HIDDEN"]) {
    assert.ok(!out.includes(gone), `${gone} should not be read`);
  }
  assert.deepEqual(plain(outline.map(({ level, text: title }) => [level, title])), [[1, "How to brew tea"], [2, "Water"], [2, "Steeping"]]);
  assert.equal(out.slice(outline[1].offset, outline[1].offset + 8), "## Water");
});

test("without a main element the whole body is read but navigation and footers still go", () => {
  const { text: out } = reader.readText(page, {});
  assert.ok(out.includes("Cookie banner"), "no heuristic can tell a plain div from content");
  assert.ok(!out.includes("Pricing") && !out.includes("Copyright") && !out.includes("Related"));
  assert.ok(out.includes("How to brew tea"));
});

test("an element the visibility check rejects is skipped", () => {
  const out = reader.readText(el("div", {}, el("p", { class: "gone" }, "Hidden by CSS"), el("p", {}, "Shown")), {
    visible: (node) => node.getAttribute("class") !== "gone"
  });
  assert.equal(out.text, "Shown");
});

test("pages of text end on a line break, continue at nextOffset and can jump to a heading", () => {
  const result = reader.readText(reader.pickRoot({ querySelector: () => page.childNodes[2], body: page, querySelectorAll: () => [] }), {});
  const first = reader.slicePage(result, { maxChars: 120 });
  assert.equal(first.offset, 0);
  assert.ok(first.nextOffset > 0 && first.nextOffset <= 120);
  assert.equal(first.length, result.text.length);
  let collected = first.text;
  let next = first.nextOffset;
  while (next !== null) {
    const part = reader.slicePage(result, { offset: next, maxChars: 120 });
    collected += result.text.slice(next - 0, part.offset) + part.text;
    next = part.nextOffset;
  }
  assert.ok(collected.replace(/\s+/g, "").includes("kettle.on()steep(3)"));
  const jump = reader.slicePage(result, { section: "steep", maxChars: 40 });
  assert.equal(jump.text.slice(0, 11), "## Steeping");
  const missing = reader.slicePage(result, { section: "nothing like this", maxChars: 40 });
  assert.match(missing.note, /No heading contains/);
  const end = reader.slicePage(result, { offset: result.text.length + 50 });
  assert.equal(end.text, "");
  assert.equal(end.nextOffset, null);
});

test("controls are ranked against a description, with an optional role", () => {
  const item = (label, extra = {}) => ({ label, role: "", kind: "click", tag: "button", type: "", name: "", placeholder: "", title: "", href: "", value: "", context: "", ...extra });
  const items = [
    item("Cancel"), item("Send message", { context: "form" }), item("Send"), item("Message history", { tag: "a", href: "https://x.example/history" }),
    item("Email", { kind: "text", tag: "input", type: "text", placeholder: "you@example.com" }),
    item("Search", { tag: "input", type: "text", kind: "text", name: "q", placeholder: "Find a message" })
  ];
  const labels = (query, role) => plain(reader.rank(items, query, role).map((entry) => entry.label));
  assert.deepEqual(labels("send message button"), ["Send message"], "all required words must match, so the weaker partial matches are dropped");
  assert.equal(labels("send")[0], "Send", "an exact label ranks first");
  assert.deepEqual(labels("email field"), ["Email"]);
  assert.deepEqual(labels("you@example.com"), ["Email"], "placeholders count");
  assert.deepEqual(labels("message", "link"), ["Message history"]);
  assert.deepEqual(labels("", undefined), [], "an empty description matches nothing");
  assert.deepEqual(labels("button", "button"), ["Cancel", "Send message", "Send"], "a role alone lists every control of that kind");
  assert.deepEqual(labels("cancel", "link"), []);
  assert.deepEqual(labels("zzz nothing"), []);
  assert.equal(reader.rank(items, "message", undefined, 1).length, 1, "the limit applies");
});
