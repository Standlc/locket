#!/bin/bash
# Non-interactive checks for `Load Secrets.app` (ARCHITECTURE §15, §18 "window"), ported from native/spike-window/run.sh.
#
#   native/window/test.sh              build (build.sh), then every check
#   native/window/test.sh --no-build   check the bundles build.sh last wrote
#
# Never shows a window, never activates or takes focus, never prompts (the native sheets get canned input and are
# rendered offscreen), never runs /usr/bin/open on an app, never writes the general pasteboard, never touches the real
# state directory (every home is a fresh /tmp/lsXXXX; test modes refuse the default home). Every process it starts is
# killed before it exits. PASS/FAIL per check (INFO lines are evidence, not pass criteria); exit 1 if anything failed.
# Snapshots of the main views and of the native sheets (light and dark) are written to native/window/snapshots/.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
SNAPS="$HERE/snapshots"
WORK="$(cd "$(mktemp -d /tmp/lsXXXX)" && pwd -P)"   # short (AF_UNIX paths are limited to 104 bytes), real (/private/tmp)
chmod 700 "$WORK"
export LOAD_SECRETS_HELPER=none LOAD_SECRETS_HOME="$WORK/guard"
RESULTS="$WORK/results"
: >"$RESULTS"
touch "$WORK/started"
APPN="Load Secrets.app"
EXE_REL="Contents/MacOS/load-secrets-window"
DEV="$HERE/bin/$APPN"
case "$(uname -m)" in arm64) PKG_ARCH=arm64 ;; *) PKG_ARCH=x64 ;; esac
PKG="$ROOT/packages/darwin-$PKG_ARCH/app/$APPN"
X64="$ROOT/packages/darwin-x64/app/$APPN"
NODE="$(node -p 'require("fs").realpathSync(process.execPath)')"
IDS="com.load-secrets.window com.load-secrets.window.dev"
BG_PIDS=()

say() { echo "$@"; }
pass() { say "PASS  $1  ${2:-}"; echo "PASS $1" >>"$RESULTS"; }
failc() { say "FAIL  $1  ${2:-}"; echo "FAIL $1" >>"$RESULTS"; }
info() { say "INFO  $1  ${2:-}"; }
verdict() { if [ "$2" = 0 ]; then pass "$1" "${3:-}"; else failc "$1" "${3:-}"; fi; }

cleanup() {
  for p in "${BG_PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
  pkill -f -- "--home $WORK/" 2>/dev/null
  pkill -f "fake-daemon.mjs $WORK/" 2>/dev/null
  pkill -f "$WORK/repo/" 2>/dev/null
  sleep 0.3
  pkill -9 -f -- "--home $WORK/" 2>/dev/null
  pkill -9 -f "$WORK/repo/" 2>/dev/null
  rm -rf "$WORK"
}
trap cleanup EXIT

wait_for() { # seconds, command...
  local deadline=$((SECONDS + $1)); shift
  until "$@" 2>/dev/null; do [ $SECONDS -ge $deadline ] && return 1; sleep 0.1; done
}
# One JSON line to <home>/window.sock, one reply line on stdout (what the CLI's launchWindow sends).
sock() {
  node -e '
    const s = require("node:net").connect(process.argv[1]); let b = "";
    const t = setTimeout(() => { console.log(JSON.stringify({ error: "timeout" })); process.exit(0) }, 15000);
    s.on("connect", () => s.write(process.argv[2] + "\n"));
    s.on("data", d => { b += d; const i = b.indexOf("\n"); if (i >= 0) { clearTimeout(t); console.log(b.slice(0, i)); s.destroy(); } });
    s.on("error", e => { clearTimeout(t); console.log(JSON.stringify({ error: e.code })); });
  ' "$1/window.sock" "$2"
}
jget() { node -e 'let v = JSON.parse(process.argv[1]); for (const k of process.argv[2].split(".")) v = v == null ? v : v[k]; console.log(typeof v === "object" ? JSON.stringify(v) : String(v))' "$1" "$2"; }
newhome() { local h; h="$(mktemp -d "$WORK/hXXXX")"; chmod 700 "$h"; echo "$h"; }
start_fake() { # home → pid in FAKE_PID
  node "$HERE/test/fake-daemon.mjs" "$1" >"$1/fake.out" 2>&1 &
  FAKE_PID=$!; BG_PIDS+=("$FAKE_PID")
  wait_for 5 test -S "$1/agent.sock"
}
serve() { # exe home log [extra args...]: starts an offscreen host in the background → SERVE_PID
  local exe="$1" home="$2" log="$3"; shift 3
  (cd / && exec "$exe" serve --home "$home" --offscreen --test-hooks --snapshots "$SNAPS" "$@") >"$log" 2>"$log.err" &
  SERVE_PID=$!; BG_PIDS+=("$SERVE_PID")
  wait_for 15 grep -q '"serving"' "$log"
}
instances() { pgrep -f -- "serve --home $1 " | wc -l | tr -d ' '; }
mkdir -p "$WORK/snaps" "$SNAPS"

say "== window test.sh $(date '+%Y-%m-%d %H:%M:%S'), macOS $(sw_vers -productVersion) $(uname -m), node $("$NODE" --version), work dir $WORK"

# Pre-existing per-app state (should be none; anything here was not written by this run).
for id in $IDS; do
  for d in "$HOME/Library/WebKit/$id" "$HOME/Library/Caches/$id" "$HOME/Library/HTTPStorages/$id" "$HOME/Library/HTTPStorages/$id.binarycookies" \
           "$HOME/Library/Saved Application State/$id.savedState" "$HOME/Library/Preferences/$id.plist"; do
    [ -e "$d" ] && echo "$d" >>"$WORK/preexisting"
  done
done

# ------------------------------------------------------------------------------------------------------------ build
if [ "${1:-}" != "--no-build" ]; then
  if bash "$HERE/build.sh" >"$WORK/build.log" 2>&1; then
    pass build "swiftc -swift-version 6, $(grep -c 'warning:' "$WORK/build.log") warnings, $(grep -c 'error:' "$WORK/build.log") errors"
  else
    failc build "see the build log"; tail -30 "$WORK/build.log"; exit 1
  fi
  if ! bash "$ROOT/native/helper/build.sh" >"$WORK/helper-build.log" 2>&1; then
    failc build.helper "see $WORK/helper-build.log (window pins must match)"; tail -20 "$WORK/helper-build.log"; exit 1
  fi
fi

# ------------------------------------------------------------------------------------------------- bundles, signing
for b in "$DEV" "$ROOT/packages/darwin-arm64/app/$APPN" "$ROOT/packages/darwin-x64/app/$APPN"; do
  name="${b#$ROOT/}"
  if [ ! -d "$b" ]; then failc "bundle.present $name" "missing (run build.sh)"; continue; fi
  codesign --verify --strict --deep "$b" 2>"$WORK/cs.err"; verdict "sign.verify-strict-deep $name" $? "$(codesign -dv "$b" 2>&1 | grep -E '^(Identifier|Signature)' | tr '\n' ' ')$(cat "$WORK/cs.err")"
  id="$(plutil -extract CFBundleIdentifier raw "$b/Contents/Info.plist")"
  want=com.load-secrets.window; [ "$b" = "$DEV" ] && want=com.load-secrets.window.dev
  [ "$id" = "$want" ] && [ "$(plutil -extract CFBundleName raw "$b/Contents/Info.plist")" = "Load Secrets" ] \
    && [ "$(plutil -extract LSUIElement raw "$b/Contents/Info.plist")" = false ] && [ "$(plutil -extract CFBundleIconFile raw "$b/Contents/Info.plist")" = AppIcon ] \
    && [ "$(plutil -extract CFBundleShortVersionString raw "$b/Contents/Info.plist")" = "$(plutil -extract version raw "$ROOT/package.json")" ]
  verdict "bundle.info-plist $name" $? "id=$id LSUIElement=false icon=AppIcon version=$(plutil -extract CFBundleShortVersionString raw "$b/Contents/Info.plist")"
  files="$(cd "$b" && find . -type f | sed 's|^\./||' | LC_ALL=C sort | tr '\n' ' ')"
  [ "$files" = "Contents/Info.plist Contents/MacOS/load-secrets-window Contents/PkgInfo Contents/Resources/AppIcon.icns Contents/Resources/web/app.css Contents/Resources/web/app.js Contents/Resources/web/index.html Contents/_CodeSignature/CodeResources " ] \
    && [ -z "$(find "$b" -type l)" ] && [ "$(stat -f %Lp "$b/$EXE_REL")" = 755 ]
  verdict "bundle.layout $name" $? "$files"
done
[ "$(lipo -archs "$ROOT/packages/darwin-arm64/app/$APPN/$EXE_REL")" = arm64 ] && [ "$(lipo -archs "$ROOT/packages/darwin-x64/app/$APPN/$EXE_REL")" = x86_64 ]
verdict bundle.one-slice-per-package $? "arm64: $(lipo -archs "$ROOT/packages/darwin-arm64/app/$APPN/$EXE_REL" 2>&1), x64: $(lipo -archs "$ROOT/packages/darwin-x64/app/$APPN/$EXE_REL" 2>&1)"
grep -q '<script>' "$PKG/Contents/Resources/web/index.html"; [ $? = 1 ] && ! grep -q 'eval(' "$PKG/Contents/Resources/web/app.js"
verdict web.no-inline-code $? "index.html has no inline script; app.js has no eval"
# The committed hashes are those of the package bundles, file for file.
node -e '
  const fs = require("fs"), path = require("path"), crypto = require("crypto");
  const src = fs.readFileSync(process.argv[1], "utf8"); const root = process.argv[2]; let bad = [], n = 0;
  for (const arch of ["arm64", "x64"]) {
    const block = src.split(`\x27${arch}\x27: {`)[1]?.split("},")[0] ?? "";
    const want = Object.fromEntries([...block.matchAll(/\x27([^\x27]+)\x27: \x27([0-9a-f]{64})\x27/g)].map(m => [m[1], m[2]]));
    const app = path.join(root, "packages", "darwin-" + arch, "app", "Load Secrets.app");
    const walk = (d, r = "") => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name), r + e.name + "/") : [r + e.name]);
    const files = walk(app).sort();
    if (JSON.stringify(files) !== JSON.stringify(Object.keys(want).sort())) bad.push(arch + ": file set");
    for (const f of files) { n++; if (crypto.createHash("sha256").update(fs.readFileSync(path.join(app, f))).digest("hex") !== want[f]) bad.push(arch + ": " + f); }
  }
  console.log(JSON.stringify({ files: n, bad })); process.exit(bad.length ? 1 : 0)
' "$ROOT/src/native/window-hashes.ts" "$ROOT" >"$WORK/hashes.out"
verdict hashes.window-hashes-ts-matches-packages $? "$(cat "$WORK/hashes.out")"

# Real socket audit tokens and dynamic signatures; never asks for Touch ID or reads a vault.
node "$HERE/test/attestation.mjs" "$ROOT" "$WORK" >"$WORK/attestation.jsonl" 2>"$WORK/attestation.err"
verdict native-window-attestation $? "$(cat "$WORK/attestation.jsonl" "$WORK/attestation.err")"

# ------------------------------------------------------------------------------------------- selftests (in-process)
selftest() { # label exe snapshots-dir [prefix...]
  local label="$1" exe="$2" snaps="$3"; shift 3
  local h; h="$(newhome)"
  start_fake "$h" || { failc "$label.fake-daemon"; return; }
  mkdir -p "$snaps"
  "$@" "$exe" selftest --home "$h" --snapshots "$snaps" --label "$label" 2>"$WORK/$label.err" \
    | node "$HERE/test/report.mjs" "$RESULTS" "$WORK/$label.jsonl"
  local rc=${PIPESTATUS[0]}
  kill "$FAKE_PID" 2>/dev/null
  verdict "$label.selftest-exit" "$rc" "exit $rc"
}
say "-- selftest: the dev bundle (snapshots -> native/window/snapshots/)"
selftest dev "$DEV/$EXE_REL" "$SNAPS"
say "-- selftest: the $PKG_ARCH package bundle"
selftest pkg "$PKG/$EXE_REL" "$WORK/snaps-pkg"
if [ "$PKG_ARCH" = arm64 ] && arch -x86_64 /usr/bin/true 2>/dev/null; then
  say "-- selftest: the x64 package bundle under Rosetta"
  selftest x64 "$X64/$EXE_REL" "$WORK/snaps-x64" arch -x86_64
else
  info x64 "skipped (no Rosetta, or already the host arch)"
fi
ident="$(grep '"pkg.host.webcontent"' "$WORK/pkg.jsonl")"
[ "$(jget "$ident" detail.localizedName)" = "Load Secrets" ] && [ "$(jget "$ident" detail.bundleId)" = com.load-secrets.window ]
verdict bundle.identity $? "localizedName=$(jget "$ident" detail.localizedName) bundleId=$(jget "$ident" detail.bundleId) (what the Dock, the menu bar and Cmd-Tab show)"

# -------------------------------------------------------------------------------------------------- single instance
say "-- single instance: window.lock + window.sock (offscreen host, test hooks)"
H="$(newhome)"
start_fake "$H"
EXE="$PKG/$EXE_REL"
serve "$EXE" "$H" "$WORK/serve.out"; verdict si.instance-up $? "$(grep '"serving"' "$WORK/serve.out" | head -1 | cut -c1-160)"
HOSTPID="$SERVE_PID"

# Exercise the shipped Radix Tooltip in production WebKit, under the real lsw:// CSP. The test hook only delivers
# DOM input events: the tooltip itself comes from the sealed app.js/app.css, without dev-server CSS injection.
node >"$WORK/tooltip-call.json" <<'NODE'
const js = `
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const until = async (test, ms = 2000) => {
    const deadline = Date.now() + ms;
    do { if (test()) return true; await pause(25); } while (Date.now() < deadline);
    return test(); // Hidden WebKit can defer a timer beyond the deadline; observe its completed work once more.
  };
  if (!await until(() => document.querySelector('[data-testid=default-env]'), 4000)) {
    return { ok: false, reason: 'default environment badge did not load' };
  }
  const badge = document.querySelector('[data-testid=default-env]');
  const search = document.querySelector('[data-testid=search]');
  const violations = [];
  const record = event => violations.push(event.effectiveDirective + ' ' + event.blockedURI);
  const styles = document.querySelectorAll('style').length;
  document.addEventListener('securitypolicyviolation', record);
  const content = () => document.querySelector('[data-slot=tooltip-content][role=tooltip]');
  // This deliberately invisible host has document.hidden=true: WebKit pauses CSS timelines and their end events.
  // Complete only the tooltip's shipped animation, without adding a stylesheet or changing its production styles.
  const untilTooltip = test => until(() => {
    const tip = content();
    if (document.hidden && tip) {
      for (const animation of tip.getAnimations()) animation.finish();
      if (tip.dataset.state === 'closed') tip.dispatchEvent(new AnimationEvent('animationend', {
        animationName: getComputedStyle(tip).animationName, bubbles: true,
      }));
    }
    return test();
  });
  const visible = () => {
    const tip = content();
    if (!tip || tip.dataset.state === 'closed') return false;
    const rect = tip.getBoundingClientRect(), css = getComputedStyle(tip);
    return tip.textContent === 'Default environment for secrets run'
      && rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.top >= 0
      && rect.right <= innerWidth && rect.bottom <= innerHeight
      && css.visibility === 'visible' && css.opacity === '1'
      && css.backgroundColor !== 'rgba(0, 0, 0, 0)' && css.fontSize === '12px';
  };
  const escape = target => target.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Escape', bubbles: true, cancelable: true,
  }));
  try {
    search?.focus();
    const anchor = badge.getBoundingClientRect();
    badge.dispatchEvent(new PointerEvent('pointermove', { pointerType: 'mouse', bubbles: true,
      clientX: anchor.x + anchor.width / 2, clientY: anchor.y + anchor.height / 2 }));
    const hover = await untilTooltip(visible);
    const hoverText = content()?.textContent ?? null;
    await pause(50); // Allow the mounted Radix layer's document listeners to subscribe before the next input.
    escape(badge);
    const hoverClosed = await untilTooltip(() => !content() && !badge.hasAttribute('aria-describedby'));
    badge.focus();
    // .focus() sets activeElement but the prohibited, non-key test window does not receive a native focusin event.
    if (document.hidden) badge.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    const focus = await untilTooltip(visible);
    const described = !!content()?.id && badge.getAttribute('aria-describedby') === content().id;
    await pause(50);
    escape(badge);
    const focusClosed = await untilTooltip(() => !content() && !badge.hasAttribute('aria-describedby'));
    const focusRetained = document.activeElement === badge;
    await pause(100); // Let WebKit dispatch any asynchronous CSP violation events.
    const noInjectedStyle = document.querySelectorAll('style').length === styles;
    const production = location.protocol === 'lsw:';
    return { ok: production && hover && hoverClosed && focus && described && focusClosed && focusRetained
        && noInjectedStyle && violations.length === 0,
      production, offscreenAnimationCompletion: document.hidden, hover, hoverText, hoverClosed, focus, described, focusClosed, focusRetained,
      noInjectedStyle, violations };
  } finally {
    document.removeEventListener('securitypolicyviolation', record);
    search?.focus();
  }
`;
process.stdout.write(JSON.stringify({ v: 1, type: 'eval', js }));
NODE
tooltip_reply="$(sock "$H" "$(cat "$WORK/tooltip-call.json")")"
[ "$(jget "$tooltip_reply" type)" = eval ] && [ "$(jget "$tooltip_reply" result.ok)" = true ]
verdict web.tooltip-production-csp $? "$tooltip_reply"

# A malformed session reply must take the same fail-closed path as every other agent response. Restore the
# fixture immediately, even when the host call fails, so later polling and single-instance checks stay isolated.
printf 'session-leak\n' >"$H/fake-mode"
session_reply="$(sock "$H" '{"v":1,"type":"eval","js":"return await window.webkit.messageHandlers.secrets.postMessage({call:\"window_session\",action:\"status\"})"}')"
printf 'normal\n' >"$H/fake-mode"
node - "$session_reply" <<'NODE'
const wire = process.argv[2];
const outer = JSON.parse(wire), reply = outer.result;
const value = 'postgres://app:FAKE-VALUE-7f3a9c@db.internal/api';
const markers = [value, Buffer.from(value).toString('base64'), 'lst_FAKETOKENfaketokenFAKETOKENfaketokenFAKE0'];
const noSecrets = markers.every(marker => !wire.includes(marker))
  && !/"(?:value|values|passphrase|token|auth)"\s*:/.test(wire);
const refused = outer.type === 'eval' && reply?.ok === false && reply.error?.code === 'internal';
process.exit(refused && noSecrets ? 0 : 1);
NODE
verdict bridge.session-response-filter $? "$session_reply"

[ "$(stat -f %Lp "$H/window.sock")" = 600 ] && [ "$(stat -f %Lp "$H")" = 700 ] && [ "$(stat -f %Su "$H/window.sock")" = "$(id -un)" ]
verdict si.socket-permissions $? "window.sock $(stat -f %Lp "$H/window.sock") $(stat -f %Su "$H/window.sock"), home $(stat -f %Lp "$H")"
lsof -nP -a -p "$HOSTPID" -i >"$WORK/lsof-i" 2>/dev/null; [ ! -s "$WORK/lsof-i" ]
verdict si.no-network-port $? "lsof -i on the host: $(wc -l <"$WORK/lsof-i" | tr -d ' ') lines"
r="$(sock "$H" '{"v":1,"type":"show","selection":{"kind":"project","projectId":"22222222-2222-4222-8222-222222222222"},"agentCommand":["'"$NODE"'","/opt/load-secrets/dist/agent/main.js"]}')"
st=""; for i in $(seq 1 40); do st="$(sock "$H" '{"v":1,"type":"state"}')"; [ "$(jget "$st" page.project)" = billing ] && break; sleep 0.2; done
saved="$(cat "$H/window.json" 2>/dev/null)"
[ "$(jget "$r" type)" = ok ] && [ "$(jget "$r" pid)" = "$HOSTPID" ] && [ "$(jget "$st" page.project)" = billing ] \
  && [ "$(jget "$saved" agentCommand)" = '["'"$NODE"'","/opt/load-secrets/dist/agent/main.js"]' ] && [ "$(stat -f %Lp "$H/window.json")" = 600 ]
verdict si.show-selects-and-saves-agent-command $? "reply $r; page project=$(jget "$st" page.project); window.json $(stat -f %Lp "$H/window.json") $saved"
sock "$H" '{"v":1,"type":"show","selection":{"kind":"create","name":"newthing","scope":{"kind":"repo","identity":"github.com/acme/newthing"}},"agentCommand":["'"$NODE"'","/x/main.js"]}' >/dev/null
for i in $(seq 1 40); do st="$(sock "$H" '{"v":1,"type":"state"}')"; [ -n "$(jget "$st" page.draft | grep newthing)" ] && break; sleep 0.2; done
case "$(jget "$st" page.draft)" in *newthing*) true ;; *) false ;; esac
verdict si.repo-without-project-selects-create $? "draft entry: $(jget "$st" page.draft)"
sock "$H" '{"v":1,"type":"snapshot","dark":false,"out":"'"$SNAPS/single-instance-create-project.png"'"}' >/dev/null
b1="$(sock "$H" '{"v":1,"type":"show","selection":{"kind":"project","projectId":"../x"},"agentCommand":["n","e"]}')"
b2="$(sock "$H" '{"v":2,"type":"show","selection":{"kind":"last"},"agentCommand":["n","e"]}')"
b3="$(sock "$H" '{"v":1,"type":"show","selection":{"kind":"last"},"agentCommand":[]}')"
b4="$(sock "$H" 'not json')"
[ "$(jget "$b1" type)" = error ] && [ "$(jget "$b2" type)" = error ] && [ "$(jget "$b3" type)" = error ] && [ "$(jget "$b4" type)" = error ]
verdict si.show-validation $? "bad project id: $(jget "$b1" message); v2: $(jget "$b2" message); empty agentCommand: $(jget "$b3" message); not JSON: $(jget "$b4" message)"

before="$(instances "$H")"
r2="$(cd /tmp && "$EXE" serve --home "$H" --offscreen 2>/dev/null)"; rc=$?
after="$(instances "$H")"
[ $rc = 0 ] && [ "$(jget "$r2" event)" = handed_off ] && [ "$(jget "$r2" reply.type)" = ok ] && [ "$before" = 1 ] && [ "$after" = 1 ]
verdict si.second-instance-hands-off $? "second copy exit $rc before any UI, instances before/after: $before/$after; $(echo "$r2" | cut -c1-100)"
acts="$(grep -c '"event":"activate"' "$WORK/serve.out")"; called="$(grep '"event":"activate"' "$WORK/serve.out" | grep -c '"called":true')"
st="$(sock "$H" '{"v":1,"type":"state"}')"
[ "$acts" -ge 3 ] && [ "$called" = 0 ] && [ "$(jget "$st" appActive)" = false ] && [ "$(jget "$st" windowVisible)" = false ]
verdict si.activation-logged-not-taken $? "$acts activations requested, $called performed; appActive=$(jget "$st" appActive) windowVisible=$(jget "$st" windowVisible)"
# With HOME pointing into the work dir, "the default home" is a throwaway path: the real one is never named here.
FH="$WORK/fakehome"; mkdir -p "$FH/Library/Application Support/load-secrets"; chmod 700 "$FH/Library/Application Support/load-secrets"
( HOME="$FH" exec "$EXE" serve --home "$FH/Library/Application Support/load-secrets" --offscreen ) >"$WORK/defhome.out" 2>/dev/null &
DPID=$!; BG_PIDS+=("$DPID")
if wait_for 5 sh -c "! kill -0 $DPID"; then wait "$DPID" 2>/dev/null; rc=$?; else kill -9 "$DPID" 2>/dev/null; rc=0; fi
bad="$(head -1 "$WORK/defhome.out")"
[ $rc != 0 ] && case "$bad" in *"refused for the default home"*) true ;; *) false ;; esac
verdict si.test-modes-refuse-default-home $? "exit $rc: $(jget "$bad" message)"
info si.peer-uid "every connection's peer must have this uid (getpeereid); another uid's connection is closed unread (needs a second user to exercise: MANUAL)"
sock "$H" '{"v":1,"type":"quit"}' >/dev/null
wait_for 5 test ! -S "$H/window.sock"; verdict si.quit-removes-socket $? "instances now $(instances "$H")"

for i in 1 2 3; do ( (cd / && exec "$EXE" serve --home "$H" --offscreen --test-hooks --snapshots "$WORK/snaps") >"$WORK/race$i.out" 2>/dev/null & ); done
wait_for 15 sh -c "grep -l serving $WORK/race?.out >/dev/null && [ \$(grep -l handed_off $WORK/race?.out | wc -l) -ge 2 ]"
servers="$(grep -l '"serving"' "$WORK"/race?.out | wc -l | tr -d ' ')"; handed="$(grep -l '"handed_off"' "$WORK"/race?.out | wc -l | tr -d ' ')"
[ "$servers" = 1 ] && [ "$handed" = 2 ] && [ "$(instances "$H")" = 1 ]; verdict si.race-three-starts $? "serving=$servers handed_off=$handed alive=$(instances "$H")"

pkill -9 -f -- "serve --home $H "
wait_for 5 sh -c "[ \$(pgrep -f -- 'serve --home $H ' | wc -l) -eq 0 ]"
stale=$([ -S "$H/window.sock" ] && echo present || echo absent)
serve "$EXE" "$H" "$WORK/stale.out"; ok=$?
r4="$(sock "$H" '{"v":1,"type":"show","selection":{"kind":"last"},"agentCommand":["'"$NODE"'","/x/main.js"]}')"
[ $ok = 0 ] && [ "$(jget "$r4" type)" = ok ]; verdict si.stale-socket-after-crash $? "socket after kill -9: $stale; the next instance took the lock, unlinked, bound and answers"
sock "$H" '{"v":1,"type":"quit"}' >/dev/null; wait_for 5 test ! -S "$H/window.sock"
kill "$FAKE_PID" 2>/dev/null

# ------------------------------------------------------------------------------------- agent start from the saved command
say "-- agent start: the host runs only the saved command, in the helper's launcher-check form"
L="$WORK/repo"
mkdir -p "$L/native/window/bin" "$L/dist/agent" "$L/src/agent" "$L/node_modules/tsx/dist" "$L/native/helper/bin" "$L/elsewhere"
ditto "$DEV" "$L/native/window/bin/$APPN"
cp "$HERE/test/fake-daemon.mjs" "$L/dist/agent/main.js"
cp "$HERE/test/fake-daemon.mjs" "$L/src/agent/main.ts"
cp "$HERE/test/fake-daemon.mjs" "$L/elsewhere/main.js"
printf '{"type":"module"}\n' >"$L/package.json"
printf 'export {}\n' >"$L/node_modules/tsx/dist/loader.mjs"
printf 'export {}\n' >"$L/evil-loader.mjs"
HELPER_BIN="$ROOT/native/helper/bin/load-secrets-helper"
[ -x "$HELPER_BIN" ] && cp "$HELPER_BIN" "$L/native/helper/bin/load-secrets-helper"
LEXE="$L/native/window/bin/$APPN/$EXE_REL"
H2="$(newhome)"
# The host's own environment carries NODE_OPTIONS, a DYLD_ variable and an unrelated secret: none may reach the agent.
( cd / && exec env NODE_OPTIONS=--no-warnings DYLD_TEST_MARKER=1 SECRET_IN_HOST_ENV=do-not-pass LOAD_SECRETS_HELPER=none \
    "$LEXE" serve --home "$H2" --offscreen --test-hooks --snapshots "$SNAPS" ) >"$WORK/agent-serve.out" 2>&1 &
BG_PIDS+=("$!"); LPID=$!
wait_for 15 grep -q '"serving"' "$WORK/agent-serve.out"
call_status() { sock "$1" '{"v":1,"type":"eval","js":"return JSON.stringify(await window.webkit.messageHandlers.secrets.postMessage({call:\"request\",body:{type:\"status\"}}))"}'; }
for cmd in \
  '["'"$NODE"'","'"$L/elsewhere/main.js"'"]' \
  '["'"$NODE"'","'"$L/dist/agent/main.js"'","extra"]' \
  '["'"$NODE"'","--no-warnings","'"$L/dist/agent/main.js"'"]' \
  '["'"$NODE"'","--import","'"$L/evil-loader.mjs"'","'"$L/src/agent/main.ts"'"]' \
  '["'"$NODE"'","--require","'"$L/node_modules/tsx/dist/loader.mjs"'","'"$L/src/agent/main.ts"'"]' \
  '["/bin/sh","'"$L/dist/agent/main.js"'"]' \
  '["relative/node","'"$L/dist/agent/main.js"'"]' ; do
  sock "$H2" '{"v":1,"type":"show","selection":{"kind":"last"},"agentCommand":'"$cmd"'}' >/dev/null
  r="$(call_status "$H2")"
  res="$(jget "$r" result)"
  [ ! -e "$H2/fake-agent-start.json" ] && [ "$(jget "$res" error.code)" = agent_unavailable ] && [ "$(jget "$res" error.hints)" = '["secrets window"]' ]
  verdict "agent.refuses $(echo "$cmd" | sed "s|$L|<repo>|g; s|$NODE|<node>|g")" $? "page got: $(jget "$res" error.message)"
done
st="$(sock "$H2" '{"v":1,"type":"state"}')"
[ "$(jget "$st" agentStarts)" = 0 ] && [ "$(jget "$st" page.agentDown)" = true ] && case "$(jget "$st" page.agentDownText)" in *"Start it once from a terminal: secrets window"*) true ;; *) false ;; esac
verdict agent.down-says-start-it-from-a-terminal $? "starts=$(jget "$st" agentStarts) page: $(jget "$st" page.agentDownText | cut -c1-110)"
sock "$H2" '{"v":1,"type":"snapshot","dark":false,"out":"'"$SNAPS/window-agent-down-light.png"'"}' >/dev/null

sock "$H2" '{"v":1,"type":"show","selection":{"kind":"last"},"agentCommand":["'"$NODE"'","'"$L/dist/agent/main.js"'"]}' >/dev/null
r="$(call_status "$H2")"; res="$(jget "$r" result)"
wait_for 5 test -s "$H2/fake-agent-start.json"
start="$(cat "$H2/fake-agent-start.json" 2>/dev/null || echo '{}')"
APID="$(jget "$start" pid)"; [ -n "$APID" ] && [ "$APID" != undefined ] && BG_PIDS+=("$APID")
node -e '
  const s = JSON.parse(process.argv[1]), [node, entry, home, hostPid] = process.argv.slice(2);
  const allowed = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_[A-Z_]+|LOAD_SECRETS_HOME|LOAD_SECRETS_AGENT_ORIGIN|LOAD_SECRETS_HELPER|__CF_USER_TEXT_ENCODING)$/;
  const extra = Object.keys(s.env).filter(k => !allowed.test(k));
  const ok = JSON.stringify(s.argv) === JSON.stringify([node, entry]) && s.execArgv.length === 0 && extra.length === 0
    && s.env.LOAD_SECRETS_HOME === home && s.env.LOAD_SECRETS_AGENT_ORIGIN === "gui" && s.env.LOAD_SECRETS_HELPER === "none"
    && !("NODE_OPTIONS" in s.env) && !Object.keys(s.env).some(k => k.startsWith("DYLD_")) && s.cwd === "/" && String(s.ppid) === hostPid;
  console.log(JSON.stringify({ ok, argv: s.argv, envKeys: Object.keys(s.env).sort(), extra, cwd: s.cwd, ppid: s.ppid }));
  process.exit(ok ? 0 : 1)
' "$start" "$NODE" "$L/dist/agent/main.js" "$H2" "$LPID" >"$WORK/agent-start.out"
verdict agent.started-as-node-entry-with-allow-listed-env $? "$(sed "s|$L|<repo>|g; s|$WORK|<work>|g" "$WORK/agent-start.out" | cut -c1-400)"
[ "$(jget "$res" ok)" = true ] && [ "$(jget "$res" response.type)" = status ]
verdict agent.request-answered-after-start $? "the status that found no agent was answered once it started"
[ "$(ps -o pgid= -p "$APID" | tr -d ' ')" = "$APID" ]; verdict agent.detached-own-session $? "agent pgid $(ps -o pgid= -p "$APID" | tr -d ' ') = its pid (setsid)"
if [ -x "$L/native/helper/bin/load-secrets-helper" ]; then
  [ "$(jget "$start" launcher.ok)" = true ]
  verdict agent.passes-the-helpers-launcher-check $? "launcher-check run by the started agent: $(jget "$start" launcher)"
else
  info agent.passes-the-helpers-launcher-check "skipped: native/helper/bin/load-secrets-helper is not built"
fi
sock "$H2" '{"v":1,"type":"quit"}' >/dev/null; wait_for 5 test ! -S "$H2/window.sock"
kill -0 "$APID" 2>/dev/null; verdict agent.outlives-the-window $? "the agent (pid $APID) still runs after the window quit"
kill "$APID" 2>/dev/null

# The dev tsx form: node --import <repo>/node_modules/tsx/dist/loader.mjs <repo>/src/agent/main.ts (loader as a file: URL).
H3="$(newhome)"
printf '{"lastProjectId":null,"agentCommand":["%s","--import","file://%s","%s"]}\n' "$NODE" "$L/node_modules/tsx/dist/loader.mjs" "$L/src/agent/main.ts" >"$H3/window.json"
chmod 600 "$H3/window.json"
( cd / && exec "$LEXE" serve --home "$H3" --offscreen --test-hooks --snapshots "$WORK/snaps" ) >"$WORK/agent-ts.out" 2>&1 &
BG_PIDS+=("$!")
wait_for 15 grep -q '"serving"' "$WORK/agent-ts.out"
r="$(call_status "$H3")"
wait_for 5 test -s "$H3/fake-agent-start.json"
start="$(cat "$H3/fake-agent-start.json" 2>/dev/null || echo '{}')"
APID="$(jget "$start" pid)"; [ -n "$APID" ] && [ "$APID" != undefined ] && BG_PIDS+=("$APID")
[ "$(jget "$start" execArgv)" = '["--import","'"$L/node_modules/tsx/dist/loader.mjs"'"]' ] && [ "$(jget "$start" argv)" = '["'"$NODE"'","'"$L/src/agent/main.ts"'"]' ] \
  && { [ ! -x "$L/native/helper/bin/load-secrets-helper" ] || [ "$(jget "$start" launcher.ok)" = true ]; }
verdict agent.dev-tsx-form-from-window-json $? "execArgv $(jget "$start" execArgv | sed "s|$L|<repo>|g"), launcher $(jget "$start" launcher)"
sock "$H3" '{"v":1,"type":"quit"}' >/dev/null; wait_for 5 test ! -S "$H3/window.sock"
kill "$APID" 2>/dev/null

# A package bundle derives its agent from its own installation: <root>/dist/agent/main.js.
P="$WORK/pkgroot"
mkdir -p "$P/node_modules/@load-secrets/darwin-$PKG_ARCH/app" "$P/dist/agent"
ditto "$PKG" "$P/node_modules/@load-secrets/darwin-$PKG_ARCH/app/$APPN"
cp "$HERE/test/fake-daemon.mjs" "$P/dist/agent/main.js"; printf '{"type":"module"}\n' >"$P/package.json"
H4="$(newhome)"
printf '{"lastProjectId":null,"agentCommand":["%s","%s"]}\n' "$NODE" "$P/dist/agent/main.js" >"$H4/window.json"; chmod 600 "$H4/window.json"
( cd / && exec "$P/node_modules/@load-secrets/darwin-$PKG_ARCH/app/$APPN/$EXE_REL" serve --home "$H4" --offscreen --test-hooks --snapshots "$WORK/snaps" ) >"$WORK/agent-pkg.out" 2>&1 &
BG_PIDS+=("$!")
wait_for 15 grep -q '"serving"' "$WORK/agent-pkg.out"
call_status "$H4" >/dev/null
wait_for 5 test -s "$H4/fake-agent-start.json"; ok=$?
start="$(cat "$H4/fake-agent-start.json" 2>/dev/null || echo '{}')"
APID="$(jget "$start" pid)"; [ -n "$APID" ] && [ "$APID" != undefined ] && BG_PIDS+=("$APID")
[ $ok = 0 ] && [ "$(jget "$start" argv)" = '["'"$NODE"'","'"$P/dist/agent/main.js"'"]' ]
verdict agent.package-layout-root-dist-entry $? "argv $(jget "$start" argv | sed "s|$WORK|<work>|g")"
sock "$H4" '{"v":1,"type":"quit"}' >/dev/null; wait_for 5 test ! -S "$H4/window.sock"
kill "$APID" 2>/dev/null

# ------------------------------------------------------------------------------------------------- npm round trip
NP="$WORK/npm"; mkdir -p "$NP/pkg"
ditto "$ROOT/packages/darwin-$PKG_ARCH" "$NP/pkg"
rm -rf "$NP/pkg/bin"
tgz="$(cd "$NP/pkg" && npm pack --silent --pack-destination "$NP" 2>/dev/null | tail -1)"
mkdir -p "$NP/unpacked" && tar -xzf "$NP/$tgz" -C "$NP/unpacked"
U="$NP/unpacked/package/app/$APPN"
codesign --verify --strict --deep "$U" 2>"$NP/err"; v=$?
ver="$("$U/$EXE_REL" version 2>/dev/null)"
[ $v = 0 ] && [ "$(jget "$ver" bundleId)" = com.load-secrets.window ] && [ "$(stat -f %Lp "$U/$EXE_REL")" = 755 ]
verdict npm.pack-roundtrip $? "tarball $(stat -f %z "$NP/$tgz" 2>/dev/null) bytes; signature after unpack: $([ $v = 0 ] && echo valid || cat "$NP/err"); exec mode $(stat -f %Lp "$U/$EXE_REL")"

# ----------------------------------------------------------------------------------------------- persistence, cleanup
written=""
for id in $IDS; do
  for d in "$HOME/Library/WebKit/$id" "$HOME/Library/Caches/$id" "$HOME/Library/HTTPStorages/$id" "$HOME/Library/HTTPStorages/$id.binarycookies" \
           "$HOME/Library/Saved Application State/$id.savedState" "$HOME/Library/Preferences/$id.plist"; do
    [ -e "$d" ] && ! grep -qxF "$d" "$WORK/preexisting" 2>/dev/null && written="$written $d"
  done
done
[ -z "$written" ]; verdict persistence.nothing-in-library $? "${written:-no WebKit data, cache, cookies, saved state or preferences for $IDS}"
for p in "${BG_PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
sleep 0.5
left="$(pgrep -fl -- "$WORK/" ; pgrep -fl "load-secrets-window selftest")"
[ -z "$left" ]; verdict cleanup.no-leftover-processes $? "${left:-none}"

crashes="$(find "$HOME/Library/Logs/DiagnosticReports" -name 'load-secrets-window*' -newer "$WORK/started" 2>/dev/null)"
[ -z "$crashes" ]; verdict no-crash-reports $? "${crashes:-no load-secrets-window crash report written during this run}"

p=$(grep -c '^PASS' "$RESULTS"); f=$(grep -c '^FAIL' "$RESULTS")
say "== $p PASS, $f FAIL"
grep '^FAIL' "$RESULTS" | sed 's/^/   /'
[ "$f" = 0 ]
