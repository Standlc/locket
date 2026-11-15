#!/bin/bash
# Build every spike binary into .build/ (host arch). Command Line Tools only: clang, swiftc, Node's own headers.
#   .build/peer-exe     (a) C, spawn per request, socket as fd 3
#   .build/peer-helper  (a) Swift prototype of the helper subcommands `peer` and `exit-watch`
#   .build/peer-serve   (b) C, long-running, sockets over Node's IPC channel
#   .build/peer.node    (c) N-API addon (C)
#   .build/probe        experiments (exec, orphan, task_for_pid, pid reuse...)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
B="$HERE/.build"
mkdir -p "$B/swift-cache"
CFLAGS=(-O2 -Wall -Wextra -Werror -mmacosx-version-min=13.0)

clang "${CFLAGS[@]}" -o "$B/peer-exe" "$HERE/c/peer-exe.c" "$HERE/c/peercore.c" -lbsm
clang "${CFLAGS[@]}" -o "$B/peer-serve" "$HERE/c/peer-serve.c" "$HERE/c/peercore.c" -lbsm
clang "${CFLAGS[@]}" -Wno-unused-result -o "$B/probe" "$HERE/c/probe.c" "$HERE/c/peercore.c" -lbsm

# Node-API headers ship with Node (…/include/node); node-gyp is not needed. ABI-stable: one binary per arch.
NODE_BIN="$(command -v node)"
NODE_INC="$(dirname "$(dirname "$(realpath "$NODE_BIN")")")/include/node"
if [ ! -f "$NODE_INC/node_api.h" ]; then
  NODE_INC="$(ls -d "$HOME"/Library/Caches/node-gyp/*/include/node 2>/dev/null | tail -n1 || true)"
fi
if [ -f "$NODE_INC/node_api.h" ]; then
  clang "${CFLAGS[@]}" -bundle -undefined dynamic_lookup -I"$NODE_INC" -o "$B/peer.node" \
    "$HERE/c/addon.c" "$HERE/c/peercore.c" -lbsm
else
  echo "build.sh: node_api.h not found; skipping the addon" >&2
  rm -f "$B/peer.node"
fi

swiftc -O -wmo -swift-version 6 -target "$(uname -m)-apple-macos13.0" -module-name PeerHelper \
  -module-cache-path "$B/swift-cache" -o "$B/peer-helper" "$HERE"/swift/*.swift

# arm64 binaries come out linker-signed (ad hoc); make it explicit for x86_64 too.
for f in peer-exe peer-serve probe peer-helper peer.node; do
  [ -f "$B/$f" ] && codesign --force --sign - "$B/$f" 2>/dev/null || true
done

# Optional, bench only: the REAL helper sources (read-only copy of native/helper/Sources) plus PeerIdentity.swift
# and a `peer` dispatch, to measure exactly what a new subcommand of load-secrets-helper would cost per call.
# Non-fatal: native/helper is another work area and may not compile at every moment.
PROD="$B/prodcopy"
rm -rf "$PROD"
mkdir -p "$PROD/Sources" "$PROD/module-cache"
if [ -d "$HERE/../helper/Sources" ] && cp "$HERE/../helper/Sources/"*.swift "$PROD/Sources/" 2>/dev/null; then
  cp "$HERE/swift/PeerIdentity.swift" "$PROD/Sources/"
  if python3 - "$PROD/Sources/main.swift" <<'PY'; then
import sys
p = sys.argv[1]
s = open(p).read()
hook = '''// spike-peer: `peer` dispatched before the known subcommands (bench only).
if arguments.count == 1, arguments.first == "peer" {
    let body = (try? RequestReader.read())?.body ?? Data("{}".utf8)
    let markers = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["markers"] as? [String] ?? []
    let line = PeerIdentity.peer(fd: 3, markers: markers) + "\\n"
    _ = line.withCString { write(1, $0, strlen($0)) }
    exit(0)
}
'''
anchor = 'guard arguments.count == 1 else {'
if anchor in s:
    s = s.replace(anchor, hook + anchor, 1)
    open(p, 'w').write(s)
else:
    sys.exit(1)
PY
  if swiftc -O -wmo -swift-version 6 -target "$(uname -m)-apple-macos13.0" -module-name LoadSecretsHelper \
       -module-cache-path "$PROD/module-cache" -Xlinker -dead_strip \
       -o "$PROD/load-secrets-helper-peer" "$PROD/Sources/"*.swift >"$PROD/build.log" 2>&1; then
    codesign --force --sign - "$PROD/load-secrets-helper-peer" 2>/dev/null || true
  else
    echo "build.sh: the helper copy with \`peer\` did not build (see $PROD/build.log); its bench is skipped" >&2
    rm -f "$PROD/load-secrets-helper-peer"
  fi
  else
    echo "build.sh: native/helper/Sources/main.swift changed shape; the helper-copy bench is skipped" >&2
  fi
fi
