// The worker's limits (GET /code/config), fetched on demand and cached briefly.
// The worker is the single source of truth for them; this service keeps no
// numbers of its own except the fallback below for when the worker's answer is
// unavailable. A short-lived cache is not session state: any instance can
// refill it from the worker.
import type { Worker } from "./worker.ts";

/** The fields of the worker's `CodeModeConfig` this service uses. */
export interface WorkerLimits {
  maxSubmissionBytes: number;
  wallLimitMs: number;
}

export type LimitsResult =
  | { kind: "ok"; limits: WorkerLimits }
  | { kind: "unauthorized" }
  /** The worker could not say (down, or an older worker without /code/config). */
  | { kind: "unknown" };

const isLimits = (v: unknown): v is WorkerLimits =>
  !!v &&
  typeof v === "object" &&
  Number.isInteger((v as WorkerLimits).maxSubmissionBytes) &&
  (v as WorkerLimits).maxSubmissionBytes > 0 &&
  Number.isInteger((v as WorkerLimits).wallLimitMs);

export class LimitsCache {
  readonly #worker: Worker;
  readonly #now: () => number;
  readonly #ttlMs: number;
  #value?: { limits: WorkerLimits; fetchedAt: number };

  constructor(worker: Worker, now: () => number, ttlMs = 60_000) {
    this.#worker = worker;
    this.#now = now;
    this.#ttlMs = ttlMs;
  }

  /**
   * The current limits. Uses `token` to ask the worker when the cache is cold or
   * stale; on a failure it falls back to the last known limits, if any.
   */
  async get(token: string): Promise<LimitsResult> {
    const fresh = this.#value && this.#now() - this.#value.fetchedAt < this.#ttlMs;
    if (fresh) return { kind: "ok", limits: this.#value!.limits };
    try {
      const reply = await this.#worker.config(token);
      if (reply.status === 401) return { kind: "unauthorized" };
      if (reply.status === 200) {
        const parsed: unknown = JSON.parse(reply.body);
        if (isLimits(parsed)) {
          this.#value = { limits: parsed, fetchedAt: this.#now() };
          return { kind: "ok", limits: parsed };
        }
      }
    } catch {
      // fall through to the stale value
    }
    return this.#value ? { kind: "ok", limits: this.#value.limits } : { kind: "unknown" };
  }
}
