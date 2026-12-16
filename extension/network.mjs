const ENTRY_LIMIT = 40;
const BODY_LIMIT = 4096;
const headerNames = new Set([
  "accept", "accept-language", "cache-control", "content-encoding", "content-length",
  "content-type", "etag", "expires", "last-modified", "pragma", "vary"
]);

function headers(list = []) {
  return list.filter(({ name }) => headerNames.has(name.toLowerCase()))
    .map(({ name, value }) => [name, (value || "").slice(0, 240)]);
}

function requestPreview(body, contentType = "") {
  if (!isText(contentType) || !body?.raw?.[0]?.bytes) return;
  const decoder = new TextDecoder();
  let preview = "";
  let remaining = BODY_LIMIT;
  for (const part of body.raw) {
    if (!part.bytes || remaining <= 0) break;
    const bytes = new Uint8Array(part.bytes).subarray(0, remaining);
    preview += decoder.decode(bytes, { stream: true });
    remaining -= bytes.byteLength;
  }
  return preview + decoder.decode();
}

function isText(contentType) {
  return /^(text\/|application\/(?:[\w.-]+\+)?(?:json|xml|x-www-form-urlencoded)\b)/i.test(contentType);
}

function disconnectReady(stream) {
  if (["transferringdata", "finishedtransferringdata"].includes(stream.status)) {
    try {
      stream.disconnect();
    } catch {
      // Firefox can finish the stream while capture is being stopped.
    }
  }
}

export class NetworkCapture {
  #tabId;
  #entries = new Map();
  #pending = new Map();
  #filters = new Map();
  #listeners = [];
  #sequence = 0;

  get tabId() {
    return this.#tabId;
  }

  start(tabId) {
    this.reset();
    this.#tabId = tabId;
    const events = browser.webRequest;
    const filter = { tabId, urls: ["http://*/*", "https://*/*"] };
    const add = (event, listener, extra) => {
      if (extra) event.addListener(listener, filter, extra);
      else event.addListener(listener, filter);
      this.#listeners.push([event, listener]);
    };
    try {
      add(events.onBeforeRequest, (details) => this.#record(details), ["blocking", "requestBody"]);
      add(events.onBeforeSendHeaders, ({ requestId, requestHeaders }) => {
        const entry = this.#pending.get(requestId);
        if (!entry) return;
        const type = requestHeaders?.find(({ name }) => name.toLowerCase() === "content-type")?.value;
        entry.requestHeaders = headers(requestHeaders);
        entry.request = requestPreview(entry.rawBody, type) ?? entry.request;
        delete entry.rawBody;
      }, ["requestHeaders"]);
      add(events.onHeadersReceived, ({ requestId, statusCode, responseHeaders }) => {
        const entry = this.#pending.get(requestId);
        if (!entry) return;
        entry.status = statusCode;
        entry.responseHeaders = headers(responseHeaders);
        entry.textResponse = isText(responseHeaders?.find(({ name }) => name.toLowerCase() === "content-type")?.value || "");
      }, ["responseHeaders"]);
      add(events.onBeforeRedirect, ({ requestId, timeStamp, statusCode, redirectUrl }) => {
        const entry = this.#pending.get(requestId);
        if (entry) {
          entry.status = statusCode;
          entry.redirect = redirectUrl.slice(0, 2048);
          this.#finish(requestId, timeStamp);
        }
        this.#stopFilter(requestId);
      });
      add(events.onCompleted, ({ requestId, timeStamp }) => this.#finish(requestId, timeStamp));
      add(events.onErrorOccurred, ({ requestId, timeStamp, error }) => this.#finish(requestId, timeStamp, error));
    } catch (error) {
      this.reset();
      throw error;
    }
    return this.read();
  }

  #record({ requestId, url, method, type, timeStamp, requestBody }) {
    if (this.#pending.has(requestId)) this.#finish(requestId, timeStamp);
    this.#stopFilter(requestId);
    const entry = {
      id: String(++this.#sequence), requestId, url: url.slice(0, 2048), method, type, started: timeStamp
    };
    // Keep only small request bodies while waiting for the content type header.
    if (requestBody?.formData) {
      entry.request = JSON.stringify(requestBody.formData).slice(0, BODY_LIMIT);
    } else if (requestBody?.raw?.length) {
      let remaining = BODY_LIMIT;
      const raw = [];
      for (const part of requestBody.raw) {
        if (!part.bytes || !remaining) break;
        const bytes = part.bytes.slice(0, remaining);
        remaining -= bytes.byteLength;
        raw.push({ bytes });
      }
      entry.rawBody = { raw };
    }
    this.#entries.set(entry.id, entry);
    this.#pending.set(requestId, entry);
    if (this.#entries.size > ENTRY_LIMIT) {
      const oldest = this.#entries.values().next().value;
      this.#entries.delete(oldest.id);
      if (this.#pending.get(oldest.requestId) === oldest) {
        this.#pending.delete(oldest.requestId);
        this.#stopFilter(oldest.requestId);
      }
    }
    if (!["xmlhttprequest", "main_frame"].includes(type) || this.#filters.size >= 24) return;

    let stream;
    try {
      stream = browser.webRequest.filterResponseData(requestId);
    } catch {
      return;
    }
    const decoder = new TextDecoder();
    let remaining = BODY_LIMIT;
    const done = () => {
      if (this.#filters.get(requestId) === stream) this.#filters.delete(requestId);
    };
    this.#filters.set(requestId, stream);
    stream.onstart = () => {
      if (this.#filters.get(requestId) !== stream || entry.textResponse === false) {
        done();
        stream.disconnect();
      }
    };
    stream.ondata = ({ data }) => {
      stream.write(data);
      if (this.#filters.get(requestId) !== stream || entry.textResponse === false) {
        done();
        stream.disconnect();
        return;
      }
      const bytes = new Uint8Array(data).subarray(0, remaining);
      remaining -= bytes.byteLength;
      entry.response = (entry.response || "") + decoder.decode(bytes, { stream: remaining > 0 });
      if (!remaining) {
        done();
        stream.disconnect();
      }
    };
    stream.onstop = () => {
      if (entry.response) entry.response += decoder.decode();
      done();
      stream.disconnect();
    };
    stream.onerror = done;
  }

  #finish(id, time, error) {
    const entry = this.#pending.get(id);
    if (entry) {
      this.#pending.delete(id);
      entry.duration = Math.max(0, Math.round(time - entry.started));
      entry.error = error;
      delete entry.rawBody;
    }
  }

  #stopFilter(id) {
    const stream = this.#filters.get(id);
    if (!stream) return;
    this.#filters.delete(id);
    disconnectReady(stream);
  }

  // Optional filters: urlContains matches part of the address, limit keeps the newest few, clear forgets what was returned.
  read({ urlContains, limit, clear } = {}) {
    const wanted = urlContains?.toLowerCase();
    let entries = [...this.#entries.values()].reverse()
      .filter((entry) => !wanted || entry.url.toLowerCase().includes(wanted))
      .map(({ rawBody, requestId, textResponse, ...entry }) => {
        if (textResponse !== true) delete entry.response;
        return entry;
      });
    if (limit) entries = entries.slice(0, limit);
    const result = { tabId: this.#tabId ?? null, entries };
    if (clear) for (const entry of entries) this.#entries.delete(entry.id);
    return result;
  }

  stop() {
    this.#tabId = undefined;
    for (const [event, listener] of this.#listeners.splice(0)) event.removeListener(listener);
    for (const id of this.#filters.keys()) this.#stopFilter(id);
    for (const entry of this.#pending.values()) delete entry.rawBody;
    this.#pending.clear();
    return this.read();
  }

  reset() {
    this.stop();
    this.#entries.clear();
  }
}
