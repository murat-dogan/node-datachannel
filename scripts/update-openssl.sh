#!/bin/sh
# Bump scripts/openssl-version.sh to the latest release of the OpenSSL branch it tracks (e.g. 3.5.x).
#
# Usage: scripts/update-openssl.sh
# Prints the new version, or nothing if already up to date. In GitHub Actions it also sets the
# `version` step output.
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
VERSION_FILE="$SCRIPT_DIR/openssl-version.sh"
. "$VERSION_FILE"

BRANCH=$(echo "$OPENSSL_VERSION" | cut -d . -f 1-2)
LATEST=$(git ls-remote --tags --refs https://github.com/openssl/openssl "refs/tags/openssl-$BRANCH.*" |
  sed 's|.*refs/tags/openssl-||' |
  grep -E '^[0-9]+\.[0-9]+\.[0-9]+$' |
  sort -V |
  tail -n 1)

if [ -z "$LATEST" ]; then
  echo "No OpenSSL $BRANCH.x release found" >&2
  exit 1
fi
if [ "$LATEST" = "$OPENSSL_VERSION" ]; then
  echo "OpenSSL $OPENSSL_VERSION is up to date" >&2
  exit 0
fi
# Never go backwards (e.g. if a tag is removed upstream)
if [ "$(printf '%s\n%s\n' "$OPENSSL_VERSION" "$LATEST" | sort -V | tail -n 1)" != "$LATEST" ]; then
  echo "Latest tag $LATEST is older than $OPENSSL_VERSION" >&2
  exit 1
fi

WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT

BASE_URL="https://github.com/openssl/openssl/releases/download/openssl-$LATEST"
TARBALL="openssl-$LATEST.tar.gz"
curl -fsSL --retry 3 -o "$WORK_DIR/$TARBALL" "$BASE_URL/$TARBALL"
SHA256=$(sha256sum "$WORK_DIR/$TARBALL" | cut -d ' ' -f 1)

# Cross-check against the checksum published with the release
PUBLISHED_SHA256=$(curl -fsSL --retry 3 "$BASE_URL/$TARBALL.sha256" | cut -d ' ' -f 1)
if [ "$SHA256" != "$PUBLISHED_SHA256" ]; then
  echo "Checksum mismatch for $TARBALL: computed $SHA256, published $PUBLISHED_SHA256" >&2
  exit 1
fi

sed -i \
  -e "s/^OPENSSL_VERSION=.*/OPENSSL_VERSION=$LATEST/" \
  -e "s/^OPENSSL_SHA256=.*/OPENSSL_SHA256=$SHA256/" \
  "$VERSION_FILE"

echo "$LATEST"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "version=$LATEST" >> "$GITHUB_OUTPUT"
fi
