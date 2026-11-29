# frontdoor

A stateless MCP server (Node.js 26, [Hono](https://hono.dev), the official
[MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) v2,
`@modelcontextprotocol/server`) that sits in front of a code-mode worker. It adds two things the worker does not have:
a way for MCP clients to authenticate, and an MCP face for the worker's endpoints.

```
MCP client ──► frontdoor ──► code-mode worker
 (bearer)      /mcp            /code, /code/types, /code/instructions
               /authorize      (validates the bearer; the front door never does)
```

## What it exposes

| MCP tool | Worker endpoint |
|---|---|
| `get_types` | `GET /code/types` |
| `exec` `{ code }` | `POST /code` (the code as the body) |

| MCP skill | Worker endpoint |
|---|---|
| `code-mode` (`skill://code-mode/SKILL.md`) | `GET /code/instructions`, with `name`/`description` frontmatter added |

The instructions are a [skill](https://github.com/modelcontextprotocol/ext-skills) (the SDK's
`io.modelcontextprotocol/skills` extension) rather than a tool: `skills/list` advertises
it and `resources/read` returns the worker's markdown, fetched per read with the caller's
token. Clients that do not speak the skills extension can still read it as the resource
`skill://code-mode/SKILL.md`; the server's `instructions` string points there.

The caller's bearer token is passed to the worker on every call. The worker is the
only thing that validates it. A worker `401` becomes an HTTP `401` on `/mcp`, so the
client re-authenticates; other worker errors (including a `400` from the submitted
code) come back as MCP tool errors (`isError`) carrying the worker's JSON body.

**Limits come from the worker.** The front door keeps no payload limit of its own: it
reads `GET /code/config` (`maxSubmissionBytes`, `wallLimitMs`) and caches it for 60 s.
`exec` refuses a module over `maxSubmissionBytes` with a tool error instead of
sending it, and the largest `/mcp` request body it reads is derived from the same
number (worst-case JSON escaping, 6x, plus 64 KiB for the envelope). If the worker's
limits cannot be fetched, it reuses the last ones it saw, or else reads up to an 8 MiB
fallback and lets the worker decide.

The service is **stateless**: no sessions, no store. `/mcp` takes `POST` only (`GET`
and `DELETE` answer `405`), and each request builds its own server instance.

It speaks MCP **2026-07-28** (no handshake; the protocol version rides in each request)
and, through the SDK's default `legacy: 'stateless'` mode, 2025-era clients too, which
get a single SSE event per reply. `subscriptions/listen` is refused (`400`), since a
stateless server has nothing to push. Replies are buffered before they are sent so a
token the worker rejects can still become an HTTP `401`.

## Authentication

Two ways in, both ending in the same bearer token:

1. **Static header.** Send `Authorization: Bearer <token>` with every request.
   Mint the token as for the worker (`code-mode/scripts/mint-token.mjs`).
2. **OAuth, with a paste-your-token page.** Clients that follow the MCP
   authorization spec need only the `/mcp` URL: a missing token returns `401` with
   a `WWW-Authenticate` pointing at `/.well-known/oauth-protected-resource/mcp`,
   the client registers itself (`POST /register`) and opens `/authorize`. That page
   asks you to paste a minted token, checks it against the worker, and sends the
   client a one-minute authorization code. The client exchanges it at `/token`
   (PKCE `S256` required) and receives **the same minted token** as its access
   token. No refresh tokens: when the token expires the client sends you back to
   the page.

Statelessness comes from sealing: client ids, authorization codes and the form's
context are AES-256-GCM sealed strings (key derived from `FRONTDOOR_SECRET`), so any
instance can open what another issued.

What to know about that design:

- **The page is a phishing target.** Registration is open and the client name is
  self-declared, so anyone can send you a link to `/authorize`. The page therefore
  shows where you will be redirected and tells you to continue only if you started
  the connection. Keep tokens short-lived (the worker caps them at 24 h).
- **Codes are single-purpose, not single-use.** Without a store a code cannot be
  marked used; it is valid for 60 s and useless without the client's PKCE verifier.
- **No rate limiting.** Put it behind a platform that provides it.
- **Serve it over HTTPS** and set `PUBLIC_URL`; the token travels in the page form.

## Logging

One JSON object per line on stdout, written by [pino](https://getpino.io): `level` (a label),
ISO `time`, `event` (also repeated as `msg`) and the event's fields. Problems log at `warn`
(`worker_unauthorized`, `code_rejected`, refused OAuth steps) or `error` (`worker_error`,
`mcp_error`, `error`); everything else is `info`. `token`, `authorization` and `code` fields
are redacted if one is ever passed by mistake. Events:

| Event | When | Notable fields |
|---|---|---|
| `code_request` | an `exec` call arrives | `requestId`, `sub`, `ip`, `ua`, `bytes`, `sha256`, `code`, `truncated` |
| `code_response` | the worker answered | `requestId`, `status`, `ok`, `ms`, `bytes` |
| `code_rejected` | `exec` was refused for size, so it never reached the worker | `requestId`, `sub`, `bytes`, `maxSubmissionBytes` |
| `mcp_request` | every `/mcp` POST | `sub`, `ip`, `methods`, `tools` |
| `oauth_register`, `oauth_authorize`, `oauth_token` | the auth flow | `outcome`, `sub`, `client_name` |
| `worker_unauthorized`, `worker_error` | the worker rejected the token or was unreachable | `what`, `sub` |

`code_request` is logged *before* the call is forwarded, so rejected and failed
submissions are recorded too; pair it with `code_response` by `requestId`.
`LOG_CODE_MAX_CHARS` caps how much code is logged (default 16384; `0` logs size and
hash only). `sub` comes from the token **without verifying it**; the worker's verdict
is in `code_response.status`. Bearer tokens and authorization codes are never logged.
Code can contain sensitive data: treat the logs accordingly.

## Configuration

| Variable | Default | |
|---|---|---|
| `WORKER_URL` | `http://localhost:8080` | Base URL of the code-mode worker. |
| `PUBLIC_URL` | derived from the request | This service's public base URL (OAuth issuer). **Set it in production.** |
| `FRONTDOOR_SECRET` | random per start | Seals codes and client ids. **Set it** (16+ chars, shared by all instances) or registrations die with each restart. |
| `PORT` | `3000` | |
| `LOG_CODE_MAX_CHARS` | `16384` | See Logging. |
| `LOG_LEVEL` | `info` | pino level: `trace` … `error`, or `silent`. |
| `WORKER_TIMEOUT_MS` | `300000` | Abort a worker call after this long, including any wait for a free worker. |
| `SHUTDOWN_TIMEOUT_MS` | `10000` | On SIGTERM, how long in-flight calls may finish before the process exits. |
| `TRUST_PROXY` | off | `1` takes the logged client IP from `X-Forwarded-For`. Only behind a proxy you control. |

## Running

```sh
npm install
npm run dev        # node --watch, TypeScript run directly (Node 26)
npm test           # unit tests against an in-process mock worker
npm run build      # typecheck + bundle to dist/server.js and dist/combined.js
npm start
```

With both services in Docker, from the repo root (see `compose.yaml`):

```sh
export JWT_SECRET=$(openssl rand -hex 32) FRONTDOOR_SECRET=$(openssl rand -hex 32)
docker compose up --build
TOKEN=$(JWT_SECRET=$JWT_SECRET node code-mode/scripts/mint-token.mjs me 3600)
claude mcp add --transport http code-mode http://localhost:3000/mcp \
  --header "Authorization: Bearer $TOKEN"        # or omit the header to use the OAuth page
```

## Combined image

`combined/Dockerfile` (build context: the repo root) puts the front door and the worker in
**one container**. The front door is PID 1 (`dist/combined.js`) and starts `WORKERS` workerd
children itself, so the whole path is `MCP client → this process → loopback → workerd`, with no
network hop between containers. Scale up with `WORKERS`, out with more containers (the front door
is stateless, so replicas only need the same `FRONTDOOR_SECRET`).

```sh
docker build -f combined/Dockerfile -t drunkcod/code-mode-combined:latest .
docker run --rm --init --memory=640m -e JWT_SECRET -e FRONTDOOR_SECRET -e WORKERS=4 -p 3000:3000 \
  drunkcod/code-mode-combined:latest
# or: docker compose --profile combined up --build combined     (MCP on :3001)
```

How it works:

- **Sockets and readiness.** Each child runs `workerd serve --experimental --socket-addr=http=<address>
  --control-fd=3 worker.capnp`, and workerd reports that it listens as one JSON line on fd 3
  (`{"event":"listen","socket":"http","port":N}`). That line is the readiness signal: a child takes
  traffic only after it. On Linux (so in the image) `<address>` is an **abstract unix socket**,
  `unix-abstract:workerd-<pid>-<random>-<child>-<start>`: the children take no ports, leave nothing on
  the filesystem, and skip the TCP stack. Elsewhere, or with `WORKERD_TRANSPORT=tcp`, it is
  `127.0.0.1:0`, a free loopback port that the control line names. Either way nothing is exposed
  outside the container, as long as it has its own network namespace: under `--network host`, the
  host's processes can reach the abstract sockets just as they could reach loopback ports.
- **Routing.** The front door is a distributor: a child is available when it is healthy and has
  finished its last call, and takes one call at a time. A call goes to the child that has been idle
  longest; if none is idle it is held here (counted against `WORKER_TIMEOUT_MS`), oldest first, and
  handed to the first child that becomes available, whether it just finished a call or just came up.
  Nothing is ever queued behind a busy child. This is code-mode's own rule: submitted code shares
  workerd's thread, so a busy loop only hurts its own request.
- **Failures.** A child that dies is restarted with backoff (250 ms doubling to 10 s; a child that
  stays up 10 s starts over). A child that does not answer within `WORKER_TIMEOUT_MS` is killed and
  replaced, since it is probably stuck in a loop. A refused connection (the child died between
  being picked and being called) is retried on another child; **nothing else is**, because
  submitted code must not run twice. If a child fails to become ready five times in a row (bad
  config, missing binary) the process exits non-zero instead of looping silently.
- **Health.** The front door listens at once; `/healthz` answers `503` while no child is ready,
  and calls that arrive before then wait for one (within `WORKER_TIMEOUT_MS`).
- **Shutdown.** On SIGTERM the front door stops accepting, waits up to `SHUTDOWN_TIMEOUT_MS` for
  in-flight calls, then SIGTERMs the children (SIGKILL after 2 s).
- **Logs.** The children's stdout/stderr become `workerd_log` events (with the child's index);
  `workerd_start`, `workerd_ready`, `workerd_exit` and `workerd_recycle` track their life.

**What workerd can see.** Children get a minimal environment, not the parent's: only `JWT_SECRET`,
`SSL_CERT_FILE` and `SSL_CERT_DIR`, plus names listed in `WORKERD_ENV` (for bindings your tools
read with `fromEnvironment`). `FRONTDOOR_SECRET` is not among them. This is **less isolation than two
containers**, though: the processes share a uid, so a workerd that is compromised could still read
the front door's environment from `/proc/1/environ`. If that matters, keep the two-container setup
(secrets in separate containers) or run the children as another uid.

**Memory.** Budget about 128 MiB per worker (see the code-mode README: going over OOM-kills the
whole container, not one child) plus the front door's own ~60 MiB: `--memory=640m` for 4 workers.

| Variable | Default | |
|---|---|---|
| `WORKERS` | one per CPU | Number of workerd children. |
| `WORKERD_ENV` | none | Comma-separated extra variable names to pass to workerd. |
| `WORKERD_BIN` | `/workerd` | The workerd binary. |
| `WORKERD_CONFIG` | `/worker/worker.capnp` | Its config; also the children's working directory. |
| `WORKERD_SOCKET` | `http` | Name of the listening socket in that config. |
| `WORKERD_TRANSPORT` | `unix-abstract` on Linux, else `tcp` | How the front door reaches the children. |

`WORKER_URL` is ignored in this mode; everything else in Configuration applies. To run it
without Docker, point `WORKERD_BIN` and `WORKERD_CONFIG` at a local workerd (the npm `workerd`
package works) and run `node dist/combined.js`.

## Layout

| Path | What |
|---|---|
| `src/app.ts` | Routes and CORS. |
| `src/mcp.ts` | The MCP endpoint: tool registration (names, descriptions, schemas), body cap, auth and limits checks. |
| `src/handlers.ts` | What the tools do: `get_types`, `exec` (and the instructions text behind the `code-mode` skill) (code logging, limit check, worker calls). |
| `src/oauth.ts`, `src/pages.ts` | Discovery, registration, the authorize page, the token endpoint. |
| `src/seal.ts` | Sealed (encrypted, expiring) values that make it stateless. |
| `src/worker.ts`, `src/limits.ts` | Client for the worker (over a fixed URL or a pool), and the cached read of its limits. |
| `src/pool.ts`, `src/pool-config.ts`, `src/combined.ts` | The combined image: the workerd child pool, its settings from the environment, and the entry point. |
| `src/log.ts`, `src/config.ts`, `src/serve.ts`, `src/server.ts` | Logging, environment, serving and shutdown, entry point of the front door alone. |
| `test/` | Tests; `helpers.ts` has the mock worker, `fake-workerd.mjs` stands in for workerd in the pool tests. |

It does not depend on the worker's tools: forks that replace `code-mode/src/tools.ts`
need no change here.
