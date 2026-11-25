import { type Dispatcher, fetch, type RequestInit } from "undici";

export interface WorkerReply {
  status: number;
  /** Response body as text, whatever its content type. */
  body: string;
}

/**
 * A failed call that says the worker itself is unwell. "refused": nothing listens, so the request
 * provably never arrived. "timeout": no answer in time, so it may still be running.
 */
export type Fault = "refused" | "timeout";

/** One claim on a worker: the caller may send it requests until `release()`. */
export interface Lease {
  /** Base URL of the worker, without a trailing slash. */
  readonly url: string;
  /** What carries the request, when the URL alone does not say how to reach the worker. */
  readonly dispatcher?: Dispatcher;
  /** Gives the claim back. Safe to call more than once. */
  release(): void;
  /** Reports that a call to this worker failed with `fault`. */
  broken(fault: Fault): void;
}

/** Where worker calls go: one fixed URL, or a pool of workers this process supervises. */
export interface Backend {
  /** Whether a call refused by one worker may go to another. */
  readonly failover: boolean;
  /** Claims a worker, waiting while all are busy or down. Rejects when `signal` aborts or the backend stops. */
  acquire(signal?: AbortSignal): Promise<Lease>;
}

/** A single worker at a fixed URL (the two-container setup). */
export class StaticBackend implements Backend {
  readonly failover = false;
  readonly #lease: Lease;

  constructor(url: string) {
    this.#lease = { url: url.replace(/\/+$/, ""), release() {}, broken() {} };
  }

  acquire(): Promise<Lease> {
    return Promise.resolve(this.#lease);
  }
}

/** Most attempts at one call when workers refuse it. */
const MAX_ATTEMPTS = 3;

function faultOf(e: unknown): Fault | undefined {
  if (e instanceof Error && e.name === "TimeoutError") return "timeout";
  if (!(e instanceof TypeError)) return undefined;
  // fetch failures carry the socket error as `cause`; a multi-address connect, as `cause.errors`.
  const cause = e.cause as { code?: string; errors?: { code?: string }[] } | undefined;
  const codes = cause?.errors?.map((x) => x.code) ?? [cause?.code];
  return codes.length > 0 && codes.every((code) => code === "ECONNREFUSED") ? "refused" : undefined;
}

/**
 * Client for the code-mode worker. The caller's bearer token is passed along unchanged; the
 * worker is the only thing that validates it.
 */
export class Worker {
  readonly #backend: Backend;
  readonly #timeoutMs: number;

  /** `timeoutMs` bounds each call as a whole, including any wait for a free worker. */
  constructor(backend: Backend, timeoutMs: number) {
    this.#backend = backend;
    this.#timeoutMs = timeoutMs;
  }

  /**
   * One call. Only a refused call is tried again, on another worker: submitted code must not run
   * twice, and anything else may have reached it.
   */
  async #call(path: `/${string}`, token: string, init: RequestInit = {}): Promise<WorkerReply> {
    const signal = AbortSignal.timeout(this.#timeoutMs);
    for (let attempt = 1; ; attempt++) {
      const lease = await this.#backend.acquire(signal);
      try {
        const res = await fetch(`${lease.url}${path}`, {
          ...init,
          headers: { ...init.headers, authorization: `Bearer ${token}` },
          signal,
          ...(lease.dispatcher && { dispatcher: lease.dispatcher }),
        });
        return { status: res.status, body: await res.text() };
      } catch (e) {
        const fault = faultOf(e);
        if (fault) lease.broken(fault);
        const retry = fault === "refused" && this.#backend.failover && attempt < MAX_ATTEMPTS && !signal.aborted;
        if (!retry) throw e;
      } finally {
        lease.release();
      }
    }
  }

  config(token: string): Promise<WorkerReply> {
    return this.#call("/code/config", token);
  }

  instructions(token: string): Promise<WorkerReply> {
    return this.#call("/code/instructions", token);
  }

  types(token: string): Promise<WorkerReply> {
    return this.#call("/code/types", token);
  }

  /** POSTs the module code as the request body, which is what /code expects. */
  exec(token: string, code: string): Promise<WorkerReply> {
    return this.#call("/code", token, {
      method: "POST",
      body: code,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
}
