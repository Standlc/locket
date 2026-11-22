# load-secrets-helper 0.4.0 / 0.5: manual checks (a person at the Mac)

What `native/helper/test.sh` and the vitest suites cannot check, because it needs a person: the real panels on
screen, keyboard focus, the duration pop-ups, Touch ID or the login password, and the launcher check from a real
agent. Nothing here was run by an agent. The final workflow merges these steps into `scripts/manual-test.sh`.

Never point any of this at the real vault: everything below uses a throwaway Secure Enclave key, a random test key,
and (part D) a throwaway `LOAD_SECRETS_HOME`. The keys `se-create` makes stay in the Secure Enclave only as blobs in
`$T`; deleting `$T` is enough.

## Setup (Terminal on the Mac itself, from the repository root)

`se-agree` shows its panel only for the load-secrets agent of the helper's own installation (ARCHITECTURE §12.1), so
running it from a shell is refused (`untrusted_launcher`). The steps drive it from a stand-in agent: a copy of the
helper in a temporary `<T>/repo/native/helper/bin` and `<T>/repo/dist/agent/main.js`, run as `node <entry>` with no
other argument and a clean environment.

```sh
native/helper/build.sh
H=$PWD/native/helper/bin/load-secrets-helper
T=$(mktemp -d /tmp/lsmXXXX)
mkdir -p "$T/repo/native/helper/bin" "$T/repo/dist/agent"
cp "$H" "$T/repo/native/helper/bin/"
cat >"$T/repo/dist/agent/main.js" <<'JS'
// Stand-in agent: runs the helper's se-agree with the request in $LSH_REQ, prints the answer.
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const helper = require('node:path').join(__dirname, '..', '..', 'native', 'helper', 'bin', 'load-secrets-helper')
const r = spawnSync(helper, ['se-agree'], { input: fs.readFileSync(process.env.LSH_REQ), stdio: ['pipe', 'pipe', 'inherit'] })
process.stdout.write(r.stdout)
JS

# 1. A Secure Enclave key (no prompt), and a random test key wrapped to it exactly as the agent does.
printf '{}' | "$H" se-create > "$T/key.json" && cat "$T/key.json"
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

# 2. ask <fixture> [timeout_s]: the se-agree request for a snapshots/<fixture>.json panel, through the stand-in
#    agent; prints the answer and checks that the shared secret unwraps the test key.
ask() {
  node -e '
  const fs = require("node:fs"), [k, w, f, t, out] = process.argv.slice(1);
  fs.writeFileSync(out, JSON.stringify({ key_blob: JSON.parse(fs.readFileSync(k)).key_blob,
    peer_public_key: JSON.parse(fs.readFileSync(w)).ephemeral_pub, reason: "unlock 3 secrets from api [staging] for npm test",
    timeout_s: Number(t), panel: JSON.parse(fs.readFileSync(f)).panel }));
  ' "$T/key.json" "$T/wrapped.json" "native/helper/snapshots/$1.json" "${2:-60}" "$T/req.json"
  env -i PATH="$PATH" HOME="$HOME" LSH_REQ="$T/req.json" node "$T/repo/dist/agent/main.js" > "$T/resp.json"
  echo "answer: $(node -e 'const r=JSON.parse(require("fs").readFileSync(process.argv[1]));if(r.shared_secret)r.shared_secret="(32 bytes)";console.log(JSON.stringify(r))' "$T/resp.json")"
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
```

Afterwards: `rm -rf "$T"`.

## A. The approval panel

Compare what is on screen with `native/helper/snapshots/approval-*.png` (light) and `*-dark.png` (System Settings →
Appearance → Dark).

| # | command | what to do | expected |
|---|---|---|---|
| A1 | `ask approval-run` | do not click anything | the panel appears centred, in front of every window, with keyboard focus (Return and Escape work without a click). Title "Run npm test with 3 secrets", `api [staging]`, the names, `no entry in staging: SENTRY_DSN` greyed, `npm test` in a box, `in ~/code/acme/api`, `secrets ← zsh ← iTerm2`, `Duration: Once` |
| A2 | same | press Return, authenticate (Touch ID or the login password) | the system sheet shows the reason; answer `{"type":"shared",…,"decision":{"kind":"approval","choice":{"type":"once"}}}`, `unwrap OK` |
| A3 | same | click the Duration pop-up | a pop-up **menu** (not inline options) listing Once, 15 minutes, 1 hour, 4 hours, Until the screen locks, Custom…; pick 1 hour, Approve, authenticate → `"choice":{"type":"minutes","minutes":60}` |
| A4 | same | pick Until the screen locks, Approve | `"choice":{"type":"until-lock"}` |
| A5 | same | pick Custom… | a number field (30) and a `minutes` pop-up appear on the same row, the field takes focus; the unit pop-up lists minutes and hours only |
| A6 | same | Custom…, type 13, unit hours | Approve is greyed; Return does nothing; 12 hours → Approve enabled; Return, authenticate → `"minutes":720` |
| A7 | same | Custom…, type `1.5`, then empty the field, then `0` | Approve greyed each time |
| A8 | same | press Escape | `{"type":"denied","why":"user"}`, no sheet |
| A9 | same | Custom…, click into the field, press Escape | `denied/user` (Escape is Deny even inside the field) |
| A10 | same | close the panel with its red button | `denied/user` |
| A11 | `sleep 1; ask approval-run`, press Return during the sleep and keep it held for 3 s after the panel appears | nothing is approved (the first 0.35 s are ignored, and auto-repeated Returns always are); release, press Return again: it approves |
| A12 | same | click Approve within a fraction of a second of the panel appearing | ignored for 0.35 s; a later click works |
| A13 | `ask approval-run`, Return, then Cancel in the sheet | `{"type":"denied","why":"cancelled"}` |
| A14 | `ask approval-run 10` | do nothing | after 10 s the panel closes, `denied/timeout` |
| A15 | `ask approval-run 10` | Return, then leave the sheet alone | at 10 s the sheet goes away, `denied/timeout` within 2 s |
| A16 | `ask approval-unverified` | look | orange `This process could not be verified (the native helper could not read the calling process). This approval covers this request only.` instead of the chain line; no Duration pop-up; Deny / Approve → `"choice":{"type":"once"}` |
| A17 | `ask approval-agent` | look | the chain `secrets ← zsh ← claude (4242) ← zsh ← Code Helper ← Code`, then orange `Requested by an AI agent (claude (4242)). This approval covers this request only.`; no Duration pop-up |
| A18 | `ask approval-write` | look | `Add PSQL_URL`, the detail line, the pop-up without Until the screen locks |
| A19 | `ask approval-many` | look | 8 names then `and 4 more`; the missing line ends `…LAUNCHDARKLY_SDK_KEY` |
| A20 | `ask approval-setup` | look | `Confirm Touch ID`, no project line, no names, no pop-up |
| A21 | `ask approval-run`, Return, then lock the screen (Ctrl-Cmd-Q) while the sheet is up | | `{"type":"error","code":"auth_failed",…}` (the system closed the sheet), not `denied` |
| A22 | VoiceOver on (Cmd-F5), `ask approval-run`, Custom… | | the field is announced as "Custom duration, 1 minute to 12 hours" |

## B. The token panel

| # | command | what to do | expected |
|---|---|---|---|
| B1 | `ask token-agent` | look | `claude (4242) asks for a token`; `It calls itself "claude: fix the failing payment tests" (its own claim, not verified)`; the chain; `Bound to claude (4242): only processes it started can use the token, and the token ends when it exits.` with the path greyed below; `api [staging]`, `in ~/code/acme/api`; two ticked checkboxes; `Duration: 1 hour`; the footer line; Deny / Allow; keyboard focus without a click |
| B2 | same | Return, authenticate | `"decision":{"kind":"token","names":["PSQL_URL","STRIPE_KEY"],"duration":{"type":"minutes","minutes":60}}`, `unwrap OK` |
| B3 | same | untick STRIPE_KEY, Allow | `"names":["PSQL_URL"]` |
| B4 | same | untick both | Allow greyed, Return does nothing; tick one again → enabled |
| B5 | same | click the Duration pop-up | a pop-up menu: 15 minutes, 1 hour, 4 hours, Until this session exits, Custom… (no Once); pick Until this session exits, Allow → `"duration":{"type":"session"}` |
| B6 | same | Custom… | the field shows 1 and the unit pop-up `hours` (the preselected hour), units minutes, hours, days; 31 days → Allow greyed; 30 days → `"minutes":43200`; 3 days → `"minutes":4320` |
| B7 | `ask token-custom` | look | preselected `Custom… 3 days`; all three names ticked (the snapshot's unticked SENTRY_DSN is only its `state`) |
| B8 | `ask token-no-agent` | look | `zsh (7100) asks for a token` and the orange `No AI agent was detected in this process chain.`; no label line; `Duration: Until this session exits` |
| B9 | `ask token-many` | scroll the list | 12 checkboxes in a scrolling box of 8 rows; untick the last one → it is missing from `names` |
| B10 | `ask token-agent`, Escape / close button / Return within 0.35 s | | as A8-A12: `denied/user`, and nothing approved during the guard |

## C. Over SSH, and an old key blob

| # | command | expected |
|---|---|---|
| C1 | `ssh localhost`, repeat the setup lines that set `H`, `T` (use the same `$T`) and define `ask`, then `ask approval-run` | `{"type":"error","code":"no_gui",…}`, nothing on screen (the launcher check passes, the GUI check does not) |
| C2 | rebuild (`native/helper/build.sh`), copy the new binary into `$T/repo/native/helper/bin/`, `ask approval-run` with the old `$T` | still `unwrap OK`: a re-signed build can use a blob created by the previous one |

## D. The launcher check from a real agent

Needs the v2 build of the TypeScript side (`npm run build`, done by the final workflow) and the Secure Enclave
protector; uses a throwaway home, never the real vault.

| # | steps | expected |
|---|---|---|
| D1 | From Terminal: `printf '{}' \| native/helper/bin/load-secrets-helper se-agree` | `{"type":"error","code":"untrusted_launcher",…}` at once, nothing on screen |
| D2 | `export LOAD_SECRETS_HOME=$(mktemp -d /tmp/lsXXXX)`; `secrets setup` (choose Touch ID); `secrets add X --env prod` in a scratch repo; `secrets run --env prod -- true` | the approval panel appears (the agent started by the CLI passes the check); Approve, authenticate, the command runs |
| D3 | `secrets agent stop`; start the agent by hand with a code-injecting variable: `env -i PATH="$PATH" HOME="$HOME" LOAD_SECRETS_HOME="$LOAD_SECRETS_HOME" NODE_OPTIONS=--no-warnings node dist/agent/main.js &`; then `secrets run --env prod -- true` | no panel: the CLI asks for the passphrase (the helper refused with `untrusted_launcher`, the agent fell back to `needs_unlock`); the agent log shows the code only; `secrets agent stop` afterwards |
| D4 | From a Claude Code session in the scratch repo: `secrets request --env prod --only X --for 15m --as "manual check"` | the token panel shows `claude (PID) asks for a token`, the label as its own claim, the chain through Claude Code; Allow → the token is printed |
| D5 | Inside tmux (`tmux new`), `secrets run --env prod -- true` | approval panel with a chain line through the tmux server (an adopted process: the chain is still verified, so the Duration pop-up is offered); `secrets doctor` shows the same chain |
| D6 | With the token of D4 still live, quit Claude Code; then, from the terminal, `secrets grants ls` | the token is gone (ended when its session exited: the helper's `watch` reported the root's exit) |

Clean up: `secrets agent stop; rm -rf "$LOAD_SECRETS_HOME"; unset LOAD_SECRETS_HOME`.

## E. Focus over other apps (feeds the M19 gate)

| # | steps | expected |
|---|---|---|
| E1 | Make another app active (Safari, or the Load Secrets window), then run A1 from a background Terminal (`(sleep 3; ask approval-run) &`, switch away during the sleep) | the panel comes to the front and takes keyboard focus (Return / Escape act on it). Write down what happens if it does not (macOS 14+ cooperative activation) |
| E2 | Same with the token panel (`ask token-agent`) | same |
| E3 | After answering E1, which app is active? | write it down (ARCHITECTURE M19c) |

## F. The release trust rules with a real Team ID (docs/electron-app.md §5; 0.5)

`test.sh` checks these rules up to the code-signing step (an ad hoc helper has no Team ID, and its TEAM variant
refuses everything it is shown, since nothing on an agent's Mac is signed by the fake team). These need a Developer
ID Application identity and a build of the app (`scripts/build-app.mjs`); they use a throwaway home. With
`APP=.tmp-dist/app-release/arm64/Load\ Secrets.app` (or x64):

| # | steps | expected |
|---|---|---|
| F1 | From a committed tree: `node scripts/build-app.mjs --identity "Developer ID Application: … (TEAM)"`, then `printf '{"bundle":true}' \| "$APP/Contents/Helpers/load-secrets-helper" debug-trust` | `flavor` is `release`; `team` is your Team ID; `launcher.requirement` and `window[0].requirement` name it with `com.load-secrets.node` and `com.load-secrets.app`; `bundle_ok` is true (verify-app checks the same, and that a copy with a changed Resources/cli fails it) |
| F2 | `export LOAD_SECRETS_HOME=$(mktemp -d /tmp/lsXXXX)`; `"$APP/Contents/Resources/bin/secrets" setup` (Touch ID), `add X --env prod` in a scratch repo, `run --env prod -- true` | the panels appear: the agent the CLI started (`BUNDLE/Contents/Helpers/node BUNDLE/…/dist/agent/main.js`) passes the release launcher check |
| F3 | `"$APP/Contents/Resources/bin/secrets" agent stop`; `env -i PATH="$PATH" HOME="$HOME" LOAD_SECRETS_HOME="$LOAD_SECRETS_HOME" node "$APP/Contents/Resources/cli/dist/agent/main.js" &`; then `run --env prod -- true` | no panel, the passphrase is asked (`untrusted_launcher`: the parent is not the node of this installation) |
| F3b | `agent stop`; start the bundle's own agent with a compile cache: `env -i PATH="$PATH" HOME="$HOME" LOAD_SECRETS_HOME="$LOAD_SECRETS_HOME" NODE_COMPILE_CACHE=$(mktemp -d /tmp/lsccXXXX) "$APP/Contents/Helpers/node" "$APP/Contents/Resources/cli/dist/agent/main.js" &`; then `run --env prod -- true` | no panel, the passphrase is asked (`untrusted_launcher`: a NODE_ variable is set in the parent's environment) |
| F4 | Copy the app elsewhere and replace its `Contents/Helpers/node` with another node binary (its signature is no longer ours); run F2's `run` from that copy | no panel (the parent's node is not validly signed by this installation's team) |
| F4b | Copy the app elsewhere (`cp -cR`), append a newline to the copy's `Contents/Resources/cli/dist/agent/main.js`; run F2's `run` with the copy's `Resources/bin/secrets` | no panel (this installation's bundle does not pass a strict validation against its team) |
| F4c | `mkdir -p /tmp/lsrel/native/helper/bin && cp "$APP/Contents/Helpers/load-secrets-helper" /tmp/lsrel/native/helper/bin/ && printf '{}' \| /tmp/lsrel/native/helper/bin/load-secrets-helper debug-trust`; `rm -rf /tmp/lsrel` | `installation` null, no window candidate: the bundled (release-flavour) helper has no dev rule |
| F5 | `node scripts/verify-app.mjs "$APP" --live` | the app opened normally is attested (`nativeWindow` true); opened with NODE_COMPILE_CACHE (`open --env`) it is not, and no cache is written; opened with `--remote-debugging-port=0` or `--inspect` it exits at once |
| F5b | A managed Mac's CA variable: `launchctl setenv NODE_EXTRA_CA_CERTS /tmp/none.pem`, open the app from Finder (or `open -a "$APP" --args --home "$LOAD_SECRETS_HOME"`) and edit a secret; then quit it, `launchctl unsetenv NODE_EXTRA_CA_CERTS` | no approval for the edit: the app is still attested with NODE_EXTRA_CA_CERTS in launchd's environment (any other NODE_ variable set the same way, such as `NODE_ICU_DATA`, does make the edit ask for approval) |
| F6 | A dev helper and dev app signed with your Apple Development identity (`CODESIGN_IDENTITY=… native/helper/build.sh`, the same identity for `npm run dev`): edit a secret in the dev window | no approval for the edit: the dev window is attested (`com.load-secrets.app.dev`, argv `[exe, build, --home H, --dev-url …]`) |

Clean up: `"$APP/Contents/Resources/bin/secrets" agent stop; rm -rf "$LOAD_SECRETS_HOME"; unset LOAD_SECRETS_HOME`.
