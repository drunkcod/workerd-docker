#!/bin/bash
# Builds the base image <namespace>/workerd for a workerd release tag.
# Usage: ./build.sh [workerd-release-tag]      (default: code-mode/WORKERD_VERSION)
#        ./build.sh latest                      (newest upstream release)
#   PLATFORM=linux/amd64 ./build.sh             (default: linux/arm64; local load)
#   PUSH=1 ./build.sh                           (multi-arch amd64+arm64, pushed)
#   IMAGE_NAMESPACE=me ./build.sh               (default: drunkcod)
#   WORKERD_SHA256=<hex of the .gz> ./build.sh  (verify the download)
# Pushing needs `docker login` and buildx; it publishes <ns>/workerd:<tag> and
# <ns>/workerd:latest, so only do it for a tag you want public.
set -euo pipefail
cd "$(dirname "$0")"

NS=${IMAGE_NAMESPACE:-drunkcod}
WORKERD_VERSION=${1:-$(tr -d '[:space:]' < code-mode/WORKERD_VERSION)}

if [ "$WORKERD_VERSION" = "latest" ]; then
    WORKERD_VERSION=$(curl -fs https://api.github.com/repos/cloudflare/workerd/releases/latest | jq -r .tag_name)
    echo "Using latest version: $WORKERD_VERSION"
    echo "(update code-mode/WORKERD_VERSION and its Dockerfile ARG to adopt it)"
fi

args=(
    --file Dockerfile
    -t "$NS/workerd:$WORKERD_VERSION" -t "$NS/workerd:latest"
    --build-arg WORKERD_VERSION="$WORKERD_VERSION"
    --build-arg WORKERD_SHA256="${WORKERD_SHA256:-}"
)

if [ -n "${PUSH:-}" ]; then
    docker buildx build "${args[@]}" --platform "${PLATFORM:-linux/amd64,linux/arm64}" --push .
else
    docker build "${args[@]}" --platform "${PLATFORM:-linux/arm64}" .
fi
