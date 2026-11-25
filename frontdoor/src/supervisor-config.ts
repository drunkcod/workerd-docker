import { availableParallelism } from "node:os";
import { dirname } from "node:path";
import type { Transport } from "./pool.ts";

export interface SupervisorConfig {
  /** workerd child processes to run. */
  workers: number;
  /** Requests in flight per child. */
  concurrency: number;
  /** Path of the workerd binary. */
  bin: string;
  /** Path of the workerd config; it is also the child's working directory. */
  configPath: string;
  cwd: string;
  /** Name of the listening socket in that config. */
  socket: string;
  /** How children are reached: abstract unix sockets on Linux, loopback TCP elsewhere. */
  transport: Transport;
  /** Environment variable names handed to workerd, and nothing else. */
  passEnv: string[];
  /** How long to wait for in-flight requests on SIGTERM before stopping the workers. */
  shutdownTimeoutMs: number;
}

/**
 * What workerd always gets from the parent's environment: the shared secret its config binds
 * (`fromEnvironment = "JWT_SECRET"`) and the CA bundle location, for tools that call out.
 * Everything else, notably FRONTDOOR_SECRET, stays out. Extend it with WORKERD_ENV.
 */
export const DEFAULT_PASS_ENV = ["JWT_SECRET", "SSL_CERT_FILE", "SSL_CERT_DIR"];

const positive = (v: string | undefined, d: number, name: string): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive integer`);
  return n;
};

function transport(v: string | undefined, platform: NodeJS.Platform): Transport {
  if (v === undefined || v === "") return platform === "linux" ? "unix-abstract" : "tcp";
  if (v !== "tcp" && v !== "unix-abstract") throw new Error(`WORKERD_TRANSPORT must be "tcp" or "unix-abstract"`);
  if (v === "unix-abstract" && platform !== "linux") throw new Error("WORKERD_TRANSPORT=unix-abstract needs Linux");
  return v;
}

export function supervisorFromEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): SupervisorConfig {
  const configPath = env.WORKERD_CONFIG || "/worker/worker.capnp";
  const extra = (env.WORKERD_ENV ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const name of extra) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`WORKERD_ENV: ${JSON.stringify(name)} is not a variable name`);
  }
  return {
    workers: positive(env.WORKERS, availableParallelism(), "WORKERS"),
    concurrency: positive(env.WORKER_CONCURRENCY, 1, "WORKER_CONCURRENCY"),
    bin: env.WORKERD_BIN || "/workerd",
    configPath,
    cwd: dirname(configPath),
    socket: env.WORKERD_SOCKET || "http",
    transport: transport(env.WORKERD_TRANSPORT, platform),
    passEnv: [...new Set([...DEFAULT_PASS_ENV, ...extra])],
    shutdownTimeoutMs: positive(env.SHUTDOWN_TIMEOUT_MS, 10_000, "SHUTDOWN_TIMEOUT_MS"),
  };
}

/** The environment for a workerd child: only the listed variables, and only those that are set. */
export function workerdEnv(source: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    const v = source[name];
    if (v !== undefined) out[name] = v;
  }
  return out;
}
