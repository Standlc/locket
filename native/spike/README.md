# load-secrets native spike (SPEC.md section 15)

A plain Swift command-line binary, no app bundle, built with `swiftc` from the
Command Line Tools only (no Xcode), ad-hoc signed. It answers, for an
ad-hoc-signed non-bundled CLI running from a process **without a TTY**:

- (a) can it create and use a Secure Enclave key with user-presence access
  control, keeping the key blob in a file we own?
- (b) can it write/read a data-protection keychain item with the same access
  control?
- (c) can it receive screen-lock and sleep notifications?
- (d) can it query LocalAuthentication availability?

Everything observed below was run on macOS 26.6.2 (25G83), Apple Silicon,
Swift 6.3.3, from a shell with **no TTY** (`tty` -> `not a tty`) inside the
Aqua GUI session (`launchctl managername` -> `Aqua`), i.e. the same situation
as a launchd user agent. Zero codesigning identities were available, so every
result is for `codesign -s -` (ad-hoc).

## Build

```sh
cd native/spike
./build.sh                       # swiftc -O ... -o bin/spike; codesign -s - ; codesign -dv
```

Options (env vars):

| var | effect |
|---|---|
| `CODESIGN_IDENTITY` | signing identity, default `-` (ad-hoc). Adds `--timestamp` when not ad-hoc. |
| `ENTITLEMENTS` | path to an entitlements plist to embed. See `entitlements.plist`. |
| `HARDENED_RUNTIME=1` | add `--options runtime` (required for notarization). |

Developer ID attempt, once a certificate exists (replace `TEAMID_PLACEHOLDER`
in `entitlements.plist` with the real 10-character Team ID first):

```sh
CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
ENTITLEMENTS=entitlements.plist ./build.sh
```

`bin/` is gitignored; the key blob and ciphertext produced below live there.

## Subcommands

| subcommand | what it does | prompts? |
|---|---|---|
| `info` | pid, executable, isatty for fds 0/1/2, SE availability, our own code signature (identifier, team id, flags, entitlements) via `SecCodeCopySigningInformation` | no |
| `se-available` | `SecureEnclave.isAvailable` | no |
| `la-available` | `LAContext.canEvaluatePolicy` for `.deviceOwnerAuthentication` and `.deviceOwnerAuthenticationWithBiometrics`, plus `biometryType` | no |
| `se-create <blob> [--presence]` | creates `SecureEnclave.P256.KeyAgreement.PrivateKey`; with `--presence` the access control is `SecAccessControlCreateWithFlags(kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .userPresence])`; writes `dataRepresentation` to `<blob>` mode 0600; prints the public key (X9.63, base64) | no |
| `se-wrap <blob> <out>` | reloads the blob (fresh process), ECIES-encrypts the fixed string `vault-key-test-32-bytes-xxxxxxxx` to the SE public key: ephemeral P-256 ECDH + HKDF-SHA256 + AES-256-GCM (CryptoKit). File layout: 65 B ephemeral pub, 12 B nonce, ciphertext, 16 B tag | no (public key only) |
| `se-unwrap <blob> <ct>` | reloads the blob with an `LAContext` whose `localizedReason` is "load-secrets wants to unlock the vault", does the key agreement with the SE private key, decrypts, prints the string | **YES**: system Touch ID / password sheet |
| `ecies-selftest` | exactly the same ECIES encrypt/decrypt code with a software P-256 key, plus a tamper check. Isolates framing/KDF bugs from SE/auth problems | no |
| `kc-write <account>` | `SecItemAdd` of a generic password, service `load-secrets-spike`, `kSecUseDataProtectionKeychain=true`, `kSecAttrAccessControl` = `.userPresence` on `WhenUnlockedThisDeviceOnly`; prints OSStatus + text | no |
| `kc-write-plain <account>` | same item without access control (just `kSecAttrAccessible`), to separate "entitlement missing" from "access control not allowed" | no |
| `kc-read <account>` | `SecItemCopyMatching` with `kSecReturnData` and an `LAContext` (`localizedReason` set) | **YES** if the ACL item exists |
| `kc-delete <account>` | `SecItemDelete`, with `LAContext.interactionNotAllowed = true` so it can never pop a sheet (would report -25308 instead) | no |
| `notify <seconds> [--self-test]` | subscribes to three channels and prints every event for N seconds, then exits 0: (1) `DistributedNotificationCenter`: `com.apple.screenIsLocked`, `com.apple.screenIsUnlocked`, `com.apple.screensaver.didstart/didstop`, `com.apple.sessionDidMoveOff/OnConsole`; (2) `NSWorkspace.shared.notificationCenter`: willSleep, didWake, screensDidSleep, screensDidWake, sessionDidResignActive, sessionDidBecomeActive, willPowerOff; (3) IOKit `IORegisterForSystemPower` (CanSystemSleep / SystemWillSleep are acknowledged immediately with `IOAllowPowerChange`). `--self-test` spawns a second `spike notify-post` process after 0.5 s to prove distributed delivery end to end | no |
| `notify-post <name>` | posts a distributed notification (used by `--self-test`) | no |

Exit codes: 0 ok, 1 the operation failed (message on stdout/stderr includes
the raw OSStatus / CryptoKit / LAError code), 2 usage.

## Observed results (ad-hoc signature, no TTY, GUI session)

Steps marked "run" were executed by the agent that wrote this spike on
2026-11-07; steps marked "NOT RUN" are interactive and left for you (below).

| # | step | command | result | OSStatus / code |
|---|---|---|---|---|
| 0 | build | `./build.sh` | ok. `Format=Mach-O thin (arm64)`, `flags=0x2(adhoc)`, `Signature=adhoc`, `TeamIdentifier=not set`, `valid on disk`, `satisfies its Designated Requirement` | - |
| 1 | process info | `spike info` | `isatty stdin=false stdout=false stderr=false`, `SecureEnclave.isAvailable: true`, `codesign flags: 0x2 adhoc=true`, `entitlements: (none)`, `SecStaticCodeCheckValidity -> 0` | 0 |
| 2 | SE availability | `spike se-available` | `SecureEnclave.isAvailable = true` | - |
| 3 | LA availability | `spike la-available` | `canEvaluatePolicy(.deviceOwnerAuthentication) = true biometryType=touchID`; `canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics) = true biometryType=touchID`. Unified log shows coreauthd evaluating for the pid, no UI | - |
| 4 | SE create, user presence | `spike se-create bin/se-presence.blob --presence` | **ok**. 427-byte blob written mode 0600 (`-rw-------`). Public key `BOxLjb64UVKC...` | 0 |
| 4b | SE create, no presence | not needed (4 succeeded) | - | - |
| 5 | SE wrap (fresh process reloads blob) | `spike se-wrap bin/se-presence.blob bin/se-presence.ct` | **ok**. Reloaded blob yields the same public key as step 4; wrote 125 bytes (65 eph pub + 12 nonce + 32 ct + 16 tag), mode 0600 | 0 |
| 6 | ECIES software self-test | `spike ecies-selftest` | ok: round trip decrypts to expected plaintext; tampered byte rejected with `CryptoKitError.authenticationFailure` | 0 |
| 7 | keychain write, plain | `spike kc-write-plain spike-plain` | **fail** `SecItemAdd -> OSStatus -34018 (A required entitlement isn't present.)` | -34018 errSecMissingEntitlement |
| 8 | keychain write, `.userPresence` ACL | `spike kc-write spike-acl` | **fail**, identical | -34018 errSecMissingEntitlement |
| 9 | keychain delete | `spike kc-delete spike-plain` / `spike-acl` | `SecItemDelete -> -34018` (same gate, nothing to delete anyway) | -34018 |
| 10 | notifications | `spike notify 3 --self-test` | `IORegisterForSystemPower ok (rootPort=...)`; 6 distributed + 7 NSWorkspace observers registered; child process posted `com.load-secrets.spike.selftest` and it was received by the listener ~10 ms later; exited 0 after 3.02 s | 0 |
| 11 | extra: ad-hoc + `entitlements.plist` (application-identifier + keychain-access-groups, placeholder team id) | `codesign -s - --entitlements entitlements.plist` on a copy, then `info` / `kc-write-plain` | **process killed before main()**: exit 137 (SIGKILL). Kernel/amfid log: `Adhoc signed app with restricted entitlements detected`, `AppleMobileFileIntegrityError Code=-424 "The file is adhoc signed but contains restricted entitlements"`, `ASP: Security policy would not allow process` | SIGKILL |
| 12 | extra: ad-hoc + only `com.apple.security.application-groups` | same, copy signed with just that entitlement | process **runs** (AMFI does not treat app-groups as restricted) but `SecItemAdd -> -34018` anyway. secd log: `Entitlement com.apple.security.application-groups=(...) is ignored because of invalid application signature or incorrect provisioning profile` | -34018 |
| 13 | SE unwrap (private key use, auth sheet) | `spike se-unwrap ...` | **NOT RUN (interactive)** | ? |
| 14 | keychain read | `spike kc-read ...` | **NOT RUN (interactive)**; with ad-hoc signing it will return -34018 like the write | ? |

Exact text of the keychain failure as logged by `secd` for our pid:

```
spike[2957]/1#-1 LF=0 delete Error Domain=NSOSStatusErrorDomain Code=-34018
"Client has neither com.apple.application-identifier nor
 com.apple.security.application-groups nor keychain-access-groups entitlements"
```

**Dialogs during the non-interactive steps:** none expected and none found in
the unified log (no SecurityAgent / coreauthd UI operations around our pids;
`la-available` shows only non-interactive policy evaluation). The agent that
ran these could not see the screen, so please confirm nothing popped up at
~15:19 to 15:21 on 2026-11-07. If something did, say which step, since that
would mean `se-create` or `se-wrap` is not silent.

## What this means so far

- **(a) Secure Enclave, blob in our file:** creation with `.userPresence` and
  the whole public-key side work ad-hoc, without a TTY, no entitlements, no
  bundle. The only unknown is step 13: whether *using* the private key from
  this binary shows the system sheet and succeeds. Nothing in the logs
  suggests it will not; CryptoKit non-permanent SE keys do not touch the
  keychain, which is the thing gated by -34018.
- **(b) Data-protection keychain:** closed for ad-hoc signing, and the reason
  is the signature chain, not the access control (plain write fails the same
  way). Adding the entitlements ad-hoc either gets the process killed
  (restricted entitlements) or gets them ignored (app groups). This path needs
  a Developer ID (or App Store) signature with `com.apple.application-identifier`
  and/or `keychain-access-groups`, i.e. an Apple Developer account.
- **(c) Lock/sleep notifications:** the plumbing works from a non-app process
  with a plain `RunLoop.main.run`: IOKit registration succeeds and distributed
  notifications are delivered. Real lock/sleep events were not triggered by the
  agent (that would have locked your screen); see below.
- **(d) LocalAuthentication:** fully queryable, Touch ID present.

## Run these yourself (interactive steps)

All commands from `native/spike/`. Build first with `./build.sh` if `bin/spike`
is missing; the blob and ciphertext in `bin/` were produced by the final
binary and are valid.

### 1. Secure Enclave unwrap: the decisive test

```sh
./bin/spike se-unwrap bin/se-presence.blob bin/se-presence.ct
```

Expected if it works: a system authentication sheet titled with
"load-secrets wants to unlock the vault", offering Touch ID; then
`decrypted: vault-key-test-32-bytes-xxxxxxxx` and `ok: matches expected plaintext`,
exit 0. To check the password fallback, when the sheet appears either click
"Use Password..." or close the lid with an external display attached; the
sheet should switch to the login password.

Then repeat it **without a TTY**, which is how the agent/helper will run:

```sh
nohup ./bin/spike se-unwrap bin/se-presence.blob bin/se-presence.ct \
  </dev/null >/tmp/spike-unwrap.log 2>&1 &
sleep 15; cat /tmp/spike-unwrap.log
```

or from launchd (closest to the real helper):

```sh
cat > ~/Library/LaunchAgents/com.load-secrets.spike-test.plist <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.load-secrets.spike-test</string>
  <key>ProgramArguments</key><array>
    <string>$PWD/bin/spike</string><string>se-unwrap</string>
    <string>$PWD/bin/se-presence.blob</string><string>$PWD/bin/se-presence.ct</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>StandardOutPath</key><string>/tmp/spike-launchd.log</string>
  <key>StandardErrorPath</key><string>/tmp/spike-launchd.log</string>
</dict></plist>
PLIST
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.load-secrets.spike-test.plist
sleep 20; cat /tmp/spike-launchd.log
launchctl bootout gui/$(id -u)/com.load-secrets.spike-test
rm ~/Library/LaunchAgents/com.load-secrets.spike-test.plist
```

Possible outcomes and what they mean for SPEC.md section 7:

| outcome | meaning |
|---|---|
| sheet appears, Touch ID works, password fallback works, from both the terminal and nohup/launchd | **SE path works ad-hoc.** v1 protector is `se` with the key blob stored in the vault header (our own file). No Apple Developer account needed for v1. |
| sheet appears from the terminal but not from nohup/launchd (error such as `-25308 errSecInteractionNotAllowed` or `LAError -1004 notInteractive`) | SE works but the helper must run in a context that can show UI. Design implication: the helper is launched by the agent inside the GUI session (as spec 8.2 already says); check `launchctl managername` in that context. |
| `-34018 errSecMissingEntitlement` or `-50`/`errSecParam` from the key agreement | private-key use needs entitlements/Developer ID even though creation did not. Fall through to the keychain test with a Developer ID signature; until then passphrase-only. |
| no sheet at all, decrypt succeeds | `.userPresence` is not being enforced for this binary. Do **not** ship that as a protector; investigate before relying on it. |

### 2. Keychain read (only meaningful after Developer ID signing)

With the current ad-hoc build this returns -34018, same as the write. Once you
have a Developer ID certificate, put the Team ID into `entitlements.plist`,
rebuild with `CODESIGN_IDENTITY=... ENTITLEMENTS=entitlements.plist ./build.sh`,
then:

```sh
./bin/spike info                      # should now show team id + entitlements
./bin/spike kc-write-plain spike-plain
./bin/spike kc-write spike-acl
./bin/spike kc-read spike-plain       # no sheet expected
./bin/spike kc-read spike-acl         # sheet expected
./bin/spike kc-delete spike-plain; ./bin/spike kc-delete spike-acl
```

| outcome | meaning |
|---|---|
| writes return 0, `kc-read spike-acl` shows the sheet and prints the value | keychain path works **with Developer ID**. Only worth adopting if the SE test above failed; otherwise the SE blob-in-file design avoids the Apple account dependency. |
| still -34018 | entitlements not applied/accepted; check `codesign -d --entitlements -` and that the identity is Developer ID *Application*, not Installer. |

### 3. Lock / sleep notifications

```sh
./bin/spike notify 60
```

then within 60 s lock the screen (Ctrl-Cmd-Q), unlock it, and if convenient
close the lid for a few seconds. Expect lines like
`DISTRIBUTED  com.apple.screenIsLocked`, `DISTRIBUTED  com.apple.screenIsUnlocked`,
`IOKIT  kIOMessageSystemWillSleep`, `IOKIT  kIOMessageSystemHasPoweredOn` and
possibly `NSWORKSPACE  NSWorkspaceWillSleepNotification` / `DidWake`. Which of
the three channels fire tells us what the helper can rely on; the IOKit one
needs no AppKit at all.

Decision summary for SPEC.md:

- SE unwrap works ad-hoc (incl. no-TTY) -> **`se` protector with blob in our file**; passphrase stays as the mandatory fallback.
- Only keychain works, and only when Developer ID signed -> Apple Developer account becomes a build dependency; decide whether that is acceptable.
- Neither -> passphrase-only until a signed build exists.

## Files

- `main.swift` dispatcher; `Util.swift` error/OSStatus formatting, 0600 file
  helpers, `info`; `SecureEnclaveOps.swift` SE + ECIES + LA; `KeychainOps.swift`;
  `NotifyOps.swift`.
- `build.sh`, `entitlements.plist` (sample, placeholder team id).
- `bin/` (gitignored): `spike`, `se-presence.blob`, `se-presence.ct`.
