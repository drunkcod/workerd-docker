// Static entry module for every code-mode sandbox. The submission is loaded
// as ./submission.js and must `export function run(tools) { ... }`.
// The host calls `run()` on this module's default export over RPC.
import { WorkerEntrypoint } from "cloudflare:workers";
import * as submission from "./submission.js";

async function resolveDeep(v) {
  if (v && typeof v.then === "function") return resolveDeep(await v);
  if (Array.isArray(v)) return Promise.all(v.map(resolveDeep));
  if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const entries = await Promise.all(
      Object.entries(v).map(async ([k, x]) => [k, await resolveDeep(x)]),
    );
    return Object.fromEntries(entries);
  }
  return v;
}

// Builds the CodeModeError (see protocol.ts) for anything the submission threw.
// The host forwards this object unchanged, so every field must be the right
// type here, whatever was thrown (`throw "x"`, `throw { stack: {} }`, ...).
function toError(e) {
  const out = { error: String(e) };
  const stack = e && e.stack;
  if (typeof stack === "string") out.stack = stack;
  const details = {};
  if (e && typeof e.name === "string") details.name = e.name;
  const at = /submission\.js:(\d+):(\d+)/.exec(typeof stack === "string" ? stack : "");
  if (at) {
    details.line = Number(at[1]);
    details.column = Number(at[2]);
  }
  if (Object.keys(details).length > 0) out.details = details;
  return out;
}

// Errors are returned as data rather than thrown: an error thrown across RPC is
// rebuilt on the caller's side with the caller's stack, which would lose the
// submission.js line numbers the agent needs.
export default class extends WorkerEntrypoint {
  async run() {
    try {
      if (typeof submission.run !== "function") {
        throw new TypeError(
          "submission must export a function: `export function run(tools) { ... }`",
        );
      }
      return { result: await resolveDeep(submission.run(this.env.TOOLS)) };
    } catch (e) {
      return toError(e);
    }
  }
}
