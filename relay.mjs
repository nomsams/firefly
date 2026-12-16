// Browser Desk relay: a mailbox that stores and forwards end-to-end encrypted messages.
// It never sees commands, page content or keys, so it does not need to be trusted.
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import { KEY_PATTERN, MAX_MESSAGE_BYTES } from "./extension/protocol.mjs";

const MAX_WAIT_MS = 25000;
const MAX_ROOMS = 64;
const MAX_ROOM_MESSAGES = 256;
const MAX_BOXES = 8;
const SIDE = /^(?:h|c-[a-f0-9]{16})$/;
const MAX_ROOM_BYTES = 3 * MAX_MESSAGE_BYTES;
const ROOM_IDLE_MS = 120000;

function reply(response, status, value) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}

async function readJson(request, maxBytes) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") throw problem(415, "Expected JSON.");
  if (Number(request.headers["content-length"]) > maxBytes) throw problem(413, "Payload is too large.");
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw problem(413, "Payload is too large.");
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value;
  } catch {
    throw problem(400, "Invalid JSON.");
  }
}

export function createRelay({ roomIdleMs = ROOM_IDLE_MS, maxRooms = MAX_ROOMS } = {}) {
  const rooms = new Map();
  const newBox = () => ({ queue: [], next: 1, bytes: 0, waiter: undefined });

  function room(id, create) {
    let found = rooms.get(id);
    if (!found && create) {
      if (rooms.size >= maxRooms) throw problem(429, "The relay is full. Try again later.");
      found = { boxes: { h: newBox() }, touched: Date.now() };
      rooms.set(id, found);
    }
    if (found) found.touched = Date.now();
    return found;
  }

  function release(box, body) {
    const waiter = box.waiter;
    if (!waiter) return;
    box.waiter = undefined;
    clearTimeout(waiter.timer);
    reply(waiter.response, 200, body);
  }

  function boxOf(found, side) {
    if (!found.boxes[side]) {
      if (Object.keys(found.boxes).length >= MAX_BOXES) throw problem(429, "Too many controllers for this session.");
      found.boxes[side] = newBox();
    }
    return found.boxes[side];
  }

  const pending = (box) => ({ msgs: box.queue.map(({ i, m }) => ({ i, m })) });

  function dropAcknowledged(box, ack) {
    while (box.queue.length && box.queue[0].i <= ack) box.bytes -= box.queue.shift().m.length;
  }

  function endRoom(id) {
    const found = rooms.get(id);
    if (!found) return;
    rooms.delete(id);
    for (const box of Object.values(found.boxes)) release(box, { msgs: [], closed: true });
  }

  function mailbox(body, key) {
    if (typeof body.sid !== "string" || !KEY_PATTERN.test(body.sid) || typeof body[key] !== "string" || !SIDE.test(body[key])) {
      throw problem(400, "Invalid mailbox.");
    }
    return { id: body.sid, side: body[key] };
  }

  async function handle(request, response) {
    if (request.method !== "POST") throw problem(405, "Use POST.");
    if (request.headers.origin && !request.headers.origin.startsWith("moz-extension://")) {
      throw problem(403, "Use the Firefox extension.");
    }
    const route = request.url;
    if (route === "/v2/send") {
      const body = await readJson(request, MAX_MESSAGE_BYTES + 4096);
      const { id, side } = mailbox(body, "to");
      if (typeof body.m !== "string" || !body.m.length || body.m.length > MAX_MESSAGE_BYTES) {
        throw problem(413, "Message is empty or too large.");
      }
      const box = boxOf(room(id, true), side);
      if (box.queue.length >= MAX_ROOM_MESSAGES || box.bytes + body.m.length > MAX_ROOM_BYTES) {
        throw problem(429, "The mailbox is full.");
      }
      const entry = { i: box.next++, m: body.m };
      box.queue.push(entry);
      box.bytes += entry.m.length;
      release(box, pending(box));
      reply(response, 200, { i: entry.i });
      return;
    }
    if (route === "/v2/recv") {
      const body = await readJson(request, 1024);
      const { id, side } = mailbox(body, "as");
      const ack = Number.isSafeInteger(body.ack) && body.ack >= 0 ? body.ack : 0;
      const wait = Number.isSafeInteger(body.wait) ? Math.min(Math.max(body.wait, 0), MAX_WAIT_MS) : 0;
      const box = boxOf(room(id, true), side);
      dropAcknowledged(box, ack);
      if (box.queue.length || !wait) {
        reply(response, 200, pending(box));
        return;
      }
      release(box, { msgs: [] });
      const waiter = { response };
      waiter.timer = setTimeout(() => {
        if (box.waiter === waiter) release(box, { msgs: [] });
        const found = rooms.get(id);
        if (found) found.touched = Date.now();
      }, wait);
      box.waiter = waiter;
      response.once("close", () => {
        if (box.waiter === waiter) {
          box.waiter = undefined;
          clearTimeout(waiter.timer);
        }
      });
      return;
    }
    if (route === "/v2/close") {
      const body = await readJson(request, 1024);
      endRoom(mailbox({ ...body, to: "h" }, "to").id);
      reply(response, 200, {});
      return;
    }
    throw problem(404, "Unknown relay endpoint.");
  }

  const server = createServer({ headersTimeout: 5000, requestTimeout: 60000 }, (request, response) => {
    handle(request, response).catch((error) =>
      reply(response, error.status || 500, { error: error.status ? error.message : "The relay could not process the request." })
    );
  });
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [id, found] of rooms) {
      const waiting = Object.values(found.boxes).some((box) => box.waiter);
      if (!waiting && now - found.touched > roomIdleMs) endRoom(id);
    }
  }, 1000).unref();
  server.once("close", () => {
    clearInterval(sweep);
    for (const id of [...rooms.keys()]) endRoom(id);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // A bad request must never take the relay down for everyone else.
  process.on("uncaughtException", (error) => console.error(`Relay: unexpected error: ${error?.stack || error}`));
  process.on("unhandledRejection", (reason) => console.error(`Relay: unhandled rejection: ${reason?.stack || reason}`));
  const port = Number(process.env.BROWSER_DESK_PORT || 8765);
  const host = process.env.BROWSER_DESK_HOST || "127.0.0.1";
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Choose a valid relay port.");
  const server = createRelay();
  server.on("error", (error) => {
    console.error(`Could not start Browser Desk relay: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    console.log(`Browser Desk relay  http://${host.includes(":") ? `[${host}]` : host}:${port}`);
    console.log("Everything it carries is end-to-end encrypted with the pairing code, so it only sees ciphertext.");
    if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
      console.log("It listens beyond this computer. Anyone who can reach it can store small encrypted mailboxes, so firewall it if you can.");
    }
    console.log("Keep this terminal open.");
  });
}
