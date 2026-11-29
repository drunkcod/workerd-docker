import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { StaticBackend, Worker } from "../src/worker.ts";

export const WORKER_SECRET = "worker-secret";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

/** Mints an HS256 token like the worker's scripts/mint-token.mjs does. */
export function mint(sub = "tester", ttl = 3600, secret = WORKER_SECRET): string {
  const now = Math.floor(Date.now() / 1000);
  const data = `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub, iat: now, exp: now + ttl })}`;
  return `${data}.${createHmac("sha256", secret).update(data).digest("base64url")}`;
}

export interface MockWorker {
  url: string;
  /** The limits it publishes at /code/config; mutate to change what it answers. */
  limits: { maxSubmissionBytes: number; wallLimitMs: number };
  /** Make /code/config answer 500, as a worker that cannot say would. */
  configBroken: boolean;
  /** Every request the worker received. */
  seen: { method: string; path: string; auth: string | undefined; body: string }[];
  close(): Promise<void>;
}

/**
 * A stand-in for the code-mode worker: same routes, same bearer check (it only
 * accepts tokens minted with WORKER_SECRET). `/code` echoes the code's length,
 * and a module containing "THROW" gets the worker's 400 error shape.
 */
export async function startMockWorker(): Promise<MockWorker> {
  const seen: MockWorker["seen"] = [];
  const state = { limits: { maxSubmissionBytes: 1000, wallLimitMs: 5000 }, configBroken: false };
  const valid = (t: string) => {
    const [h, p, s] = t.split(".");
    if (!h || !p || !s) return false;
    return createHmac("sha256", WORKER_SECRET).update(`${h}.${p}`).digest("base64url") === s;
  };
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    const auth = req.headers.authorization;
    seen.push({ method: req.method!, path: req.url!, auth, body });
    const token = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    const send = (status: number, type: string, text: string) => {
      res.writeHead(status, { "content-type": type });
      res.end(text);
    };
    if (!valid(token)) return send(401, "application/json", JSON.stringify({ error: "invalid or expired token" }));
    if (req.url === "/code/config") {
      return state.configBroken
        ? send(500, "application/json", JSON.stringify({ error: "internal error" }))
        : send(200, "application/json", JSON.stringify(state.limits));
    }
    if (req.url === "/code/instructions") return send(200, "text/markdown", "# instructions\n");
    if (req.url === "/code/types") return send(200, "text/plain", "export declare class Tools {}\n");
    if (req.url === "/code" && req.method === "POST") {
      if (body.includes("THROW")) return send(400, "application/json", JSON.stringify({ error: "TypeError: boom" }));
      return send(200, "application/json", JSON.stringify({ result: body.length }));
    }
    return send(404, "application/json", JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    get limits() { return state.limits; },
    set limits(v) { state.limits = v; },
    get configBroken() { return state.configBroken; },
    set configBroken(v) { state.configBroken = v; },
    close: () => new Promise((r) => server.close(() => r())),
  };
}

export interface Harness {
  worker: MockWorker;
  logs: { event: string; [k: string]: unknown }[];
  config: Config;
  clock: { now: number };
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  close(): Promise<void>;
}

/** The app over a mock worker; `workerUrl` points it somewhere else instead. */
export async function harness({ workerUrl, ...over }: Partial<Config> & { workerUrl?: string } = {}): Promise<Harness> {
  const worker = await startMockWorker();
  const logs: Harness["logs"] = [];
  const clock = { now: Date.now() };
  const config: Config = {
    publicUrl: "https://front.example",
    secret: "frontdoor-test-secret-0123456789",
    logCodeMaxChars: 16384,
    workerTimeoutMs: 5000,
    trustProxy: false,
    now: () => clock.now,
    ...over,
  };
  const app = createApp(config, {
    worker: new Worker(new StaticBackend(workerUrl ?? worker.url), config.workerTimeoutMs),
    log: (event, fields) => logs.push({ event, ...fields }),
  });
  return {
    worker, logs, config, clock,
    fetch: (path, init) => Promise.resolve(app.fetch(new Request(`https://front.example${path}`, init))),
    close: () => worker.close(),
  };
}

/** PKCE pair. */
export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** One JSON-RPC call to /mcp. */
export async function rpc(h: Harness, token: string | null, method: string, params?: unknown, id = 1) {
  const res = await h.fetch("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return parse(res);
}

/** JSON body, or the single `data:` payload of an SSE reply (2025-era stateless serving answers that way). */
async function parse(res: Response) {
  const text = await res.text();
  const payload = res.headers.get("content-type")?.startsWith("text/event-stream")
    ? text.split("\n").find((l) => l.startsWith("data: "))?.slice(6)
    : text;
  let json: any;
  try { json = JSON.parse(payload ?? ""); } catch {}
  return { res, text, json };
}

export const MODERN = "2026-07-28";

/** Like rpc, but as an MCP 2026-07-28 request: the protocol version rides in params._meta. */
export async function rpcModern(h: Harness, token: string | null, method: string, params: Record<string, unknown> = {}, id = 1) {
  const res = await h.fetch("/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MODERN,
      "mcp-method": method,
      // Mcp-Name mirrors params.name (tools/call, prompts/get) or params.uri (resources/read).
      ...(typeof (params.name ?? params.uri) === "string" ? { "mcp-name": (params.name ?? params.uri) as string } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0", id, method,
      params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, "io.modelcontextprotocol/clientCapabilities": {} } },
    }),
  });
  return parse(res);
}
