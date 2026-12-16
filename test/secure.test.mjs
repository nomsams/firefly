import assert from "node:assert/strict";
import test from "node:test";
import {
  acceptHandshake, ChannelError, CodeUsedError, fromBase64Url, fromHex, pairingKeys, refuseHandshake, startHandshake,
  toBase64Url, toHex
} from "../extension/secure.mjs";

const code = "ab".repeat(32);
const otherCode = "cd".repeat(32);

async function pair(controllerCode = code, hostCode = code) {
  const hostKeys = await pairingKeys(hostCode);
  const { hello, finish } = await startHandshake(await pairingKeys(controllerCode));
  const { reply, channel: host } = await acceptHandshake(hostKeys, hello);
  return { hello, reply, host, controller: await finish(reply) };
}

test("both sides can exchange records and the ciphertext hides the content", async () => {
  const { host, controller } = await pair();
  const command = { t: "cmd", id: "1", command: { action: "page.fill", value: "hunter2 ünïcode ✓" } };
  const sealed = await controller.seal(command);
  assert.ok(!sealed.includes("hunter2") && !sealed.includes("page.fill"));
  assert.deepEqual(await host.open(sealed), command);
  const answer = { t: "res", id: "1", data: { text: "private page text" } };
  const reply = await host.seal(answer);
  assert.ok(!reply.includes("private"));
  assert.deepEqual(await controller.open(reply), answer);
});

test("large records survive the round trip", async () => {
  const { host, controller } = await pair();
  const data = { image: "x".repeat(3 * 1024 * 1024) };
  assert.deepEqual(await controller.open(await host.seal(data)), data);
});

test("a hello or welcome that does not prove the pairing code is refused", async () => {
  const keys = await pairingKeys(otherCode);
  const { hello } = await startHandshake(await pairingKeys(code));
  await assert.rejects(acceptHandshake(keys, hello), ChannelError);

  const forged = await pair(otherCode, otherCode);
  const { finish } = await startHandshake(await pairingKeys(code));
  await assert.rejects(finish(forged.reply), ChannelError);

  const tampered = JSON.parse(hello);
  tampered.k = toBase64Url(Uint8Array.from(fromBase64Url(tampered.k), (byte, index) => (index === 10 ? byte ^ 1 : byte)));
  await assert.rejects(acceptHandshake(await pairingKeys(code), JSON.stringify(tampered)));
  await assert.rejects(acceptHandshake(await pairingKeys(code), "not json"), ChannelError);
});

test("tampered, duplicated, reflected and foreign records are ignored", async () => {
  const { host, controller } = await pair();
  const sealed = await controller.seal({ n: 1 });
  const record = JSON.parse(sealed);
  const bytes = fromBase64Url(record.c);
  bytes[3] ^= 1;
  assert.equal(await host.open(JSON.stringify({ ...record, c: toBase64Url(bytes) })), null);
  assert.equal(await host.open(JSON.stringify({ ...record, s: 5 })), null);
  assert.deepEqual(await host.open(sealed), { n: 1 }, "a failed forgery does not poison the channel");
  assert.equal(await host.open(sealed), null, "replay");
  assert.equal(await controller.open(await controller.seal({ n: 2 })), null, "reflection");
  assert.equal(await host.open("garbage"), null);
  assert.equal(await host.open(JSON.stringify({ v: 2, t: "data", s: -1, c: "AA" })), null);

  const other = await pair();
  assert.equal(await other.host.open(await controller.seal({ n: 3 })), null, "another session");
});

test("a spent code is refused with a message only a code holder can produce", async () => {
  const keys = await pairingKeys(code);
  const { hello, finish, lane } = await startHandshake(keys);
  const { reply, lane: refusedLane } = await refuseHandshake(keys, hello);
  assert.equal(refusedLane, lane);
  assert.match(lane, /^[a-f0-9]{16}$/);
  await assert.rejects(finish(reply), CodeUsedError);

  const forged = await refuseHandshake(await pairingKeys(otherCode), (await startHandshake(await pairingKeys(otherCode))).hello);
  await assert.rejects(finish(forged.reply), (error) => error instanceof ChannelError && !(error instanceof CodeUsedError));
  await assert.rejects(refuseHandshake(await pairingKeys(otherCode), hello), ChannelError);
});

test("a lost record is reported instead of skipped", async () => {
  const { host, controller } = await pair();
  await controller.seal({ n: 1 });
  const second = await controller.seal({ n: 2 });
  await assert.rejects(host.open(second), ChannelError);
});

test("every handshake yields different keys and the mailbox id does not reveal the code", async () => {
  const first = await pair();
  const second = await pair();
  assert.notEqual(JSON.parse(await first.controller.seal({ same: true })).c, JSON.parse(await second.controller.seal({ same: true })).c);
  const { mailbox } = await pairingKeys(code);
  assert.match(mailbox, /^[a-f0-9]{64}$/);
  assert.notEqual(mailbox, code);
  assert.equal(mailbox, (await pairingKeys(code)).mailbox);
  await assert.rejects(pairingKeys("abc"), ChannelError);
});

test("encoding helpers round-trip and reject bad input", () => {
  const bytes = Uint8Array.from([0, 1, 250, 251, 252, 253, 254, 255]);
  assert.deepEqual(fromBase64Url(toBase64Url(bytes)), bytes);
  assert.equal(toHex(fromHex("00ff10")), "00ff10");
  assert.throws(() => fromHex("XYZ"));
  assert.throws(() => fromBase64Url("a+b"));
});
