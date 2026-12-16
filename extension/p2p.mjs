// Direct (peer-to-peer) connections for Browser Desk, over a WebRTC data channel.
//
// The data channel replaces the relay as the thing that moves the encrypted records. Nothing above it
// changes: the same pairing-code handshake and AES-GCM records run inside it. Two machines that cannot
// reach each other still need an introduction, so the host posts an offer and the controller an answer
// through a small signaling service. Both are compressed and sealed with the pairing code first, so
// that service sees only ciphertext under a topic nobody without the code can guess.
import { MAX_MESSAGE_BYTES } from "./protocol.mjs";
import { openSignal, sealSignal, signalNonce } from "./secure.mjs";

export const NTFY_URL = "https://ntfy.sh";
export const STUN_SERVERS = ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"];
const CHUNK = 16000;
const HIGH_WATER = 1 << 20;
const MAX_CHUNKS = Math.ceil((MAX_MESSAGE_BYTES + 4096) / CHUNK) + 1;

const sleep = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

const closedError = () => new Error("The direct connection closed.");

// Moves strings between two peers, with the same send/receive shape the relay has.
export class PeerTransport {
  #queue = [];
  #next = 1;
  #wake;
  #pc;
  #dc;
  #opened = false;
  #closed = false;
  #released = false;
  #watchers = [];
  #openWaiters = [];
  #parts = new Map();
  #outgoing = 0;
  #chain = Promise.resolve();
  openMs = 30000;

  get opened() {
    return this.#opened;
  }

  watch(callback) {
    this.#watchers.push(callback);
  }

  // Uses a data channel. A newer one replaces an older attempt that never worked.
  attach(pc, dc) {
    this.#detach();
    this.#pc = pc;
    this.#dc = dc;
    this.#opened = false;
    this.#queue = [];
    this.#parts.clear();
    dc.onopen = () => { if (dc === this.#dc) this.#markOpen(); };
    dc.onmessage = (event) => { if (dc === this.#dc) this.#receive(event.data); };
    dc.onclose = () => { if (dc === this.#dc) this.#lost(); };
    dc.onerror = () => {};
    pc.onconnectionstatechange = () => {
      if (pc === this.#pc && (pc.connectionState === "failed" || pc.connectionState === "closed")) this.#lost();
    };
    if (dc.readyState === "open") this.#markOpen();
  }

  #detach() {
    for (const thing of [this.#dc, this.#pc]) {
      if (!thing) continue;
      thing.onopen = thing.onmessage = thing.onclose = thing.onerror = thing.onconnectionstatechange = null;
      try {
        thing.close();
      } catch {
        // Already closed.
      }
    }
    this.#dc = this.#pc = undefined;
  }

  #markOpen() {
    this.#opened = true;
    for (const waiter of this.#openWaiters.splice(0)) waiter.resolve();
  }

  #lost() {
    if (this.#closed) return;
    if (!this.#opened) {
      // An attempt that never worked is not the end of the session; the caller tries again.
      for (const waiter of this.#openWaiters.splice(0)) waiter.reject(new Error("The direct connection did not open."));
      return;
    }
    this.#closed = true;
    for (const waiter of this.#openWaiters.splice(0)) waiter.reject(closedError());
    this.#wake?.();
    for (const callback of this.#watchers) callback(closedError().message);
  }

  whenOpen(ms = this.openMs, signal) {
    if (this.#opened) return Promise.resolve();
    if (this.#closed) return Promise.reject(closedError());
    return new Promise((resolve, reject) => {
      const waiter = { resolve: () => { clearTimeout(timer); resolve(); }, reject: (error) => { clearTimeout(timer); reject(error); } };
      const timer = setTimeout(() => {
        this.#openWaiters.splice(this.#openWaiters.indexOf(waiter), 1);
        reject(new Error("The direct connection did not open."));
      }, ms);
      signal?.addEventListener("abort", () => waiter.reject(new Error("Stopped.")), { once: true });
      this.#openWaiters.push(waiter);
    });
  }

  // Frames look like "id:index:count:text". Long records are cut into pieces a data channel accepts.
  #receive(data) {
    if (typeof data !== "string") return;
    const first = data.indexOf(":");
    const second = data.indexOf(":", first + 1);
    const third = data.indexOf(":", second + 1);
    if (third < 0) return;
    const id = Number(data.slice(0, first));
    const index = Number(data.slice(first + 1, second));
    const count = Number(data.slice(second + 1, third));
    if (![id, index, count].every(Number.isSafeInteger) || count < 1 || count > MAX_CHUNKS || index < 0 || index >= count) return;
    const text = data.slice(third + 1);
    if (count === 1) return this.#deliver(text);
    let entry = this.#parts.get(id);
    if (!entry || entry.count !== count) {
      if (this.#parts.size >= 8) this.#parts.delete(this.#parts.keys().next().value);
      entry = { count, got: 0, bytes: 0, chunks: new Array(count) };
      this.#parts.set(id, entry);
    }
    if (entry.chunks[index] !== undefined) return;
    entry.chunks[index] = text;
    entry.got += 1;
    entry.bytes += text.length;
    if (entry.bytes > MAX_MESSAGE_BYTES + 4096) {
      this.#parts.delete(id);
      return;
    }
    if (entry.got === count) {
      this.#parts.delete(id);
      this.#deliver(entry.chunks.join(""));
    }
  }

  #deliver(text) {
    this.#queue.push({ i: this.#next++, m: text });
    this.#wake?.();
  }

  async recv({ wait = 0, signal } = {}) {
    if (this.#closed && !this.#queue.length) throw closedError();
    if (!this.#queue.length && wait > 0) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", done);
          this.#wake = undefined;
          resolve();
        };
        const timer = setTimeout(done, wait);
        signal?.addEventListener("abort", done, { once: true });
        this.#wake = done;
      });
    }
    signal?.throwIfAborted();
    if (this.#closed && !this.#queue.length) throw closedError();
    return { msgs: this.#queue.splice(0) };
  }

  send({ m, signal }) {
    const task = this.#chain.then(() => this.#sendNow(m, signal));
    this.#chain = task.catch(() => {});
    return task;
  }

  async #sendNow(text, signal) {
    await this.whenOpen(this.openMs, signal);
    const dc = this.#dc;
    const id = this.#outgoing++;
    const count = Math.max(1, Math.ceil(text.length / CHUNK));
    for (let index = 0; index < count; index += 1) {
      while (dc.bufferedAmount > HIGH_WATER) {
        if (this.#closed || dc !== this.#dc) throw closedError();
        await sleep(20, signal);
        signal?.throwIfAborted();
      }
      if (this.#closed || dc !== this.#dc) throw closedError();
      dc.send(`${id}:${index}:${count}:${text.slice(index * CHUNK, (index + 1) * CHUNK)}`);
    }
  }

  // Lets what is already queued drain, then closes the connection.
  async release() {
    if (this.#released) return;
    this.#released = true;
    this.#closed = true;
    this.#wake?.();
    for (const waiter of this.#openWaiters.splice(0)) waiter.reject(closedError());
    const dc = this.#dc;
    for (let wait = 0; wait < 10 && dc?.bufferedAmount > 0; wait += 1) await sleep(50);
    this.#detach();
  }
}

// ---- Signaling services -----------------------------------------------------------------------

// A public ntfy-style topic: POST adds a message, a poll lists them. Anything compatible works.
export function ntfyBackend(base, topic) {
  const url = `${base}/${topic}`;
  const options = (signal) => ({
    signal: AbortSignal.any([AbortSignal.timeout(8000), ...(signal ? [signal] : [])]),
    redirect: "error", cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer"
  });
  const unreachable = () => new Error("The signaling service could not be reached. Check the internet connection or choose a relay.");
  return {
    async put(text, signal) {
      let response;
      try {
        response = await fetch(url, { ...options(signal), method: "POST", body: text, headers: { "Content-Type": "text/plain" } });
      } catch {
        throw unreachable();
      }
      if (!response.ok) throw new Error(`The signaling service refused the message (${response.status}).`);
    },
    async list(signal) {
      let response;
      try {
        response = await fetch(`${url}/json?poll=1&since=all`, options(signal));
      } catch {
        throw unreachable();
      }
      if (!response.ok) throw new Error(`The signaling service answered with ${response.status}.`);
      return (await response.text()).split("\n").flatMap((line) => {
        try {
          const event = JSON.parse(line);
          return event.event === "message" && typeof event.message === "string" ? [event.message] : [];
        } catch {
          return [];
        }
      });
    }
  };
}

// ---- Making the connection --------------------------------------------------------------------

function peerConnection(config) {
  const RTC = config.rtc ?? globalThis.RTCPeerConnection;
  if (!RTC) throw new Error("Direct connections need WebRTC, which is not available here. Choose a relay instead.");
  return new RTC({ iceServers: (config.stun ?? STUN_SERVERS).length ? [{ urls: config.stun ?? STUN_SERVERS }] : [] });
}

// Waits until the local description lists the addresses it could find (or a short limit passes).
function gathered(pc, ms) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const done = () => {
      clearTimeout(timer);
      pc.removeEventListener?.("icegatheringstatechange", check);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === "complete") done(); };
    const timer = setTimeout(done, ms);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

const validSdp = (text) => typeof text === "string" && text.startsWith("v=0") && text.length < 30000;
const interval = (polls, timing) => timing.pollMs ?? (polls < 30 ? 1000 : 5000);

// Host: posts an offer, then waits for an answer made with the same pairing code. Returns once the offer is
// out, so a wrong or unreachable signaling service is reported at once; the rest continues in the background.
export async function hostPeer({ config, keys, transport, backend, onFail, timing = {} }) {
  const openMs = timing.openMs ?? 25000;
  let stopped = false;
  let current;
  async function offer() {
    const pc = peerConnection(config);
    transport.attach(pc, pc.createDataChannel("browser-desk"));
    await pc.setLocalDescription(await pc.createOffer());
    await gathered(pc, timing.gatherMs ?? 6000);
    const nonce = signalNonce();
    await backend.put(await sealSignal(keys, "offer", nonce, pc.localDescription.sdp));
    current = { pc, nonce, answeredAt: 0 };
  }
  try {
    await offer();
  } catch (error) {
    await transport.release();
    throw error;
  }
  (async () => {
    let attempts = 1;
    for (let polls = 0; !stopped && !transport.opened; polls += 1) {
      let messages = [];
      try {
        messages = await backend.list();
      } catch {
        // A hiccup in the signaling service is not the end of the session.
      }
      for (const text of messages) {
        const signal = await openSignal(keys, text);
        if (signal?.kind !== "answer" || signal.nonce !== current.nonce || current.answeredAt || !validSdp(signal.text)) continue;
        current.answeredAt = Date.now();
        await current.pc.setRemoteDescription({ type: "answer", sdp: signal.text }).catch(() => { current.answeredAt = 0; });
      }
      if (!stopped && !transport.opened && current.answeredAt && Date.now() - current.answeredAt > openMs) {
        if (attempts >= (timing.attempts ?? 4)) {
          onFail("A direct connection could not be made. The two networks may block it: choose a relay instead.");
          return;
        }
        attempts += 1;
        await offer();
      }
      await sleep(interval(polls, timing));
    }
  })().catch((error) => { if (!stopped) onFail(error.message); });
  return { stop: () => { stopped = true; } };
}

// Controller: waits for the host's offer, answers it, and returns a transport once the channel is open.
export async function connectPeer({ config, keys, backend, timing = {} }) {
  peerConnection(config).close();
  const transport = new PeerTransport();
  const deadline = Date.now() + (timing.totalMs ?? 60000);
  const tried = new Set();
  let reached = false;
  let failure;
  for (let polls = 0; Date.now() < deadline; polls += 1) {
    let messages;
    try {
      messages = await backend.list();
      reached = true;
    } catch (error) {
      if (!reached) throw error;
      messages = [];
    }
    let offer;
    for (const text of messages) {
      const signal = await openSignal(keys, text);
      if (signal?.kind === "offer" && !tried.has(signal.nonce) && validSdp(signal.text)) offer = signal;
    }
    if (offer) {
      tried.add(offer.nonce);
      let pc;
      try {
        pc = peerConnection(config);
        pc.ondatachannel = (event) => transport.attach(pc, event.channel);
        await pc.setRemoteDescription({ type: "offer", sdp: offer.text });
        await pc.setLocalDescription(await pc.createAnswer());
        await gathered(pc, timing.gatherMs ?? 6000);
        await backend.put(await sealSignal(keys, "answer", offer.nonce, pc.localDescription.sdp));
        await transport.whenOpen(timing.openMs ?? 25000);
        return transport;
      } catch (error) {
        failure = error;
        try {
          pc?.close();
        } catch {
          // Already closed.
        }
      }
    }
    await sleep(interval(polls, timing));
  }
  await transport.release();
  throw new Error(failure?.message?.includes("did not open")
    ? "A direct connection could not be made. The two networks may block it: choose a relay instead."
    : "No offer from the host was found. Check the pairing code, that the host is sharing, and that both use the same connection method.");
}
