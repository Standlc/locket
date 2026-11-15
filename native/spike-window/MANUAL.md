# Window spike: manual checks

Everything here needs a person at the Mac: a visible window, the Dock, keyboard focus, activation. `run.sh` never
does any of it. Nothing touches the real state directory: every step uses a throwaway home and the fake daemon,
except M14, which uses the real helper (Touch ID) and is optional.

Write down what you see in the "Result" column, especially for the rows marked **(decides)**: they settle the open
questions in README.md.

## Setup and teardown

From the repository root, in Terminal on the Mac itself (not over SSH):

```sh
cd native/spike-window && ./build.sh
H=$(mktemp -d /tmp/lsXXXX); chmod 700 "$H"
node test/fake-daemon.mjs "$H/agent.sock" "$H/daemon.log" &       # the fake daemon (prints "ready <pid>")
APP="$PWD/.build/LoadSecretsWindowSpike.app"
BARE="$PWD/.build/bare/ls-window-spike"
show() { node test/show-client.mjs "$H" "$@"; }                    # what a second `secrets` sends: show <cwd> [project]
```

Teardown (always):

```sh
pkill -f -- "--home $H"; pkill -f "fake-daemon.mjs $H"
/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -u "$APP"
rm -rf "$H"
```

The fake daemon knows three projects (`api`, `billing`, `web-console`), resolves a cwd by its last path component
(`.../billing` selects `billing`; anything else offers "Create project"), returns the same fake value for every
reveal, and answers the first `set` with `needs_unlock`, so "+ Add secret" exercises the passphrase sheet.

## Steps

| # | Do | Expect | Result |
|---|---|---|---|
| M1 | `open -a "$APP" --args serve --home "$H" --visible --project api` | Window centred, in front, key (you can type in Search right away). Dock: key icon, tooltip "Load Secrets". Menu bar: bold "Load Secrets", then Edit, Window. Cmd-Tab: icon and name. | |
| M2 | Cmd-Q. Then `"$BARE" serve --home "$H" --visible --project api &` | Same UI. Compare: Dock icon (generic executable?), name in the Dock, menu bar and Cmd-Tab ("ls-window-spike"?). Did it come to the front and take focus from Terminal? **(decides: host)** | |
| M3 | Cmd-Q the bare one. Relaunch M1. Click Terminal so it is frontmost. Then `show /Users/me/src/billing && open -a "$APP"` | Selection becomes billing, and the window comes to the front and is key (LaunchServices activation, the recommended path). **(decides: activation)** | |
| M4 | Cmd-Q. `open -a "$APP" --args serve --home "$H" --visible --activate-self`. Click Terminal. `show /Users/me/src/billing` (no `open`) | The window tries `NSApp.activate()` itself. On macOS 14+ cooperative activation may refuse: note whether it comes forward, bounces in the Dock, or stays behind. **(decides: fallback)** | |
| M5 | Minimise the window (Cmd-M). `open -a "$APP"` | Window comes back from the Dock and is key (reopen handler). | |
| M6 | `show /tmp/newthing && open -a "$APP"` | Sidebar shows "Create project "newthing"" selected, header says nothing is created until you click. | |
| M7 | Cmd-W | Window closes and the app quits: Dock icon gone, `pgrep -f "serve --home $H"` prints nothing, `ls "$H"` has no window.sock. | |
| M8 | Relaunch (M1), Cmd-Q, relaunch again | No restored state, no "reopen windows" prompt. `ls ~/Library/Saved\ Application\ State \| grep load-secrets` prints nothing. | |
| M9 | Right-click: on a project name, on an entry, on empty space, in the Search field | No context menu anywhere (no Copy, Look Up, Services, Inspect Element, Reload). In Search, typing, Cmd-A, Cmd-C, Cmd-V work (Edit menu). | |
| M10 | Force-click or three-finger tap on a project name | No Look Up popover, nothing selected (the page is `user-select: none`). | |
| M11 | Drag a file from Finder onto the window; drag a project name towards TextEdit | No drop indicator, nothing changes; nothing is dragged out. | |
| M12 | Safari > Settings > Advanced > "Show features for web developers", then Safari > Develop > (this Mac) | The window's page is not listed. Quit, relaunch with `--inspectable` added: now it is listed (proves the switch works; release builds never pass it). | |
| M13 | Click Reveal on PSQL_URL | A native popover by the button shows the fake value; you cannot select it (drag over it, Cmd-C copies nothing); it closes on a click elsewhere and after 30 s. The status line in the page says it was shown natively. | |
| M14 | Click "+ Add secret" | A native sheet with a text field. Type `it's -- "quoted" teh`: no smart quotes, no em dash, no autocorrect of "teh", no red underline. Save. A passphrase sheet follows (the fake daemon asks for unlock). | |
| M15 | While the passphrase field has focus, in another terminal: `ioreg -l -w 0 \| grep -o '"kCGSSessionSecureInputPID"=[0-9]*'` | Prints the window's pid (secure event input is on; other processes cannot see the keystrokes). Also note: does a Passwords / AutoFill key icon or suggestion appear on the field? **(decides: AutoFill)** | |
| M16 | Type anything, Unlock | Status line: "Saved NEW_SECRET in prod (secret)". `tail -2 "$H/daemon.log"`: the second `set` carries `auth`; the page never saw it. | |
| M17 | Cmd-Shift-5, "Capture Selected Window", click the window; also start a screen recording of the whole screen for 3 s | Note whether the window is excluded, blank, or captured normally (`sharingType = .none`). **(decides: whether to rely on it; README says do not)** | |
| M18 | With the window visible, open Activity Monitor and search "WebKit" | Three processes belong to the window (WebContent, GPU, Networking; their "Responsible" process is Load Secrets) and go away when you Cmd-Q it. Note their memory. | |

### M19 (optional, real Touch ID): the approval panel over the window

This is the interplay README.md §6 analyses: the daemon's helper panel and the system Touch ID sheet appearing
while the window is the active app. It uses the real helper and a Secure Enclave key, so follow
native/helper/README.md "Manual test of se-agree" steps 1 to 4 first (defines `H`, `T`, `req`, `ask`, `unwrap`; use a
different variable name than this file's `H` for the helper path, e.g. `HELPER`).

| # | Do | Expect | Result |
|---|---|---|---|
| a | Window visible (M1). In Terminal: `sleep 4; ask native/helper/snapshots/dev-run.json` then click into the window within the 4 s | The panel appears above the window. Does it take keyboard focus (Return approves, Escape denies, without clicking it first)? **(decides)** | |
| b | Same, press Return, then click the window while the Touch ID sheet is up | The sheet goes away; the helper answers `auth_failed` (systemCancel), which the daemon turns into the passphrase fallback. | |
| c | Same, approve normally | After the sheet closes, which app is active: the window or Terminal? **(decides: whether the window must re-activate itself)** | |
