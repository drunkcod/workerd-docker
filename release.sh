#!/bin/bash
# Companion to build.sh: adopts the newest upstream workerd release end to end.
#   1. checks whether a newer workerd release than code-mode/WORKERD_VERSION exists
#   2. builds the base image locally for it (./build.sh)
#   3. runs the code-mode tests against that image
#   4. pins code-mode/WORKERD_VERSION (and its Dockerfile ARG) to the new release
#   5. publishes <ns>/workerd:<version> and :latest (PUSH=1 ./build.sh)
#
# Usage: ./release.sh              (full run)
#        ./release.sh --check      (only report whether an update is available)
#   DRY_RUN=1 ./release.sh         (do steps 1-4, skip the publish)
#   FORCE=1 ./release.sh           (run even if already on the newest release)
#   IMAGE_NAMESPACE=me ./release.sh
# Step 5 needs `docker login` and buildx. On any failure before it, the pinned
# version files are restored and nothing is pushed.
set -euo pipefail
cd "$(dirname "$0")"

VERSION_FILE=code-mode/WORKERD_VERSION
DOCKERFILE=code-mode/Dockerfile
export IMAGE_NAMESPACE=${IMAGE_NAMESPACE:-drunkcod}

current=$(tr -d '[:space:]' < "$VERSION_FILE")
latest=$(curl -fsS https://api.github.com/repos/cloudflare/workerd/releases/latest | jq -er .tag_name)
echo "pinned: $current"
echo "latest: $latest"

newest=$(printf '%s\n%s\n' "$current" "$latest" | sort -V | tail -n1)
if [ "$current" = "$latest" ] || [ "$newest" = "$current" ]; then
    if [ -z "${FORCE:-}" ]; then
        echo "Already on the newest workerd release."
        exit 0
    fi
fi
[ "${1:-}" = "--check" ] && { echo "Update available: $current -> $latest"; exit 10; }

# Restore the pins if anything below fails before we publish.
cp "$VERSION_FILE" "$VERSION_FILE.bak"; cp "$DOCKERFILE" "$DOCKERFILE.bak"
published=
restore() {
    if [ -z "$published" ] && [ -f "$VERSION_FILE.bak" ]; then
        mv "$VERSION_FILE.bak" "$VERSION_FILE"; mv "$DOCKERFILE.bak" "$DOCKERFILE"
        echo "Failed: restored pinned version $current." >&2
    fi
    rm -f "$VERSION_FILE.bak" "$DOCKERFILE.bak"
}
trap restore EXIT

echo "==> Building $IMAGE_NAMESPACE/workerd:$latest locally"
./build.sh "$latest"

echo "==> Pinning $latest and testing code-mode against it"
echo "$latest" > "$VERSION_FILE"
sed -i.sedbak -E "s/^ARG WORKERD_VERSION=.*/ARG WORKERD_VERSION=$latest/" "$DOCKERFILE"
rm -f "$DOCKERFILE.sedbak"
(cd code-mode && npm run build && npm test)

if [ -n "${DRY_RUN:-}" ]; then
    echo "DRY_RUN: tests passed, pinned $latest, not publishing."
    published=1   # keep the new pin
    exit 0
fi

echo "==> Publishing $IMAGE_NAMESPACE/workerd:$latest and :latest"
PUSH=1 ./build.sh "$latest"
published=1
echo "Done. Commit code-mode/WORKERD_VERSION and code-mode/Dockerfile."
