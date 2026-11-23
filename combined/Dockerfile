# Combined image: the MCP front door and the code-mode worker in one container. The front door
# is PID 1 and supervises N workerd children (WORKERS, default one per CPU), calling them over
# loopback. Build context: the REPOSITORY ROOT (it needs both frontdoor/ and code-mode/).
#
#   docker build -f combined/Dockerfile -t drunkcod/code-mode-combined:latest .
#
# The workerd binary is taken from the published base image (see ../build.sh); the pinned
# release must match code-mode/WORKERD_VERSION. Override with
#   --build-arg WORKERD_VERSION=v...   or   --build-arg WORKERD_IMAGE=<image>
ARG WORKERD_VERSION=v1.20261106.1
ARG WORKERD_IMAGE=drunkcod/workerd:${WORKERD_VERSION}

# ---- the workerd binary ----
FROM ${WORKERD_IMAGE} AS workerd

# ---- build the worker: typecheck, emit the agent types, bundle dist/worker.js ----
FROM node:26-trixie-slim AS worker-build
WORKDIR /src
COPY code-mode/package.json code-mode/package-lock.json ./
RUN npm ci
COPY code-mode/ .
RUN npm run build

# ---- build the front door: typecheck and bundle dist/combined.js ----
FROM node:26-trixie-slim AS frontdoor-build
WORKDIR /src
COPY frontdoor/package.json frontdoor/package-lock.json ./
RUN npm ci
COPY frontdoor/ .
RUN npm run build

# ---- final: distroless Node (Debian 13, like the workerd base, so the binary runs as is) ----
FROM gcr.io/distroless/nodejs26-debian13:nonroot
COPY --from=workerd /workerd /workerd
# worker.capnp embeds "dist/worker.js", so keep that relative path.
COPY --from=worker-build /src/worker.capnp /worker/worker.capnp
COPY --from=worker-build /src/dist/worker.js /worker/dist/worker.js
COPY --from=frontdoor-build /src/dist/combined.js /app/combined.js
WORKDIR /app
ENV NODE_ENV=production \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
EXPOSE 3000
# WORKERS (default: one per CPU), WORKER_CONCURRENCY (default 1), PORT (default 3000). The
# workerd children listen on loopback only and get a minimal environment: see
# frontdoor/README.md, "Combined image".
CMD [ "combined.js" ]
