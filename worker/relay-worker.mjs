// Browser Desk relay for Cloudflare Workers. The same mailbox as relay.mjs, kept in one Durable
// Object per session, so it runs on Cloudflare's free plan with nothing of yours switched on.
// It only ever stores and forwards end-to-end encrypted text; it cannot read commands or pages.
import { KEY_PATTERN, MAX_MESSAGE_BYTES } from "../extension/protocol.mjs";

const MAX_WAIT_MS = 25000;
const MAX_ROOM_MESSAGES = 256;
const MAX_BOXES = 8;
const SIDE = /^(?:h|c-[a-f0-9]{16})$/;
const MAX_ROOM_BYTES = 3 * MAX_MESSAGE_BYTES;
const HEADERS = { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

const json = (status, value) => new Response(JSON.stringify(value), { status, headers: HEADERS });
const problem = (status, message) => Object.assign(new Error(message), { status });

function mailbox(body, key) {
  if (typeof body.sid !== "string" || !KEY_PATTERN.test(body.sid) || typeof body[key] !== "string" || !SIDE.test(body[key])) {
    throw problem(400, "Invalid mailbox.");
  }
  return body[key];
}

// One session's mailboxes. Cloudflare keeps the object alive while a receiver is waiting.
export class Room {
  #boxes = new Map();

  #box(side) {
    if (!this.#boxes.has(side)) {
      if (this.#boxes.size >= MAX_BOXES) throw problem(429, "Too many controllers for this session.");
      this.#boxes.set(side, { queue: [], next: 1, bytes: 0, waiter: undefined });
    }
    return this.#boxes.get(side);
  }

  #release(box, body) {
    const waiter = box.waiter;
    if (!waiter) return;
    box.waiter = undefined;
    clearTimeout(waiter.timer);
    waiter.resolve(json(200, body));
  }

  async fetch(request) {
    try {
      const { route, body } = await request.json();
      if (route === "send") return this.#send(body);
      if (route === "recv") return await this.#recv(body);
      if (route === "close") {
        for (const box of this.#boxes.values()) this.#release(box, { msgs: [], closed: true });
        this.#boxes.clear();
        return json(200, {});
      }
      throw problem(404, "Unknown relay endpoint.");
    } catch (error) {
      return json(error.status || 500, { error: error.status ? error.message : "The relay could not process the request." });
    }
  }

  #send(body) {
    const side = mailbox(body, "to");
    if (typeof body.m !== "string" || !body.m.length || body.m.length > MAX_MESSAGE_BYTES) {
      throw problem(413, "Message is empty or too large.");
    }
    const box = this.#box(side);
    if (box.queue.length >= MAX_ROOM_MESSAGES || box.bytes + body.m.length > MAX_ROOM_BYTES) {
      throw problem(429, "The mailbox is full.");
    }
    const entry = { i: box.next++, m: body.m };
    box.queue.push(entry);
    box.bytes += entry.m.length;
    this.#release(box, { msgs: box.queue.map(({ i, m }) => ({ i, m })) });
    return json(200, { i: entry.i });
  }

  #recv(body) {
    const side = mailbox(body, "as");
    const ack = Number.isSafeInteger(body.ack) && body.ack >= 0 ? body.ack : 0;
    const wait = Number.isSafeInteger(body.wait) ? Math.min(Math.max(body.wait, 0), MAX_WAIT_MS) : 0;
    const box = this.#box(side);
    while (box.queue.length && box.queue[0].i <= ack) box.bytes -= box.queue.shift().m.length;
    if (box.queue.length || !wait) return json(200, { msgs: box.queue.map(({ i, m }) => ({ i, m })) });
    this.#release(box, { msgs: [] });
    return new Promise((resolve) => {
      const waiter = { resolve };
      waiter.timer = setTimeout(() => {
        if (box.waiter === waiter) {
          box.waiter = undefined;
          resolve(json(200, { msgs: [] }));
        }
      }, wait);
      box.waiter = waiter;
    });
  }
}

async function readBody(request, maxBytes) {
  if (request.headers.get("content-type")?.split(";")[0] !== "application/json") throw problem(415, "Expected JSON.");
  if (Number(request.headers.get("content-length")) > maxBytes) throw problem(413, "Payload is too large.");
  const text = await request.text();
  if (text.length > maxBytes) throw problem(413, "Payload is too large.");
  try {
    const value = JSON.parse(text);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw problem(400, "Invalid JSON.");
  }
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      if (request.method === "GET" && url.pathname === "/") {
        return new Response("Browser Desk relay. It only carries end-to-end encrypted messages.\n", { headers: { "Content-Type": "text/plain" } });
      }
      if (request.method !== "POST") throw problem(405, "Use POST.");
      const origin = request.headers.get("origin");
      if (origin && !origin.startsWith("moz-extension://")) throw problem(403, "Use the Firefox extension.");
      const route = url.pathname.startsWith("/v2/") ? url.pathname.slice(4) : "";
      if (!["send", "recv", "close"].includes(route)) throw problem(404, "Unknown relay endpoint.");
      const body = await readBody(request, route === "send" ? MAX_MESSAGE_BYTES + 4096 : 1024);
      if (route === "recv") mailbox(body, "as");
      else mailbox(route === "close" ? { ...body, to: "h" } : body, "to");
      return await env.ROOMS.get(env.ROOMS.idFromName(body.sid)).fetch("https://room/", { method: "POST", body: JSON.stringify({ route, body }) });
    } catch (error) {
      return json(error.status || 500, { error: error.status ? error.message : "The relay could not process the request." });
    }
  }
};
