import sandboxMain from "./sandbox-main.js?raw";
import { CPU_LIMIT_MS, LIMITS } from "./limits";
import type { CodeModeError, Json } from "./protocol";

/**
 * What src/internal/sandbox-main.js returns over RPC. This is the trust boundary: the
 * value comes from submitted code and cannot be verified here, so the cast to
 * SandboxEntry in `runSubmission` is where we assert it is JSON (`undefined` is
 * allowed and becomes null).
 */
export type SandboxOutcome = { result?: Json } | CodeModeError;

interface SandboxEntry {
  run(): Promise<SandboxOutcome>;
}

/** The submission did not settle within the wall-clock limit. */
export class WallTimeout extends Error {
  constructor(ms: number) {
    super(`Execution exceeded the ${ms / 1000}s wall-clock limit`);
  }
}

/** Rejects with WallTimeout if `p` has not settled within `ms`. */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  const { promise: timeout, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new WallTimeout(ms)), ms);
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Runs `code` (an ES module exporting `run(tools)`) in its own isolate with
 * no network access and returns what the sandbox runner reports.
 *
 * Rejects with WallTimeout on timeout, or with the loader's error when the
 * module fails to load (see `loadFailure`). Errors thrown by the submission
 * itself come back as a CodeModeError in the outcome, not as a rejection.
 */
export async function runSubmission(
  loader: WorkerLoader,
  compatibilityDate: string,
  tools: unknown,
  code: string,
): Promise<SandboxOutcome> {
  // Submissions are one-offs, so `load` (no id, no caching) rather than `get`.
  const worker = loader.load({
    compatibilityDate,
    mainModule: "main.js",
    modules: {
      "main.js": { js: sandboxMain },
      "submission.js": { js: code },
    },
    env: { TOOLS: tools },
    globalOutbound: null, // no network access for submitted code
    limits: { cpuMs: CPU_LIMIT_MS },
  });
  const entry = worker.getEntrypoint() as unknown as SandboxEntry;
  return withTimeout(entry.run(), LIMITS.wallLimitMs);
}

/**
 * True when `err` came from loading the submission (a syntax error, a bad
 * import), as opposed to a fault in this service. Load errors name
 * `submission.js` or say the Worker failed to start.
 */
export function isLoadFailure(err: unknown): boolean {
  return /Failed to start Worker|submission\.js:\d+:\d+/.test(String(err));
}

/**
 * CodeModeError for a submission that failed to load (e.g. a syntax error),
 * which never reaches the sandbox runner. The host's own stack is deliberately
 * not returned; the message names `submission.js:line:col`, which we lift into
 * `details` like the runner does for errors thrown at run time.
 */
export function loadFailure(err: unknown): CodeModeError {
  const error = String(err);
  const name = /Uncaught (\w+):/.exec(error)?.[1];
  const at = /submission\.js:(\d+):(\d+)/.exec(error);
  const details: { [key: string]: Json } = {};
  if (name) details.name = name;
  if (at) {
    details.line = Number(at[1]);
    details.column = Number(at[2]);
  }
  return Object.keys(details).length > 0 ? { error, details } : { error };
}
