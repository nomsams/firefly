import {
  commandBudget, commandLane, HANDSHAKE_MS, HEARTBEAT_MS, KEY_PATTERN, MAX_PARALLEL, MAX_RESULT_BYTES, PAIRING_MS,
  PEER_TIMEOUT_MS, RELAY_URL, RELAY_WAIT_MS, relayAddress, validateCommand
} from "./protocol.mjs";

import { connectPeer, hostPeer, NTFY_URL, ntfyBackend, PeerTransport } from "./p2p.mjs";
import { acceptHandshake, ChannelError, CodeUsedError, pairingKeys, refuseHandshake, startHandshake } from "./secure.mjs";

export function newKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// `secret` is the pairing code. The host side has none yet, so it is optional.
export function relayConfig(address, secret, method = "relay") {
  const base = relayAddress(address);
  const url = new URL(base);
  const config = { base, method, permission: `${url.protocol}//${url.hostname}/*` };
  if (secret !== undefined) {
    const key = secret.trim();
    if (!KEY_PATTERN.test(key)) throw new Error("Paste the full 64-character pairing code.");
    config.key = key;
  }
  return config;
}

// How two Firefoxes connect: "p2p" (a direct WebRTC channel; the address is only the service that introduces
// them, a public ntfy topic unless a relay is given) or "relay" (everything goes through the relay).
export function connectionConfig({ method = "p2p", relay, signaling } = {}, secret) {
  if (method !== "p2p" && method !== "relay") throw new Error('Choose a connection method: "p2p" or "relay".');
  if (method === "relay") return relayConfig(relay ?? RELAY_URL, secret, "relay");
  return { ...relayConfig(relay ?? signaling ?? NTFY_URL, secret, "p2p"), signalKind: relay ? "relay" : "ntfy" };
}

export async function relayCall(config, route, { body, signal, keepalive, timeout = 8000 } = {}) {
  const deadlines = [AbortSignal.timeout(timeout)];
  if (signal) deadlines.push(signal);
  let response;
  try {
    response = await fetch(`${config.base}/v2/${route}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}),
      signal: AbortSignal.any(deadlines), redirect: "error", cache: "no-store",
      credentials: "omit", referrerPolicy: "no-referrer", keepalive
    });
  } catch {
    throw new Error("The relay could not be reached. Check its address and that it is running.");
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

const relayTransport = (config) => ({
  recv: ({ sid, as, ack, wait, signal }) => relayCall(config, "recv", { body: { sid, as, ack, wait }, signal, timeout: wait + 6000 }),
  send: ({ sid, to, m, signal }) => relayCall(config, "send", { body: { sid, to, m }, signal, timeout: 30000 }),
  close: ({ sid }) => relayCall(config, "close", { body: { sid }, keepalive: true, timeout: 2000 })
});

// Introductions through a relay use one shared mailbox that nobody acknowledges, so every message stays listed.
function relayBackend(config, keys) {
  const body = { sid: keys.mailbox };
  return {
    put: (text, signal) => relayCall(config, "send", { body: { ...body, to: "h", m: text }, signal, timeout: 8000 }).then(() => {}),
    list: async (signal) => (await relayCall(config, "recv", { body: { ...body, as: "h", ack: 0, wait: 0 }, signal, timeout: 8000 })).msgs
      .map(({ m }) => m).filter((text) => typeof text === "string")
  };
}

const signalBackend = (config, keys) => config.signalKind === "relay" ? relayBackend(config, keys) : ntfyBackend(config.base, keys.topic);

const nap = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

// One end of an encrypted session: a mailbox on the relay plus an authenticated channel.
class Link {
  #abort = new AbortController();
  #outbox = Promise.resolve();
  #ack = 0;
  #beat;
  channel;
  heard = performance.now();

  constructor(config, mailbox, side, timing = {}) {
    this.config = config;
    this.transport = config.transport ?? relayTransport(config);
    this.transport.watch?.((message) => this.fail(message));
    this.mailbox = mailbox;
    this.side = side;
    this.peer = side === "h" ? undefined : "h";
    this.peerTimeoutMs = timing.peerTimeoutMs ?? PEER_TIMEOUT_MS;
    this.heartbeatMs = timing.heartbeatMs ?? HEARTBEAT_MS;
  }

  get signal() {
    return this.#abort.signal;
  }

  get stopped() {
    return this.#abort.signal.aborted;
  }

  // Asks the owning session to end; before a session exists the link just stops.
  fail(message) {
    if (this.onFail) this.onFail(message);
    else this.stop();
  }

  // Waits for new relay messages; an empty list means nothing arrived yet.
  async receive(wait = RELAY_WAIT_MS, signal = this.signal) {
    wait = Math.round(wait);
    const { msgs } = await this.transport.recv({ sid: this.mailbox, as: this.side, ack: this.#ack, wait, signal });
    if (!Array.isArray(msgs)) throw new Error("The relay sent an unexpected reply.");
    for (const { i } of msgs) if (Number.isSafeInteger(i)) this.#ack = Math.max(this.#ack, i);
    return msgs.map(({ m }) => m).filter((text) => typeof text === "string");
  }

  async post(text, signal, to = this.peer) {
    let failure;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        await this.transport.send({ sid: this.mailbox, to, m: text, signal });
        return;
      } catch (error) {
        failure = error;
        if (signal?.aborted || (error.status >= 400 && error.status < 500)) break;
        await nap(300 * (attempt + 1), signal);
      }
    }
    throw failure;
  }

  // Encrypts and sends in order. A record that cannot be delivered ends the session, because the
  // peer would otherwise see a gap in the sequence.
  send(value) {
    const sent = this.#outbox.then(async () => {
      if (this.stopped) return;
      await this.post(await this.channel.seal(value));
    });
    this.#outbox = sent.catch(() => {});
    return sent.catch((error) => {
      this.fail(error.message);
      throw error;
    });
  }

  // Reads relay messages until the session ends, passing each to `onText`.
  async pump(onText) {
    let failures = 0;
    while (!this.stopped) {
      try {
        for (const text of await this.receive()) {
          try {
            await onText(text);
          } catch (error) {
            if (error instanceof ChannelError) throw error;
          }
        }
        failures = 0;
      } catch (error) {
        if (this.stopped) return;
        if (error instanceof ChannelError) {
          this.fail(error.message);
          return;
        }
        failures += 1;
        await nap(Math.min(450 * failures, 3000), this.signal);
      }
    }
  }

  // Heartbeats keep both ends aware that the other is alive, whatever else is running.
  startHeartbeat(extra) {
    this.#beat = setInterval(() => {
      if (this.stopped) return;
      extra?.();
      if (!this.channel) return;
      if (performance.now() - this.heard > this.peerTimeoutMs) {
        this.fail("The other side stopped responding.");
        return;
      }
      this.send({ t: "hb" }).catch(() => {});
    }, this.heartbeatMs);
  }

  // Says goodbye after in-flight records are delivered, so the peer sees no gap in the sequence.
  // Only the side that owns the mailbox closes it.
  async farewell({ close = true } = {}) {
    try {
      await Promise.race([this.#outbox, nap(2000)]);
      if (this.channel) await this.post(await this.channel.seal({ t: "bye" }), AbortSignal.timeout(2000));
    } catch {
      // The other side will notice the missing heartbeats.
    }
    if (close) Promise.resolve(this.transport.close?.({ sid: this.mailbox })).catch(() => {});
    this.transport.release?.();
  }

  stop() {
    if (this.stopped) return false;
    clearInterval(this.#beat);
    this.#abort.abort();
    return true;
  }
}

export class ShareSession {
  #link;
  #keys;
  #locked = false;
  #active = new Map();
  #handshakeAt = 0;
  #pairing;
  #peer;

  constructor(config, control, onStatus, onEnd, timing = {}) {
    this.config = config;
    this.control = control;
    this.onStatus = onStatus;
    this.onEnd = onEnd;
    this.timing = timing;
    this.code = newKey();
  }

  async start() {
    this.#keys = await pairingKeys(this.code);
    let transport;
    if (this.config.method === "p2p") {
      // The offer goes out first, so an unreachable signaling service is reported straight away.
      transport = new PeerTransport();
      this.#peer = await hostPeer({
        config: this.config, keys: this.#keys, transport, backend: signalBackend(this.config, this.#keys),
        onFail: (message) => this.stop(message), timing: this.timing
      });
    }
    this.#link = new Link(transport ? { ...this.config, transport } : this.config, this.#keys.mailbox, "h", this.timing);
    this.#link.onFail = (message) => this.stop(message);
    // Fail early when the relay is wrong or down, and create the mailbox.
    await this.#link.receive(0);
    this.#pairing = setTimeout(() => {
      if (!this.#locked) this.stop("The pairing code expired. Start sharing again.");
    }, this.timing.pairingMs ?? PAIRING_MS);
    this.#link.startHeartbeat(() => {
      // A hello that never led to a first authentic message frees the code for another attempt.
      if (!this.#locked && this.#link.channel && performance.now() - this.#handshakeAt > HANDSHAKE_MS) {
        this.#link.channel = undefined;
      }
    });
    this.#link.pump((text) => this.#handle(text)).catch(() => {});
  }

  async #handle(text) {
    const link = this.#link;
    let type;
    try {
      type = JSON.parse(text)?.t;
    } catch {
      return;
    }
    if (type === "hello") {
      try {
        if (this.#locked) {
          const { reply, lane } = await refuseHandshake(this.#keys, text);
          await link.post(reply, undefined, `c-${lane}`);
          return;
        }
        const { reply, channel, lane } = await acceptHandshake(this.#keys, text);
        link.channel = channel;
        link.peer = `c-${lane}`;
        link.heard = this.#handshakeAt = performance.now();
        await link.post(reply);
      } catch {
        // Not from someone who knows the pairing code, or a failed send. Ignore it.
      }
      return;
    }
    if (type !== "data" || !link.channel) return;
    const message = await link.channel.open(text);
    if (!message || typeof message !== "object") return;
    link.heard = performance.now();
    if (!this.#locked) {
      this.#locked = true;
      clearTimeout(this.#pairing);
      this.onStatus(true);
    }
    if (message.t === "ready") await link.send({ t: "ready" });
    else if (message.t === "bye") this.stop("The controller disconnected.");
    else if (message.t === "cmd") this.#run(message);
  }

  async #run({ id, command }) {
    const link = this.#link;
    if (typeof id !== "string" || id.length > 64) return;
    const lane = commandLane(command);
    const refuse = !validateCommand(command) ? "Unsupported browser command."
      : this.#active.size >= MAX_PARALLEL ? "Too many browser commands are running at once."
      : [...this.#active.values()].includes(lane) ? "That tab already has a command running." : "";
    if (refuse) {
      link.send({ t: "res", id, error: refuse }).catch(() => {});
      return;
    }
    this.#active.set(id, lane);
    const watchdog = setTimeout(
      () => this.stop("Firefox did not finish a browser command. Start sharing again."),
      commandBudget(command) + 1000
    );
    try {
      let result = await this.control.run(command, link.signal)
        .then((data) => ({ data }), (error) => ({ error: String(error.message).slice(0, 500) }));
      if (link.stopped) return;
      if (JSON.stringify(result).length > MAX_RESULT_BYTES) result = { error: "The browser result exceeded the size limit." };
      await link.send({ t: "res", id, ...result });
    } catch {
      // send() ended the session if the relay stayed unreachable.
    } finally {
      clearTimeout(watchdog);
      this.#active.delete(id);
    }
  }

  stop(message = "Sharing stopped.") {
    const link = this.#link;
    this.#peer?.stop();
    if (!link || !link.stop()) return;
    clearTimeout(this.#pairing);
    this.control.network.reset();
    link.farewell();
    this.onEnd(message);
  }
}

export class RemoteSession {
  #link;
  #lanes = new Map();
  #waiting = new Map();

  // Pairs with a host. `timing` lets tests shorten the waits.
  static async connect(config, onEnd, timing = {}) {
    const keys = await pairingKeys(config.key);
    const { hello, finish, lane } = await startHandshake(keys);
    const transport = config.method === "p2p"
      ? await connectPeer({ config, keys, backend: signalBackend(config, keys), timing })
      : undefined;
    const link = new Link(transport ? { ...config, transport } : config, keys.mailbox, `c-${lane}`, timing);
    const until = performance.now() + (timing.handshakeMs ?? HANDSHAKE_MS);
    const wait = () => Math.max(100, Math.min(2000, until - performance.now()));
    let confirmed = false;
    try {
      await link.post(hello);
      while (!link.channel && performance.now() < until) {
        for (const text of await link.receive(wait())) {
          if (link.channel) break;
          try {
            link.channel = await finish(text);
          } catch (error) {
            if (error instanceof CodeUsedError) throw error;
            // Anything else is not the host's reply to this hello.
          }
        }
      }
      if (!link.channel) {
        throw new Error("The host did not answer. Check the pairing code, the relay address, and that sharing is still on.");
      }
      await link.send({ t: "ready" });
      while (!confirmed && performance.now() < until) {
        for (const text of await link.receive(wait())) {
          const message = await link.channel.open(text);
          if (message?.t === "ready") confirmed = true;
        }
      }
      if (!confirmed) throw new Error("The host did not confirm the secure channel. Ask it to start sharing again.");
    } catch (error) {
      link.stop();
      link.farewell({ close: false });
      throw error;
    }
    return new RemoteSession(link, onEnd);
  }

  constructor(link, onEnd) {
    this.#link = link;
    this.config = link.config;
    this.onEnd = onEnd;
    link.onFail = (message) => this.stop(message);
    link.heard = performance.now();
    link.startHeartbeat();
    link.pump((text) => this.#handle(text)).catch(() => {});
  }

  async #handle(text) {
    const link = this.#link;
    const message = await link.channel.open(text);
    if (!message || typeof message !== "object") return;
    link.heard = performance.now();
    if (message.t === "res") {
      const waiter = this.#waiting.get(message.id);
      if (!waiter) return;
      this.#waiting.delete(message.id);
      clearTimeout(waiter.timer);
      if (typeof message.error === "string") waiter.reject(new Error(message.error));
      else waiter.resolve(message.data);
    } else if (message.t === "bye") {
      this.stop("The host ended the session.");
    }
  }

  // Commands for the same tab (or the same kind of global work) run in order; other tabs run alongside.
  run(command) {
    const link = this.#link;
    const lane = commandLane(command);
    const result = (this.#lanes.get(lane) ?? Promise.resolve()).then(() => {
      if (link.stopped) throw new Error("Remote browser disconnected.");
      if (!validateCommand(command)) throw new Error("Unsupported browser command.");
      const id = crypto.randomUUID();
      const answer = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.#waiting.delete(id);
          reject(new Error("No result arrived. Check the browser before retrying."));
        }, commandBudget(command) + 4000);
        this.#waiting.set(id, { resolve, reject, timer });
      });
      answer.catch(() => {});
      return link.send({ t: "cmd", id, command }).then(() => answer, (error) => {
        const waiter = this.#waiting.get(id);
        if (waiter) clearTimeout(waiter.timer);
        this.#waiting.delete(id);
        throw error;
      });
    });
    const tail = result.catch(() => {});
    this.#lanes.set(lane, tail);
    tail.then(() => {
      if (this.#lanes.get(lane) === tail) this.#lanes.delete(lane);
    });
    return result;
  }

  stop(message = "Remote browser disconnected.") {
    const link = this.#link;
    if (!link.stop()) return;
    for (const [id, waiter] of this.#waiting) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
      this.#waiting.delete(id);
    }
    link.farewell({ close: false });
    this.onEnd(message);
  }
}
