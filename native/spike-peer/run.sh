#!/bin/bash
# Rebuild every spike binary and rerun every check; prints PASS / FAIL / SKIP per check and a summary.
#   ./run.sh            everything (the pid-reuse experiment forks ~100k short-lived processes, about 40 s)
#   ./run.sh --quick    skip the pid-reuse experiment
#   N=500 ./run.sh      latency samples per method (default 200)
# Never touches ~/Library/Application Support/load-secrets, shows no UI, writes no pasteboard.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"
QUICK=0
[ "${1:-}" = "--quick" ] && QUICK=1
N="${N:-200}"

LOAD_SECRETS_HOME="$(mktemp -d /tmp/lsXXXX)"
export LOAD_SECRETS_HOME
export LOAD_SECRETS_HELPER=none
trap 'rm -rf "$LOAD_SECRETS_HOME"' EXIT

pass=0; fail=0; skip=0
tally() {
  while IFS= read -r line; do
    printf '%s\n' "$line"
    case "$line" in
      PASS*) pass=$((pass + 1)) ;;
      FAIL*) fail=$((fail + 1)) ;;
      SKIP*) skip=$((skip + 1)) ;;
    esac
  done
}
section() { printf '\n== %s\n' "$1"; }
run() { # run a check script; a crash counts as a FAIL
  local name="$1"; shift
  local out rc
  out="$("$@" 2>&1)"; rc=$?
  tally < <(printf '%s\n' "$out")
  if [ $rc -ne 0 ] && ! printf '%s\n' "$out" | grep -q '^FAIL'; then
    printf 'FAIL  %s exited with status %d\n' "$name" "$rc"; fail=$((fail + 1))
  fi
}

section "build (clang, swiftc, Node-API headers)"
if build_out="$(./build.sh 2>&1)"; then
  printf 'PASS  build: peer-exe, peer-serve, probe, peer.node, peer-helper\n'; pass=$((pass + 1))
else
  printf '%s\n' "$build_out"
  printf 'FAIL  build\n'; exit 1
fi
[ -f .build/peer.node ] || { printf 'FAIL  build: the addon is missing (node_api.h not found)\n'; fail=$((fail + 1)); }

section "1a. peer identity: latency over $N connections per method"
run bench node js/bench.mjs "$N"

section "1b. peer identity: connect time, client exit, fd hand-off, pid reuse"
if [ $QUICK = 1 ]; then run semantics node js/semantics.mjs --no-reuse; else run semantics node js/semantics.mjs; fi

section "2. ancestry to launchd, environment markers"
run chain node js/chain.mjs

section "3. stable identity of a session root"
run identity node js/identity.mjs

section "4. exit detection (kqueue NOTE_EXIT) for a non-child"
run exitwatch node js/exitwatch.mjs

section "5. forgeability"
run forge node js/forge.mjs

section "6. agent detection"
run agents node js/agents.mjs

section "cleanup"
left="$(pgrep -f "$HERE/.build/" || true)"
if [ -z "$left" ]; then
  printf 'PASS  no spike process left running\n'; pass=$((pass + 1))
else
  printf 'FAIL  spike processes left running: %s (killed now)\n' "$(echo $left)"; fail=$((fail + 1))
  kill -9 $left 2>/dev/null || true
fi

printf '\n%d passed, %d failed, %d skipped\n' "$pass" "$fail" "$skip"
[ $fail -eq 0 ]
