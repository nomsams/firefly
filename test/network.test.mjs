import assert from "node:assert/strict";
import { test } from "node:test";
import { NetworkCapture } from "../extension/network.mjs";

function installNetwork(t, filterResponseData) {
  const names = [
    "onBeforeRequest", "onBeforeSendHeaders", "onHeadersReceived",
    "onBeforeRedirect", "onCompleted", "onErrorOccurred"
  ];
  const webRequest = Object.fromEntries(names.map((name) => {
    let callback;
    return [name, {
      addListener(listener, filter, extra) {
        assert.deepEqual(filter, { tabId: 7, urls: ["http://*/*", "https://*/*"] });
        if (name === "onErrorOccurred") assert.equal(extra, undefined);
        callback = listener;
      },
      removeListener() { callback = undefined; },
      fire(details) { callback?.(details); }
    }];
  }));
  globalThis.browser = { webRequest: { ...webRequest, filterResponseData } };
  t.after(() => { delete globalThis.browser; });
  return webRequest;
}

test("preserves redirect legs that share a Firefox request identifier", (t) => {
  const events = installNetwork(t);
  const capture = new NetworkCapture();
  const firstUrl = "https://example.com/old";
  const finalUrl = "https://example.com/new";
  capture.start(7);
  events.onBeforeRequest.fire({ requestId: "1", url: firstUrl, method: "GET", type: "image", timeStamp: 10 });
  events.onBeforeRedirect.fire({ requestId: "1", redirectUrl: finalUrl, statusCode: 302, timeStamp: 25 });
  events.onBeforeRequest.fire({ requestId: "1", url: finalUrl, method: "GET", type: "image", timeStamp: 30 });
  events.onHeadersReceived.fire({ requestId: "1", statusCode: 200 });
  events.onCompleted.fire({ requestId: "1", timeStamp: 45 });
  const { entries } = capture.stop();
  assert.deepEqual(entries.map(({ url, status, duration }) => [url, status, duration]), [
    [finalUrl, 200, 15], [firstUrl, 302, 15]
  ]);
  assert.notEqual(entries[0].id, entries[1].id);
  assert.equal(entries[1].redirect, finalUrl);
});

test("forwards the full response chunk before cutting off the text preview", (t) => {
  const stream = { status: "transferringdata", write: t.mock.fn(), disconnect: t.mock.fn() };
  const events = installNetwork(t, () => stream);
  const capture = new NetworkCapture();
  capture.start(7);
  events.onBeforeRequest.fire({
    requestId: "1", url: "https://example.com/", method: "GET", type: "xmlhttprequest", timeStamp: 0
  });
  events.onHeadersReceived.fire({ requestId: "1", statusCode: 200, responseHeaders: [
    { name: "Content-Type", value: "text/plain" }
  ] });
  const data = new TextEncoder().encode("a".repeat(8192)).buffer;
  stream.ondata({ data });
  assert.equal(stream.write.mock.calls[0].arguments[0], data);
  assert.equal(stream.disconnect.mock.callCount(), 1);
  assert.equal(capture.stop().entries[0].response.length, 4096);
});

test("reads can filter by address, limit to the newest and forget what they returned", (t) => {
  const events = installNetwork(t);
  const capture = new NetworkCapture();
  capture.start(7);
  for (const [id, url] of [["1", "https://a.example/api/one"], ["2", "https://a.example/img.png"], ["3", "https://a.example/api/two"]]) {
    events.onBeforeRequest.fire({ requestId: id, url, method: "GET", type: "xhr", timeStamp: Number(id) });
    events.onCompleted.fire({ requestId: id, timeStamp: Number(id) + 1 });
  }
  assert.deepEqual(capture.read({ urlContains: "/API/" }).entries.map((entry) => entry.url), ["https://a.example/api/two", "https://a.example/api/one"]);
  assert.deepEqual(capture.read({ limit: 1 }).entries.map((entry) => entry.url), ["https://a.example/api/two"]);
  assert.equal(capture.read({ clear: true, limit: 1 }).entries.length, 1);
  assert.deepEqual(capture.read().entries.map((entry) => entry.url), ["https://a.example/img.png", "https://a.example/api/one"], "only what was returned was forgotten");
  capture.stop();
});
