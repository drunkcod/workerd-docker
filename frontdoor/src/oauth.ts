// A deliberately small OAuth 2.1 authorization server whose only "login" is
// pasting a token minted for the code-mode worker. The access token it hands
// out is that very token, so the worker stays the only thing that validates it.
// Everything in between (client registrations, authorization codes) is a sealed
// string (see seal.ts), which keeps the service stateless.
import { createHash, timingSafeEqual } from "node:crypto";
import type { Context } from "hono";
import { Hono } from "hono";
import type { Config } from "./config.ts";
import { type Logger, unverifiedSub, unverifiedTtl } from "./log.ts";
import { authorizePage, messagePage } from "./pages.ts";
import { open, seal } from "./seal.ts";
import type { Worker } from "./worker.ts";

const CODE_TTL_MS = 60_000;
const AUTHORIZE_TTL_MS = 10 * 60_000;
const MAX_TOKEN_CHARS = 8192;

interface Client { redirect_uris: string[]; name: string }
interface AuthorizeCtx { client_id: string; redirect_uri: string; challenge: string; state?: string; name: string }
interface CodePayload { token: string; client_id: string; redirect_uri: string; challenge: string }

const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "file:", "vbscript:", "blob:", "about:", "ftp:"]);
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** True for https, http on loopback, and app-specific custom schemes. */
export function acceptableRedirect(uri: unknown): uri is string {
  if (typeof uri !== "string" || uri.length > 2000) return false;
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (FORBIDDEN_SCHEMES.has(u.protocol)) return false;
  if (u.protocol === "http:") return LOOPBACK.has(u.hostname);
  return true;
}

const cleanName = (n: unknown): string =>
  (typeof n === "string" ? n : "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100) || "An MCP client";

const oauthError = (c: Context, status: 400 | 401, error: string, description?: string) =>
  c.json({ error, ...(description ? { error_description: description } : {}) }, status, {
    "cache-control": "no-store",
  });

const sha256b64url = (s: string): string => createHash("sha256").update(s).digest("base64url");

const sameString = (a: string, b: string): boolean => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function oauthRoutes(opts: {
  config: Config;
  worker: Worker;
  log: Logger;
  publicUrl: (c: Context) => string;
}): Hono {
  const { config, worker, log, publicUrl } = opts;
  const app = new Hono();
  const pageHeaders = {
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "content-security-policy":
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  };
  const html = (c: Context, body: string, status: 200 | 400 | 401 | 502 = 200) =>
    c.html(body, status, pageHeaders);

  // --- discovery ------------------------------------------------------------
  const resourceMetadata = (c: Context) => {
    const base = publicUrl(c);
    return c.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      bearer_methods_supported: ["header"],
    });
  };
  app.get("/.well-known/oauth-protected-resource", resourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMetadata);

  app.get("/.well-known/oauth-authorization-server", (c) => {
    const base = publicUrl(c);
    return c.json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  });

  // --- dynamic client registration (RFC 7591), stateless ---------------------
  app.post("/register", async (c) => {
    let body: Record<string, unknown>;
    try { body = await c.req.json(); } catch { body = {}; }
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || uris.length < 1 || uris.length > 10 || !uris.every(acceptableRedirect)) {
      return c.json(
        { error: "invalid_redirect_uri", error_description: "redirect_uris must be 1 to 10 https, loopback http or app-scheme URIs" },
        400,
      );
    }
    const client: Client = { redirect_uris: uris, name: cleanName(body.client_name) };
    const clientId = seal(config.secret, "client", client, config.now());
    log("oauth_register", { client_name: client.name, redirect_uris: uris });
    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(config.now() / 1000),
        client_name: client.name,
        redirect_uris: uris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201,
      { "cache-control": "no-store" },
    );
  });

  // --- authorization: the "paste a token" page --------------------------------
  const clientFor = (clientId: string | undefined): Client | null =>
    clientId ? open<Client>(config.secret, "client", clientId, config.now()) : null;

  app.get("/authorize", (c) => {
    const q = c.req.query();
    const client = clientFor(q.client_id);
    if (!client || !q.redirect_uri || !client.redirect_uris.includes(q.redirect_uri)) {
      return html(c, messagePage("Cannot connect", "Unknown client or redirect address. Start the connection again from your MCP client."), 400);
    }
    if (q.response_type !== "code" || q.code_challenge_method !== "S256" || !q.code_challenge || q.code_challenge.length > 200 || (q.state?.length ?? 0) > 2000) {
      return html(c, messagePage("Cannot connect", "The request is missing PKCE (S256) or is malformed."), 400);
    }
    const ctx: AuthorizeCtx = {
      client_id: q.client_id!, redirect_uri: q.redirect_uri, challenge: q.code_challenge, state: q.state, name: client.name,
    };
    return html(c, authorizePage({
      ctx: seal(config.secret, "authorize", ctx, config.now(), AUTHORIZE_TTL_MS),
      clientName: client.name,
      redirectUri: q.redirect_uri,
    }));
  });

  app.post("/authorize", async (c) => {
    const form = await c.req.parseBody();
    const ctxText = typeof form.ctx === "string" ? form.ctx : "";
    const ctx = open<AuthorizeCtx>(config.secret, "authorize", ctxText, config.now());
    if (!ctx) {
      return html(c, messagePage("Link expired", "This page is too old. Start the connection again from your MCP client."), 400);
    }
    const redirectBack = (params: Record<string, string>) => {
      const u = new URL(ctx.redirect_uri);
      for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
      if (ctx.state !== undefined) u.searchParams.set("state", ctx.state);
      u.searchParams.set("iss", publicUrl(c));
      return c.redirect(u.toString(), 302);
    };

    if (form.deny) {
      log("oauth_authorize", { outcome: "denied", client_name: ctx.name, redirect_uri: ctx.redirect_uri });
      return redirectBack({ error: "access_denied" });
    }

    const token = (typeof form.token === "string" ? form.token : "").trim();
    const again = (error: string, status: 400 | 401 | 502) =>
      html(c, authorizePage({ ctx: ctxText, clientName: ctx.name, redirectUri: ctx.redirect_uri, error }), status);
    if (!token || token.length > MAX_TOKEN_CHARS) return again("Paste a token to continue.", 400);

    // The worker is the authority: ask it whether this token is acceptable.
    let status: number;
    try {
      status = (await worker.instructions(token)).status;
    } catch (e) {
      log("oauth_authorize", { outcome: "worker_unreachable", client_name: ctx.name, error: String(e) });
      return again("The code-mode worker could not be reached. Try again shortly.", 502);
    }
    const sub = unverifiedSub(token);
    if (status !== 200) {
      log("oauth_authorize", { outcome: "token_rejected", worker_status: status, sub, client_name: ctx.name });
      return again(
        status === 401
          ? "The worker rejected this token (expired, signed with another secret, or not a valid token)."
          : `The worker answered ${status} when checking the token.`,
        status === 401 ? 401 : 502,
      );
    }

    const code = seal(config.secret, "code",
      { token, client_id: ctx.client_id, redirect_uri: ctx.redirect_uri, challenge: ctx.challenge } satisfies CodePayload,
      config.now(), CODE_TTL_MS);
    log("oauth_authorize", { outcome: "granted", sub, client_name: ctx.name, redirect_uri: ctx.redirect_uri });
    return redirectBack({ code });
  });

  // --- token ----------------------------------------------------------------
  app.post("/token", async (c) => {
    const f = await c.req.parseBody();
    const str = (k: string) => (typeof f[k] === "string" ? (f[k] as string) : "");
    if (str("grant_type") !== "authorization_code") {
      return oauthError(c, 400, "unsupported_grant_type", "only authorization_code is supported");
    }
    const grant = open<CodePayload>(config.secret, "code", str("code"), config.now());
    const bad = (why: string) => {
      log("oauth_token", { outcome: "invalid_grant", reason: why });
      return oauthError(c, 400, "invalid_grant", why);
    };
    if (!grant) return bad("code is invalid or expired");
    if (str("client_id") !== grant.client_id) return bad("client_id does not match");
    if (str("redirect_uri") !== grant.redirect_uri) return bad("redirect_uri does not match");
    const verifier = str("code_verifier");
    if (verifier.length < 43 || verifier.length > 128 || !sameString(sha256b64url(verifier), grant.challenge)) {
      return bad("PKCE verification failed");
    }
    const ttl = unverifiedTtl(grant.token, config.now());
    log("oauth_token", { outcome: "issued", sub: unverifiedSub(grant.token) });
    return c.json(
      {
        access_token: grant.token,
        token_type: "Bearer",
        ...(ttl !== undefined ? { expires_in: Math.max(1, ttl) } : {}),
      },
      200,
      { "cache-control": "no-store", pragma: "no-cache" },
    );
  });

  return app;
}
