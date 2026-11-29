import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { harness, type Harness, mint, MODERN, rpc, rpcModern } from "./helpers.ts";

let h: Harness;
before(async () => { h = await harness(); });
after(async () => { await h.close(); });

const call = (token: string, name: string, args: unknown = {}) =>
  rpc(h, token, "tools/call", { name, arguments: args });

describe("MCP 2026-07-28", () => {
  test("tools/list and tools/call work with the per-request protocol envelope, no handshake", async () => {
    const list = await rpcModern(h, mint(), "tools/list");
    assert.equal(list.res.status, 200);
    assert.deepEqual(list.json.result.tools.map((t: { name: string }) => t.name).sort(), ["exec", "get_types"]);
    const run = await rpcModern(h, mint(), "tools/call", { name: "exec", arguments: { code: "export function run() {}" } });
    assert.equal(run.res.status, 200);
    assert.equal(run.json.result.isError, undefined);
    assert.equal(run.res.headers.get("mcp-session-id"), null);
  });
  test("a token the worker rejects is an HTTP 401 here too", async () => {
    const { res } = await rpcModern(h, mint("x", 3600, "wrong-secret"), "tools/call", { name: "get_types", arguments: {} });
    assert.equal(res.status, 401);
  });
  test("a missing token is a 401 with the metadata challenge", async () => {
    const { res } = await rpcModern(h, null, "tools/list");
    assert.equal(res.status, 401);
    assert.match(res.headers.get("www-authenticate") ?? "", /resource_metadata=/);
  });
  test("subscriptions/listen is refused: nothing can be pushed from a stateless server", async () => {
    const { res } = await rpcModern(h, mint(), "subscriptions/listen", { notifications: {} });
    assert.equal(res.status, 400);
  });
  test("an unsupported revision is refused, not guessed at", async () => {
    assert.ok(MODERN);
    const res = await h.fetch("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${mint()}`, "mcp-method": "tools/list" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2099-01-01" } } }),
    });
    assert.equal(res.status, 400);
  });
});

describe("protocol", () => {
  test("initialize works statelessly and returns the instructions hint", async () => {
    const { res, json } = await rpc(h, mint(), "initialize", {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("mcp-session-id"), null);
    assert.equal(json.result.serverInfo.name, "code-mode-frontdoor");
    assert.match(json.result.instructions, /skill:\/\/code-mode\/SKILL\.md/);
  });
  test("a notification gets 202", async () => {
    const res = await h.fetch("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${mint()}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(res.status, 202);
  });
  test("GET and DELETE are 405 (no sessions, no streams)", async () => {
    for (const method of ["GET", "DELETE"]) {
      const res = await h.fetch("/mcp", { method, headers: { authorization: `Bearer ${mint()}` } });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("allow"), "POST");
    }
  });
  test("malformed JSON is a 400 parse error", async () => {
    const res = await h.fetch("/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${mint()}` },
      body: "{nope",
    });
    assert.equal(res.status, 400);
  });
  test("CORS preflight is answered for browser clients", async () => {
    const res = await h.fetch("/mcp", {
      method: "OPTIONS",
      headers: { origin: "https://inspector.example", "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" },
    });
    assert.ok(res.status === 204 || res.status === 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
  });
});

describe("tools", () => {
  test("get_types passes the token to the worker", async () => {
    const token = mint("dana");
    h.worker.seen.length = 0;
    const b = await call(token, "get_types");
    assert.match(b.json.result.content[0].text, /class Tools/);
    assert.deepEqual(h.worker.seen.filter((s) => s.path !== "/code/config").map((s) => [s.path, s.auth]), [
      ["/code/types", `Bearer ${token}`],
    ]);
  });

  test("exec POSTs the code as the raw body and returns the worker's JSON", async () => {
    const token = mint();
    h.worker.seen.length = 0;
    const src = "export function run(){ return 1 }";
    const r = await call(token, "exec", { code: src });
    assert.equal(r.res.status, 200);
    assert.equal(r.json.result.isError, undefined);
    assert.deepEqual(JSON.parse(r.json.result.content[0].text), { result: src.length });
    const seen = h.worker.seen.filter((s) => s.path === "/code").at(-1)!;
    assert.equal(seen.method, "POST");
    assert.equal(seen.path, "/code");
    assert.equal(seen.body, src);
    assert.equal(seen.auth, `Bearer ${token}`);
  });

  test("a worker 400 comes back as an MCP tool error with the worker's body", async () => {
    const r = await call(mint(), "exec", { code: "THROW" });
    assert.equal(r.res.status, 200);
    assert.equal(r.json.result.isError, true);
    assert.deepEqual(JSON.parse(r.json.result.content[0].text), { error: "TypeError: boom" });
  });

  test("a token the worker rejects becomes an HTTP 401 so the client re-authenticates", async () => {
    const r = await call(mint("eve", 3600, "wrong-secret"), "exec", { code: "x" });
    assert.equal(r.res.status, 401);
    assert.match(r.res.headers.get("www-authenticate")!, /resource_metadata=/);
  });

  test("an unreachable worker is a tool error, not a crash", async () => {
    const down = await harness({ workerUrl: "http://127.0.0.1:1" });
    try {
      const r = await rpc(down, mint(), "tools/call", { name: "exec", arguments: { code: "x" } });
      assert.equal(r.res.status, 200);
      assert.equal(r.json.result.isError, true);
      assert.match(r.json.result.content[0].text, /could not be reached/);
      assert.ok(down.logs.some((l) => l.event === "worker_error"));
    } finally {
      await down.close();
    }
  });
});

describe("logging of incoming code", () => {
  test("exec logs the request (code, size, hash, caller) and the outcome", async () => {
    h.logs.length = 0;
    const token = mint("frank");
    const src = "export function run(){ return 'hello' }";
    await call(token, "exec", { code: src });

    const req = h.logs.find((l) => l.event === "code_request")!;
    const resp = h.logs.find((l) => l.event === "code_response")!;
    assert.ok(req, "code_request logged");
    assert.equal(req.code, src);
    assert.equal(req.truncated, false);
    assert.equal(req.sub, "frank");
    assert.equal(req.bytes, Buffer.byteLength(src));
    assert.match(req.sha256 as string, /^[0-9a-f]{64}$/);
    assert.equal(resp.requestId, req.requestId);
    assert.equal(resp.status, 200);
    assert.equal(resp.ok, true);
    assert.equal(typeof resp.ms, "number");
    assert.ok(h.logs.some((l) => l.event === "mcp_request" && (l.tools as string[]).includes("exec")));
    assert.ok(!JSON.stringify(h.logs).includes(token), "the bearer token must never be logged");
  });

  test("a rejected token is still logged, with the worker's verdict", async () => {
    h.logs.length = 0;
    await call(mint("mallory", 3600, "wrong-secret"), "exec", { code: "export function run(){}" });
    assert.ok(h.logs.some((l) => l.event === "code_request" && l.sub === "mallory"));
    assert.ok(h.logs.some((l) => l.event === "code_response" && l.status === 401 && l.ok === false));
    assert.ok(h.logs.some((l) => l.event === "worker_unauthorized"));
  });

  test("long code is truncated in the log; 0 logs size and hash only", async () => {
    const small = await harness({ logCodeMaxChars: 10 });
    const none = await harness({ logCodeMaxChars: 0 });
    try {
      const src = "export function run(){ return 'a long module' }";
      await rpc(small, mint(), "tools/call", { name: "exec", arguments: { code: src } });
      const a = small.logs.find((l) => l.event === "code_request")!;
      assert.equal(a.code, src.slice(0, 10));
      assert.equal(a.truncated, true);
      assert.equal(a.bytes, Buffer.byteLength(src));

      await rpc(none, mint(), "tools/call", { name: "exec", arguments: { code: src } });
      const b = none.logs.find((l) => l.event === "code_request")!;
      assert.equal("code" in b, false);
      assert.match(b.sha256 as string, /^[0-9a-f]{64}$/);
    } finally {
      await small.close();
      await none.close();
    }
  });
});

describe("limits from the worker (GET /code/config)", () => {
  const posts = (w: Harness["worker"]) => w.seen.filter((s) => s.method === "POST" && s.path === "/code");

  test("a submission over the worker's limit is rejected here, without being sent", async () => {
    const lh = await harness();
    try {
      lh.worker.limits = { maxSubmissionBytes: 50, wallLimitMs: 1000 };
      const r = await rpc(lh, mint(), "tools/call", { name: "exec", arguments: { code: "x".repeat(51) } });
      assert.equal(r.json.result.isError, true);
      assert.match(r.json.result.content[0].text, /51 bytes; the worker accepts at most 50/);
      assert.equal(posts(lh.worker).length, 0, "must not reach the worker");
      assert.ok(lh.logs.some((l) => l.event === "code_request" && l.bytes === 51), "still logged as a code request");
      assert.ok(lh.logs.some((l) => l.event === "code_rejected" && l.reason === "too_large"));
    } finally { await lh.close(); }
  });

  test("a submission exactly at the limit is forwarded; the limit is counted in bytes", async () => {
    const lh = await harness();
    try {
      lh.worker.limits = { maxSubmissionBytes: 50, wallLimitMs: 1000 };
      const ok = await rpc(lh, mint(), "tools/call", { name: "exec", arguments: { code: "x".repeat(50) } });
      assert.equal(ok.json.result.isError, undefined);
      assert.equal(posts(lh.worker).length, 1);
      // 26 two-byte characters are 52 bytes but only 26 characters.
      const multi = await rpc(lh, mint(), "tools/call", { name: "exec", arguments: { code: "é".repeat(26) } });
      assert.equal(multi.json.result.isError, true);
      assert.equal(posts(lh.worker).length, 1);
    } finally { await lh.close(); }
  });

  test("the limit follows the worker: changing it takes effect once the cache expires", async () => {
    const lh = await harness();
    try {
      lh.worker.limits = { maxSubmissionBytes: 50, wallLimitMs: 1000 };
      const run = (n: number) => rpc(lh, mint(), "tools/call", { name: "exec", arguments: { code: "x".repeat(n) } });
      assert.equal((await run(60)).json.result.isError, true);
      lh.worker.limits = { maxSubmissionBytes: 100, wallLimitMs: 1000 };
      assert.equal((await run(60)).json.result.isError, true, "cached, so still the old limit");
      lh.clock.now += 61_000;
      assert.equal((await run(60)).json.result.isError, undefined, "refreshed after the TTL");
    } finally { await lh.close(); }
  });

  test("config is fetched once per TTL, not per request", async () => {
    const lh = await harness();
    try {
      for (let i = 0; i < 4; i++) await rpc(lh, mint(), "tools/list");
      const fetches = () => lh.worker.seen.filter((s) => s.path === "/code/config").length;
      assert.equal(fetches(), 1);
      lh.clock.now += 61_000;
      await rpc(lh, mint(), "tools/list");
      assert.equal(fetches(), 2);
    } finally { await lh.close(); }
  });

  test("the request body cap is derived from the worker's limit", async () => {
    const lh = await harness();
    try {
      lh.worker.limits = { maxSubmissionBytes: 100, wallLimitMs: 1000 };
      const cap = 100 * 6 + 64 * 1024;
      const send = (pad: number) =>
        lh.fetch("/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${mint()}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "p".repeat(pad) } }),
        });
      assert.equal((await send(1000)).status, 200);
      assert.equal((await send(cap + 10)).status, 413);
    } finally { await lh.close(); }
  });

  test("a worker that rejects the token on /code/config makes /mcp a 401", async () => {
    const lh = await harness();
    try {
      const r = await rpc(lh, mint("zed", 3600, "wrong-secret"), "tools/list");
      assert.equal(r.res.status, 401);
      assert.match(r.res.headers.get("www-authenticate")!, /resource_metadata=/);
    } finally { await lh.close(); }
  });

  test("if the worker cannot say, requests still work and the worker decides", async () => {
    const lh = await harness();
    try {
      lh.worker.configBroken = true;
      const r = await rpc(lh, mint(), "tools/call", { name: "exec", arguments: { code: "x".repeat(5000) } });
      assert.equal(r.res.status, 200);
      assert.equal(r.json.result.isError, undefined, "forwarded despite exceeding the mock's 1000 byte limit");
      assert.equal(posts(lh.worker).length, 1);
    } finally { await lh.close(); }
  });

  test("a stale limit is kept when a refresh fails", async () => {
    const lh = await harness();
    try {
      lh.worker.limits = { maxSubmissionBytes: 50, wallLimitMs: 1000 };
      await rpc(lh, mint(), "tools/list");
      lh.worker.configBroken = true;
      lh.clock.now += 61_000;
      const r = await rpc(lh, mint(), "tools/call", { name: "exec", arguments: { code: "x".repeat(60) } });
      assert.equal(r.json.result.isError, true);
      assert.equal(posts(lh.worker).length, 0);
    } finally { await lh.close(); }
  });
});

describe("skills", () => {
  test("skills/list advertises the code-mode skill without touching the worker", async () => {
    const token = mint();
    h.worker.seen.length = 0;
    const { res, json } = await rpcModern(h, token, "skills/list");
    assert.equal(res.status, 200);
    assert.deepEqual(json.result.skills.map((k: { uri: string }) => k.uri), ["skill://code-mode/SKILL.md"]);
    assert.equal(json.result.skills[0].frontmatter.name, "code-mode");
    assert.deepEqual(h.worker.seen.filter((x) => x.path !== "/code/config"), []);
  });
  test("reading SKILL.md returns the worker's instructions under frontmatter, fetched with the caller's token", async () => {
    const token = mint("dana");
    h.worker.seen.length = 0;
    const { res, json } = await rpcModern(h, token, "resources/read", { uri: "skill://code-mode/SKILL.md" });
    assert.equal(res.status, 200);
    const text: string = json.result.contents[0].text;
    assert.match(text, /^---\nname: "code-mode"\ndescription: ".+"\n---\n\n# instructions\n$/s);
    assert.deepEqual(h.worker.seen.filter((x) => x.path !== "/code/config").map((x) => [x.path, x.auth]), [
      ["/code/instructions", `Bearer ${token}`],
    ]);
  });
  test("a token the worker rejects is an HTTP 401 on a skill read too", async () => {
    const { res } = await rpcModern(h, mint("x", 3600, "wrong-secret"), "resources/read", { uri: "skill://code-mode/SKILL.md" });
    assert.equal(res.status, 401);
  });
});
