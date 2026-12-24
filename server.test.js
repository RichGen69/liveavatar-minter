import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { readBody, cleanLog, server, sessions } from "./server.js";

const fakeReq = (body, headers = { "content-type": "application/json" }) => {
  const r = Readable.from([Buffer.from(body)]);
  r.headers = headers;
  return r;
};

test("readBody parses JSON object", async () => {
  assert.deepEqual(await readBody(fakeReq('{"seat":"EMMA"}')), { seat: "EMMA" });
});
test("readBody rejects JSON primitives/arrays with 400", async () => {
  await assert.rejects(readBody(fakeReq("null")), (e) => e.status === 400);
  await assert.rejects(readBody(fakeReq("[1]")), (e) => e.status === 400);
});
test("readBody rejects oversized body with 413", async () => {
  await assert.rejects(readBody(fakeReq('{"x":"' + "a".repeat(70_000) + '"}')), (e) => e.status === 413);
});
test("readBody rejects non-JSON content type with 415", async () => {
  await assert.rejects(readBody(fakeReq("x", { "content-type": "text/plain" })), (e) => e.status === 415);
});
test("cleanLog strips newline forging", () => {
  assert.ok(!cleanLog("a\nFAKE LOG").includes("\n"));
});
test("keep-alive/stop refuse sessions this server did not mint (ownership)", async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    for (const path of ["/api/keep-alive", "/api/session-stop"]) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: "not-minted-here" }),
      });
      assert.equal(res.status, 404);
    }
    assert.equal(sessions.size, 0);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// --- RGAP round 2 regression tests ---
import {
  createRateLimiter, safeDetail, registerStartedSession, validateSeatConfig,
  gracefulShutdown, MAX_ACTIVE_SESSIONS,
} from "./server.js";

test("readBody rejects lookalike JSON content types", async () => {
  await assert.rejects(readBody(fakeReq("{}", { "content-type": "application/jsonx" })), (e) => e.status === 415);
  await assert.rejects(readBody(fakeReq("{}", { "content-type": "application/json-evil" })), (e) => e.status === 415);
  assert.deepEqual(await readBody(fakeReq("{}", { "content-type": "application/json; charset=utf-8" })), {});
});

test("rate limiter caps per window and resets", () => {
  const limited = createRateLimiter({ windowMs: 1000, max: 2 });
  assert.equal(limited(0), false);
  assert.equal(limited(10), false);
  assert.equal(limited(20), true);
  assert.equal(limited(2000), false);
});

test("safeDetail redacts surrogates and caps length", () => {
  const out = safeDetail("boom hsurr:abc123.def-456 " + "x".repeat(500));
  assert.ok(!out.includes("hsurr:"));
  assert.ok(out.length <= 200);
});

test("registerStartedSession rekeys registry to start id, rejects missing LiveKit creds", () => {
  sessions.clear();
  sessions.set("mint-id", { createdAt: 0 });
  const meta = { createdAt: 1 };
  assert.equal(registerStartedSession("mint-id", { session_id: "start-id", livekit_url: "wss://x", livekit_client_token: "t" }, meta), "start-id");
  assert.equal(sessions.has("mint-id"), false);
  assert.equal(sessions.get("start-id"), meta);
  assert.equal(registerStartedSession("start-id", { session_id: "start-id" }, meta), null);
  sessions.clear();
});

test("validateSeatConfig fails fast on half-configured seats", () => {
  assert.throws(() => validateSeatConfig({ sandbox: { avatar_id: "a" }, context: { id: "c" }, seats: {} }), /voice_id/);
  assert.throws(() => validateSeatConfig({
    sandbox: { avatar_id: "a", voice_id: "v", max_session_duration: 99999 },
    context: { id: "c" }, seats: {},
  }), /max_session_duration/);
});

test("launch refused at active-session cap without upstream call; bad session_id types 400", async () => {
  sessions.clear();
  for (let i = 0; i < MAX_ACTIVE_SESSIONS; i++) {
    sessions.set(`s${i}`, { createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  }
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/launch-form`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sandbox: true }),
    });
    assert.equal(res.status, 429);
    const bad = await fetch(`http://127.0.0.1:${port}/api/keep-alive`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: 12345 }),
    });
    assert.equal(bad.status, 400);
    const huge = await fetch(`http://127.0.0.1:${port}/api/session-stop`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session_id: "x".repeat(500), reason: "USER_CLOSED" }),
    });
    assert.equal(huge.status, 400);
  } finally {
    sessions.clear();
    await new Promise((r) => server.close(r));
  }
});

test("gracefulShutdown stops minted sessions and closes server", async () => {
  sessions.clear();
  sessions.set("live-1", { createdAt: Date.now() });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const stopped = [];
  const out = await gracefulShutdown({ stopSession: async (id) => { stopped.push(id); }, deadlineMs: 1000 });
  assert.deepEqual(stopped, ["live-1"]);
  assert.equal(out.stopped, 1);
  assert.equal(sessions.size, 0);
  assert.equal(server.listening, false);
});
