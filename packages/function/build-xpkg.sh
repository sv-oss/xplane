#!/usr/bin/env bash
set -euo pipefail

# Build and push a multiplatform (arm64 + amd64) Crossplane xpkg.
#
# Usage: ./build-xpkg.sh [--no-push] [--no-latest] [TAG]
#   TAG defaults to "v<package version>"; --no-latest skips the latest alias.

PUSH=true
PUSH_LATEST=true
while [[ "${1:-}" == --* ]]; do
  case "$1" in
    --no-push) PUSH=false ;;
    --no-latest) PUSH_LATEST=false ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
  shift
done

if [[ $# -gt 1 ]]; then
  echo "Usage: $0 [--no-push] [--no-latest] [TAG]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REGISTRY="ghcr.io/sv-oss/function-xplane"
PLATFORMS=("linux/amd64" "linux/arm64")
BUILD_CONTEXT="${SCRIPT_DIR}/bundle"

if [[ -n "${1:-}" ]]; then
  TAG="${1}"
else
  TAG="v$(jq -r .version "${SCRIPT_DIR}/package.json")"
fi

TMPDIR=$(mktemp -d /tmp/xplane-build-XXXXXX)
trap 'rm -rf "${TMPDIR}"' EXIT

for PLATFORM in "${PLATFORMS[@]}"; do
  ARCH="${PLATFORM#*/}"
  echo "==> Building runtime image for ${PLATFORM}"

  TARBALL="${TMPDIR}/runtime-${ARCH}.tar"
  docker buildx build \
    --no-cache \
    --platform="${PLATFORM}" \
    --output="type=docker,dest=${TARBALL}" \
    -f "${SCRIPT_DIR}/Dockerfile" \
    "${BUILD_CONTEXT}"

  echo "==> Building xpkg for ${ARCH}"
  XPKG="${TMPDIR}/function-xplane-${ARCH}.xpkg"
  crossplane xpkg build \
    --package-root="${SCRIPT_DIR}" \
    --embed-runtime-image-tarball="${TARBALL}" \
    -o "${XPKG}"
done

if [[ "${PUSH}" == "true" ]]; then
  XPKG_FILES="$(echo "${TMPDIR}"/*.xpkg | tr ' ' ,)"

  echo "==> Pushing multiplatform xpkg: ${REGISTRY}:${TAG}"
  crossplane --verbose xpkg push --package-files "${XPKG_FILES}" "${REGISTRY}:${TAG}"

  if [[ "${PUSH_LATEST}" == "true" ]]; then
    echo "==> Pushing multiplatform xpkg: ${REGISTRY}:latest"
    crossplane --verbose xpkg push --package-files "${XPKG_FILES}" "${REGISTRY}:latest"
  fi

  echo "==> Done: ${REGISTRY}:${TAG}"
else
  echo "==> Built packages (push skipped):"
  ls -lh "${TMPDIR}"/*.xpkg
fi
