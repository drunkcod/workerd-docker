import type { Config } from "./config.ts";

export interface WorkerReply {
  status: number;
  /** Response body as text, whatever its content type. */
  body: string;
}

/**
 * Client for the code-mode worker. The caller's bearer token is passed along
 * unchanged; the worker is the only thing that validates it.
 */
export class Worker {
  readonly #config: Config;

  constructor(config: Config) {
    this.#config = config;
  }

  private async call(path: string, token: string, init: RequestInit = {}): Promise<WorkerReply> {
    const res = await fetch(`${this.#config.workerUrl}${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(this.#config.workerTimeoutMs),
    });
    return { status: res.status, body: await res.text() };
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
