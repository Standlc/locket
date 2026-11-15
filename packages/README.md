# Native packages

`@load-secrets/darwin-arm64` and `@load-secrets/darwin-x64` each carry one arch slice of
the two native parts of load-secrets, and nothing else:

- `bin/load-secrets-helper`: the ad-hoc-signed helper (Secure Enclave, the Touch ID
  approval and token panels, lock notifications, kernel peer identity, session-root exit
  watches; helper protocol 2). Built by `native/helper/build.sh`.
- `app/Load Secrets.app`: the ad-hoc-signed window (`com.load-secrets.window`), a minimal
  bundle whose UI is the React page built by `scripts/build-window.mjs` into
  `Contents/Resources/web/`. Built by `native/window/build.sh`.

They are meant to become `optionalDependencies` of `load-secrets`: npm installs only the
one whose `os` / `cpu` match.

How `load-secrets` finds them (ARCHITECTURE.md §12 and §15.1): only explicit, realpath'd
locations, never Node's module resolution (`NODE_PATH`, `~/.node_modules` play no part)
and never a variable naming a path. The helper (`findHelper` in `src/native/helper.ts`):

1. `<load-secrets>/node_modules/@load-secrets/darwin-<arch>/bin/load-secrets-helper`;
2. the hoisted sibling, when `load-secrets` itself sits in a `node_modules` folder:
   `…/node_modules/@load-secrets/darwin-<arch>/bin/load-secrets-helper`;
3. the dev build `<checkout>/native/helper/bin/load-secrets-helper`, only while its real
   path is inside that checkout.

The window (`findWindow` in `src/window/launch.ts`), in the same order:

1. `<load-secrets>/node_modules/@load-secrets/darwin-<arch>/app/Load Secrets.app`;
2. the hoisted sibling `…/node_modules/@load-secrets/darwin-<arch>/app/Load Secrets.app`;
3. the dev build `<checkout>/native/window/bin/Load Secrets.app` (bundle id
   `com.load-secrets.window.dev`, so LaunchServices never confuses it with an installed
   copy), only while its real path is inside that checkout.

A package binary is used only when its SHA-256 equals the hash that
`native/helper/build.sh` recorded for its arch in `src/native/helper-hashes.ts`, and
`Helper` checks it again before every spawn. A package bundle is used only when its file
set and the SHA-256 of every file equal what `native/window/build.sh` recorded for its
arch in `src/native/window-hashes.ts` (keyed by bundle-relative path), checked again before
each launch. Both hashes files are generated, committed and compiled into `dist/`; a
planted or stale binary or bundle is skipped. The dev builds are exempt.
`LOAD_SECRETS_HELPER=none` disables the helper and the window altogether.

`bin/` and `app/` are build output (gitignored). Publishing, from a Mac, under the
`@load-secrets` npm scope (create the scope / organisation first and log in with an
account that may publish to it):

1. Keep one version everywhere: `native/helper/Sources/Protocol.swift`
   (`HelperInfo.version`), `native/helper/Info.plist`, `native/window/Info.plist`, both
   `package.json` here, and the root `package.json`. Each `build.sh` refuses to build on a
   mismatch.
2. `bash native/window/build.sh`, then `bash native/helper/build.sh` (the helper embeds the signed window pins).
   Run `bash native/helper/test.sh` and `bash native/window/test.sh --no-build`. The builds rewrite
   `src/native/helper-hashes.ts` and `src/native/window-hashes.ts` for
   `packages/darwin-*/bin/` and `packages/darwin-*/app/`.
3. Check each payload: `file packages/darwin-*/bin/load-secrets-helper` and
   `file "packages/darwin-*/app/Load Secrets.app/Contents/MacOS/load-secrets-window"` (one
   arch each), `codesign -dv` on both (`Signature=adhoc`),
   `codesign --verify --strict --deep "packages/darwin-*/app/Load Secrets.app"`,
   `shasum -a 256 packages/darwin-*/bin/load-secrets-helper` equals the two hashes in
   `src/native/helper-hashes.ts`, and `npm pack --dry-run` in each package directory lists
   `bin/load-secrets-helper` and every file of `app/Load Secrets.app` (npm keeps the
   executable bit).
4. Commit both TypeScript hashes files and generated `native/window/Sources/WebPins.swift` and
   `native/helper/Sources/WindowPins.swift` exactly as the build scripts wrote them. Do
   not rebuild between this step and publishing: a rebuilt file that differs by one byte
   would no longer match, and `load-secrets` would skip it (the builds are reproducible
   with the same toolchain, but check the hashes rather than assume it).
5. `npm run build` at the root, so `dist/native/*-hashes.js` carry the same hashes.
6. `npm publish --access public` in `packages/darwin-arm64` and `packages/darwin-x64`
   (scoped packages are private by default).
7. Only then add them to the root `package.json`, pinned to the same version:
   `"optionalDependencies": { "@load-secrets/darwin-arm64": "0.4.0", "@load-secrets/darwin-x64": "0.4.0" }`,
   and publish `load-secrets`. Listing them before they exist on the registry breaks
   `npm install` for contributors.
8. Check an install from the registry in a throwaway prefix and home:
   `P=$(mktemp -d) && npm install -g --prefix "$P" load-secrets && LOAD_SECRETS_HOME=$(mktemp -d /tmp/lsXXXX) "$P/bin/secrets" doctor`
   shows `✓ helper …/node_modules/@load-secrets/darwin-<arch>/bin/load-secrets-helper 0.4.0, protocol 2`
   and the window bundle under `…/app/Load Secrets.app`.

npm does not set the quarantine attribute, so Gatekeeper does not assess these
binaries; the ad-hoc signature is what lets them run on Apple Silicon. A tarball
downloaded with a browser is quarantined and Gatekeeper rejects the ad-hoc bundle;
install through npm. A new build has a new ad-hoc code identity: users may have to run
`secrets enroll-touch-id` after an upgrade if their Secure Enclave key no longer opens
(the manual script checks this).
