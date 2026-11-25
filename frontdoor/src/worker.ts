import { type Dispatcher, fetch, type RequestInit } from "undici";
import type { Config } from "./config.ts";

export interface WorkerReply {
  status: number;
  /** Response body as text, whatever its content type. */
  body: string;
}

/** One claim on a worker: the caller may send it requests until `release()`. */
export interface Lease {
  /** Base URL of the worker, without a trailing slash. */
  readonly url: string;
  /** What to send the request through, when the URL alone does not say how to reach the worker. */
  readonly dispatcher?: Dispatcher;
  /** Gives the claim back. Safe to call more than once. */
  release(): void;
  /**
   * Reports that the call failed in a way that says the worker itself is unwell: "refused" (nothing
   * is listening) or "timeout" (no answer in time). Returns whether trying again, on another
   * worker, is worthwhile.
   */
  broken(reason: "refused" | "timeout"): boolean;
}

/** Where worker calls go: one fixed URL, or a pool of workers this process supervises. */
export interface Backend {
  /**
   * Claims a worker, waiting for one if all are busy or down. Rejects when `signal` aborts or the
   * backend is shutting down.
   */
  acquire(signal?: AbortSignal): Promise<Lease>;
}

/** A single worker at a fixed URL (the two-container setup). Never queues, never retries. */
export class StaticBackend implements Backend {
  readonly #url: string;

  constructor(url: string) {
    this.#url = url.replace(/\/+$/, "");
  }

  acquire(): Promise<Lease> {
    return Promise.resolve({ url: this.#url, release() {}, broken: () => false });
  }
}

/** Most attempts at one call when workers refuse connections (a worker that just died). */
const MAX_ATTEMPTS = 3;

/**
 * True for "nothing is listening": the request provably never reached a worker, so sending it to
 * another one cannot run the code twice. Anything else (a reset, a timeout) is ambiguous.
 */
function isRefused(e: unknown): boolean {
  if (!(e instanceof TypeError)) return false;
  const cause = e.cause as { code?: string; errors?: { code?: string }[] } | undefined;
  return cause?.code === "ECONNREFUSED" || cause?.errors?.every((x) => x.code === "ECONNREFUSED") === true;
}

const isTimeout = (e: unknown): boolean => e instanceof Error && e.name === "TimeoutError";

/**
 * Client for the code-mode worker. The caller's bearer token is passed along
 * unchanged; the worker is the only thing that validates it.
 */
export class Worker {
  readonly #config: Config;
  readonly #backend: Backend;

  constructor(config: Config, backend: Backend = new StaticBackend(config.workerUrl)) {
    this.#config = config;
    this.#backend = backend;
  }

  /**
   * One call. `workerTimeoutMs` is the whole budget, including any wait for a free worker. A
   * connection refusal is retried on another worker; nothing else is, because submitted code is
   * not safe to run twice.
   */
  private async call(path: string, token: string, init: RequestInit = {}): Promise<WorkerReply> {
    const signal = AbortSignal.timeout(this.#config.workerTimeoutMs);
    for (let attempt = 1; ; attempt++) {
      const lease = await this.#backend.acquire(signal);
      let again = false;
      try {
        const res = await fetch(`${lease.url}${path}`, {
          ...init,
          headers: { ...init.headers, authorization: `Bearer ${token}` },
          signal,
          dispatcher: lease.dispatcher,
        });
        return { status: res.status, body: await res.text() };
      } catch (e) {
        if (isRefused(e)) again = lease.broken("refused") && attempt < MAX_ATTEMPTS && !signal.aborted;
        else if (isTimeout(e)) lease.broken("timeout");
        if (!again) throw e;
      } finally {
        lease.release();
      }
    }
  }

  config(token: string): Promise<WorkerReply> {
    return this.call("/code/config", token);
  }

  instructions(token: string): Promise<WorkerReply> {
    return this.call("/code/instructions", token);
  }

  types(token: string): Promise<WorkerReply> {
    return this.call("/code/types", token);
  }

  /** POSTs the module code as the request body, which is what /code expects. */
  exec(token: string, code: string): Promise<WorkerReply> {
    return this.call("/code", token, {
      method: "POST",
      body: code,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}
