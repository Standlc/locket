#!/bin/bash
# Build load-secrets-helper (helper protocol 2) for arm64 and x86_64 (macOS 13+), ad-hoc sign each, and install:
#
#   native/helper/.build/<arch>/load-secrets-helper   per-arch build output
#   native/helper/bin/load-secrets-helper             host arch (dev builds; found by the agent)
#   packages/darwin-arm64/bin/load-secrets-helper     npm optional package payloads
#   packages/darwin-x64/bin/load-secrets-helper
#   src/native/helper-hashes.ts                       SHA-256 of each package payload (generated, committed)
#
# Build native/window/build.sh first: its signed window cdhashes are compiled into this helper.
#
# findHelper() (src/native/helper.ts) runs a package binary only when its SHA-256 is the one recorded here for its
# arch, and checks it again before every spawn; the dev build in native/helper/bin is exempt. Commit the regenerated
# helper-hashes.ts together with the binaries you publish.
#
# Every installed binary is written next to its target under a temporary name and renamed over it, so a helper that
# is running (an agent's `watch`) keeps its old file and a spawn never finds a half-written one.
#
# Command Line Tools only (swiftc, codesign); no Xcode, no signing identity.
#   CODESIGN_IDENTITY  signing identity, default "-" (ad-hoc)
#   ARCHS              space-separated subset of "arm64 x86_64" (default both)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
IDENTITY="${CODESIGN_IDENTITY:--}"
ARCHS="${ARCHS:-arm64 x86_64}"
NAME="load-secrets-helper"
BUNDLE_ID="com.load-secrets.helper"
MIN_MACOS="13.0"

# Do not ship a helper with empty or stale native-window pins. Check all release architectures and the dev host
# against their signed bundles before compilation; source-only typechecks can still use the fail-closed placeholder.
node - "$ROOT" <<'JS'
const fs = require('node:fs'), path = require('node:path'), cp = require('node:child_process');
const root = process.argv[2];
const source = fs.readFileSync(path.join(root, 'native/helper/Sources/WindowPins.swift'), 'utf8');
for (const arch of ['arm64', 'x64', 'development']) {
  const pin = arch === 'development'
    ? source.match(/development: String\? = "([0-9a-f]{40})"/)?.[1]
    : source.match(new RegExp('"' + arch + '": "([0-9a-f]{40})"'))?.[1];
  const app = path.join(root, arch === 'development' ? 'native/window/bin' : 'packages/darwin-' + arch + '/app', 'Load Secrets.app');
  const signed = cp.spawnSync('codesign', ['-dvvv', app], { encoding: 'utf8' });
  const current = signed.stderr.match(/^CDHash=([0-9a-f]{40})$/m)?.[1];
  if (!pin || pin !== current || signed.status !== 0) {
    console.error('Missing/stale window pin for ' + arch + ': run bash native/window/build.sh before building the helper.');
    process.exit(1);
  }
}
JS

# One version everywhere: the Swift constant, the embedded Info.plist, both npm packages and the root package must
# agree, or the agent would report a version it is not running.
SWIFT_VERSION="$(sed -n 's/.*static let version = "\([0-9][0-9.]*\)".*/\1/p' "$HERE/Sources/Protocol.swift")"
PLIST_VERSION="$(plutil -extract CFBundleShortVersionString raw "$HERE/Info.plist")"
PLIST_BUILD="$(plutil -extract CFBundleVersion raw "$HERE/Info.plist")"
ROOT_VERSION="$(plutil -extract version raw "$ROOT/package.json")"
mismatch=0
for v in "$PLIST_VERSION" "$PLIST_BUILD" "$ROOT_VERSION"; do
  [ "$v" = "$SWIFT_VERSION" ] || mismatch=1
done
for pkg in darwin-arm64 darwin-x64; do
  [ "$(plutil -extract version raw "$ROOT/packages/$pkg/package.json")" = "$SWIFT_VERSION" ] || mismatch=1
done
if [ -z "$SWIFT_VERSION" ] || [ "$mismatch" -ne 0 ]; then
  echo "version mismatch: Protocol.swift=$SWIFT_VERSION Info.plist=$PLIST_VERSION/$PLIST_BUILD package.json=$ROOT_VERSION" \
    "packages/darwin-arm64=$(plutil -extract version raw "$ROOT/packages/darwin-arm64/package.json")" \
    "packages/darwin-x64=$(plutil -extract version raw "$ROOT/packages/darwin-x64/package.json")" >&2
  exit 1
fi

SOURCES=()
while IFS= read -r f; do SOURCES+=("$f"); done < <(find "$HERE/Sources" -name '*.swift' | LC_ALL=C sort)

echo "== $(swiftc --version 2>&1 | head -n1)"
echo "== version $SWIFT_VERSION, ${#SOURCES[@]} sources, archs: $ARCHS, identity: $IDENTITY"

npm_arch() {
  case "$1" in
    arm64) echo arm64 ;;
    x86_64) echo x64 ;;
    *) echo "unknown arch $1" >&2; exit 1 ;;
  esac
}

# install_atomic <src> <dst>: copy next to dst, then rename over it.
install_atomic() {
  local dir tmp
  dir="$(dirname "$2")"
  mkdir -p "$dir"
  tmp="$(mktemp "$dir/.$NAME.XXXXXX")"
  cp "$1" "$tmp"
  chmod 0755 "$tmp"
  mv -f "$tmp" "$2"
}

for arch in $ARCHS; do
  out_dir="$HERE/.build/$arch"
  out="$out_dir/$NAME"
  mkdir -p "$out_dir/module-cache"
  echo
  echo "== swiftc $arch-apple-macos$MIN_MACOS"
  swiftc -O -wmo \
    -swift-version 6 \
    -target "$arch-apple-macos$MIN_MACOS" \
    -module-name LoadSecretsHelper \
    -module-cache-path "$out_dir/module-cache" \
    -Xlinker -dead_strip \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HERE/Info.plist" \
    -o "$out.tmp" \
    "${SOURCES[@]}"
  strip -x "$out.tmp"

  sign_args=(--force --sign "$IDENTITY" --identifier "$BUNDLE_ID")
  if [ "$IDENTITY" != "-" ]; then sign_args+=(--timestamp --options runtime); fi
  codesign "${sign_args[@]}" "$out.tmp"
  codesign --verify --strict "$out.tmp"
  mv -f "$out.tmp" "$out"

  echo "== $out ($(stat -f %z "$out") bytes)"
  file "$out"
  codesign -dv "$out" 2>&1 | sed 's/^/   /'

  pkg_bin="$ROOT/packages/darwin-$(npm_arch "$arch")/bin"
  install_atomic "$out" "$pkg_bin/$NAME"
  echo "== installed $pkg_bin/$NAME"
done

# The hashes the TypeScript side pins: every package payload present now (a partial ARCHS build keeps the other
# arch's existing binary, and so its hash).
HASHES="$ROOT/src/native/helper-hashes.ts"
{
  echo "/**"
  echo " * GENERATED by native/helper/build.sh; do not edit. The SHA-256 of each load-secrets-helper payload in"
  echo " * packages/darwin-<arch>/bin, keyed by npm arch. findHelper() (helper.ts) runs a package binary only when its hash is"
  echo " * listed here, and re-checks it before every spawn; the dev build in this repo's native/helper/bin is exempt."
  echo " */"
  echo "export const HELPER_VERSION = '$SWIFT_VERSION'"
  echo ""
  echo "export const HELPER_SHA256: Readonly<Record<string, string>> = {"
  for pkg in darwin-arm64 darwin-x64; do
    bin="$ROOT/packages/$pkg/bin/$NAME"
    if [ -f "$bin" ]; then
      echo "  '${pkg#darwin-}': '$(shasum -a 256 "$bin" | cut -d' ' -f1)',"
    fi
  done
  echo "}"
} >"$HASHES.tmp"
mv "$HASHES.tmp" "$HASHES"
echo
echo "== wrote $HASHES"
sed -n "/HELPER_SHA256/,/^}/p" "$HASHES" | sed 's/^/   /'

host_arch="$(uname -m)"
if [ -f "$HERE/.build/$host_arch/$NAME" ]; then
  install_atomic "$HERE/.build/$host_arch/$NAME" "$HERE/bin/$NAME"
  echo
  echo "== installed $HERE/bin/$NAME (host arch $host_arch)"
  "$HERE/bin/$NAME" version </dev/null
else
  echo "== host arch $host_arch not built; $HERE/bin left unchanged"
fi
