import { randomBytes } from "node:crypto";

export interface Config {
  /**
   * Public base URL of this service (the OAuth issuer). When unset it is
   * derived from each request, which is fine for local use but should be set
   * behind a proxy or load balancer.
   */
  publicUrl?: string;
  /** Secret that seals authorization codes and client ids. */
  secret: string;
  /** Characters of submitted code to put in the log (0 logs size and hash only). */
  logCodeMaxChars: number;
  /** Abort a worker call after this long. */
  workerTimeoutMs: number;
  /** Take the client address from X-Forwarded-For (only behind a proxy you control). */
  trustProxy: boolean;
  /** Clock, injectable for tests. Milliseconds since the epoch. */
  now: () => number;
}

/** The integer in `env[name]`, which must be at least `min`; `fallback` when unset or empty. */
export function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min = 0): number {
  const v = env[name];
  if (v === undefined || v === "") return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < min) throw new Error(`${name} must be an integer of at least ${min}`);
  return n;
}

/** Reads the configuration from the environment. */
export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  let secret = env.FRONTDOOR_SECRET;
  if (!secret) {
    secret = randomBytes(32).toString("hex");
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "config",
        msg: "FRONTDOOR_SECRET is not set: using a random one. Client registrations and in-flight " +
          "authorizations will not survive a restart or be shared between instances.",
      }),
    );
  } else if (secret.length < 16) {
    throw new Error("FRONTDOOR_SECRET must be at least 16 characters");
  }
  return {
    ...(env.PUBLIC_URL && { publicUrl: env.PUBLIC_URL.replace(/\/+$/, "") }),
    secret,
    logCodeMaxChars: intFromEnv(env, "LOG_CODE_MAX_CHARS", 16384),
    workerTimeoutMs: intFromEnv(env, "WORKER_TIMEOUT_MS", 300_000),
    trustProxy: env.TRUST_PROXY === "1",
    now: Date.now,
  };
}
