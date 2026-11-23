import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { harness, type Harness, mint, pkce, rpc } from "./helpers.ts";

const REDIRECT = "http://127.0.0.1:8123/callback";

let h: Harness;
before(async () => { h = await harness(); });
after(async () => { await h.close(); });

const form = (o: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(o).toString(),
});

async function register(redirect = REDIRECT, name = "Test Client") {
  const res = await h.fetch("/register", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ redirect_uris: [redirect], client_name: name }),
  });
  return { res, body: (await res.json()) as any };
}

/** Walks GET /authorize and returns the page's sealed ctx field. */
async function authorizePage(clientId: string, challenge: string, redirect = REDIRECT, state = "st-1") {
  const q = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: "S256", state,
  });
  const res = await h.fetch(`/authorize?${q}`);
  const html = await res.text();
  return { res, html, ctx: /name="ctx" value="([^"]+)"/.exec(html)?.[1] };
}

describe("discovery", () => {
  test("metadata uses PUBLIC_URL and advertises S256 + registration", async () => {
    const as = await (await h.fetch("/.well-known/oauth-authorization-server")).json() as any;
    assert.equal(as.issuer, "https://front.example");
    assert.equal(as.authorization_endpoint, "https://front.example/authorize");
    assert.equal(as.token_endpoint, "https://front.example/token");
    assert.equal(as.registration_endpoint, "https://front.example/register");
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
    for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const rs = await (await h.fetch(p)).json() as any;
      assert.equal(rs.resource, "https://front.example/mcp");
      assert.deepEqual(rs.authorization_servers, ["https://front.example"]);
    }
  });
  test("/mcp without a token is 401 and points at the metadata", async () => {
    const { res } = await rpc(h, null, "tools/list");
    assert.equal(res.status, 401);
    assert.equal(
      res.headers.get("www-authenticate"),
      'Bearer resource_metadata="https://front.example/.well-known/oauth-protected-resource/mcp"',
    );
  });
});

describe("registration", () => {
  test("accepts https, loopback http and app schemes; returns a client id", async () => {
    for (const uri of ["https://claude.ai/cb", REDIRECT, "cursor://auth/cb"]) {
      const { res, body } = await register(uri);
      assert.equal(res.status, 201, uri);
      assert.ok(body.client_id);
      assert.equal(body.token_endpoint_auth_method, "none");
    }
  });
  test("rejects dangerous or non-loopback http redirects", async () => {
    for (const uri of ["javascript:alert(1)", "data:text/html,x", "http://evil.example/cb", "https://a/cb#frag", "not a url"]) {
      assert.equal((await register(uri)).res.status, 400, uri);
    }
  });
});

describe("authorize + token", () => {
  test("full flow: paste token -> code -> access token, usable on /mcp", async () => {
    const { body: client } = await register();
    const { verifier, challenge } = pkce();
    const page = await authorizePage(client.client_id, challenge);
    assert.equal(page.res.status, 200);
    assert.match(page.html, /Test Client/);
    assert.match(page.html, /127\.0\.0\.1:8123/);
    assert.equal(page.res.headers.get("x-frame-options"), "DENY");
    assert.match(page.res.headers.get("content-security-policy")!, /frame-ancestors 'none'/);

    const token = mint("alice");
    const post = await h.fetch("/authorize", form({ ctx: page.ctx!, token }));
    assert.equal(post.status, 302);
    const back = new URL(post.headers.get("location")!);
    assert.equal(back.origin + back.pathname, REDIRECT);
    assert.equal(back.searchParams.get("state"), "st-1");
    assert.equal(back.searchParams.get("iss"), "https://front.example");
    const code = back.searchParams.get("code")!;
    assert.ok(code);
    assert.ok(!code.includes(token), "the code must not expose the token");

    const tok = await h.fetch("/token", form({
      grant_type: "authorization_code", code, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: verifier,
    }));
    assert.equal(tok.status, 200);
    assert.equal(tok.headers.get("cache-control"), "no-store");
    const t = await tok.json() as any;
    assert.equal(t.access_token, token);
    assert.equal(t.token_type, "Bearer");
    assert.ok(t.expires_in > 3500 && t.expires_in <= 3600);

    const list = await rpc(h, t.access_token, "tools/list");
    assert.equal(list.res.status, 200);
    assert.deepEqual(list.json.result.tools.map((x: any) => x.name).sort(), ["exec", "get_instructions", "get_types"]);
  });

  test("a token the worker rejects re-shows the page and issues no code", async () => {
    const { body: client } = await register();
    const page = await authorizePage(client.client_id, pkce().challenge);
    const res = await h.fetch("/authorize", form({ ctx: page.ctx!, token: mint("bob", 3600, "wrong-secret") }));
    assert.equal(res.status, 401);
    assert.match(await res.text(), /worker rejected this token/);
  });

  test("deny redirects with access_denied", async () => {
    const { body: client } = await register();
    const page = await authorizePage(client.client_id, pkce().challenge);
    const res = await h.fetch("/authorize", form({ ctx: page.ctx!, deny: "1" }));
    assert.equal(res.status, 302);
    const loc = new URL(res.headers.get("location")!);
    assert.equal(loc.searchParams.get("error"), "access_denied");
    assert.equal(loc.searchParams.get("state"), "st-1");
  });

  test("unknown client, forged client id and unregistered redirect are refused", async () => {
    const { body: client } = await register();
    const c = pkce().challenge;
    assert.equal((await authorizePage("garbage", c)).res.status, 400);
    assert.equal((await authorizePage(client.client_id.slice(0, -2) + "xx", c)).res.status, 400);
    assert.equal((await authorizePage(client.client_id, c, "http://127.0.0.1:9999/other")).res.status, 400);
  });

  test("PKCE is required", async () => {
    const { body: client } = await register();
    const res = await h.fetch(`/authorize?${new URLSearchParams({
      response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT,
    })}`);
    assert.equal(res.status, 400);
  });

  async function codeFor(token = mint()) {
    const { body: client } = await register();
    const { verifier, challenge } = pkce();
    const page = await authorizePage(client.client_id, challenge);
    const post = await h.fetch("/authorize", form({ ctx: page.ctx!, token }));
    const code = new URL(post.headers.get("location")!).searchParams.get("code")!;
    return { client, verifier, code };
  }
  const exchange = async (o: Record<string, string>) => {
    const res = await h.fetch("/token", form({ grant_type: "authorization_code", ...o }));
    return { status: res.status, body: (await res.json()) as any };
  };

  test("token endpoint rejects wrong verifier, client, redirect and grant type", async () => {
    const { client, verifier, code } = await codeFor();
    const ok = { code, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: verifier };
    for (const [why, bad] of [
      ["verifier", { ...ok, code_verifier: pkce().verifier }],
      ["short verifier", { ...ok, code_verifier: "abc" }],
      ["client", { ...ok, client_id: "other" }],
      ["redirect", { ...ok, redirect_uri: "http://127.0.0.1:1/x" }],
      ["garbage code", { ...ok, code: "nope" }],
    ] as const) {
      const r = await exchange(bad);
      assert.equal(r.status, 400, why);
      assert.equal(r.body.error, "invalid_grant", why);
    }
    assert.equal((await h.fetch("/token", form({ grant_type: "password" }))).status, 400);
  });

  test("an authorization code expires after 60 seconds", async () => {
    const { client, verifier, code } = await codeFor();
    h.clock.now += 61_000;
    try {
      const r = await exchange({ code, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: verifier });
      assert.equal(r.body.error, "invalid_grant");
    } finally {
      h.clock.now -= 61_000;
    }
  });

  test("a code cannot be used as a client id, nor the reverse", async () => {
    const { client, code } = await codeFor();
    assert.equal((await authorizePage(code, pkce().challenge)).res.status, 400);
    const r = await exchange({ code: client.client_id, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: "x".repeat(50) });
    assert.equal(r.body.error, "invalid_grant");
  });

  test("tokens and codes never reach the logs", async () => {
    const token = mint("carol");
    const { client, verifier, code } = await codeFor(token);
    await exchange({ code, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: verifier });
    const all = JSON.stringify(h.logs);
    assert.ok(!all.includes(token), "token in logs");
    assert.ok(!all.includes(code), "code in logs");
    assert.ok(h.logs.some((l) => l.event === "oauth_authorize" && l.outcome === "granted" && l.sub === "carol"));
    assert.ok(h.logs.some((l) => l.event === "oauth_token" && l.outcome === "issued"));
  });
});

test("GET / and /healthz", async () => {
  assert.equal(await (await h.fetch("/healthz")).text(), "ok.");
  const idx = await h.fetch("/");
  assert.equal(idx.status, 200);
  assert.match(await idx.text(), /https:\/\/front\.example\/mcp/);
});
