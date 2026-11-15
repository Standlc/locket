# Handoff

**Grouped secret inputs, 2026-11-15:** Add a secret groups name/value in one rounded surface with a single divider;
notes are a separate transparent field below, aligned with the group's content. Compact padding, placeholders and
no-focus-ring inputs are preserved. Typecheck/web build and headless light/dark layout checks passed; screenshots
are in `/private/tmp/load-secrets-grouped-add`. Vite applies this live.

**Compact Add a secret, 2026-11-15:** Restored its visible title; field labels and the redundant close icon stay removed. Inputs are transparent,
with two subtle row dividers and no input focus ring. Placeholders are `YOUR_VARIABLE`, `Secret value`, and
`Notes (optional)`; accessible names/title remain. Cancel, Escape, password toggle, error messages and save behavior
are preserved. Typecheck/web build and 74 UI/dialog tests passed; inspected light/dark empty and filled screenshots
in `/private/tmp/load-secrets-simple-add`, including field styling and focus restoration. Vite applies this live.

**Borderless input surfaces, 2026-11-15:** Shared text/password inputs, textareas and select triggers use a distinct
field background (#18181b dark / #f4f4f5 light), zero borders and a subtle focus ring. Error rings remain red while
focused. Existing 24px heights and 6px corners are preserved. Typecheck/web build passed; headless light/dark
screenshots and computed geometry/focus/error checks passed (`/private/tmp/load-secrets-input-surfaces`). Vite
applies this immediately; packaged native bundles have not been rebuilt for this styling-only change.

**Fixed repository associations, 2026-11-15:** Projects now use one repository association chosen automatically
from their folder and fixed at creation. Removed the app's scope chooser/editor, the CLI scope command and the
project creation scope flag. The bridge and daemon reject non-repository creation rules and scope mutations.
A project can be created before Git exists: it stores the future `dir:<real selected folder>/.git` association
without changing the folder. After `git init` there, nested folders and every linked worktree resolve to the
same project, including when an origin remote is added later. Before initialization, use the app's selected
project or `--project NAME`. Legacy folder, glob and catch-all data is preserved but requires explicit project
selection. These decisions supersede earlier scope choices and editing notes below. Current usage is in README
and ARCHITECTURE §5; the milestone-1 implementation notes remain explicitly historical.
The project header no longer shows a repository/scope line; its metadata row stays 20px for the optional default
environment badge. The New project form also accepts old daemon folder descriptions during Vite refresh, always
sending a repository rule. Restart `npm run dev` to load the new daemon matching and rebuilt native validation.
Validation: 40 TypeScript test files passed (2,627 tests, one skipped), typecheck passed, and all 61 UI tests passed
again after the header change. The real CLI lifecycle test creates a project and writes a secret before Git exists,
then initializes Git, adds an origin and runs with that secret from a nested directory in a linked worktree.
Rebuilt both native architectures and the helper, regenerated signature/hash pins, and rebuilt the CLI. Native
validation passed 221 checks with zero failures (development, packaged arm64, Rosetta x64 and package roundtrip).
Reviewed native light/dark project and New project screenshots plus project settings in `native/window/snapshots`.


**Horizontal environment tabs, 2026-11-15:** Environment buttons now reuse the project's `nav-item` styling:
24px height, 6px corners, rounded selected/hover surfaces, normal font weight and plain muted counts. Removed
the underline and navigation divider. The row remains horizontal and scrolls when needed; arrow/Home/End
navigation still reveals the focused tab. Typecheck, web build and all 54 UI tests pass. Reviewed light/dark
and narrow screenshots in `/private/tmp/load-secrets-horizontal-env`; computed styles match project buttons.

**Single-environment defaults and stable headers, 2026-11-15:** A project's only environment is now its
effective default for CLI/daemon resolution and project summaries, including custom names. The inferred choice
is never stored: adding a second environment requires an explicit selection unless a default was already saved.
Explicit `--env` and approval rules are unchanged. The app hides default badges, the tab marker and the default
setting while there is only one environment. The metadata row is fixed at 20px with shrinking/ellipsized scope
labels, so switching between projects with/without the badge does not move the tabs or list.
Typecheck, CLI and web builds pass; the complete TypeScript suite passes **40 files, 2,616 tests + 1 optional
baseline skipped**. Light/dark screenshots in `/private/tmp/load-secrets-single-env` were reviewed. The isolated
browser/native-fixture flow verified add-second/remove-back-to-one, focus restoration and identical tab positions
with/without the badge. The fixture now implements environment removal and effective summary defaults.
No native package rebuild was needed; restart an existing dev session once to load the daemon resolution change.

**Error-only shadcn notifications, 2026-11-15:** Replaced the custom notice bar with the shadcn Sonner
component (`sonner@2.0.8`). Successful operations, warnings, and cancellations no longer create notification
toasts. Errors retain their messages/hints and a dismiss button; modal errors remain inside the active dialog's
keyboard/accessibility scope. Removed unused success-message options from UI actions and updated native
self-test expectations for quiet copy/setup success. Sonner's stylesheet is bundled externally, preserving CSP;
the shared adapter's source hash invalidates Vite's optimized dependencies when its implementation changes.
Source/UI typecheck, production web bundle, and **64 UI/interaction tests** pass. Light/dark screenshots in
`/private/tmp/load-secrets-error-toast` were reviewed; isolated browser/native WebKit checks confirm error
dismissal, retained drafts, quiet save/copy success, and zero CSP violations. Native package bundles were not
rebuilt for this React/CSS update; the dev UI loads the updated sources.

**Simplified sidebar, 2026-11-15:** Removed the sidebar brand/header, search input and shortcut/filter state,
project-total count, and project folder icons. The Projects label aligns with text-only project names; the add
button shares the rows’ right edge and aligns vertically with the label. Per-project secret counts and Sessions
remain. Source/UI typecheck, production web bundle, and 51 UI tests pass. Isolated light/dark and compact
screenshots in `/private/tmp/load-secrets-sidebar` confirm alignment and project/new-project navigation.
This is a React/CSS update and hot-reloads in the dev app; native package bundles have not been rebuilt for it.

**Normal password inputs, 2026-11-15:** The user explicitly approved replacing native value
entry with ordinary shadcn password inputs. Add and Change value use the same React input with an eye toggle;
newly typed drafts live in form state and cross the bridge only on Save. The native overlay/editor protocol and
second native value sheet are removed. Stored-value Reveal/Copy and passphrase entry remain native.
This supersedes all earlier claims that newly typed values never enter the web view.
Source/UI typecheck passes and the full TypeScript run passes **40 files, 2,607 tests + 1 optional baseline skipped**.
The native app, matching helpers and CLI have been rebuilt for both architectures. Actual light/dark, revealed,
and compact snapshots were reviewed; fields and eye icons align with the shared controls. The old native UTF-8
fixture hit WebKit's 524,288 UTF-16-unit password input cap instead of the byte limit; it now tests a three-byte
character below that cap and checks exact character/byte lengths. Explicit maxLength does not lift that browser
cap; large values beyond it still need CLI input. After correcting that test fixture, the rebuilt app passed **54 native self-tests and 13 code-attestation checks** with zero failures. The preceding complete native run passed all other checks (206 passes; only this fixture and its three selftest exits failed). No real vault or secret values were used for verification. Restart an existing `npm run dev` session once to load the new native bridge.

**File-secret removal and UI alignment, 2026-11-15:** File secrets are retired throughout the app, CLI and
run path. Add/Edit have no type selector or file picker; `--file` and temporary-file injection are removed.
Multiline text remains supported. Older file records convert to ordinary values only after the original vault
MAC verifies, preserving their bytes/ciphertext. Conversion persists on the next normal save, with the usual
backup; format-1 migration also emits ordinary values. Commands now receive contents, not a temporary path.
The Add secret field uses matching Lucide vectors and web input colors, with a direct multiline toggle.
Secret dots and the 20px copy overlay share one 88px grid cell. Dialogs and confirmations use 12px corners;
controls keep 24px height and 6px corners. Source/UI typecheck passes; the complete TypeScript suite passes
**40 files, 2,614 tests + 1 optional baseline skipped**; the native suite passes **212 checks, zero failures**.
Both native architectures, matching helpers and CLI are rebuilt. Actual light/dark native Add dialog snapshots
and headless copy/modal screenshots were reviewed. Browser geometry confirms identical 86×20px bounds for dots
and overlay inside the 88px target, plus 12px modal corners. The native field described in this earlier update has since been replaced by the normal password input above.

State of load-secrets at **0.4.0 (v2)**, 2026-11-08, after the v2 review and integration. Written for whoever picks
this up next, human or model, with no access to the original conversations. Nothing is committed yet.

**Single-dialog secret entry and compact controls, 2026-11-15:** Add secret keeps its shadcn dialog and now
contains the native value input alongside the name/type/notes. The eye shows only the unsaved draft. Save references
an opaque native editor id; it no longer opens a separate value sheet. The native editor owns plaintext, multiline
editing. React owns only geometry, focus and validation metadata. Failed saves preserve input;
success, cancellation, lock, daemon loss or page reload clears it. The overlay is clipped below the native
focus shield, with editor IDs, document identity and monotonically increasing layout revisions guarding stale
messages. Native snapshots composite this control because ordinary WebKit screenshots omit native sibling views. Existing Edit
still uses its legacy native new-value sheet. All app controls now use **24px height, 8px horizontal padding and
6px corners**; project/environment navigation uses 6px padding. Multiline controls keep their necessary height.
The value-row eye sits to the left of the dots, with More at the right. Copy's hover/focus overlay remains 20px.
Source/UI typechecks and the complete TypeScript suite pass: **40 files, 2,620 passed + 1 optional baseline skipped**.
Both native architectures, matching helpers and CLI are rebuilt. The full native suite passed **209 checks**;
after the final keyboard visibility fix, the rebuilt app passed **54 native self-tests** (including compact
Shift-Tab scrolling) and **13 real code-attestation checks**. The focused input boundary suite passes **11 tests**.
Vite React/CSS hot reload and isolated dev lifecycle checks pass. Light/dark composite screenshots in
`native/window/snapshots/window-add-secret*` were inspected, including masked/revealed values, compact multiline
input, and Save/Cancel after scrolling. Restart an existing `npm run dev` session once to load the native changes.

**Simplified navigation and click-to-copy, 2026-11-15:** Secret rows have no column headings or decorative
key icons. The value surface shows dots at rest. Hover/focus displays a thin, 20px **Click to copy** overlay
over the dots, while keeping a full 24px click target. Reveal and More remain.
The native revealed value also accepts mouse, Return/Space and accessibility activation. It clears and closes
before requesting the existing fresh-authentication clipboard path by project/environment/name; no plaintext
is copied locally or sent to JavaScript. Native accessibility values clear at the same time. A narrowly rebuilt
`copy_result` event supplies ordinary copy feedback; cancellation stays quiet. Repeated approval instructions,
security taglines and the reveal auto-hide footer were removed; actionable warnings and errors remain.
Project and Sessions navigation now share 24px rows, matching inputs. Environment tabs use an underline and
stable normal font weight, with compact counts. Light/dark and compact screenshots are in
`/private/tmp/load-secrets-ui-simple/`; measured nav geometry and hover/keyboard behavior were checked.

**Immediate creation follow-up, 2026-11-15:** New project now saves on **Create project** and selects the empty
project with its seeded `prod` environment. The environment dialog saves on **Add** and selects the saved tab.
There are no draft environment tabs or "Create empty" actions. A project suggested by the CLI remains a draft
until a deliberate Create project, first secret save, or Add environment; the last uses one atomic `env_add`
request with `create.project`. Forms retain input on failure and block duplicate/dismissal actions while saving.
Adding an environment to an existing project preserves unrelated CLI suggestions. Tooltip triggers use ordinary
cursors, with no question-mark cursor. These choices supersede the older deferred-creation descriptions below.
Light/dark screenshots of the new environment flow were reviewed in `/private/tmp/load-secrets-ui-immediate/`.
The native New project form, failed creation and saved empty project captures were also reviewed. Both native
architectures and the matching helper/CLI are rebuilt; **176 native window checks** pass, including the atomic
creation flows. Source/UI typechecks pass; the updated UI and session suites pass **56 focused checks**.
The final complete TypeScript run passes **38 files, 2,605 tests + 1 optional baseline skipped**.

**Current owner update, 2026-11-15 — app authentication and controls:** this supersedes the earlier per-write
approval behavior and lighter dark-dialog surface below. The app authenticates once on launch; its verified
process-bound session covers adding, editing, moving, copying internally, deleting, and project/environment/scope
changes. Reveal/clipboard Copy still authenticate every time, directly in the system prompt without the helper's
Approve panel. Security settings, protectors and terminal/AI-agent requests retain their existing rules.
The session ends on app exit, vault/screen lock, sleep or daemon restart. Failed lifecycle monitoring bounds it
to 15 minutes. The native lock latch plus caller-bound revocation prevents stale polling from reopening the UI.
Explicit Unlock always authenticates freshly. React only sees filtered state, never a credential or secret value.

The helper now attests the running app against its signed code identity, exact installation path and launch mode.
Its resource seal is verified as well; the native scheme handler hashes the exact HTML/JS/CSS bytes it serves
against pins embedded at build time, including protection against tampering followed by restoring the files.
Alternate web resources, test hooks and inspector mode cannot authenticate to the real daemon. The restricted
Vite origin remains supported only by the matching development app/helper. Build **window → helper → TypeScript**
to keep signature pins in sync; `npm run dev` handles changed native sources automatically on restart.
An independent source review found and fixed watcher-loss expiry, unsafe launch modes, native lock revocation,
and explicit-unlock races.

Dialogs use the base surface again. Destructive confirmations use a restrained solid red; outlined buttons and
menu items use a subtle red hover tint. The default environment is a badge, with shadcn/Radix Tooltip for its
meaning. Icon actions have the same hover/keyboard tooltips and keep accessible names. An invisible focus guard
replaces the extra visible waiting modal during system authentication. The manual guide's first section now
walks through the new flow in plain language using a throwaway vault.

Validation for this update: source typecheck and compiled CLI pass; **38 Vitest files, 2,599 passed + 1 skipped**
(optional 0.3 baseline), including **20 app-session security regressions** and **63 UI/component checks**.
Both native architectures are rebuilt and signed; the final helper passes **351 checks**. The actual socket
attestation suite passes **13 checks**, including dev/arm64/x64, forged callers, unsafe launch modes, resource
tampering and replacement of a running executable on disk. The complete native window run passes **170 checks**,
including production WebKit tooltip/CSP and filtered session responses. Vite React/CSS HMR and isolated agent lifecycle pass.
Light/dark screenshots, including compact layouts, failed actions, badge tooltips, destructive hover/confirmation
states and the locked screen, were visually reviewed in `/private/tmp/load-secrets-ui-final/`. Actual offscreen
WebKit modal captures in `native/window/snapshots/` were reviewed too. No real vault or visible desktop window
was used. Actual Touch ID/system-password interaction and focus still need the hands-on Mac check.

**Local install update, 2026-11-11:** the global `secrets` is linked to this checkout's `dist/`, which now contains a
clean 0.4.0 build. The previous 0.3 terminal UI failed because its `ink` dependency was no longer installed. The old
build is saved at `.tmp-dist/dist-0.3-2026-11-11T11-56-47-416Z/`. Verified: `secrets --version` prints 0.4.0,
`secrets window --help` works, protocol 2 is active, and the native helper and window resolve to the dev builds.
The real vault was only inspected for its format (still 1); the owner says it is empty. Migration and launching the
real app remain for the owner: `secrets migrate`, then `secrets window`. No real daemon was contacted or stopped
during this build switch. The migration and rollback procedure below still applies; the CLI build step is done.

**Compact shadcn interface, 2026-11-14:** the app now uses the neutral zinc palette in both appearances, compact
24px buttons and inputs, a project sidebar, environment tabs and secret rows, and a prominent Add secret action. Search
finds names across projects/environments (⌘K); environment tabs, dialogs and menus support keyboard navigation,
focus restoration and associated validation errors. Settings disclose advanced scope/environment options; setup,
empty states, sessions and errors have been simplified. Metadata dialogs, confirmations, menus and environment
selectors now use genuine shadcn/Radix Dialog, AlertDialog, DropdownMenu and Select, replacing custom overlays.
Native secret/passphrase/reveal sheets and authorization panels use standard controls, smaller headings and gray
icons. Native warning colors remain readable in both appearances.
Values and passphrases still stay in native controls; authorization rules and the production CSP are unchanged.
Radix's static style injection is adapted to the external stylesheet; see the component guide before upgrading.

Initial redesign validation: typecheck and compiled CLI build pass; 36 Vitest files, **2549 passed + 1 skipped** (the optional 0.3
baseline); **347 helper checks** and **152 native window checks** pass. Both native architectures are built/signed.
Actual offscreen WebKit screenshots were reviewed in light/dark and at the minimum 760px window width; compact
layout and real menu/select/dialog checks pass in dev, packaged arm64 and x64 hosts with no CSP violations.
Vite/React state-preserving HMR, CSS HMR and source
agent lifecycle checks pass. Updated screenshots are in `native/window/snapshots/` and `native/helper/snapshots/`.
Real Touch ID and a full VoiceOver/manual Mac walkthrough have not been exercised in this redesign.
The helper's Base64 URL-alphabet negative fixture is now deterministic and checks private/peer inputs separately;
the previous random fixture could accidentally remain valid standard Base64. Authorization code did not change.

**Visual polish and New project modal, 2026-11-14:** buttons, fields and selects now share a 24px height,
12px text and explicit 1px solid borders. Text-field focus uses a single neutral edge; destructive button variants
retain red hover states. Settings forms, section headings, secret-row icons/actions, and native sheet labels now
align consistently. New project is a shadcn dialog over the current project/session view; Cancel/Escape preserve
the view and return focus to the trigger, while Continue closes it and opens the draft. Cancelled form state is
discarded. The native folder chooser and deferred project creation behave as before.
Light/dark screenshots were captured in isolated headless Chrome against an offscreen native bridge and temporary
fixture daemon, including actual focus and destructive hover states; reviewed captures are in `.tmp-dist/ui-polish/`.
No desktop windows, real vault or Touch ID were used. Typecheck and **41 focused UI/component tests** pass.
Both native architectures and the linked CLI were rebuilt; **155 native window checks** pass, including modal
placement, preserved background, folder selection, dismissal into the draft, control geometry and production CSP.
The populated modal's light/dark WebKit captures in `native/window/snapshots/` were also visually reviewed.

**UI review follow-up, 2026-11-14:** Add environment now uses a shared dialog with Cancel/Escape and reliable
focus return. Draft screens put Add secret beside an explicit unsaved-state explanation; the sidebar displays
the project name and a Draft label. Location choices explain repository/folder matching without CLI prefixes;
existing glob scopes remain distinct from catch-all scopes. Settings has a compact removal row and clearer
environment-variable guidance. Long secret names wrap beneath concise dialog titles, file badges stay beside
names in narrow layouts, dark dialogs use the raised popover surface, and native error text has stronger contrast.
Editors retain input after cancelled/failed approvals. Settings stays mounted beneath removal confirmations;
fresh operation feedback appears within the active dialog instead of behind it. Regression coverage includes
nested-modal feedback, cancelled changes/retries, retained settings state and WebKit pointer focus behavior.
Typecheck and **54 focused UI/component tests** pass. Headless light/dark captures in
`/private/tmp/load-secrets-ui-audit/` were reviewed at regular and narrow widths using temporary fixtures.
Both native packages and linked CLI are rebuilt. **158 native window checks pass**, including the new environment
modal, keyboard cancellation, draft focus/discard, and readable location choices in dev, arm64 and x64 hosts.
Fresh native light/dark screenshots were reviewed; no real vault, Touch ID, or visible desktop window was used.

To see it, restart `npm run dev` (Swift changes need a restart); React/CSS edits still hot-reload. The development
window identifies its vault in the sidebar, and its empty-state CLI example uses `npm run dev:cli -- …`.
The component/layout conventions are documented in `src/window/ui/components/README.md`.

**Dev CLI vault fix, 2026-11-14:** the owner reported a successful CLI add with an empty dev window. Metadata-only
inspection confirmed `API_KEY` in `load-secrets/dev` in the regular vault, while `.tmp-dist/window-dev/vault.json`
had no projects. `dev:cli` had run source code without selecting the dev home. It now uses `scripts/dev-cli.mjs`,
sharing the default dev path with the window launcher and printing the selected vault path. Explicit
`LOAD_SECRETS_HOME` still overrides it. Existing regular-vault data was not moved or decrypted; rerun the add
against the dev CLI to populate the dev vault. Regression coverage uses two temporary vaults and real CLI reads
to check defaults, explicit overrides, cwd independence and error exit codes.

**UI and dev setup update, 2026-11-11:** shadcn/ui is installed (New York, zinc): Button, Input, Textarea and Badge
are used in the project/entry controls, forms and setup screen, with Lucide action icons. Tailwind 3.4 preserves
the Safari 15 build target; `ui-` utilities and `--ui-*` tokens coexist with the remaining layout CSS. This is the
component foundation; the full visual redesign followed on November 14, as described above.
`npm run dev` now opens the native dev app with Vite 7 + React Fast Refresh, using a separate persistent vault at
`.tmp-dist/window-dev/`. React/CSS edits update live; Swift/daemon changes need a restart (changed Swift sources
rebuild automatically). Ctrl-C or quitting the dev window stops the session and dev agent. The CLI source command
is now `npm run dev:cli -- …` (dev-vault default as of the fix above). Requires Node 22.12+. See README's checkout
instructions and the component guide.

Verified after these changes: typecheck and compiled CLI build pass; 34 Vitest files, 2529 passed + 1 skipped;
both native architectures built and signed; 146 native window checks pass. `npm run test:dev` passes actual
offscreen WebKit React state preservation, CSS HMR, light/dark component colors, restricted dev URLs, real source
agent startup and clean shutdown. Snapshots were inspected. Offscreen snapshot capture disables transitions,
which WebKit otherwise pauses while the window is hidden. No visible window or real Touch ID was exercised.
The owner has tried some manual-test steps, but a completed manual result has not been recorded.

Dependency audit follow-up: npm reports 10 findings (2 low, 5 moderate, 1 high, 2 critical), including existing
Vitest/tinypool and Zod findings, plus low/moderate shadcn CLI transitive findings. The new UI primitives are bundled
source; the CLI is development-only. Dependency major upgrades were not included in this UI/dev setup change.

## What exists

v2 replaces the v1 terminal UI with a native window and reorganizes the vault by **project, then environment**
(docs/v2-decisions.md is the owner's word; SPEC.md the product; ARCHITECTURE.md the implementation contract;
`src/types.ts` + `src/protocol.ts` the wire and data types).

| Piece | Where |
|---|---|
| Owner's decisions (overrides everything) | `docs/v2-decisions.md` |
| Product spec: model, the one authorization rule, tokens, masking, window, CLI, migration, threat model | `SPEC.md` |
| Implementation contract, incl. §19 "Amendments from the build" (every accepted deviation) | `ARCHITECTURE.md` |
| The v2 review: findings F1-F3, verdicts, fixes, pinning tests, the window security re-check | `docs/review-v2.md` |
| Build plan and ownership (history of how v2 was built) | `docs/v2-plan.md` |
| Vault format 2, projects, resolution, migration from format 1 | `src/vault/`, `src/projects.ts`, `src/resolve.ts`, `src/scopes.ts`, `src/repo.ts` |
| Daemon: authorization, grants by entry id, agent tokens bound to a session, agent detection, audit, inspector guard | `src/agent/` |
| CLI (`secrets`), masking of `run` output, the token-aware client loop | `src/cli/`, `src/run/` |
| Swift helper 0.4.0, protocol 2: approval and token panels (duration pop-ups, Custom…), Secure Enclave, kernel peer identity, exit watches, launcher check | `native/helper/` (snapshots in `native/helper/snapshots/`) |
| `Load Secrets.app` (Swift host + React page in a hardened WKWebView; values and the passphrase only in native controls) | `native/window/` (Swift), `src/window/ui/` (React), `src/window/launch.ts`, `scripts/build-window.mjs`; snapshots in `native/window/snapshots/` |
| npm packages `@load-secrets/darwin-arm64` / `-x64` (`bin/load-secrets-helper` + `app/Load Secrets.app`), **not published** | `packages/` (hashes in `src/native/helper-hashes.ts`, `src/native/window-hashes.ts`) |
| Tests (vitest): authz matrix (1296 rows), daemon, tokens, detection, masking property tests, CLI goldens, e2e through the real CLI and daemon, the token e2e, window launch and UI (jsdom) | `test/` |
| The guided checks for a person at the Mac, partially tried; no complete result recorded | `scripts/manual-test.sh` |
| v1 history (marked as such at the top) | `docs/implementation-notes-m1-*.md`, `docs/review-m1.md`, `docs/m2-design.md`, `native/spike/` |
| Spike references (measurements, pitfalls) | `native/spike-peer/`, `native/spike-window/` |

## How to run and test

Everything below uses throwaway homes; never point a test at `~/Library/Application Support/load-secrets`.
`LOAD_SECRETS_HOME=$(mktemp -d /tmp/lsXXXX)` for anything you run by hand (socket paths are limited to 104 bytes);
vitest sandboxes itself (`test/setup.ts`). `LOAD_SECRETS_HELPER=none` turns the helper and the window off.

```
npm install                                   # fresh clone only
npm run typecheck                             # both tsconfigs (the CLI/daemon and the window page)
npx vitest run                                # full suite; optional baseline test also runs with:
LOAD_SECRETS_BASELINE=<0.3.0 tree> npx vitest run   # also runs a v2 client against the real 0.3.0 agent
bash native/helper/build.sh                   # helper, both arches → native/helper/bin, packages/darwin-*/bin, src/native/helper-hashes.ts
bash native/helper/test.sh                    # 347 checks, no UI, ~25 s
bash native/window/build.sh                   # page (esbuild) + app, both arches + dev bundle → packages/darwin-*/app,
                                              #   native/window/bin, src/native/window-hashes.ts
bash native/window/test.sh [--no-build]       # 159 checks (158 with --no-build), offscreen only, ~1-5 min
npm run build:window                          # only the page
npm run test:dev                              # Vite + native WebKit HMR and lifecycle, offscreen, temporary homes
```

Compiled smoke test without touching `dist/`: `npx tsc -p tsconfig.json --outDir .tmp-dist/smoke`, then
`node .tmp-dist/smoke/cli/main.js …` with a throwaway `LOAD_SECRETS_HOME` and `LOAD_SECRETS_HELPER=none`; remove only
`.tmp-dist/smoke` afterwards. `.tmp-dist/window-dev` holds the persistent dev vault; the directory also contains
the saved 0.3 build, so do not clear all of `.tmp-dist` as test cleanup.

Last gate (2026-11-08, macOS 26.6, arm64, Node 24.20.0): `npm run typecheck` clean; `npx vitest run` three times,
34 files, 2529 passed + 1 skipped each; with `LOAD_SECRETS_BASELINE` 2530 passed; `native/helper/test.sh` 346 passed,
0 failed; `native/window/test.sh --no-build` 146 PASS, 0 FAIL; `codesign --verify --strict --deep` OK on both package
bundles and the dev bundle; the compiled CLI from `.tmp-dist` (helper off): `--version` 0.4.0, setup and add in a
pty, run masked into a pipe, `request` refused with exit 5, SIGUSR1 ignored by the compiled agent, agent stop.

## What only a person can verify

`bash scripts/manual-test.sh` (or `--part N`) walks through all of it in throwaway homes, says what to expect, and
ends with a PASS/FAIL summary to paste here. It never builds `dist/` and never writes the real state directory.

1. **The M19 gate (part 1, first)**: does the agent's Touch ID panel take keyboard focus over the window; does a
   click on the window during the Touch ID sheet cancel it; which app is active afterwards. If the panel does not
   take focus, the decided fallback is to move the helper into the bundle as `Contents/Helpers/load-secrets-helper`
   (docs/v2-plan.md "M19 gate"); it was not built speculatively.
2. Both panels with real Touch ID: the duration pop-up menus, Custom… limits (12 hours / 30 days), unticking names,
   the 0.35 s input guard, timeouts, VoiceOver, focus over other apps (parts 2, 3, 6).
3. Claude Code: a token used with masked output, a session token ending when Claude Code quits, screen lock ending
   tokens (part 4).
4. The window: Dock and menus, activation from a second terminal, the draft project saved with its first secret,
   reveal popover, copy through the agent, the native sheets (no AutoFill, secure input), Sessions and revoke, setup
   and the migration notice, the window starting the agent, another user's connection refused (part 5).
5. The launcher check from a real daemon, tmux chains, SIGUSR1 ignored (part 7).
6. Migrating a COPY of a 0.3 vault (a fixture, or a copy of the real file, whose checksum the script compares) (part 8).
7. SSH text and `no_gui`; whether the Secure Enclave key survives a helper rebuild (part 9).
8. Not in the script: macOS 13-15 (the builds target 13 but were only run on 26); the agents not installed during the
   spike (Gemini CLI, aider, opencode, cursor-agent CLI) and Codex's markers (native/spike-peer/MANUAL.md); M18d (the
   window opened from Finder on the default home), only once 0.4 is installed for real.

## Switching the owner's install from 0.3.0 to 0.4.0

The vault file is converted once, explicitly, with a dry run first and a backup kept; 0.4 never writes a format-1
file, and 0.3 cannot read format 2. Do this at the Mac, not over SSH.

1. **Before**: run `bash scripts/manual-test.sh --part 1` at least (the M19 gate) and ideally the whole script. Then
   `secrets grants ls` with the 0.3 CLI: nothing important should be live (the switch ends every grant).
2. **Back up the vault** yourself, in addition to the migration's own backup:
   `cp -p ~/Library/Application\ Support/load-secrets/vault.json ~/load-secrets-vault-0.3-$(date +%Y%m%d).json`.
3. **Build 0.4 into `dist/`** (the global `secrets` is linked to it): `rm -rf dist && npm run build` (removing `dist/`
   drops the v1 files a plain build would leave behind; the running 0.3.0 daemon keeps its code in memory). The
   linked install then uses the dev helper (`native/helper/bin`) and the dev window (`native/window/bin`), both found
   because their real paths are inside this checkout, unpinned; build them first if they are missing.
4. `secrets --version` prints 0.4.0. **The first 0.4 command that reaches the daemon stops the running 0.3.0 agent**
   with its own protocol (its grants end; the vault file is untouched) and starts the 0.4 daemon, which answers
   `needs_migration` to everything but `status`, `migrate`, `grants`, `lock`, `log` and `doctor`.
5. `secrets migrate --dry-run`: read the plan (projects per repo, the catch-all scoped `any`, `all` values copied into
   environments, notes). Then `secrets migrate`: the catch-all question, `Apply? [y/N]`, one approval (the panel, or
   the passphrase). It prints where the 0.3 file was kept (`backups/format1-vault-….json`) and the undo steps.
6. Check: `secrets project ls`, `secrets ls --all` in a repo, a `secrets run`, `secrets doctor` (helper 0.4.0,
   protocol 2, peer identity `kernel`, the window bundle). If the panel no longer opens the vault (a new ad-hoc
   build has a new code identity), the passphrase still works; `secrets enroll-touch-id` re-enrols.
7. Undo (changes made since are lost): `secrets agent stop`, copy the `format1-vault-….json` backup (or your own copy)
   back to `vault.json`, then `git checkout` the 0.3.0 sources and `rm -rf dist && npm run build`.

## Publishing the native packages (`@load-secrets/darwin-arm64`, `-x64`)

Each now carries `bin/load-secrets-helper` **and** `app/Load Secrets.app` (`files: ["bin", "app"]`). Both are build
output (gitignored); the hashes files are committed. Full checklist: `packages/README.md`. In short:

1. One version everywhere (0.4.0): `native/helper/Sources/Protocol.swift`, `native/helper/Info.plist`,
   `native/window/Info.plist`, both `packages/*/package.json`, the root `package.json` (each build.sh refuses a
   mismatch).
2. `bash native/helper/build.sh && bash native/helper/test.sh`, then `bash native/window/build.sh && bash
   native/window/test.sh`; commit `src/native/helper-hashes.ts` and `src/native/window-hashes.ts` exactly as written;
   do not rebuild before publishing.
3. Check: `file` (one arch each), `codesign -dv` (adhoc), `codesign --verify --strict --deep` on both apps, the helper
   hashes, `npm pack --dry-run` in each package lists `bin/load-secrets-helper` and every file of the app.
4. `npm run build` at the root, `npm publish --access public` in both package directories, then add them to the
   root `optionalDependencies` pinned to 0.4.0 and publish `load-secrets`.
5. Check a registry install in a throwaway prefix and home: `secrets doctor` names both payloads under
   `node_modules/@load-secrets/darwin-<arch>/`. Ship only after the M19 gate passed.

## Open items

- **M19 gate** and everything in "What only a person can verify": never run by a person.
- **Inspector guard (review-v2 F1)**: the agent ignores SIGUSR1 and refuses an open inspector, but a signal that lands
  in the few milliseconds before `src/agent/inspector-guard.ts` runs opens one, which the guard then finds within
  250 ms. Closing that window needs `node --disable-sigusr1 <entry>` (Node ≥ 22.14): raise `engines`, accept that
  exact form in the helper's launcher check (`native/helper/Sources/Launcher.swift`) and the window's
  `AgentStart.swift`, and spawn it from `src/agent/client.ts` and `agentCommand()`.
- Same-user code can modify a user-writable install or attach a native debugger with Developer Tools access enabled
  (SPEC §3): documented, not fixable in-process.
- pnpm / Yarn PnP layouts lose the panels (the launcher check's derived entries do not match their real paths).
- Cosmetic: `ui.error` aligns hint comments to the longest hint, so a long `env -u SECRETS_TOKEN secrets run … --
  <long command>` hint pads the line above it with many spaces (v1 behaviour, kept).
- Two crash reports of the window from its development (fixed since) are in `~/Library/Logs/DiagnosticReports`
  (`load-secrets-window-2026-11-08-222655.ips`, `…-222823.ips`); delete them if you like.
- One unidentified vitest failure was seen once during workflow B and never again (dozens of runs since, including
  under full CPU load).
- Declined requests (docs/review-v2.md): fake-helper parity checks the agent never exercises, a migration note kind
  for a dropped `inject_as`, reserving the entry name `SECRETS_TOKEN`.
- Not in this build (SPEC §17): agents deriving narrower tokens for subagents, team sharing.
