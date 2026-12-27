# locket-helper

The native macOS side of locket: a plain Swift command-line binary (no app bundle), built with `swiftc` from
the Command Line Tools and signed ad hoc, bundle id `com.locket.helper` in its embedded Info.plist. The agent
spawns it once per operation. It creates the Secure Enclave key, presents approval panels, performs the
ECDH behind the system Touch ID / password sheet, reads the kernel identity of the process at the other end of the
agent's socket, streams lock and sleep events and session-root exits, and writes the pasteboard for `get --copy`. It
never sees the vault key: Node does all the symmetric crypto.

Helper **0.5.0, protocol 2**. The normative contract is **ARCHITECTURE.md §12** (panels §12.3, peer §8.1 and §12.2);
the v1 basics (ECIES parameters, stdin/stdout rules) are docs/m2-design.md §2-§3. The TypeScript side is
`src/native/helper.ts` (+ `src/native/peer.ts`); `test/fixtures/fake-helper.mjs` speaks the same wire format for
tests. This file covers what those leave open, and how to build and test.

## Protocol in brief

`locket-helper <subcommand>`. One JSON object on stdin, one JSON line on stdout (`watch` streams several).
Exit status 0 whenever a JSON line was written, denials and errors included; non-zero only if the helper died
before writing. stderr carries diagnostics only (codes, never key material, values or environment values).

| Subcommand | Request | Response |
|---|---|---|
| `version` | `{}` | `{type:'version', version:'0.5.0', protocol:2}` |
| `available` | `{}` | `{type:'available', se, biometry:'touchID'\|'none'\|'other', gui}` (`gui`: on the console with the screen unlocked) |
| `se-create` | `{}` | `{type:'se_key', key_blob, public_key}` (never prompts) |
| `se-agree` | `{key_blob, peer_public_key, reason, panel, timeout_s?}` | `{type:'shared', shared_secret, decision}` \| `{type:'denied', why:'user'\|'cancelled'\|'timeout'}` \| error |
| `test-agree` | `{private_key, peer_public_key}` | `{type:'shared', shared_secret, choice:'once'}` (software key, no UI; unchanged from protocol 1) |
| `peer` | `{markers:[spec…]}`, the accepted socket as **fd 3** | `{type:'peer', peer, chain, complete, reason, nativeWindow, trustedCLI}` \| error |
| `verify-agent` | `{home}`, the connected socket as **fd 3** | `{type:'ok'}` for the installed daemon serving this vault, or an error |
| `watch` | `{}`, then `watch_pid` / `unwatch_pid` lines; stdin stays open | `{type:'ready'}`, then `{type:'event', event}` lines; exit 0 at stdin EOF |
| `copy` | `{value, clear_after_s, pasteboard?}` | `{type:'ok'}`, then clears after `clear_after_s` if unchanged |

Errors are `{type:'error', code, message}` (`peer_unavailable` adds `errno`: `{type, code, errno, message}`).
`message` names the field, never its value.

| code | when |
|---|---|
| `usage` | no subcommand, or arguments after it |
| `unknown_subcommand` | |
| `bad_request` | not JSON, not an object, missing field, wrong type, value out of range, a panel that breaks a rule below |
| `request_too_large` | more than 1 MiB on stdin |
| `bad_base64` | not canonical padded standard base64 (Node's `toString('base64')` always is) |
| `bad_length` | public key not 65 bytes, scalar not 32 bytes, blob over 8 KiB, value over 1 MiB |
| `bad_public_key` | 65 bytes but not `0x04` or not a P-256 point |
| `bad_private_key` | 32 bytes but not in [1, n-1] |
| `bad_key_blob` | the Secure Enclave rejected `key_blob` (another Mac, corrupted). Reported before any UI |
| `bad_utf8` | `copy` value is not UTF-8 |
| `se_unavailable` | no Secure Enclave |
| `no_gui` | `se-agree` without a console WindowServer session (e.g. over SSH), or while the screen is locked |
| `access_control`, `se_create_failed` | `se-create` failures |
| `auth_failed` | LocalAuthentication failed other than by the user or this process cancelling (lockout, not interactive, the system closing the sheet...) |
| `agreement_failed` | key agreement failed for a non-authentication reason |
| `untrusted_launcher` | `se-agree` not started by the locket agent of this installation (below). Before anything else |
| `peer_unavailable` | `peer`: fd 3 missing, not a socket, not AF_UNIX, not a stream, a listening socket, or a private struct size this build does not know |
| `pasteboard_failed`, `snapshot_failed`, `internal` | |

### `se-agree`: the launcher check (§12.1, docs/electron-app.md §5.1)

Before reading the request, loading the key blob or showing anything, the helper reads its parent with the same
kernel calls as `peer` and requires all of:

- the parent's uniqueid equals the helper's own puniqueid (the process that started it, not a successor);
- the parent runs as this user; its whole environment area (`KERN_PROCARGS2`, read to its end, so an empty string in
  envp hides nothing; an area larger than kern.argmax, or a read of another size than the kernel reported, is
  refused: a read of argmax bytes would return only the area's last bytes, which can be made to read as a forged
  `node <entry>`) is readable and passes `Sources/EnvironmentRules.swift`: no `NODE_*` variable (NODE_OPTIONS even
  empty, NODE_COMPILE_CACHE, NODE_ICU_DATA, NODE_EXTRA_CA_CERTS, …: each changes what node runs or trusts; a compile
  cache replaces a module with bytecode whose checks the cache's writer controls) and no `DYLD_*`; in a release,
  moreover, only the names the agent is started with (`helperEnv()` plus LOCKET_HOME, LOCKET_AGENT_ORIGIN
  and LOCKET_HELPER) and, after the environment, only the kernel's lowercase `apple` strings;
- its complete argv is the agent of the helper's own installation, derived from the helper's own realpath
  (`Sources/Installation.swift`):
  - release, the helper at `BUNDLE/Contents/Helpers/locket-helper` with BUNDLE named `Locket.app`: argv
    exactly `NODE --disable-sigusr1 BUNDLE/Contents/Resources/cli/dist/agent/main.js`, the entry byte for byte with no link on its path, the parent's executable (`proc_pidpath`, realpath) `BUNDLE/Contents/Helpers/node`,
    the daemon's direct parent verified as this installation's signed helper in `launch-agent` mode,
    the running daemon valid against
    `anchor apple generic and certificate leaf[subject.OU] = "TEAM" and identifier "com.locket.node"` with
    CS_VALID, CS_RUNTIME, not CS_DEBUGGED and entitlements exactly `com.apple.security.cs.allow-jit` (the x86_64
    build: also `allow-unsigned-executable-memory`, which the x64 Node needs) (by pid, with the uniqueid and
    pidversion read again just before), and BUNDLE on disk passing a strict static validation against TEAM and
    `com.locket.app` (every sealed resource, Resources/cli included; 13-23 ms). A helper built without TEAM (ad
    hoc) refuses;
  - the dev build `<repo>/native/helper/bin/`: `NODE <repo>/dist/agent/main.js`, or `NODE --import LOADER
    <repo>/src/agent/main.ts` where LOADER (a path or a `file:` URL) is `<repo>/node_modules/tsx/dist/loader.mjs`
    (exactly what src/agent/client.ts spawns), compared by realpath, on any node. The release flavour (`build.sh
    --release`, the bundled helper) has no dev layout at all: a copy of it in some `<x>/native/helper/bin/` trusts no
    agent;
  - nothing else: the 0.4 npm package layouts are gone;
- after these reads, the parent still has the same uniqueid, pidversion and executable.

Otherwise `{type:'error', code:'untrusted_launcher'}`, and nothing else happens. `launcher-check` (debug) runs the
same check and prints `{type:'launcher', ok, why}`. This stops other code from using *our* helper to show a
convincing panel; it is not a wall (SPEC "Threat model": the key blob in the vault file is usable by any process of
this user). `test-agree` and `se-create` need no check.

### Packaged CLI and daemon connections

The shell command invokes `locket-helper launch-cli` with the user's arguments. The CLI and Electron use
`locket-helper launch-agent` to start the daemon. Both modes select Node and its entrypoint from the helper's
own bundle. The helper validates the signed bundle, filters the environment, sets `--disable-sigusr1`, and
remains the child's parent. The child's open descriptors are limited to standard input, output and error.

The daemon sends one ASCII space upon accepting a connection. Before sending a request, a packaged client
passes that connected socket to `verify-agent`. The helper checks the kernel's peer audit token, the Node image,
the signed launcher and its role, the sealed app, and the daemon's vault directory. On the daemon side, `peer`
checks the signed CLI or app on the same connection. The daemon checks the recipient again after approval
before delivering a value or token. `LOCKET_HELPER=none` disables biometric operations and retains these checks.

### `peer`'s `nativeWindow`: the window attestation (docs/electron-app.md §5.2, §8.2)

`nativeWindow` is true only for the app of this installation (`Sources/WindowTrust.swift`): the peer's executable is
`BUNDLE/Contents/MacOS/Locket` (identifier `com.locket.app`), or for the dev build
`<repo>/.tmp-dist/electron-dev/Locket Dev.app/Contents/MacOS/Electron` (`com.locket.app.dev`); its
complete argv is `[exe]` plus optionally `--home ABS` and a `-psn_` serial (release), or exactly `[exe,
<repo>/.tmp-dist/electron-dev/build, --home ABS]` plus optionally `--dev-url http://127.0.0.1:PORT/dev.html` (dev);
every other argument (each Chromium and Node switch) fails. Its initial environment is readable whole and has no
`NODE_*`, `ELECTRON_*` or `DYLD_*` variable anywhere except the Info.plist's `NODE_DISABLE_COMPILE_CACHE=1` and
`NODE_EXTRA_CA_CERTS`. Managed Macs can set the latter in launchd's environment to extend Node's trusted CAs.
The app's native updater uses macOS TLS and verifies each downloaded app against the installed app's
code-signing requirement. The environment rule rejects
`NODE_COMPILE_CACHE` because it could replace the app's bytecode. The running process (by audit token) satisfies the TEAM
requirement for its identifier with CS_VALID, CS_RUNTIME, not CS_DEBUGGED and entitlements exactly allow-jit, its
bundle passes a strict static validation with every sealed resource (13-23 ms on the packaged app), and its process
tuple and path are the same before and after. Without TEAM nothing is attested, with one dev-only exception
(docs/electron-app.md §8.2): the dev flavour built without TEAM, when build.sh found the dev app, pins its CDHash
(`SigningTeam.devWindowCDHash`) and attests the dev candidate against `identifier "com.locket.app.dev" and
cdhash H"PIN"` with entitlements exactly allow-jit and disable-library-validation (the ad hoc dev app's,
`packaging/entitlements/app-dev-adhoc.plist`), every other rule above unchanged. With TEAM the pin is ignored; the
release flavour has no pin path. The 0.4 cdhash pins (`WindowPins.swift`) are gone, so the Swift window of
`npm run dev:swift` is no longer attested.

### `se-agree`: panels and the decision (§12.1, §12.3)

For `locket run` approvals and token requests, the helper starts the installed app in `--run-panel` or
`--token-panel` mode. The app checks its parent before opening the React form. The helper verifies the running
app before sending display text and again when accepting its answer. The private pipes carry the form model,
the chosen duration and, for tokens, the indices of the selected names. Swift checks the answer against the
original request before asking for Touch ID. A source-only checkout without the Electron build uses the AppKit forms.

`panel` is required: types.ts `ApprovalPanel` or `TokenPanel`, keys exactly the types.ts field names. Validated
before any UI (`bad_request`), in characters as Swift counts them:

- approval: `kind`, `op` 1-64, `title` 1-256, `project`/`env` null or 1-256, `names` and `missing` ≤ 256 items of
  1-1024, `command` ≤ 16384, `cwd` ≤ 4096, `detail` (optional) ≤ 1024, `chain` 0-32 ChainItems (≥ 1 when `verified`),
  `verified`, `whyUnverified` (optional) ≤ 1024, `agent` null or 1-256, `durations` distinct members of `once`,
  `minutes:15`, `minutes:60`, `minutes:240`, `until-lock`, `custom` (`[]` allowed), `maxMinutes` exactly 720;
- token: `kind`, `project` and `env` 1-256, `names` 1-256 distinct items of 1-1024, `cwd` ≤ 4096, `chain` 2-32, `root`
  a ChainItem, `rootPath` null or 1-4096, `agent` null or 1-256, `label` null or ≤ 256, `durations` exactly the five
  `minutes:15`, `minutes:60`, `minutes:240`, `session`, `custom` (any order), `preselect` one of them,
  `customMinutes` 1..maxMinutes (required when `preselect` is `custom`), `maxMinutes` exactly 43200;
- ChainItem: `name` 1-256, `pid` 1-99999, `agent` and `root` booleans. Fields may be present and null where noted;
  every other field is required; unknown keys are ignored.

Least privilege on top of the TypeScript side's: an approval panel for an unverified requester or an agent shows no
duration pop-up, whatever `durations` says, so its decision is always Once.

Layout and wording are §12.3; the review images are `snapshots/*.png`. Run approval is single-use, including when an older caller supplies durations.
Write approvals and token requests offer a duration menu. Write approval offers Once (preselected), 15 minutes, 1 hour, 4 hours, Until the screen locks (when offered), Custom…; token 15
minutes, 1 hour, 4 hours, Until this session exits, Custom…, preselected from `preselect`. Custom… shows a number field
and a unit pop-up on the same row (approval: minutes, hours; token: minutes, hours, days), prefilled with the
preselected duration in its largest whole unit (an approval starts at 30 minutes, a session preselection at 1 day);
the field takes 1-6 digits, and Approve / Allow is disabled while value × unit is outside 1..maxMinutes. Token names
are checkboxes, all ticked (a scrolling list beyond 8); Allow is disabled when none is ticked. Buttons: Deny (Escape,
also the close button) and Approve / Allow (Return).

The app's React forms (src/app/sheets/review.ts) also keep Approve / Allow disabled until these parts have been on
screen: in the run window the title, the requesting processes, the working directory, the command box and the warning
about the requester; in the token window the heading (title, project, environment, no-agent line), the line with the
count of secrets and the duration, with the custom amount and unit while they are shown. A part counts once all of it
has been in the visible part of the window, at once or across scrolling; the run window's drag strip, the footer and
the line asking to scroll are not visible parts. A part whose height changes, such as the duration when the custom row
appears or goes, must be on screen again. A form taller than the window (clamped to the display) scrolls under Deny
and Approve / Allow, which stay at the bottom, with a line naming the first part not yet shown (except at the end of
the page, where it would cover the last lines). While the token window's Request details is open, the footer scrolls
with the form and that line is not shown. The run command's box is at most 192 px tall; a longer command gets a line
saying how many lines continue, and must be scrolled to its end once. Nothing else is gated: the lists of secret names
and of missing names scroll on their own, and the run window's title and the token window's count line say how many
secrets are asked for. Until the parts have been shown nothing focuses Approve / Allow, so Return does not approve.
Once they have, the command box takes the focus if its command has not been scrolled to its end, so the arrow keys
scroll it. After the user's first key, click or scroll, nothing moves the focus; the user moves to Approve / Allow
with Tab or the pointer. A request that fits is unchanged: Approve / Allow is enabled and focused.

The answer on approval is `{type:'shared', shared_secret, decision}` with `decision` (types.ts PanelDecision):
`{kind:'approval', choice:{type:'once'} | {type:'minutes', minutes} | {type:'until-lock'}}`, or `{kind:'token',
names:[ticked names, as sent, in panel order], duration:{type:'minutes', minutes} | {type:'session'}}`. Display
strings are sanitised (control characters, bidi and other invisible format characters become visible or U+FFFD; an
arrow `←` inside a process name too, since it separates the chain line; long strings end in `…`), but the decision
returns the names exactly as they were sent.

Input guard: every key and mouse event is dropped for 0.35 s after the panel appears (a subclass of NSPanel filters
`sendEvent` and `performKeyEquivalent`), so a Return or a click already on its way cannot approve, tick or change the
duration. Escape means Deny wherever the focus is (also inside the Custom… field).

Everything else is v1: `reason` 1-120 characters (it becomes `LAContext.localizedReason`), `timeout_s` in (0, 600],
default 60, bounding panel and sheet together (`denied/timeout`); a sheet cancelled by the user or by this process is
`denied/cancelled`, one the *system* closed (another app took focus, the screen locked) is `auth_failed` so the agent
falls back to the passphrase; SIGTERM / SIGINT (the agent's client went away) closes the panel or the sheet and
answers `denied/cancelled`.

### `peer` (§8.1, §12.2; a port of native/spike-peer/swift/PeerIdentity.swift)

stdin `{"markers": [spec…]}`: at most 32 specs, each `NAME` (`[A-Za-z_][A-Za-z0-9_]*`: present) or `NAME=VALUE`
(exactly equal; no control characters), 256 bytes at most; duplicates dropped. fd 3 is the agent's accepted socket.
No UI; works over SSH. The answer, one line:

```json
{"type":"peer","peer":{"pid":66342,"pidversion":24773598,"euid":502,"egid":20,"ruid":502,"rgid":20,"auid":502,"asid":100024},
 "chain":[{"pid":66342,"ppid":66341,"pidversion":24773598,"uniqueid":12989640,"puniqueid":12989639,"start":1794159759602981,
           "uid":502,"name":"node","comm":"node","path":"/opt/homebrew/…/bin/node","argv0":"node",
           "script":"/opt/homebrew/lib/node_modules/locket/dist/cli/main.js","env":"read",
           "markers":["CLAUDECODE=1","AI_AGENT"],"link":"peer"}, …,
          {"pid":1,"ppid":0,"pidversion":655,"uniqueid":1,"puniqueid":0,"start":1788009882954694,"uid":0,"name":"launchd",
           "comm":"launchd","path":"/sbin/launchd","argv0":null,"script":null,"env":"unreadable","markers":[],"link":"parent"}],
 "complete":true,"reason":null}
```

- `peer` is the socket's audit token (`getsockopt(LOCAL_PEERTOKEN)`), never `LOCAL_PEERPID`. Every chain item has
  exactly the types.ts ProcessInfo keys in that order; `argv0` and `script` are always present (null when absent).
- Per process: `proc_pidinfo` flavor 18 (same uid), or for another uid flavor 17 + `PROC_PIDT_SHORTBSDINFO` +
  `kinfo_proc`, with flavor 17 read again afterwards; `proc_pidpath`; `KERN_PROCARGS2` for argv[0], the script and the
  markers. Flavors 17 and 18 are private: each read checks the size the kernel copied, and a size this build does not
  know (or ENOMEM / EOVERFLOW / EINVAL from the call) is `peer_unavailable`, never "gone" and never a guess.
- Links: `parent` when the parent's uniqueid is the child's puniqueid; `adopted` when launchd took a process whose
  real parent exited (child ppid 1, its puniqueid naming the exited parent: tmux servers, nohup). On macOS 26 a
  process that execs *after* being adopted records launchd's uniqueid as its puniqueid, so that edge reads `parent`.
- `complete:false` comes with `reason`: `peer_gone` (the token cannot be read: ENOTCONN, the client closed; EINVAL,
  the last process that used the socket exited; or the peer vanished during the walk; then `peer` is null and the
  chain empty when there was no token), `pid_reused` (chain[0] does not have the token's pidversion, before or after
  the walk), `link_broken` (a parent is gone or its pid names another process), `too_deep` (more than 64 levels).
- `script`: for an interpreter only (`basename(path)` or `comm` is node, nodejs, bun, deno, python, python3, ruby,
  perl or `python<digits.dots>`, case-insensitive), the first argument after argv[0] that does not start with `-`.
- `env`: `read` (environment strings seen), `hidden` (none seen: an Apple platform binary such as /bin/zsh, or a
  process started with an empty environment; treat as unknown), `unreadable` (`KERN_PROCARGS2` failed: another uid,
  or an area larger than kern.argmax, which is never parsed: then argv0 and script are null too).
  `markers` lists the specs the environment matches, in the order sent, and is empty unless `env` is `read`.
  Environment values never leave the helper; the buffer that held them is zeroed.
- Strings are cut to 1024 UTF-8 bytes at a character boundary (the TypeScript bound).
- A listening socket is told apart through libproc's public `PROC_PIDFDSOCKETINFO` (Darwin's getsockopt does not
  support `SO_ACCEPTCONN`).

### `watch` (§12.2; exit watches ported from native/spike-peer/swift/ExitWatch.swift)

Lock events as in v1: `com.apple.screenIsLocked` / `screenIsUnlocked` and `sessionDidMoveOff/OnConsole`
(distributed), NSWorkspace sleep / wake / session notifications and IOKit system power, the same event from two
channels within 2 s reported once. No NSApplication, so it also runs over SSH.

After `ready` (also for lines that arrived in the same read as the `{}` request), stdin lines
`{"op":"watch_pid","id":"…","pid":N,"uniqueid":U}` and `{"op":"unwatch_pid","id":"…"}` (id: 1-64 of
`[A-Za-z0-9_-]`, pid 1-99999) watch session roots. One `DispatchSource.makeProcessSource` (kqueue `EVFILT_PROC` /
`NOTE_EXIT`) per pid, armed first and verified second: when the pid is gone, a zombie, or names a process with another
uniqueid, the answer is `{"type":"event","event":"proc_exit","id":"…","why":"gone"}` at once; when it exits,
`"why":"exit"` for each id watching it. Each id fires once. Watching an id again replaces it; malformed lines are
ignored; at most 4096 watches (beyond that a watch is answered `gone`, so the daemon ends that session: fail closed).
EOF on stdin still ends the process with status 0.

### Other details

- **stdin.** The helper reads one JSON value and does not wait for EOF (that is what lets `watch` keep stdin open);
  bytes after the value are kept for `watch`. Empty stdin, or a terminal, counts as `{}`.
- **Binary fields** must be canonical base64. `private_key` must be exactly 32 bytes; `shared_secret` is always 32
  bytes, leading zeros included.
- **GUI session.** `available.gui` and the `se-agree` check both require a console WindowServer session whose screen
  is not locked; a locked screen is `no_gui` and the agent asks for the passphrase instead.
- **`available.biometry`** is `touchID` only when biometrics can be evaluated right now; the `se` protector still
  works without it (`.userPresence` falls back to the login password).
- **`copy`** writes `public.utf8-plain-text` plus empty `org.nspasteboard.ConcealedType` and
  `org.nspasteboard.TransientType` after `prepareForNewContents(with: .currentHostOnly)` (no Universal Clipboard),
  clears after `clear_after_s` in (0, 3600] unless someone else wrote meanwhile, survives SIGHUP, clears early on
  SIGTERM / SIGINT. `pasteboard` (tests only) names a private pasteboard; system names (`Apple …`) are refused.
- **Debug subcommands** (not in usage, never show UI): `launcher-check` (above); `panel-snapshot {panel, out,
  appearance?: 'light'|'dark', scale?: 1|2|3, state?}` renders a panel's content view offscreen to `out` (absolute
  `.png`) with the live panel's own layout code and answers `{type:'snapshot', out, width, height}`;
  `debug-decision {panel, state?}` answers `{type:'decision', enabled, decision}`: what Approve / Allow would send in
  that state (null when disabled), with the live panel's validation and decision code; `state` (both) is
  `{duration?, custom_value?, custom_unit?, unticked?: [names]}`, refused when it names something the panel does not
  offer; `debug-read-pasteboard {pasteboard, release?}`; `debug-session {session?}`; `debug-classify {domain, code,
  underlying?}`; `debug-trust {window_argv?, window_env?, agent_argv?, agent_env?, parent_env?, bundle?,
  entitlements?}` answers the flavour, the installation, TEAM, the dev window pin (`dev_window_cdhash`, the dev flavour
  only), the launcher's node and entry, the window candidate and their requirements (and the candidate's entitlement
  set) as this binary derives them from its own path, and whether the given window argv and environment, agent argv
  and environment (an empty string ends the environment proper) and entitlements would pass (the app's, the node's
  and the window candidate's sets), whether its actual parent's environment would (`parent_env`), and whether BUNDLE
  passes the launcher's static validation (`bundle`, release with TEAM). It attests nothing.

## Layout

```
Sources/main.swift              dispatch (the se-agree launcher check first), exit codes
Sources/Protocol.swift          version, JSON field names, error codes, response builders
Sources/JSONOutput.swift        ordered JSON writer, stdout/stderr
Sources/RequestInput.swift      stdin reader (one JSON value, no EOF needed, the rest kept), decoding errors
Sources/Validation.swift        strict base64 / key / range checks, marker specs, display sanitising
Sources/Installation.swift      the installation from the helper's own path, TEAM, code requirements, guest validity
Sources/SigningTeam.swift       TEAM and the dev window pin, generated by build.sh (gitignored)
Sources/PackagedLauncher.swift  fixed entrypoints and process supervision for the installed CLI and daemon
Sources/NodePeer.swift          socket peer and signed parent checks for packaged Node processes
Sources/Launcher.swift          the se-agree launcher check, launcher-check
Sources/EnvironmentRules.swift  the environment rules of the launcher check and the window attestation
Sources/WindowTrust.swift       peer's nativeWindow and se-agree's window_auth; debug-trust
Sources/PeerIdentity.swift      peer: audit token, flavor 18/17 process info, procargs, the verified chain
Sources/Probe.swift             available (console + unlocked screen), debug-session, debug-classify
Sources/SecureEnclaveKeys.swift se-create, key loading, test-agree
Sources/AuthErrors.swift        LocalAuthentication / CryptoTokenKit error mapping
Sources/SEAgree.swift           se-agree: validation, panel → sheet → ECDH, timeout, the decision
Sources/PanelModel.swift        both panels: decoding, validation, texts, state, decision; debug-decision
Sources/PanelView.swift         AppKit form shared by the live panel and the snapshot
Sources/ConsentPanel.swift      the live floating panel and its input guard
Sources/PanelSnapshot.swift     panel-snapshot
Sources/Watch.swift             watch: lock events and session-root exit watches
Sources/Pasteboard.swift        copy, debug-read-pasteboard
Sources/MainLoop.swift          run loop for long-lived subcommands
Info.plist                      embedded in __TEXT,__info_plist (bundle id, name, version, LSUIElement)
build.sh  test.sh  snapshots/  MANUAL-v2.md
```

## Build

```sh
native/helper/build.sh                                        # the dev flavour, ad hoc: no TEAM, the dev app's pin
CODESIGN_IDENTITY="Apple Development: …" native/helper/build.sh  # the dev build with TEAM (the dev app's attestation)
native/helper/build.sh --release --out DIR                    # the release flavour, into DIR only (build-app.mjs)
```

`scripts/build-app.mjs` runs `--release --out .tmp-dist/app-build/helper` with the Developer ID identity and copies
`DIR/<arch>/` into `Locket.app/Contents/Helpers`; it never writes `native/helper/bin`. The release flavour is
compiled with `-D LS_RELEASE`, which removes the dev layout from `Installation.of`. The build reads TEAM from the
identity (a scratch binary signed with it: codesign's TeamIdentifier, 10 uppercase alphanumerics) and writes
`Sources/SigningTeam.swift` (`DIR/SigningTeam.swift` for `--out`; `nil` ad hoc) before compiling; it checks that the
signed helper reports the same team. The dev flavour without TEAM also writes the dev window pin there: the CDHash for
the host arch (`codesign -dvvv`, 40 lowercase hex digits) of `<repo>/.tmp-dist/electron-dev/Locket Dev.app`,
`<repo>` derived from the script's own path; `nil` when the app is missing or unsigned, with TEAM, and always in the
release flavour. `npm run dev` makes or re-signs the dev app first, then rebuilds the helper when the app's CDHash
changed. It uses `swiftc -O -wmo -swift-version 6` for
`arm64-apple-macos13.0` and `x86_64-apple-macos13.0` into `.build/<arch>/locket-helper`, strips, signs with the
hardened runtime (`codesign --force --sign IDENTITY --identifier com.locket.helper --options runtime`, plus
`--timestamp` with a real identity), and (the dev flavour) installs the host arch as `native/helper/bin/locket-helper` by writing
a temporary file next to it and renaming it over (a running `watch` keeps its old file; a spawn never sees a
half-written one). The 0.4 outputs (`packages/darwin-*/bin`, `src/native/helper-hashes.ts`) are no longer written: the
CLI verifies a bundled helper with `codesign --verify` against TEAM instead (src/native/helper.ts).

It refuses to build unless `Sources/Protocol.swift`, both Info.plist versions and the root `package.json` say the
same version. `ARCHS=arm64` builds one arch.

## Test

```sh
native/helper/test.sh            # or: test.sh path/to/locket-helper
```

Non-interactive (ARCHITECTURE §18 "helper"): no window, no panel, no focus change, no prompt, no general pasteboard;
every process it starts is killed. About 610 checks: `version` 0.5.0 / 2 and the embedded Info.plist; `available`;
`debug-session` and `debug-classify`; `se-create` (no prompt; `se_create_failed` while the screen is locked); ECIES byte compatibility with `node:crypto`;
`watch` (ready, EOF, under node); `peer` on a node socket whose peer is the test script (identity, chain, links,
launchd, markers matched and in order, the socket still flowing afterwards), a child client, a client gone before the
capture (`peer_gone`), an orphaned client (`adopted`), fd 3 missing / a file / AF_INET / datagram / listening
(`peer_unavailable` with errno) and a python3 socketpair, marker spec errors; `watch_pid` on a child it kills
(`exit`, within 1 s), on a pid already gone and a reused pid (`gone`), `unwatch_pid`, malformed lines, a line sent
with the request; the launcher check: `launcher-check` and `se-agree` from bash refused (`se-agree` before reading its
request), accepted from temporary dev and dev-`.ts` layouts and through a symlinked dev entry, refused with
`NODE_OPTIONS`, NODE_COMPILE_CACHE and other `NODE_` variables, a `DYLD_` variable, each of them also hidden after an
empty envp string (`envexec`, built with cc), an area larger than kern.argmax whose last argmax bytes read as a forged
`node <entry>` with a NODE_COMPILE_CACHE in the dropped part (`fillexec` and `standin`, built with cc; also refused by
`parent_env`, and unreadable in a `peer` chain), the same 4 KiB under kern.argmax read whole, extra arguments, flags,
another script, another installation, a relative
entry, another loader, the `.ts` form outside the dev layout, an 0.4 npm package layout, a bundle with another name, a
helper outside any layout, a symlinked helper, a shell between the agent and the helper, and a release layout without
TEAM; `debug-trust`: the release and dev candidates from the helper's path, about 45 window argv cases (every Chromium
and Node switch refused), the agent argv rules (the release entry byte for byte: a link, `/tmp` for `/private/tmp`,
`./` and `//` refused), the agent environment rules (exactly agentEnv's names accepted in a release; NODE_, DYLD_,
OPENSSL_CONF and other names, and anything hidden after an empty string, refused) and the window's (launchd's
environment, `NODE_DISABLE_COMPILE_CACHE=1` and `NODE_EXTRA_CA_CERTS` accepted; every other NODE_, ELECTRON_ and DYLD_
refused), the rule applied to a real
parent's kernel environment (`parent_env`), the app's and the node's entitlement sets (the x86_64 ones under Rosetta);
two TEAM variants compiled with the fake Team ID TESTTEAM00 (skipped without swiftc, or with `LSH_SKIP_TEAM_BUILD=1`):
the release flavour (its requirements; the bundle's static validation refused; a release launcher check with exactly
the agent's environment refused for another node and then for a node not signed by TEAM, and refused earlier for
NODE_ variables, other names, hidden variables, a linked entry and an extra argument; in a `<x>/native/helper/bin`
layout no installation at all; no dev window pin field, and none of the pin path's strings in the binary, though its
SigningTeam.swift carried one), and the dev flavour (the dev rule on any node; a process at the dev app's path with
the dev argv refused at its signature; a pin ignored); two more dev-flavour variants without TEAM, one without a pin
(no window requirement) and one pinning a fixture bundle signed as the ad hoc dev app is (identifier, hardened
runtime, app-dev-adhoc.plist; a C program that connects and waits): `debug-trust` shows the cdhash requirement and
accepts exactly allow-jit and disable-library-validation (allow-jit alone, false or non-boolean values and every extra
key refused), the dev argv rule unchanged, and `peer` attests the running fixture (`nativeWindow` true, also with
`--dev-url`) and refuses it with an extra switch, another build directory, `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS` or
`NODE_COMPILE_CACHE`, at another path, under the TEAM or the pinless variant, and after a sealed resource changed on
disk; `se-agree` from an accepted layout:
validation errors, then a valid panel with a bogus key blob → `bad_key_blob` before any UI (`no_gui` while the
screen is locked); about 90 refused and 15 accepted panels and 50 decision and state cases (`debug-decision`); `panel-snapshot` of every fixture in both appearances;
`copy` into a private pasteboard; about thirty malformed requests; the x86_64 build under Rosetta (`version`,
`test-agree`, `peer`, the launcher check in a dev layout and refused in a release layout without TEAM).

`test/peer.test.ts` and the real-helper part of `test/helper.test.ts` (vitest) cover the TypeScript side against
this binary: the kernel provider, panels sent by `panelForWire` accepted and decisions accepted by `parseDecision`.

Panel review images: `snapshots/render.sh` renders every `snapshots/*.json` fixture (`{panel, state?}`) to
`snapshots/<name>.png` and `<name>-dark.png`, offscreen.

## Manual checks

What only a person can verify (the panels on screen, keyboard focus, the pop-ups, Touch ID, the launcher check from
a real agent) is in [MANUAL-v2.md](MANUAL-v2.md), for scripts/manual-test.sh.
