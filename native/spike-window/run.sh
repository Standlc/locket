#!/bin/bash
# Rebuild the window spike and rerun every automated check. Prints PASS / FAIL per check (INFO lines are evidence,
# not pass criteria) and exits 1 if anything failed. Never shows a window, never activates, never prompts, never
# touches the real state directory or the general pasteboard; kills everything it starts.
#
#   native/spike-window/run.sh            full run (both archs; x86_64 selftest under Rosetta when installed)
#   ARCHS=arm64 native/spike-window/run.sh
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SNAPS="$HERE/snapshots"
EVIDENCE="$HERE/evidence"
WORK="$(mktemp -d /tmp/lsXXXX)"            # short: AF_UNIX paths are limited to 104 bytes
H="$WORK/home"
mkdir -m 700 "$H"
chmod 700 "$WORK"
export LOAD_SECRETS_HOME="$H" LOAD_SECRETS_HELPER=none
RESULTS="$WORK/results"
: >"$RESULTS"
mkdir -p "$SNAPS" "$EVIDENCE"
: >"$EVIDENCE/run.log"

BARE="$HERE/.build/bare/ls-window-spike"
APP="$HERE/.build/LoadSecretsWindowSpike.app"
BG="$HERE/.build/LoadSecretsWindowSpike-bg.app"
LSREGISTER=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
IDS="com.load-secrets.window-spike com.load-secrets.window-spike-bare com.load-secrets.window-spike-bg ls-window-spike"

say() { echo "$@" | tee -a "$EVIDENCE/run.log"; }
pass() { say "PASS  $1  ${2:-}"; echo "PASS $1" >>"$RESULTS"; }
failc() { say "FAIL  $1  ${2:-}"; echo "FAIL $1" >>"$RESULTS"; }
info() { say "INFO  $1  ${2:-}"; }
verdict() { if [ "$2" = 0 ]; then pass "$1" "${3:-}"; else failc "$1" "${3:-}"; fi; }

cleanup() {
  pkill -f "fake-daemon.mjs $H" 2>/dev/null
  pkill -f -- "--home $H" 2>/dev/null
  sleep 0.3
  pkill -9 -f -- "--home $H" 2>/dev/null
  [ -x "$LSREGISTER" ] && "$LSREGISTER" -u "$BG" >/dev/null 2>&1
  rm -rf "$WORK"
}
trap cleanup EXIT

wait_for() { # seconds, command...
  local deadline=$((SECONDS + $1)); shift
  until "$@" 2>/dev/null; do [ $SECONDS -ge $deadline ] && return 1; sleep 0.1; done
}
instances() { pgrep -f -- "serve --home $H" | wc -l | tr -d ' '; }
hook() { # json message -> one reply line on stdout (test hooks of `serve`)
  node -e '
    const s = require("node:net").connect(process.argv[1]); let b = "";
    s.on("connect", () => s.write(process.argv[2] + "\n"));
    s.on("data", d => { b += d; const i = b.indexOf("\n"); if (i >= 0) { console.log(b.slice(0, i)); s.destroy(); } });
    s.on("error", e => { console.log(JSON.stringify({ error: e.code })); });
  ' "$H/window.sock" "$1"
}
jget() { node -e 'let v = JSON.parse(process.argv[1]); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; console.log(typeof v === "object" ? JSON.stringify(v) : String(v))' "$1" "$2"; }

say "== window spike run $(date '+%Y-%m-%d %H:%M:%S'), macOS $(sw_vers -productVersion) $(uname -m), work dir $WORK"

# Pre-existing per-app state (should be none; anything here was not written by this run).
for id in $IDS; do
  for d in "$HOME/Library/WebKit/$id" "$HOME/Library/Caches/$id" "$HOME/Library/HTTPStorages/$id" \
           "$HOME/Library/Saved Application State/$id.savedState" "$HOME/Library/Preferences/$id.plist"; do
    [ -e "$d" ] && echo "$d" >>"$WORK/preexisting"
  done
done

# ---------------------------------------------------------------------------------------------------------- build
if "$HERE/build.sh" >"$WORK/build.log" 2>&1; then
  pass build "swiftc -swift-version 6, $(grep -c 'warning:' "$WORK/build.log") warnings; $(lipo -archs "$APP/Contents/MacOS/ls-window-spike") in the bundle"
else
  failc build "see build log"; tail -30 "$WORK/build.log"; exit 1
fi
cp "$WORK/build.log" "$EVIDENCE/build.log"

# ---------------------------------------------------------------------------------------------------- fake daemon
node "$HERE/test/fake-daemon.mjs" "$H/agent.sock" "$WORK/daemon.log" >"$WORK/fake.out" 2>&1 &
wait_for 5 test -S "$H/agent.sock" && pass fake-daemon "listening on agent.sock, mode $(stat -f %Lp "$H/agent.sock")" || failc fake-daemon

# --------------------------------------------------------------------------------- selftests (WebView in-process)
selftest() { # label exe snapshots-dir [prefix...]
  local label="$1" exe="$2" snaps="$3"; shift 3
  mkdir -p "$snaps"
  "$@" "$exe" selftest --home "$H" --snapshots "$snaps" --label "$label" 2>"$WORK/$label.err" \
    | node "$HERE/test/report.mjs" "$RESULTS" "$WORK/$label.jsonl" | tee -a "$EVIDENCE/run.log"
  local rc=${PIPESTATUS[0]}
  cp "$WORK/$label.jsonl" "$EVIDENCE/selftest-$label.jsonl" 2>/dev/null
  verdict "$label.selftest-exit" "$rc" "exit $rc"
}
say "-- selftest: unbundled executable (helper-style), snapshots -> snapshots/"
selftest bare "$BARE" "$SNAPS"
say "-- selftest: .app bundle executable"
selftest bundle "$APP/Contents/MacOS/ls-window-spike" "$WORK/snaps-bundle"
if lipo -archs "$APP/Contents/MacOS/ls-window-spike" | grep -q x86_64 && arch -x86_64 /usr/bin/true 2>/dev/null; then
  say "-- selftest: x86_64 slice under Rosetta"
  selftest x86_64 "$APP/Contents/MacOS/ls-window-spike" "$WORK/snaps-x86" arch -x86_64
else
  info x86_64 "skipped (no x86_64 slice or no Rosetta)"
fi
ident="$(grep '"bundle.host.webcontent"' "$WORK/bundle.jsonl")"
name="$(jget "$ident" detail.localizedName)"; bid="$(jget "$ident" detail.bundleId)"
[ "$name" = "Load Secrets" ] && [ "$bid" = com.load-secrets.window-spike ]; verdict bundle.identity $? "localizedName=$name bundleId=$bid"
bident="$(grep '"bare.host.webcontent"' "$WORK/bare.jsonl")"
info bare.identity "localizedName=$(jget "$bident" detail.localizedName) bundleId=$(jget "$bident" detail.bundleId) (menu bar / Dock / Activity Monitor show the executable name)"

# ------------------------------------------------------------------------------------------------ single instance
say "-- single instance (unbundled): window.lock + window.sock in the state dir"
(cd / && exec "$BARE" serve --home "$H" --test-hooks --snapshots "$SNAPS" --cwd /Users/me/src/api) >"$WORK/serve.out" 2>"$WORK/serve.err" &
wait_for 10 test -S "$H/window.sock" && wait_for 10 grep -q '"serving"' "$WORK/serve.out"
verdict si.instance-up $? "$(grep '"serving"' "$WORK/serve.out" | head -1 | cut -c1-150)"
[ "$(stat -f %Lp "$H/window.sock")" = 600 ] && [ "$(stat -f %Lp "$H")" = 700 ] && [ "$(stat -f %Su "$H/window.sock")" = "$(id -un)" ]
verdict si.socket-permissions $? "window.sock $(stat -f %Lp "$H/window.sock") $(stat -f %Su "$H/window.sock"), state dir $(stat -f %Lp "$H")"

r="$(node "$HERE/test/show-client.mjs" "$H" /Users/me/src/billing)"
[ "$(jget "$r" selectedInPage)" = billing ] && [ "$(jget "$r" type)" = ok ]
verdict si.cli-show-changes-selection $? "CLI (node) from cwd .../billing -> $(echo "$r" | cut -c1-140)"

before="$(instances)"
r2="$(cd /tmp && "$BARE" serve --home "$H" --project api 2>/dev/null)"; rc=$?
after="$(instances)"
[ $rc = 0 ] && [ "$(jget "$r2" event)" = handed_off ] && [ "$(jget "$r2" reply.selectedInPage)" = api ] && [ "$before" = 1 ] && [ "$after" = 1 ]
verdict si.second-instance-hands-off $? "second copy (cwd /tmp, --project api) exit $rc, instances before/after: $before/$after; $(echo "$r2" | cut -c1-110)"
s="$(hook '{"v":1,"type":"snapshot","out":"'"$SNAPS"'/single-instance-after-second-invocation.png"}')"
[ "$(jget "$s" type)" = snapshot ]; verdict si.snapshot $? "$(echo "$s" | sed "s|$SNAPS/||" | cut -c1-120)"

r3="$(node "$HERE/test/show-client.mjs" "$H" /Users/me/src/newthing)"
st="$(hook '{"v":1,"type":"state"}')"
case "$(jget "$st" page.create)" in *newthing*) true ;; *) false ;; esac
verdict si.repo-without-project-selects-create "$?" "state: $(echo "$st" | cut -c1-150)"
hook '{"v":1,"type":"snapshot","out":"'"$SNAPS"'/single-instance-create-project.png"}' >/dev/null

acts="$(grep -c '"event":"activate"' "$WORK/serve.out")"
called="$(grep '"event":"activate"' "$WORK/serve.out" | grep -c '"called":true')"
[ "$acts" -ge 3 ] && [ "$called" = 0 ] && [ "$(jget "$st" appActive)" = false ] && [ "$(jget "$st" windowVisible)" = false ]
verdict si.activation-logged-not-taken $? "$acts activate requests logged, $called performed; appActive=$(jget "$st" appActive) windowVisible=$(jget "$st" windowVisible)"
grep '"event":"activate"' "$WORK/serve.out" | head -1 | sed 's/^/      /' | tee -a "$EVIDENCE/run.log"

# Who could send: only this uid (0600 + getpeereid); the peer pid is known (LOCAL_PEERPID).
peer="$(grep '"event":"show"' "$WORK/serve.out" | head -1)"
info si.peer "first show came from pid $(jget "$peer" peerPid) (LOCAL_PEERPID); connections from another uid are closed unread"

hook '{"v":1,"type":"quit"}' >/dev/null
wait_for 5 test ! -S "$H/window.sock"; verdict si.quit-removes-socket $? "instances now $(instances)"
cp "$WORK/serve.out" "$EVIDENCE/serve.jsonl"

# Race: three copies started at once on an idle state dir -> exactly one serves, two hand off.
for i in 1 2 3; do ( (cd / && exec "$BARE" serve --home "$H" --test-hooks --snapshots "$SNAPS" --project api) >"$WORK/race$i.out" 2>/dev/null & ); done
wait_for 10 sh -c "grep -l serving $WORK/race?.out >/dev/null && [ \$(grep -l handed_off $WORK/race?.out | wc -l) -ge 2 ]"
servers="$(grep -l '"serving"' "$WORK"/race?.out | wc -l | tr -d ' ')"; handed="$(grep -l '"handed_off"' "$WORK"/race?.out | wc -l | tr -d ' ')"
[ "$servers" = 1 ] && [ "$handed" = 2 ] && [ "$(instances)" = 1 ]; verdict si.race-three-starts $? "serving=$servers handed_off=$handed alive=$(instances)"

# Stale socket after a crash (SIGKILL leaves window.sock behind; flock is released by the kernel).
pkill -9 -f -- "serve --home $H"
wait_for 5 sh -c "[ \$(pgrep -f -- 'serve --home $H' | wc -l) -eq 0 ]"
stale=$([ -S "$H/window.sock" ] && echo present || echo absent)
( (cd / && exec "$BARE" serve --home "$H" --test-hooks --snapshots "$SNAPS") >"$WORK/stale.out" 2>/dev/null & )
wait_for 10 grep -q '"serving"' "$WORK/stale.out"; ok=$?
r4="$(node "$HERE/test/show-client.mjs" "$H" /Users/me/src/api)"
[ $ok = 0 ] && [ "$(jget "$r4" type)" = ok ]; verdict si.stale-socket-after-crash $? "socket after kill -9: $stale; new instance serving and answering"
hook '{"v":1,"type":"quit"}' >/dev/null; wait_for 5 test ! -S "$H/window.sock"

# ----------------------------------------------------------------------------------------------- LaunchServices
say "-- LaunchServices: open -g -j (background, hidden) on the LSUIElement copy of the bundle"
open -g -j -o "$WORK/ls.out" --stderr "$WORK/ls.err" -a "$BG" --args serve --home "$H" --test-hooks --snapshots "$SNAPS" --project billing
wait_for 15 grep -q '"serving"' "$WORK/ls.out"; up=$?
st="$(hook '{"v":1,"type":"state"}')"
[ $up = 0 ] && [ "$(jget "$st" ppid)" = 1 ] && [ "$(jget "$st" appActive)" = false ]
verdict ls.launch-via-open $? "parent pid $(jget "$st" ppid) (launchd, not the CLI or an agent), appActive=$(jget "$st" appActive), page project=$(jget "$st" page.project)"
open -g -a "$BG"; sleep 1
n="$(pgrep -f "LoadSecretsWindowSpike-bg.app/Contents/MacOS/ls-window-spike" | wc -l | tr -d ' ')"
reopen="$(grep -c '"event":"reopen"' "$WORK/ls.out")"
[ "$n" = 1 ]; verdict ls.second-open-reuses-instance $? "processes=$n after a second 'open -g -a'; reopen events delivered=$reopen"
r5="$(node "$HERE/test/show-client.mjs" "$H" /Users/me/src/api)"
[ "$(jget "$r5" selectedInPage)" = api ]; verdict ls.show-reaches-ls-launched-instance $? "$(echo "$r5" | cut -c1-120)"
hook '{"v":1,"type":"quit"}' >/dev/null; wait_for 5 test ! -S "$H/window.sock"; verdict ls.quit $? ""
cp "$WORK/ls.out" "$EVIDENCE/launchservices.jsonl"
"$LSREGISTER" -u "$BG" >/dev/null 2>&1

# ----------------------------------------------------------------------------------- Gatekeeper / signing / npm
say "-- signing and Gatekeeper (assessments only; nothing quarantined is ever launched)"
codesign --verify --strict --deep "$APP" 2>/dev/null; verdict sign.app-verifies $? "$(codesign -dv "$APP" 2>&1 | grep -E '^(Signature|CDHash)' | tr '\n' ' ')"
codesign --verify --strict "$BARE" 2>/dev/null; verdict sign.bare-verifies $?
GK="$WORK/gk"; mkdir -p "$GK/plain" "$GK/quarantined"
ditto "$APP" "$GK/plain/LoadSecretsWindowSpike.app"; ditto "$APP" "$GK/quarantined/LoadSecretsWindowSpike.app"
cp "$BARE" "$GK/plain/ls-window-spike"; cp "$BARE" "$GK/quarantined/ls-window-spike"
q="0083;$(printf %x "$(date +%s)");Safari;"
xattr -w com.apple.quarantine "$q" "$GK/quarantined/LoadSecretsWindowSpike.app"
xattr -w com.apple.quarantine "$q" "$GK/quarantined/ls-window-spike"
for f in plain/LoadSecretsWindowSpike.app quarantined/LoadSecretsWindowSpike.app plain/ls-window-spike quarantined/ls-window-spike; do
  info "gatekeeper.spctl $f" "$(spctl --assess --type execute -vv "$GK/$f" 2>&1 | tr '\n' ' ' | sed "s|$GK/||g")"
done
if command -v syspolicy_check >/dev/null; then
  syspolicy_check distribution "$GK/plain/LoadSecretsWindowSpike.app" >"$EVIDENCE/syspolicy_check.txt" 2>&1
  info gatekeeper.syspolicy_check "$(grep -E 'Severity|^[A-Z][A-Za-z ]+$' "$EVIDENCE/syspolicy_check.txt" | sed 's/^ *//' | tr '\n' ' ' | cut -c1-300) (full text: evidence/syspolicy_check.txt)"
fi
nq=0; for f in "$HERE/web/node_modules/react-dom/package.json" "$HERE/../../node_modules/esbuild/bin/esbuild"; do
  xattr "$f" 2>/dev/null | grep -q com.apple.quarantine && nq=1
done
verdict gatekeeper.npm-installs-not-quarantined $nq "xattrs on npm-installed files: $(xattr "$HERE/web/node_modules/react-dom/package.json" | tr '\n' ' ')"

# The npm tarball round trip keeps the bundle signature valid and the executable runnable.
P="$WORK/pkg"; mkdir -p "$P/app"
ditto "$APP" "$P/app/LoadSecretsWindowSpike.app"
printf '{"name":"spike-window-pkg","version":"0.0.0","files":["app"]}\n' >"$P/package.json"
tgz="$(cd "$P" && npm pack --silent --pack-destination "$WORK" 2>/dev/null | tail -1)"
mkdir -p "$WORK/unpacked" && tar -xzf "$WORK/$tgz" -C "$WORK/unpacked"
U="$WORK/unpacked/package/app/LoadSecretsWindowSpike.app"
codesign --verify --strict --deep "$U" 2>"$WORK/unpacked.err"; v=$?
ver="$("$U/Contents/MacOS/ls-window-spike" version 2>/dev/null)"
[ $v = 0 ] && [ "$(jget "$ver" bundleId)" = com.load-secrets.window-spike ]
verdict npm.pack-roundtrip $? "tarball $(stat -f %z "$WORK/$tgz") bytes; signature after unpack: $([ $v = 0 ] && echo valid || cat "$WORK/unpacked.err"); exec mode $(stat -f %Lp "$U/Contents/MacOS/ls-window-spike"); runs: $(jget "$ver" type)"

# ---------------------------------------------------------------------------------------------- persistence / cleanup
written=""
for id in $IDS; do
  for d in "$HOME/Library/WebKit/$id" "$HOME/Library/Caches/$id" "$HOME/Library/HTTPStorages/$id" \
           "$HOME/Library/HTTPStorages/$id.binarycookies" "$HOME/Library/Saved Application State/$id.savedState" \
           "$HOME/Library/Preferences/$id.plist"; do
    [ -e "$d" ] && ! grep -qxF "$d" "$WORK/preexisting" 2>/dev/null && written="$written $d"
  done
done
[ -z "$written" ]; verdict persistence.nothing-in-library $? "${written:-no WebKit data, cache, cookies, saved state or preferences for $IDS}"

pkill -f "fake-daemon.mjs $H"; wait_for 5 test ! -S "$H/agent.sock"
left="$(pgrep -fl -- "$H" ; pgrep -fl LoadSecretsWindowSpike)"
[ -z "$left" ]; verdict cleanup.no-leftover-processes $? "${left:-none}"

# ------------------------------------------------------------------------------------------------------- summary
p=$(grep -c '^PASS' "$RESULTS"); f=$(grep -c '^FAIL' "$RESULTS")
say "== $p PASS, $f FAIL"
grep '^FAIL' "$RESULTS" | sed 's/^/   /' | tee -a "$EVIDENCE/run.log"
[ "$f" = 0 ]
