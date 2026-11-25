// Structured JSON logs on stdout via pino, which is what Cloud Run, Docker and most
// collectors ingest. Call sites use the small `Logger` seam below (an event name plus
// fields), so tests can capture events and nothing else depends on pino.
// Never pass a bearer token or an authorization code here.
import { type DestinationStream, pino } from "pino";

export type Logger = (event: string, fields?: Record<string, unknown>) => void;

/** Events that are not plain information. Everything else logs at info. */
const ERROR_EVENTS = new Set(["error", "mcp_error", "worker_error"]);
const WARN_EVENTS = new Set(["worker_unauthorized", "code_rejected", "workerd_exit", "workerd_recycle"]);

/** The level an event is logged at, so `LOG_LEVEL=warn` keeps just the problems. */
function levelOf(event: string, fields: Record<string, unknown>): "error" | "warn" | "info" {
  if (ERROR_EVENTS.has(event)) return "error";
  if (WARN_EVENTS.has(event)) return "warn";
  if (event === "oauth_authorize" && fields.outcome !== "granted") return "warn";
  if (event === "oauth_token" && fields.outcome !== "issued") return "warn";
  return "info";
}

export interface LoggerOptions {
  /** pino level: trace, debug, info, warn, error, fatal or silent. Default info. */
  level?: string | undefined;
  /** Where lines go. Default stdout. */
  stream?: DestinationStream;
}

/** Fields that must never reach a log line, in case a caller passes one by mistake. */
const REDACT = ["token", "access_token", "authorization", "authorization_code", "code_verifier", "*.token", "*.authorization"];

export function createLogger({ level = "info", stream }: LoggerOptions = {}): Logger {
  const base = pino(
    {
      level,
      base: null, // no pid/hostname noise; the platform knows which container this is
      timestamp: pino.stdTimeFunctions.isoTime,
      // Level as a label ("info", "warn") rather than pino's numbers.
      formatters: { level: (label) => ({ level: label }) },
      redact: { paths: REDACT, censor: "[redacted]" },
    },
    stream,
  );
  return (event, fields = {}) => {
    base[levelOf(event, fields)]({ event, ...fields }, event);
  };
}

export const stdoutLogger: Logger = createLogger({ level: process.env.LOG_LEVEL });

/**
 * The `sub` claim of a JWT, read WITHOUT verifying the signature. Only for
 * labelling log lines: the worker is what actually verifies the token, and its
 * verdict is logged next to this.
 */
export function unverifiedSub(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload.sub === "string" ? payload.sub.slice(0, 200) : undefined;
  } catch {
    return undefined;
  }
}

/** Seconds until a JWT's `exp` (unverified), or undefined if it has none. */
export function unverifiedTtl(token: string, nowMs: number): number | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? Math.floor(payload.exp - nowMs / 1000) : undefined;
  } catch {
    return undefined;
  }
}
