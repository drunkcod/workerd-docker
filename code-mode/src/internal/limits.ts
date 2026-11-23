import type { CodeModeConfig } from "./protocol";

// The service's limits, in one place. They are published at GET /code/config so
// that callers (such as the MCP front door) read them instead of keeping their
// own copies.
//
// Time limits are sized for Cloud Run (default request timeout: 300 s) and stay
// slightly under it so we answer before the platform cuts us off.
// `wallLimitMs` is enforced (tested): it cuts off slow awaits with a 504.
// `cpuLimitMs` is passed to the loader but local workerd does NOT enforce it:
// a synchronous `while (true) {}` blocks the whole process (tested). Memory
// has no per-sandbox knob either; cap it on the container (--memory=128m).
export const CPU_LIMIT_MS = 280_000;
export const LIMITS: CodeModeConfig = {
  maxSubmissionBytes: 1024 * 1024,
  wallLimitMs: 290_000,
};
