#!/bin/bash
# Non-interactive checks for locket-helper, helper protocol 2 (ARCHITECTURE §12, §18 "helper").
#
#   ./test.sh [path/to/locket-helper]     (default: native/helper/bin/locket-helper)
#
# Never shows a window or panel, never takes focus, never prompts (no Secure Enclave private-key use: se-agree only
# ever gets a bogus key blob, rejected before any UI, or is refused by the launcher check), never touches the general
# pasteboard (copy goes to a private named pasteboard). Every process it starts is killed before it exits.
# Needs node >= 18 and python3 on PATH. Exit status: 0 when every check passed.
#
# The release trust rules (docs/electron-app.md §5) need a Team ID, which an ad hoc build does not have. When swiftc
# and the sources are next to this script, four variants (-Onone, host arch) are compiled into the temporary directory
# in the background: TEAM (the fake Team ID TESTTEAM00) in the dev flavour and in the release flavour (-D LS_RELEASE,
# what build-app.mjs bundles), both also given a dev window pin, which they must ignore; and the dev flavour without
# TEAM, with the pin (the ad hoc dev window of §8.2) and without. The release launcher check and window attestation
# reach the code-signing step and refuse there (nothing here is signed by that team). The pin is the CDHash of a
# fixture bundle signed as the ad hoc dev app is (com.locket.app.dev, hardened runtime,
# packaging/entitlements/app-dev-adhoc.plist; a C program that only connects to a socket and waits, never a window),
# so the pin variant's attestation is also checked end to end. LSH_SKIP_TEAM_BUILD=1 skips the variants.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
HELPER="${1:-$HERE/bin/locket-helper}"
if [ ! -x "$HELPER" ]; then
  echo "helper not found at $HELPER; run $HERE/build.sh first" >&2
  exit 2
fi
HELPER="$(cd "$(dirname "$HELPER")" && pwd)/$(basename "$HELPER")"
command -v node >/dev/null || { echo "node is required" >&2; exit 2; }
command -v python3 >/dev/null || { echo "python3 is required" >&2; exit 2; }

# Short path: Unix socket paths are limited to 104 bytes.
TMP="$(mktemp -d /tmp/lshXXXXXX)"
PB_NAME="com.locket.helper-test.$$.$RANDOM"
BG_PIDS=()
cleanup() {
  for p in "${BG_PIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done
  printf '{"pasteboard":"%s","release":true}' "$PB_NAME" | "$HELPER" debug-read-pasteboard >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

# The pin fixture: Contents/MacOS/Electron connects to $LSH_SOCK, writes a line and waits for a signal. Its CDHash is
# PIN; without cc, codesign or the plist, a fixed PIN stands in and the end-to-end pin checks are skipped.
PIN="0123456789abcdef0123456789abcdef01234567"
PIN_FIXTURE=""
ADHOC_ENTITLEMENTS="$HERE/../../packaging/entitlements/app-dev-adhoc.plist"
if command -v cc >/dev/null && [ -f "$ADHOC_ENTITLEMENTS" ]; then
  fixture="$TMP/pin-fixture/Locket Dev.app"
  mkdir -p "$fixture/Contents/MacOS" "$fixture/Contents/Resources"
  cat >"$TMP/pin-window.c" <<'C'
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>
int main(void) {
  const char *path = getenv("LSH_SOCK");
  struct sockaddr_un addr = { .sun_family = AF_UNIX };
  if (path == NULL || strlen(path) >= sizeof addr.sun_path) return 2;
  strcpy(addr.sun_path, path);
  int s = socket(AF_UNIX, SOCK_STREAM, 0);
  if (s < 0 || connect(s, (struct sockaddr *)&addr, sizeof addr) != 0 || write(s, "hi\n", 3) != 3) return 1;
  for (;;) pause();
}
C
  cat >"$fixture/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>CFBundleExecutable</key>
	<string>Electron</string>
	<key>CFBundleIdentifier</key>
	<string>com.locket.app.dev</string>
	<key>CFBundleName</key>
	<string>Locket Dev</string>
	<key>CFBundlePackageType</key>
	<string>APPL</string>
</dict>
</plist>
PLIST
  printf 'sealed\n' >"$fixture/Contents/Resources/sealed.txt"
  if cc -o "$fixture/Contents/MacOS/Electron" "$TMP/pin-window.c" \
    && codesign --force --sign - --options runtime --entitlements "$ADHOC_ENTITLEMENTS" "$fixture" 2>/dev/null; then
    fixture_pin="$(codesign -dvvv "$fixture" 2>&1 | sed -n 's/^CDHash=//p')"
    if [[ "$fixture_pin" =~ ^[0-9a-f]{40}$ ]]; then PIN="$fixture_pin"; PIN_FIXTURE="$fixture"; fi
  fi
fi

TEAM_HELPER=""
TEAM_RELEASE_HELPER=""
PIN_HELPER=""
NOPIN_HELPER=""
TEAM_BUILD_PID=""
TEAM_RELEASE_BUILD_PID=""
PIN_BUILD_PID=""
NOPIN_BUILD_PID=""
if [ "${LSH_SKIP_TEAM_BUILD:-}" != 1 ] && command -v swiftc >/dev/null && [ -d "$HERE/Sources" ]; then
  mkdir -p "$TMP/team-src"
  for f in "$HERE"/Sources/*.swift; do [ "$(basename "$f")" = SigningTeam.swift ] || cp "$f" "$TMP/team-src/"; done
  # signing_team <file> <team literal> <pin literal>: a SigningTeam.swift as build.sh writes it.
  signing_team() {
    printf 'enum SigningTeam {\n    static let team: String? = %s\n    static let devWindowCDHash: String? = %s\n}\n' "$2" "$3" >"$1"
  }
  signing_team "$TMP/signing-team.swift" '"TESTTEAM00"' "\"$PIN\""
  signing_team "$TMP/signing-pin.swift" nil "\"$PIN\""
  signing_team "$TMP/signing-nopin.swift" nil nil
  # team_build <output> <log> <SigningTeam.swift> [swiftc flags…]
  team_build() {
    local out="$1" log="$2" signing="$3"; shift 3
    swiftc -Onone -swift-version 6 -target "$(uname -m)-apple-macos13.0" -module-name LocketHelper "$@" \
      -module-cache-path "$out-mc" -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$HERE/Info.plist" \
      -o "$out" "$TMP"/team-src/*.swift "$signing" >"$log" 2>&1
  }
  TEAM_HELPER="$TMP/team-helper"
  TEAM_RELEASE_HELPER="$TMP/team-release-helper"
  PIN_HELPER="$TMP/pin-helper"
  NOPIN_HELPER="$TMP/nopin-helper"
  team_build "$TEAM_HELPER" "$TMP/team-build.log" "$TMP/signing-team.swift" &
  TEAM_BUILD_PID=$!
  team_build "$TEAM_RELEASE_HELPER" "$TMP/team-release-build.log" "$TMP/signing-team.swift" -D LS_RELEASE &
  TEAM_RELEASE_BUILD_PID=$!
  team_build "$PIN_HELPER" "$TMP/pin-build.log" "$TMP/signing-pin.swift" &
  PIN_BUILD_PID=$!
  team_build "$NOPIN_HELPER" "$TMP/nopin-build.log" "$TMP/signing-nopin.swift" &
  NOPIN_BUILD_PID=$!
  BG_PIDS+=("$TEAM_BUILD_PID" "$TEAM_RELEASE_BUILD_PID" "$PIN_BUILD_PID" "$NOPIN_BUILD_PID")
fi

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   $1"; }
not_ok() { FAIL=$((FAIL + 1)); echo "FAIL $1"; [ -n "${2:-}" ] && printf '     %s\n' "$2"; }

# Runs a node script that prints `ok …` / `FAIL …` lines; counts them. A script that dies without printing its
# summary line (`# done`) counts as one failure.
node_checks() {
  local name="$1"; shift
  node "$@" 2>&1 | tee "$TMP/$name.out"
  PASS=$((PASS + $(grep -c '^ok' "$TMP/$name.out")))
  FAIL=$((FAIL + $(grep -c '^FAIL' "$TMP/$name.out")))
  if ! grep -q '^# done' "$TMP/$name.out"; then not_ok "$name: the check script did not finish"; fi
}

# call <subcommand> <request>  → OUT, ERR, CODE
call() {
  OUT="$(printf '%s' "$2" | "$HELPER" "$1" 2>"$TMP/stderr")"
  CODE=$?
  ERR="$(cat "$TMP/stderr")"
}

# Evaluates a JS boolean expression over r = JSON.parse(<the one stdout line>).
# b(s) = Buffer.from(s, 'base64'); canon(s) = s is canonical base64; keys(o) = its keys in order.
JS_CHECK='
const [out, expr] = process.argv.slice(1);
const lines = out.split("\n").filter(Boolean);
if (lines.length !== 1) { console.error(`expected exactly one stdout line, got ${lines.length}`); process.exit(1); }
let r;
try { r = JSON.parse(lines[0]); } catch { console.error("stdout is not JSON"); process.exit(1); }
const b = s => Buffer.from(s, "base64");
const canon = s => typeof s === "string" && s.length > 0 && b(s).toString("base64") === s;
const keys = o => Object.keys(o).join(",");
process.exit(new Function("r", "b", "canon", "keys", `return (${expr})`)(r, b, canon, keys) ? 0 : 1);
'

# check <description> <js-expression>: exit 0, one JSON line, expression true, stderr empty.
check() {
  if [ "$CODE" -ne 0 ]; then not_ok "$1" "exit $CODE; stdout: $OUT"; return; fi
  if ! node -e "$JS_CHECK" "$OUT" "$2" 2>"$TMP/check.err"; then
    not_ok "$1" "stdout: $OUT $(cat "$TMP/check.err")"; return
  fi
  if [ -n "$ERR" ]; then not_ok "$1" "unexpected stderr: $ERR"; return; fi
  ok "$1"
}

# expect_error <description> <subcommand> <request> <code>
expect_error() {
  call "$2" "$3"
  check "$1 → error $4" "r.type === 'error' && r.code === '$4' && typeof r.message === 'string' && keys(r) === 'type,code,message'"
}

# wait_exit <pid> <seconds>: waits for a background child, sets WAIT_CODE (124 = still running).
wait_exit() {
  local pid="$1" tenths=$(( $2 * 10 )) i=0
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt "$tenths" ]; do sleep 0.1; i=$((i + 1)); done
  if kill -0 "$pid" 2>/dev/null; then WAIT_CODE=124; return; fi
  wait "$pid"; WAIT_CODE=$?
}

# wait_line <file> <seconds>: waits until the file holds a complete line.
wait_line() {
  local i=0
  while [ "$i" -lt $(( $2 * 20 )) ]; do
    if [ -s "$1" ] && [ "$(tail -c 1 "$1" | od -An -c | tr -d ' ')" = '\n' ]; then return 0; fi
    sleep 0.05; i=$((i + 1))
  done
  return 1
}

expect_error "verify-agent requires a vault home" verify-agent '{}' bad_request
call verify-agent '{"home":"/"}'
check "verify-agent requires a connected stream" "r.type === 'error' && r.code === 'peer_unavailable'"

echo "# helper: $HELPER"
echo "# $(file -b "$HELPER")"
echo "# sha256 $(shasum -a 256 "$HELPER" | cut -d' ' -f1)"

echo "# version / available"
call version '{}'
check "version 0.5.0, protocol 2" "keys(r) === 'type,version,protocol' && r.type === 'version' && r.version === '0.5.0' && r.protocol === 2"
OUT="$("$HELPER" version </dev/null 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
check "version with empty stdin" "r.type === 'version'"
call available '{}'
check "available shape" "keys(r) === 'type,se,biometry,gui' && r.type === 'available' && typeof r.se === 'boolean' && ['touchID','none','other'].includes(r.biometry) && typeof r.gui === 'boolean'"
SE_AVAILABLE="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).se))' "$OUT")"
LIVE_GUI="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).gui))' "$OUT")"
if strings "$HELPER" | grep -A1 'CFBundleShortVersionString' | grep -q '<string>0.5.0</string>'; then
  ok "the embedded Info.plist says 0.5.0"
else
  not_ok "the embedded Info.plist says 0.5.0"
fi

echo "# GUI session: a locked screen counts as no GUI (debug-session, the decision of available and se-agree)"
call debug-session '{"session":{"kCGSSessionOnConsoleKey":true,"CGSSessionScreenIsLocked":true}}'
check "on the console with the screen locked → gui false" "keys(r) === 'type,gui,on_console,screen_locked' && r.type === 'session' && r.gui === false && r.on_console === true && r.screen_locked === true"
call debug-session '{"session":{"kCGSSessionOnConsoleKey":true,"CGSSessionScreenIsLocked":false}}'
check "on the console, screen unlocked → gui true" "r.gui === true"
call debug-session '{"session":{"kCGSSessionOnConsoleKey":true}}'
check "on the console, no lock key (unlocked) → gui true" "r.gui === true && r.screen_locked === false"
call debug-session '{"session":{"kCGSSessionOnConsoleKey":false}}'
check "not on the console → gui false" "r.gui === false"
call debug-session '{"session":{}}'
check "an empty session dictionary → gui false" "r.gui === false && r.on_console === false"
call debug-session '{}'
check "the live session: gui = on_console and not locked, and available agrees" "r.gui === (r.on_console && !r.screen_locked) && String(r.gui) === '$LIVE_GUI'"
expect_error "debug-session with a non-boolean value" debug-session '{"session":{"kCGSSessionOnConsoleKey":1}}' bad_request

echo "# sheet errors (debug-classify, the classification se-agree applies)"
classify() {
  call debug-classify "{\"domain\":\"$1\",\"code\":$2}"
  check "$3 → $4" "keys(r) === 'type,result' && r.type === 'classified' && r.result === '$4'"
}
classify com.apple.LocalAuthentication -4 "LAError.systemCancel (focus moved, screen locked)" auth_failed
classify com.apple.LocalAuthentication -2 "LAError.userCancel" cancelled
classify com.apple.LocalAuthentication -9 "LAError.appCancel (our timeout or SIGTERM)" cancelled
classify com.apple.LocalAuthentication -1 "LAError.authenticationFailed" auth_failed
classify com.apple.LocalAuthentication -8 "LAError.biometryLockout" auth_failed
classify CryptoTokenKit -4 "TKError.canceledByUser" cancelled
classify NSOSStatusErrorDomain -128 "errSecUserCanceled" cancelled
classify NSOSStatusErrorDomain -25293 "errSecAuthFailed" auth_failed
classify SomethingElse 1 "an unrelated error" agreement_failed
classify_chain() {
  call debug-classify "$1"
  check "$2 → $3" "keys(r) === 'type,result' && r.type === 'classified' && r.result === '$3'"
}
classify_chain '{"domain":"CryptoTokenKit","code":-4,"underlying":[{"domain":"com.apple.LocalAuthentication","code":-4}]}' \
  "TKError.canceledByUser wrapping LAError.systemCancel" auth_failed
classify_chain '{"domain":"NSOSStatusErrorDomain","code":-128,"underlying":[{"domain":"CryptoTokenKit","code":-4,"underlying":[{"domain":"com.apple.LocalAuthentication","code":-4}]}]}' \
  "errSecUserCanceled ← TKError.canceledByUser ← LAError.systemCancel" auth_failed
classify_chain '{"domain":"CryptoTokenKit","code":-4,"underlying":[{"domain":"SomethingElse","code":1},{"domain":"com.apple.LocalAuthentication","code":-4}]}' \
  "systemCancel among several underlying errors" auth_failed
classify_chain '{"domain":"CryptoTokenKit","code":-4,"underlying":[{"domain":"com.apple.LocalAuthentication","code":-2}]}' \
  "TKError.canceledByUser wrapping LAError.userCancel" cancelled

echo "# se-create (no prompt: creating a key never uses the private key)"
SCREEN_LOCKED="$(printf '{}' | "$HELPER" debug-session | node -e 'let t="";process.stdin.on("data",d=>t+=d).on("end",()=>process.stdout.write(String(JSON.parse(t).screen_locked)))')"
if [ "$SE_AVAILABLE" = "true" ] && [ "$SCREEN_LOCKED" = "true" ]; then
  # The key is created kSecAttrAccessibleWhenUnlockedThisDeviceOnly: while the screen is locked the Secure Enclave
  # refuses (errSecInteractionNotAllowed), without any prompt.
  call se-create '{}'
  check "se-create while the screen is locked → se_create_failed (no prompt)" "r.type === 'error' && r.code === 'se_create_failed'"
elif [ "$SE_AVAILABLE" = "true" ]; then
  call se-create '{}'
  check "se-create returns a 65-byte 0x04 public key and a blob" \
    "keys(r) === 'type,key_blob,public_key' && r.type === 'se_key' && canon(r.public_key) && b(r.public_key).length === 65 && b(r.public_key)[0] === 4 && canon(r.key_blob) && b(r.key_blob).length > 0"
  SE_PUB="$(node -e 'process.stdout.write(JSON.parse(process.argv[1]).public_key)' "$OUT")"
  if node -e '
    const crypto = require("node:crypto");
    const pub = Buffer.from(process.argv[1], "base64");
    const e = crypto.createECDH("prime256v1"); e.generateKeys();
    process.exit(e.computeSecret(pub).length === 32 ? 0 : 1);
  ' "$SE_PUB"; then ok "node createECDH accepts the SE public key"; else not_ok "node createECDH accepts the SE public key"; fi
else
  echo "skip se-create: no Secure Enclave on this machine"
fi

echo "# ECIES byte compatibility with node:crypto (test-agree, docs/m2-design.md §2; its answer is unchanged from protocol 1)"
cat >"$TMP/ecies.mjs" <<'JS'
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
const helper = process.argv[2];
const ok = m => console.log(`ok   ${m}`);
const fail = (m, d = "") => console.log(`FAIL ${m}${d ? "\n     " + d : ""}`);
const b64 = b => Buffer.from(b).toString("base64");
const pad32 = k => Buffer.concat([Buffer.alloc(32 - k.length), k]);
const N = Buffer.from("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", "hex");
const key = (pred = () => true) => {
  for (;;) {
    const e = crypto.createECDH("prime256v1"); e.generateKeys();
    const priv = pad32(e.getPrivateKey()), pub = e.getPublicKey();
    if (pred(priv, pub)) return { e, priv, pub };
  }
};
const agree = (privateKey, peer) => {
  const p = spawnSync(helper, ["test-agree"], { input: JSON.stringify({ private_key: b64(privateKey), peer_public_key: b64(peer) }) });
  if (p.status !== 0) throw new Error(`exit ${p.status}`);
  if (p.stderr.length) throw new Error(`stderr: ${p.stderr}`);
  const lines = p.stdout.toString().split("\n").filter(Boolean);
  if (lines.length !== 1) throw new Error(`${lines.length} stdout lines`);
  const r = JSON.parse(lines[0]);
  if (r.type !== "shared" || r.choice !== "once" || Object.keys(r).join() !== "type,shared_secret,choice") throw new Error(lines[0]);
  const s = Buffer.from(r.shared_secret, "base64");
  if (s.toString("base64") !== r.shared_secret || s.length !== 32) throw new Error(`bad shared_secret ${lines[0]}`);
  return s;
};
const SALT = Buffer.from("locket/se/v1"), AAD = Buffer.from("protector:se");
const kek = (shared, ephPub, recipientPub) =>
  Buffer.from(crypto.hkdfSync("sha256", shared, SALT, Buffer.concat([ephPub, recipientPub]), 32));
const wrap = (shared, ephPub, recipientPub, vaultKey) => {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", kek(shared, ephPub, recipientPub), nonce);
  c.setAAD(AAD);
  return { nonce, ct: Buffer.concat([c.update(vaultKey), c.final(), c.getAuthTag()]) };
};
const unwrap = (shared, ephPub, recipientPub, { nonce, ct }) => {
  const d = crypto.createDecipheriv("aes-256-gcm", kek(shared, ephPub, recipientPub), nonce);
  d.setAAD(AAD);
  d.setAuthTag(ct.subarray(ct.length - 16));
  return Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
};
const test = (name, fn) => { try { fn() ? ok(name) : fail(name); } catch (e) { fail(name, e.message); } };
const A = key(), B = key();
test("node A.computeSecret(B) == helper(B.priv, A.pub)  [node ephemeral → helper recipient]",
  () => A.e.computeSecret(B.pub).equals(agree(B.priv, A.pub)));
test("node B.computeSecret(A) == helper(A.priv, B.pub)  [helper ephemeral → node recipient]",
  () => B.e.computeSecret(A.pub).equals(agree(A.priv, B.pub)));
test("node wraps (HKDF + AES-256-GCM) to recipient R, helper agrees with R.priv, node unwraps", () => {
  const R = key(), E = key(), vaultKey = crypto.randomBytes(32);
  const w = wrap(E.e.computeSecret(R.pub), E.pub, R.pub, vaultKey);
  return w.ct.length === 48 && unwrap(agree(R.priv, E.pub), E.pub, R.pub, w).equals(vaultKey);
});
test("helper agrees as the ephemeral side, node wraps with it, node recipient unwraps", () => {
  const R = key(), E = key(), vaultKey = crypto.randomBytes(32);
  const w = wrap(agree(E.priv, R.pub), E.pub, R.pub, vaultKey);
  return unwrap(R.e.computeSecret(E.pub), E.pub, R.pub, w).equals(vaultKey);
});
test("tampered ciphertext is rejected after a helper agreement", () => {
  const R = key(), E = key();
  const w = wrap(E.e.computeSecret(R.pub), E.pub, R.pub, crypto.randomBytes(32));
  w.ct[5] ^= 1;
  try { unwrap(agree(R.priv, E.pub), E.pub, R.pub, w); return false; } catch { return true; }
});
const Z = key(priv => priv[0] === 0);
test("scalar with a leading zero byte (32-byte padded) agrees like node", () => Z.e.computeSecret(A.pub).equals(agree(Z.priv, A.pub)));
const X0 = key((priv, pub) => pub[1] === 0);
test("shared secret whose X starts with 0x00 is still 32 bytes on both sides", () => {
  const s = A.e.computeSecret(X0.pub);
  return s.length === 32 && s.equals(agree(A.priv, X0.pub)) && agree(X0.priv, A.pub)[0] === X0.e.computeSecret(A.pub)[0];
});
const one = Buffer.alloc(32); one[31] = 1;
test("scalar 1: shared secret = X of the peer", () => agree(one, B.pub).equals(B.pub.subarray(1, 33)));
const nMinus1 = Buffer.from(N); nMinus1[31] -= 1;
test("scalar n-1: shared secret = X of the peer", () => agree(nMinus1, B.pub).equals(B.pub.subarray(1, 33)));
console.log("# done");
JS
node_checks ecies "$TMP/ecies.mjs" "$HELPER"

echo "# watch: lock events (ready, stays up, exits at stdin EOF)"
mkfifo "$TMP/watch.in"
"$HELPER" watch <"$TMP/watch.in" >"$TMP/watch.out" 2>"$TMP/watch.err" &
WATCH_PID=$!
BG_PIDS+=("$WATCH_PID")
exec 3>"$TMP/watch.in"
printf '{}\n' >&3
if wait_line "$TMP/watch.out" 3; then
  OUT="$(head -n 1 "$TMP/watch.out")"; CODE=0; ERR=""
  check "watch writes {type:'ready'} first" "keys(r) === 'type' && r.type === 'ready'"
else
  not_ok "watch writes {type:'ready'} first" "no line within 3 s"
fi
sleep 0.3
if kill -0 "$WATCH_PID" 2>/dev/null; then ok "watch keeps running while stdin is open"; else not_ok "watch keeps running while stdin is open"; fi
exec 3>&-
wait_exit "$WATCH_PID" 2
if [ "$WAIT_CODE" -eq 0 ]; then ok "watch exits 0 within 2 s of stdin EOF"; else not_ok "watch exits 0 within 2 s of stdin EOF" "status $WAIT_CODE"; fi
if [ ! -s "$TMP/watch.err" ]; then ok "watch wrote nothing on stderr"; else not_ok "watch wrote nothing on stderr" "$(cat "$TMP/watch.err")"; fi
OUT="$(printf '{}' | "$HELPER" watch 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
check "watch with stdin already closed: ready, then exit 0" "r.type === 'ready'"
if node -e '
  const { spawn } = require("node:child_process");
  const p = spawn(process.argv[1], ["watch"], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "", t0 = 0;
  const fail = m => { console.error(m); p.kill(); process.exit(1); };
  const timer = setTimeout(() => fail("timeout: " + JSON.stringify(out)), 4000);
  p.stdout.on("data", d => {
    out += d;
    if (!t0 && out.includes("\n")) {
      if (JSON.parse(out.split("\n")[0]).type !== "ready") fail("first line " + out);
      t0 = Date.now();
      p.stdin.end();
    }
  });
  p.on("exit", code => {
    clearTimeout(timer);
    if (code !== 0 || !t0 || Date.now() - t0 > 2000) fail(`exit ${code} after ${Date.now() - t0} ms`);
    process.exit(0);
  });
  p.stdin.write("{}\n");
' "$HELPER"; then ok "watch under node spawn: ready, stdin.end() → exit 0 within 2 s"; else not_ok "watch under node spawn: ready, stdin.end() → exit 0 within 2 s"; fi

# Shared by the peer and watch_pid scripts: a Unix socket server in this process, a peer call with the accepted
# socket as fd 3, and a child process whose identity (pid, uniqueid) comes from that call.
cat >"$TMP/lib.mjs" <<'JS'
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
export const ok = m => console.log(`ok   ${m}`);
export const fail = (m, d = "") => console.log(`FAIL ${m}${d ? "\n     " + d : ""}`);
export const check = (m, cond, d = "") => (cond ? ok(m) : fail(m, d));
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const ITEM_KEYS = "pid,ppid,pidversion,uniqueid,puniqueid,start,uid,name,comm,path,argv0,script,env,markers,link";
/** Run `helper peer` with `socket` as fd 3; resolves {answer, line, code, stderr}, then resumes the socket. */
export function peer(helper, socket, markers) {
  return new Promise(resolve => {
    const c = spawn(helper, ["peer"], { stdio: ["pipe", "pipe", "pipe", socket] });
    let out = "", err = "";
    c.stdout.on("data", d => (out += d));
    c.stderr.on("data", d => (err += d));
    c.on("close", code => {
      if (!socket.destroyed) socket.resume();
      const line = out.split("\n").filter(Boolean);
      let answer = null;
      try { answer = JSON.parse(line[0]); } catch {}
      resolve({ answer, lines: line.length, code, stderr: err });
    });
    c.stdin.end(JSON.stringify({ markers }) + "\n");
  });
}
/** A server on dir/name; `accepted()` resolves with the next accepted socket. */
export async function server(dir, name = "s") {
  const sock = path.join(dir, name);
  const queue = [], waiters = [];
  const srv = net.createServer({ allowHalfOpen: true }, s => {
    s.pause();
    if (waiters.length) waiters.shift()(s); else queue.push(s);
  });
  await new Promise(r => srv.listen(sock, r));
  return { srv, sock, accepted: () => (queue.length ? Promise.resolve(queue.shift()) : new Promise(r => waiters.push(r))) };
}
/** A node child that connects to sock, writes a line, then idles (or exits when `exit`). */
export function client(sock, { exit = false, env = {} } = {}) {
  const code = `const s=require("net").connect(${JSON.stringify(sock)},()=>{s.write("hi\\n");${exit ? "s.end();process.exit(0)" : ""}});s.on("error",()=>{});setInterval(()=>{},1e9)`;
  return spawn(process.execPath, ["-e", code], { stdio: "ignore", env: { PATH: process.env.PATH, ...env } });
}
JS

echo "# peer: the kernel identity of a socket's peer (fd 3) and its verified chain to launchd"
cat >"$TMP/peer.mjs" <<'JS'
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { ok, fail, check, sleep, peer, server, client, ITEM_KEYS } from "./lib.mjs";
const [helper, dir] = process.argv.slice(2);
const children = [];
const orphans = [];
try {
  // 1. This script connects to its own server: the peer is this process, run by test.sh's bash.
  const { srv, sock, accepted } = await server(dir);
  const self = net.connect(sock);
  await new Promise(r => self.once("connect", r));
  self.write("hello\n");
  const s = await accepted();
  const sent = ["LSH_MARKER=yes", "LSH_ABSENT", "LSH_MARKER=no", "LSH_MARKER"];
  const { answer: r, lines, code, stderr } = await peer(helper, s, sent);
  check("peer answers one line, exit 0, nothing on stderr", lines === 1 && code === 0 && stderr === "", `${lines} lines, exit ${code}, ${stderr}`);
  check("answer keys include native window attestation, false for this Node client", r && Object.keys(r).join() === "type,peer,chain,complete,reason,nativeWindow,trustedCLI" && r.nativeWindow === false && r.trustedCLI === false, JSON.stringify(r)?.slice(0, 200));
  check("complete, reason null", r.complete === true && r.reason === null, `${r.complete} ${r.reason}`);
  check("peer (audit token): this process, our euid", r.peer.pid === process.pid && r.peer.euid === process.getuid() && r.peer.ruid === process.getuid()
    && Object.keys(r.peer).join() === "pid,pidversion,euid,egid,ruid,rgid,auid,asid", JSON.stringify(r.peer));
  const c = r.chain;
  check("every chain item has exactly the ProcessInfo keys, in order", c.every(i => Object.keys(i).join() === ITEM_KEYS), Object.keys(c[0]).join());
  check("chain[0] is this process with the token's pidversion, link peer", c[0].pid === process.pid && c[0].ppid === process.ppid
    && c[0].pidversion === r.peer.pidversion && c[0].link === "peer");
  check("chain[0].path is node's real path; argv0 as the parent set it; script is this script",
    c[0].path === fs.realpathSync(process.execPath) && c[0].argv0 === process.argv0 && c[0].script === process.argv[1],
    `${c[0].path} ${c[0].argv0} ${c[0].script}`);
  check("chain[0].start is this process's start time (µs)", Math.abs(c[0].start / 1000 - performance.timeOrigin) < 2000, `${c[0].start} vs ${performance.timeOrigin}`);
  check("chain[0]: env read, markers = the specs it matches, in the order sent", c[0].env === "read" && JSON.stringify(c[0].markers) === '["LSH_MARKER=yes","LSH_MARKER"]', JSON.stringify(c[0].markers));
  check("chain[1] is test.sh's shell (our parent), without markers", c[1].pid === process.ppid && c[1].link === "parent" && c[1].markers.length === 0 && ["read", "hidden"].includes(c[1].env)
    && c[1].script === null, JSON.stringify(c[1]));
  check("the shell /bin/bash (an Apple platform binary) shows no environment: hidden", c[1].path !== "/bin/bash" || c[1].env === "hidden", c[1].env);
  let links = true;
  for (let i = 1; i < c.length; i++) {
    const child = c[i - 1], parent = c[i];
    if (parent.link === "parent") links &&= child.ppid === parent.pid && child.puniqueid === parent.uniqueid;
    else if (parent.link === "adopted") links &&= parent.pid === 1 && child.ppid === 1;
    else links = false;
  }
  check("every link is verified (parent: ppid and puniqueid; adopted: launchd)", links);
  const last = c[c.length - 1];
  check("the chain ends at launchd (pid 1, uid 0, environment unreadable, no argv0, no markers)",
    last.pid === 1 && last.ppid === 0 && last.uid === 0 && last.name === "launchd" && last.env === "unreadable" && last.argv0 === null && last.markers.length === 0,
    JSON.stringify(last));
  check("launchd appears once, last", c.filter(i => i.pid === 1).length === 1);
  check("every string is at most 1024 bytes", c.every(i => ["name", "comm", "path", "argv0", "script"].every(k => i[k] === null || Buffer.byteLength(i[k]) <= 1024)));
  check("markers only on readable environments", c.every(i => i.markers.length === 0 || i.env === "read"));

  // The socket keeps flowing after the call (resumed): data, end and close still arrive, server.close completes.
  let received = "";
  const got = new Promise(res => s.on("data", d => { received += d; if (received.includes("ping")) res(true); }));
  self.write("ping");
  check("the accepted socket still receives data after the call (the line sent before it, then ping)",
    (await Promise.race([got, sleep(2000).then(() => false)])) && received === "hello\nping", JSON.stringify(received));
  const ended = new Promise(res => s.once("end", () => res(true)));
  const closed = new Promise(res => s.once("close", () => res(true)));
  self.end();
  check("the client's end reaches the server", await Promise.race([ended, sleep(2000).then(() => false)]));
  s.end();
  check("the socket closes", await Promise.race([closed, sleep(2000).then(() => false)]));
  const srvClosed = new Promise(res => srv.close(() => res(true)));
  check("server.close() completes", await Promise.race([srvClosed, sleep(3000).then(() => false)]));

  // 2. No markers sent: none reported.
  const b = await server(dir, "s2");
  const kid = client(b.sock, { env: { LSH_KID: "1" } });
  children.push(kid);
  const ks = await b.accepted();
  const { answer: k } = await peer(helper, ks, []);
  check("a child client: chain[0] is the child, chain[1] this script, no markers when none were sent",
    k.complete && k.chain[0].pid === kid.pid && k.chain[1].pid === process.pid && k.chain[1].uniqueid === c[0].uniqueid
    && k.chain.every(i => i.markers.length === 0), JSON.stringify(k).slice(0, 300));
  const { answer: k2 } = await peer(helper, ks, ["LSH_KID=1", "LSH_KID"]);
  check("markers matched on the client only (only the child has LSH_KID)",
    JSON.stringify(k2.chain[0].markers) === '["LSH_KID=1","LSH_KID"]' && k2.chain.slice(1).every(i => i.markers.length === 0),
    JSON.stringify(k2.chain.map(i => i.markers)));
  kid.kill("SIGKILL");
  await new Promise(r => kid.once("exit", r));
  ks.destroy();

  // 3. A client that exited before the capture: peer_gone, nothing else.
  const g = client(b.sock, { exit: true });
  children.push(g);
  const gs = await b.accepted();
  await new Promise(r => (g.exitCode !== null ? r() : g.once("exit", r)));
  await sleep(100);
  const { answer: gone, code: gcode } = await peer(helper, gs, []);
  check("a client that exited before the capture → complete false, peer_gone, no peer, no chain",
    gcode === 0 && gone.type === "peer" && gone.complete === false && gone.reason === "peer_gone" && gone.peer === null && gone.chain.length === 0,
    JSON.stringify(gone));
  gs.destroy();

  // 4. An adopted client (its parent exited after starting it, as for tmux servers and nohup): the chain is the
  // client and launchd, link adopted (the client's puniqueid still names the exited shell). The shell waits a moment
  // so that node has exec'd before it exits: an exec after the reparenting would record launchd as the parent.
  const orphanCode = `require("net").connect(${JSON.stringify(b.sock)},function(){this.write("hi\\n")}).on("error",()=>{});setInterval(()=>{},1e9)`;
  const sh = spawn("/bin/sh", ["-c", `"$0" -e "$1" </dev/null >/dev/null 2>&1 & echo $!; sleep 0.5`, process.execPath, orphanCode], { stdio: ["ignore", "pipe", "ignore"] });
  let orphanPid = 0;
  sh.stdout.on("data", d => (orphanPid = Number(String(d).trim())));
  await new Promise(r => sh.once("exit", r));
  orphans.push(orphanPid);
  const os_ = await b.accepted();
  await sleep(100);
  const { answer: adopted } = await peer(helper, os_, []);
  check("an orphaned client (tmux, nohup): [client, launchd], link adopted, complete",
    adopted.complete && adopted.chain.length === 2 && adopted.chain[0].pid === orphanPid && adopted.chain[0].ppid === 1
    && adopted.chain[1].pid === 1 && adopted.chain[1].link === "adopted", JSON.stringify(adopted).slice(0, 300));
  os_.destroy();
  await new Promise(r => b.srv.close(r));
} catch (e) {
  fail("peer checks threw", e.stack);
} finally {
  for (const k of children) try { k.kill("SIGKILL"); } catch {}
  for (const p of orphans) try { process.kill(p, "SIGKILL"); } catch {}
}
console.log("# done");
JS
LSH_MARKER=yes node_checks peer "$TMP/peer.mjs" "$HELPER" "$TMP"

# fd 3 that is not a connected AF_UNIX stream socket, made by python3 (dup2 onto fd 3).
cat >"$TMP/fd3.py" <<'PY'
import json, os, socket, subprocess, sys
helper, kind, path = sys.argv[1], sys.argv[2], sys.argv[3]
keep = None
if kind == "listening":
    keep = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); keep.bind(path); keep.listen(1); fd = keep.fileno()
elif kind == "inet":
    keep = socket.socket(socket.AF_INET, socket.SOCK_STREAM); fd = keep.fileno()
elif kind == "dgram":
    a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM); keep = (a, b); fd = a.fileno()
elif kind == "file":
    keep = open(path, "w"); fd = keep.fileno()
elif kind == "pair":
    a, b = socket.socketpair(socket.AF_UNIX, socket.SOCK_STREAM); keep = (a, b); fd = a.fileno()
os.dup2(fd, 3, inheritable=True)
r = subprocess.run([helper, "peer"], input=b'{"markers":[]}', capture_output=True, pass_fds=(3,))
answer = json.loads(r.stdout.decode().splitlines()[0])
if kind == "pair":
    answer = {"pid_is_me": answer.get("peer", {}).get("pid") == os.getpid(), "complete": answer.get("complete"),
              "chain1_is_parent": answer["chain"][1]["pid"] == os.getppid(), "script": answer["chain"][0]["script"]}
print(json.dumps(answer))
PY
fd3() {
  OUT="$(python3 "$TMP/fd3.py" "$HELPER" "$1" "$TMP/fd3-$1" 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
}
OUT="$(printf '{"markers":[]}' | "$HELPER" peer 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
check "peer without fd 3 → peer_unavailable, errno EBADF" "r.type === 'error' && r.code === 'peer_unavailable' && r.errno === 9 && keys(r) === 'type,code,errno,message'"
fd3 file;      check "fd 3 a regular file → peer_unavailable, errno ENOTSOCK" "r.code === 'peer_unavailable' && r.errno === 38"
fd3 inet;      check "fd 3 an AF_INET socket → peer_unavailable" "r.code === 'peer_unavailable' && r.errno === 47"
fd3 dgram;     check "fd 3 an AF_UNIX datagram socket → peer_unavailable" "r.code === 'peer_unavailable' && r.errno === 41"
fd3 listening; check "fd 3 a listening socket → peer_unavailable" "r.code === 'peer_unavailable' && r.errno === 22"
fd3 pair;      check "fd 3 a socketpair made by python3: the peer is the python process, chain[1] its parent" "r.pid_is_me && r.complete === true && r.chain1_is_parent && r.script.endsWith('fd3.py')"
expect_error "peer without markers" peer '{}' bad_request
expect_error "peer markers not a list" peer '{"markers":"AI_AGENT"}' bad_request
expect_error "peer 33 marker specs" peer "{\"markers\":[$(for i in $(seq 1 33); do printf '"M%s",' "$i"; done | sed 's/,$//')]}" bad_request
expect_error "peer marker spec starting with a digit" peer '{"markers":["1AI"]}' bad_request
expect_error "peer marker spec with a space in the name" peer '{"markers":["AI AGENT"]}' bad_request
expect_error "peer marker spec with a control character in the value" peer '{"markers":["AI=a\u0001"]}' bad_request
expect_error "peer marker spec over 256 bytes" peer "{\"markers\":[\"M=$(head -c 255 /dev/zero | tr '\0' v)\"]}" bad_request
expect_error "peer empty marker spec" peer '{"markers":[""]}' bad_request

echo "# watch: session-root exits (watch_pid / unwatch_pid / proc_exit)"
cat >"$TMP/watchpid.mjs" <<'JS'
import { spawn } from "node:child_process";
import { ok, fail, check, sleep, peer, server, client } from "./lib.mjs";
const [helper, dir] = process.argv.slice(2);
const children = [];
let w;
try {
  const b = await server(dir, "w");
  const identity = async kid => {
    const s = await b.accepted();
    const { answer } = await peer(helper, s, []);
    s.destroy();
    return { pid: answer.chain[0].pid, uniqueid: answer.chain[0].uniqueid };
  };
  const live = client(b.sock); children.push(live);
  const L = await identity(live);
  check("the live child's identity came from peer", L.pid === live.pid);
  const brief = client(b.sock); children.push(brief);
  const B = await identity(brief);
  brief.kill("SIGKILL");
  await new Promise(r => (brief.exitCode !== null || brief.signalCode !== null ? r() : brief.once("exit", r)));
  await sleep(50);

  w = spawn(helper, ["watch"], { stdio: ["pipe", "pipe", "pipe"] });
  const events = [];
  let buf = "", stderr = "";
  let readyAt = 0;
  w.stdout.on("data", d => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const o = JSON.parse(line);
      if (o.type === "ready") readyAt = Date.now(); else events.push({ ...o, raw: line, at: Date.now() });
    }
  });
  w.stderr.on("data", d => (stderr += d));
  const exited = new Promise(r => w.once("exit", (code, sig) => r({ code, sig })));
  // The request and a first watch_pid in one write, before ready: the line after {} is not lost.
  w.stdin.write("{}\n" + JSON.stringify({ op: "watch_pid", id: "early", pid: B.pid, uniqueid: B.uniqueid }) + "\n");
  const until = async (pred, ms = 3000) => { const t = Date.now() + ms; while (!pred() && Date.now() < t) await sleep(10); return pred(); };
  check("watch: ready", await until(() => readyAt > 0));
  const send = o => w.stdin.write((typeof o === "string" ? o : JSON.stringify(o)) + "\n");
  send({ op: "watch_pid", id: "a1", pid: L.pid, uniqueid: L.uniqueid });
  send({ op: "watch_pid", id: "a2", pid: L.pid, uniqueid: L.uniqueid });
  send({ op: "watch_pid", id: "wrong", pid: L.pid, uniqueid: L.uniqueid + 1 });
  send({ op: "watch_pid", id: "gone", pid: B.pid, uniqueid: B.uniqueid });
  send({ op: "watch_pid", id: "un", pid: L.pid, uniqueid: L.uniqueid });
  send({ op: "unwatch_pid", id: "un" });
  send("not json");
  send({ op: "watch_pid", id: "bad id", pid: L.pid, uniqueid: L.uniqueid });
  send({ op: "watch_pid", id: "x".repeat(65), pid: L.pid, uniqueid: L.uniqueid });
  send({ op: "watch_pid", id: "nopid", uniqueid: L.uniqueid });
  send({ op: "watch_pid", id: "badpid", pid: 0, uniqueid: L.uniqueid });
  send({ op: "watch_pid", id: "float", pid: L.pid + 0.5, uniqueid: L.uniqueid });
  send({ op: "frobnicate", id: "f1", pid: L.pid, uniqueid: L.uniqueid });
  await until(() => events.length >= 3);
  await sleep(300);
  const ids = events.map(e => `${e.id}:${e.why}`);
  check("a pid already gone (with the uniqueid it had) → gone at once, also when sent with the request", ids.includes("early:gone") && ids.includes("gone:gone"), ids.join(" "));
  check("a live pid under another uniqueid (a reused pid) → gone at once", ids.includes("wrong:gone"), ids.join(" "));
  check("nothing else fired before the kill (live watches, unwatched and malformed lines)", events.length === 3, ids.join(" "));
  check("proc_exit lines: exactly type, event, id, why", events.every(e => Object.keys(JSON.parse(e.raw)).join() === "type,event,id,why" && e.type === "event" && e.event === "proc_exit"));
  const killedAt = Date.now();
  live.kill("SIGKILL");
  await until(() => events.length >= 5);
  await sleep(300);
  const after = events.slice(3).map(e => `${e.id}:${e.why}`).sort();
  check("killing the watched child → proc_exit exit for each of its ids, once", JSON.stringify(after) === '["a1:exit","a2:exit"]', after.join(" "));
  check("proc_exit arrives within 1 s of the kill", events.slice(3).every(e => e.at - killedAt < 1000), String(events.slice(3).map(e => e.at - killedAt)));
  send({ op: "watch_pid", id: "a1", pid: L.pid, uniqueid: L.uniqueid });
  await until(() => events.length >= 6);
  check("watching it again afterwards → gone", events[5] && events[5].id === "a1" && events[5].why === "gone", JSON.stringify(events[5]));
  w.stdin.end();
  const ex = await Promise.race([exited, sleep(2000).then(() => null)]);
  check("watch exits 0 at stdin EOF, nothing on stderr", ex && ex.code === 0 && stderr === "", `${JSON.stringify(ex)} ${stderr}`);
  await new Promise(r => b.srv.close(r));
} catch (e) {
  fail("watch_pid checks threw", e.stack);
} finally {
  for (const k of children) try { k.kill("SIGKILL"); } catch {}
  try { w?.kill("SIGKILL"); } catch {}
}
console.log("# done");
JS
node_checks watchpid "$TMP/watchpid.mjs" "$HELPER" "$TMP"

echo "# launcher check (se-agree and launcher-check): only the locket agent of the helper's own installation"
# layout <helper-dir> <entry-dir>: a copy of the helper in <helper-dir> and the agent stand-in at <entry-dir>/main.js
# (it runs LSH_HELPER LSH_SUB with LSH_REQ_FILE on stdin and prints the answer; without LSH_HELPER, the helper and
# subcommand of lsh.json next to it, so that its environment can be exactly the agent's).
cat >"$TMP/main.js" <<'JS'
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const e = process.env;
const cfg = e.LSH_HELPER ? { helper: e.LSH_HELPER, sub: e.LSH_SUB, req: e.LSH_REQ_FILE } : JSON.parse(fs.readFileSync(require("node:path").join(__dirname, "lsh.json"), "utf8"));
const input = cfg.req ? fs.readFileSync(cfg.req) : "{}";
// LSH_VIA_SHELL: through a shell that stays the helper's parent (a compound command, so it does not exec the helper).
const via = e.LSH_VIA_SHELL ? ["/bin/sh", ["-c", '"$0" "$1"; status=$?; exit $status', cfg.helper, cfg.sub]] : [cfg.helper, [cfg.sub]];
const r = spawnSync(via[0], via[1], { input });
process.stdout.write(r.stdout);
process.stderr.write(r.stderr);
JS
make_layout() {
  mkdir -p "$1" "$2"
  cp "${3:-$HELPER}" "$1/locket-helper"
  cp "$TMP/main.js" "$2/main.js"
}
# Real paths throughout (/tmp is a link): the release entry is compared byte for byte with BUNDLE's real path.
L="$(cd "$TMP" && pwd -P)/l"
make_layout "$L/repo/native/helper/bin" "$L/repo/dist/agent"
mkdir -p "$L/repo/src/agent" "$L/repo/node_modules/tsx/dist"
cp "$TMP/main.js" "$L/repo/src/agent/main.ts"
cp "$TMP/main.js" "$L/repo/dist/agent/other.js"
printf 'export {}\n' >"$L/repo/node_modules/tsx/dist/loader.mjs"
printf 'export {}\n' >"$L/evil-loader.mjs"
# The release layout (§3): BUNDLE/Contents/Helpers/{locket-helper,node}, Resources/cli/dist/agent/main.js.
APPDIR="$L/rel/Applications/Locket.app"
make_layout "$APPDIR/Contents/Helpers" "$APPDIR/Contents/Resources/cli/dist/agent"
ln -s "$(command -v node)" "$APPDIR/Contents/Helpers/node"
REL="$APPDIR/Contents/Helpers/locket-helper"
REL_ENTRY="$APPDIR/Contents/Resources/cli/dist/agent/main.js"
# Old npm package layouts (0.4) are no installation any more.
make_layout "$L/pkg/node_modules/@locket/darwin-arm64/bin" "$L/pkg/dist/agent"
make_layout "$L/renamed/Locket 2.app/Contents/Helpers" "$L/renamed/Locket 2.app/Contents/Resources/cli/dist/agent"
make_layout "$L/nowhere/bin" "$L/nowhere/dist/agent"
mkdir -p "$L/linked/native/helper/bin" "$L/linked/dist/agent"
ln -s "$L/repo/native/helper/bin/locket-helper" "$L/linked/native/helper/bin/locket-helper"
cp "$TMP/main.js" "$L/linked/dist/agent/main.js"
ln -s "$L/repo/dist/agent/main.js" "$L/entry-link.js"
ln -s "$REL_ENTRY" "$L/rel-entry-link.js"
DEV="$L/repo/native/helper/bin/locket-helper"

# envexec <NAME=VALUE…> -- <exe> <args…>: exec exe with exactly that envp, empty strings included (env(1) cannot
# pass an empty string). An empty string in envp hides what follows from a reader that stops there; getenv does not.
ENVEXEC=""
if command -v cc >/dev/null; then
  cat >"$TMP/envexec.c" <<'C'
#include <string.h>
#include <unistd.h>
int main(int argc, char **argv) {
  int i = 1;
  while (i < argc && strcmp(argv[i], "--") != 0) i++;
  if (i + 1 >= argc) return 64;
  argv[i] = NULL;
  execve(argv[i + 1], argv + i + 1, argv + 1);
  return 127;
}
C
  cc -o "$TMP/envexec" "$TMP/envexec.c" && ENVEXEC="$TMP/envexec"
fi
# Areas larger than kern.argmax. exec checks only argv and envp against ARG_MAX (counting 8 bytes more a string);
# the exec path (padded to 8 bytes) and the kernel's apple strings come on top, so the whole KERN_PROCARGS2 area can
# be a few hundred bytes larger than kern.argmax. A read of kern.argmax bytes then succeeds and returns argc followed
# by the LAST kern.argmax - 4 bytes of the strings: the exec path, argv and the first variables are silently dropped,
# and the parse starts inside some string.
#
# fillexec <mode> <exe> <argv…> -- <envp…>: execve exe with exactly that argv and envp, where the one envp string
# `LSH_FILL=` gets a value of x's sized by <mode> (the apple strings' length is measured on fillexec's own area):
#   fit   the area ends about 4 KiB under kern.argmax: it is read whole;
#   over  the area is larger than kern.argmax by just enough that such a read starts in the middle of the envp string
#         `LSH_LAND=…`: its rest reads as the exec path, the next argc strings as argv, then the environment. The real
#         argv and every string before LSH_LAND are what is dropped.
# standin: the agent stand-in for such areas (node 24 overflows its stack at startup with ~1 MB of environment).
# Started as `node <entry>`, it runs LSH_HELPER LSH_SUB with LSH_REQ_FILE (or nothing) on stdin and a small
# environment, and exits with its status; when getenv finds NODE_COMPILE_CACHE it creates that directory, as node does.
FILLEXEC=""
STANDIN=""
if command -v cc >/dev/null; then
  cat >"$TMP/standin.c" <<'C'
#include <fcntl.h>
#include <spawn.h>
#include <stdlib.h>
#include <sys/stat.h>
#include <sys/wait.h>
int main(void) {
  const char *helper = getenv("LSH_HELPER"), *sub = getenv("LSH_SUB"), *req = getenv("LSH_REQ_FILE");
  const char *cc = getenv("NODE_COMPILE_CACHE");
  if (cc != NULL) mkdir(cc, 0700);
  if (helper == NULL || sub == NULL) return 64;
  posix_spawn_file_actions_t fa;
  posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 0, req != NULL && *req ? req : "/dev/null", O_RDONLY, 0);
  char *av[] = { (char *)helper, (char *)sub, NULL };
  char *env[] = { "PATH=/usr/bin:/bin", NULL };
  pid_t pid;
  if (posix_spawn(&pid, helper, &fa, NULL, av, env) != 0) return 126;
  int st;
  if (waitpid(pid, &st, 0) < 0) return 125;
  return WIFEXITED(st) ? WEXITSTATUS(st) : 124;
}
C
  cc -o "$TMP/standin" "$TMP/standin.c" && STANDIN="$TMP/standin"
  cat >"$TMP/fillexec.c" <<'C'
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/sysctl.h>
static long sz(const char *s) { return (long)strlen(s) + 1; }
static long pad8(long n) { return (n + 7) & ~7L; }
/* The length of this process's own apple strings (and the padding around them): its area after envp. */
static long own_apple(void) {
  int mib[3] = { CTL_KERN, KERN_PROCARGS2, getpid() };
  size_t want = 0;
  if (sysctl(mib, 3, NULL, &want, NULL, 0) != 0 || want < 8) return -1;
  char *b = calloc(want, 1);
  size_t got = want;
  if (b == NULL || sysctl(mib, 3, b, &got, NULL, 0) != 0 || got != want) return -1;
  int argc = *(int *)b;
  size_t i = 4;
  i += strlen(b + i) + 1;
  while (i < got && b[i] == 0) i++;
  for (int k = 0; k < argc && i < got; k++) i += strlen(b + i) + 1;
  while (i < got && b[i] != 0) i += strlen(b + i) + 1;
  long n = (long)(got - i);
  free(b);
  return n;
}
int main(int argc, char **argv) {
  if (argc < 5) return 64;
  int over = strcmp(argv[1], "over") == 0;
  if (!over && strcmp(argv[1], "fit") != 0) return 64;
  char *exe = argv[2];
  int sep = 3;
  while (sep < argc && strcmp(argv[sep], "--") != 0) sep++;
  if (sep + 1 >= argc) return 64;
  argv[sep] = NULL;
  char **av = argv + 3, **envp = argv + sep + 1;
  int mib[2] = { CTL_KERN, KERN_ARGMAX }, argmax = 0;
  size_t len = sizeof argmax;
  if (sysctl(mib, 2, &argmax, &len, NULL, 0) != 0) return 65;
  long apple = own_apple();
  if (apple < 0) return 65;
  long strings = 0, land = -1;   /* argv and envp without the filler; where LSH_LAND starts */
  int fill = -1;
  for (char **a = av; *a; a++) strings += sz(*a);
  for (int i = 0; envp[i]; i++) {
    if (strcmp(envp[i], "LSH_FILL=") == 0) { fill = i; continue; }
    if (strncmp(envp[i], "LSH_LAND=", 9) == 0) land = strings + sz(envp[i]) / 2;
    strings += sz(envp[i]);
  }
  if (fill < 0 || (over && land < 0)) return 64;
  /* The area's strings: the exec path, argv, envp, then the apple strings. A read of argmax bytes covers its last
     argmax - 4 bytes; over: make that window start at LSH_LAND's middle. */
  long path = pad8(sz(exe));
  long total = over ? path + land + argmax - 4 : argmax - 4096;
  long n = total - path - strings - apple - sz("LSH_FILL=");
  if (n < 0) return 66;
  char *s = malloc((size_t)n + 10);
  if (s == NULL) return 67;
  memcpy(s, "LSH_FILL=", 9);
  memset(s + 9, 'x', (size_t)n);
  s[9 + n] = 0;
  envp[fill] = s;
  execve(exe, av, envp);
  perror("fillexec: execve");
  return 127;
}
C
  cc -o "$TMP/fillexec" "$TMP/fillexec.c" && FILLEXEC="$TMP/fillexec"
fi

# agent <helper> <sub> <request-file|-> <env assignments…> -- <node args…>  → OUT, ERR, CODE (a clean environment).
# AGENT_NODE (default: node on PATH) is the parent's executable.
agent() {
  local helper="$1" sub="$2" req="$3"; shift 3
  local envs=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  OUT="$(env -i PATH="$PATH" HOME="$HOME" LSH_HELPER="$helper" LSH_SUB="$sub" LSH_REQ_FILE="${req#-}" "${envs[@]+"${envs[@]}"}" "${AGENT_NODE:-node}" "$@" 2>"$TMP/stderr")"
  CODE=$?
  ERR="$(cat "$TMP/stderr")"
}
# exact_agent <envp…> -- <node args…>  → OUT, ERR, CODE: AGENT_NODE (an absolute path; default node on PATH) with
# exactly that envp, through envexec.
exact_agent() {
  OUT="$("$ENVEXEC" "$@" 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
}
accepted() { check "$1 → accepted" "keys(r) === 'type,ok,why' && r.type === 'launcher' && r.ok === true && r.why === null"; }
refused() { check "$1 → refused" "keys(r) === 'type,ok,why' && r.type === 'launcher' && r.ok === false && typeof r.why === 'string' && r.why.length > 0"; }
# refused_why <description> <substring of why>
refused_why() { check "$1 → refused ($2)" "r.type === 'launcher' && r.ok === false && r.why.includes($(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' -- "$2"))"; }
NODE_BIN="$(command -v node)"
# What src/agent/client.ts agentEnv() and src/app/main/agent-start.ts agentEnvironment() start the agent with.
AGENT_ENV=(PATH="$PATH" HOME="$HOME" USER=u LOGNAME=u SHELL=/bin/zsh TMPDIR=/tmp/ LANG=en_US.UTF-8 LC_ALL=en_US.UTF-8
  LC_CTYPE=UTF-8 LOCKET_HOME=/tmp/lsh-home LOCKET_AGENT_ORIGIN=gui LOCKET_HELPER=none)

call launcher-check '{}'
refused "launcher-check run from bash"
agent "$DEV" launcher-check - -- "$L/repo/dist/agent/main.js";             accepted "dev build: node <repo>/dist/agent/main.js"
agent "$DEV" launcher-check - -- --import "file://$L/repo/node_modules/tsx/dist/loader.mjs" "$L/repo/src/agent/main.ts"
accepted "dev build: node --import file://<repo>/node_modules/tsx/dist/loader.mjs <repo>/src/agent/main.ts"
agent "$DEV" launcher-check - -- --import "$L/repo/node_modules/tsx/dist/loader.mjs" "$L/repo/src/agent/main.ts"
accepted "dev build: the loader as a path"
agent "$DEV" launcher-check - -- "$L/entry-link.js";                       accepted "dev build: the entry through a symlink (compared by real path)"
agent "$DEV" launcher-check - NODE_OPTIONS=--no-warnings -- "$L/repo/dist/agent/main.js";  refused_why "NODE_OPTIONS set in the agent's environment" "NODE_OPTIONS"
agent "$DEV" launcher-check - NODE_OPTIONS= -- "$L/repo/dist/agent/main.js";               refused_why "NODE_OPTIONS set, even empty" "NODE_OPTIONS"
# Values node starts with quietly (the stand-in must still run); the cache directory stays inside $TMP.
for v in NODE_COMPILE_CACHE="$TMP/cc" NODE_ICU_DATA="$TMP/icu" NODE_EXTRA_CA_CERTS="$TMP/ca.pem" NODE_PATH="$TMP/x" NODE_REPL_EXTERNAL_MODULE=/x NODE_X=; do
  agent "$DEV" launcher-check - "$v" -- "$L/repo/dist/agent/main.js"; refused_why "dev build: ${v%%=*} in the agent's environment" "a NODE_ variable"
done
agent "$DEV" launcher-check - DYLD_INSERT_LIBRARIES= -- "$L/repo/dist/agent/main.js";      refused_why "a DYLD_ variable in the agent's environment" "DYLD_"
agent "$DEV" launcher-check - TZ=UTC SSL_CERT_FILE="$TMP/x" LSH_OTHER=1 -- "$L/repo/dist/agent/main.js"; accepted "dev build: other variables (only NODE_ and DYLD_ are refused there)"
if [ -n "$ENVEXEC" ]; then
  OUT="$("$ENVEXEC" PATH=/usr/bin '' NODE_OPTIONS=--no-deprecation -- "$NODE_BIN" -p 'process.env.NODE_OPTIONS' 2>&1)"
  if [ "$OUT" = --no-deprecation ]; then ok "node reads a variable after an empty environment string (why the whole area is read)"
  else not_ok "node reads a variable after an empty environment string" "$OUT"; fi
  for v in NODE_OPTIONS=--no-deprecation NODE_COMPILE_CACHE="$TMP/cc" DYLD_FALLBACK_LIBRARY_PATH="$TMP/none"; do
    exact_agent PATH="$PATH" HOME="$HOME" LSH_HELPER="$DEV" LSH_SUB=launcher-check '' "$v" -- "$NODE_BIN" "$L/repo/dist/agent/main.js"
    refused_why "dev build: ${v%%=*} hidden after an empty environment string" "${v%%_*}_"
  done
else
  not_ok "cc is needed to build envexec"
fi
# An area larger than kern.argmax must be refused because it cannot be read to its end, never judged on the part a
# read of kern.argmax bytes returns. Here that part is a forged command line: the real argv `node /x` and a
# NODE_COMPILE_CACHE (which getenv still finds: the stand-in creates its directory) sit before LSH_LAND and are
# dropped, and the strings after it read as `node <entry>`. The same environment 4 KiB under kern.argmax is read
# whole: a large environment is no problem by itself.
if [ -n "$FILLEXEC" ] && [ -n "$STANDIN" ]; then
  # over|fit <description> <helper> <sub> <request file or ''> <envp before LSH_LAND…>: the stand-in, real argv `node /x`.
  forged() {
    local mode="$1" helper="$2" sub="$3" req="$4"; shift 4
    OUT="$("$FILLEXEC" "$mode" "$STANDIN" node /x -- "$@" LSH_LAND="$(printf 'z%.0s' $(seq 1 300))" node "$L/repo/dist/agent/main.js" \
      LSH_HELPER="$helper" LSH_SUB="$sub" LSH_REQ_FILE="$req" LSH_FILL= 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
  }
  forged over "$DEV" launcher-check '' NODE_COMPILE_CACHE="$TMP/cc-hidden"
  refused_why "dev build: an area larger than kern.argmax whose last kern.argmax bytes read as \`node <entry>\`" "larger than kern.argmax"
  if [ -d "$TMP/cc-hidden" ]; then ok "the parent's getenv found the NODE_COMPILE_CACHE in the dropped part (it created the directory)"
  else not_ok "the parent's getenv found the NODE_COMPILE_CACHE in the dropped part (no directory)"; fi
  forged over "$DEV" launcher-check '' LSH_EARLY=1
  refused_why "dev build: the same without any NODE_ variable" "larger than kern.argmax"
  # fit: the whole area is read, so the real argv is seen (and refused), and so is a NODE_ variable anywhere.
  STANDIN_ENTRY="$L/repo/dist/agent/main.js"
  OUT="$("$FILLEXEC" fit "$STANDIN" node "$STANDIN_ENTRY" -- LSH_HELPER="$DEV" LSH_SUB=launcher-check LSH_FILL= LSH_TAIL=1 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
  accepted "dev build: \`node <entry>\` with an environment 4 KiB under kern.argmax, read whole"
  OUT="$("$FILLEXEC" fit "$STANDIN" node "$STANDIN_ENTRY" -- LSH_HELPER="$DEV" LSH_SUB=launcher-check LSH_FILL= NODE_COMPILE_CACHE="$TMP/cc-fit" 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
  refused_why "dev build: the same with NODE_COMPILE_CACHE after the filler" "a NODE_ variable"
  forged fit "$DEV" launcher-check '' LSH_EARLY=1
  refused_why "dev build: the forged form 4 KiB under kern.argmax (the real argv \`node /x\` is seen)" "does not run"
  printf '{"parent_env":true}' >"$TMP/fill-parent-env.req"
  forged over "$DEV" debug-trust "$TMP/fill-parent-env.req" NODE_COMPILE_CACHE="$TMP/cc-hidden2"
  check "parent_env, dev: an area larger than kern.argmax, NODE_COMPILE_CACHE in its dropped part → refused" \
    "r.type === 'trust' && r.parent_env_why.includes('larger than kern.argmax')"
  OUT="$("$FILLEXEC" fit "$STANDIN" node "$STANDIN_ENTRY" -- LSH_HELPER="$DEV" LSH_SUB=debug-trust LSH_REQ_FILE="$TMP/fill-parent-env.req" LSH_FILL= LSH_TAIL=1 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
  check "parent_env, dev: 4 KiB under kern.argmax → accepted" "r.type === 'trust' && r.parent_env_why === ''"
  # The peer chain never parses such an area either: the stand-in (forged as above) starts a node client of a socket
  # here; as chain[1] it is unreadable, with no argv0 and no markers, never the forged `node <entry>`.
  cat >"$TMP/bigpeer.mjs" <<'JS'
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { check, peer, server, sleep } from "./lib.mjs";
const [helper, dir, fillexec, standin, entry] = process.argv.slice(2);
const { srv, sock, accepted } = await server(dir, "big");
const clientJs = path.join(dir, "bigclient.cjs");
fs.writeFileSync(clientJs, `const s=require("net").connect(${JSON.stringify(sock)},()=>s.write("hi\\n"));s.on("error",()=>{});setInterval(()=>{},1e9)`);
const land = "LSH_LAND=" + "z".repeat(300);
const big = spawn(fillexec, ["over", standin, "node", "/x", "--", "LSH_MARKER=yes", land, "node", entry, `LSH_HELPER=${process.execPath}`,
  `LSH_SUB=${clientJs}`, "LSH_FILL="], { stdio: "ignore", detached: true });
try {
  const s = await Promise.race([accepted(), sleep(10000).then(() => null)]);
  check("the stand-in with an area larger than kern.argmax started its client", s !== null);
  if (s !== null) {
    const { answer: r } = await peer(helper, s, ["LSH_MARKER=yes", "LSH_MARKER"]);
    const b = r?.chain?.[1];
    check("its chain item: the stand-in, unreadable, no argv0, no script, no markers (never the forged node <entry>)",
      r?.complete === true && b?.pid === big.pid && b.env === "unreadable" && b.argv0 === null && b.script === null && b.markers.length === 0,
      JSON.stringify(b));
    s.destroy();
  }
} finally {
  // Its own process group: the stand-in and the client it started.
  try { process.kill(-big.pid, "SIGKILL"); } catch {}
  srv.close();
}
console.log("# done");
process.exit(0);
JS
  node_checks bigpeer "$TMP/bigpeer.mjs" "$HELPER" "$TMP" "$FILLEXEC" "$STANDIN" "$L/repo/dist/agent/main.js"
else
  not_ok "cc is needed to build fillexec and standin"
fi
agent "$DEV" launcher-check - -- "$L/repo/dist/agent/main.js" extra;       refused "an extra argument after the entry"
agent "$DEV" launcher-check - -- --no-warnings "$L/repo/dist/agent/main.js"; refused "a node flag before the entry"
agent "$DEV" launcher-check - -- "$L/repo/dist/agent/other.js";            refused "another script next to the entry"
agent "$DEV" launcher-check - -- "$REL_ENTRY";                              refused "another installation's agent entry"
cd "$L/repo" && agent "$DEV" launcher-check - -- dist/agent/main.js;     cd "$HERE"; refused "a relative entry"
agent "$DEV" launcher-check - -- --import "$L/evil-loader.mjs" "$L/repo/src/agent/main.ts"; refused "a loader other than the repo's tsx"
agent "$DEV" launcher-check - -- --require "$L/repo/node_modules/tsx/dist/loader.mjs" "$L/repo/src/agent/main.ts"; refused "--require instead of --import"
agent "$DEV" launcher-check - -- "$L/repo/src/agent/main.ts";              refused "the .ts entry without the loader"
agent "$L/pkg/node_modules/@locket/darwin-arm64/bin/locket-helper" launcher-check - -- "$L/pkg/dist/agent/main.js"
refused "an npm package layout (removed in 0.5)"
agent "$L/renamed/Locket 2.app/Contents/Helpers/locket-helper" launcher-check - -- "$L/renamed/Locket 2.app/Contents/Resources/cli/dist/agent/main.js"
refused "a bundle not named Locket.app"
agent "$L/nowhere/bin/locket-helper" launcher-check - -- "$L/nowhere/dist/agent/main.js"; refused "a helper outside any installation layout"
agent "$L/linked/native/helper/bin/locket-helper" launcher-check - -- "$L/linked/dist/agent/main.js"
refused "a symlinked helper: the entry is derived from its real path, not the link"
agent "$DEV" launcher-check - LSH_VIA_SHELL=1 -- "$L/repo/dist/agent/main.js"; refused "started by a shell the agent ran (the parent is not the agent)"
AGENT_NODE="$APPDIR/Contents/Helpers/node" agent "$REL" launcher-check - -- --disable-sigusr1 "$REL_ENTRY"
refused_why "release layout, BUNDLE/Contents/Helpers/node running the bundle's entry, helper built without TEAM" "without a Team ID"
AGENT_NODE="$APPDIR/Contents/Helpers/node" agent "$REL" launcher-check - -- --import "$L/repo/node_modules/tsx/dist/loader.mjs" "$L/repo/src/agent/main.ts"
refused "release layout, the tsx form"

echo "# debug-trust: the installation, candidates and rules derived from the helper's own path (attests nothing)"
# trust <helper> <request>  → OUT, ERR, CODE
trust() {
  OUT="$(printf '%s' "$2" | "$1" debug-trust 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
}
# node -e … -- ARG: without the --, an ARG such as --inspect would be node's own option.
js_str() { node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' -- "$1"; }
APP_J="$(js_str "$(cd "$L/rel/Applications" && pwd -P)/Locket.app")"
REPO_J="$(js_str "$(cd "$L/repo" && pwd -P)")"
# The release flavour has no dev_window_cdhash (§8.2: the pin exists in the dev flavour only).
RELEASE_TRUST_KEYS="type,flavor,installation,team,launcher,window,window_argv_ok,window_env_ok,agent_argv_why,agent_env_why,parent_env_why,bundle_ok,entitlements_ok,node_entitlements_ok,window_entitlements_ok"
TRUST_KEYS="${RELEASE_TRUST_KEYS/team,/team,dev_window_cdhash,}"
# The pin requirement of the dev candidate, as an expression over r (null when this build has no pin).
PIN_REQ_J="(r.dev_window_cdhash === null ? null : 'identifier \"com.locket.app.dev\" and cdhash H\"' + r.dev_window_cdhash + '\"')"
trust "$REL" '{}'
check "release: installation, no team (ad hoc build), the node and entry of §5.1; this binary is the dev flavour" \
  "keys(r) === '$TRUST_KEYS' && r.flavor === 'development' && r.installation.kind === 'release' && r.installation.bundle === $APP_J && r.team === null
   && r.launcher.node === $APP_J + '/Contents/Helpers/node' && r.launcher.entry === $APP_J + '/Contents/Resources/cli/dist/agent/main.js' && r.launcher.requirement === null"
check "release: one window candidate, BUNDLE/Contents/MacOS/Locket as com.locket.app, no requirement without TEAM (a pin is dev only)" \
  "r.window.length === 1 && r.window[0].executable === $APP_J + '/Contents/MacOS/Locket' && r.window[0].identifier === 'com.locket.app'
   && r.window[0].build === null && r.window[0].requirement === null && r.window[0].entitlements === null && r.window_argv_ok === null
   && r.window_env_ok === null && r.agent_argv_why === null && r.agent_env_why === null && r.parent_env_why === null && r.bundle_ok === null
   && r.entitlements_ok === null && r.window_entitlements_ok === null"
trust "$REL" '{"bundle":true}'
check "release without TEAM: no static validation of the bundle (bundle_ok null)" "r.bundle_ok === null"
trust "$DEV" '{}'
check "dev: the repo, the dev app's Electron as com.locket.app.dev with the build directory" \
  "r.installation.kind === 'development' && r.installation.repo === $REPO_J && r.launcher.node === null && r.launcher.entry === $REPO_J + '/dist/agent/main.js'
   && r.window.length === 1 && r.window[0].executable === $REPO_J + '/.tmp-dist/electron-dev/Locket Dev.app/Contents/MacOS/Electron'
   && r.window[0].identifier === 'com.locket.app.dev' && r.window[0].build === $REPO_J + '/.tmp-dist/electron-dev/build'"
check "dev without TEAM: the requirement is this build's pin, if it has one (else none)" \
  "r.team === null && (r.dev_window_cdhash === null || /^[0-9a-f]{40}$/.test(r.dev_window_cdhash)) && r.window[0].requirement === $PIN_REQ_J"
for h in "$L/pkg/node_modules/@locket/darwin-arm64/bin/locket-helper" "$L/nowhere/bin/locket-helper" "$L/renamed/Locket 2.app/Contents/Helpers/locket-helper"; do
  trust "$h" '{}'
  check "no installation at ${h#$L/}: no launcher, no window candidate" "r.installation === null && r.launcher === null && r.window.length === 0"
done

# window_argv <helper> <expect true|false> <description> <argv JSON>
window_argv() {
  trust "$1" "{\"window_argv\":$4}"
  check "window argv ($3) → $([ "$2" = true ] && echo permitted || echo refused)" "r.window_argv_ok === $2"
}
EXE='"/x/Locket.app/Contents/MacOS/Locket"'
window_argv "$REL" true "release: the executable alone" "[$EXE]"
window_argv "$REL" true "release: --home ABS" "[$EXE,\"--home\",\"/h\"]"
window_argv "$REL" true "release: a -psn_ serial" "[$EXE,\"-psn_0_12345\"]"
window_argv "$REL" true "release: --home ABS and a serial" "[$EXE,\"--home\",\"/h\",\"-psn_0_1\"]"
window_argv "$REL" true "release: a serial, then --home ABS" "[$EXE,\"-psn_0_1\",\"--home\",\"/h\"]"
window_argv "$REL" false "release: no argv at all" "[]"
window_argv "$REL" false "release: --home relative" "[$EXE,\"--home\",\"h\"]"
window_argv "$REL" false "release: --home without a value" "[$EXE,\"--home\"]"
window_argv "$REL" false "release: --home=ABS" "[$EXE,\"--home=/h\"]"
window_argv "$REL" false "release: --home twice" "[$EXE,\"--home\",\"/h\",\"--home\",\"/g\"]"
window_argv "$REL" false "release: two serials" "[$EXE,\"-psn_0_1\",\"-psn_0_2\"]"
window_argv "$REL" false "release: an empty serial" "[$EXE,\"-psn_\"]"
window_argv "$REL" false "release: a serial with letters" "[$EXE,\"-psn_0x1\"]"
for sw in --remote-debugging-port=0 --remote-debugging-pipe --inspect --inspect=0 --inspect-brk --inspect-port=0 \
  --js-flags=--allow-natives-syntax --user-data-dir=/tmp/x --enable-logging --no-sandbox --disable-web-security \
  --dev-url --test-mode --run-panel --token-panel /tmp/app.js .; do
  window_argv "$REL" false "release: $sw" "[$EXE,$(js_str "$sw")]"
done
window_argv "$REL" false "release: --home ABS then --remote-debugging-port=0" "[$EXE,\"--home\",\"/h\",\"--remote-debugging-port=0\"]"
window_argv "$REL" false "release: the dev form" "[$EXE,$REPO_J,\"--home\",\"/h\"]"

mkdir -p "$L/repo/.tmp-dist/electron-dev/build" "$L/other-build"
ln -s "$L/repo/.tmp-dist/electron-dev/build" "$L/build-link"
BUILD_J="$(js_str "$L/repo/.tmp-dist/electron-dev/build")"
DEXE='"/x/Electron"'
DURL='"--dev-url","http://127.0.0.1:5173/dev.html"'
window_argv "$DEV" true "dev: exe, build, --home ABS" "[$DEXE,$BUILD_J,\"--home\",\"/h\"]"
window_argv "$DEV" true "dev: with --dev-url http://127.0.0.1:PORT/dev.html" "[$DEXE,$BUILD_J,\"--home\",\"/h\",$DURL]"
window_argv "$DEV" true "dev: the build directory through a symlink (compared by real path)" "[$DEXE,$(js_str "$L/build-link"),\"--home\",\"/h\"]"
window_argv "$DEV" true "dev: port 1 and 65535" "[$DEXE,$BUILD_J,\"--home\",\"/h\",\"--dev-url\",\"http://127.0.0.1:65535/dev.html\"]"
window_argv "$DEV" false "dev: the executable alone (the release form)" "[$DEXE]"
window_argv "$DEV" false "dev: another build directory" "[$DEXE,$(js_str "$L/other-build"),\"--home\",\"/h\"]"
window_argv "$DEV" false "dev: a relative build directory" "[$DEXE,\"build\",\"--home\",\"/h\"]"
window_argv "$DEV" false "dev: no --home" "[$DEXE,$BUILD_J]"
window_argv "$DEV" false "dev: the run panel is not a vault window" "[$DEXE,$BUILD_J,\"--run-panel\"]"
window_argv "$DEV" false "dev: the token panel is not a vault window" "[$DEXE,$BUILD_J,\"--token-panel\"]"
window_argv "$DEV" false "dev: --home before the build directory" "[$DEXE,\"--home\",\"/h\",$BUILD_J]"
window_argv "$DEV" false "dev: --home relative" "[$DEXE,$BUILD_J,\"--home\",\"h\"]"
window_argv "$DEV" false "dev: a serial" "[$DEXE,$BUILD_J,\"--home\",\"/h\",\"-psn_0_1\"]"
window_argv "$DEV" false "dev: --dev-url without a value" "[$DEXE,$BUILD_J,\"--home\",\"/h\",\"--dev-url\"]"
window_argv "$DEV" false "dev: --inspect after the form" "[$DEXE,$BUILD_J,\"--home\",\"/h\",$DURL,\"--inspect\"]"
window_argv "$DEV" false "dev: --remote-debugging-port instead of --dev-url" "[$DEXE,$BUILD_J,\"--home\",\"/h\",\"--remote-debugging-port\",\"0\"]"
for url in http://localhost:5173/dev.html https://127.0.0.1:5173/dev.html http://127.0.0.1/dev.html http://127.0.0.1:0/dev.html \
  http://127.0.0.1:65536/dev.html http://127.0.0.1:05173/dev.html http://127.0.0.1:5173/dev.html?x http://127.0.0.1:5173/dev.html#x \
  http://127.0.0.1:5173/index.html http://127.0.0.1:5173/dev.html/ http://u@127.0.0.1:5173/dev.html http://127.0.0.2:5173/dev.html \
  http://127.0.0.1:+5173/dev.html; do
  window_argv "$DEV" false "dev: --dev-url $url" "[$DEXE,$BUILD_J,\"--home\",\"/h\",\"--dev-url\",$(js_str "$url")]"
done

# agent_argv <helper> <expect: empty = accepted> <description> <argv JSON>
agent_argv() {
  trust "$1" "{\"agent_argv\":$4}"
  if [ -z "$2" ]; then check "agent argv ($3) → accepted" "r.agent_argv_why === ''"
  else check "agent argv ($3) → refused" "typeof r.agent_argv_why === 'string' && r.agent_argv_why.includes($(js_str "$2"))"; fi
}
REL_ENTRY_J="$(js_str "$REL_ENTRY")"
agent_argv "$REL" "" "release: node BUNDLE/Contents/Resources/cli/dist/agent/main.js" "[\"node\",\"--disable-sigusr1\",$REL_ENTRY_J]"
agent_argv "$REL" "not \`node" "release: daemon without inspector protection" "[\"node\",$REL_ENTRY_J]"
agent_argv "$REL" "not \`node" "release: an extra argument" "[\"node\",\"--disable-sigusr1\",$REL_ENTRY_J,\"x\"]"
agent_argv "$REL" "not \`node" "release: a node flag" "[\"node\",\"--inspect\",$REL_ENTRY_J]"
agent_argv "$REL" "not \`node" "release: the tsx form" "[\"node\",\"--import\",$(js_str "$L/repo/node_modules/tsx/dist/loader.mjs"),$(js_str "$L/repo/src/agent/main.ts")]"
agent_argv "$REL" "does not run" "release: the dev entry" "[\"node\",\"--disable-sigusr1\",$(js_str "$L/repo/dist/agent/main.js")]"
agent_argv "$REL" "does not run" "release: a relative entry" "[\"node\",\"--disable-sigusr1\",\"Contents/Resources/cli/dist/agent/main.js\"]"
agent_argv "$REL" "does not run" "release: the entry through a symlink (compared byte for byte, not by real path)" "[\"node\",\"--disable-sigusr1\",$(js_str "$L/rel-entry-link.js")]"
agent_argv "$REL" "does not run" "release: the entry through /tmp (a link to /private/tmp)" "[\"node\",\"--disable-sigusr1\",$(js_str "${REL_ENTRY#/private}")]"
agent_argv "$REL" "does not run" "release: the entry with a ./ segment" "[\"node\",\"--disable-sigusr1\",$(js_str "${REL_ENTRY%/main.js}/./main.js")]"
agent_argv "$REL" "does not run" "release: the entry with a doubled /" "[\"node\",\"--disable-sigusr1\",$(js_str "${REL_ENTRY%/main.js}//main.js")]"
agent_argv "$DEV" "does not run" "dev: the release entry" "[\"node\",$REL_ENTRY_J]"
mkdir -p "$L/swapped/Locket.app/Contents/Helpers" "$L/swapped/Locket.app/Contents/Resources/cli/dist/agent"
cp "$HELPER" "$L/swapped/Locket.app/Contents/Helpers/locket-helper"
ln -s "$L/evil-loader.mjs" "$L/swapped/Locket.app/Contents/Resources/cli/dist/agent/main.js"
agent_argv "$L/swapped/Locket.app/Contents/Helpers/locket-helper" "does not run" "release: BUNDLE's own entry is a link now" \
  "[\"node\",\"--disable-sigusr1\",$(js_str "$L/swapped/Locket.app/Contents/Resources/cli/dist/agent/main.js")]"

# agent_env <helper> <expect: empty = accepted> <description> <env JSON>: the installation's agent rule; an empty
# string ends the environment (the rest is trailing, as the kernel lays it out).
agent_env() {
  trust "$1" "{\"agent_env\":$4}"
  if [ -z "$2" ]; then check "agent env ($3) → accepted" "r.agent_env_why === ''"
  else check "agent env ($3) → refused" "typeof r.agent_env_why === 'string' && r.agent_env_why.includes($(js_str "$2"))"; fi
}
AGENT_ENV_J="$(node -e 'process.stdout.write(JSON.stringify(process.argv.slice(1)))' -- "${AGENT_ENV[@]}")"
APPLE_J='"","ptr_munge=","main_stack=","executable_file=0x1a01000012,0x2283e71","executable_cdhash=87915e60992159929d46eadb1bb824f29c96d210","th_port=","security_config=0x0","0x1a01000012"'
agent_env "$REL" "" "release: exactly what agentEnv/agentEnvironment pass" "$AGENT_ENV_J"
agent_env "$REL" "" "release: PATH and HOME only" '["PATH=/usr/bin","HOME=/h"]'
agent_env "$REL" "" "release: then the kernel's apple strings (lowercase keys, a value fragment)" "[\"PATH=/usr/bin\",$APPLE_J]"
for v in NODE_COMPILE_CACHE=/x NODE_ICU_DATA=/x NODE_EXTRA_CA_CERTS=/x NODE_PATH=/x NODE_DISABLE_COMPILE_CACHE=1 NODE_=; do
  agent_env "$REL" "a NODE_ variable" "release: ${v%%=*}" "[\"PATH=/usr/bin\",\"$v\"]"
done
agent_env "$REL" "NODE_OPTIONS" "release: NODE_OPTIONS" '["PATH=/usr/bin","NODE_OPTIONS=--no-warnings"]'
agent_env "$REL" "NODE_OPTIONS" "release: NODE_OPTIONS without a value" '["PATH=/usr/bin","NODE_OPTIONS"]'
agent_env "$REL" "DYLD_" "release: DYLD_INSERT_LIBRARIES" '["PATH=/usr/bin","DYLD_INSERT_LIBRARIES=/x"]'
for v in OPENSSL_CONF=/x SSL_CERT_FILE=/x UV_THREADPOOL_SIZE=1 LSH_HELPER=/x TZ=UTC LC_all=C LC_=C LC_1=C path=/x PATH PATHX=/x ELECTRON_RUN_AS_NODE=1; do
  agent_env "$REL" "never started with" "release: $v" "[\"PATH=/usr/bin\",\"$v\"]"
done
agent_env "$REL" "a NODE_ variable" "release: NODE_COMPILE_CACHE hidden after an empty string" '["PATH=/usr/bin","","NODE_COMPILE_CACHE=/x"]'
agent_env "$REL" "NODE_OPTIONS" "release: NODE_OPTIONS hidden after an empty string and apple strings" "[\"PATH=/usr/bin\",$APPLE_J,\"NODE_OPTIONS=x\"]"
agent_env "$REL" "after an empty string" "release: OPENSSL_CONF hidden after an empty string" '["PATH=/usr/bin","","OPENSSL_CONF=/x"]'
agent_env "$REL" "after an empty string" "release: a mixed-case trailing key" '["PATH=/usr/bin","","Path=/x"]'
agent_env "$REL" "cannot be read" "release: no environment" '[]'
agent_env "$REL" "cannot be read" "release: only trailing strings" '["","ptr_munge="]'
agent_env "$DEV" "" "dev: the agent's environment" "$AGENT_ENV_J"
agent_env "$DEV" "" "dev: other variables (the dev rule refuses only NODE_ and DYLD_)" '["PATH=/usr/bin","LSH_HELPER=/x","OPENSSL_CONF=/x","","Path=/x"]'
agent_env "$DEV" "a NODE_ variable" "dev: NODE_COMPILE_CACHE" '["PATH=/usr/bin","NODE_COMPILE_CACHE=/x"]'
agent_env "$DEV" "a NODE_ variable" "dev: NODE_ICU_DATA hidden after an empty string" '["PATH=/usr/bin","","NODE_ICU_DATA=/x"]'
agent_env "$DEV" "DYLD_" "dev: DYLD_LIBRARY_PATH" '["PATH=/usr/bin","DYLD_LIBRARY_PATH=/x"]'
agent_env "$L/nowhere/bin/locket-helper" "no installation" "no installation" '["PATH=/usr/bin"]'

# The rule applied to this helper's actual parent (the stand-in node, its kernel environment).
printf '{"parent_env":true}' >"$TMP/parent-env.req"
agent "$DEV" debug-trust "$TMP/parent-env.req" -- "$L/repo/dist/agent/main.js"
check "parent_env, dev: the stand-in started with LSH_* → accepted" "r.parent_env_why === ''"
agent "$DEV" debug-trust "$TMP/parent-env.req" NODE_COMPILE_CACHE="$TMP/cc" -- "$L/repo/dist/agent/main.js"
check "parent_env, dev: with NODE_COMPILE_CACHE → refused" "r.parent_env_why.includes('a NODE_ variable')"
AGENT_NODE="$APPDIR/Contents/Helpers/node" agent "$REL" debug-trust "$TMP/parent-env.req" -- --disable-sigusr1 "$REL_ENTRY"
check "parent_env, release: the stand-in started with LSH_* → refused (not a name the agent has)" "r.parent_env_why.includes('never started with')"
printf '{"helper":%s,"sub":"debug-trust","req":%s}' "$(js_str "$REL")" "$(js_str "$TMP/parent-env.req")" >"$APPDIR/Contents/Resources/cli/dist/agent/lsh.json"
if [ -n "$ENVEXEC" ]; then
  exact_agent "${AGENT_ENV[@]}" -- "$NODE_BIN" --disable-sigusr1 "$REL_ENTRY"
  check "parent_env, release: exactly the agent's environment, read from the kernel → accepted" "r.parent_env_why === ''"
  exact_agent "${AGENT_ENV[@]}" '' NODE_COMPILE_CACHE="$TMP/cc" -- "$NODE_BIN" --disable-sigusr1 "$REL_ENTRY"
  check "parent_env, release: NODE_COMPILE_CACHE hidden after an empty envp string → refused" "r.parent_env_why.includes('a NODE_ variable')"
  exact_agent "${AGENT_ENV[@]}" '' TZ=UTC -- "$NODE_BIN" --disable-sigusr1 "$REL_ENTRY"
  check "parent_env, release: an uppercase variable hidden after an empty envp string → refused" "r.parent_env_why.includes('after an empty string')"
fi
rm -f "$APPDIR/Contents/Resources/cli/dist/agent/lsh.json"

# window_env <expect true|false> <description> <env JSON>: the window rule (any installation).
window_env() {
  trust "$REL" "{\"window_env\":$3}"
  check "window env ($2) → $([ "$1" = true ] && echo permitted || echo refused)" "r.window_env_ok === $1"
}
LAUNCHD_J='"PATH=/usr/bin:/bin:/usr/sbin:/sbin","HOME=/Users/u","USER=u","LOGNAME=u","SHELL=/bin/zsh","TMPDIR=/var/folders/x/T/","SSH_AUTH_SOCK=/private/tmp/com.apple.launchd.x/Listeners","XPC_SERVICE_NAME=application.com.locket.app.1.2","XPC_FLAGS=0x0","__CFBundleIdentifier=com.locket.app","__CF_USER_TEXT_ENCODING=0x1F5:0x0:0x0","COMMAND_MODE=unix2003","JAVA_HOME=/x","MallocNanoZone=0"'
window_env true "launchd's environment with the Info.plist's LSEnvironment" "[$LAUNCHD_J,\"NODE_DISABLE_COMPILE_CACHE=1\",$APPLE_J]"
window_env true "launchd's environment without it (the dev app)" "[$LAUNCHD_J]"
# NODE_EXTRA_CA_CERTS lets a managed Mac supply additional trusted CAs for Node TLS.
# The window permits this name with any value anywhere in the environment area.
window_env true "NODE_EXTRA_CA_CERTS from launchd's environment, with LSEnvironment" "[$LAUNCHD_J,\"NODE_EXTRA_CA_CERTS=/Library/Corp/proxy-ca.pem\",\"NODE_DISABLE_COMPILE_CACHE=1\",$APPLE_J]"
window_env true "NODE_EXTRA_CA_CERTS empty" "[$LAUNCHD_J,\"NODE_EXTRA_CA_CERTS=\"]"
window_env true "NODE_EXTRA_CA_CERTS without =" "[$LAUNCHD_J,\"NODE_EXTRA_CA_CERTS\"]"
window_env true "NODE_EXTRA_CA_CERTS after an empty string" "[$LAUNCHD_J,\"\",\"NODE_EXTRA_CA_CERTS=/x\"]"
window_env false "NODE_EXTRA_CA_CERTS, then NODE_OPTIONS" "[$LAUNCHD_J,\"NODE_EXTRA_CA_CERTS=/x\",\"NODE_OPTIONS=--inspect\"]"
for v in NODE_COMPILE_CACHE=/x NODE_COMPILE_CACHE_PORTABLE=1 NODE_OPTIONS=--inspect NODE_OPTIONS NODE_DISABLE_COMPILE_CACHE=0 NODE_DISABLE_COMPILE_CACHE=11 \
  NODE_DISABLE_COMPILE_CACHE NODE_ICU_DATA=/x NODE_EXTRA_CA_CERTS_FILE=/x NODE_EXTRA_CA_CERT=/x NODE_EXTRA_CA_CERTSX=/x NODE_EXTRA=/x \
  NODE_TLS_REJECT_UNAUTHORIZED=0 NODE_USE_ENV_PROXY=1 NODE_PATH=/x NODE_REPL_EXTERNAL_MODULE=/x NODE_= \
  ELECTRON_RUN_AS_NODE=1 ELECTRON_ENABLE_LOGGING=1 ELECTRON_ENABLE_STACK_DUMPING=1 ELECTRON_ DYLD_INSERT_LIBRARIES=/x DYLD_FRAMEWORK_PATH=/x; do
  window_env false "$v" "[$LAUNCHD_J,$(js_str "$v")]"
done
window_env false "NODE_COMPILE_CACHE hidden after an empty string" "[$LAUNCHD_J,\"\",\"NODE_COMPILE_CACHE=/x\"]"
window_env false "ELECTRON_RUN_AS_NODE after the apple strings" "[$LAUNCHD_J,$APPLE_J,\"ELECTRON_RUN_AS_NODE=1\"]"
window_env false "no environment (unreadable)" '[]'

# entitlements <expect app true|false> <description> <object JSON> [<expect node, default: the app's>]
# The node's set is the app's on arm64; on x86_64 it adds allow-unsigned-executable-memory (checked under Rosetta).
entitlements() {
  local node="${4:-$1}"
  trust "${ENT_HELPER:-$REL}" "{\"entitlements\":$3}"
  check "entitlements ($2) → app $([ "$1" = true ] && echo allowed || echo refused), node $([ "$node" = true ] && echo allowed || echo refused)" \
    "r.entitlements_ok === $1 && r.node_entitlements_ok === $node"
}
entitlements true "exactly allow-jit" '{"com.apple.security.cs.allow-jit":true}'
entitlements false "none (an empty set)" '{}'
entitlements false "allow-jit false" '{"com.apple.security.cs.allow-jit":false}'
entitlements false "allow-jit 1 (not a boolean)" '{"com.apple.security.cs.allow-jit":1}'
entitlements false "allow-jit as a string" '{"com.apple.security.cs.allow-jit":"true"}'
entitlements false "allow-jit and get-task-allow" '{"com.apple.security.cs.allow-jit":true,"com.apple.security.get-task-allow":true}'
entitlements false "allow-jit and disable-library-validation" '{"com.apple.security.cs.allow-jit":true,"com.apple.security.cs.disable-library-validation":true}'
entitlements false "allow-jit and allow-dyld-environment-variables" '{"com.apple.security.cs.allow-jit":true,"com.apple.security.cs.allow-dyld-environment-variables":true}'
entitlements false "allow-unsigned-executable-memory instead" '{"com.apple.security.cs.allow-unsigned-executable-memory":true}'
if [ "$(uname -m)" = arm64 ]; then
  entitlements false "allow-jit and allow-unsigned-executable-memory (the x86_64 node's set)" '{"com.apple.security.cs.allow-jit":true,"com.apple.security.cs.allow-unsigned-executable-memory":true}'
fi
trust "$REL" '{"entitlements":[]}'
check "entitlements not an object → bad_request" "r.type === 'error' && r.code === 'bad_request'"

# window_entitlements <helper> <expect true|false|null> <description> <object JSON>: the window candidate's set.
window_entitlements() {
  local label=refused
  if [ "$2" = true ]; then label=allowed; elif [ "$2" = null ]; then label="no set applies"; fi
  trust "$1" "{\"entitlements\":$4}"
  check "window entitlements ($3) → $label" "r.window_entitlements_ok === $2"
}
JIT='"com.apple.security.cs.allow-jit"'
DLV='"com.apple.security.cs.disable-library-validation"'
# Markers of the pin path in a binary (strings): long enough for Swift to store them as C strings.
PIN_MARKERS='dev_window_cdhash|com\.apple\.security\.cs\.disable-library-validation|and cdhash H'

# team_variant <pid> <binary> <log> <name>: waits for a background TEAM build; 0 when it compiled.
team_variant() {
  wait "$1"; local status=$?
  if [ "$status" -ne 0 ] || [ ! -x "$2" ]; then not_ok "the $4 compiles" "$(tail -n 20 "$3")"; return 1; fi
  ok "the $4 compiles"
  codesign --force --sign - --identifier com.locket.helper --options runtime "$2" 2>/dev/null
}
if [ -n "$TEAM_RELEASE_BUILD_PID" ]; then
  echo "# the TEAM variant of the release flavour (TESTTEAM00, -D LS_RELEASE): what build-app.mjs bundles"
  if team_variant "$TEAM_RELEASE_BUILD_PID" "$TEAM_RELEASE_HELPER" "$TMP/team-release-build.log" "release-flavour TEAM variant"; then
    TAPP="$L/trel/Locket.app"
    make_layout "$TAPP/Contents/Helpers" "$TAPP/Contents/Resources/cli/dist/agent" "$TEAM_RELEASE_HELPER"
    # BUNDLE/Contents/Helpers/node: a stand-in with its own real path (a link to the node on PATH would pass the path
    # check for that node too) that only starts the locket-helper next to it with launcher-check, so that its
    # environment can be exactly the agent's.
    cat >"$TMP/fake-node.c" <<'C'
#include <limits.h>
#include <spawn.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
extern char **environ;
int main(int argc, char **argv) {
  char helper[PATH_MAX];
  const char *slash = argc > 0 ? strrchr(argv[0], '/') : NULL;
  if (slash == NULL || snprintf(helper, sizeof helper, "%.*s/locket-helper", (int)(slash - argv[0]), argv[0]) >= (int)sizeof helper) return 1;
  char *args[] = { helper, "launcher-check", NULL };
  pid_t pid;
  int status;
  if (posix_spawn(&pid, helper, NULL, NULL, args, environ) != 0) return 1;
  return waitpid(pid, &status, 0) == pid ? 0 : 1;
}
C
    cc -o "$TAPP/Contents/Helpers/node" "$TMP/fake-node.c"
    TREL="$TAPP/Contents/Helpers/locket-helper"
    TREL_ENTRY="$TAPP/Contents/Resources/cli/dist/agent/main.js"
    TAPP_J="$(js_str "$TAPP")"
    printf '{"helper":%s,"sub":"launcher-check"}' "$(js_str "$TREL")" >"$TAPP/Contents/Resources/cli/dist/agent/lsh.json"
    trust "$TREL" '{"bundle":true}'
    check "debug-trust: the release flavour, team TESTTEAM00 and the requirements of §5.1 and §5.2" \
      "r.flavor === 'release' && r.team === 'TESTTEAM00' && r.installation.bundle === $TAPP_J
       && r.launcher.requirement === 'anchor apple generic and certificate leaf[subject.OU] = \"TESTTEAM00\" and identifier \"com.locket.node\"'
       && r.window[0].requirement === 'anchor apple generic and certificate leaf[subject.OU] = \"TESTTEAM00\" and identifier \"com.locket.app\"'
       && r.window[0].executable === $TAPP_J + '/Contents/MacOS/Locket'"
    check "debug-trust: the launcher's static validation of BUNDLE refuses a bundle TESTTEAM00 never signed" "r.bundle_ok === false"
    check "debug-trust: the release flavour has no dev_window_cdhash (its SigningTeam.swift carried a pin); the app's entitlements" \
      "keys(r) === '$RELEASE_TRUST_KEYS' && !('dev_window_cdhash' in r) && r.window[0].entitlements.join() === 'com.apple.security.cs.allow-jit'"
    window_entitlements "$TREL" true "release with TEAM: exactly allow-jit" "{$JIT:true}"
    window_entitlements "$TREL" false "release with TEAM: allow-jit and disable-library-validation (the dev pin's set)" "{$JIT:true,$DLV:true}"
    if strings -a "$TEAM_RELEASE_HELPER" | grep -qE "$PIN_MARKERS"; then
      not_ok "the release flavour has no pin path (strings)" "$(strings -a "$TEAM_RELEASE_HELPER" | grep -E "$PIN_MARKERS" | head -n 3)"
    else
      ok "the release flavour has no pin path: strings finds no dev_window_cdhash, disable-library-validation or cdhash requirement"
    fi
    # release_agent <node> <envp…> -- <args…>: <node> with exactly that envp (through envexec).
    release_agent() { local node="$1"; shift; exact_agent "$@" "$node" --disable-sigusr1 "$TREL_ENTRY"; }
    release_agent "$NODE_BIN" "${AGENT_ENV[@]}" --
    refused_why "release: the agent's environment and argv, on a node other than BUNDLE/Contents/Helpers/node" "not the node of this installation"
    release_agent "$TAPP/Contents/Helpers/node" "${AGENT_ENV[@]}" --
    refused_why "release: exactly the agent's environment (read from the kernel) and argv on BUNDLE's node, not signed by TEAM" "not validly signed"
    release_agent "$TAPP/Contents/Helpers/node" PATH=/usr/bin:/bin HOME=/h --
    refused_why "release: a minimal environment passes the rule too" "not validly signed"
    for v in NODE_COMPILE_CACHE="$TMP/cc" NODE_ICU_DATA="$TMP/icu" NODE_EXTRA_CA_CERTS="$TMP/ca.pem" NODE_PATH="$TMP/x"; do
      release_agent "$TAPP/Contents/Helpers/node" "${AGENT_ENV[@]}" "$v" --
      refused_why "release: ${v%%=*} in the agent's environment" "a NODE_ variable"
    done
    release_agent "$TAPP/Contents/Helpers/node" "${AGENT_ENV[@]}" NODE_OPTIONS=--no-warnings --
    refused_why "release: NODE_OPTIONS" "NODE_OPTIONS"
    for v in OPENSSL_CONF="$TMP/x" LSH_HELPER="$TREL" ELECTRON_RUN_AS_NODE=1; do
      release_agent "$TAPP/Contents/Helpers/node" "${AGENT_ENV[@]}" "$v" --
      refused_why "release: ${v%%=*}, a name the agent is never started with" "never started with"
    done
    release_agent "$TAPP/Contents/Helpers/node" "${AGENT_ENV[@]}" '' NODE_COMPILE_CACHE="$TMP/cc" --
    refused_why "release: NODE_COMPILE_CACHE hidden after an empty envp string" "a NODE_ variable"
    release_agent "$TAPP/Contents/Helpers/node" "${AGENT_ENV[@]}" '' OPENSSL_CONF="$TMP/x" --
    refused_why "release: OPENSSL_CONF hidden after an empty envp string" "after an empty string"
    ln -s "$TREL_ENTRY" "$L/trel-entry-link.js"
    exact_agent "${AGENT_ENV[@]}" -- "$TAPP/Contents/Helpers/node" --disable-sigusr1 "$L/trel-entry-link.js"
    refused_why "release: the bundle's entry through a symlink" "does not run the locket agent"
    exact_agent "${AGENT_ENV[@]}" -- "$TAPP/Contents/Helpers/node" --disable-sigusr1 "${TREL_ENTRY#/private}"
    refused_why "release: the bundle's entry by a path that is not its real path" "does not run the locket agent"
    exact_agent "${AGENT_ENV[@]}" -- "$TAPP/Contents/Helpers/node" --disable-sigusr1 "$TREL_ENTRY" extra
    refused_why "release: an extra argument, before any signature check" "not \`node"

    TRDEV="$L/trrepo/native/helper/bin/locket-helper"
    make_layout "$L/trrepo/native/helper/bin" "$L/trrepo/dist/agent" "$TEAM_RELEASE_HELPER"
    agent "$TRDEV" launcher-check - -- "$L/trrepo/dist/agent/main.js"
    refused_why "the release flavour (with TEAM) copied into a <x>/native/helper/bin layout: no dev rule" "not inside a Locket installation"
    trust "$TRDEV" '{"agent_argv":["node","/x"]}'
    check "debug-trust: the release flavour in a dev layout is no installation (no launcher, no window candidate)" \
      "r.flavor === 'release' && r.installation === null && r.launcher === null && r.window.length === 0 && r.agent_argv_why === 'no installation'"
  fi
fi

if [ -n "$TEAM_BUILD_PID" ]; then
  echo "# the TEAM variant of the dev flavour (TESTTEAM00): the dev app's attestation reaches code signing"
  if team_variant "$TEAM_BUILD_PID" "$TEAM_HELPER" "$TMP/team-build.log" "dev-flavour TEAM variant"; then
    TDEV="$L/trepo/native/helper/bin/locket-helper"
    make_layout "$L/trepo/native/helper/bin" "$L/trepo/dist/agent" "$TEAM_HELPER"
    trust "$TDEV" '{}'
    check "debug-trust: the dev flavour with TEAM, in its dev layout" "r.flavor === 'development' && r.team === 'TESTTEAM00' && r.installation.kind === 'development'"
    check "debug-trust: the dev flavour with TEAM and a pin: TEAM's requirement and the app's entitlements; the pin is ignored" \
      "r.dev_window_cdhash === '$PIN'
       && r.window[0].requirement === 'anchor apple generic and certificate leaf[subject.OU] = \"TESTTEAM00\" and identifier \"com.locket.app.dev\"'
       && r.window[0].entitlements.join() === 'com.apple.security.cs.allow-jit'"
    window_entitlements "$TDEV" true "dev with TEAM: exactly allow-jit" "{$JIT:true}"
    window_entitlements "$TDEV" false "dev with TEAM: allow-jit and disable-library-validation (the pin's set)" "{$JIT:true,$DLV:true}"
    agent "$TDEV" launcher-check - -- "$L/trepo/dist/agent/main.js"
    accepted "the dev flavour with TEAM: the dev rule is unchanged (any node)"
    agent "$TDEV" launcher-check - NODE_COMPILE_CACHE="$TMP/cc" -- "$L/trepo/dist/agent/main.js"
    refused_why "the dev flavour with TEAM: NODE_COMPILE_CACHE" "a NODE_ variable"

    # A process at the dev candidate path (a link to node) with the dev argv: argv and path pass, the signature not.
    TDAPP="$L/trepo/.tmp-dist/electron-dev/Locket Dev.app/Contents/MacOS"
    mkdir -p "$TDAPP" "$L/trepo/.tmp-dist/electron-dev/build"
    ln -s "$(command -v node)" "$TDAPP/Electron"
    cat >"$L/trepo/.tmp-dist/electron-dev/build/index.js" <<'JS'
const s = require("node:net").connect(process.env.LSH_SOCK, () => s.write("hi\n")); s.on("error", () => {}); setInterval(() => {}, 1e9);
JS
    cat >"$TMP/teamwindow.mjs" <<'JS'
import { spawn } from "node:child_process";
import { check, peer, server } from "./lib.mjs";
const [helper, exe, build, dir] = process.argv.slice(2);
const { srv, sock, accepted } = await server(dir, "tw");
const child = spawn(exe, [build, "--home", "/tmp/lsh-home"], { stdio: "ignore", env: { PATH: process.env.PATH, LSH_SOCK: sock } });
try {
  const s = await accepted();
  const { answer: r } = await peer(helper, s, []);
  check("a node at the dev candidate path, dev argv, not signed by TEAM → nativeWindow false",
    r && r.complete === true && r.nativeWindow === false && r.chain[0].pid === child.pid, JSON.stringify(r)?.slice(0, 200));
  s.destroy();
} finally {
  child.kill("SIGKILL");
  srv.close();
}
console.log("# done");
JS
    node_checks teamwindow "$TMP/teamwindow.mjs" "$TDEV" "$TDAPP/Electron" "$L/trepo/.tmp-dist/electron-dev/build" "$TMP"
  fi
fi

NDEV=""
if [ -n "$NOPIN_BUILD_PID" ]; then
  echo "# the dev flavour without TEAM and without a pin: no window is attested"
  if team_variant "$NOPIN_BUILD_PID" "$NOPIN_HELPER" "$TMP/nopin-build.log" "dev-flavour variant without TEAM or pin"; then
    NDEV="$L/nprepo/native/helper/bin/locket-helper"
    make_layout "$L/nprepo/native/helper/bin" "$L/nprepo/dist/agent" "$NOPIN_HELPER"
    trust "$NDEV" "{\"entitlements\":{$JIT:true,$DLV:true}}"
    check "debug-trust: no TEAM, no pin: the dev candidate has no requirement and no entitlement set (never attested)" \
      "keys(r) === '$TRUST_KEYS' && r.team === null && r.dev_window_cdhash === null && r.window.length === 1
       && r.window[0].requirement === null && r.window[0].entitlements === null && r.window_entitlements_ok === null"
  fi
fi

if [ -n "$PIN_BUILD_PID" ]; then
  echo "# the dev flavour without TEAM, with the dev app's CDHash pinned (§8.2): the ad hoc dev window"
  if team_variant "$PIN_BUILD_PID" "$PIN_HELPER" "$TMP/pin-build.log" "dev-flavour pin variant"; then
    PREPO="$L/prepo"
    PDEV="$PREPO/native/helper/bin/locket-helper"
    make_layout "$PREPO/native/helper/bin" "$PREPO/dist/agent" "$PIN_HELPER"
    mkdir -p "$PREPO/.tmp-dist/electron-dev/build"
    PREPO_J="$(js_str "$PREPO")"
    trust "$PDEV" '{}'
    check "debug-trust: no TEAM, the pin, and the dev candidate's requirement on it (identifier and cdhash) and entitlements" \
      "keys(r) === '$TRUST_KEYS' && r.flavor === 'development' && r.team === null && r.dev_window_cdhash === '$PIN'
       && r.window.length === 1 && r.window[0].executable === $PREPO_J + '/.tmp-dist/electron-dev/Locket Dev.app/Contents/MacOS/Electron'
       && r.window[0].identifier === 'com.locket.app.dev'
       && r.window[0].requirement === 'identifier \"com.locket.app.dev\" and cdhash H\"$PIN\"'
       && r.window[0].entitlements.join() === 'com.apple.security.cs.allow-jit,com.apple.security.cs.disable-library-validation'"
    window_entitlements "$PDEV" true "pin: exactly allow-jit and disable-library-validation" "{$JIT:true,$DLV:true}"
    window_entitlements "$PDEV" true "pin: the same two, the other order" "{$DLV:true,$JIT:true}"
    window_entitlements "$PDEV" false "pin: allow-jit alone (app.plist)" "{$JIT:true}"
    window_entitlements "$PDEV" false "pin: disable-library-validation alone" "{$DLV:true}"
    window_entitlements "$PDEV" false "pin: none" '{}'
    window_entitlements "$PDEV" false "pin: disable-library-validation false" "{$JIT:true,$DLV:false}"
    window_entitlements "$PDEV" false "pin: allow-jit false" "{$JIT:false,$DLV:true}"
    window_entitlements "$PDEV" false "pin: disable-library-validation 1 (not a boolean)" "{$JIT:true,$DLV:1}"
    window_entitlements "$PDEV" false "pin: disable-library-validation as a string" "{$JIT:true,$DLV:\"true\"}"
    for extra in com.apple.security.get-task-allow com.apple.security.cs.allow-dyld-environment-variables \
      com.apple.security.cs.allow-unsigned-executable-memory com.apple.security.cs.disable-executable-page-protection; do
      window_entitlements "$PDEV" false "pin: and ${extra#com.apple.security.}" "{$JIT:true,$DLV:true,\"$extra\":true}"
    done
    window_entitlements "$PDEV" false "pin: and get-task-allow false (an extra key, whatever its value)" \
      "{$JIT:true,$DLV:true,\"com.apple.security.get-task-allow\":false}"
    trust "$PDEV" "{\"entitlements\":{$JIT:true,$DLV:true}}"
    check "pin: the app's and the node's entitlement sets are unchanged (disable-library-validation refused there)" \
      "r.entitlements_ok === false && r.node_entitlements_ok === false && r.window_entitlements_ok === true"
    PRA="$L/prel/Locket.app"
    make_layout "$PRA/Contents/Helpers" "$PRA/Contents/Resources/cli/dist/agent" "$PIN_HELPER"
    trust "$PRA/Contents/Helpers/locket-helper" "{\"entitlements\":{$JIT:true,$DLV:true}}"
    check "the pin variant in a release layout: no requirement for the release candidate (the pin is the dev candidate's only)" \
      "r.installation.kind === 'release' && r.window[0].requirement === null && r.window[0].entitlements === null && r.window_entitlements_ok === null"
    # The pin path keeps the dev argv rule, exactly.
    PBUILD_J="$(js_str "$PREPO/.tmp-dist/electron-dev/build")"
    window_argv "$PDEV" true "pin: exe, build, --home ABS" "[$DEXE,$PBUILD_J,\"--home\",\"/h\"]"
    window_argv "$PDEV" true "pin: with --dev-url" "[$DEXE,$PBUILD_J,\"--home\",\"/h\",$DURL]"
    window_argv "$PDEV" false "pin: the executable alone (the release form)" "[$DEXE]"
    window_argv "$PDEV" false "pin: another build directory" "[$DEXE,$(js_str "$L/other-build"),\"--home\",\"/h\"]"
    window_argv "$PDEV" false "pin: --inspect after the form" "[$DEXE,$PBUILD_J,\"--home\",\"/h\",$DURL,\"--inspect\"]"
    window_argv "$PDEV" false "pin: --remote-debugging-port=0 before the build" "[$DEXE,\"--remote-debugging-port=0\",$PBUILD_J,\"--home\",\"/h\"]"
    found="$(strings -a "$PIN_HELPER" | grep -oE "$PIN_MARKERS" | sort -u | wc -l | tr -d ' ')"
    if [ "$found" = 3 ]; then ok "the dev flavour has the pin path (strings finds its 3 markers, so the release check above can see them)"
    else not_ok "the dev flavour has the pin path (strings)" "found $found of 3 markers"; fi

    if [ -n "$PIN_FIXTURE" ]; then
      # The fixture (signed as the ad hoc dev app is, CDHash PIN) at each layout's dev app path, with its build dir.
      pin_layout() { mkdir -p "$1/.tmp-dist/electron-dev/build"; cp -R "$PIN_FIXTURE" "$1/.tmp-dist/electron-dev/"; }
      pin_layout "$PREPO"
      TPREPO="-"
      TPDEV="-"
      if [ -n "$TEAM_HELPER" ] && [ -x "$TEAM_HELPER" ]; then
        TPREPO="$L/tprepo"
        TPDEV="$TPREPO/native/helper/bin/locket-helper"
        make_layout "$TPREPO/native/helper/bin" "$TPREPO/dist/agent" "$TEAM_HELPER"
        pin_layout "$TPREPO"
      fi
      if [ -n "$NDEV" ]; then pin_layout "$L/nprepo"; fi
      mkdir -p "$L/elsewhere" "$L/other-build"
      cp -R "$PIN_FIXTURE" "$L/elsewhere/"
      cat >"$TMP/pinwindow.mjs" <<'JS'
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { check, peer, server, sleep } from "./lib.mjs";
const [dir, pinHelper, pinRepo, teamHelper, teamRepo, nopinHelper, nopinRepo, elsewhere, otherBuild] = process.argv.slice(2);
const bundle = repo => path.join(repo, ".tmp-dist/electron-dev/Locket Dev.app");
const exe = b => path.join(b, "Contents/MacOS/Electron");
const dev = repo => [path.join(repo, ".tmp-dist/electron-dev/build"), "--home", "/tmp/lsh-home"];
const url = ["--dev-url", "http://127.0.0.1:5173/dev.html"];
const pin = { helper: pinHelper, exe: exe(bundle(pinRepo)), args: dev(pinRepo) };
const cases = [
  { ...pin, desc: "pin: the ad hoc dev app (the fixture) at the dev candidate path, the dev argv", expect: true },
  { ...pin, desc: "pin: the same with --dev-url", args: [...dev(pinRepo), ...url], expect: true },
  { ...pin, desc: "pin: --inspect after the dev form", args: [...dev(pinRepo), ...url, "--inspect"], expect: false },
  { ...pin, desc: "pin: another build directory", args: [otherBuild, "--home", "/tmp/lsh-home"], expect: false },
  { ...pin, desc: "pin: ELECTRON_RUN_AS_NODE=1 in its environment", env: { ELECTRON_RUN_AS_NODE: "1" }, expect: false },
  { ...pin, desc: "pin: NODE_OPTIONS in its environment", env: { NODE_OPTIONS: "--inspect" }, expect: false },
  { ...pin, desc: "pin: NODE_COMPILE_CACHE in its environment", env: { NODE_COMPILE_CACHE: "/tmp/lsh-cc" }, expect: false },
  { ...pin, desc: "pin: the same bundle elsewhere (not the dev candidate path)", exe: exe(path.join(elsewhere, "Locket Dev.app")), expect: false },
  teamHelper !== "-" && { desc: "TEAM and the pin: the same fixture at that layout's dev path (TEAM's requirement, the pin ignored)",
    helper: teamHelper, exe: exe(bundle(teamRepo)), args: dev(teamRepo), expect: false },
  nopinHelper !== "-" && { desc: "no TEAM and no pin: the same fixture at that layout's dev path",
    helper: nopinHelper, exe: exe(bundle(nopinRepo)), args: dev(nopinRepo), expect: false },
  // Last: it changes the pin layout's bundle on disk while the process runs (its dynamic CDHash is unchanged).
  { ...pin, desc: "pin: a sealed resource of the running app's bundle changed on disk (the strict static validation)",
    tamper: path.join(bundle(pinRepo), "Contents/Resources/sealed.txt"), expect: false },
].filter(Boolean);
const { srv, sock, accepted } = await server(dir, "pw");
try {
  for (const c of cases) {
    const child = spawn(c.exe, c.args, { stdio: "ignore", env: { PATH: process.env.PATH, ...c.env, LSH_SOCK: sock } });
    const exited = once(child, "exit");
    try {
      const s = await Promise.race([accepted(), sleep(10000).then(() => { throw new Error("the fixture did not connect"); })]);
      if (c.tamper) fs.appendFileSync(c.tamper, "changed\n");
      const { answer: r } = await peer(c.helper, s, []);
      check(`${c.desc} → nativeWindow ${c.expect}`,
        r && r.complete === true && r.nativeWindow === c.expect && r.chain[0].pid === child.pid, JSON.stringify(r)?.slice(0, 300));
      s.destroy();
    } catch (e) {
      check(c.desc, false, String(e));
    } finally {
      child.kill("SIGTERM");
      if (await Promise.race([exited.then(() => true), sleep(2000).then(() => false)]) === false) child.kill("SIGKILL");
    }
  }
} finally {
  srv.close();
}
console.log("# done");
JS
      node_checks pinwindow "$TMP/pinwindow.mjs" "$TMP" "$PDEV" "$PREPO" "$TPDEV" "$TPREPO" "${NDEV:--}" "$L/nprepo" \
        "$L/elsewhere" "$L/other-build"
    else
      echo "# (no cc or codesign for the pin fixture: the end-to-end pin checks are skipped)"
    fi
  fi
fi

printf 'not json at all' >"$TMP/garbage.req"
OUT="$("$HELPER" se-agree <"$TMP/garbage.req" 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
check "se-agree from bash → untrusted_launcher, before the request is even read" "r.type === 'error' && r.code === 'untrusted_launcher' && keys(r) === 'type,code,message'"

echo "# se-agree from an accepted launcher: validation, then a bogus key blob rejected before any UI"
cat >"$TMP/requests.mjs" <<'JS'
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
const [dir, fixtures] = process.argv.slice(2);
const e = crypto.createECDH("prime256v1"); e.generateKeys();
const pub = e.getPublicKey().toString("base64");
const blob = crypto.randomBytes(300).toString("base64");
const approval = JSON.parse(fs.readFileSync(path.join(fixtures, "approval-run.json"), "utf8")).panel;
const token = JSON.parse(fs.readFileSync(path.join(fixtures, "token-agent.json"), "utf8")).panel;
const base = { key_blob: blob, peer_public_key: pub, reason: "unlock 3 secrets from api [staging] for npm test", timeout_s: 60 };
const windowAuth = { pid: process.pid, pidversion: 0, uniqueid: 0, start: 0 };
const directPanel = { ...approval, op: 'window_session', durations: [], agent: null, verified: true };
const out = {
  "approval": { ...base, panel: approval },
  "token": { ...base, panel: token },
  "no-panel": { ...base },
  "bad-kind": { ...base, panel: { ...approval, kind: "other" } },
  "v1-panel": { ...base, panel: { command: "npm test", where: "this repo", cwd: "~", env: "dev", protected: false, op: "run", names: ["A"], missing: [], choices: ["once"] } },
  "approval-bad-duration": { ...base, panel: { ...approval, durations: ["once", "minutes:480"] } },
  "token-short-chain": { ...base, panel: { ...token, chain: token.chain.slice(0, 1) } },
  "bad-blob-base64": { ...base, key_blob: "%%%", panel: approval },
  "empty-reason": { ...base, reason: "", panel: approval },
  "long-reason": { ...base, reason: "r".repeat(121), panel: approval },
  "bad-timeout": { ...base, timeout_s: -1, panel: approval },
  "window-forged": { ...base, panel: directPanel, window_auth: windowAuth },
  "window-wrong-op": { ...base, panel: { ...directPanel, op: 'set' }, window_auth: windowAuth },
  "window-token": { ...base, panel: token, window_auth: windowAuth },
  "window-bad-tuple": { ...base, panel: directPanel, window_auth: { ...windowAuth, pid: '123' } },
};
for (const [k, v] of Object.entries(out)) fs.writeFileSync(path.join(dir, `agree-${k}.json`), JSON.stringify(v));
JS
node "$TMP/requests.mjs" "$TMP" "$HERE/snapshots"
agree() { agent "$DEV" se-agree "$TMP/agree-$1.json" -- "$L/repo/dist/agent/main.js"; }
agree_error() { agree "$1"; check "se-agree ($2) → error $3" "r.type === 'error' && r.code === '$3' && keys(r) === 'type,code,message'"; }
agree_error no-panel "no panel: required in protocol 2" bad_request
agree_error bad-kind "panel.kind other" bad_request
agree_error v1-panel "a protocol-1 panel" bad_request
agree_error approval-bad-duration "the v1 duration minutes:480" bad_request
agree_error token-short-chain "a token panel with a one-item chain" bad_request
agree_error bad-blob-base64 "key_blob not base64" bad_base64
agree_error empty-reason "empty reason" bad_request
agree_error long-reason "reason over 120 characters" bad_request
agree_error bad-timeout "negative timeout_s" bad_request
agree_error window-forged "forged window process tuple" untrusted_launcher
agree_error window-wrong-op "direct authentication for a write" untrusted_launcher
agree_error window-token "direct authentication for a token" untrusted_launcher
agree_error window-bad-tuple "non-numeric window process identity" bad_request
if [ "$SE_AVAILABLE" = "true" ] && [ "$LIVE_GUI" = "true" ]; then
  agree_error approval "a valid approval panel, a bogus key blob: rejected before any UI" bad_key_blob
  agree_error token "a valid token panel, a bogus key blob: rejected before any UI" bad_key_blob
elif [ "$SE_AVAILABLE" = "true" ]; then
  agree_error approval "a valid approval panel without a usable GUI session: before any UI" no_gui
  agree_error token "a valid token panel without a usable GUI session: before any UI" no_gui
else
  agree_error approval "a valid approval panel, no Secure Enclave" se_unavailable
fi

echo "# panels: validation (debug-decision and se-agree share it), decisions, snapshots"
if command -v swiftc >/dev/null && [ -d "$HERE/Sources" ]; then
  presentation_sources=()
  for f in "$HERE"/Sources/*.swift; do
    case "$(basename "$f")" in main.swift|SigningTeam.swift) ;; *) presentation_sources+=("$f");; esac
  done
  printf '%s\n' 'enum SigningTeam { static let team: String? = nil; static let devWindowCDHash: String? = nil }' >"$TMP/presentation-team.swift"
  if swiftc -Onone -swift-version 6 -target "$(uname -m)-apple-macos13.0" -module-cache-path "$TMP/presentation-cache" \
      "${presentation_sources[@]}" "$TMP/presentation-team.swift" "$HERE/tests/RunPresentationTest.swift" -o "$TMP/presentation-test" \
      && "$TMP/presentation-test" "$HERE/snapshots/approval-run.json"; then
    ok "the Swift run presentation passes the full sanitized command, names and requester to Electron"
  else
    not_ok "the Swift run presentation must preserve the complete consent details"
  fi
fi
cat >"$TMP/panels.mjs" <<'JS'
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
const [helper, fixtures] = process.argv.slice(2);
const ok = m => console.log(`ok   ${m}`);
const fail = (m, d = "") => console.log(`FAIL ${m}${d ? "\n     " + d : ""}`);
const load = n => JSON.parse(fs.readFileSync(path.join(fixtures, `${n}.json`), "utf8")).panel;
const A = { ...load("approval-write"), durations: ["once", "minutes:15", "minutes:60", "minutes:240", "until-lock", "custom"] };
const legacyRun = { ...load("approval-run"), durations: A.durations };
const T = load("token-agent");
const run = (sub, req) => {
  const p = spawnSync(helper, [sub], { input: JSON.stringify(req) });
  const lines = p.stdout.toString().split("\n").filter(Boolean);
  if (p.status !== 0 || lines.length !== 1 || p.stderr.length) return { bad: `exit ${p.status}, ${lines.length} lines, stderr ${p.stderr}` };
  return JSON.parse(lines[0]);
};
const decide = (panel, state) => run("debug-decision", state === undefined ? { panel } : { panel, state });
const tokenAnswer = { selected: [1], duration: "custom", amount: "3", unit: "days" };
const fromElectron = changes => run("debug-decision", { panel: T, tokenAnswer: { ...tokenAnswer, ...changes } });
const narrowed = fromElectron({});
if (narrowed.enabled && narrowed.decision.names.join() === T.names[1] && narrowed.decision.duration.minutes === 4320)
  ok("Electron checkbox selection maps to original names and duration");
else fail("Electron checkbox selection and duration", JSON.stringify(narrowed));
for (const changes of [{ selected: [] }, { selected: [0, 0] }, { selected: [-1] }, { selected: [2] }, { amount: "31" }, { duration: "once" }]) {
  const r = fromElectron(changes);
  if (r.enabled === false && r.decision === null) ok("invalid Electron answer refused " + JSON.stringify(changes));
  else fail("invalid Electron answer", JSON.stringify(r));
}
const without = (o, k) => { const c = { ...o }; delete c[k]; return c; };
const s = n => "x".repeat(n);
const items = n => Array.from({ length: n }, (_, i) => `N${i}`);
const chain = n => Array.from({ length: n }, (_, i) => ({ name: `p${i}`, pid: 100 + i, agent: false, root: false }));

// --- validation: each case must be refused (bad_request) or accepted
const refusedCases = [
  ...["kind", "op", "title", "project", "env", "names", "missing", "command", "cwd", "chain", "verified", "agent", "durations", "maxMinutes"]
    .map(k => [`approval without \`${k}\``, without(A, k)]),
  ["approval op empty", { ...A, op: "" }], ["approval op 65 characters", { ...A, op: s(65) }],
  ["approval title empty", { ...A, title: "" }], ["approval title 257 characters", { ...A, title: s(257) }],
  ["approval project empty", { ...A, project: "" }], ["approval project 257 characters", { ...A, project: s(257) }],
  ["approval env 257 characters", { ...A, env: s(257) }], ["approval env a number", { ...A, env: 7 }],
  ["approval 257 names", { ...A, names: items(257) }], ["approval an empty name", { ...A, names: ["A", ""] }],
  ["approval a 1025-character name", { ...A, names: [s(1025)] }], ["approval 257 missing", { ...A, missing: items(257) }],
  ["approval command 16385 characters", { ...A, command: s(16385) }], ["approval cwd 4097 characters", { ...A, cwd: s(4097) }],
  ["approval detail 1025 characters", { ...A, detail: s(1025) }], ["approval detail a number", { ...A, detail: 7 }],
  ["approval 33 chain items", { ...A, chain: chain(33) }], ["approval verified with an empty chain", { ...A, chain: [] }],
  ["approval chain pid 0", { ...A, chain: [{ name: "a", pid: 0, agent: false, root: false }] }],
  ["approval chain pid 100000", { ...A, chain: [{ name: "a", pid: 100000, agent: false, root: false }] }],
  ["approval chain pid 1.5", { ...A, chain: [{ name: "a", pid: 1.5, agent: false, root: false }] }],
  ["approval chain name empty", { ...A, chain: [{ name: "", pid: 5, agent: false, root: false }] }],
  ["approval chain name 257 characters", { ...A, chain: [{ name: s(257), pid: 5, agent: false, root: false }] }],
  ["approval chain item without root", { ...A, chain: [{ name: "a", pid: 5, agent: false }] }],
  ["approval chain agent not a boolean", { ...A, chain: [{ name: "a", pid: 5, agent: 1, root: false }] }],
  ["approval whyUnverified 1025 characters", { ...A, verified: false, chain: [], whyUnverified: s(1025) }],
  ["approval agent empty", { ...A, agent: "" }], ["approval agent 257 characters", { ...A, agent: s(257) }],
  ["approval unknown duration", { ...A, durations: ["once", "forever"] }], ["approval duplicate duration", { ...A, durations: ["once", "once"] }],
  ["approval v1 duration minutes:480", { ...A, durations: ["minutes:480"] }], ["approval session is a token option", { ...A, durations: ["session"] }],
  ["approval maxMinutes 719", { ...A, maxMinutes: 719 }], ["approval maxMinutes 721", { ...A, maxMinutes: 721 }],
  ["approval maxMinutes a string", { ...A, maxMinutes: "720" }], ["approval verified a string", { ...A, verified: "yes" }],
  ["panel kind unknown", { ...A, kind: "grant" }], ["panel not an object", "panel"], ["panel null", null],
  ...["project", "env", "names", "cwd", "chain", "root", "rootPath", "agent", "label", "durations", "preselect", "maxMinutes"]
    .map(k => [`token without \`${k}\``, without(T, k)]),
  ["token project empty", { ...T, project: "" }], ["token project null", { ...T, project: null }], ["token env 257 characters", { ...T, env: s(257) }],
  ["token no names", { ...T, names: [] }], ["token 257 names", { ...T, names: items(257) }], ["token a name twice", { ...T, names: ["A", "A"] }],
  ["token a one-item chain", { ...T, chain: chain(1) }], ["token 33 chain items", { ...T, chain: chain(33) }],
  ["token root pid 0", { ...T, root: { ...T.root, pid: 0 } }], ["token root without agent", { ...T, root: without(T.root, "agent") }],
  ["token rootPath empty", { ...T, rootPath: "" }], ["token rootPath 4097 characters", { ...T, rootPath: s(4097) }],
  ["token agent empty", { ...T, agent: "" }], ["token label 257 characters", { ...T, label: s(257) }],
  ["token four durations", { ...T, durations: T.durations.slice(0, 4) }], ["token durations with once", { ...T, durations: ["once", ...T.durations.slice(1)] }],
  ["token durations with a duplicate", { ...T, durations: [...T.durations, "session"] }],
  ["token preselect once", { ...T, preselect: "once" }], ["token preselect until-lock", { ...T, preselect: "until-lock" }],
  ["token preselect custom without customMinutes", { ...T, preselect: "custom" }],
  ["token customMinutes 0", { ...T, preselect: "custom", customMinutes: 0 }], ["token customMinutes 43201", { ...T, preselect: "custom", customMinutes: 43201 }],
  ["token customMinutes out of range even when not preselected", { ...T, customMinutes: 50000 }],
  ["token maxMinutes 720", { ...T, maxMinutes: 720 }],
];
for (const [name, panel] of refusedCases) {
  const r = decide(panel);
  if (r.type === "error" && r.code === "bad_request" && Object.keys(r).join() === "type,code,message") ok(`${name} → bad_request`);
  else fail(`${name} → bad_request`, JSON.stringify(r).slice(0, 200));
}
const acceptedCases = [
  ["the approval fixture", A], ["the token fixture", T],
  ["approval without detail / whyUnverified (optional)", A], ["approval detail null", { ...A, detail: null }],
  ["approval project and env null", { ...A, project: null, env: null }], ["approval unverified with an empty chain", { ...A, verified: false, chain: [] }],
  ["approval no durations", { ...A, durations: [] }], ["approval 256 names, 32 chain items", { ...A, names: items(256), chain: chain(32) }],
  ["approval unknown keys ignored", { ...A, extra: { nested: true } }], ["approval durations in another order", { ...A, durations: [...A.durations].reverse() }],
  ["approval strings at their limits", { ...A, op: s(64), title: s(256), project: s(256), env: s(256), command: s(16384), cwd: s(4096), detail: s(1024), agent: s(256) }],
  ["token agent, label and rootPath null", { ...T, agent: null, label: null, rootPath: null }], ["token label empty", { ...T, label: "" }],
  ["token durations in another order", { ...T, durations: [...T.durations].reverse() }],
  ["token preselect custom with customMinutes 43200", { ...T, preselect: "custom", customMinutes: 43200 }],
  ["token 256 names", { ...T, names: items(256) }],
];
for (const [name, panel] of acceptedCases) {
  const r = decide(panel);
  if (r.type === "decision" && Object.keys(r).join() === "type,enabled,decision") ok(`${name} → accepted`);
  else fail(`${name} → accepted`, JSON.stringify(r).slice(0, 200));
}

// --- decisions (what Approve / Allow sends; null = the button is disabled)
const D = (name, panel, state, expected) => {
  const r = decide(panel, state);
  const got = r.type === "decision" ? JSON.stringify(r.decision) : JSON.stringify(r);
  const enabled = r.type === "decision" && r.enabled === (expected !== null);
  if (got === JSON.stringify(expected) && enabled) ok(`decision: ${name}`);
  else fail(`decision: ${name}`, `got ${got}`);
};
const appr = choice => ({ kind: "approval", choice });
const mins = minutes => ({ type: "minutes", minutes });
for (const [answer, expected] of [
  [{ duration: "once", amount: "30", unit: "minutes" }, appr({ type: "once" })],
  ...["minutes:15", "minutes:60", "until-lock", "custom"].map(duration => [{ duration, amount: "30", unit: "minutes" }, null]),
]) {
  const r = run("debug-decision", { panel: legacyRun, runAnswer: answer });
  if (r.enabled === (expected !== null) && JSON.stringify(r.decision) === JSON.stringify(expected)) ok("Electron run approval: " + answer.duration);
  else fail("Electron run approval: " + answer.duration, JSON.stringify(r));
}
D("AppKit run with legacy durations approves once", legacyRun, undefined, appr({ type: "once" }));
D("approval initial state: Once", A, undefined, appr({ type: "once" }));
D("approval 15 minutes", A, { duration: "minutes:15" }, appr(mins(15)));
D("approval 1 hour", A, { duration: "minutes:60" }, appr(mins(60)));
D("approval 4 hours", A, { duration: "minutes:240" }, appr(mins(240)));
D("approval until the screen locks", A, { duration: "until-lock" }, appr({ type: "until-lock" }));
D("approval Custom… starts at 30 minutes", A, { duration: "custom" }, appr(mins(30)));
D("approval Custom… 90 minutes", A, { duration: "custom", custom_value: "90", custom_unit: "minutes" }, appr(mins(90)));
D("approval Custom… 12 hours = 720", A, { duration: "custom", custom_value: "12", custom_unit: "hours" }, appr(mins(720)));
D("approval Custom… 720 minutes", A, { duration: "custom", custom_value: "720", custom_unit: "minutes" }, appr(mins(720)));
D("approval Custom… 13 hours: disabled", A, { duration: "custom", custom_value: "13", custom_unit: "hours" }, null);
D("approval Custom… 721 minutes: disabled", A, { duration: "custom", custom_value: "721" }, null);
D("approval Custom… 0: disabled", A, { duration: "custom", custom_value: "0" }, null);
D("approval Custom… empty: disabled", A, { duration: "custom", custom_value: "" }, null);
D("approval Custom… 1.5: disabled", A, { duration: "custom", custom_value: "1.5", custom_unit: "hours" }, null);
D("approval Custom… -5: disabled", A, { duration: "custom", custom_value: "-5" }, null);
D("approval Custom… text: disabled", A, { duration: "custom", custom_value: "ten" }, null);
D("approval Custom… 7 digits: disabled", A, { duration: "custom", custom_value: "0000090" }, null);
D("approval Custom… ' 45 ' (spaces trimmed)", A, { duration: "custom", custom_value: " 45 " }, appr(mins(45)));
D("approval a Custom… value is ignored for a preset", A, { duration: "minutes:15", custom_value: "ten" }, appr(mins(15)));
const noLock = { ...A, durations: ["once", "minutes:15", "minutes:60", "minutes:240", "custom"] };
D("approval without until-lock: still Once by default", noLock, undefined, appr({ type: "once" }));
D("unverified approval offered durations anyway: Once only", { ...A, verified: false, chain: [] }, undefined, appr({ type: "once" }));
D("agent approval offered durations anyway: Once only", { ...A, agent: "claude (4242)" }, undefined, appr({ type: "once" }));
D("approval with no durations: Once", { ...A, durations: [] }, undefined, appr({ type: "once" }));
const tok = (names, duration) => ({ kind: "token", names, duration });
const T3 = { ...T, names: ["PSQL_URL", "STRIPE_KEY", "SENTRY_DSN"] };
D("token initial state: every name, the preselected 1 hour", T3, undefined, tok(["PSQL_URL", "STRIPE_KEY", "SENTRY_DSN"], mins(60)));
D("token one name unticked (panel order kept)", T3, { unticked: ["STRIPE_KEY"] }, tok(["PSQL_URL", "SENTRY_DSN"], mins(60)));
D("token every name unticked: Allow disabled", T3, { unticked: ["PSQL_URL", "STRIPE_KEY", "SENTRY_DSN"] }, null);
D("token 15 minutes", T3, { duration: "minutes:15" }, tok(T3.names, mins(15)));
D("token 4 hours", T3, { duration: "minutes:240" }, tok(T3.names, mins(240)));
D("token until this session exits", T3, { duration: "session" }, tok(T3.names, { type: "session" }));
D("token Custom… 3 days = 4320", T3, { duration: "custom", custom_value: "3", custom_unit: "days" }, tok(T3.names, mins(4320)));
D("token Custom… 30 days = 43200", T3, { duration: "custom", custom_value: "30", custom_unit: "days" }, tok(T3.names, mins(43200)));
D("token Custom… 720 hours = 43200", T3, { duration: "custom", custom_value: "720", custom_unit: "hours" }, tok(T3.names, mins(43200)));
D("token Custom… 31 days: disabled", T3, { duration: "custom", custom_value: "31", custom_unit: "days" }, null);
D("token Custom… 721 hours: disabled", T3, { duration: "custom", custom_value: "721", custom_unit: "hours" }, null);
D("token Custom… 43201 minutes: disabled", T3, { duration: "custom", custom_value: "43201", custom_unit: "minutes" }, null);
D("token Custom… starts from the preselected 1 hour", T3, { duration: "custom" }, tok(T3.names, mins(60)));
D("token preselected custom 4320 (shown as 3 days)", { ...T3, preselect: "custom", customMinutes: 4320 }, undefined, tok(T3.names, mins(4320)));
D("token preselected custom 90 minutes", { ...T3, preselect: "custom", customMinutes: 90 }, undefined, tok(T3.names, mins(90)));
D("token preselected session", { ...T3, preselect: "session" }, undefined, tok(T3.names, { type: "session" }));
D("token preselected 15 minutes", { ...T3, preselect: "minutes:15" }, undefined, tok(T3.names, mins(15)));
const odd = { ...T, names: ["A‮B", "C←D", "E".repeat(1024)] };
D("token decision names are the strings sent, whatever the display shows", odd, undefined, tok(odd.names, mins(60)));
const refusedStates = [
  ["a timed run approval from a legacy caller", legacyRun, { duration: "minutes:15" }],
  ["a duration the approval panel does not offer", noLock, { duration: "until-lock" }],
  ["a token option on an approval panel", A, { duration: "session" }],
  ["an approval option on a token panel", T, { duration: "once" }],
  ["days on an approval panel", A, { duration: "custom", custom_unit: "days" }],
  ["unticking on an approval panel", A, { unticked: ["DATABASE_URL"] }],
  ["unticking a name the token panel does not have", T, { unticked: ["NOPE"] }],
  ["any duration on an unverified approval panel", { ...A, verified: false, chain: [] }, { duration: "minutes:15" }],
];
for (const [name, panel, state] of refusedStates) {
  const r = decide(panel, state);
  if (r.type === "error" && r.code === "bad_request") ok(`state refused: ${name}`);
  else fail(`state refused: ${name}`, JSON.stringify(r).slice(0, 200));
}
console.log("# done");
JS
node_checks panels "$TMP/panels.mjs" "$HELPER" "$HERE/snapshots"

echo "# panel-snapshot of every fixture, offscreen (both panels; unverified, agent, marker-free, custom, many names)"
for fixture in "$HERE"/snapshots/*.json; do
  base="$(basename "$fixture" .json)"
  for appearance in light dark; do
    REQ="$(node -e 'const fs=require("fs");const [f,out,a]=process.argv.slice(1);process.stdout.write(JSON.stringify({...JSON.parse(fs.readFileSync(f,"utf8")),out,appearance:a}))' "$fixture" "$TMP/$base-$appearance.png" "$appearance")"
    call panel-snapshot "$REQ"
    check "panel-snapshot $base ($appearance)" "r.type === 'snapshot' && r.width === 1000 && r.height > 300 && require('fs').readFileSync(r.out).subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))"
  done
done
expect_error "panel-snapshot relative out path" panel-snapshot "{\"panel\":$(node -e 'process.stdout.write(JSON.stringify(require(process.argv[1]).panel))' "$HERE/snapshots/approval-run.json"),\"out\":\"x.png\"}" bad_request
expect_error "panel-snapshot with an invalid panel" panel-snapshot "{\"panel\":{\"kind\":\"token\"},\"out\":\"$TMP/x.png\"}" bad_request
expect_error "panel-snapshot appearance sepia" panel-snapshot "{\"panel\":$(node -e 'process.stdout.write(JSON.stringify(require(process.argv[1]).panel))' "$HERE/snapshots/approval-run.json"),\"out\":\"$TMP/x.png\",\"appearance\":\"sepia\"}" bad_request

echo "# copy (private pasteboard $PB_NAME, never the general one)"
pb_read() {
  OUT="$(printf '{"pasteboard":"%s"}' "$PB_NAME" | "$HELPER" debug-read-pasteboard 2>"$TMP/stderr")"; CODE=$?
  ERR="$(cat "$TMP/stderr")"
}
b64() { printf '%s' "$1" | base64; }
copy_bg() {
  printf '{"value":"%s","clear_after_s":%s,"pasteboard":"%s"}' "$(b64 "$1")" "$2" "$PB_NAME" \
    | "$HELPER" copy >"$TMP/$3.out" 2>"$TMP/$3.err" &
  COPY_PID=$!
  BG_PIDS+=("$COPY_PID")
}
V1="s3cret-one-$RANDOM-é"
copy_bg "$V1" 1 copy1
if wait_line "$TMP/copy1.out" 2; then
  OUT="$(cat "$TMP/copy1.out")"; CODE=0; ERR=""
  check "copy answers {type:'ok'} immediately" "keys(r) === 'type' && r.type === 'ok'"
else
  not_ok "copy answers {type:'ok'} immediately" "no line within 2 s"
fi
pb_read
check "copy wrote the value with the concealed and transient types" \
  "b(r.value).toString() === $(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$V1") && ['public.utf8-plain-text','org.nspasteboard.ConcealedType','org.nspasteboard.TransientType'].every(t => r.types.includes(t))"
wait_exit "$COPY_PID" 4
if [ "$WAIT_CODE" -eq 0 ]; then ok "copy exits 0 after clear_after_s"; else not_ok "copy exits 0 after clear_after_s" "status $WAIT_CODE"; fi
pb_read
check "copy cleared the pasteboard after ~1 s" "r.value === null && r.types.length === 0"
if [ ! -s "$TMP/copy1.err" ]; then ok "copy wrote nothing on stderr"; else not_ok "copy wrote nothing on stderr" "$(cat "$TMP/copy1.err")"; fi
if strings "$HELPER" | grep -q 'prepareForNewContentsWithOptions:' && ! strings "$HELPER" | grep -q 'declareTypes:owner:'; then
  ok "copy writes with prepareForNewContents(with: .currentHostOnly) (no Universal Clipboard)"
else
  not_ok "copy writes with prepareForNewContents(with: .currentHostOnly) (no Universal Clipboard)"
fi
V2="second-$RANDOM"; V3="third-$RANDOM"
copy_bg "$V2" 1 copy2; PID2=$COPY_PID
wait_line "$TMP/copy2.out" 2
copy_bg "$V3" 3 copy3; PID3=$COPY_PID
wait_line "$TMP/copy3.out" 2
wait_exit "$PID2" 4
pb_read
check "copy does not clear when the pasteboard changed since its write" "b(r.value).toString() === '$V3'"
wait_exit "$PID3" 5
pb_read
check "the later copy still clears its own value" "r.value === null"

echo "# malformed input → {type:'error'}, exit 0"
B65="$(node -e 'const c=require("crypto").createECDH("prime256v1");c.generateKeys();process.stdout.write(c.getPublicKey().toString("base64"))')"
K32="$(node -e 'process.stdout.write(require("crypto").randomBytes(32).toString("base64"))')"
OUT="$("$HELPER" bogus </dev/null 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
check "unknown subcommand → error unknown_subcommand" "r.type === 'error' && r.code === 'unknown_subcommand'"
OUT="$("$HELPER" </dev/null 2>/dev/null)"; CODE=$?; ERR=""
check "no subcommand → error usage" "r.type === 'error' && r.code === 'usage'"
OUT="$("$HELPER" version extra </dev/null 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
check "extra argument → error usage" "r.type === 'error' && r.code === 'usage'"
OUT="$("$HELPER" se-agree extra </dev/null 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
check "se-agree with an extra argument → error usage (before the launcher check)" "r.type === 'error' && r.code === 'usage'"
expect_error "invalid JSON" version 'not json' bad_request
expect_error "truncated JSON" test-agree '{"private_key":' bad_request
expect_error "JSON array instead of object" version '[]' bad_request
expect_error "JSON string instead of object" available '"x"' bad_request
expect_error "oversized request" version "{\"pad\":\"$(head -c 1100000 /dev/zero | tr '\0' a)\"}" request_too_large
expect_error "test-agree missing field" test-agree "{\"private_key\":\"$K32\"}" bad_request
expect_error "test-agree wrong type" test-agree "{\"private_key\":32,\"peer_public_key\":\"$B65\"}" bad_request
expect_error "test-agree bad base64" test-agree "{\"private_key\":\"not*base64\",\"peer_public_key\":\"$B65\"}" bad_base64
expect_error "test-agree base64 with whitespace" test-agree "{\"private_key\":\"${K32:0:20} ${K32:20}\",\"peer_public_key\":\"$B65\"}" bad_base64
# Force a URL-only character: random base64 may contain neither + nor /, making a conversion a no-op.
# Check each field separately so rejecting the private key cannot hide a permissive peer-key decoder.
expect_error "test-agree private key base64url alphabet" test-agree "{\"private_key\":\"_${K32:1}\",\"peer_public_key\":\"$B65\"}" bad_base64
expect_error "test-agree peer key base64url alphabet" test-agree "{\"private_key\":\"$K32\",\"peer_public_key\":\"-${B65:1}\"}" bad_base64
expect_error "test-agree non-canonical base64 (non-zero pad bits)" test-agree "{\"private_key\":\"QR==\",\"peer_public_key\":\"$B65\"}" bad_base64
expect_error "test-agree 31-byte scalar" test-agree "{\"private_key\":\"$(head -c 31 /dev/urandom | base64)\",\"peer_public_key\":\"$B65\"}" bad_length
expect_error "test-agree 33-byte scalar" test-agree "{\"private_key\":\"$(head -c 33 /dev/urandom | base64)\",\"peer_public_key\":\"$B65\"}" bad_length
expect_error "test-agree zero scalar" test-agree "{\"private_key\":\"$(head -c 32 /dev/zero | base64)\",\"peer_public_key\":\"$B65\"}" bad_private_key
expect_error "test-agree scalar = n" test-agree "{\"private_key\":\"$(node -e 'process.stdout.write(Buffer.from("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551","hex").toString("base64"))')\",\"peer_public_key\":\"$B65\"}" bad_private_key
expect_error "test-agree 64-byte peer key" test-agree "{\"private_key\":\"$K32\",\"peer_public_key\":\"$(head -c 64 /dev/urandom | base64)\"}" bad_length
expect_error "test-agree 33-byte compressed peer key" test-agree "{\"private_key\":\"$K32\",\"peer_public_key\":\"$(node -e 'const c=require("crypto").createECDH("prime256v1");c.generateKeys();process.stdout.write(c.getPublicKey(null,"compressed").toString("base64"))')\"}" bad_length
expect_error "test-agree 65-byte peer key not starting 0x04" test-agree "{\"private_key\":\"$K32\",\"peer_public_key\":\"$(node -e 'const b=Buffer.from(process.argv[1],"base64");b[0]=5;process.stdout.write(b.toString("base64"))' "$B65")\"}" bad_public_key
expect_error "test-agree peer point not on the curve" test-agree "{\"private_key\":\"$K32\",\"peer_public_key\":\"$(node -e 'const b=Buffer.from(process.argv[1],"base64");b[64]^=1;process.stdout.write(b.toString("base64"))' "$B65")\"}" bad_public_key
SECRET_VALUE="do-not-leak-$RANDOM"
expect_error "copy bad base64 (pasteboard untouched)" copy "{\"value\":\"$SECRET_VALUE!\",\"clear_after_s\":1,\"pasteboard\":\"$PB_NAME\"}" bad_base64
if printf '%s' "$OUT$ERR" | grep -q "$SECRET_VALUE"; then not_ok "copy error does not echo the value"; else ok "copy error does not echo the value"; fi
expect_error "copy non-UTF-8 value" copy "{\"value\":\"/w==\",\"clear_after_s\":1,\"pasteboard\":\"$PB_NAME\"}" bad_utf8
expect_error "copy clear_after_s 0" copy "{\"value\":\"eA==\",\"clear_after_s\":0,\"pasteboard\":\"$PB_NAME\"}" bad_request
expect_error "copy refuses a system pasteboard name" copy '{"value":"eA==","clear_after_s":1,"pasteboard":"Apple CFPasteboard general"}' bad_request
expect_error "debug-read-pasteboard requires a name" debug-read-pasteboard '{}' bad_request

X86="$HERE/.build/x86_64/locket-helper"
if [ "$HELPER" = "$HERE/bin/locket-helper" ] && [ -x "$X86" ] && [ "$(uname -m)" = arm64 ] && arch -x86_64 /usr/bin/true 2>/dev/null; then
  echo "# x86_64 build under Rosetta"
  OUT="$(printf '{}' | arch -x86_64 "$X86" version 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
  check "x86_64 version" "r.type === 'version' && r.version === '0.5.0' && r.protocol === 2"
  OUT="$(printf '{"private_key":"%s","peer_public_key":"%s"}' "$(node -e 'const o=Buffer.alloc(32);o[31]=1;process.stdout.write(o.toString("base64"))')" "$B65" | arch -x86_64 "$X86" test-agree 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
  check "x86_64 test-agree (scalar 1 → X of peer)" "b(r.shared_secret).equals(b('$B65').subarray(1, 33))"
  OUT="$(python3 "$TMP/fd3.py" "$X86" pair "$TMP/x" 2>"$TMP/stderr")"; CODE=$?; ERR="$(cat "$TMP/stderr")"
  check "x86_64 peer: the same struct layout under Rosetta (complete chain)" "r.pid_is_me && r.complete === true && r.chain1_is_parent"
  make_layout "$L/x64/native/helper/bin" "$L/x64/dist/agent" "$X86"
  agent "$L/x64/native/helper/bin/locket-helper" launcher-check - -- "$L/x64/dist/agent/main.js"
  accepted "x86_64 launcher check in a dev layout"
  make_layout "$L/x64rel/Locket.app/Contents/Helpers" "$L/x64rel/Locket.app/Contents/Resources/cli/dist/agent" "$X86"
  agent "$L/x64rel/Locket.app/Contents/Helpers/locket-helper" launcher-check - -- --disable-sigusr1 "$L/x64rel/Locket.app/Contents/Resources/cli/dist/agent/main.js"
  refused_why "x86_64 release layout without TEAM" "without a Team ID"
  ENT_HELPER="$L/x64rel/Locket.app/Contents/Helpers/locket-helper"
  entitlements true "x86_64: allow-jit" '{"com.apple.security.cs.allow-jit":true}' false
  entitlements false "x86_64: allow-jit and allow-unsigned-executable-memory" '{"com.apple.security.cs.allow-jit":true,"com.apple.security.cs.allow-unsigned-executable-memory":true}' true
  entitlements false "x86_64: and get-task-allow" '{"com.apple.security.cs.allow-jit":true,"com.apple.security.cs.allow-unsigned-executable-memory":true,"com.apple.security.get-task-allow":true}' false
  unset ENT_HELPER
fi

echo
echo "# $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
