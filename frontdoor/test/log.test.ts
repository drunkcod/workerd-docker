import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createLogger } from "../src/log.ts";

const capture = (level?: string) => {
  const lines: any[] = [];
  const log = createLogger({ level, stream: { write: (s: string) => void lines.push(JSON.parse(s)) } });
  return { log, lines };
};

describe("logger (pino)", () => {
  test("one JSON object per event: label level, ISO time, event name and fields", () => {
    const { log, lines } = capture();
    log("code_request", { sub: "me", bytes: 3 });
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, "info");
    assert.equal(lines[0].event, "code_request");
    assert.equal(lines[0].msg, "code_request");
    assert.equal(lines[0].sub, "me");
    assert.match(lines[0].time, /^\d{4}-\d\d-\d\dT/);
    assert.equal(lines[0].pid, undefined);
  });
  test("problems log at warn or error", () => {
    const { log, lines } = capture();
    log("worker_error", {});
    log("worker_unauthorized", {});
    log("code_rejected", {});
    log("oauth_authorize", { outcome: "granted" });
    log("oauth_authorize", { outcome: "denied" });
    log("oauth_token", { outcome: "invalid_grant" });
    assert.deepEqual(lines.map((l) => l.level), ["error", "warn", "warn", "info", "warn", "warn"]);
  });
  test("LOG_LEVEL filters", () => {
    const { log, lines } = capture("warn");
    log("mcp_request", {});
    log("code_rejected", {});
    assert.deepEqual(lines.map((l) => l.event), ["code_rejected"]);
  });
  test("token-like fields are redacted even if passed by mistake", () => {
    const { log, lines } = capture();
    log("oops", { token: "secret-jwt", authorization: "Bearer x", nested: { token: "t" } });
    assert.ok(!JSON.stringify(lines).includes("secret-jwt"));
    assert.ok(!JSON.stringify(lines).includes("Bearer x"));
    assert.equal(lines[0].token, "[redacted]");
  });
});
