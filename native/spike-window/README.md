# Window spike: one native Mac window, React inside WebKit, talking to the daemon

Feasibility spike for docs/v2-decisions.md §5 ("one native Mac window whose UI is React, inside a WebKit view hosted
by our Swift helper or a small .app bundle shipped with it; no browser tab, no localhost port; talks to the daemon
over the existing Unix socket through a native bridge"). Everything below was run on macOS 26.6.2 (arm64, plus the
x86_64 slice under Rosetta), Command Line Tools Swift 6.3.3, no Xcode.

```sh
native/spike-window/run.sh      # rebuild + every automated check, PASS/FAIL per check (last run: 86 PASS, 0 FAIL)
```

`MANUAL.md` lists what only a person can verify (visible window, Dock, focus, activation, right-click, screen capture,
the helper's Touch ID panel over the window). `run.sh` never shows a window, never activates, never prompts, never
writes the general pasteboard, uses a fresh `/tmp/lsXXXX` home with `LOAD_SECRETS_HELPER=none`, and kills everything
it starts.

## Recommendation

| Question | Recommendation |
|---|---|
| 1. Host | A **minimal `.app` bundle** (`Load Secrets.app`: Info.plist, icon, `Resources/web/`, ad-hoc signed, one per-arch slice), shipped inside the existing `@load-secrets/darwin-<arch>` npm package next to the helper, **launched with `/usr/bin/open -a`**. The unbundled executable works technically (proven), but the bundle is clearly better: real name and icon everywhere, LaunchServices activation and single-instance semantics, and **launchd as the parent**, so the window is never inside an agent's process chain (v2 §2/§3). Keep the helper unbundled and unchanged. |
| 2. Loading | **`WKURLSchemeHandler` on a custom scheme** (`lsw://app/…`) serving the sealed `Resources/web/` files, with a **CSP response header**, `Cache-Control: no-store`, a non-persistent data store, a navigation delegate that allows only `lsw://app` main-frame loads, a UI delegate that refuses popups and JS dialogs, Safe Browsing off. Not `loadFileURL` (no headers so no header CSP, `file://` origin, `fetch` of own files fails). |
| 3. Bridge | **`WKScriptMessageHandlerWithReply`** in the page world (JS gets a Promise). Native owns the daemon request: it sets `v` and `caller`, drops `auth`, allow-lists request types, withholds any response carrying a value. Native-to-JS push with **`callAsyncJavaScript(…, arguments:)`** into a queue installed by a document-start user script. One daemon connection per request, exactly the daemon's framing. |
| 3b. Secrets in the page | **None, ever.** Reveal is a native popover, copy goes native/daemon → helper `copy`, values are typed into a native sheet, the passphrase into a native `NSSecureTextField` sheet. The page only handles names and metadata. This removes most of question 7. |
| 4. Single instance | **`<home>/window.lock` (flock) + `<home>/window.sock` (0600 AF_UNIX) owned by the window process.** The CLI connects and sends one `show` line; if nothing listens it launches the app and sends `show` once the socket appears. Activation: the CLI then runs `open -a <bundle>` (LaunchServices reopen; proven delivered); the window's own `NSApp.activate()` is only a fallback. Not the daemon (different lifetime, framing), not NSDistributedNotificationCenter (anyone can post and observe, no reply). |
| 5. React | React 19.2.9 + react-dom 19.2.9 bundled by the repo's esbuild 0.28.2 into one IIFE `app.js` (~196 KB minified, no inline code, works under `script-src 'self'`). Rendered offscreen in WKWebView, snapshots saved. |
| 6. Approvals | The daemon keeps obtaining approvals through the helper (separate process, floating panel, Touch ID sheet); the window yields activation to the helper before an approval-needing request, blocks its own UI while one is pending, and handles `needs_unlock` with a native passphrase sheet. Focus hand-off under macOS 14+ cooperative activation is the main thing to verify by hand (MANUAL M19). |

## Layout

```
Sources/main.swift            modes: selftest | serve | show | make-icon | version
Sources/App.swift             options, app delegate, programmatic main menu, `serve` (the window + single instance), `show` client, icon
Sources/WebWindow.swift       hardened WKWebView + NSWindow, navigation/UI delegates, snapshot, crash reload
Sources/SchemeHandler.swift   lsw://app scheme handler, CSP and headers, path allow-list
Sources/Bridge.swift          JS <-> native bridge, daemon relay (allow-list, caller, needs_unlock -> native passphrase)
Sources/NativeViews.swift     passphrase sheet, reveal popover, value editor (+ live versions for --visible)
Sources/SingleInstance.swift  window.lock / window.sock server and client
Sources/UnixSocket.swift      blocking AF_UNIX helpers (connect, listen 0600, one-line round trip, peer uid/pid)
Sources/SelfTest.swift        the in-process WebView checks run by run.sh
Info.plist                    template for the bundles and the embedded plist of the unbundled build
build.sh                      web bundle, swiftc (Swift 6 mode), bundles, icon, ad-hoc signing
run.sh                        every automated check; writes evidence/ and snapshots/
web/                          React UI (src/main.jsx, static/index.html, app.css), own package.json, build.sh
test/fake-daemon.mjs          fake agent on <home>/agent.sock (the real framing)
test/show-client.mjs          what the CLI sends to a running window
test/report.mjs               JSON lines -> PASS/FAIL
snapshots/                    offscreen PNGs (see below)
evidence/                     raw output of the last run.sh (run.log, selftest-*.jsonl, serve.jsonl, launchservices.jsonl, syspolicy_check.txt, build.log)
```

Snapshots (all rendered offscreen, never on screen): `react-light.png`, `react-dark.png` (follows the window
appearance via `prefers-color-scheme`), `react-after-push-select-billing.png` (native→JS push),
`single-instance-after-second-invocation.png` (second invocation selected `api`), `single-instance-create-project.png`
(repo without a project), `native-passphrase-sheet.png`, `native-value-editor.png`, `native-reveal-popover.png` (the
fake daemon returns the same fake value for every name).

## Evidence

Check names are as printed by `run.sh`; `bare.*` is the unbundled executable, `bundle.*` the `.app` executable,
`x86_64.*` the bundle's x86_64 slice under Rosetta. Full JSON in `evidence/`.

### 1. Host

- **An unbundled, ad-hoc-signed executable built like the helper hosts WKWebView fine.** `bare.host.webcontent`:
  WebContent XPC process launched (`/System/Library/Frameworks/WebKit.framework/…/com.apple.WebKit.WebContent`),
  page loaded in 120–230 ms, `bare.host.js` ran JS. No entitlements, no sandbox, no hardened runtime needed (JIT runs
  in the WebContent process). WebKit also starts its GPU and Networking processes. Same for the bundle and for the
  x86_64 slice (`bundle.*`, `x86_64.*`). Built in Swift 6 language mode with 0 warnings, macOS 13 deployment target.
- **Offscreen** works: a `NSWindow` never ordered front, activation policy `.prohibited`; `WKWebView.takeSnapshot`
  renders it; `appActive=false`, `windowVisible=false` throughout.
- **Bundle vs bare, measured:** `NSRunningApplication.localizedName` is `"Load Secrets"` for the bundle but
  `"ls-window-spike"` for the bare executable even with `CFBundleName` embedded in `__info_plist` (`bundle.identity`,
  `bare.identity`): that name is what the Dock, Cmd-Tab, the menu bar and Activity Monitor show (MANUAL M1/M2). The
  bundle gets its icon from `CFBundleIconFile` from the first frame; a bare executable shows the generic icon until it
  sets `applicationIconImage` at runtime.
- **LaunchServices** (`ls.*`, on an `LSUIElement` copy so the automated run has no Dock icon): `open -g -j -a` launches
  the ad-hoc bundle from an arbitrary path with no prompt; its **parent is launchd (ppid 1)**, not the CLI; a second
  `open -a` does not start a second process and delivers a reopen event to the running one
  (`ls.second-open-reuses-instance`); `show` reaches it. A bare executable cannot be launched or re-activated this way.
- **Why the parent matters:** v2 §2 says user grants never cover a request whose process chain contains an agent. If
  `secrets` typed by Claude Code spawned the window as a child, every window request would carry the agent in its
  chain. Launched through `open`, the window's chain is `launchd` only.
- **Activation:** NSApplication.h (macOS 14+): `activate()` is a request, "the framework also does not guarantee that
  the app will be activated at all"; the active app must yield. `open -a` goes through LaunchServices like a Dock
  click. MANUAL M1–M5 settle it on a real screen.
- **Cmd-Q / menus:** both forms need a programmatic main menu (no nib). The spike builds App (Quit ⌘Q), Edit (⌘C ⌘V ⌘A,
  needed for text fields in a programmatic app) and Window (Close ⌘W) menus (`hardening.menu`). Closing the window
  quits the app, done explicitly in `windowWillClose`: the spike found that AppKit's
  `applicationShouldTerminateAfterLastWindowClosed` ignores windows that were never on screen
  (`lifecycle.close-window-quits`).
- **Gatekeeper** (assessments only, nothing quarantined was launched): `spctl --assess --type execute` says
  **`rejected` for all four** (bundle and bare, with and without `com.apple.quarantine`); `syspolicy_check
  distribution`: "Adhoc Signed App: Warning", "Notary Ticket Missing: Fatal". spctl evaluates policy regardless of
  the xattr; Gatekeeper only consults it at launch for quarantined files. npm-installed files carry only
  `com.apple.provenance`, no quarantine (`gatekeeper.npm-installs-not-quarantined`), so both forms launch from an npm
  install, exactly like today's helper. A quarantined copy (tarball downloaded by a browser) would be blocked in
  both forms. Only a bundle (or zip/dmg/pkg) can carry a stapled notarization ticket if Developer ID is adopted later.
- **npm round trip** (`npm.pack-roundtrip`): `npm pack` + extract keeps the bundle signature valid
  (`codesign --verify --strict --deep`), the executable mode 0755, and it runs. Universal bundle 1.2 MB on disk
  (two ~380 KB slices, 200 KB web, 220 KB icon), 570 KB tarball; a per-arch package carries one slice.

### 2. Loading with no network port

- `load.scheme`: `lsw://app/index.html`, origin `lsw://app`, `isSecureContext` true (so `crypto.subtle` etc. work),
  only `/index.html`, `/app.css`, `/app.js` served; anything else 403/404 (dot segments, unknown extensions, paths
  outside the root are refused).
- `load.csp`: the CSP **header** from the scheme handler is enforced: the inline probe in index.html did not run, an
  injected inline script did not run, `eval` and `new Function` threw, `fetch`/`<img>`/`<script src>` to https were
  blocked with `securitypolicyviolation` events, a frame was blocked. Policy: `default-src 'none'; script-src 'self';
  style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; media-src 'none'; object-src 'none';
  frame-src 'none'; worker-src 'none'; manifest-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri
  'none'`. The bridge bootstrap (WKUserScript) and native pushes (`callAsyncJavaScript`) are not subject to it.
- `load.navigation-restricted`: `location.href = https:…`, `data:…` and a `target=_blank` link were cancelled by the
  policy delegate; `file:///etc/hosts` was refused by WebKit itself before the delegate; `window.open` returned null
  (`createWebViewWith` returns nil); the page never moved.
- `load.no-network-port`: `lsof -i` on the window process: nothing.
- `load.fileurl-comparison`: the same page through `loadFileURL`: origin `file://`, **the inline probe ran** (no
  headers, so CSP only via `<meta>`), `fetch('app.css')` failed ("Load failed"), and WebContent gets read access to
  the whole directory.

### 3. Bridge

- `bridge.roundtrip`: `lsBridge.call(…)` returns a real `Promise`; JS → native → `agent.sock` → native → JS takes about
  1 ms the first time and 0.26–0.42 ms on average over 50 sequential calls (fake daemon).
- `bridge.caller-is-native`: the page sent `caller: {pid: 1, cwd: '/spoofed-by-page'}` and
  `auth: {passphrase: …}`; the daemon received `v: 2`, the window's own caller (`pid` = window, `client: 'window'`,
  `gui: true`) and no `auth`.
- `bridge.refuses`: `get`, `export`, `set`, `setup`, `shutdown`, an unknown op, a wrong version, a string and `null`
  were all rejected (Promise rejected with the reason), and none of those request types reached the daemon (counters
  compared before and after).
- `bridge.withholds-values`: a daemon response that carried a `value` field was withheld from the page.
- `bridge.push`: `__lsPush({type: 'select', project: 'billing'})` from native changed React's selection and header.
- `reveal.native-only`: clicking Reveal in React → native `get` → value rendered by a native view
  (`native-reveal-popover.png`); the page's reply is `{ok: true, shown: 'native', hidesInSeconds: 30}` and the DOM never
  contains the value. `auth.native-passphrase-and-value`: "+ Add secret" → native value editor (all substitutions,
  spell/grammar checks, completion, data detection and undo off, `valueEditorFlags`) → daemon `needs_unlock` → native
  passphrase sheet → retried with `auth`; the page got only `{ok, response: {type: 'secret', …}}`, neither the value
  nor the passphrase.

### 4. Single instance

- `si.cli-show-changes-selection`: the instance runs with cwd `/`; a Node client (what the CLI would do) from another
  cwd (`…/billing`) sends `show`; the window asks the daemon to resolve that cwd, pushes the selection, and replies
  after React shows it (`selectedInPage: 'billing'`).
- `si.second-instance-hands-off`: a second copy of the window binary (cwd `/tmp`, `--project api`) found the lock
  held, sent `show`, printed the reply and exited 0 before creating any UI; still one instance.
- `si.repo-without-project-selects-create`: a cwd with no project selects "Create project "newthing"" (snapshot);
  nothing is created.
- `si.activation-logged-not-taken`: every `show` logs `{"event":"activate","api":"NSApp.activate() +
  window.makeKeyAndOrderFront","called":false}`; the automated run never activates (`appActive=false`).
- `si.race-three-starts`: three copies started at once on an idle home: exactly one serves, two hand off.
- `si.stale-socket-after-crash`: after `kill -9` the stale `window.sock` is still there; the next instance takes the
  lock (the kernel released it), unlinks, binds and answers.
- `si.socket-permissions`: `window.sock` 0600, owned by the user, in a 0700 directory; the server also checks
  `getpeereid() == getuid()` and logs the peer pid (`LOCAL_PEERPID`).
- Who can send: **window.sock**: processes of the same uid only (root aside). That includes agents, which can at
  most change the selection and bring the window forward; the socket offers nothing else and returns no data.
  **Via the daemon**: also uid-scoped, but the daemon idles out on its own schedule and its framing is one request
  per connection, so the window would need a new long-lived subscribe request; it would also make "bring to front"
  depend on the daemon being up. Worth it later only if the window wants pushes (grants changed, vault locked); not
  needed for single instance. **NSDistributedNotificationCenter**: any process in the login session can post (no
  sender identity) and any can observe (it would broadcast which project the user is looking at); no reply, no
  delivery guarantee while suspended. Rejected. A `load-secrets://` URL scheme is also rejected (any app, or a web
  page after one confirmation, could drive it, and another app can claim the scheme).

### 5. React

`react.render`: `document.body.dataset.react === '19.2.9'`, three projects, header `api`, entries from the fake
daemon; `react-light.png` and `react-dark.png` (`react.dark-appearance`). react-dom 19.2.9 was installed into
`web/node_modules` (the network allowed it); the repo root already had react 19.2.9 but not react-dom.

### 6. Approvals while the window is open (analysis; real Touch ID only in MANUAL M19)

Flow: Reveal (or Copy, or Save) in the page → bridge → native → daemon request → the daemon spawns the helper's
`se-agree` (floating `NSPanel`, then the LocalAuthentication sheet) → daemon decrypts → native popover.

- **Z-order:** the helper panel is `.floating` with `canJoinAllSpaces`, so it sits above the window (normal level).
  It is centred on the screen, not on the window; an optional `anchor` rect (window frame, passed by the window in its
  request and forwarded by the daemon) would let the helper centre it over the window. Cosmetic.
- **Activation:** the window is the active app when the user clicks. The helper calls
  `NSApp.activate(ignoringOtherApps:)` to take key focus (Return/Escape, then the sheet). Under macOS 14+ cooperative
  activation the active app should yield first: the window calls
  `NSApp.yieldActivation(toApplicationWithBundleIdentifier: "com.load-secrets.helper")` immediately before sending
  any approval-needing request. Whether yielding by bundle id works for an unbundled executable with an embedded
  Info.plist is unverified (MANUAL M19a); if it does not, putting the helper inside the app bundle
  (`Contents/Helpers/`) gives it a proper LaunchServices identity. The same unknown already exists today with
  Terminal as the active app (native/helper/README.md: "keyboard focus of the panel when launched without a TTY").
- **System cancel:** if the user clicks the window while the Touch ID sheet is up, the system cancels it
  (LAError systemCancel → helper `auth_failed` → daemon falls back to `needs_unlock` → the window's passphrase sheet).
  To make that unlikely the page shows a blocking "Waiting for approval…" overlay and the window ignores clicks in
  the web view while a request is pending (not `ignoresMouseEvents`, which would pass clicks to windows behind).
- **After approval** the helper exits; macOS usually reactivates the previous app (the window). If MANUAL M19c shows
  Terminal instead, the window calls `NSApp.activate()` when the reply arrives.
- **Queueing and timeouts:** the daemon queues requests behind a panel and answers `needs_unlock` to anything that
  waited over 45 s; the window serialises approval-needing actions (one at a time, buttons disabled) and uses the
  CLI's 120 s timeout. Closing or quitting the window closes its sockets, so the daemon drops the request and kills
  the panel (existing behaviour, src/agent/client.ts).
- **Passphrase fallback, natively:** an `NSSecureTextField` sheet on the window (`native-passphrase-sheet.png`).
  Secure event input is on while it has focus (MANUAL M15), no spellcheck, no autocorrect, Copy and Cut disabled,
  `contentType = nil` to discourage AutoFill (MANUAL M15 records whether Passwords still offers). The passphrase goes
  from the field to the daemon's `auth` in the window process; the field is cleared and the request buffer zeroed
  after the write. Setup (no vault yet) is the same with two fields. Only a `needs_unlock` from the daemon ever
  opens it; it never coexists with the helper panel.

### 7. Other things that would bite

- **Values in WebContent:** avoided by design (3b), verified by `reveal.native-only` and
  `auth.native-passphrase-and-value`. If a later design puts a value in the page, it cannot be cleared reliably: JS
  strings are immutable and garbage-collected, and copies live in DOM text, editable-field undo stacks, the
  accessibility tree, the spell-checker service (editable fields are sent to it), Look Up and Services (the
  selection is sent to other processes) and the pasteboard. The only reliable clear is discarding the WebContent
  process: `lifecycle.webcontent-killed-recovers` killed it and the page came back from the daemon in a new process
  in 60–180 ms (production would tear down and recreate the WKWebView rather than kill a pid).
- **Native side:** Swift `String`s cannot be zeroed; byte buffers are (`resetBytes`). The reveal popover closes after
  30 s, on a click elsewhere, and should also close on vault lock and screen lock. Plaintext sits in the window
  process briefly, as it does in the CLI today.
- **Caches and persistence:** `WKWebsiteDataStore.nonPersistent()`, `Cache-Control: no-store`, no service workers
  (`worker-src 'none'`). `persistence.nothing-in-library`: after all runs (including the LaunchServices one) nothing
  exists under `~/Library/{WebKit,Caches,HTTPStorages,Saved Application State,Preferences}` for any of the spike's
  bundle ids.
- **Web Inspector:** `isInspectable` is false by default (13.3+) and set explicitly; release builds never set it (the
  spike's `--inspectable` exists for MANUAL M12 only).
- **Context menus, Look Up, Services:** the page cancels `contextmenu`; `HardenedWebView.willOpenMenu` empties the
  native menu as a backstop (unit-checked; real right-click in MANUAL M9); `allowsLinkPreview = false`; the page is
  `user-select: none`, so there is no selection to look up or send to a service.
- **Drag and drop:** `unregisterDraggedTypes()` leaves the web view with no registered types (checked after load),
  `-webkit-user-drag: none`, `dragstart`/`drop` cancelled.
- **Autofill and spellcheck:** no secret inputs exist in the page; the search box has spellcheck, autocorrect and
  autocomplete off. Native editor flags all off (checked).
- **Cmd-W / Cmd-Q:** menu items present; Cmd-W closes and quits. Grants and tokens live in the daemon and survive.
- **Window state restoration:** `isRestorable = false`; `NSQuitAlwaysKeepsWindows = false` and
  `ApplePersistenceIgnoreState = true` in the registration domain (never written); no `.savedState` directory appeared.
- **Screen capture:** `sharingType = .none` is set; do not rely on it (recent macOS capture APIs may ignore it; MANUAL
  M17 records what this machine does).
- **Memory while open** (`*.memory`, `footprint`): window process 24–32 MB, WebContent 53–56 MB, GPU 89–94 MB (mostly
  the 2x snapshots' surfaces), Networking about 5 MB: about 175 MB footprint in total; RSS sum 180–200 MB. Closing
  quits, so nothing is held when the window is not open.
- **WebContent crash:** the navigation delegate reloads; nothing is lost because the page holds no state of its own.
- **WebKit always starts its Networking process**, even with no network use; the window process itself has no inet
  socket.

## Proposed message shapes

### JS → native (`lsBridge.call(msg)`, Promise)

Every message is `{v: 1, op, ...}`. Bridge-level failures reject the Promise with an `Error` whose message says why;
everything else resolves.

| op | message | resolves to |
|---|---|---|
| `ready` | `{v: 1, op: 'ready'}` | `{ok: true, selection: {project} \| {create: {name, scope}} \| null, pid}` |
| `daemon` | `{v: 1, op: 'daemon', request: {type, ...fields}}`, `type` in the allow-list: `status list resolve env_list grants_list grant_revoke lock rename remove env_upsert env_remove env_rename env_default scope_add scope_remove project_add project_remove project_rename copy_value` (v2 names to be fixed by the spec) | `{ok: true, response: <daemon response>}`; a response with `value`/`values`/`plaintext`/`passphrase` is withheld (rejects) |
| `reveal` | `{v: 1, op: 'reveal', project, env, name, anchor: {x, y, width, height}}` (CSS px of the button) | `{ok: true, shown: 'native', hidesInSeconds: 30}` or `{ok: false, reason: 'denied' \| ...}` |
| `copy` | `{v: 1, op: 'copy', project, env, name}` | `{ok: true, clearsInSeconds}` or `{ok: false, reason}` (not implemented in the spike; see daemon `copy_to_clipboard` below) |
| `setValue` | `{v: 1, op: 'setValue', project, env, name, mode: 'add' \| 'edit'}` | `{ok: true, response: {type: 'secret', ...metadata}}` or `{ok: false, reason: 'cancelled'}` |

Never accepted from the page: `get`, `export`, `set`/`update_secret`/`import` (they carry values), `setup` and
`passphrase_change`/`protector_*` (passphrases), `shutdown`, and any `auth` or `caller` field (dropped).

### native → JS (`window.__lsPush(msg)` via `callAsyncJavaScript`, queued until React subscribes with `lsBridge.onPush`)

```js
{ type: 'select', project: 'api' }                                   // a second `secrets` resolved to a project
{ type: 'select', create: { name: 'newthing', scope: 'repo:github.com/acme/newthing' } }
{ type: 'state', vault: 'locked' | 'unlocked' | 'missing' }          // proposed: lock / screen lock / setup needed
{ type: 'sessionsChanged' }                                          // proposed: refetch grants_list
{ type: 'revealHidden', name }                                       // the native popover closed
```

### native → daemon (`<home>/agent.sock`, one request per connection, one JSON line each way, unchanged framing)

```json
{"type":"list","v":2,"caller":{"pid":4242,"cwd":"/","repo":null,"command":[],"tty":false,"gui":true,"client":"window"}}
{"type":"resolve","v":2,"caller":{...},"for":{"cwd":"/Users/me/src/api","repo":{...}}}
{"type":"get","v":2,"caller":{...},"purpose":"reveal","project":"api","env":"prod","name":"PSQL_URL"}
{"type":"set","v":2,"caller":{...},"project":"api","env":"prod","name":"NEW_TOKEN","kind":"value","value":"<base64>","auth":{"passphrase":"…"}}
```

Daemon additions this implies (spec decides): `caller.client: 'window'` (for the audit log and for the daemon to
refuse page-irrelevant ops); a `resolve` request (context → project, or the "Create project" suggestion);
`purpose: 'reveal' | 'copy'` on `get` for the audit log; and preferably a `copy_to_clipboard` request so the daemon
runs the helper's `copy` itself and the value never enters the window process at all.

### CLI → window (`<home>/window.sock`, 0600, one JSON line each way)

```json
{"v":1,"type":"show","context":{"cwd":"/Users/me/src/api","repo":{...}|null,"project":"api"|null},"from":{"pid":4243}}
{"type":"ok","pid":4242,"selection":{"project":"api"},"selectedInPage":"api","activation":{"requested":true,"called":false}}
```

`state`, `snapshot` and `quit` exist only behind the spike's `--test-hooks`.

## Risks and open questions

1. **Activation (macOS 14+ cooperative activation)**: whether `open -a` brings the running window forward from
   Terminal, and whether the helper panel gets keyboard focus while the window is active (`yieldActivation` by bundle
   id for an unbundled helper). Unverified until MANUAL M3, M4 and M19 are run. Fallback: move the helper into the
   bundle.
2. **Gatekeeper on quarantined installs**: ad-hoc signatures are rejected for quarantined files (bundle or bare), as
   for the helper today. Fine for npm installs; Developer ID + notarization would be needed for any download path.
3. **macOS 13–15 untested here**: everything ran on 26.6.2. The APIs used are macOS 11+ except `isInspectable` (13.3,
   guarded) and `activate()` (14, guarded); still worth one run of `run.sh` on the oldest supported macOS.
4. **Memory**: about 175 MB footprint while open, mostly WebKit's GPU and WebContent processes. Acceptable for a window
   that quits on close; noted.
5. **AutoFill on the native passphrase field** (MANUAL M15) and **screen capture exclusion** (M17) not guaranteed.
6. **Plaintext in the window process** (reveal, value entry, passphrase): short-lived, not zeroable for `String`s.
   Moving copy into the daemon removes one path.
7. **An agent with Accessibility permission** could drive the window's buttons (System Events). Approvals still need
   Touch ID or the passphrase, but a user write grant created in the window would cover actions the agent clicks.
   Out of scope; worth a line in the threat model.
8. **LaunchServices identity**: `open -a <path>` with two copies sharing a bundle id (dev build and installed package)
   may activate the wrong running copy; dev builds should use a different bundle id. A test home other than the
   default needs `open -n` or the bare executable path (as `run.sh` does). `open` registers the bundle path with
   LaunchServices (`run.sh` unregisters its test copy).
9. **Daemon lifetime while the window is open**: the window must keep the daemon alive (periodic `status`) or be able
   to start it (the CLI would pass node and the agent entry), otherwise an idle-exit leaves the window with
   "agent not running". Spec decides.
10. The spike reads WebKit's private `_webProcessIdentifier` (evidence only; production must not).

## What production needs

**Files** (names indicative):

```
native/window/Sources/{main,App,Menu,WebWindow,SchemeHandler,Bridge,UnixSocket,SingleInstance,NativeViews}.swift
native/window/Info.plist          com.load-secrets.window, "Load Secrets", LSUIElement false, AppIcon, version = package version
native/window/AppIcon.icns        a real icon
native/window/build.sh            like native/helper/build.sh: version check, swiftc -swift-version 6 per arch,
                                  web build, bundle assembly, codesign, install into packages/darwin-<arch>/app/,
                                  write src/native/window-hashes.ts
native/window/test.sh             this spike's non-interactive checks against a fake daemon
src/window-ui/                    the React app (TSX, typechecked by the repo's tsc), bundled by esbuild into
                                  Contents/Resources/web/{index.html,app.js,app.css}
src/native/window.ts              find the bundle, verify its pinned hashes, launch, `show` client
src/cli/commands/open.ts          `secrets` with no arguments
```

**Build:** add `react-dom` (and `@types/react`, `@types/react-dom`) as root devDependencies next to react; esbuild is
already there. `native/window/build.sh` runs the web build, compiles each arch with the Command Line Tools,
assembles `Load Secrets.app` (`Contents/{Info.plist,PkgInfo,MacOS/load-secrets-window,Resources/{AppIcon.icns,web/}}`)
and signs it.

**Signing:** ad hoc like the helper: `codesign --force --sign - --identifier com.load-secrets.window "Load Secrets.app"`
then `codesign --verify --strict --deep`. With `CODESIGN_IDENTITY`, add `--options runtime --timestamp`. WKWebView
should need no extra entitlement under the hardened runtime, because JIT runs in WebKit's own WebContent process.
This is not tested here: the spike is ad-hoc signed without the hardened runtime. The bundle can then be notarized
and stapled.

**npm:** `packages/darwin-arm64` and `packages/darwin-x64` gain `app/Load Secrets.app/**` (one slice each) next to
`bin/load-secrets-helper`; `files` must include `app`. The tarball keeps the signature and the 0755 mode
(`npm.pack-roundtrip`). Pin the bundle the way the helper is pinned: SHA-256 of every file in the bundle (sorted
paths) in `src/native/window-hashes.ts`, checked before each launch; the repo's dev build is exempt.

**CLI launch (`secrets` with no arguments):**

1. Over SSH (`guiSession()` false): say the window needs the Mac's screen and list the CLI commands (v2 §5).
2. Build the context: `cwd` (realpath), `repo` (`detectRepo`), `--project` if given.
3. Connect to `<home>/window.sock` (short timeout). If it answers: send `show`, wait for `ok`, then run
   `/usr/bin/open -a "<package>/app/Load Secrets.app"` to bring it forward. Exit 0.
4. Otherwise make sure the daemon is running (`AgentClient.connect`), verify the bundle hashes, run
   `/usr/bin/open -a "<app>" --args --home <home>` (add `-n` when the home is not the default one), wait up to 5 s for
   `window.sock`, send `show`. Exit 0.

**Window process:** take `window.lock` with `flock(LOCK_EX|LOCK_NB)` (busy: hand the `show` over and exit), unlink a
stale `window.sock` and bind it 0600, load `lsw://app/index.html` with the hardened configuration above, set
activation policy `.regular`, show the window, quit on close. Everything that touches plaintext stays native: reveal
popover, value editor sheet, passphrase sheet, setup sheet.
