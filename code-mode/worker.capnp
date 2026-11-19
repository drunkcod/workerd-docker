using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
  ],
  sockets = [
    (name = "http", address = "*:8080", http = (), service = "main"),
  ]
);

# Single source for the compatibility date: used by this worker and passed to
# every sandbox (the COMPAT_DATE binding). Must not be newer than the workerd
# release in the base image.
const compatDate :Text = "2026-01-22";

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker", esModule = embed "dist/worker.js")
  ],
  bindings = [
    (name = "LOADER", workerLoader = (id = "code-mode")),
    # Shared secret for /code bearer JWTs, read from the JWT_SECRET env var.
    (name = "JWT_SECRET", fromEnvironment = "JWT_SECRET"),
    (name = "COMPAT_DATE", text = .compatDate),
    # Bindings your tools need (KV, secrets, service bindings...) go here, and
    # are typed in src/internal/env.ts.
  ],
  compatibilityDate = .compatDate,
);
