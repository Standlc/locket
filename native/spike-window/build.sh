#!/bin/bash
# Build the window spike like native/helper builds the helper: swiftc from the Command Line Tools, -swift-version 6,
# macOS 13 deployment target, ad-hoc signature. Outputs (all under native/spike-window/.build/, git-ignored):
#
#   bare/ls-window-spike            unbundled executable, Info.plist embedded in __TEXT,__info_plist (helper style)
#   bare/web/                       the UI next to it (Bundle.main.resourceURL of an unbundled executable = its dir)
#   LoadSecretsWindowSpike.app      minimal bundle, universal (arm64 + x86_64), production-like (Dock icon, menu bar)
#   LoadSecretsWindowSpike-bg.app   same, LSUIElement=true: only for the automated LaunchServices test (no Dock icon)
#
#   ARCHS   archs for the bundle executable (default "arm64 x86_64"; the bare one is host arch only)
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
OUT="$HERE/.build"
ARCHS="${ARCHS:-arm64 x86_64}"
HOST_ARCH="$(uname -m)"
MIN_MACOS="13.0"
NAME="ls-window-spike"

mkdir -p "$OUT"
echo "== $(swiftc --version 2>&1 | head -n1)"

"$HERE/web/build.sh"

SOURCES=()
while IFS= read -r f; do SOURCES+=("$f"); done < <(find "$HERE/Sources" -name '*.swift' | sort)

plist() { # id name uielement(true|false) out
  sed -e "s/@ID@/$1/" -e "s/@NAME@/$2/" -e "s/@UIELEMENT@/$3/" "$HERE/Info.plist" >"$4"
  plutil -lint -s "$4"
}

compile() { # arch out [extra linker args...]
  local arch="$1" out="$2"; shift 2
  local cache="$OUT/module-cache-$arch"
  mkdir -p "$cache" "$(dirname "$out")"
  swiftc -O -wmo -swift-version 6 \
    -target "$arch-apple-macos$MIN_MACOS" \
    -module-name LoadSecretsWindowSpike \
    -module-cache-path "$cache" \
    -Xlinker -dead_strip "$@" \
    -o "$out" "${SOURCES[@]}"
  strip -x "$out"
}

# 1. Unbundled, like the helper (host arch).
plist com.load-secrets.window-spike-bare "Load Secrets" true "$OUT/bare-Info.plist"
echo "== swiftc $HOST_ARCH (unbundled)"
compile "$HOST_ARCH" "$OUT/bare/$NAME" -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$OUT/bare-Info.plist"
rm -rf "$OUT/bare/web" && cp -R "$HERE/web/dist" "$OUT/bare/web"
codesign --force --sign - --identifier com.load-secrets.window-spike-bare "$OUT/bare/$NAME"
codesign --verify --strict "$OUT/bare/$NAME"
echo "   $(file "$OUT/bare/$NAME" | cut -d: -f2-)"

# 2. Bundle executable: one per arch, then lipo (a per-arch npm package would ship one slice instead).
slices=()
for arch in $ARCHS; do
  echo "== swiftc $arch (bundle executable)"
  compile "$arch" "$OUT/$arch/$NAME"
  slices+=("$OUT/$arch/$NAME")
done
lipo -create "${slices[@]}" -output "$OUT/$NAME-universal"

# 3. Icon (placeholder drawn by the spike itself).
"$OUT/bare/$NAME" make-icon "$OUT/icon-1024.png"
ICONSET="$OUT/AppIcon.iconset"
rm -rf "$ICONSET" && mkdir -p "$ICONSET"
for s in 16 32 128 256 512; do
  sips -z $s $s "$OUT/icon-1024.png" --out "$ICONSET/icon_${s}x${s}.png" >/dev/null
  sips -z $((s * 2)) $((s * 2)) "$OUT/icon-1024.png" --out "$ICONSET/icon_${s}x${s}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$OUT/AppIcon.icns"

# 4. Bundles.
bundle() { # dir id uielement
  local app="$OUT/$1" id="$2"
  rm -rf "$app"
  mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
  plist "$id" "Load Secrets" "$3" "$app/Contents/Info.plist"
  printf 'APPL????' >"$app/Contents/PkgInfo"
  install -m 0755 "$OUT/$NAME-universal" "$app/Contents/MacOS/$NAME"
  cp "$OUT/AppIcon.icns" "$app/Contents/Resources/AppIcon.icns"
  cp -R "$HERE/web/dist" "$app/Contents/Resources/web"
  codesign --force --sign - --identifier "$id" "$app"
  codesign --verify --strict --deep "$app"
  echo "== $app ($(du -sk "$app" | cut -f1) KB)"
  codesign -dv "$app" 2>&1 | grep -E 'Identifier|Format|Signature|CDHash|Sealed' | sed 's/^/   /'
}
bundle LoadSecretsWindowSpike.app com.load-secrets.window-spike false
bundle LoadSecretsWindowSpike-bg.app com.load-secrets.window-spike-bg true
