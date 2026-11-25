import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import type { Hono } from "hono";
import { intFromEnv } from "./config.ts";
import type { Logger } from "./log.ts";

export interface ServeOptions {
  port: number;
  /** How long in-flight requests may run on once stopping. */
  drainMs: number;
  log: Logger;
  /** Fields for the "listening" line. */
  describe: Record<string, unknown>;
  /** Runs after draining, before the process exits. */
  cleanup?: () => Promise<void>;
}

export function serveOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): Pick<ServeOptions, "port" | "drainMs"> {
  return { port: intFromEnv(env, "PORT", 3000), drainMs: intFromEnv(env, "SHUTDOWN_TIMEOUT_MS", 10_000) };
}

/**
 * Serves `app` until SIGTERM (how Cloud Run and Kubernetes stop containers), SIGINT (Ctrl+C), or a
 * call to the returned `stop`. Stopping refuses new connections, lets in-flight requests finish for
 * up to drainMs, runs cleanup, and exits the process with `exitCode` (1 if that hangs).
 */
export function serveUntilStopped(app: Hono, o: ServeOptions): (reason: string, exitCode: number) => void {
  // Plain HTTP/1.1, so a node:http Server (serve()'s type also allows HTTP/2).
  const server = serve({ fetch: app.fetch, port: o.port }, (info) => o.log("listening", { port: info.port, ...o.describe })) as Server;
  let stopping = false;
  const stop = (reason: string, exitCode: number) => {
    if (stopping) return;
    stopping = true;
    o.log("shutdown", { reason });
    setTimeout(() => process.exit(exitCode || 1), o.drainMs + 5000).unref();
    const drained = new Promise<void>((resolve) => {
      setTimeout(resolve, o.drainMs).unref();
      server.close(() => resolve());
      server.closeIdleConnections();
    });
    void drained.then(o.cleanup).finally(() => process.exit(exitCode));
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => stop(signal, 0));
  return stop;
}
