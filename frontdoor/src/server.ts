// Entry point of the front door alone: calls go to one worker at WORKER_URL (the two-container setup).
import { createApp } from "./app.ts";
import { configFromEnv } from "./config.ts";
import { stdoutLogger as log } from "./log.ts";
import { serveOptionsFromEnv, serveUntilStopped } from "./serve.ts";
import { StaticBackend, Worker } from "./worker.ts";

const config = configFromEnv();
const workerUrl = process.env.WORKER_URL || "http://localhost:8080";
const app = createApp(config, { worker: new Worker(new StaticBackend(workerUrl), config.workerTimeoutMs) });

serveUntilStopped(app, {
  ...serveOptionsFromEnv(),
  log,
  describe: {
    worker: workerUrl,
    public_url: config.publicUrl ?? "(derived from requests)",
    log_code_max_chars: config.logCodeMaxChars,
  },
});
