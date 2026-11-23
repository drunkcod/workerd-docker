import { randomBytes } from "node:crypto";

export interface Config {
  /** Base URL of the code-mode worker, without a trailing slash. */
  workerUrl: string;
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

const int = (v: string | undefined, d: number, name: string): number => {
  if (v === undefined || v === "") return d;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
  return n;
};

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
    workerUrl: (env.WORKER_URL ?? "http://localhost:8080").replace(/\/+$/, ""),
    publicUrl: env.PUBLIC_URL?.replace(/\/+$/, "") || undefined,
    secret,
    logCodeMaxChars: int(env.LOG_CODE_MAX_CHARS, 16384, "LOG_CODE_MAX_CHARS"),
    workerTimeoutMs: int(env.WORKER_TIMEOUT_MS, 300_000, "WORKER_TIMEOUT_MS"),
    trustProxy: env.TRUST_PROXY === "1",
    now: Date.now,
  };
}
