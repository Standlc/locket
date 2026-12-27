# Native packages

These packages belong to the earlier npm distribution design. For Locket.app and its bundled CLI, use
the [current installation instructions](../README.md#install).


`@locket/darwin-arm64` and `@locket/darwin-x64` each carry one arch slice of
the two native parts of locket, and nothing else:

- `bin/locket-helper`: the ad-hoc-signed helper (Secure Enclave, the Touch ID
  approval and token panels, lock notifications, kernel peer identity, session-root exit
  watches; helper protocol 2). Built by `native/helper/build.sh`.
- `app/Locket.app`: the ad-hoc-signed window (`com.locket.window`), a minimal
  bundle whose UI is the React page built by `scripts/build-window.mjs` into
  `Contents/Resources/web/`. Built by `native/window/build.sh`.

They are meant to become `optionalDependencies` of `locket`: npm installs only the
one whose `os` / `cpu` match.

How `locket` finds them (ARCHITECTURE.md §12 and §15.1): only explicit, realpath'd
locations, never Node's module resolution (`NODE_PATH`, `~/.node_modules` play no part)
and never a variable naming a path. The helper (`findHelper` in `src/native/helper.ts`):

1. `<locket>/node_modules/@locket/darwin-<arch>/bin/locket-helper`;
2. the hoisted sibling, when `locket` itself sits in a `node_modules` folder:
   `…/node_modules/@locket/darwin-<arch>/bin/locket-helper`;
3. the dev build `<checkout>/native/helper/bin/locket-helper`, only while its real
   path is inside that checkout.

The window (`findWindow` in `src/window/launch.ts`), in the same order:

1. `<locket>/node_modules/@locket/darwin-<arch>/app/Locket.app`;
2. the hoisted sibling `…/node_modules/@locket/darwin-<arch>/app/Locket.app`;
3. the dev build `<checkout>/native/window/bin/Locket.app` (bundle id
   `com.locket.window.dev`, so LaunchServices never confuses it with an installed
   copy), only while its real path is inside that checkout.

A package binary is used only when its SHA-256 equals the hash that
`native/helper/build.sh` recorded for its arch in `src/native/helper-hashes.ts`, and
`Helper` checks it again before every spawn. A package bundle is used only when its file
set and the SHA-256 of every file equal what `native/window/build.sh` recorded for its
arch in `src/native/window-hashes.ts` (keyed by bundle-relative path), checked again before
each launch. Both hashes files are generated, committed and compiled into `dist/`; a
planted or stale binary or bundle is skipped. The dev builds are exempt.
`LOCKET_HELPER=none` disables the helper and the window altogether.

`bin/` and `app/` are build output (gitignored). Publishing, from a Mac, under the
`@locket` npm scope (create the scope / organisation first and log in with an
account that may publish to it):

1. Keep one version everywhere: `native/helper/Sources/Protocol.swift`
   (`HelperInfo.version`), `native/helper/Info.plist`, `native/window/Sources/Options.swift`
   (`HostInfo.version`), `native/window/Info.plist`, both `package.json` here, and the root
   `package.json`. Each `build.sh` refuses to build on a mismatch.
2. `bash native/window/build.sh`, then `bash native/helper/build.sh` (the helper embeds the signed window pins).
   Run `bash native/helper/test.sh` and `bash native/window/test.sh --no-build`. The builds rewrite
   `src/native/helper-hashes.ts` and `src/native/window-hashes.ts` for
   `packages/darwin-*/bin/` and `packages/darwin-*/app/`.
3. Check each payload: `file packages/darwin-*/bin/locket-helper` and
   `file "packages/darwin-*/app/Locket.app/Contents/MacOS/locket-window"` (one
   arch each), `codesign -dv` on both (`Signature=adhoc`),
   `codesign --verify --strict --deep "packages/darwin-*/app/Locket.app"`,
   `shasum -a 256 packages/darwin-*/bin/locket-helper` equals the two hashes in
   `src/native/helper-hashes.ts`, and `npm pack --dry-run` in each package directory lists
   `bin/locket-helper` and every file of `app/Locket.app` (npm keeps the
   executable bit).
4. Commit both TypeScript hashes files and generated `native/window/Sources/WebPins.swift` and
   `native/helper/Sources/WindowPins.swift` exactly as the build scripts wrote them. Do
   not rebuild between this step and publishing: a rebuilt file that differs by one byte
   would no longer match, and `locket` would skip it (the builds are reproducible
   with the same toolchain, but check the hashes rather than assume it).
5. `npm run build` at the root, so `dist/native/*-hashes.js` carry the same hashes.
6. `npm publish --access public` in `packages/darwin-arm64` and `packages/darwin-x64`
   (scoped packages are private by default).
7. Only then add them to the root `package.json`, pinned to the same version:
   `"optionalDependencies": { "@locket/darwin-arm64": "0.5.1", "@locket/darwin-x64": "0.5.1" }`,
   and publish `locket`. Listing them before they exist on the registry breaks
   `npm install` for contributors.
8. Check an install from the registry in a throwaway prefix and home:
   `P=$(mktemp -d) && npm install -g --prefix "$P" locket && LOCKET_HOME=$(mktemp -d /tmp/lsXXXX) "$P/bin/locket" doctor`
   shows `✓ helper …/node_modules/@locket/darwin-<arch>/bin/locket-helper 0.5.1, protocol 2`
   and the window bundle under `…/app/Locket.app`.

npm does not set the quarantine attribute, so Gatekeeper does not assess these
binaries; the ad-hoc signature is what lets them run on Apple Silicon. A tarball
downloaded with a browser is quarantined and Gatekeeper rejects the ad-hoc bundle;
install through npm. A new build has a new ad-hoc code identity: users may have to run
`locket enroll-touch-id` after an upgrade if their Secure Enclave key no longer opens
(the manual script checks this).
