// The MCP face: a stateless endpoint on the v2 SDK's createMcpHandler. It serves
// MCP 2026-07-28 (no sessions, no handshake) and, by the handler's default, 2025-era
// clients statelessly too. Every request gets a fresh server from the factory, and
// the caller's bearer token is passed to the worker on every tool call.
import { type AuthInfo, createMcpHandler, type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Config } from "./config.ts";
import { type CallerInfo, type RequestScope, ToolHandlers } from "./handlers.ts";
import type { LimitsCache } from "./limits.ts";
import { type Logger, unverifiedSub } from "./log.ts";
import type { Worker } from "./worker.ts";

// The largest JSON-RPC body we read is derived from the worker's own submission
// limit (GET /code/config): in the worst case every byte of code is escaped to a
// 6-byte \u00XX sequence inside the JSON string, plus the JSON-RPC envelope.
const JSON_ESCAPE_FACTOR = 6;
const ENVELOPE_BYTES = 64 * 1024;
/** Body cap used only while the worker's limits are unavailable. */
const FALLBACK_MAX_BODY_BYTES = 8 * 1024 * 1024;

const INSTRUCTIONS =
  "Front door to a code-mode worker. Call get_instructions and get_types first, then use " +
  "exec with the code of ONE ES module exporting `run(tools)`. exec is the only way " +
  "to call the worker's tools.";

export interface McpDeps {
  config: Config;
  worker: Worker;
  limits: LimitsCache;
  log: Logger;
}

/** Wraps the bearer token and per-request scope as the handler's `authInfo`. The worker, not us, verifies the token. */
const authInfoFor = (scope: RequestScope): AuthInfo => ({
  token: scope.token,
  clientId: unverifiedSub(scope.token) ?? "unknown",
  scopes: [],
  extra: { scope },
});

/**
 * Builds the server for one request: registers the tools (names, descriptions,
 * schemas) and routes each call to its handler in handlers.ts.
 */
function buildServer(deps: McpDeps, ctx: McpRequestContext) {
  const scope = ctx.authInfo!.extra!.scope as RequestScope;
  const handlers = new ToolHandlers(deps, scope);
  const server = new McpServer({ name: "code-mode-frontdoor", version: "0.1.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "get_instructions",
    {
      title: "Get code-mode instructions",
      description:
        "Returns the worker's instructions for writing code-mode modules (markdown). Read this before using exec.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => handlers.getInstructions(),
  );

  server.registerTool(
    "get_types",
    {
      title: "Get tool type definitions",
      description:
        "Returns the TypeScript declarations for the `tools` object that exec modules receive, and for the response shapes.",
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => handlers.getTypes(),
  );

  server.registerTool(
    "exec",
    {
      title: "Execute code",
      description:
        "Runs JavaScript in the code-mode sandbox. `code` is the full text of ONE self-contained ES module " +
        "that exports `function run(tools)`; whatever run returns comes back as JSON: {\"result\": ...} on " +
        "success, or {\"error\", \"stack\"?, \"details\"?} with isError set on failure. This is the only way to " +
        "call the tools. Use get_instructions and get_types first.",
      inputSchema: z.object({ code: z.string().min(1).describe("Code of the ES module exporting run(tools).") }),
      annotations: { readOnlyHint: false, openWorldHint: false },
    },
    (args) => handlers.exec(args),
  );

  return server;
}

const jsonRpcError = (status: number, code: number, message: string, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

/** The WWW-Authenticate challenge that points MCP clients at the OAuth flow. */
const challenge = (metadataUrl: string) => ({
  "www-authenticate": `Bearer resource_metadata="${metadataUrl}"`,
});

/**
 * Creates the /mcp handler. `metadataUrl` (per call) is this service's
 * protected-resource metadata, advertised on 401 so clients can start OAuth.
 */
export function createMcpEndpoint(deps: McpDeps) {
  const mcp = createMcpHandler((ctx) => buildServer(deps, ctx), {
    onerror: (e) => deps.log("mcp_error", { error: String(e) }),
  });

  return async function handleMcp(
    req: Request,
    caller: CallerInfo,
    metadataUrl: string,
  ): Promise<Response> {
    if (req.method !== "POST") {
      // Stateless: there is no session to resume or close and no server-to-client stream.
      return jsonRpcError(405, -32000, "Method not allowed: POST JSON-RPC messages to this endpoint.", { allow: "POST" });
    }
    const [scheme, token] = (req.headers.get("authorization") ?? "").split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) {
      return jsonRpcError(401, -32001, "Missing bearer token.", challenge(metadataUrl));
    }

    // The worker's limits decide how big a body is worth reading. This also checks the
    // token early: a worker 401 here is an HTTP 401 for the client.
    const lim = await deps.limits.get(token);
    if (lim.kind === "unauthorized") {
      deps.log("worker_unauthorized", { what: "config", sub: unverifiedSub(token) });
      return jsonRpcError(401, -32001, "The worker rejected the bearer token.", challenge(metadataUrl));
    }
    const limits = lim.kind === "ok" ? lim.limits : undefined;
    const maxBody = limits
      ? limits.maxSubmissionBytes * JSON_ESCAPE_FACTOR + ENVELOPE_BYTES
      : FALLBACK_MAX_BODY_BYTES;

    if (Number(req.headers.get("content-length") ?? 0) > maxBody) {
      return jsonRpcError(413, -32600, "Request body too large.");
    }
    const raw = await req.text();
    if (Buffer.byteLength(raw) > maxBody) return jsonRpcError(413, -32600, "Request body too large.");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return jsonRpcError(400, -32700, "Parse error.");
    }

    const messages = Array.isArray(body) ? body : [body];
    const methodOf = (m: unknown) => (m && typeof m === "object" ? (m as { method?: unknown }).method : undefined);
    deps.log("mcp_request", {
      sub: unverifiedSub(token),
      ip: caller.ip,
      methods: messages.map((m) => String(methodOf(m) ?? "?")),
      tools: messages
        .filter((m) => methodOf(m) === "tools/call")
        .map((m) => (m as { params?: { name?: string } }).params?.name)
        .filter(Boolean),
    });

    // A stateless server has nothing to push, so it cannot hold a subscription stream open.
    if (messages.some((m) => methodOf(m) === "subscriptions/listen")) {
      return jsonRpcError(400, -32601, "subscriptions/listen is not supported: this server is stateless.");
    }

    const scope: RequestScope = { token, state: { authFailed: false }, caller, limits };
    const res = await mcp.fetch(req, { authInfo: authInfoFor(scope), parsedBody: body });
    // Replies are small and single-shot, so read the whole one: 2025-era requests answer as a
    // stream whose tool call may not have run yet when fetch() returns.
    const reply = await res.arrayBuffer();
    // A rejected token (expired, wrong secret) is an HTTP-level 401 so the client re-authenticates.
    if (scope.state.authFailed) {
      return jsonRpcError(401, -32001, "The worker rejected the bearer token.", challenge(metadataUrl));
    }
    return new Response(reply, { status: res.status, headers: res.headers });
  };
}
