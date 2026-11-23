import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { configFromEnv } from "./config.ts";
import { stdoutLogger } from "./log.ts";

const config = configFromEnv();
const port = Number(process.env.PORT ?? 3000);
const app = createApp(config);

const server = serve({ fetch: app.fetch, port }, (info) => {
  stdoutLogger("listening", {
    port: info.port,
    worker: config.workerUrl,
    public_url: config.publicUrl ?? "(derived from requests)",
    log_code_max_chars: config.logCodeMaxChars,
  });
});

// Cloud Run and Kubernetes stop containers with SIGTERM; Ctrl+C is SIGINT.
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    stdoutLogger("shutdown", { signal: sig });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  });
}
