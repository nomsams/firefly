import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../extension/page.js", import.meta.url), "utf8");
const keysSource = readFileSync(new URL("../extension/keys.js", import.meta.url), "utf8");

test("page snapshots support form entry and keep sign-in fields out of form automation", async () => {
  class Input {
    #value = "";
    events = [];
    maxLength = 100;
    tagName = "INPUT";
    isConnected = true;
    constructor(type, placeholder) { Object.assign(this, { type, placeholder }); }
    get value() { return this.#value; }
    set value(value) { this.#value = value; }
    getAttribute() { return null; }
    getBoundingClientRect() { return { left: 0, top: 0, right: 100, bottom: 20, width: 100, height: 20 }; }
    cloneNode() { return new Input(this.type, this.placeholder); }
    checkVisibility() { return true; }
    matches() { return false; }
    click() {}
    dispatchEvent(event) { this.events.push(event.type); }
  }
  const input = new Input("text", "Table name");
  const password = new Input("password", "Password");
  const location = { href: "https://example.com/" };
  let handler;
  const context = {
    browser: { runtime: { id: "test", onMessage: { addListener(listener) { handler = listener; } } } },
    document: { title: "Test", body: { innerText: "New table" }, querySelectorAll: () => [input, password] },
    location, innerHeight: 800, innerWidth: 1024, crypto, Event,
    HTMLInputElement: Input, HTMLTextAreaElement: class {}, HTMLSelectElement: class {}
  };
  runInNewContext(keysSource, context);
  runInNewContext(source, context);
  const perform = (action, fields) => handler({
    channel: "browser-desk-page", expectedUrl: location.href, action, ...fields
  }, { id: "test" });
  let page = await perform("page.inspect");
  assert.equal(page.elements[0].kind, "text");
  assert.equal(page.elements[1].kind, "sign-in");
  await perform("page.fill", { snapshot: page.snapshot, index: 0, value: "events" });
  assert.equal(input.value, "events");
  assert.deepEqual(input.events, ["input", "change"]);
  const kept = await perform("page.fill", { snapshot: page.snapshot, index: 0, value: "events2" });
  assert.equal(kept.message, "Field updated.", "refs stay valid across actions");
  page = await perform("page.inspect");
  const blocked = await perform("page.fill", { snapshot: page.snapshot, index: 1, value: "placeholder" });
  assert.match(blocked.error, /sign-in directly/);
  assert.equal(password.value, "");
});
