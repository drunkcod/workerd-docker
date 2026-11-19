/** Bindings configured in worker.capnp. */
export type Bindings = {
  /** Worker loader used to run submissions in their own isolate. */
  LOADER: WorkerLoader;
  /** Shared secret for /code bearer JWTs (from the JWT_SECRET env var). */
  JWT_SECRET?: string;
  /** Compatibility date for sandboxes; the same constant worker.capnp uses. */
  COMPAT_DATE: string;
};

/** What the verified bearer token says about the caller. */
export type Claims = { sub?: string };

/** Hono environment type for this app. */
export type AppEnv = { Bindings: Bindings; Variables: { claims: Claims } };
