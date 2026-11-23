# code-mode

A [workerd](https://github.com/cloudflare/workerd) service where agents POST a
JavaScript module to `/code`; it runs in an isolated sandbox with a typed set of
tools, and whatever it returns comes back in the response. Built on the
`drunkcod/workerd` base image (see the [root README](../README.md)).

Design rule: **code mode is the only tool entry point.** There are no per-tool
endpoints; agents call tools exclusively by POSTing a module to `/code`, even
for a single call (`export function run(tools) { return tools.add(40, 2); }`),
and are expected to shape the response in code. `CODE_MODE.md` plus `TOOLS.md` (served
together at `/code/instructions`) tell agents this; keep them in step when the
contract or the tools change.

`Dockerfile` builds the worker in a Node stage (typecheck, emit the
agent types, bundle) and copies just the config and `dist/worker.js` onto the
base:

```sh
docker build -t drunkcod/code-mode:latest .     # base: drunkcod/workerd:<pinned release>

export JWT_SECRET=$(openssl rand -hex 32)       # shared secret; see "Authentication"
docker run --rm -it --init --memory=128m -e JWT_SECRET -p 8080:8080 drunkcod/code-mode:latest

TOKEN=$(node scripts/mint-token.mjs me 3600)   # reads JWT_SECRET
curl localhost:8080/code -H "Authorization: Bearer $TOKEN" \
  -d 'export function run(tools) { return { theAnswer: tools.add(40, 2) }; }'
```

Day to day, without rebuilding the image, you can mount the directory and
run with a local build:

```sh
npm install && npm run build   # typecheck, emit the agent types, bundle dist/worker.js
npm run dev                    # rebuild-and-restart loop in the pinned workerd image
npm test                       # smoke test; starts its own container
```

Use `--init` for interactive runs: workerd is PID 1 and has no SIGINT handler, so
without it Ctrl+C is ignored (`docker stop`/SIGTERM works; so do Cloud Run and
Kubernetes).

Adding a tool: add a method to `Tools` in `src/tools.ts` (async, JSON in and out;
prefix helpers with `_`), add examples to `TOOLS.md` if useful, run
`npm run build && npm test`. The RPC wrapper and `/code/types` pick it up
automatically. Anything not exported from `tools.ts` or `internal/protocol.ts`
(or tagged with the internal JSDoc tag) stays out of the agent's type file.

## Reminders (read before deploying)

**Run with a concurrency of 1.** Submitted code runs on the same thread as the
rest of workerd. A synchronous `while (true) {}` blocks the whole process, and
`cpuMs` is *not* enforced by local workerd (tested). With concurrency 1 a bad
submission can only hurt its own request.

**Cap memory at 128 MB.** This mirrors Cloudflare's per-isolate limit, which is
a good yardstick for the kind of work code mode should do: orchestrate tool
calls and shape small results, not crunch big data. The cap has to be set on
the container because there is no per-sandbox memory knob:

- local: `docker run --memory=128m`
- Cloud Run: `--memory=128Mi`

The service idles at roughly 25 to 50 MiB. Going over the limit gets the
**whole container** OOM-killed, and a V8 `--max-old-space-size` flag doesn't
help (V8 aborts the process instead of throwing). Don't expect a graceful
error.

**Limits.** The service's limits live in `src/internal/limits.ts` and are published
at `GET /code/config` (same bearer token as the rest of `/code`), so other services
read them instead of keeping copies: `{"maxSubmissionBytes": 1048576, "wallLimitMs": 290000}`.
Bodies over `maxSubmissionBytes` get `413`.

**Timeouts.** The worker enforces a 290 s wall-clock cap (`wallLimitMs` in
`src/internal/limits.ts`) and answers `504`. That sits just under Cloud Run's
300 s default request timeout. This only covers awaiting (slow tools, timers),
not synchronous loops (see concurrency above). After a `504` the sandbox is not
cancelled and keeps running in the background until it finishes.

**Authentication.** Everything under `/code` (including `/code/types` and
`/code/instructions`) requires `Authorization: Bearer <jwt>`:

- HS256 only, signed with the shared secret in the `JWT_SECRET` env var. Other
  algorithms (including `none`) are rejected.
- The token must carry an `exp` claim at most 24 h away (`MAX_TOKEN_LIFETIME_S`
  in `src/internal/auth.ts`); expired tokens and `nbf`/`iat` in the future are
  rejected. `iss`/`aud` are not checked yet.
- The `sub` claim reaches the tools as `ctx.props.sub` (see `tools.ts`).
- Failures return `401` with `WWW-Authenticate: Bearer`.
- If `JWT_SECRET` is not set the service **fails closed**: `/code*` answers
  `500` and logs an error. It never serves unauthenticated.
- `/` and `/healthz` are open.
- `scripts/mint-token.mjs [subject] [ttl-seconds]` mints a token from
  `JWT_SECRET` for dev and testing. In production, mint tokens from whatever
  issues credentials to your agents. Rotating the secret invalidates every
  token, so keep token lifetimes short.
- The secret reaches the worker through a `fromEnvironment` binding in
  `worker.capnp`. Never bake it into the image.

**Health.** `GET /healthz` returns `200 ok`, unauthenticated. It does no work
on purpose: if the process is wedged (for example by a synchronous loop) it
stops answering, which is the signal a probe needs.

**Suggested Cloud Run settings:**

```sh
gcloud run deploy code-mode \
  --image <registry>/drunkcod/code-mode:latest --port 8080 \
  --concurrency=1 --memory=128Mi --timeout=300 \
  --set-secrets=JWT_SECRET=code-mode-jwt-secret:latest
```

Cloud Run can additionally require Google IAM (`--no-allow-unauthenticated`)
in front of the JWT check if all your callers can obtain Google ID tokens.
Without it the JWT is the only gate, so treat the secret accordingly.

**`--experimental` is required** by the worker loader binding. The code-mode
image already sets it in its `CMD`.

## Before this is really "ready to deploy"

- **Wire the health probe.** `/healthz` exists, but nothing calls it yet.
  Configure a Cloud Run startup and liveness probe against it (an HTTP GET
  probe with path `/healthz`, set in the service YAML or console) so an instance
  wedged by a sync loop is restarted instead of waiting out the request
  timeout. Probes hit the container directly, so they don't need a token.
- **Harden the auth if needed.** The shared secret is deliberately simple.
  Likely next steps: check `iss`/`aud`, per-agent claims (scopes passed to the
  tools via `props`), or moving to asymmetric keys with a JWKS.

## Other known gaps

- Submissions run through `LOADER.load(...)`: a fresh isolate per request, no
  id, no caching, which suits one-off generated code. If agents start
  resubmitting identical code often, `LOADER.get(id, ...)` keyed by a code
  hash would reuse the loaded isolate.
- The tools are mocks (`add`, `multiply`, `lookup`, `whoami`).

## Forking this

The server is meant to be forked and given your own tools, while still being
able to pull improvements from upstream. Everything that is yours lives in a
few places; the rest is framework and should be left alone so merges stay clean.

| You own (edit freely) | Why |
|---|---|
| `src/tools.ts` (+ any files it imports) | Your `Tools` class and the types it uses. The contract is in the file header. May import local files; the types its public signatures use are inlined into `/code/types`. |
| `TOOLS.md` | Tool-specific examples and tips, appended to the agent instructions. |
| `scripts/smoke.mjs` ("tools" section at the bottom) | Replace the sample-tool checks with yours. |
| `worker.capnp` + `src/internal/env.ts` | Only when your tools need bindings (KV, secrets, services). Add them in the marked spot. |
| `package.json` | Your tool dependencies and project name. |

Framework, so avoid editing it: `src/app.ts`, `src/internal/`, `CODE_MODE.md`,
`build.mjs`, `scripts/bundle-types.mjs`, `tsconfig*.json`, `Dockerfile`, `scripts/lib.mjs`, `scripts/dev.mjs`.
If you need a change there, it is probably worth sending upstream.

Pulling updates:

```sh
git remote add upstream <this repo>
git fetch upstream && git merge upstream/main
npm ci && npm run build && npm test
```

Expect conflicts only in the files you own, mostly `worker.capnp` and
`package.json`. `npm test` is the check that the framework contract still holds
after a merge.

Settings you may want to change in a fork:

- Image names: `IMAGE_NAMESPACE` (default `drunkcod`) is read by the scripts; the
  `docker build -t` line is yours to rename.
- workerd release: `WORKERD_VERSION` and the `ARG WORKERD_VERSION` in `Dockerfile`
  move together (`npm test` fails if they differ). The compat date in
  `worker.capnp` must not be newer than that release.
- Secrets: set `JWT_SECRET` at deploy time; never bake it into an image.

## Layout

| Path | What |
|---|---|
| `src/tools.ts` | The tools. The seam for a fork. |
| `src/app.ts` | The Hono app, `ToolsRpc` and the route table. Framework. |
| `src/internal/` | Auth, the sandbox runner, reply helpers, `protocol.ts` (`Run`, `Json`, `CodeModeSuccess`/`CodeModeError`), the RPC entrypoint factory. Framework. |
| `CODE_MODE.md`, `TOOLS.md` | Agent instructions (framework contract, then tool examples). Served at `/code/instructions`. |
| `worker.capnp` | The workerd config. |
| `scripts/` | `smoke.mjs` and `bundle-types.test.mjs` (`npm test`), `bundle-types.mjs` (joins the agent types), `dev.mjs` (`npm run dev`), `mint-token.mjs`, `lib.mjs`. |
| `dist/worker.js` | The single deployable bundle (generated). |
| `dist/*.d.ts` | Generated from `src/internal/protocol.ts` + `src/tools.ts` (and the local files they import) and joined into the agent-facing type text served at `/code/types`. |
