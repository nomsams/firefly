import { COMMAND_MS, KEY_PATTERN, LEASE_MS, relayAddress } from "./protocol.mjs";

function canRetryHeartbeat(error, lastContact) {
  return (!error.status || error.status >= 500) && performance.now() - lastContact < LEASE_MS;
}

export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function relayConfig(address, secret) {
  const key = secret.trim();
  if (!KEY_PATTERN.test(key)) throw new Error("Paste the full 64-character relay key or pairing code.");
  const base = relayAddress(address);
  const url = new URL(base);
  return { base, key, permission: `${url.protocol}//${url.hostname}/*` };
}

export async function relayCall(config, route, { body, signal, keepalive, timeout = 4000 } = {}) {
  const deadlines = [AbortSignal.timeout(timeout)];
  if (signal) deadlines.push(signal);
  const headers = { Authorization: `Bearer ${config.key}` };
  if (config.sessionId) headers["X-Browser-Desk-Session"] = config.sessionId;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let response;
  try {
    response = await fetch(`${config.base}/v1/${route}`, {
      method: "POST", headers, body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any(deadlines), redirect: "error", cache: "no-store",
      credentials: "omit", referrerPolicy: "no-referrer", keepalive
    });
  } catch {
    throw new Error("The relay could not be reached. Check the address, terminal, and tunnel.");
  }
  const value = await response.json().catch(() => null);
  if (response.ok && (!value || typeof value !== "object" || Array.isArray(value))) {
    throw Object.assign(new Error("The address did not return a Browser Desk relay response."), { status: 502 });
  }
  if (!response.ok || value?.error) {
    throw Object.assign(new Error(value?.error || "The relay rejected the request."), { status: response.status });
  }
  return value;
}

export class ShareSession {
  #abort = new AbortController();
  #paired = false;
  #running = false;
  #supportsHeartbeat = true;
  #lastContact;

  constructor(config, control, onStatus, onEnd) {
    this.config = { ...config, sessionId: newKey() };
    this.control = control;
    this.onStatus = onStatus;
    this.onEnd = onEnd;
    this.code = newKey();
  }

  async start() {
    await relayCall(this.config, "host/start", { body: { code: this.code }, signal: this.#abort.signal });
    this.#lastContact = performance.now();
    this.#poll();
  }

  async #poll() {
    const signal = this.#abort.signal;
    if (signal.aborted) return;
    const heartbeat = this.#running;
    if (heartbeat && !this.#supportsHeartbeat) {
      setTimeout(() => this.#poll(), 450);
      return;
    }
    try {
      const { next, paired } = await relayCall(this.config, heartbeat ? "host/heartbeat" : "host/poll", { signal });
      this.#lastContact = performance.now();
      signal.throwIfAborted();
      if (paired !== this.#paired) {
        this.#paired = paired;
        this.onStatus(paired);
      }
      if (next) {
        this.#running = true;
        this.#run(next);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (heartbeat && error.status === 404) {
        this.#supportsHeartbeat = false;
      } else if (!canRetryHeartbeat(error, this.#lastContact)) {
        this.stop(error.message);
        return;
      }
    }
    if (!signal.aborted) setTimeout(() => this.#poll(), 450);
  }

  async #run(job) {
    const signal = this.#abort.signal;
    const watchdog = setTimeout(() => this.stop("Firefox did not finish a browser command. Start sharing again to reconnect."), COMMAND_MS + 1000);
    try {
      const result = await this.control.run(job.command, signal)
        .then((data) => ({ data }), (error) => ({ error: error.message }));
      signal.throwIfAborted();
      await relayCall(this.config, "host/result", { body: { id: job.id, ...result }, signal });
    } catch (error) {
      if (!signal.aborted && error.status === 401) this.stop(error.message);
      // The relay can time out this command without ending the sharing session.
    } finally {
      clearTimeout(watchdog);
      this.#running = false;
    }
  }

  stop(message = "Sharing stopped.") {
    if (this.#abort.signal.aborted) return;
    this.#abort.abort();
    this.control.network.reset();
    relayCall(this.config, "host/stop", { keepalive: true }).catch(() => {});
    this.onEnd(message);
  }
}

export class RemoteSession {
  #abort = new AbortController();
  #timer;
  #lastContact = performance.now();
  #pending = Promise.resolve();

  static async connect(config, onEnd) {
    const { token } = await relayCall(config, "controller/connect");
    if (typeof token !== "string" || !KEY_PATTERN.test(token)) throw new Error("The relay returned an invalid session.");
    return new RemoteSession({ ...config, key: token }, onEnd);
  }

  constructor(config, onEnd) {
    this.config = config;
    this.onEnd = onEnd;
    this.#timer = setTimeout(() => this.#heartbeat(), 2300);
  }

  async #heartbeat() {
    const signal = this.#abort.signal;
    if (signal.aborted) return;
    let delay = 2300;
    try {
      await relayCall(this.config, "controller/status", { signal });
      this.#lastContact = performance.now();
    } catch (error) {
      if (signal.aborted) return;
      if (!canRetryHeartbeat(error, this.#lastContact)) {
        this.stop(error.message);
        return;
      }
      delay = 450;
    }
    if (!signal.aborted) this.#timer = setTimeout(() => this.#heartbeat(), delay);
  }

  run(command) {
    const signal = this.#abort.signal;
    const result = this.#pending.then(async () => {
      signal.throwIfAborted();
      const { data } = await relayCall(this.config, "controller/action", {
        body: command, signal, timeout: COMMAND_MS + 2000
      });
      return data;
    });
    this.#pending = result.catch(() => {});
    return result;
  }

  stop(message = "Remote browser disconnected.") {
    if (this.#abort.signal.aborted) return;
    clearTimeout(this.#timer);
    this.#abort.abort();
    relayCall(this.config, "controller/stop", { keepalive: true }).catch(() => {});
    this.onEnd(message);
  }
}
