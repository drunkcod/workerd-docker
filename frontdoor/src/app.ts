import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Config } from "./config.ts";
import { LimitsCache } from "./limits.ts";
import { type Logger, stdoutLogger } from "./log.ts";
import { createMcpEndpoint } from "./mcp.ts";
import { oauthRoutes } from "./oauth.ts";
import { indexPage } from "./pages.ts";
import { Worker } from "./worker.ts";

export interface AppDeps {
  log?: Logger;
  worker?: Worker;
  /** Whether a worker can take requests right now; /healthz answers 503 while it says no. */
  ready?: () => boolean;
}

export function createApp(config: Config, deps: AppDeps = {}): Hono {
  const log = deps.log ?? stdoutLogger;
  const worker = deps.worker ?? new Worker(config);
  const limits = new LimitsCache(worker, config.now);
  const handleMcp = createMcpEndpoint({ config, worker, limits, log });
  const app = new Hono();

  const publicUrl = (c: Context): string => config.publicUrl ?? new URL(c.req.url).origin;

  const clientIp = (c: Context): string | undefined => {
    if (config.trustProxy) {
      const xff = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
      if (xff) return xff;
    }
    try {
      return getConnInfo(c).remote.address;
    } catch {
      return undefined; // not running behind the node server (tests)
    }
  };

  // Bearer tokens, no cookies: cross-origin callers (browser-based MCP clients)
  // gain nothing from a credentialed origin, so allow any.
  const corsAll = cors({
    origin: "*",
    // No allowHeaders: the preflight is answered with whatever the client asks for, so MCP's
    // per-revision headers (Mcp-Method, Mcp-Name, Mcp-Param-*, ...) need no list kept in step.
    exposeHeaders: ["www-authenticate"],
  });
  for (const path of ["/mcp", "/token", "/register", "/.well-known/*"]) app.use(path, corsAll);

  app.get("/healthz", (c) => (deps.ready && !deps.ready() ? c.text("no worker available", 503) : c.text("ok.")));
  app.get("/", (c) => c.html(indexPage({ mcpUrl: `${publicUrl(c)}/mcp` })));

  app.route("/", oauthRoutes({ config, worker, log, publicUrl }));

  app.all("/mcp", (c) =>
    handleMcp(
      c.req.raw,
      { ip: clientIp(c), userAgent: c.req.header("user-agent")?.slice(0, 200) },
      `${publicUrl(c)}/.well-known/oauth-protected-resource/mcp`,
    ),
  );

  app.notFound((c) => c.json({ error: "not found" }, 404));
  app.onError((e, c) => {
    log("error", { error: String(e), path: c.req.path });
    return c.json({ error: "internal error" }, 500);
  });
  return app;
}
