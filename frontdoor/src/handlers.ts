// What the MCP tools do. mcp.ts only registers them (names, descriptions, schemas)
// and hands each call to a method here, so the behaviour reads without the protocol
// wiring around it. One instance serves one request.
import { createHash, randomUUID } from "node:crypto";
import type { Config } from "./config.ts";
import type { WorkerLimits } from "./limits.ts";
import { type Logger, unverifiedSub } from "./log.ts";
import type { Worker, WorkerReply } from "./worker.ts";

export interface CallerInfo { ip: string | undefined; userAgent: string | undefined }

/**
 * What one request hands the handlers. `state.authFailed` is set when the worker
 * rejects the token, so the endpoint can answer HTTP 401 instead of a tool result.
 */
export interface RequestScope {
  token: string;
  state: { authFailed: boolean };
  caller: CallerInfo;
  limits: WorkerLimits | undefined;
}

export interface HandlerDeps {
  config: Config;
  worker: Worker;
  log: Logger;
}

/** Tool results in MCP shape. */
export const text = (body: string, isError = false) => ({
  content: [{ type: "text" as const, text: body }],
  ...(isError ? { isError: true } : {}),
});

/** A worker call's outcome: its reply, or (when it could not be reached) a ready tool error. */
interface WorkerOutcome {
  reply: WorkerReply | undefined;
  failure: ReturnType<typeof text> | undefined;
}

export class ToolHandlers {
  readonly #deps: HandlerDeps;
  readonly #scope: RequestScope;
  readonly #sub: string | undefined;

  constructor(deps: HandlerDeps, scope: RequestScope) {
    this.#deps = deps;
    this.#scope = scope;
    this.#sub = unverifiedSub(scope.token);
  }

  /** The worker's instructions for writing modules (markdown, or the error text when `isError`). */
  async instructionsText(): Promise<{ text: string; isError: boolean }> {
    const { reply, failure } = await this.#viaWorker("instructions", (w, t) => w.instructions(t));
    if (failure) return { text: failure.content[0].text, isError: true };
    return { text: reply!.body, isError: reply!.status !== 200 };
  }

  /** The TypeScript declarations for `tools` and the response shapes. */
  async getTypes() {
    return this.#reply(await this.#viaWorker("types", (w, t) => w.types(t)));
  }

  /** Logs the submission, refuses one over the worker's limit, otherwise runs it on the worker. */
  async exec({ code }: { code: string }) {
    const { config, log } = this.#deps;
    const { caller, limits } = this.#scope;
    const sub = this.#sub;
    const requestId = randomUUID();
    const bytes = Buffer.byteLength(code);
    const max = config.logCodeMaxChars;
    log("code_request", {
      requestId,
      sub, // from the token, unverified; see code_response for the worker's verdict
      ip: caller.ip,
      ua: caller.userAgent,
      bytes,
      sha256: createHash("sha256").update(code).digest("hex"),
      ...(max > 0 ? { code: code.slice(0, max), truncated: code.length > max } : {}),
    });

    if (limits && bytes > limits.maxSubmissionBytes) {
      // Same verdict the worker would give (413), without sending the payload.
      log("code_rejected", { requestId, sub, reason: "too_large", bytes, maxSubmissionBytes: limits.maxSubmissionBytes });
      return text(
        `Submission is ${bytes} bytes; the worker accepts at most ${limits.maxSubmissionBytes}. Make the module smaller.`,
        true,
      );
    }

    const started = Date.now();
    const outcome = await this.#viaWorker("exec", (w, t) => w.exec(t, code));
    log("code_response", {
      requestId,
      sub,
      status: outcome.reply?.status ?? null,
      ok: outcome.reply?.status === 200,
      ms: Date.now() - started,
      bytes: outcome.reply?.body.length,
    });
    return this.#reply(outcome);
  }

  /** Runs a worker call, turning failures into tool errors and noting a rejected token. */
  async #viaWorker(what: string, call: (worker: Worker, token: string) => Promise<WorkerReply>): Promise<WorkerOutcome> {
    const { worker, log } = this.#deps;
    const { token, state } = this.#scope;
    try {
      const reply = await call(worker, token);
      if (reply.status === 401) {
        state.authFailed = true;
        log("worker_unauthorized", { what, sub: this.#sub });
      }
      return { reply, failure: undefined };
    } catch (e) {
      log("worker_error", { what, sub: this.#sub, error: String(e) });
      return { reply: undefined, failure: text(`The code-mode worker could not be reached: ${e}`, true) };
    }
  }

  /** The tool result for a worker call: its body, as an error unless it answered 200. */
  #reply({ reply, failure }: WorkerOutcome) {
    return failure ?? text(reply!.body, reply!.status !== 200);
  }
}
