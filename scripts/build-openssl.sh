#!/bin/sh
# Build a static OpenSSL for the prebuilt binaries.
#
# Usage: scripts/build-openssl.sh <configure-target> <prefix> [extra Configure args...]
#   e.g. scripts/build-openssl.sh linux-x86_64 "$PWD/_openssl"
#
# The version and checksum come from scripts/openssl-version.sh. The compiler can be set with CC.
# If <prefix> already holds a build of the same version, nothing is done (so CI can cache it).
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
. "$SCRIPT_DIR/openssl-version.sh"

if [ $# -lt 2 ]; then
  echo "Usage: $0 <configure-target> <prefix> [extra Configure args...]" >&2
  exit 1
fi
TARGET=$1
PREFIX=$2
shift 2

STAMP="$PREFIX/.openssl-build"
STAMP_VALUE="$OPENSSL_VERSION $TARGET $* ${MACOSX_DEPLOYMENT_TARGET:-}"
if [ -f "$STAMP" ] && [ "$(cat "$STAMP")" = "$STAMP_VALUE" ]; then
  echo "OpenSSL $OPENSSL_VERSION ($TARGET) already built in $PREFIX"
  exit 0
fi

WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT

TARBALL="openssl-$OPENSSL_VERSION.tar.gz"
URL="https://github.com/openssl/openssl/releases/download/openssl-$OPENSSL_VERSION/$TARBALL"
echo "Downloading $URL"
if command -v curl >/dev/null 2>&1; then
  curl -fsSL --retry 3 -o "$WORK_DIR/$TARBALL" "$URL"
else
  wget -q -O "$WORK_DIR/$TARBALL" "$URL"
fi

if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL_SHA256=$(sha256sum "$WORK_DIR/$TARBALL" | cut -d ' ' -f 1)
else
  ACTUAL_SHA256=$(shasum -a 256 "$WORK_DIR/$TARBALL" | cut -d ' ' -f 1)
fi
if [ "$ACTUAL_SHA256" != "$OPENSSL_SHA256" ]; then
  echo "Checksum mismatch for $TARBALL: expected $OPENSSL_SHA256, got $ACTUAL_SHA256" >&2
  exit 1
fi

tar -xzf "$WORK_DIR/$TARBALL" -C "$WORK_DIR"
cd "$WORK_DIR/openssl-$OPENSSL_VERSION"

JOBS=$(nproc 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)

rm -rf "$PREFIX"
# OPENSSLDIR is compiled in and is where TLS clients (wss://) look for the system's CA certificates,
# so point it at /etc/ssl (Debian/Ubuntu, Alpine, macOS) rather than the build prefix. Don't
# auto-load the system's openssl.cnf from there: it is written for the system's own OpenSSL.
perl ./Configure "$TARGET" no-shared no-tests no-docs no-autoload-config \
  --prefix="$PREFIX" --openssldir=/etc/ssl --libdir=lib "$@"
make -j"$JOBS" build_libs
make install_dev

echo "$STAMP_VALUE" > "$STAMP"
echo "OpenSSL $OPENSSL_VERSION ($TARGET) installed in $PREFIX"
