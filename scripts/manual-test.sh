#!/bin/bash
# load-secrets 0.4.0 → 0.5 (the Electron app, docs/electron-app.md): the checks only a person at the Mac can make.
#
#   bash scripts/manual-test.sh            # everything, in order (about 60-90 minutes)
#   bash scripts/manual-test.sh --part 3   # one part only (setup runs first, as needed)
#
# Merges native/helper/MANUAL-v2.md (the panels), native/window/MANUAL.md (the window, M1-M19) and the manual steps
# of the engineers' reports into one guided run: for every step it says what to do and what you should see, runs the
# command when there is one, and asks whether it matched. It ends with a PASS/FAIL summary to paste into HANDOFF.md.
#
# Parts:
#   1  M19, the gate: the agent's Touch ID panel over the window (focus, clicks, activation)
#   2  the approval panel from the terminal (durations pop-up, Custom…, the remembered grant)
#   3  the token panel from the terminal (unticking, Custom… in days, the token in a pipe, exit codes)
#   4  Claude Code: a token used with masked output, a session token ending when Claude Code quits,
#      screen lock ending tokens
#   5  the window with a fake agent (MANUAL M1-M18: Dock, menus, focus, popover, sheets, setup, Sessions)
#   6  panel details (MANUAL-v2 A/B/E: every control, the 0.35 s guard, timeouts, VoiceOver, focus over other apps)
#   7  the launcher check from a real agent (MANUAL-v2 D)
#   8  over SSH (the window's text, no_gui), and whether the Secure Enclave key survives a helper rebuild
#   9  the packaged Load Secrets.app (§10.3 live, §10.5): Developer ID build, notarization, Gatekeeper, the bundled
#      CLI's launcher check, the helper's attestation of the app, Install `secrets` Command…, an update
#  10  the Electron window (§7.4, §10.5): focus hand-off to the helper's panel, clicks during approval, secure input in
#      the passphrase sheet, the Touch ID panel over the window
#
# The window: `secrets window` (parts 1, 5 M2) now opens the Electron dev app .tmp-dist/electron-dev/Load Secrets
# Dev.app (made by `npm run dev`). The 0.4 Swift window (native/window/bin) is still used by part 5's fake-agent steps
# until the cutover; the helper no longer attests it (it has no pin for it), so its edits ask for approval each time.
# The dev window gets an edit session when the dev helper and the dev app carry your Team ID:
#   CODESIGN_IDENTITY="Apple Development: …" bash native/helper/build.sh   (and the same identity for npm run dev)
# or, on a Mac with no signing identity, by the ad hoc dev app's code hash (docs/electron-app.md §8.2, dev only):
# npm run dev signs the dev app ad hoc, then builds the dev helper pinning its CDHash. A dev helper built before the
# dev app was made or re-signed attests nothing: run npm run dev again (it rebuilds the helper).
#
# Safety:
# - Everything runs against throwaway homes (LOAD_SECRETS_HOME=/tmp/lsXXXX): ~/Library/Application Support/
#   load-secrets is never written.
# - Your installed `secrets` (dist/, 0.3.0 until you switch) and its running agent are left alone: this script never
#   runs `npm run build` and never uses dist/. It runs this checkout's CLI from source (tsx); the agent it auto-starts
#   is `node --import <repo tsx loader> <repo>/src/agent/main.ts`, the dev form the helper's launcher check accepts,
#   with the dev helper (native/helper/bin) and the dev window (.tmp-dist/electron-dev, com.load-secrets.app.dev).
# - Part 2 step "copy" and M19d replace your clipboard with a dummy value (cleared 30 s later).
# - On exit (normal, error or Ctrl-C) every agent, window and fake agent this script started is stopped and the
#   throwaway homes are deleted. The Secure Enclave keys it creates live only as blobs inside those homes.
#
# Run it from Terminal.app or iTerm at the Mac itself, not over SSH (part 8 tells you when to ssh).

set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ONLY_PART=""
if [ "${1:-}" = "--part" ]; then ONLY_PART="${2:-}"; fi

bold() { printf '\033[1m%s\033[0m\n' "$*"; }
dim() { printf '\033[2m%s\033[0m\n' "$*"; }
say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# ---- preconditions ---------------------------------------------------------------------------------------------

[ "$(uname -s)" = "Darwin" ] || die "macOS only"
[ -t 0 ] && [ -t 1 ] || die "run this from an interactive terminal"
if [ -n "${SSH_CONNECTION+x}${SSH_TTY+x}${SSH_CLIENT+x}" ]; then
  die "SSH_CONNECTION/SSH_TTY/SSH_CLIENT is set: run this at the Mac itself (part 8 tells you when to ssh)"
fi
command -v node >/dev/null || die "node is required"
command -v git >/dev/null || die "git is required"
unset LOAD_SECRETS_HELPER SECRETS_TOKEN __LOAD_SECRETS_RUN_ENV

HELPER="$ROOT/native/helper/bin/load-secrets-helper"
APP="$ROOT/native/window/bin/Load Secrets.app"
DEV_APP="$ROOT/.tmp-dist/electron-dev/Load Secrets Dev.app"
RELEASE_APP="$ROOT/.tmp-dist/app-release/$( [ "$(uname -m)" = arm64 ] && echo arm64 || echo x64 )/Load Secrets.app"
TSX_CLI="$ROOT/node_modules/tsx/dist/cli.mjs"
[ -f "$TSX_CLI" ] || die "run npm install first (node_modules/tsx is missing)"
if [ ! -x "$HELPER" ]; then
  say "The dev helper is missing. Build it first:"
  say "  bash native/helper/build.sh && bash native/helper/test.sh"
  exit 1
fi
[ -d "$DEV_APP" ] || say "note: no $DEV_APP yet (npm run dev makes it): parts 1, 5 (M2) and 10 need it"
[ -d "$APP" ] || say "note: no Swift window ($APP; bash native/window/build.sh): part 5 needs it"

TEST_HOME="$(mktemp -d /tmp/lsXXXX)" || die "mktemp failed"
case "$TEST_HOME" in /tmp/ls*) ;; *) die "unexpected temp home $TEST_HOME" ;; esac
chmod 700 "$TEST_HOME"
export LOAD_SECRETS_HOME="$TEST_HOME"
EXTRA_HOMES=()
REPO="$TEST_HOME/repo"
BIN="$TEST_HOME/bin"
mkdir -p "$BIN" "$REPO"
# A `secrets` on PATH for this run (and for Claude Code in part 4): this checkout's CLI, from source.
cat >"$BIN/secrets" <<EOF
#!/bin/bash
exec node "$TSX_CLI" "$ROOT/src/cli/main.ts" "\$@"
EOF
chmod 755 "$BIN/secrets"
export PATH="$BIN:$PATH"
( cd "$REPO" && git init -q && git remote add origin https://github.com/acme/manual-api.git )

FAKE_PIDS=()
cleanup() {
  local code=$?
  echo
  bold "== cleanup"
  cd / || true
  for h in "$TEST_HOME" "${EXTRA_HOMES[@]+"${EXTRA_HOMES[@]}"}"; do
    LOAD_SECRETS_HOME="$h" secrets agent stop >/dev/null 2>&1 || true
    pkill -f -- "--home $h" 2>/dev/null || true
    pkill -f "fake-daemon.mjs $h" 2>/dev/null || true
    rm -rf "$h"
    say "removed $h"
  done
  for p in "${FAKE_PIDS[@]+"${FAKE_PIDS[@]}"}"; do kill "$p" 2>/dev/null || true; done
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$APP" 2>/dev/null || true
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

RESULTS=()
STEP=0
step() { STEP=$((STEP + 1)); echo; bold "== $STEP. $1"; }
expect() { say "EXPECT:"; for line in "$@"; do say "  - $line"; done; }
todo() { say "DO:"; for line in "$@"; do say "  - $line"; done; }
pause() { read -r -p "$* [Enter to continue, Ctrl-C to abort] " _ </dev/tty; }
show() { dim "\$ $*"; "$@"; local code=$?; dim "(exit $code)"; return "$code"; }
verdict() {
  local answer note
  while true; do
    read -r -p "Did step $STEP ($1) match? [y/n/s=skip] " answer </dev/tty
    case "$answer" in
      y|Y) RESULTS+=("PASS  $STEP. $1"); return ;;
      n|N) read -r -p "  what was different (one line)? " note </dev/tty; RESULTS+=("FAIL  $STEP. $1: $note"); return ;;
      s|S) RESULTS+=("SKIP  $STEP. $1"); return ;;
    esac
  done
}
part() {   # part N "title": true when this part runs
  if [ -n "$ONLY_PART" ] && [ "$ONLY_PART" != "$1" ]; then return 1; fi
  echo; bold "################ part $1: $2"
  return 0
}
newhome() { local h; h="$(mktemp -d /tmp/lsXXXX)"; chmod 700 "$h"; EXTRA_HOMES+=("$h"); echo "$h"; }

bold "load-secrets manual checks (0.4.0 → 0.5, the Electron app)"
say "checkout:   $ROOT"
say "temp home:  $TEST_HOME   (your real vault is not touched; your installed secrets and its agent are left alone)"
say "secrets:    $BIN/secrets → this checkout's src/cli/main.ts (tsx)"
say "Pick any throwaway passphrase of 8+ characters when asked, and remember it for this run."
say "Have Touch ID ready (or your login password on a Mac without Touch ID)."
show secrets --version

# ---- shared setup: a vault with Touch ID, a project, two secrets -------------------------------------------------

SETUP_DONE=0
setup_vault() {
  [ "$SETUP_DONE" = 1 ] && return
  SETUP_DONE=1
  step "setup enrols Touch ID"
  expect "Passphrase and Confirm prompts in this terminal" \
         "then the agent's panel \"Confirm Touch ID\" (no project, no names, no Duration pop-up), then the system sheet" \
         "output ends with the protector lines: passphrase, Touch ID (Secure Enclave)"
  pause "Run secrets setup?"
  cd "$REPO" || exit 1
  show secrets setup
  verdict "setup with Touch ID enrolment"

  step "add creates the repo's project, prod only"
  expect "\"created project manual-api for this repo (github.com/acme/manual-api)\"" \
         "an approval panel \"Add DEMO_TOKEN\" for manual-api [prod]; approve it" \
         "then \"staging\" doesn't exist in manual-api yet. Create it? [y/N]: answer y, approve the panel"
  pause "Add two secrets?"
  printf 'demo-token-value-0123456789' | show secrets add DEMO_TOKEN --env prod
  show secrets add DEMO_TOKEN --env staging
  show secrets ls --all
  verdict "auto-created project, missing-environment question"
}

# =================================================================================================================
if part 1 "app unlock, editing and direct Touch ID for reads"; then
  setup_vault
  say "The window starts on this home with the project of this repo selected. Keep this terminal visible."
  step "secrets window opens the window on manual-api"
  expect "Load Secrets opens and asks you to authenticate once in the system Touch ID prompt" \
         "after authenticating, project manual-api appears; the project list and Add secret button respond immediately" \
         "cat \$LOAD_SECRETS_HOME/window.json: agentCommand is the tsx form, mode 0600"
  pause "Open the window?"
  cd "$REPO" && show secrets window
  sleep 2
  show cat "$TEST_HOME/window.json"; echo; show stat -f %Lp "$TEST_HOME/window.json"
  verdict "secrets window"

  step "M19a: Reveal asks directly for Touch ID"
  todo "in the window, tab prod, click Reveal on DEMO_TOKEN" "authenticate in the system prompt"
  expect "only the system Touch ID prompt appears, with no separate Approve panel or app waiting modal" \
         "cancelling reveals nothing; trying Reveal again asks for fresh authentication" \
         "write down which app the menu bar names while the panel is up"
  pause "Ready?"
  verdict "M19a direct Touch ID and cancellation"

  step "M19b: a click on the window during Touch ID"
  todo "Reveal again, then click the window while the Touch ID sheet is up"
  expect "the page ignores the click without displaying an extra modal" \
         "write down whether the system still cancels the sheet; if it does, the window shows its passphrase sheet next"
  pause "Ready?"
  verdict "M19b click during the Touch ID sheet"

  step "M19c: activation afterwards, the inline reveal"
  todo "Reveal again and approve normally"
  expect "inline text on the row shows demo-token-value-0123456789; text is selectable and uses an ellipsis when too long; Hide or Escape masks it again; it expires after 5 seconds" \
         "write down which app is active after the sheet closes (Load Secrets re-activates itself when the reply arrives)"
  pause "Ready?"
  verdict "M19c activation after approval"

  step "M19d: copy goes through the agent"
  todo "Click to copy on DEMO_TOKEN, approve; paste into TextEdit; wait 30 s, paste again"
  expect "the first paste is demo-token-value-0123456789; after 30 s the clipboard is empty"
  todo "Reveal DEMO_TOKEN again, then click its separate copy icon (or activate that button with Return/Space)"
  expect "the row masks the value and requests fresh Touch ID for Copy; cancelling keeps the value hidden"
  pause "Ready?"
  verdict "M19d copy and clear"

  step "M19e: a terminal request while the window is active"
  todo "click the window so it is active, then come back here and press Enter; approve the panel"
  pause "Ready?"
  (cd "$REPO" && show secrets get DEMO_TOKEN --env prod --reveal)
  expect "the panel floated above the window; write down whether it took focus; the window did not change"
  verdict "M19e panel for a CLI request over the window"

  step "M19f: edits reuse the app unlock"
  todo "Add secret NEW_ONE in prod with its value in the same dialog; test its eye toggle" \
       "add NEW_TWO, rename it, move it to staging, then delete it"
  expect "none of these edits asks for Touch ID or opens an approval panel; deletion still asks for confirmation" \
         "Reveal and Copy still ask for fresh Touch ID"
  pause "Ready?"
  verdict "M19f editing without repeated authentication"

  step "app locks with the Mac"
  todo "lock and unlock the Mac, then return to Load Secrets" \
       "click Unlock and authenticate; repeat after putting the Mac to sleep"
  expect "the app stays on its locked screen until you explicitly unlock it; subsequent edits need no extra prompts"
  pause "Ready?"
  verdict "lock and sleep end app access"

  step "window: draft project from a second terminal"
  R2="$TEST_HOME/repo2"; mkdir -p "$R2"; (cd "$R2" && git init -q && git remote add origin https://github.com/acme/manual-web.git)
  todo "press Enter: this runs secrets in a second repo with no project"
  pause "Ready?"
  (cd "$R2" && show secrets)
  expect "the same window comes forward with manual-web selected, repository github.com/acme/manual-web, tab prod" \
         "+ Add secret there, save the first secret: the project, prod and secret are created without another authentication"
  verdict "draft project saved with its first secret"

  step "window: closing ends app access, CLI grants live on"
  todo "Cmd-W, then press Enter" "(do NOT open the app from Finder or the Dock here: that uses your real default home; M18d is for after the switch)"
  expect "the app quits (Dock icon gone); secrets grants ls still lists the live CLI grants" \
         "reopening with secrets window asks for fresh authentication"
  pause "Ready?"
  show secrets grants ls
  verdict "close quits, grants keep working"
fi

# =================================================================================================================
if part 2 "the approval panel from the terminal"; then
  setup_vault
  cd "$REPO" || exit 1
  show secrets lock
  step "run: the approval panel and its Duration pop-up"
  todo "look at the panel, then click the Duration pop-up, pick 1 hour, Approve, authenticate"
  expect "panel: \"Run sh with 1 secret\", manual-api [prod], DEMO_TOKEN, the command in a box, the chain secrets ← zsh ← <terminal>" \
         "Duration is a pop-up MENU: Once, 15 minutes, 1 hour, 4 hours, Until the screen locks, Custom…" \
         "after approval: child sees DEMO_TOKEN=demo-token-value-0123456789, then \"remembered until HH:MM for manual-api [prod] (runs)\""
  pause "Run?"
  show secrets run --env prod -- sh -c 'echo "child sees DEMO_TOKEN=$DEMO_TOKEN"'
  verdict "approval panel, duration pop-up, remembered grant"

  step "the grant covers the next run; masking into a pipe"
  expect "no panel; the piped output reads child sees DEMO_TOKEN=[DEMO_TOKEN]"
  pause "Run?"
  show secrets run --env prod -- sh -c 'echo "child sees DEMO_TOKEN=$DEMO_TOKEN"' | cat
  verdict "grant covers; output masked in a pipe"

  step "Custom… and Until the screen locks"
  show secrets lock
  todo "pick Custom…, type 13 with unit hours (Approve greyed), then 2 hours, Approve" "afterwards: secrets grants ls"
  expect "Custom… shows a number field and a minutes/hours pop-up on the same row; 13 hours is refused; 2 hours works"
  pause "Run?"
  show secrets run --env staging -- true
  show secrets grants ls
  verdict "Custom… duration limits"

  step "reveal and export are never covered"
  expect "a panel every time, with no Duration pop-up; the value printed once"
  pause "Run?"
  show secrets get DEMO_TOKEN --env prod --reveal
  verdict "reveal always asks"

  step "copy"
  expect "a panel; \"copied DEMO_TOKEN … clears in 30 s\"; paste works, and is empty 30 s later"
  pause "Run? (replaces your clipboard)"
  show secrets get DEMO_TOKEN --env prod --copy
  verdict "copy and clear"

  step "deny, and the timeout falls back to the passphrase"
  show secrets lock
  todo "first run: press Escape on the panel" "second run: leave the panel alone for 60 s, then type your passphrase in this terminal"
  expect "Escape: error denied, exit 4" "timeout: the panel closes, this terminal asks for the passphrase, the run works"
  pause "Run?"
  show secrets run --env prod -- true
  show secrets run --env prod -- true
  verdict "deny exit 4; timeout falls back to the passphrase"
fi

# =================================================================================================================
if part 3 "the token panel from the terminal"; then
  setup_vault
  cd "$REPO" || exit 1
  printf 'second-secret-value-0001' | secrets add OTHER_KEY --env prod >/dev/null 2>&1 || true
  step "secrets request: the token panel"
  todo "look at the panel; untick OTHER_KEY; open the Duration pop-up; pick Custom…, 3 days; Allow; authenticate"
  expect "\"zsh (PID) asks for a token\" and the orange \"No AI agent was detected in this process chain.\"" \
         "two ticked checkboxes; Duration pop-up: 15 minutes, 1 hour, 4 hours, Until this session exits, Custom… (no Once)" \
         "Custom… in days: 31 days greys Allow, 3 days works" \
         "stdout: SECRETS_TOKEN=lst_…, SECRETS_TOKEN_NAMES=DEMO_TOKEN, SECRETS_TOKEN_NOT_GRANTED=OTHER_KEY"
  pause "Request?"
  OUT="$(secrets request --env prod --only DEMO_TOKEN,OTHER_KEY --for 1h --as "manual check")"; say "$OUT" | sed 's/^SECRETS_TOKEN=lst_.*/SECRETS_TOKEN=lst_…(hidden)/'
  TOKEN="$(printf '%s\n' "$OUT" | sed -n 's/^SECRETS_TOKEN=//p')"
  verdict "token panel: untick, Custom… days"

  step "the token runs a program, masked into a pipe; the child never sees it"
  expect "no panel; output: v=[DEMO_TOKEN] t=none"
  pause "Run?"
  SECRETS_TOKEN="$TOKEN" show secrets run --env prod -- sh -c 'echo "v=$DEMO_TOKEN t=${SECRETS_TOKEN:-none}"' | cat
  verdict "token run masked"

  step "what a token does not cover: exit 8; reveal ignores it"
  expect "run --only OTHER_KEY: error 'SECRETS_TOKEN covers manual-api [prod]: DEMO_TOKEN …', exit 8" \
         "get --reveal: note 'SECRETS_TOKEN is ignored here; tokens cover secrets run only', then a normal panel (Escape)"
  pause "Run?"
  SECRETS_TOKEN="$TOKEN" show secrets run --env prod --only OTHER_KEY -- true
  SECRETS_TOKEN="$TOKEN" show secrets get DEMO_TOKEN --env prod --reveal
  verdict "mismatch exit 8, reveal not covered"

  step "revoke: exit 7"
  pause "Revoke all and run with the token?"
  show secrets grants revoke --all
  SECRETS_TOKEN="$TOKEN" show secrets run --env prod -- true
  expect "error: SECRETS_TOKEN … revoked …, exit 7, no panel"
  verdict "revoked token exit 7"
  unset TOKEN OUT
fi

# =================================================================================================================
if part 4 "Claude Code: a token with masked output, a session token, screen lock"; then
  setup_vault
  command -v claude >/dev/null || say "(claude is not on PATH: install Claude Code or skip these steps)"
  say "Open a SECOND terminal and start Claude Code in the scratch repo with this run's secrets on PATH:"
  say ""
  say "  cd '$REPO' && PATH='$BIN':\"\$PATH\" LOAD_SECRETS_HOME='$TEST_HOME' claude"
  say ""
  step "a token used from Claude Code, masked output"
  todo "ask Claude: run  secrets request --env prod --only DEMO_TOKEN --for 15m --as \"manual check\"  and then use the token:" \
       "  SECRETS_TOKEN=<the token> secrets run --env prod -- sh -c 'echo value=\$DEMO_TOKEN'"
  expect "the token panel says \"claude (PID) asks for a token\", the label marked as its own claim, the chain through Claude Code, Bound to claude (PID)" \
         "Claude sees value=[DEMO_TOKEN] (masked even on its terminal: an AI agent is in the chain), never the value" \
         "without the token, Claude's secrets run gets a panel with \"Requested by an AI agent\" and no Duration pop-up"
  pause "Done in Claude Code?"
  show secrets grants ls
  show secrets log -n 5
  verdict "Claude Code token, masked output"

  step "a session token ends when Claude Code quits"
  todo "ask Claude: secrets request --env prod --only DEMO_TOKEN --for session; Allow (Until this session exits preselected)" \
       "check here that secrets grants ls lists it; then quit Claude Code (/exit), and press Enter"
  pause "Claude Code quit?"
  sleep 2
  show secrets grants ls
  expect "the session token is gone (ended when its session root exited); secrets log shows token_end session_ended"
  show secrets log -n 3
  verdict "session token ends with Claude Code"

  step "screen lock ends every grant and token"
  todo "start Claude Code again, get a 15-minute token as above, check secrets grants ls here" \
       "lock the screen (Ctrl-Cmd-Q), unlock it, press Enter"
  pause "Locked and unlocked?"
  show secrets grants ls
  expect "no grants and no tokens; the token's next secrets run in Claude Code fails with exit 7 (\"ended when the screen locked\")"
  verdict "screen lock ends tokens"
  say "You can quit that Claude Code session now."
fi

# =================================================================================================================
if part 5 "the window with a fake agent (MANUAL M1-M18)"; then
  H="$(newhome)"
  node "$ROOT/native/window/test/fake-daemon.mjs" "$H" >"$H/fake.out" 2>&1 &
  FAKE_PIDS+=("$!")
  sleep 1
  showsel() { node "$ROOT/native/window/test/show-client.mjs" "$H" "$@"; }
  launch() { open -n -a "$APP" --args --home "$H" "$@"; }
  say "Fake agent on $H: projects api, billing, global, web-console; any passphrase works except 'wrong passphrase'."
  say "M3 and M5 run 'open -a' on the app: only while the window is open (with the app quit, it would open your real default home)."
  m() {   # m ID "do" "expect" [command…]
    local id="$1" what="$2" exp="$3"; shift 3
    step "$id"
    todo "$what"; expect "$exp"
    pause "Ready?"
    if [ $# -gt 0 ]; then show "$@"; fi
    verdict "$id"
  }
  m M1 "launch the window" "one window, centred, in front and key (click Add secret and type a name); Dock padlock 'Load Secrets'; menu bar Load Secrets, Edit, Window; sidebar api, billing, global, web-console; Sessions (2)" launch
  m M2 "Cmd-Q, then press Enter: the real CLI path on this home" "the window opens on the last project; window.json holds the tsx agentCommand, mode 0600" env LOAD_SECRETS_HOME="$H" secrets window
  m M3 "click Terminal so it is frontmost, then Enter" "the selection becomes billing and the window comes to the front, key (decides: activation)" sh -c "node '$ROOT/native/window/test/show-client.mjs' '$H' '{\"kind\":\"project\",\"projectId\":\"22222222-2222-4222-8222-222222222222\"}' && open -a '$APP'"
  m M4 "click Terminal, then Enter (no open)" "the selection becomes api; write down whether the window comes forward, bounces in the Dock, or stays behind (decides: fallback)" showsel '{"kind":"project","projectId":"11111111-1111-4111-8111-111111111111"}'
  m M5 "Cmd-M, then Enter" "the window comes back from the Dock and is key" open -a "$APP"
  m M6 "Enter" "sidebar: web draft selected; repository github.com/acme/web; no scope choices or catch-all warning; tab prod and + Environment; the fake log shows no write" showsel '{"kind":"create","name":"web","scope":{"kind":"repo","identity":"github.com/acme/web"}}'
  m M7 "Cmd-W" "the app quits (Dock icon gone, no window.sock in $H); the fake agent still runs"
  m M8 "launch, Cmd-Q, launch (Enter launches)" "no restored state; nothing for load-secrets in ~/Library/Saved Application State, ~/Library/WebKit, ~/Library/Caches" launch
  m M9 "right-click a project, an entry, empty space and a form input" "no context menu anywhere; in form inputs, typing, Cmd-A, Cmd-C, Cmd-V work"
  m M10 "force-click or three-finger tap a project name" "no Look Up, nothing selected"
  m M11 "drag a Finder file onto the window; drag a project name towards TextEdit" "no drop indicator; nothing dragged out"
  m M12 "Safari > Develop > (this Mac)" "the window's page is not listed (release-like build); with 'launch --inspectable' (dev only) it is"
  m M13 "api, tab prod, Reveal PSQL_URL; then Reveal STRIPE_KEY" "inline row text with postgres://app:FAKE-VALUE-…; clears on Hide, after 5 s, and on screen lock; STRIPE_KEY asks for the passphrase first, no duration pop-up"
  m M14 "+ Add secret NEW_ONE, enter the value in the same dialog and test the eye toggle; then Save secret" "one dialog for name and value; eye preserves text; no smart substitutions; Save keeps errors inline and opens no second value or authentication dialog"
  m M15 "while the passphrase field has focus, in another terminal: ioreg -l -w 0 | grep -o '\"kCGSSessionSecureInputPID\"=[0-9]*'" "the window's pid (secure input); write down whether an AutoFill key icon or suggestion appears (decides: AutoFill)"
  m M16 "type 'wrong passphrase', Approve; then any other passphrase, 15 minutes, Approve" "'Wrong passphrase. 2 attempts left.', then 'Saved NEW_ONE in staging'; the fake log's retries carry auth and the grant; the page never saw them"
  m M17 "Cmd-Shift-5, capture the window; also a 3 s recording" "write down whether the window is excluded, blank or captured (not relied upon)"
  m M18 "Activity Monitor, search WebKit" "three WebKit processes responsible to Load Secrets, gone on Cmd-Q; note their memory"
  m M18a "Enter (setup screen), choose a passphrase; then normal" "setup screen with a two-field sheet (mismatch or < 8 characters refused); back to projects" sh -c "printf novault > '$H/fake-mode'"
  printf normal >"$H/fake-mode"
  m M18b "Sessions (2)" "one remembered approval and one token ('claude (4242)', its own claim, until claude (4242) exits); Revoke the token; Lock asks first"
  m M18c "Enter kills the fake agent with the window open (launched by M2)" "within 2 s the host starts the real agent from the saved tsx command (setup screen); own process group, no NODE_OPTIONS/DYLD_*" pkill -f "fake-daemon.mjs $H"
  say "M18d (the default home) is for a machine where 0.4 is installed for real: see HANDOFF.md."
  pkill -f -- "--home $H" 2>/dev/null || true
  LOAD_SECRETS_HOME="$H" secrets agent stop >/dev/null 2>&1 || true
  step "the window refuses another user's connection"
  say "Needs a second macOS account: as that user, run  nc -U $H/window.sock  (the socket is 0600 in a 0700 home;"
  say "even with the permissions loosened by an administrator, the host closes connections whose peer uid is not yours)."
  verdict "window.sock refuses another user (or skip)"
fi

# =================================================================================================================
if part 6 "panel details with a stand-in agent (MANUAL-v2 A, B, E)"; then
  T="$(newhome)"
  mkdir -p "$T/repo/native/helper/bin" "$T/repo/dist/agent"
  cp "$HELPER" "$T/repo/native/helper/bin/"
  cat >"$T/repo/dist/agent/main.js" <<'JS'
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const helper = require('node:path').join(__dirname, '..', '..', 'native', 'helper', 'bin', 'load-secrets-helper')
const r = spawnSync(helper, ['se-agree'], { input: fs.readFileSync(process.env.LSH_REQ), stdio: ['pipe', 'pipe', 'inherit'] })
process.stdout.write(r.stdout)
JS
  printf '{}' | "$HELPER" se-create >"$T/key.json" || die "se-create failed"
  node -e '
const c = require("node:crypto"), fs = require("node:fs");
const R = Buffer.from(JSON.parse(fs.readFileSync(process.argv[1], "utf8")).public_key, "base64");
const E = c.createECDH("prime256v1"); E.generateKeys();
const eph = E.getPublicKey(), nonce = c.randomBytes(12), vk = c.randomBytes(32);
const kek = Buffer.from(c.hkdfSync("sha256", E.computeSecret(R), Buffer.from("load-secrets/se/v1"), Buffer.concat([eph, R]), 32));
const g = c.createCipheriv("aes-256-gcm", kek, nonce); g.setAAD(Buffer.from("protector:se"));
const ct = Buffer.concat([g.update(vk), g.final(), g.getAuthTag()]);
const b = x => x.toString("base64");
fs.writeFileSync(process.argv[2], JSON.stringify({ ephemeral_pub: b(eph), recipient_pub: b(R), nonce: b(nonce), ct: b(ct), expect: b(vk) }));
' "$T/key.json" "$T/wrapped.json"
  ask() {   # ask <snapshot fixture> [timeout_s]
    node -e '
const fs = require("node:fs"), [k, w, f, t, out] = process.argv.slice(1);
fs.writeFileSync(out, JSON.stringify({ key_blob: JSON.parse(fs.readFileSync(k)).key_blob,
  peer_public_key: JSON.parse(fs.readFileSync(w)).ephemeral_pub, reason: "unlock 3 secrets from api [staging] for npm test",
  timeout_s: Number(t), panel: JSON.parse(fs.readFileSync(f)).panel }));
' "$T/key.json" "$T/wrapped.json" "$ROOT/native/helper/snapshots/$1.json" "${2:-60}" "$T/req.json"
    env -i PATH="$PATH" HOME="$HOME" LSH_REQ="$T/req.json" node "$T/repo/dist/agent/main.js" >"$T/resp.json"
    say "answer: $(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));if(r.shared_secret)r.shared_secret="(32 bytes)";console.log(JSON.stringify(r))' "$T/resp.json")"
    node -e '
const c = require("node:crypto"), fs = require("node:fs");
const w = JSON.parse(fs.readFileSync(process.argv[1])), r = JSON.parse(fs.readFileSync(process.argv[2]));
if (r.type !== "shared") process.exit(0);
const b = s => Buffer.from(s, "base64"), ct = b(w.ct);
const kek = Buffer.from(c.hkdfSync("sha256", b(r.shared_secret), Buffer.from("load-secrets/se/v1"), Buffer.concat([b(w.ephemeral_pub), b(w.recipient_pub)]), 32));
const d = c.createDecipheriv("aes-256-gcm", kek, b(w.nonce)); d.setAAD(Buffer.from("protector:se")); d.setAuthTag(ct.subarray(32));
console.log(Buffer.concat([d.update(ct.subarray(0, 32)), d.final()]).equals(b(w.expect)) ? "unwrap OK" : "unwrap MISMATCH");
' "$T/wrapped.json" "$T/resp.json"
  }
  a() {   # a ID fixture "what to do" "expected" [timeout]
    step "$1 ($2)"
    todo "$3"; expect "$4"
    pause "Show the panel?"
    ask "$2" "${5:-60}"
    verdict "$1"
  }
  say "Compare with native/helper/snapshots/*.png (light) and *-dark.png."
  a A1 approval-run "do not click anything" "centred, in front, keyboard focus; 'Run npm test with 3 secrets', api [staging], the names, SENTRY_DSN greyed as missing, npm test in a box, the chain, Duration: Once"
  a A2 approval-run "press Return, authenticate" "decision approval/once, unwrap OK"
  a A3 approval-run "open the Duration pop-up, pick 1 hour, Approve" "a pop-up MENU (Once, 15 minutes, 1 hour, 4 hours, Until the screen locks, Custom…); choice minutes 60"
  a A4 approval-run "pick Until the screen locks, Approve" "choice until-lock"
  a A6 approval-run "Custom…, 13 hours (Approve greyed, Return does nothing), then 12 hours, Return" "minutes 720"
  a A7 approval-run "Custom…, type 1.5, then empty, then 0" "Approve greyed each time; then Escape"
  a A8 approval-run "press Escape" "denied/user, no sheet"
  a A9 approval-run "Custom…, click into the field, Escape" "denied/user"
  a A11 approval-run "hold Return as the panel appears, for 3 s; release; press Return again" "nothing approved while held (0.35 s guard, auto-repeat ignored); the later Return approves"
  a A13 approval-run "Return, then Cancel in the sheet" "denied/cancelled"
  a A14 approval-run "do nothing for 10 s" "the panel closes, denied/timeout" 10
  a A16 approval-unverified "look" "orange 'This process could not be verified (…)'; no Duration pop-up; Approve → once"
  a A17 approval-agent "look" "chain through claude (4242); orange 'Requested by an AI agent (claude (4242)). This approval covers this request only.'; no pop-up"
  a A20 approval-setup "look" "Confirm Touch ID; no project, names or pop-up"
  a A21 approval-run "Return, then lock the screen while the sheet is up; unlock" "error auth_failed (the system closed the sheet), not denied"
  a A22 approval-run "VoiceOver on (Cmd-F5), Custom…; VoiceOver off" "the field is announced 'Custom duration, 1 minute to 12 hours'"
  a B1 token-agent "look" "'claude (4242) asks for a token'; the label as its own claim; Bound to claude (4242) …; two ticked boxes; Duration: 1 hour; focus without a click"
  a B3 token-agent "untick STRIPE_KEY, Allow" "names [PSQL_URL]"
  a B4 token-agent "untick both (Allow greyed, Return does nothing), tick one, Allow" "that one name"
  a B5 token-agent "open the Duration pop-up, pick Until this session exits, Allow" "pop-up menu without Once; duration session"
  a B6 token-agent "Custom…: 31 days (greyed), 30 days, Allow" "minutes 43200"
  a B8 token-no-agent "look" "'zsh (7100) asks for a token' and the orange 'No AI agent was detected in this process chain.'"
  a B9 token-many "scroll; untick the last; Allow" "12 boxes in an 8-row scroll; the last missing from names"
  step "E1-E3: focus over another app"
  todo "press Enter, then within 3 s make Safari (or any app) active"
  pause "Ready?"
  (sleep 3; ask approval-run)
  expect "the panel came to the front with keyboard focus; write down which app is active after answering (feeds M19)"
  verdict "E1 panel focus over another app"
fi

# =================================================================================================================
if part 7 "the launcher check from a real agent (MANUAL-v2 D)"; then
  setup_vault
  cd "$REPO" || exit 1
  step "D1: the helper refuses a shell"
  expect "{\"type\":\"error\",\"code\":\"untrusted_launcher\",…} at once, nothing on screen"
  pause "Run?"
  printf '{}' | show "$HELPER" se-agree
  verdict "D1 untrusted_launcher from a shell"
  step "D3: an agent started with NODE_OPTIONS gets no panel"
  show secrets agent stop
  todo "this starts the agent by hand with NODE_OPTIONS=--no-warnings, then runs secrets run"
  expect "no panel: this terminal asks for the passphrase (the helper refused untrusted_launcher; the agent fell back)"
  pause "Run?"
  env -i PATH="$PATH" HOME="$HOME" LOAD_SECRETS_HOME="$TEST_HOME" NODE_OPTIONS=--no-warnings \
    node --import "file://$ROOT/node_modules/tsx/dist/loader.mjs" "$ROOT/src/agent/main.ts" >>"$TEST_HOME/agent.log" 2>&1 &
  sleep 2
  show secrets lock
  show secrets run --env prod -- true
  show secrets agent stop
  verdict "D3 NODE_OPTIONS → passphrase fallback"
  step "D5: inside tmux"
  todo "in another terminal: tmux new; then  PATH='$BIN':\$PATH LOAD_SECRETS_HOME='$TEST_HOME' secrets run --env prod -- true  in '$REPO'; then secrets doctor"
  expect "an approval panel whose chain goes through the tmux server, with the Duration pop-up (verified); doctor shows the same chain"
  pause "Done?"
  verdict "D5 tmux chain verified"
  step "the agent ignores the debugger signal (review-v2 F1)"
  expect "after kill -USR1 the agent still answers; agent.log has no 'Debugger listening'"
  pause "Run?"
  show secrets agent status >/dev/null
  show kill -USR1 "$(cat "$TEST_HOME/agent.pid")"
  sleep 1
  show secrets agent status
  if grep -q "Debugger listening" "$TEST_HOME/agent.log"; then say "agent.log: Debugger listening FOUND"; else say "agent.log: no inspector"; fi
  verdict "SIGUSR1 opens no inspector"
fi

# =================================================================================================================
if part 8 "over SSH, and the key after a helper rebuild"; then
  setup_vault
  step "over SSH"
  todo "enable Remote Login if needed; in another terminal: ssh localhost, then:" \
       "  cd '$REPO' && export PATH='$BIN':\$PATH LOAD_SECRETS_HOME='$TEST_HOME'" \
       "  secrets            # the summary" "  secrets window     # no_gui" "  secrets request --env prod --only DEMO_TOKEN; echo \$?" \
       "  secrets run --env prod -- true   # the passphrase prompt, no panel"
  expect "secrets prints \"the load-secrets window needs this Mac's screen; over SSH, use the CLI:\" and the summary, exit 0" \
         "secrets window: error no_gui, exit 5; secrets request: no_gui ('the token panel needs this Mac's screen'), exit 5" \
         "run asks for the passphrase in the SSH session; nothing appears on the Mac's screen"
  pause "Done?"
  verdict "SSH text and no_gui"
  step "optional: the Secure Enclave key after a helper rebuild"
  read -r -p "Rebuild the helper now (native/helper/build.sh; nothing tracked changes)? [y/N] " answer </dev/tty
  if [ "$answer" = y ] || [ "$answer" = Y ]; then
    (cd "$ROOT" && show bash native/helper/build.sh)
    (cd "$REPO" && show secrets agent stop && show secrets run --env prod -- true)
    expect "the panel and Touch ID still work (the key survived), or the passphrase fallback (then: secrets enroll-touch-id)"
    verdict "key after a helper rebuild"
  else
    RESULTS+=("SKIP  $STEP. key after a helper rebuild")
  fi
fi

# =================================================================================================================
if part 9 "the packaged Load Secrets.app (docs/electron-app.md §10.3 live, §10.5)"; then
  say "Needs a Developer ID Application identity (security find-identity -v -p codesigning) and a notarytool keychain"
  say "profile (xcrun notarytool store-credentials NAME …). Steps that install into /Applications, /usr/local/bin or"
  say "open the app from Finder use your real default home: do them on a clean Mac or a test user account."
  step "build, sign, notarize and verify"
  todo "in another terminal, at the checkout, from a committed tree (build-app refuses a dirty one; --allow-dirty builds it anyway, recorded as dirty in build-info.json):" \
       "  LOAD_SECRETS_NOTARY_PROFILE=NAME node scripts/build-app.mjs --identity 'Developer ID Application: … (TEAM)'"
  expect "build-info.json next to each app says dirty: false and names the commit" \
         "build-app logs TEAM <your Team ID> (the release-flavour helper it built into .tmp-dist/app-build/helper); notarization accepted and stapled (app and dmg)" \
         "verify-app: all checks passed, including spctl --assess (source=Notarized Developer ID), xcrun stapler validate, one TEAM for the helper, the app and signing.js, the bundle's static validation (and its failure for a changed copy), and the app in the dmg and the zip (strict validation; spctl -t open on the dmg)" \
         "codesign -dv --verbose=2 \"$RELEASE_APP\" shows Authority=Developer ID Application, TeamIdentifier=TEAM, flags runtime"
  pause "Built?"
  verdict "Developer ID build, notarized, verify-app green"

  step "the helper attests the app; switches never get it (verify-app --live)"
  todo "press Enter: the app opens on a temporary home with a fake agent.sock, then is quit; then once more with NODE_COMPILE_CACHE set (open --env), then is quit; then it is opened with --remote-debugging-port=0, --inspect, --inspect-brk=0 and --js-flags, each of which must exit at once"
  pause "Ready?"
  show node "$ROOT/scripts/verify-app.mjs" "$RELEASE_APP" --run-as-node --live
  expect "ok launched normally: the helper attests the app (nativeWindow true)" \
         "ok with NODE_COMPILE_CACHE: not attested (nativeWindow false), and node wrote no cache" \
         "ok for every switch: exits at once, never connects, no window.sock; ELECTRON_RUN_AS_NODE has no effect (exit 64)"
  verdict "attestation by Team ID; switches refused"

  step "the bundled CLI and agent pass the release launcher check"
  H9="$(newhome)"
  todo "press Enter: setup with Touch ID on a temporary home through the bundle's launcher, then a run"
  pause "Ready?"
  (cd "$REPO" && LOAD_SECRETS_HOME="$H9" show "$RELEASE_APP/Contents/Resources/bin/secrets" setup)
  (cd "$REPO" && printf 'v' | LOAD_SECRETS_HOME="$H9" show "$RELEASE_APP/Contents/Resources/bin/secrets" add X --env prod)
  (cd "$REPO" && LOAD_SECRETS_HOME="$H9" show "$RELEASE_APP/Contents/Resources/bin/secrets" run --env prod -- true)
  expect "the Touch ID enrolment and approval panels appear (the agent is BUNDLE/Contents/Helpers/node … dist/agent/main.js)" \
         "secrets doctor (same home) shows the bundled helper and peer identity: kernel"
  verdict "bundled agent accepted by the helper"

  step "an agent on another node is refused"
  todo "press Enter: the agent is stopped, then started by hand with the node on PATH, then a run"
  pause "Ready?"
  LOAD_SECRETS_HOME="$H9" "$RELEASE_APP/Contents/Resources/bin/secrets" agent stop >/dev/null 2>&1
  (env -i PATH="$PATH" HOME="$HOME" LOAD_SECRETS_HOME="$H9" node "$RELEASE_APP/Contents/Resources/cli/dist/agent/main.js" >/dev/null 2>&1 &)
  sleep 1
  (cd "$REPO" && LOAD_SECRETS_HOME="$H9" show "$RELEASE_APP/Contents/Resources/bin/secrets" run --env prod -- true)
  expect "no panel: the passphrase is asked (the helper refused: the parent is not the node of this installation)"
  LOAD_SECRETS_HOME="$H9" "$RELEASE_APP/Contents/Resources/bin/secrets" agent stop >/dev/null 2>&1
  verdict "foreign node refused"

  step "the bundle's own agent with a compile cache is refused"
  todo "press Enter: the agent is started by hand on the bundled node with NODE_COMPILE_CACHE set, then a run"
  pause "Ready?"
  CC_DIR="$(newhome)"
  (env -i PATH="$PATH" HOME="$HOME" LOAD_SECRETS_HOME="$H9" NODE_COMPILE_CACHE="$CC_DIR" "$RELEASE_APP/Contents/Helpers/node" "$RELEASE_APP/Contents/Resources/cli/dist/agent/main.js" >/dev/null 2>&1 &)
  sleep 1
  (cd "$REPO" && LOAD_SECRETS_HOME="$H9" show "$RELEASE_APP/Contents/Resources/bin/secrets" run --env prod -- true)
  expect "no panel: the passphrase is asked (the helper refused: a NODE_ variable is set in the parent's environment)"
  LOAD_SECRETS_HOME="$H9" "$RELEASE_APP/Contents/Resources/bin/secrets" agent stop >/dev/null 2>&1
  verdict "NODE_COMPILE_CACHE agent refused"

  step "first launch from a downloaded .dmg (Gatekeeper)"
  todo "on a clean Mac or test account: download the .dmg from where it is published (or AirDrop it, so it is quarantined)," \
       "open it, drag Load Secrets to Applications, open it from Launchpad"
  expect "one Gatekeeper dialog \"downloaded from the Internet\" naming Load Secrets and your developer name; Open launches the window" \
         "spctl --assess -vv /Applications/Load\\ Secrets.app: accepted, source=Notarized Developer ID"
  pause "Done (or skip)?"
  verdict "Gatekeeper on first launch"

  step "Install / Uninstall \`secrets\` Command…"
  todo "first, before moving it: open the app straight from the mounted .dmg and pick app menu → Install \`secrets\` Command…" \
       "then on that Mac, from /Applications: app menu → Install \`secrets\` Command…, authenticate as an administrator" \
       "then in a new terminal: readlink /usr/local/bin/secrets; secrets --version; secrets doctor" \
       "then app menu → Uninstall \`secrets\` Command"
  expect "from the .dmg: refused with 'Move Load Secrets to the Applications folder and open it from there, then install the secrets command.', no prompt" \
         "from /Applications: an administrator prompt; the link points to /Applications/Load Secrets.app/Contents/Resources/bin/secrets" \
         "secrets --version prints the app's version; doctor shows the bundled helper; after Uninstall the link is gone"
  pause "Done (or skip)?"
  verdict "install and uninstall the CLI link"

  step "an update from the previous version"
  todo "with the previous release installed and its agent running (secrets agent status), publish the new one to the feed (§12.1), then wait for the app to offer it, or use its update menu item"
  expect "the update installs only when signed with the same Developer ID; before it does, the agent gets shutdown (vault locked)" \
         "after relaunch: secrets --version is the new version, the CLI link still works, the next command starts the new agent"
  pause "Done (or skip)?"
  verdict "update in place"
fi

# =================================================================================================================
if part 10 "the Electron window (docs/electron-app.md §7.4, §10.5)"; then
  setup_vault
  say "Uses the dev app on this run's home. In another terminal, at the checkout:"
  say "  npm run dev -- --home '$TEST_HOME'"
  say "(edits get an edit session: with your Apple Development identity by its Team ID, or with none by the ad hoc"
  say " dev app's pinned code hash; see the top of this script)."
  pause "Is the dev window open?"
  step "focus hand-off: the helper's panel takes keyboard focus"
  todo "in the window, Reveal DEMO_TOKEN; do not click anything; press Escape, then Reveal again and press Return"
  expect "the system sheet (or the approval panel) has keyboard focus at once: Escape cancels, Return acts, without a click" \
         "write down which app the menu bar names while it is up"
  pause "Ready?"
  verdict "focus hand-off (§7.4)"
  step "clicks during approval"
  todo "Reveal again; while the sheet is up, click the window's sidebar, its buttons and the window title bar"
  expect "nothing happens in the page; the sheet stays up and is not cancelled; after it closes the window works again"
  pause "Ready?"
  verdict "clicks during approval (§7.4)"
  step "secure input in the passphrase sheet"
  todo "lock (secrets lock), then in the window choose to unlock with the passphrase; while the sheet's field has focus, run in another terminal:" \
       "  ioreg -l -w 0 | grep -i kCGSSessionSecureInputPID"
  expect "a SecureInputPID entry appears while the field has focus (Chromium's secure keyboard entry) and goes away when the sheet closes" \
         "the passphrase never shows in the page; a wrong passphrase says so in the sheet"
  pause "Ready?"
  verdict "secure input in the passphrase sheet"
  step "the Touch ID panel over the window; closing quits"
  todo "Copy DEMO_TOKEN (Touch ID sheet over the window); then Cmd-W"
  expect "the sheet appears over the window, in front; after Cmd-W the app quits (Dock icon gone) and the next window open asks again"
  pause "Ready?"
  verdict "panel over the window; close quits"
  say "Open the window again (npm run dev -- --home '$TEST_HOME') for the next steps."
  pause "Is the dev window open?"
  step "drops and page-made file choosers are refused"
  todo "drag a file from Finder onto the main window, then onto a passphrase sheet (Lock, then Unlock with the passphrase)" \
       "in the dev window: View > Toggle Developer Tools, Console: const i = document.createElement('input'); i.type = 'file'; document.body.append(i); i.click()"
  expect "the cursor shows not-allowed and nothing is imported or shown" \
         "no file panel opens; the npm run dev output logs file_chooser_refused"
  pause "Ready?"
  verdict "drops and file choosers refused"
  step "display sleep ends the edit session"
  todo "with 'Require password after screen saver begins or display is turned off' delayed or off, unlock the window (an edit session), then run: pmset displaysleepnow; wake the display; edit a secret"
  expect "the edit asks for Unlock again (the npm run dev output logs screens_sleep, the agent log window_session_end)"
  pause "Ready?"
  verdict "display sleep ends the edit session"
  step "the drag strip and the traffic lights"
  todo "at the default size and at the minimum size (760×460): drag the window by its top 24 px; click just below that strip; click close, minimize and zoom"
  expect "the strip moves the window; the click below it reaches the page; the three buttons respond"
  pause "Ready?"
  verdict "drag strip and window controls"
  step "no network socket"
  todo "while the window is open, in another terminal: lsof -nP -a -p \"\$(pgrep -d, -f 'Load Secrets Dev.app/Contents/MacOS/Electron')\" -i"
  expect "only the Vite connection to 127.0.0.1 (dev app); on a release build (part 9): no line at all"
  pause "Ready?"
  verdict "no network socket"
  step "light and dark snapshots"
  todo "after npm run test:app, open .tmp-dist/snapshots/ (36 PNGs: window states and both sheets, light and dark)"
  expect "every state renders as in 0.4: no clipped text, no unstyled control, readable in both appearances"
  pause "Done?"
  verdict "snapshots reviewed"
  step "pasting a file is refused"
  todo "copy a .env file in Finder; in the window press Cmd-V in the Import field, then in the passphrase sheet (Lock, Unlock with the passphrase); then copy some text and press Cmd-V again"
  expect "with the file: nothing is pasted and the npm run dev output logs paste_refused (reason files); with text: it pastes"
  pause "Ready?"
  verdict "pasted files refused"
fi

# ---- summary ------------------------------------------------------------------------------------------------------
echo
bold "== summary (paste into HANDOFF.md)"
say "date: $(date '+%Y-%m-%d %H:%M')  macOS $(sw_vers -productVersion)  $(uname -m)  node $(node --version)"
for r in "${RESULTS[@]+"${RESULTS[@]}"}"; do say "$r"; done
