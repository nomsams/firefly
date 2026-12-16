// End-to-end encryption for Browser Desk remote sessions.
//
// The 256-bit pairing code is a pre-shared secret that travels outside the connection. From it both
// sides derive a mailbox id, a handshake MAC key and a key salt. A handshake then mixes in a fresh
// ECDH (P-256) agreement so every session has new keys (forward secrecy), and anyone without the
// pairing code can neither take part nor read or change anything. The relay only carries ciphertext.
//
//   controller -> host   hello    { k: ephemeral key, n: nonce, m: MAC(hello, k, n) }
//   host -> controller   welcome  { k, n, m: MAC(welcome, controller k+n, host k+n) }
//   both                 keys = HKDF(ECDH secret, salt derived from the pairing code, transcript)
//   afterwards           AES-256-GCM records with a per-direction counter as nonce and AAD
//
// Only Web Crypto primitives are used, so the same module runs in Firefox and Node.js.

const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const VERSION = 2;
const LABEL = "browser-desk/2";

export class ChannelError extends Error {}
export class CodeUsedError extends ChannelError {}

export const toHex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

export function fromHex(hex) {
  if (typeof hex !== "string" || !/^(?:[a-f0-9]{2})+$/.test(hex)) throw new ChannelError("Expected lowercase hex.");
  return Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
}

export function toBase64Url(bytes) {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function fromBase64Url(text) {
  if (typeof text !== "string" || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new ChannelError("Expected base64url.");
  }
  const binary = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

const label = (name) => encoder.encode(`${LABEL} ${name}`);
const random = (length) => crypto.getRandomValues(new Uint8Array(length));

async function hkdf(secret, salt, info, bits = 256) {
  const key = await subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bits));
}

// Everything both sides can derive from the pairing code alone.
export async function pairingKeys(code) {
  const secret = fromHex(code);
  if (secret.length !== 32) throw new ChannelError("A pairing code is 64 hex characters.");
  const zero = new Uint8Array(32);
  const mailbox = toHex(await hkdf(secret, zero, label("mailbox")));
  const macKey = await subtle.importKey("raw", await hkdf(secret, zero, label("handshake mac")),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const salt = await hkdf(secret, zero, label("key salt"));
  // Introductions for direct connections travel through a public service under a topic only code holders know.
  const topic = `bd-${toHex(await hkdf(secret, zero, label("signal topic"))).slice(0, 48)}`;
  const signalKey = await subtle.importKey("raw", await hkdf(secret, zero, label("signal key")), "AES-GCM", false, ["encrypt", "decrypt"]);
  return { mailbox, macKey, salt, topic, signalKey };
}

async function pipe(bytes, transform) {
  return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(transform)).arrayBuffer());
}

export const signalNonce = () => toBase64Url(random(9));

// An offer or answer for a direct connection, compressed and sealed with the pairing code. The service
// that carries it sees neither addresses nor keys, and cannot alter it undetected.
export async function sealSignal(keys, kind, nonce, text) {
  const iv = random(12);
  const plain = await pipe(encoder.encode(text), new CompressionStream("deflate-raw"));
  const data = new Uint8Array(await subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(`${LABEL}|signal|${kind}|${nonce}`) }, keys.signalKey, plain));
  const sealed = `${kind}.${nonce}.${toBase64Url(iv)}.${toBase64Url(data)}`;
  if (sealed.length > 3800) throw new ChannelError("The connection details were too large to send.");
  return sealed;
}

// Returns { kind, nonce, text } for an authentic signal, or null for anything else.
export async function openSignal(keys, sealed) {
  try {
    if (typeof sealed !== "string" || sealed.length > 4096) return null;
    const [kind, nonce, iv, data, extra] = sealed.split(".");
    if (extra !== undefined || (kind !== "offer" && kind !== "answer") || !/^[A-Za-z0-9_-]{8,24}$/.test(nonce ?? "")) return null;
    const plain = new Uint8Array(await subtle.decrypt(
      { name: "AES-GCM", iv: fromBase64Url(iv), additionalData: encoder.encode(`${LABEL}|signal|${kind}|${nonce}`) },
      keys.signalKey, fromBase64Url(data)));
    const text = decoder.decode(await pipe(plain, new DecompressionStream("deflate-raw")));
    return text.length <= 30000 ? { kind, nonce, text } : null;
  } catch {
    return null;
  }
}

const mac = async (keys, ...parts) => new Uint8Array(await subtle.sign("HMAC", keys.macKey, concat(...parts)));
const macOk = (keys, tag, ...parts) => subtle.verify("HMAC", keys.macKey, tag, concat(...parts));

async function ephemeral() {
  const pair = await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await subtle.exportKey("raw", pair.publicKey)) };
}

async function agree(privateKey, peerPublicKey) {
  const peer = await subtle.importKey("raw", peerPublicKey, { name: "ECDH", namedCurve: "P-256" }, false, []);
  return new Uint8Array(await subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256));
}

function parse(text, type) {
  let message;
  try {
    message = JSON.parse(text);
  } catch {
    throw new ChannelError("Not a Browser Desk message.");
  }
  if (message?.v !== VERSION || message.t !== type) throw new ChannelError("Unexpected message.");
  return message;
}

function handshakeFields(message) {
  const key = fromBase64Url(message.k);
  const nonce = fromBase64Url(message.n);
  const tag = fromBase64Url(message.m);
  if (key.length !== 65 || key[0] !== 4 || nonce.length !== 16 || tag.length !== 32) {
    throw new ChannelError("Malformed handshake.");
  }
  return { key, nonce, tag };
}

const HELLO = encoder.encode("hello");
const WELCOME = encoder.encode("welcome");
const USED = encoder.encode("used");

// Each controller reads its own lane of the mailbox, named after its hello nonce, so a second
// controller can never take messages meant for the first.
const laneOf = (nonce) => toHex(nonce.slice(0, 8));

async function openChannel(keys, role, secret, controller, host) {
  const transcript = new Uint8Array(await subtle.digest("SHA-256",
    concat(controller.key, controller.nonce, host.key, host.nonce)));
  const [toHost, toController] = await Promise.all(["controller to host", "host to controller"].map((name) =>
    hkdf(secret, keys.salt, concat(label(name), transcript))));
  const importKey = (bytes) => subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
  const [sendKey, receiveKey] = await Promise.all(
    (role === "controller" ? [toHost, toController] : [toController, toHost]).map(importKey)
  );
  return new Channel(keys.mailbox, role, sendKey, receiveKey);
}

// Controller side. Send `hello`, then pass the host's reply to `finish`.
export async function startHandshake(keys) {
  const own = await ephemeral();
  const nonce = random(16);
  const tag = await mac(keys, HELLO, own.publicKey, nonce);
  const hello = JSON.stringify({
    v: VERSION, t: "hello", k: toBase64Url(own.publicKey), n: toBase64Url(nonce), m: toBase64Url(tag)
  });
  async function finish(reply) {
    let kind;
    try {
      kind = JSON.parse(reply)?.t;
    } catch {
      throw new ChannelError("Not a Browser Desk message.");
    }
    if (kind === "used") {
      const used = parse(reply, "used");
      if (await macOk(keys, fromBase64Url(used.m), USED, own.publicKey, nonce)) {
        throw new CodeUsedError("This pairing code was already used. Ask the host to start sharing again.");
      }
      throw new ChannelError("The reply did not match the pairing code.");
    }
    const { key, nonce: hostNonce, tag: hostTag } = handshakeFields(parse(reply, "welcome"));
    if (!await macOk(keys, hostTag, WELCOME, own.publicKey, nonce, key, hostNonce)) {
      throw new ChannelError("The host's reply did not match the pairing code.");
    }
    const secret = await agree(own.privateKey, key);
    return openChannel(keys, "controller", secret,
      { key: own.publicKey, nonce }, { key, nonce: hostNonce });
  }
  return { hello, finish, lane: laneOf(nonce) };
}

// Host side. Throws unless the hello proves knowledge of the pairing code.
export async function acceptHandshake(keys, helloText) {
  const { key, nonce, tag } = handshakeFields(parse(helloText, "hello"));
  if (!await macOk(keys, tag, HELLO, key, nonce)) throw new ChannelError("The hello did not match the pairing code.");
  const own = await ephemeral();
  const hostNonce = random(16);
  const secret = await agree(own.privateKey, key);
  const welcomeTag = await mac(keys, WELCOME, key, nonce, own.publicKey, hostNonce);
  const reply = JSON.stringify({
    v: VERSION, t: "welcome", k: toBase64Url(own.publicKey), n: toBase64Url(hostNonce), m: toBase64Url(welcomeTag)
  });
  const channel = await openChannel(keys, "host", secret, { key, nonce }, { key: own.publicKey, nonce: hostNonce });
  return { reply, channel, lane: laneOf(nonce) };
}

// Host side, once a controller is already confirmed: tells a code holder that the code is spent.
export async function refuseHandshake(keys, helloText) {
  const { key, nonce, tag } = handshakeFields(parse(helloText, "hello"));
  if (!await macOk(keys, tag, HELLO, key, nonce)) throw new ChannelError("The hello did not match the pairing code.");
  const used = await mac(keys, USED, key, nonce);
  return { reply: JSON.stringify({ v: VERSION, t: "used", m: toBase64Url(used) }), lane: laneOf(nonce) };
}

const be64 = (value) => {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value));
  return bytes;
};

export class Channel {
  #mailbox;
  #direction;
  #peerDirection;
  #sendKey;
  #receiveKey;
  #sendSeq = 0;
  #receiveSeq = 0;

  constructor(mailbox, role, sendKey, receiveKey) {
    this.#mailbox = mailbox;
    this.#direction = role === "controller" ? "c2h" : "h2c";
    this.#peerDirection = role === "controller" ? "h2c" : "c2h";
    this.#sendKey = sendKey;
    this.#receiveKey = receiveKey;
  }

  #params(direction, seq) {
    return {
      name: "AES-GCM", iv: concat(new Uint8Array(4), be64(seq)),
      additionalData: encoder.encode(`${LABEL}|${this.#mailbox}|${direction}|${seq}`)
    };
  }

  // Encrypts one JSON value. Records must be delivered in the order they were sealed.
  async seal(value) {
    const seq = this.#sendSeq++;
    const data = new Uint8Array(await subtle.encrypt(this.#params(this.#direction, seq), this.#sendKey,
      encoder.encode(JSON.stringify(value))));
    return JSON.stringify({ v: VERSION, t: "data", s: seq, c: toBase64Url(data) });
  }

  // Returns the decrypted value, or null for anything that is not a new, authentic record
  // (garbage, tampering, duplicates). Throws if an authentic record shows that others were lost.
  async open(text) {
    let seq;
    let data;
    try {
      const record = parse(text, "data");
      if (!Number.isSafeInteger(record.s) || record.s < 0) return null;
      seq = record.s;
      data = fromBase64Url(record.c);
    } catch {
      return null;
    }
    let plain;
    try {
      plain = await subtle.decrypt(this.#params(this.#peerDirection, seq), this.#receiveKey, data);
    } catch {
      return null;
    }
    if (seq < this.#receiveSeq) return null;
    if (seq > this.#receiveSeq) throw new ChannelError("The relay dropped messages. Start a new session.");
    this.#receiveSeq += 1;
    return JSON.parse(decoder.decode(plain));
  }
}
