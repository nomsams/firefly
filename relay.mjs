import { createServer } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { pathToFileURL } from "node:url";
import { COMMAND_MS, KEY_PATTERN, LEASE_MS, MAX_RESULT_BYTES, validateCommand } from "./extension/protocol.mjs";

const TOKEN = () => randomBytes(32).toString("hex");
const equal = (given, expected) => typeof given === "string" && typeof expected === "string" &&
  KEY_PATTERN.test(given) && KEY_PATTERN.test(expected) &&
  timingSafeEqual(Buffer.from(given, "hex"), Buffer.from(expected, "hex"));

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
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") {
    throw problem(415, "Expected JSON.");
  }
  if (Number(request.headers["content-length"]) > maxBytes) throw problem(413, "Payload is too large.");
  let bytes = 0;
  const chunks = [];
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw problem(413, "Payload is too large.");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw problem(400, "Invalid JSON.");
  }
}

export function createRelay(ownerKey, { leaseMs = LEASE_MS, commandMs = COMMAND_MS } = {}) {
  if (!KEY_PATTERN.test(ownerKey)) throw new Error("Owner key must be 64 lowercase hex characters.");
  let session;

  function finishJob(job, status, value) {
    clearTimeout(job.timer);
    if (session?.job === job) session.job = undefined;
    reply(job.response, status, value);
  }

  function endSession(message) {
    if (session?.job) finishJob(session.job, 409, { error: message });
    session = undefined;
  }

  function expire() {
    const now = Date.now();
    if (session && (now > session.hostAt + leaseMs ||
        (session.controller && now > session.controllerAt + leaseMs))) {
      endSession("The sharing session expired. Ask the host to start again.");
    }
  }

  async function handle(request, response) {
    if (request.method !== "POST") throw problem(405, "Use POST.");
    if (request.headers.origin && !request.headers.origin.startsWith("moz-extension://")) {
      throw problem(403, "Use the Firefox extension.");
    }
    expire();
    const route = request.url;
    const credential = request.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
    if (route.startsWith("/v1/host/")) {
      if (!equal(credential, ownerKey)) throw problem(401, "The relay owner key is incorrect.");
      const sessionId = request.headers["x-browser-desk-session"];
      if (route === "/v1/host/start") {
        const body = await readJson(request, 1024);
        if (typeof sessionId !== "string" || !KEY_PATTERN.test(sessionId) ||
            typeof body?.code !== "string" || !KEY_PATTERN.test(body.code)) {
          throw problem(400, "Invalid session.");
        }
        expire();
        if (session) throw problem(409, "This relay is already sharing a window.");
        session = { id: sessionId, code: body.code, hostAt: Date.now() };
        reply(response, 200, {});
        return;
      }
      if (!session || !equal(sessionId, session.id)) throw problem(409, "The sharing session has ended.");
      if (route === "/v1/host/poll" || route === "/v1/host/heartbeat") {
        session.hostAt = Date.now();
        const job = session.job;
        const next = route === "/v1/host/poll" && job && !job.delivered
          ? { id: job.id, command: job.command }
          : null;
        if (next) job.delivered = true;
        reply(response, 200, { next, paired: Boolean(session.controller) });
        return;
      }
      if (route === "/v1/host/stop") {
        endSession("The host stopped sharing.");
        reply(response, 200, {});
        return;
      }
      if (route === "/v1/host/result") {
        const owner = session;
        const job = owner.job;
        try {
          const result = await readJson(request, MAX_RESULT_BYTES);
          expire();
          if (owner !== session || owner.job !== job || !job?.delivered || job.id !== result?.id) {
            throw problem(409, "That command has expired.");
          }
          owner.hostAt = Date.now();
          const outcome = typeof result.error === "string"
            ? { error: result.error.slice(0, 500) }
            : { data: result.data };
          finishJob(job, 200, outcome);
          reply(response, 200, {});
        } catch (error) {
          if (owner === session && owner.job === job && error.status === 413 && job?.delivered) {
            finishJob(job, 413, { error: "The browser result exceeded the relay limit." });
          }
          throw error;
        }
        return;
      }
    }
    if (route === "/v1/controller/connect") {
      if (!session || !equal(credential, session.code)) {
        throw problem(401, "The pairing code is invalid, used, or expired.");
      }
      session.controller = TOKEN();
      session.controllerAt = Date.now();
      session.code = undefined;
      reply(response, 200, { token: session.controller });
      return;
    }
    if (route.startsWith("/v1/controller/")) {
      if (!session || !equal(credential, session.controller)) throw problem(401, "The remote session has ended.");
      if (route === "/v1/controller/status") {
        session.controllerAt = Date.now();
        reply(response, 200, {});
        return;
      }
      if (route === "/v1/controller/stop") {
        endSession("The controller disconnected.");
        reply(response, 200, {});
        return;
      }
      if (route === "/v1/controller/action") {
        const owner = session;
        const command = await readJson(request, 32 * 1024);
        expire();
        if (session !== owner) throw problem(409, "The remote session has ended.");
        if (!validateCommand(command)) throw problem(400, "Unsupported browser command.");
        if (session.job) throw problem(409, "A browser command is already running.");
        session.controllerAt = Date.now();
        const job = { id: randomUUID(), command, response, delivered: false };
        session.job = job;
        job.timer = setTimeout(() => {
          finishJob(job, 504, { error: "No result arrived. Check the browser before retrying." });
        }, commandMs);
        response.once("close", () => {
          if (session?.job === job) finishJob(job, 499, {});
        });
        return;
      }
    }
    throw problem(404, "Unknown relay endpoint.");
  }

  const server = createServer({ headersTimeout: 5000, requestTimeout: 20000 }, (request, response) => {
    handle(request, response).catch((error) =>
      reply(response, error.status || 500, { error: error.status ? error.message : "The relay could not process the request." })
    );
  });
  const sweep = setInterval(expire, 1000).unref();
  server.once("close", () => {
    clearInterval(sweep);
    endSession("The relay stopped.");
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.BROWSER_DESK_PORT || 8765);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Choose a valid relay port.");
  const ownerKey = TOKEN();
  const server = createRelay(ownerKey);
  server.on("error", (error) => {
    console.error(`Could not start Browser Desk relay: ${error.message}`);
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", () => {
    console.log(`Browser Desk relay  http://127.0.0.1:${port}\nRelay owner key     ${ownerKey}\n` +
      "Paste the owner key into Share this Firefox window. Keep this terminal open.");
  });
}
