import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import agentTypes from "agent-types:tools";
import frameworkInstructions from "../CODE_MODE.md?raw";
import toolInstructions from "../TOOLS.md?raw";
import { requireJwt } from "./internal/auth";
import type { AppEnv } from "./internal/env";
import { entrypointFrom } from "./internal/entrypoint";
import { LIMITS } from "./internal/limits";
import { type CodeReply, fail, ok } from "./internal/reply";
import {
  isLoadFailure,
  loadFailure,
  runSubmission,
  WallTimeout,
} from "./internal/sandbox";
import { Tools } from "./tools";

/**
 * The RPC face of `Tools`: the capability handed to the sandbox as
 * `env.TOOLS`. Kept out of tools.ts so the agent-facing tools.d.ts never
 * pulls in `cloudflare:workers`. Adding a tool in tools.ts is all it takes.
 */
export class ToolsRpc extends entrypointFrom(Tools) {}

const instructions = `${frameworkInstructions.trimEnd()}\n\n${toolInstructions.trimEnd()}\n`;

const app = new Hono<AppEnv>();

// Open routes (no auth): "/" and "/healthz". Everything under /code requires a
// bearer JWT signed with the shared JWT_SECRET (HS256, `exp` required).
app.get("/", (c) => c.text("hello."));

// Liveness/readiness: if the process is wedged this stops answering, which is
// exactly what a probe should notice.
app.get("/healthz", (c) => c.text("ok."));

app.use("/code", requireJwt);
app.use("/code/*", requireJwt);

app.get("/code/types", (c) =>
  c.body(agentTypes, 200, { "content-type": "text/plain; charset=utf-8" }),
);

// The limits this service enforces, for callers that need them (see limits.ts).
app.get("/code/config", (c) => c.json(LIMITS));

app.get("/code/instructions", (c) =>
  c.body(instructions, 200, { "content-type": "text/markdown; charset=utf-8" }),
);

app.post(
  "/code",
  bodyLimit({
    maxSize: LIMITS.maxSubmissionBytes,
    onError: (c) =>
      fail(c, 413, { error: `submission exceeds ${LIMITS.maxSubmissionBytes} bytes` }),
  }),
  async (c): Promise<CodeReply> => {
    const code = await c.req.text();
    const { exports } = c.executionCtx as unknown as ExecutionContext;
    // The caller's identity reaches `Tools` as `ctx.props` (see tools.ts).
    const tools = exports.ToolsRpc({ props: c.get("claims") });
    try {
      const outcome = await runSubmission(c.env.LOADER, c.env.COMPAT_DATE, tools, code);
      // Thrown by the submission or a tool:
      if ("error" in outcome) return fail(c, 400, outcome);
      return ok(c, outcome.result ?? null);
    } catch (e) {
      if (e instanceof WallTimeout) return fail(c, 504, { error: e.message });
      // The submission failed to load (e.g. a syntax error): the caller's fault.
      if (isLoadFailure(e)) return fail(c, 400, loadFailure(e));
      // Anything else is ours; don't blame the submission.
      console.error("internal error running submission:", e);
      return fail(c, 500, { error: "internal error" });
    }
  },
);

// Every other method on /code (the route above only takes POST).
app.all("/code", (c) =>
  fail(
    c,
    405,
    {
      error:
        "POST the code of a module `export function run(tools) { ... }` as the request body " +
        "(tool types: GET /code/types, instructions: GET /code/instructions)",
    },
    { allow: "POST" },
  ),
);

// Keep every error and miss in the CodeModeError shape.
app.notFound((c) => fail(c, 404, { error: "not found" }));
app.onError((e, c) => {
  console.error("unhandled error:", e);
  return fail(c, 500, { error: "internal error" });
});

export default app;
