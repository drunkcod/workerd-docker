# Front door image. Build context: this directory.
#
#   docker build -t drunkcod/code-mode-frontdoor:latest .
#
# The server is bundled into one file, so the runtime image needs no node_modules.

# ---- build: typecheck and bundle dist/server.js ----
FROM node:26-trixie-slim AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build

# ---- final: distroless Node, nonroot ----
FROM gcr.io/distroless/nodejs26-debian13:nonroot
WORKDIR /app
COPY --from=build /src/dist/server.js /app/server.js
ENV NODE_ENV=production
EXPOSE 3000
# PORT (default 3000) is honoured; Cloud Run sets it.
CMD [ "server.js" ]
