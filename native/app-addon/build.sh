#!/bin/bash
# Build the activation addon (native/app-addon/activation.m, docs/electron-app.md §7.4) for arm64 and x86_64
# (macOS 13+) and sign each with CODESIGN_IDENTITY (ad hoc by default):
#
#   native/app-addon/bin/activation-arm64.node
#   native/app-addon/bin/activation-x86_64.node
#
# Node-API is ABI-stable, so there is no node-gyp: clang against node_modules/node-api-headers, a bundle whose
# napi_* symbols resolve in the host process (Electron's main process) at load. scripts/build-app.mjs copies the
# addon for the target arch to Load Secrets.app/Contents/Resources/addon/activation.node and re-signs it with the
# app's identity (library validation under the hardened runtime). Development loads bin/ directly.
#
# Command Line Tools only (clang, codesign).
#   ARCHS              space-separated subset of "arm64 x86_64" (default both)
#   CODESIGN_IDENTITY  the identity of the app that loads it (the dev app's, for development: library validation
#                      under the hardened runtime needs the same Team ID), default "-" (ad hoc)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
ARCHS="${ARCHS:-arm64 x86_64}"
HEADERS="$ROOT/node_modules/node-api-headers/include"
MIN_MACOS="13.0"
IDENTITY="${CODESIGN_IDENTITY:--}"

[ -f "$HEADERS/node_api.h" ] || { echo "missing $HEADERS (npm ci)" >&2; exit 1; }
mkdir -p "$HERE/bin"

for arch in $ARCHS; do
  case "$arch" in arm64|x86_64) ;; *) echo "unknown arch $arch" >&2; exit 1 ;; esac
  out="$HERE/bin/activation-$arch.node"
  tmp="$out.tmp-$$"
  clang -arch "$arch" -mmacosx-version-min="$MIN_MACOS" -O2 -Wall -Wextra -Werror -fobjc-arc \
    -DNAPI_VERSION=8 -I "$HEADERS" \
    -bundle -undefined dynamic_lookup -framework AppKit \
    -o "$tmp" "$HERE/activation.m"
  # The linker's own ad hoc signature is replaced ("replacing existing signature" is not worth printing).
  codesign --force --sign "$IDENTITY" --identifier com.load-secrets.app.activation "$tmp" 2>/dev/null \
    || codesign --force --sign "$IDENTITY" --identifier com.load-secrets.app.activation "$tmp"
  mv -f "$tmp" "$out"
  echo "== native/app-addon/bin/activation-$arch.node $(stat -f %z "$out") B, identity: $IDENTITY"
done
