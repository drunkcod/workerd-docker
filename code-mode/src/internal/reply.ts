import type { Context } from "hono";
import type { CodeModeError, CodeModeSuccess, Json } from "./protocol";

// The only two ways a /code route may answer with JSON. Their parameters are
// the agent-facing types (tools.ts). `CodeReply` is a branded Response that only
// `ok`/`fail` can produce, and it is the handlers' return type, so a handler
// that builds any other body (a stray `c.json({...})`) does not typecheck.
// (Hono's own `c.json` typing is avoided on purpose: its JSONParsed<...> type
// recurses without end on the recursive `Json` type.)
declare const codeReply: unique symbol;
export type CodeReply = Response & { readonly [codeReply]: CodeModeSuccess | CodeModeError };

export type ErrorStatus = 400 | 401 | 404 | 405 | 413 | 500 | 504;

function reply(
  c: Context,
  body: CodeModeSuccess | CodeModeError,
  status: 200 | ErrorStatus,
  headers: Record<string, string> = {},
): CodeReply {
  return c.newResponse(JSON.stringify(body), status, {
    "content-type": "application/json",
    ...headers,
  }) as CodeReply;
}

/**
 * 200 with a CodeModeSuccess body. A result that cannot be serialized (a
 * BigInt, a cycle) is the submission's fault, so it becomes a 400.
 */
export function ok(c: Context, result: Json): CodeReply {
  try {
    return reply(c, { result }, 200);
  } catch (e) {
    return fail(c, 400, {
      error: `result is not JSON-serializable: ${e instanceof Error ? e.message : String(e)}`,
    });
  }
}

/** An error status with a CodeModeError body. */
export function fail(
  c: Context,
  status: ErrorStatus,
  body: CodeModeError,
  headers?: Record<string, string>,
): CodeReply {
  return reply(c, body, status, headers);
}
