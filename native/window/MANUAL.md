# Load Secrets.app: manual checks

What only a person at the Mac can verify: a visible window, the Dock, keyboard focus, activation, right-click,
screen capture, and the system Touch ID prompt over the window. `native/window/test.sh` does none of it. These are
the window spike's MANUAL M1-M19 adapted to the real app; C-integration folds them into `scripts/manual-test.sh`.

Write what you see in the Result column, especially the rows marked **(decides)**. M19 verifies the current app
unlock and fresh-read flow; it supersedes the older per-write approval-panel gate in docs/v2-plan.md.

Nothing here touches the real state directory: M1-M18 use a throwaway home and the fake agent; M19 uses a second
throwaway home with the real agent and the real helper. Steps that would use the default home are marked and are for
a machine where 0.4 is installed for real (never alongside a running 0.3 agent).

## Setup and teardown

From the repository root, in Terminal on the Mac itself (not over SSH):

```sh
bash native/window/build.sh                      # dev bundle: native/window/bin/Load Secrets.app (com.load-secrets.window.dev)
APP="$PWD/native/window/bin/Load Secrets.app"
H=$(mktemp -d /tmp/lsXXXX); chmod 700 "$H"
node native/window/test/fake-daemon.mjs "$H" &   # fake agent: projects api, billing, global, web-console; prints "ready <pid>"
show() { node native/window/test/show-client.mjs "$H" "$@"; }   # what a second `secrets` sends: show '<selection JSON>'
launch() { open -n -a "$APP" --args --home "$H" "$@"; }         # what `secrets window` runs for a non-default home
```

The fake agent answers every reveal with the same fake value, starts with an unlocked fixture app session and asks for the passphrase on revealing
STRIPE_KEY (any passphrase works except `wrong passphrase`), and logs every request to `$H/fake-daemon.log`.
`printf novault > "$H/fake-mode"` (or `format1`, `empty`, `normal`) changes what it reports; the window follows within 2 s.

Teardown (always):

```sh
pkill -f -- "--home $H"; pkill -f "fake-daemon.mjs $H"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$APP"
rm -rf "$H"
```

## Steps

| # | Do | Expect | Result |
|---|---|---|---|
| M1 | `launch` | One window, centred, in front and key (you can type in form inputs at once). Dock: the padlock icon, tooltip "Load Secrets". Menu bar: bold "Load Secrets", then Edit, Window. Cmd-Tab: icon and name. The sidebar lists api, billing, global, web-console; Sessions (2) at the bottom. | |
| M2 | Cmd-Q. Then the real CLI path: `LOAD_SECRETS_HOME="$H" npx tsx src/cli/main.ts window` | The CLI (the fake answers its `list`) finds the dev bundle, runs `open -n -a … --args --home $H`, and the window opens on the last project. `cat "$H/window.json"`: `agentCommand` is the tsx form `[node, --import, file://…/tsx/dist/loader.mjs, …/src/agent/main.ts]`, mode 0600 (`stat -f %Lp`). | |
| M3 | Click Terminal so it is frontmost. `show '{"kind":"project","projectId":"22222222-2222-4222-8222-222222222222"}' && open -a "$APP"` | The selection becomes billing, and the window comes to the front and is key (LaunchServices reopen: what `secrets` does for the default home). **(decides: activation)** | |
| M4 | Click Terminal. `show '{"kind":"project","projectId":"11111111-1111-4111-8111-111111111111"}'` (no `open`) | The selection becomes api; the host asked `NSApp.activate()` itself (what happens for a non-default home). On macOS 14+ note whether it comes forward, bounces in the Dock, or stays behind. **(decides: fallback)** | |
| M5 | Minimise (Cmd-M). `open -a "$APP"` | The window comes back from the Dock and is key (reopen handler). | |
| M5-titlebar | Drag the empty top edge; use the red/yellow/green window controls; resize to the minimum width and enter/exit full screen. Check light and dark appearance. | No separate title or title-bar background: the app fills the window. Native controls remain visible and usable above the sidebar, without covering Projects or its add button. Dragging moves the window. Project header buttons remain clickable at both widths; full screen restores correctly. | |
| M6 | `show '{"kind":"create","name":"web","scope":{"kind":"repo","identity":"github.com/acme/web"}}'` | Sidebar: the dashed `web` entry is selected with a `Draft` label; main area: the editable name, `github.com/acme/web`, "global loads here today; once this project exists, runs here load it instead", tab `prod` and `+ Environment`. `tail -1 "$H/fake-daemon.log"` shows no write: nothing is created until a save, Create project, or adding an environment. | |
| M7 | Cmd-W | The window closes and the app quits: Dock icon gone, `pgrep -f -- "--home $H"` prints nothing, `ls "$H"` has no window.sock. The fake agent still runs (`pgrep -f fake-daemon`): grants and tokens live in the agent. | |
| M8 | `launch`, Cmd-Q, `launch` | No restored state, no "reopen windows" prompt. `ls ~/Library/Saved\ Application\ State \| grep load-secrets` and `ls ~/Library/WebKit ~/Library/Caches \| grep load-secrets` print nothing. | |
| M9 | Right-click on a project, an entry, empty space, a form input | No context menu anywhere (no Copy, Look Up, Services, Inspect Element, Reload). In form inputs: typing, Cmd-A, Cmd-C, Cmd-V work (Edit menu). | |
| M10 | Force-click or three-finger tap on a project name | No Look Up popover, nothing selected (the page is `user-select: none`). | |
| M11 | Drag a file from Finder onto the window; drag a project name towards TextEdit | No drop indicator, nothing changes; nothing is dragged out. | |
| M12 | Safari > Settings > Advanced > "Show features for web developers", then Safari > Develop > (this Mac) | The window's page is not listed. Cmd-Q, `launch --inspectable` (dev build only; the release bundle refuses the flag): now it is listed. | |
| M13 | api, tab prod, Reveal on PSQL_URL | A native popover by the button shows `postgres://app:FAKE-VALUE-…`; you cannot select it or copy with Cmd-C; hovering the value highlights it. Clicking the value (or Return/Space while focused) closes it and requests fresh authenticated Copy. Cancel leaves it hidden and leaves the clipboard unchanged. It also closes on a click elsewhere, after 30 s, and on screen lock (Ctrl-Cmd-Q, then unlock). Reveal on STRIPE_KEY asks for the passphrase first, with no duration pop-up (a reveal is never remembered). | |
| M14 | Add secret, name `NEW_ONE`, type a value in the password field; toggle the eye twice; Save secret. Edit it and click Change value, then type another value and Save changes | Same shadcn field styling as Name and Notes; eye shows/hides the draft without changing it. No second value dialog or further authentication. Failed saves retain input; Cancel and reopening start empty. Tab/Shift-Tab and scrolling work normally. | |
| M15 | While the native passphrase field has focus, in another terminal: `ioreg -l -w 0 \| grep -o '"kCGSSessionSecureInputPID"=[0-9]*'` | Prints the window's pid (secure event input). Does a Passwords / AutoFill key icon or suggestion appear on the field? **(decides: AutoFill)** | |
| M16 | Reveal STRIPE_KEY, type `wrong passphrase`, Approve; then any other passphrase, Approve | "Wrong passphrase. 2 attempts left.", then the native reveal popover. The retries carry `auth` with no remembered grant; the page never sees the passphrase or value. | |
| M17 | Cmd-Shift-5, "Capture Selected Window", click the window; also a 3 s screen recording | Note whether the window is excluded, blank, or captured normally (`sharingType = .none`). **(decides: whether to rely on it; ARCHITECTURE says do not)** | |
| M18 | Activity Monitor, search "WebKit" | Three processes for the window (WebContent, GPU, Networking; "Responsible" is Load Secrets) that go away on Cmd-Q. Note their memory. | |
| M18-create | Click New project, choose a folder, then Create project; click + Environment and Add `review` | The project is saved immediately with prod, then review is saved and selected immediately. Neither needs a Create empty action or another authentication. Cancel preserves the current project; failures retain form input. | |
| M18a | `printf novault > "$H/fake-mode"`, then Choose a passphrase… | The setup screen; a sheet with two secure fields; a mismatch or fewer than 8 characters is refused in the sheet; Create Vault → "Your vault is ready…". `printf format1 > "$H/fake-mode"`: the migration notice with `secrets migrate`. `printf normal > "$H/fake-mode"`: back to the projects. | |
| M18b | Sessions (2) | One remembered approval and one agent token ("claude (4242)", calls itself "claude: fix the payments test", until claude (4242) exits, bound to …). Revoke the token; Lock asks first, then ends the rest. | |
| M18c | `pkill -f "fake-daemon.mjs $H"` with the window open (launched by M2, so a command is saved) | Within 2 s the host starts the agent from the saved tsx command (the real agent, on `$H`): the window shows the setup screen (that agent has no vault). `ps -o pid,pgid,command -p $(pgrep -f "src/agent/main.ts")`: its own process group; `ps eww` on it: no NODE_OPTIONS, no DYLD_*. Then `pkill -f "src/agent/main.ts"` and `rm "$H/window.json"`, quit and `launch` again, and stop the agent once more: "Start it once from a terminal: secrets window". | |
| M18d | *(default home; only where 0.4 is installed for real, no 0.3 agent running)* Quit, then open the dev app from Finder or Spotlight | Opens on the default vault and the last viewed project; with no agent running and `secrets window` never run, it says to run it once. | |

### M19: unlock once, edit freely, authenticate each read

Build the matching app and helper first: `bash native/window/build.sh && bash native/helper/build.sh`. Uses the real agent from source and a Touch ID enrolment, in a second
throwaway home. The window starts the agent from the command `secrets window` saved.

```sh
H2=$(mktemp -d /tmp/lsXXXX); chmod 700 "$H2"
s() { LOAD_SECRETS_HOME="$H2" npx tsx "$PWD/src/cli/main.ts" "$@"; }
s setup                                              # passphrase, then "Confirm Touch ID" (enrols the Secure Enclave key)
R=$(mktemp -d /tmp/lsrXXXX) && (cd "$R" && git init -q && git remote add origin https://github.com/acme/m19.git)
(cd "$R" && printf 'demo-value-123' | s add DEMO --env prod)   # creates project m19 (approve in the panel)
(cd "$R" && s window)                                # the window on $H2, project m19 selected
```

| # | Do | Expect | Result |
|---|---|---|---|
| M19a | Authenticate when the app opens, then Reveal DEMO | Only the system Touch ID prompt appears for unlock and again for Reveal. There is no separate app approval card or native Approve panel. Cancelling reveals nothing; retry asks afresh. | |
| M19b | Reveal again, then click the window while the Touch ID sheet is up | The page ignores the click without a visible waiting modal; does the system still cancel the sheet (the window activating)? If it does, the helper answers `auth_failed`, the agent falls back to needs_unlock, and the window shows its passphrase sheet. Note exactly what happened. **(decides)** | |
| M19c | Reveal again and approve normally | After the sheet closes, which app is active: Load Secrets (it re-activates itself when the reply arrives) or Terminal? The popover shows `demo-value-123`. **(decides)** | |
| M19d | Copy on DEMO, approve; paste into TextEdit; wait 30 s | The agent wrote the pasteboard (the window never held the value); after 30 s the pasteboard is cleared. | |
| M19e | In Terminal: `(cd "$R" && s get DEMO --reveal)` while the window is open and active | The panel floats above the window; note whether it takes focus. The window's state does not change. | |
| M19f | Add two secrets, rename one, move it to another environment, then delete it | No further authentication or approval panel for edits; deletion retains its confirmation. Reveal and Copy still authenticate each time. | |
| M19g | Lock/unlock the Mac, then repeat with sleep/wake | Load Secrets stays locked until explicit Unlock and fresh authentication. Edits then work without extra prompts. | |
| M19h | Close and reopen the app on the same temporary home | Fresh authentication is required; existing CLI grants remain independent. | |

Teardown: `s agent stop; pkill -f -- "--home $H2"; rm -rf "$H2" "$R"` and the `lsregister -u "$APP"` above.

Record any system prompt focus issue; the original two-panel M19 fallback no longer describes app reads.
