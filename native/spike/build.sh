#!/bin/bash
# Build + sign the load-secrets native spike.
#
#   ./build.sh                                  # ad-hoc signature (default)
#   CODESIGN_IDENTITY="Developer ID Application: Name (TEAMID)" ./build.sh
#   CODESIGN_IDENTITY="..." ENTITLEMENTS=entitlements.plist ./build.sh
#   HARDENED_RUNTIME=1 ...                      # add --options runtime (needed for notarization)
#
# Output: bin/spike. Uses swiftc directly (Command Line Tools only, no Xcode).
set -euo pipefail
cd "$(dirname "$0")"

IDENTITY="${CODESIGN_IDENTITY:--}"
OUT="bin/spike"
mkdir -p bin

echo "== swiftc $(swiftc --version 2>&1 | head -n1)"
swiftc -O \
  -module-name spike \
  -framework Foundation \
  -framework Security \
  -framework CryptoKit \
  -framework LocalAuthentication \
  -framework AppKit \
  -framework IOKit \
  -o "$OUT" \
  main.swift Util.swift SecureEnclaveOps.swift KeychainOps.swift NotifyOps.swift
echo "== built $OUT ($(stat -f %z "$OUT") bytes)"

SIGN_ARGS=(--force --sign "$IDENTITY" --identifier "com.load-secrets.spike")
if [ -n "${ENTITLEMENTS:-}" ]; then
  SIGN_ARGS+=(--entitlements "$ENTITLEMENTS")
  echo "== signing with entitlements from $ENTITLEMENTS"
fi
if [ "$IDENTITY" != "-" ]; then
  SIGN_ARGS+=(--timestamp)
fi
if [ "${HARDENED_RUNTIME:-0}" = "1" ]; then
  SIGN_ARGS+=(--options runtime)
fi
echo "== codesign ${SIGN_ARGS[*]} $OUT"
codesign "${SIGN_ARGS[@]}" "$OUT"

echo "== codesign -dv --entitlements - $OUT"
codesign -dv --entitlements - "$OUT" 2>&1
echo "== codesign --verify --verbose $OUT"
codesign --verify --verbose "$OUT" 2>&1 || true
