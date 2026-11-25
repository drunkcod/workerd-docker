// Entry point of the combined image: this process is the front door and the supervisor of the
// workerd children it calls. See ../README.md ("Combined image").
import { createApp } from "./app.ts";
import { configFromEnv } from "./config.ts";
import { stdoutLogger as log } from "./log.ts";
import { poolSpecFromEnv } from "./pool-config.ts";
import { WorkerPool } from "./pool.ts";
import { serveOptionsFromEnv, serveUntilStopped } from "./serve.ts";
import { Worker } from "./worker.ts";

const config = configFromEnv();
const spec = poolSpecFromEnv();
if (!spec.env.JWT_SECRET) log("config", { msg: "JWT_SECRET is not set: workerd will reject every token" });

const pool = new WorkerPool({
  ...spec,
  log,
  onFatal: (error) => {
    log("error", { error: error.message });
    stop("workers cannot start", 1);
  },
});
// Never leave workerd running if this process goes down some other way.
process.on("exit", () => pool.killAll());

const app = createApp(config, {
  worker: new Worker(pool, config.workerTimeoutMs),
  // /healthz fails while no worker can take a call, so a platform routes nothing here until then.
  ready: () => pool.ready > 0,
});
const stop = serveUntilStopped(app, {
  ...serveOptionsFromEnv(),
  log,
  describe: { public_url: config.publicUrl ?? "(derived from requests)" },
  cleanup: () => pool.stop(),
});

log("starting", { ...spec, env: Object.keys(spec.env) }); // names only: the values are secrets
void pool.start(); // a failure to ever become ready ends in onFatal
