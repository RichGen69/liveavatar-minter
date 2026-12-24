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
