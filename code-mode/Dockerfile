# Code-mode service image, built on the workerd base image. Build context: this
# directory.
#
#   docker build -t drunkcod/code-mode:latest .
#
# The base is published as drunkcod/workerd (see ../build.sh). The pinned
# release below must match WORKERD_VERSION (`npm test` checks); override with
#   --build-arg WORKERD_VERSION=v...   or   --build-arg BASE_IMAGE=<image>
ARG WORKERD_VERSION=v1.20261129.1
ARG BASE_IMAGE=drunkcod/workerd:${WORKERD_VERSION}

# ---- build: typecheck, emit the agent types, bundle dist/worker.js ----
FROM node:24-trixie-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# ---- final: the workerd base plus the config and the single bundle ----
FROM ${BASE_IMAGE}
# worker.capnp embeds "dist/worker.js", so keep that relative path.
COPY --from=build /src/worker.capnp /worker/worker.capnp
COPY --from=build /src/dist/worker.js /worker/dist/worker.js
# The worker loader binding is experimental, so workerd needs the flag.
CMD [ "serve", "--experimental", "worker.capnp" ]
