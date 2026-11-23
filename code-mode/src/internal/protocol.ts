// Framework side of the /code contract: the shapes of submissions and
// responses. Nothing here is specific to a particular set of tools, so a fork
// that swaps out tools.ts leaves this file alone.
//
// The agent-facing dist/tools.d.ts is generated from this file together with
// tools.ts (`npm run build:types`, TypeScript with `stripInternal`), so only
// exported declarations reach the agent. Keep this file free of
// runtime-specific imports.

/*!
 * Types for Code Mode submissions. Instructions: GET /code/instructions
 */

import type { Tools } from "../tools";

/** A JSON-serializable value. Anything else (functions, symbols, ...) is lost. */
export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };

/**
 * A submission is the code of ONE self-contained ES module that
 * exports a function named `run`:
 *
 *     export function run(tools) {
 *       return { theAnswer: tools.add(40, 2) };
 *     }
 *
 * It is POSTed to /code. Whatever `run` returns (after awaiting any promises,
 * including ones nested inside arrays and plain objects) comes back as
 * `{ "result": ... }`.
 */
export type Run = (
  tools: Tools,
) => Json | Promise<Json> | { [key: string]: Json | Promise<Json> };

/** Body of a successful /code response (HTTP 200). */
export interface CodeModeSuccess {
  result: Json;
}

/**
 * Body of every unsuccessful /code response: 400 (the submission threw, did
 * not parse, or lacks `run`), 401 (missing/invalid token), 405, 500 or 504
 * (wall-clock limit exceeded). `stack` is present for errors thrown by your
 * code, with frames pointing at `submission.js`.
 */
export interface CodeModeError {
  error: string;
  stack?: string;
  /**
   * Optional structured context about the failure. Currently may include
   * `name` (the error class, e.g. "TypeError") and, when the failure points
   * into your code, `line` and `column` within the module you submitted.
   */
  details?: Json;
}

/** Every response body the /code endpoint can produce. */
export type CodeModeResponse = CodeModeSuccess | CodeModeError;

/**
 * Body of `GET /code/config`: the service's limits, so callers need not hard-code
 * them. (Needs the same bearer token as the rest of /code.)
 */
export interface CodeModeConfig {
  /** Largest accepted submission, in bytes of the request body. Larger gets 413. */
  maxSubmissionBytes: number;
  /** A run that takes longer than this many milliseconds gets 504. */
  wallLimitMs: number;
}
