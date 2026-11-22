# Phase 1 spike: what could be checked headless (docs/electron-app.md §11, phase 1)

Gathered on 2026-11-21 on an Apple Silicon Mac, macOS 26.6.2, with Electron 45.4.1 (Chrome 156, Node 24.22.3), the
official Node v24.22.3 and @electron/packager 20.3.0. This Mac has **no code-signing identity** (`security
find-identity -v -p codesigning`: 0 valid identities), so everything below is signed ad hoc. Nothing here showed a
window or took focus: Electron ran only through Playwright with hidden windows and activation policy `prohibited`,
or exited at its argv check before any window; `lsappinfo front` was the same before and after every run.

**Verdict: provisional go.** Every check that can run without an identity or a person passed. The checks that decide
the go are the manual ones in (e): with a Developer ID, the app launching with `allow-jit` alone and the helper
attesting it by Team ID; and the focus hand-off and clicks during approval of §7.4.

## (a) Node under the hardened runtime

The official `node-v24.22.3-darwin-arm64.tar.gz` (SHA-256 checked against SHASUMS256.txt and the value pinned in
scripts/build-app.mjs), re-signed `--options runtime --identifier com.load-secrets.node --entitlements
packaging/entitlements/node.plist` as `Contents/Helpers/node` of the packaged app:

- `Contents/Resources/bin/secrets --version` → `0.4.0`, through the launcher, with `NODE_OPTIONS=--require …` set and
  dropped (verify-app.mjs).
- `secrets doctor` with `LOAD_SECRETS_HOME=$(mktemp -d /tmp/lsXXXX)` and `LOAD_SECRETS_HELPER=none` started the agent:
  `ps` shows exactly `…/Load Secrets.app/Contents/Helpers/node …/Load Secrets.app/Contents/Resources/cli/dist/agent/main.js`
  (parent launchd, detached), the command line §5.1 accepts; `codesign -dv <pid>`: `Identifier=com.load-secrets.node`,
  `flags=0x10002(adhoc,runtime)`, entitlements `{"com.apple.security.cs.allow-jit":true}`. `secrets agent stop`
  stopped it; no process was left.
- Without `allow-jit` V8 aborts at start (`Failed to reserve virtual memory for CodeRange`, the orchestrator's check),
  so **`allow-jit` is the one entitlement the arm64 Node needs**. No native module is loaded (Resources/cli is
  JavaScript only), so no `disable-library-validation`.
- **x64 differs.** The official `node-v24.22.3-darwin-x64` re-signed the same way (`allow-jit` only) aborts at start
  under Rosetta (`Fatal error … Check failed: 12 == (*__error())` in `v8::internal::Heap::SetUp`): its V8 does not
  map code with MAP_JIT. With `allow-jit` + `com.apple.security.cs.allow-unsigned-executable-memory` it runs; without
  the hardened runtime it runs. So the x64 bundle signs node with packaging/entitlements/node-x64.plist (both keys),
  verify-app.mjs expects that set for x64, and the x86_64 helper's launcher check allows exactly that set for the
  node (Installation.swift `nodeEntitlements`). Not checked on an Intel Mac (manual, e).
  For reference, the official binaries are signed by the Node.js Foundation (TeamIdentifier HX7739G8FX) with
  allow-jit, allow-unsigned-executable-memory, disable-executable-page-protection, disable-library-validation,
  allow-dyld-environment-variables and get-task-allow: all replaced by our signature.

## (b) Electron under the hardened runtime

A copy of `node_modules/electron/dist/Electron.app` (fuses untouched, so Playwright can drive it), signed ad hoc inside
out with `--options runtime`: every Mach-O inside the four frameworks, the frameworks, the four helper apps and the
app, the helper apps and the app with an entitlements file (script below). A tiny app (hidden BrowserWindow,
`sandbox: true`, a data: page with a canvas, temporary userData) driven through `_electron.launch`.

1. **Ad hoc + hardened runtime cannot start at all**: `dyld: Library not loaded: @rpath/Electron Framework.framework/…
   not valid for use in process: mapping process and mapped file (non-platform) have different Team IDs`. Library
   validation (part of the hardened runtime) needs the process and its framework to carry the same Team ID; ad hoc
   code has none. A Developer ID signature gives every binary the same Team ID, so the release is not affected, but:
   - **scripts/build-app.mjs signs Electron's code without the hardened runtime when ad hoc** (node and the helper
     keep it; verify-app.mjs expects exactly that), so a local ad hoc build starts;
   - the dev app (§8.2) signed ad hoc keeps the hardened runtime instead, with
     `packaging/entitlements/app-dev-adhoc.plist` (`allow-jit` and `disable-library-validation`, the stand-in of
     step 2): the dev helper's ad hoc fallback requires CS_RUNTIME, and the runtime still blocks DYLD_* injection and
     debugger attach. Only the dev app drops library validation; no build we ship does.
2. To answer the entitlement question anyway, the spike copy only (never a build we ship) added
   `com.apple.security.cs.disable-library-validation` in place of the matching Team ID:
   - with `allow-jit` (+ that stand-in): launch in 0.4-1.6 s, the page rendered (`#p` text, a canvas pixel read back
     red), a 2e8-iteration loop in the renderer in ~630 ms and in the main process in ~790 ms (JIT), WebAssembly
     present; `app.getAppMetrics()`: Browser, GPU (sandboxed), Utility (sandboxed), Tab (sandboxed), all still alive
     after 3 s, no `child-process-gone` / `render-process-gone`. Working sets: Browser 140 MB, GPU 73 MB, Utility
     42 MB, renderer 91 MB (~350 MB for a trivial hidden page);
   - without `allow-jit` (the stand-in only): the main process aborts (`Fatal process out of memory: Failed to reserve
     virtual memory for CodeRange`) and Playwright reports `Process failed to launch!`.

   So **`allow-jit` is required and sufficient for the main executable and for every helper app that ran (GPU,
   Utility, Renderer)**; no helper app needed another entitlement. packaging/entitlements/app.plist stays
   `allow-jit` only. The x64 Electron (the packager's electron-v45.4.1-darwin-x64.zip), signed the same way and run
   under Rosetta, behaved the same with `allow-jit` (+ the stand-in): page rendered, Browser 136 MB, GPU 57 MB,
   Utility 24 MB, renderer 85 MB, all alive, frontmost app unchanged; Electron's V8 maps code with MAP_JIT, unlike
   Node's x64 build. Confirming it without the stand-in needs a Developer ID (e, step 1).

```sh
# sign.sh APP ENTITLEMENTS: ad hoc, hardened runtime, inside out (the spike copy only)
s() { codesign --force --sign - --options runtime "$@"; }
for fw in "$APP"/Contents/Frameworks/*.framework; do
  name="$(basename "$fw" .framework)"
  find "$fw/Versions/A" -type f ! -path "*/Versions/A/$name" | while read -r f; do
    case "$(head -c 4 "$f" | xxd -p)" in cffaedfe|cafebabe) s "$f" ;; esac
  done
  s "$fw"
done
for h in "$APP"/Contents/Frameworks/*.app; do s --entitlements "$ENT" "$h"; done
s --entitlements "$ENT" "$APP"
```

```js
// app/main.js: hidden only
const { app, BrowserWindow } = require('electron')
app.setActivationPolicy('prohibited')
app.setPath('userData', process.env.SPIKE_USER_DATA)
app.on('window-all-closed', () => {})
app.whenReady().then(() => {
  new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } })
    .loadURL('data:text/html,<p id="p">rendered</p><canvas id="c" width="64" height="64"></canvas>')
})
// driver: _electron.launch({ executablePath: '<copy>/Contents/MacOS/Electron', args: [appDir], env: {...} }),
// firstWindow(), page.evaluate(loop + canvas), electronApp.evaluate(({ app }) => app.getAppMetrics()), close().
```

## (c) The static validation of §5.2

`SecStaticCodeCheckValidity` on the ad hoc packaged app (376 MB, 935 files), 7 runs each, warm file cache:

| flags | first | median | max |
|---|---|---|---|
| `kSecCSStrictValidate` (every sealed resource; nested code by its recorded identity) | 22.7 ms | 13.1 ms | 22.7 ms |
| `kSecCSStrictValidate \| kSecCSCheckNestedCode` | 832 ms | 855 ms | 951 ms |
| `kSecCSStrictValidate \| kSecCSDoNotValidateResources` (main executable only) | 1.1 ms | 0.8 ms | 1.1 ms |

The full strict validation is within the 50 ms bound, so **it is kept per request** (Installation.swift
`CodeSigning.staticFlags = kSecCSStrictValidate`): by the window attestation, on top of asar integrity, and by the
release launcher check, for BUNDLE on disk (which covers Resources/cli, the agent's code); deep validation of nested
code is not done per request.

## (d) The ad hoc release builds

`node scripts/build-app.mjs --allow-ad-hoc --arch both` (about 50 s per arch with the caches warm; `--allow-ad-hoc`
lets an uncommitted tree through, recorded as dirty) →
`.tmp-dist/app-release/{arm64,x64}/` (`Load Secrets.app`, the zip, the UDZO dmg), then `scripts/verify-app.mjs` on
each (the x64 node and app run under Rosetta): all checks pass (codesign --verify --strict
--deep; the 17 Mach-O with their identifiers and entitlements, the activation addon rebuilt for the arch included;
the six fuses of §7.2; the Info.plist keys, without Electron's `NSAllowsArbitraryLoads` and privacy usage strings,
which the build removes, and with LSEnvironment `MallocNanoZone=0`, `NODE_DISABLE_COMPILE_CACHE=1`;
ElectronAsarIntegrity equal to the asar header's hash; app.asar holding exactly the app's files; the layout of §3; the
launcher; no native module in the CLI; one TEAM, null, for the bundled helper (`debug-trust`), the app and the CLI;
the bundled helper the release flavour (`build.sh --release`, no dev layout) deriving this bundle from its path; the
bundled node and `secrets --version`; the app inside the dmg, attached `-nobrowse -readonly -noautoopen`, and inside
the zip passing the strict deep validation with the app's CDHash; each archive's top level exactly `Load Secrets.app`,
a real directory, plus the dmg's `Applications` link: codesign and the CDHash follow a `Load Secrets.app` link to the
build machine's copy, so an archive holding only a link passed before). Also:

- **The source**: build-app builds from a staged copy outside the repository: the files git sees under the build's
  paths (never an ignored file, such as a stray `SigningTeam.swift` or a build output), with node_modules from `npm ci
  --ignore-scripts` (lockfile integrity, no install script; about 2 s with npm's cache warm), and imports
  build-app-code.mjs, verify-app.mjs and @electron/packager, fuses and notarize from there. A tree that differs from
  HEAD under native/, src/, packaging/, scripts/, package.json, package-lock.json, tsconfig.json or tailwind.config.js
  is refused without `--allow-dirty` (`--allow-ad-hoc` implies it); a clean tree's copy is checked blob by blob against
  HEAD. `.tmp-dist/app-release/<arch>/build-info.json` records the commit, the dirty flag and the changed paths, the
  lockfile's SHA-256, the signer, the app's CDHash and the archives' SHA-256. The staged app code was byte-identical
  to a build from the repository's own node_modules on this Mac.

- `verify-app.mjs --run-as-node`, both arches: `ELECTRON_RUN_AS_NODE=1 "…/MacOS/Load Secrets" -e 'console.log(1)'
  --refused-switch` exits 64 without printing `1` (RunAsNode off; the release argv check refuses `-e` before any
  window). The first x64 run under Rosetta took over 15 s (translation), hence verify-app's 60 s bound.
- Asar integrity at run time, on a copy (`--refused-switch` as the only argument): a flipped byte in main.mjs →
  `ASAR Integrity Violation: got a hash mismatch`, exit 1; the archive rewritten consistently → `FATAL … Integrity
  check failed for asar archive entry '<header>'`; and Info.plist's hash then edited to match → `FATAL … Failed to get
  integrity for validatable asar archive` (the digest packager embeds in Electron Framework). Each before main runs.
- **The dmg**: made with `hdiutil makehybrid -hfs`, every file in it carried `com.apple.FinderInfo` (`00…00 FF FF FF
  FF 00…`) and the app failed `codesign --verify --strict --deep` (`resource fork, Finder information, or similar
  detritus not allowed`), also once copied out. `hdiutil create -srcfolder … -fs HFS+ -format UDZO` leaves none, and
  the app inside passes; verify-app checks it on every build.
- **NODE_COMPILE_CACHE** (the adversarial review): Electron 45's main process honours it (a test build launched
  offscreen through Playwright with it set wrote cache entries, one of main.mjs's size), so a crafted entry runs other
  bytecode in the genuine, signed app; asar integrity checks only the source. With `NODE_DISABLE_COMPILE_CACHE=1` also
  set, the same launch wrote no entry. Hence the helper attests no app with a `NODE_*` (but that one), `ELECTRON_*` or
  `DYLD_*` variable in its environment, and the Info.plist's LSEnvironment sets `NODE_DISABLE_COMPILE_CACHE=1` for
  every LaunchServices launch. The bundled node's agent is held to an allow-list of the names it is started with
  (EnvironmentRules.swift). The environment is read to the end of the procargs area: an empty envp string hid
  everything after it from the earlier reading (NODE_OPTIONS included), while getenv still finds it.

## (e) What cannot be checked here, and how to check it

All in scripts/manual-test.sh (parts 9 and 10) and native/helper/MANUAL-v2.md (F):

1. **Developer ID signing and Team ID trust.** `LOAD_SECRETS_NOTARY_PROFILE=NAME node scripts/build-app.mjs --identity
   "Developer ID Application: … (TEAM)"` from a committed tree (or with `--allow-dirty`); build-app logs TEAM; the app starts (with `allow-jit` alone, no
   library-validation exception); `node scripts/verify-app.mjs "$APP" --run-as-node` passes including spctl, stapler,
   spctl on the dmg and the bundle's static validation (and its failure for a changed copy);
   `printf '{}' | "$APP/Contents/Helpers/load-secrets-helper" debug-trust` names TEAM.
2. **The helper attests the app by Team ID** and never with a switch or NODE_COMPILE_CACHE: `node
   scripts/verify-app.mjs "$APP" --live`.
3. **The release launcher check**: `"$APP/Contents/Resources/bin/secrets" setup` on a throwaway home shows the panels;
   an agent started on another node, with NODE_COMPILE_CACHE, or from a changed copy of the bundle gets none
   (MANUAL-v2 F2-F4c).
4. **Notarization and Gatekeeper**: the dmg downloaded (quarantined) on a clean Mac opens with one Gatekeeper dialog;
   `spctl --assess -vv` says `source=Notarized Developer ID`.
5. **§7.4 focus hand-off and clicks during approval, secure input in the passphrase sheet, the Touch ID panel over the
   window**: manual-test.sh part 10.
6. **Updates** (Squirrel.Mac, feed still open, §12.1): manual-test.sh part 9, last step.
7. **Install `secrets` Command…**: manual-test.sh part 9.
8. **x64 on an Intel Mac**: the x64 build's `Contents/Resources/bin/secrets --version`, an agent start, and the app's
   launch; this Mac checked x64 only under Rosetta.
