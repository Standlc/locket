#!/bin/bash
# Build load-secrets-helper (helper protocol 2) for arm64 and x86_64 (macOS 13+), sign each with the hardened runtime,
# and install:
#
#   native/helper/build.sh                        the dev flavour:
#     native/helper/Sources/SigningTeam.swift         TEAM, the signing identity's Team ID, and without TEAM the dev
#                                                     app's CDHash (generated, gitignored)
#     native/helper/.build/<arch>/load-secrets-helper per-arch build output
#     native/helper/bin/load-secrets-helper           host arch (dev builds; found by the agent)
#   native/helper/build.sh --release --out DIR    the release flavour (scripts/build-app.mjs), only into DIR:
#     DIR/SigningTeam.swift, DIR/<arch>/load-secrets-helper (build-app copies it into
#     Load Secrets.app/Contents/Helpers and re-signs it there); native/helper/bin and .build are not touched
#
# The release flavour is compiled with `-D LS_RELEASE`: it knows only the release layout (Installation.swift), so a
# copy of the bundled helper placed in some `<x>/native/helper/bin/` is no installation and trusts no agent.
#
# TEAM (docs/electron-app.md §5) is compiled into the helper: the launcher check accepts the bundled node, and the
# window attestation the app, only when they satisfy `anchor apple generic and certificate leaf[subject.OU] = "TEAM"`.
# It is read from the identity itself (a scratch binary signed with it: codesign's TeamIdentifier) and must be 10
# uppercase alphanumerics. An ad hoc build has no TEAM: its release launcher check refuses, and it attests no window,
# but for one dev-only exception (docs/electron-app.md §8.2): the dev flavour without TEAM pins the ad hoc dev app
# found at <repo>/.tmp-dist/electron-dev/Load Secrets Dev.app (made by scripts/dev-app.mjs, which makes or re-signs it
# before building the helper) by its CDHash for the host arch (the slice that runs, so the running process's dynamic
# CDHash), and attests that window by it (WindowTrust.swift). No app, or no valid CDHash: no pin. The release flavour
# never has one. <repo> is derived from this script's own path, never from the environment.
#
# Every installed binary is written next to its target under a temporary name and renamed over it, so a helper that
# is running (an agent's `watch`) keeps its old file and a spawn never finds a half-written one.
#
# Command Line Tools only (swiftc, codesign); no Xcode.
#   CODESIGN_IDENTITY  signing identity (Developer ID Application, or Apple Development for the dev build), default
#                      "-" (ad hoc). --timestamp is added with a real identity; --options runtime always.
#   ARCHS              space-separated subset of "arm64 x86_64" (default both)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
FLAVOR=development
OUT=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --release) FLAVOR=release; shift ;;
    --out) [ "$#" -ge 2 ] && [ -n "$2" ] || { echo "--out needs a directory" >&2; exit 2; }; OUT="$2"; shift 2 ;;
    *) echo "unknown option $1 (usage: build.sh [--release --out DIR])" >&2; exit 2 ;;
  esac
done
if [ "$FLAVOR" = release ] && [ -z "$OUT" ]; then
  echo "--release needs --out DIR: the release flavour is never installed in native/helper/bin" >&2
  exit 2
fi
if [ "$FLAVOR" = development ] && [ -n "$OUT" ]; then
  echo "--out is for --release only; the dev flavour builds into native/helper/.build and bin" >&2
  exit 2
fi
if [ -n "$OUT" ]; then mkdir -p "$OUT"; OUT="$(cd "$OUT" && pwd)"; fi
BUILD_DIR="${OUT:-$HERE/.build}"
IDENTITY="${CODESIGN_IDENTITY:--}"
ARCHS="${ARCHS:-arm64 x86_64}"
NAME="load-secrets-helper"
BUNDLE_ID="com.load-secrets.helper"
MIN_MACOS="13.0"

# One version everywhere: the Swift constant, the embedded Info.plist and the root package must agree, or the agent
# would report a version it is not running.
SWIFT_VERSION="$(sed -n 's/.*static let version = "\([0-9][0-9.]*\)".*/\1/p' "$HERE/Sources/Protocol.swift")"
PLIST_VERSION="$(plutil -extract CFBundleShortVersionString raw "$HERE/Info.plist")"
PLIST_BUILD="$(plutil -extract CFBundleVersion raw "$HERE/Info.plist")"
ROOT_VERSION="$(plutil -extract version raw "$ROOT/package.json")"
mismatch=0
for v in "$PLIST_VERSION" "$PLIST_BUILD" "$ROOT_VERSION"; do
  [ "$v" = "$SWIFT_VERSION" ] || mismatch=1
done
if [ -z "$SWIFT_VERSION" ] || [ "$mismatch" -ne 0 ]; then
  echo "version mismatch: Protocol.swift=$SWIFT_VERSION Info.plist=$PLIST_VERSION/$PLIST_BUILD package.json=$ROOT_VERSION" >&2
  exit 1
fi

# TEAM from the identity: sign a scratch copy of a tiny binary with it and read the TeamIdentifier codesign reports.
TEAM=""
if [ "$IDENTITY" != "-" ]; then
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/lshteam.XXXXXX")"
  cp /usr/bin/true "$scratch/probe"
  codesign --force --sign "$IDENTITY" "$scratch/probe" >/dev/null 2>&1 || { rm -rf "$scratch"; echo "cannot sign with identity $IDENTITY" >&2; exit 1; }
  TEAM="$(codesign -dv "$scratch/probe" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  rm -rf "$scratch"
  if ! [[ "$TEAM" =~ ^[A-Z0-9]{10}$ ]]; then
    echo "identity $IDENTITY has no valid Team ID (got '$TEAM'); use a Developer ID Application or Apple Development identity" >&2
    exit 1
  fi
fi
# The dev app's CDHash: the dev flavour without TEAM only (see the header).
DEV_PIN=""
if [ "$FLAVOR" = development ] && [ -z "$TEAM" ]; then
  dev_app="$ROOT/.tmp-dist/electron-dev/Load Secrets Dev.app"
  if [ -d "$dev_app" ]; then
    DEV_PIN="$(codesign -dvvv --arch "$(uname -m)" "$dev_app" 2>&1 | sed -n 's/^CDHash=//p')" || DEV_PIN=""
    if ! [[ "$DEV_PIN" =~ ^[0-9a-f]{40}$ ]]; then
      echo "== $dev_app has no CDHash for $(uname -m) (got '$DEV_PIN'): no pin, the dev window is not attested" >&2
      DEV_PIN=""
    fi
  fi
fi
TEAM_FILE="${OUT:-$HERE/Sources}/SigningTeam.swift"
{
  echo "// GENERATED by native/helper/build.sh from CODESIGN_IDENTITY and the dev app; do not edit (gitignored)."
  echo "/// The Apple Team ID of the identity this helper was signed with; nil for an ad hoc build (docs/electron-app.md §5)."
  echo "/// devWindowCDHash: the ad hoc dev app's CDHash, in the dev flavour without TEAM only; nil otherwise (§8.2)."
  echo "enum SigningTeam {"
  if [ -n "$TEAM" ]; then echo "    static let team: String? = \"$TEAM\""; else echo "    static let team: String? = nil"; fi
  if [ -n "$DEV_PIN" ]; then echo "    static let devWindowCDHash: String? = \"$DEV_PIN\""; else echo "    static let devWindowCDHash: String? = nil"; fi
  echo "}"
} >"$TEAM_FILE.tmp"
mv -f "$TEAM_FILE.tmp" "$TEAM_FILE"

SOURCES=("$TEAM_FILE")
while IFS= read -r f; do
  [ "$(basename "$f")" = SigningTeam.swift ] || SOURCES+=("$f")
done < <(find "$HERE/Sources" -name '*.swift' | LC_ALL=C sort)
FLAGS=()
if [ "$FLAVOR" = release ]; then FLAGS+=(-D LS_RELEASE); fi

echo "== $(swiftc --version 2>&1 | head -n1)"
pin_note=""
if [ "$FLAVOR" = development ] && [ -z "$TEAM" ]; then pin_note=", dev window pin: ${DEV_PIN:-none}"; fi
echo "== version $SWIFT_VERSION, $FLAVOR flavour, ${#SOURCES[@]} sources, archs: $ARCHS, identity: $IDENTITY, team: ${TEAM:-none (ad hoc)}$pin_note"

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
  out_dir="$BUILD_DIR/$arch"
  out="$out_dir/$NAME"
  mkdir -p "$out_dir/module-cache"
  echo
  echo "== swiftc $arch-apple-macos$MIN_MACOS"
  swiftc -O -wmo \
    -swift-version 6 \
    -target "$arch-apple-macos$MIN_MACOS" \
    -module-name LoadSecretsHelper \
    -module-cache-path "$out_dir/module-cache" \
    ${FLAGS[@]+"${FLAGS[@]}"} \
    -Xlinker -dead_strip \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HERE/Info.plist" \
    -o "$out.tmp" \
    "${SOURCES[@]}"
  strip -x "$out.tmp"

  sign_args=(--force --sign "$IDENTITY" --identifier "$BUNDLE_ID" --options runtime)
  if [ "$IDENTITY" != "-" ]; then sign_args+=(--timestamp); fi
  codesign "${sign_args[@]}" "$out.tmp"
  codesign --verify --strict "$out.tmp"
  signed_team="$(codesign -dv "$out.tmp" 2>&1 | sed -n 's/^TeamIdentifier=//p')"
  if [ -n "$TEAM" ] && [ "$signed_team" != "$TEAM" ]; then
    echo "the helper was signed for team '$signed_team', expected $TEAM" >&2
    exit 1
  fi
  mv -f "$out.tmp" "$out"

  echo "== $out ($(stat -f %z "$out") bytes)"
  file "$out"
  codesign -dv "$out" 2>&1 | sed 's/^/   /'
done

if [ "$FLAVOR" = release ]; then
  echo
  echo "== release flavour in $OUT; native/helper/bin left unchanged"
  exit 0
fi
host_arch="$(uname -m)"
if [ -f "$HERE/.build/$host_arch/$NAME" ]; then
  install_atomic "$HERE/.build/$host_arch/$NAME" "$HERE/bin/$NAME"
  echo
  echo "== installed $HERE/bin/$NAME (host arch $host_arch)"
  "$HERE/bin/$NAME" version </dev/null
else
  echo "== host arch $host_arch not built; $HERE/bin left unchanged"
fi
