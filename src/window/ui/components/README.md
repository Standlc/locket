# Window components

The window uses [shadcn/ui](https://ui.shadcn.com/docs) components with the neutral zinc theme.
The app owns the components in `ui/`, adapted from the New York registry for the compact Mac layout.
Lucide supplies the action icons. Buttons, single-line inputs and selects share a 24px height, 12px text,
16px line height, 8px horizontal padding and 6px corners. Dropdown menus, submenus and select menus use a 10px radius.
Control geometry lives in `controlBase` and `fieldControl` in `lib/utils.ts`.
Keep the interface compact and neutral; use 12px body/labels, 11px helper text and consistent section spacing.
Text fields have no focus border or ring; other controls retain a subtle keyboard ring. Use `destructive`,
`destructive-outline` or `destructive-ghost` for destructive actions. Outline/ghost hover uses a subtle red tint.
Filled danger buttons use a separate darker red and white text in both themes. AlertDialogAction accepts
the variant directly; don't layer a second set of button variants through `className`.

The interface puts projects in the sidebar, environments in keyboard-navigable tabs, and **Add secret** in the
project header. The native window has a transparent, untitled title bar: the page fills the window, with the
standard macOS controls above the sidebar and an invisible native drag region across the top 24px. Reserve 40px above the sidebar
content and at least 24px above pane controls, including at compact widths.
A window on a vault other than the account's default one shows `Separate vault` in the warning colour above Sessions
at the bottom of the sidebar, with the path on hover or keyboard focus. The unlock and setup screens and the passphrase
dialogs name the path in full.
The sidebar starts with the Projects label and add button, followed by text-only project rows;
it has no brand header, search field, or project-total count. Per-project secret counts remain. The section label
and add button align with the project rows. Project and Sessions navigation share the same 24px row style as inputs.
Environment tabs reuse the project tabs' rounded selection, hover surface and normal font weight
in a horizontally scrolling row; selection never changes label width. Secret rows
have no column labels or decorative key icons. Names stay on one line. Clicking a secret name copies just its name through the native host, without authentication. Names, masked values and revealed values use the same CopyButton, which gains a background and a copy icon on hover or keyboard focus; the icon becomes a checkmark after success and resets on pointer leave or blur. The value stays masked while copying, and its 24px control supports keyboard activation. Revealing a value shows selectable plain text inline in its row, with a Hide toggle and the same copy control as the masked value. The text sizes to its content, aligns right, and grows leftward up to the name; overflow is clipped with an ellipsis. The copy icon appears only while hovering the value controls or focusing Copy with the keyboard.
Multiline values display on one line; the underlying text and authenticated copy retain the complete value. Reveals expire after 5 seconds and clear
on Hide, Escape, window blur, page hiding, navigation, entry changes or session loss. Clicking the value or its copy icon clears the
revealed value and requests fresh authentication; copy feedback contains only metadata.
Show notification toasts only for operation errors. Successful actions, warnings and cancelled approvals stay quiet;
inline field validation and disconnected-agent screens retain their context. Omit repeated approval reminders and decorative instructional footers.
Settings disclose project and environment details on demand; repository associations are fixed and have no editor. `Dialog`, `Confirm` and `Menu` in `Parts.tsx` wrap the real shadcn/Radix components:
Radix owns portals, focus scopes, dismissal, menu navigation and collision handling. Small host adapters preserve
focus across collapsed native disclosures and actions that open another dialog.
New project opens a shared Dialog over the current pane; cancelling preserves that pane and returns focus to
the trigger. New project asks for a name and folder; its repository is inferred with no scope choice. A non-Git folder
connects automatically after Git is initialized there. Create project saves the empty project immediately, closes
the dialog on success and selects it.
Add environment uses the same modal pattern and saves on Add; focus moves to its saved tab. Cancellation restores
the trigger. Both forms retain input on failure. A project suggested by the CLI remains a draft until the user
clicks Create project, saves a secret, or adds an environment; the latter atomically creates both. There are no
create-empty actions or draft environment tabs. Tooltip triggers use their ordinary cursor, never a help cursor.
Keep editors mounted until an operation succeeds so a cancelled or denied approval doesn't discard input.
Settings confirmations layer over the settings dialog, preserving disclosure and form state. `FeedbackProvider`
routes fresh operation feedback into the active dialog; never leave an error behind its overlay. Secret dialogs
use short action titles and show the complete secret name in a wrapping description below.
Every dialog and confirmation shows fresh operation errors in an inline destructive shadcn `Alert`, including
the full message, command hints and a dismiss button. Only the top modal shows feedback; Delete and Lock
confirmations remain open on failure so the error stays in context and the action can be retried.
`AppNotice` uses the shadcn Sonner wrapper in `ui/sonner.tsx` for page errors and release updates at the bottom right.
A staged update offers an **Update and restart** button when the page has no active dialog, operation, or error.
Errors remain until dismissed or another action clears them. Toast publishing is deferred through a cancellable
timer so React StrictMode cannot publish duplicate toasts.
Use compact badges for metadata such as the default environment and shadcn tooltips for supporting explanations.
Environment tabs show muted `(default)` text beside the default environment, including when it is the sole one.
With only one environment, use it automatically and hide the settings badges and default selector;
keep normal environment management available.
The project header shows the repository scope in a round badge beside the title, followed by an icon-only settings
button with a tooltip and accessible name. The badge reuses the sidebar's scope summary, truncates long labels and
shows the full summary on hover or keyboard focus. There is no metadata row below the title or default-environment badge.
A draft suggested by the CLI shows the same badge beside its name field, and its empty environment names the whole
scope, so the folder or repository is visible before the project is created. Its Add-secret and new-environment
dialogs name the whole scope too. While one of those dialogs is open, a selection from the CLI waits until it
closes. A suggestion for another scope remounts the draft pane.
Scope text, saved or draft, shows control, invisible format, line and paragraph separator and Hangul filler
characters as U+FFFD (contracts.ts shownText).
Environment tabs have an 8px gap and no secret counts.
Use the components in `ui/field.tsx` for field labels, legends, hints and validation errors.
Labels and legends use the primary text color. Hints and placeholders stay muted.
Text inputs, password inputs, textareas and selects share a borderless field fill. In light mode it is zinc-100.
In dark mode it blends 7% of the foreground color over the surface beneath each field.
Focus adds no border, outline or ring. Keep the red invalid-state ring, including while focused.
Field backgrounds use their own token; changing them must not recolor cards, dialogs or tables.
Add a secret and Edit secret are compact exceptions: their titles are visible and inputs use placeholders and accessible
names. Both show an “Environment” label above the selector. The selector uses the muted shadcn `SelectLabel` for its “Environment” menu heading. It starts on
the currently viewed tab; switching it preserves the draft
and validates names in the chosen environment. Saving opens that environment without changing the project default;
cancelling leaves the viewed tab unchanged. Name and value sit side by side with an 8px gap as separate standard 24px inputs,
with the shared field background, padding, font and rounded corners. Their layout wrapper has no surface styling.
Validation messages expand their row as needed. Secret notes are hidden in the list and absent
from Add/Edit; value saves omit notes so existing saved notes are preserved. The secret menu offers Edit and Delete.
Edit prefills name and environment, starts with the stored value masked, and enables Save only for a valid change.
Name, environment and value changes save atomically; name collisions block saving. Revealing the value requires fresh
native approval on each show, then loads it into the editable field. Cancellation leaves it masked. Unedited values
are omitted on Save; multiline values retain their line breaks. Moving follows the destination tab after success.
The value eye toggle and Cancel/Save actions remain keyboard accessible. Use `YOUR_VARIABLE` for the name placeholder.
Everything that hover, press or disabled changes in a control fades together over 150ms (`controlBase`), so nothing
jumps while the rest fades. The focus ring shows at once, and so do menu and select highlights, to stay with the pointer.
Don't use `ui-duration-*` alone: without a transition property it animates all of them.
Tooltips supplement accessible names, open on hover or when a key moves the focus to the control, and close on
Escape/activation. Focus returned by code, as when a dialog closes, never opens one. An arrow points at the control.
A tooltip closes when the pointer leaves its control and never blocks what it covers; pass `hoverable` to `Tip` only when people need to reach its content.
Dialogs and app sheets use the same `ui-bg-popover` background as dropdown menus in both themes.
Dialogs and confirmations share the Tailwind styles in `ui/dialog.tsx`. They size to their content between 400px and 640px wide,
leaving at least 16px on each side of the window. The default `Input` size of 36 gives side-by-side name and value fields
room to grow without measuring the secret. Dialogs use 24px corners and the border token at full opacity in both appearances.
The header and `DialogFooter` stay visible. Put fields and other body content in one `DialogScrollArea`, which
shows fresh errors and scrolls when the dialog reaches 80% of the window height. Inside `DialogForm`, place `DialogFooter`
after `DialogScrollArea`. The 20px spacing matches the padding.
`DialogFooter` draws the inset divider and groups the actions. Cancel uses `ghost`.
Radix restores focus after the built-in shadcn exit animation finishes.
Import sits immediately before Add secret in the project toolbar and in saved projects' empty environment cards.
These cards use the heading "Empty environment", an outlined Import button and a secondary Add secret button. The native picker starts in the known repository
directory and shows hidden files such as `.env`. The environment selector and secret rows scroll together between
the fixed file summary and the Cancel and Import buttons.
The Environment selector applies to all imported rows. Names and values can be edited, and the `ghost-muted` trash buttons
discard individual drafts. Rows and columns use the same 8px gap.
An existing name gets an overwrite warning above the name input. An empty value gets a warning above the value input.
Each amber wrapper fits its own input with 2px of padding and a matching corner radius. Both inputs and the trash
button stay aligned even when only one field has a warning. A round amber header badge summarizes overwrites
and empty rows, omits zero counts, updates as the preview changes, and disappears when no warnings remain. Switching environments
recomputes those warnings. Imported values stay masked; multiline values use a
masked textarea to preserve line breaks. Saving sends one atomic import; failures retain the preview, while cancel,
lock, navigation and success discard it. Empty values count toward the import total and are saved as empty strings.
Empty values show “Empty secret”. All overwrites show “Conflict. The secret will be overwritten”.
Whitespace-only values are preserved. Duplicate names in a file use the last value, and duplicate
edited names block saving. Parsing uses the CLI's browser-safe `.env` parser with stricter file errors.
No imported drafts are stored in logs, URLs or local storage. Old projects without a known local checkout fall back
to the file picker's normal location; choosing a project folder or using the CLI from its repository records a hint.
The app opens a native edit session on launch. The Electron app ends that session after one minute out of focus
and prompts once when you return. If you cancel, choose Unlock to try again. Other locks require an explicit
Unlock action. The web page only receives session state. Authentication material remains native. During system
authentication an invisible focus guard blocks concurrent interaction without another visible approval modal.
Add and Edit use `PasswordInput`, wrapping the same shadcn `Input` as other fields with `type="password"`
and a Lucide eye toggle. Draft text stays in local React form state and crosses the bridge only on Save. Failed
saves retain it; successful saves, dismissal and session loss clear it. File import is a narrow exception allowing
only the user's explicitly chosen UTF-8 file to become new draft state. The dedicated row and edit reveals can return a
bounded stored value after native approval; it is redacted from diagnostics and discarded when its component closes or the session ends.
Authentication material never returns to React. Native value overlays and second value sheets are removed, so ordinary WebKit or
browser screenshots capture the complete form. Both appearances follow macOS; motion respects reduced motion.

From the repository root:

```sh
npm run dev
```

Vite serves the React page inside **Locket — Development** with Fast Refresh and live CSS updates. The
separate vault at `.tmp-dist/locket-dev/` persists across restarts. Close the window or press Ctrl-C to stop.
Swift and daemon edits need a restart; the launcher rebuilds changed Swift sources. Requires Node 22.12+.

To add a component and validate a packaged build:

```sh
npx shadcn add separator
npm run typecheck
npm run build:window
bash native/window/build.sh
```

`build:window` bundles only the page. `native/window/build.sh` puts it in the signed dev app and both package
bundles, then updates `src/native/window-hashes.ts` and the helper's trusted window code pins. Build the helper
after the window (`bash native/helper/build.sh`), then the CLI (`npm run build`). The dev launcher rebuilds the
helper when its pins change. Quit and reopen Locket to see a rebuilt app. The native
test runner, `bash native/window/test.sh --no-build`, checks the host and bridge in temporary homes.

Integration details:

- Tailwind **3.4** preserves the existing Safari 15 build target. Tailwind 4 requires Safari 16.4 or newer; adopting
  it needs an explicit compatibility change. See the [Tailwind upgrade guide](https://tailwindcss.com/docs/upgrade-guide).
- `components.json` configures the generator. The TypeScript configs map `@/` to `src/window/ui/`.
- Utilities use the `ui-` prefix. `lib/utils.ts` configures `tailwind-merge` with the same prefix.
- Theme variables use `--ui-*`, mapped in `tailwind.config.js`; layout aliases (`--muted`, `--accent`, etc.) derive
  from the same palette in `app.css`. Change both appearances together and check small text contrast.
- Global Tailwind preflight is disabled. A minimal button reset also covers Radix-generated buttons; input resets
  use `data-slot`. Native checkboxes and radios retain their behavior. Metadata select menus use Radix Select.
  The passphrase and consent forms use `NativeSelect` to keep native keyboard and menu behavior.
- `scripts/build-window.mjs` runs Tailwind and Autoprefixer before esbuild minifies the CSS. Everything ships in the
  existing local `app.js` and `app.css`; the UI needs no CDN or external stylesheet.
- `vite.config.mjs` uses the same Tailwind/PostCSS configuration during development. Its loopback server uses a
  nonce-based CSP for Vite's preamble and CSS updates; the packaged app's CSP remains network-free.
- `lib/scroll-lock.tsx` replaces only `react-remove-scroll-bar`'s stylesheet component, retaining nested locks.
  The document already cannot scroll; Radix's upstream wheel/touch isolation stays active. `scripts/radix-csp.mjs`
  moves Select's fixed viewport stylesheet to `app.css` and removes Sonner's redundant runtime stylesheet
  injection. `app.css` imports `sonner/dist/styles.css`, which is bundled into the local stylesheet. Both production
  esbuild and Vite's dependency optimizer use this adapter; it fails the build if the pinned upstream stylesheet
  changes. Its plugin name includes a source fingerprint so Vite discards stale optimized dependencies when
  the adapter changes. When updating Radix or Sonner, review
  these adapters and check the overlays in the dev app. Never add `unsafe-inline` or `unsafe-eval` for UI libraries.
- Before adding overlays or other complex primitives, verify them under the host's Content Security Policy and
  focus handling in WebKit. Some libraries inject styles dynamically. Secret entry, reveal and authorization still
  use the native bridge. Review dialogs, menus, and keyboard interaction in the dev app at full and compact sizes.
