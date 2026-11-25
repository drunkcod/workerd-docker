import { availableParallelism } from "node:os";
import { dirname } from "node:path";
import { intFromEnv } from "./config.ts";
import { isTransport, type PoolSpec } from "./pool.ts";

/**
 * What workerd always gets from the parent's environment: the shared secret its config binds
 * (`fromEnvironment = "JWT_SECRET"`) and the CA bundle location, for tools that call out.
 * Everything else, notably FRONTDOOR_SECRET, stays out. Extend it with WORKERD_ENV.
 */
export const DEFAULT_PASS_ENV = ["JWT_SECRET", "SSL_CERT_FILE", "SSL_CERT_DIR"] as const;

/** The workerd children to run, from the environment (see the README's "Combined image"). */
export function poolSpecFromEnv(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): PoolSpec {
  const config = env.WORKERD_CONFIG || "/worker/worker.capnp";
  const extra = (env.WORKERD_ENV ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const bad = extra.find((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
  if (bad !== undefined) throw new Error(`WORKERD_ENV: ${JSON.stringify(bad)} is not a variable name`);
  const transport = env.WORKERD_TRANSPORT || (platform === "linux" ? "unix-abstract" : "tcp");
  if (!isTransport(transport)) throw new Error(`WORKERD_TRANSPORT: ${JSON.stringify(transport)} is not "tcp" or "unix-abstract"`);
  return {
    workers: intFromEnv(env, "WORKERS", availableParallelism(), 1),
    concurrency: intFromEnv(env, "WORKER_CONCURRENCY", 1, 1),
    command: env.WORKERD_BIN || "/workerd",
    // --experimental: the worker loader binding needs it, and it cannot go in the config.
    args: ["serve", "--experimental", config],
    // The config's embeds are relative to it.
    cwd: dirname(config),
    env: workerdEnv(env, [...new Set([...DEFAULT_PASS_ENV, ...extra])]),
    socket: env.WORKERD_SOCKET || "http",
    transport,
  };
}

/** The environment for a workerd child: only the listed variables, and only those that are set. */
export function workerdEnv(source: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(names.flatMap((name) => (source[name] === undefined ? [] : [[name, source[name]]])));
}
