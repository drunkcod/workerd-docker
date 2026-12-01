# workerd-docker

A small, distroless [workerd](https://github.com/cloudflare/workerd) base image
(`drunkcod/workerd`), and `code-mode/`, a sample service built on it: agents
POST a JavaScript module to `/code`, it runs in an isolated sandbox with a typed
set of tools, and whatever it returns comes back in the response.

## Layout

| Path | What |
|---|---|
| `Dockerfile` | The base image: `debian:trixie-slim` builder, `distroless/base-debian13:nonroot` final. |
| `build.sh` | Builds (and with `PUSH=1` publishes) the base image for a workerd release. |
| `release.sh` | Companion to `build.sh`: finds a newer workerd release, builds it, tests code-mode on it, bumps `WORKERD_VERSION`, and publishes `<version>` + `latest`. |
| `code-mode/` | The code-mode server: a ready-to-fork service built on the base. See [`code-mode/README.md`](code-mode/README.md). |
| `frontdoor/` | A stateless MCP server in front of code-mode: OAuth-style token page, `get_instructions` / `get_types` / `exec` tools, request logging. See [`frontdoor/README.md`](frontdoor/README.md). |
| `combined/` | One image with both: the front door supervises N workerd children in-process. See "Combined image" in [`frontdoor/README.md`](frontdoor/README.md#combined-image). |
| `compose.yaml` | Runs the worker and the front door together (as two containers, or as one with `--profile combined`). |

## 1. Build or pull the base image

Published images live under `drunkcod/workerd` on Docker Hub (tags are workerd
release tags, e.g. `v1.20261106.1`, plus `latest`). To build your own:

```sh
./build.sh                        # the release pinned in code-mode/WORKERD_VERSION
./build.sh latest                 # newest upstream workerd release
./build.sh v1.20261104.1          # a specific release tag
PLATFORM=linux/amd64 ./build.sh   # default platform is linux/arm64
WORKERD_SHA256=<hex> ./build.sh   # verify the downloaded binary
IMAGE_NAMESPACE=me ./build.sh     # tag as me/workerd instead of drunkcod/workerd

PUSH=1 ./build.sh                 # multi-arch (amd64+arm64) build and push
```

`PUSH=1` needs `docker login` and buildx and publishes `<ns>/workerd:<tag>` and
`:latest`. It is the only step that sends anything out, so run it deliberately.

To adopt a new upstream release end to end, use `./release.sh` (`--check` only
reports; `DRY_RUN=1` does everything except publish). It restores the pinned
version if the build or tests fail, and leaves the file changes for you to commit.
The image is about 257 MB, almost all of it the workerd binary.

What the base gives you:

- Debian 13 distroless (`base-debian13:nonroot`): glibc and CA certs, no shell,
  runs as uid 65532. Nothing to `docker exec` into.
- `/workerd` as the `ENTRYPOINT` (exec form, so distroless is fine with it).
- `WORKDIR /worker` and `CMD ["serve", "worker.capnp"]`, i.e. it expects a
  config at `/worker/worker.capnp`.
- It contains **no worker**: you supply the config and code.

## 2. Use it as the base for your own workerd service

Your service needs a workerd config (`.capnp`) and whatever it embeds. Bundle
your JavaScript into a single file first: workerd cannot resolve npm imports.

```dockerfile
FROM drunkcod/workerd:latest

# The config, plus anything it embeds, at the paths the config uses.
COPY my.capnp /worker/my.capnp
COPY dist/worker.js /worker/dist/worker.js

# Add flags here if you need them (see --experimental below).
CMD [ "serve", "my.capnp" ]
```

Tips:

- Listen on `*:8080` in the config's `sockets` (not `localhost`), then publish
  or route that port.
- `embed "..."` paths in the `.capnp` are relative to the config file.
- Because there is no shell, keep `CMD` in exec (JSON array) form.
- The image runs as nonroot (65532). Files you `COPY` in are root-owned but
  world-readable, which is enough. Don't try to write under `/worker`.
- Experimental features (the worker loader, `unsafeEval`) need
  `--experimental` on the command line. It cannot go in the config.
- Pin a version (`drunkcod/workerd:v1.20261106.1`) for reproducible builds.

For a multi-stage build that also compiles your code, see
`code-mode/Dockerfile`.

## License

[MIT](LICENSE). The workerd binary in the base image is separately licensed by Cloudflare (Apache-2.0).
