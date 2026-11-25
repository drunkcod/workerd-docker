// Entry point of the combined image: this process is the front door and the supervisor of the
// workerd children it calls, so a request is one loopback hop from MCP client to worker.
// See ../README.md ("Combined image").
import type { Server } from "node:http";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { configFromEnv } from "./config.ts";
import { stdoutLogger as log } from "./log.ts";
import { WorkerPool } from "./pool.ts";
import { supervisorFromEnv, workerdEnv } from "./supervisor-config.ts";
import { Worker } from "./worker.ts";

const sup = supervisorFromEnv();
// The front door's own WORKER_URL is meaningless here: calls go to the pool.
const config = { ...configFromEnv(), workerUrl: "(workerd pool)" };
const port = Number(process.env.PORT ?? 3000);

if (!process.env.JWT_SECRET) {
  log("config", { msg: "JWT_SECRET is not set: workerd will reject every token" });
}

let server: Server | undefined;
let shuttingDown = false;

const shutdown = async (reason: string, exitCode: number): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  log("shutdown", { reason });
  // Hard stop if draining or killing hangs.
  setTimeout(() => process.exit(exitCode || 1), sup.shutdownTimeoutMs + 5000).unref();
  if (server) {
    // Stop taking connections, let in-flight calls finish (up to the timeout), then stop the workers.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, sup.shutdownTimeoutMs).unref();
      server!.close(() => resolve());
      server!.closeIdleConnections();
    });
  }
  await pool.stop();
  process.exit(exitCode);
};

const pool = new WorkerPool({
  workers: sup.workers,
  concurrency: sup.concurrency,
  command: sup.bin,
  // --experimental: the worker loader binding needs it, and it cannot go in the config.
  args: ["serve", "--experimental", sup.configPath],
  socket: sup.socket,
  transport: sup.transport,
  cwd: sup.cwd,
  env: workerdEnv(process.env, sup.passEnv),
  log,
  onFatal: (error) => {
    log("error", { error: error.message });
    void shutdown("workers cannot start", 1);
  },
});

for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void shutdown(sig, 0));
// Never leave workerd running if this process goes down some other way.
process.on("exit", () => pool.killAll());

log("starting", { workers: sup.workers, concurrency: sup.concurrency, transport: sup.transport, workerd: sup.bin, config: sup.configPath, workerd_env: Object.keys(workerdEnv(process.env, sup.passEnv)) });
await pool.start();

const app = createApp(config, {
  worker: new Worker(config, pool),
  // /healthz fails while no worker can take a request, so a platform stops routing here.
  ready: () => pool.ready > 0,
});
// Plain HTTP/1.1, so the server is a node:http Server (serve()'s type also allows HTTP/2).
server = serve({ fetch: app.fetch, port }, (info) => {
  log("listening", { port: info.port, workers: pool.size, public_url: config.publicUrl ?? "(derived from requests)" });
}) as Server;
