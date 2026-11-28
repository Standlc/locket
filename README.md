# Locket

`locket` keeps development secrets in an encrypted vault on your Mac and hands them to one program at a time,
so they never sit in `.env` files, shell exports or `ps`. It is built for working with AI coding agents. The rule:

> **You can pre-approve programs using a value, never a value leaving the vault.**

- Secrets belong to **projects**, each associated with one Git repository, and are kept per **environment** (`prod`,
  `staging`, …). A run loads exactly one project and one environment.
- Every use needs a fresh approval (Touch ID, or your passphrase), a short **grant** you gave, or, for an AI agent,
  a **token** you approved for its session.
- Output of `locket run` is **masked** (`[DB_URL]`) wherever an agent could read it.
- A native Mac window shows the whole vault. Values and the passphrase only ever appear in native controls.

Locket requires macOS Ventura 13.5 or later. The app includes the Node runtime for its `locket` command.

## Install

Open the Locket disk image for your Mac, drag **Locket.app** into **Applications**, and open it.
Choose **Locket → Install “locket” Command…** to use the CLI from Terminal. Run `locket --version` to check
the installation. To run from a checkout, see [From a checkout](#from-a-checkout).

Locket checks for stable releases in the background. To check now, choose **Locket → Check for Updates…**.
When the signed download is ready, click **Update and restart** in the notification. Locket locks the
vault, installs the update, and reopens. If you dismiss the notification, the downloaded update can
install when you quit. The bundled `locket` command updates with the app. In an interactive terminal,
the CLI also tells you when a newer version is available.

If you opened a separate vault using `--home` or `LOCKET_HOME`, finish any open approval prompts
and close that vault’s window. Open **Locket.app** from **Applications** and check for updates there.
After the update, reopen the separate vault the way you usually do.

## Walkthrough

### Set up once

    $ locket setup
      New passphrase: ••••••••••••
      Repeat new passphrase: ••••••••••••
      waiting for approval in the Locket panel…      # "Confirm Touch ID", then the system sheet
      vault       ~/Library/Application Support/locket/vault.json
      passphrase  set (recovery and SSH only)
      touch id    enrolled
      next        cd into a repository and run: locket add NAME --env ENV

The passphrase (8 characters or more) is typed on the terminal, never on argv or stdin. It is the recovery and SSH
path; at the Mac, Touch ID (or your login password on a Mac without Touch ID) approves. `locket enroll-touch-id` adds
Touch ID later.

### Add secrets in a cloned repo

    $ git clone git@github.com:acme/api.git && cd api
    $ locket add PSQL_URL --env staging
      "staging" doesn't exist in api yet. Create it? [y/N] y
      Value for PSQL_URL [api/staging]: ••••••••••••••••
      waiting for approval in the Locket panel…      # Add PSQL_URL · api [staging] · Once ▾ → 15 minutes
      created project api for this repo (github.com/acme/api)
      added PSQL_URL to api [staging]
      remembered until 14:37 for api [staging] (writes)  (locket grants ls)
    $ pbpaste | locket add STRIPE_KEY --env staging       # covered by the write grant: no panel
    $ locket env default staging                          # remember staging for api (asks: environment change)

The first secret in a repo creates its project, named after the repo (`api`), associated with that repository
across all its worktrees, with only `prod`. Values come from a masked prompt, from stdin; never from the
command line. `add` refuses to overwrite (use `edit`). Without a terminal, a missing environment is an error that
prints `locket env add staging`.

File secrets and `--file` are no longer supported. Older file entries become ordinary values after unlocking;
their saved contents are preserved. Commands receive the contents directly, instead of a temporary file path.

### The same from the window

    $ cd ~/src/web && locket          # opens the window on a draft: Create project "web" (github.com/acme/web)

Authenticate once when the app opens. Click `+ Environment`, type `staging`, and click Add to save it. Then
**Add secret** opens one dialog with a standard shadcn password input. The eye toggle shows or hides the value you’re typing;
**Save secret** saves it directly. Adding, editing,
moving and deleting need no further authentication in the unlocked app. Reveal and Copy ask for Touch ID every time,
directly in the system prompt. Reveal shows the value as inline text, with an ellipsis when it does not fit; click Hide to mask it again,
or wait 5 seconds. After one minute out of focus, the app locks and asks for Touch ID when you return.
If you cancel, click **Unlock** to try again. Closing the app, locking the vault or Mac, or sleeping also ends the edit session.
`locket` with no arguments opens the window only on a terminal
(scripts get the help); `locket window` opens it from anywhere.

Projects live in the sidebar, with environment tabs above the secret list. A project's only environment is used
automatically; default badges and settings appear when there is more than one. **Settings** holds project and environment
options. **Sessions** shows current approvals and agent access, with individual revocation and a Lock action.
The app follows your Mac's light or dark appearance.

When creating a project, choose its folder. The repository association is automatic and cannot be changed.
If the folder is not a Git repository yet, the project is saved immediately and connects when you run `git init`
in that same folder. Until then, select the project in the app or pass `--project NAME` in the CLI. From the CLI,
`locket project add NAME` uses the current folder. Adding an origin remote later keeps the association intact.

### Import a .env

    $ locket import .env --env staging --dry-run           # names only
    $ locket import .env --env staging
      imported 6 into api [staging] (4 new, 2 replaced)
    $ rm .env && echo .env >> .gitignore

### Run

    $ locket run -- npm test                               # the project's default environment (staging)
      → 8 secrets from api [staging] into npm test
    $ locket run --env prod -- npm run migrate             # prod works the same way: a panel, or a live prod grant
    $ locket run --only PSQL_URL -- node probe.js          # just these names; --strict makes a missing one fatal

When a run needs approval on this Mac, the app opens a standalone window showing the command, working directory,
project, environment and secret names. The window approves this invocation only. Timed approvals from the run window are deprecated.
For repeated runs in an agent session, use `locket request` to choose the secrets and token duration.
After you approve, macOS asks for Touch ID or your login password. If the window times out or can't open,
`locket run` exits before starting the program. It never asks for permission in the terminal.

Commands use `--env` when supplied, otherwise the project's saved default or its only environment. With multiple
environments and no saved default, the command fails with both fixes (`locket run --env staging -- npm test  # once`,
`locket env default staging`). The automatic choice for a single environment is not saved, so adding a second
environment requires a choice. Put `locket run --` in your `package.json` scripts so nobody has to remember it.

The program's stdout and stderr are masked when they are not a terminal: `could not connect to [PSQL_URL]`. At your
own terminal you see what it printed, unless an AI agent is in the process chain; then both streams are masked even
on a terminal. `--no-mask` turns it off. Values shorter than 8 bytes are never masked; `locket ls` flags them.

### A second worktree, a second project with the same name

    $ git worktree add ../api-payments && cd ../api-payments
    $ locket run -- npm test                    # same repo, same project, same live grant: nothing to set up
    $ cd ~/src/other/api && locket add KEY --env prod
      created project other/api for this repo (github.com/other/api)

A repo without a remote is named after its directory. Names are unique ignoring case; `locket project rename`
changes one. `--project NAME` picks any project from any directory, `run` included.

### Let an agent run programs: tokens

An agent asks for exactly what a command needs:

    $ locket request --env staging --only PSQL_URL,STRIPE_KEY --for 1h --as "claude: fix the payment tests"
      waiting for approval in the Locket panel…

The Swift helper opens a separate Electron window for the React token form, even when the vault window is closed.
After you choose Allow, the helper validates your choices and macOS asks you to authenticate.
The token panel shows who asks (`claude (4242) asks for a token`), the project name with an environment badge,
one checkbox per secret and the duration requested with `--for`. Open **Request details** to review the process
chain, the session the token is bound to and any label the requester supplied. You can untick names and choose
15 minutes, 1 hour, 4 hours, until the session exits or a custom duration up to 30 days. Choose Allow to authenticate.
stdout carries only data, one `KEY=value` per line:

    LOCKET_TOKEN=lst_Q2x0…
    LOCKET_TOKEN_ID=5c41e0a2-…
    LOCKET_TOKEN_PROJECT=api
    LOCKET_TOKEN_ENV=staging
    LOCKET_TOKEN_NAMES=PSQL_URL,STRIPE_KEY
    LOCKET_TOKEN_NOT_GRANTED=
    LOCKET_TOKEN_UNTIL=time                  # or session (then EXPIRES is empty)
    LOCKET_TOKEN_EXPIRES=2026-11-08T15:04:05.000Z

Then, inside the same agent session:

    $ LOCKET_TOKEN=lst_Q2x0… locket run -- npm test       # env, project and names from the token; no panel
      → 2 secrets from api [staging] into npm test (token)
      could not connect to [PSQL_URL]: connection refused   # the agent reads masked output

- A token covers `locket run` only, for that project, environment and those entries; never `get`, `export`, copy or
  any write. It is passed only through the environment (no flag) and removed from the program's environment.
- It works only from processes inside the agent's session (kernel-verified: pid, unique id, start time). Copied out
  of a transcript into another terminal it fails: `LOCKET_TOKEN belongs to another session (claude 4242)` (exit 7).
- It ends at expiry, when its session exits, on `locket lock` or screen lock, when the daemon exits, and on revoke.
  An ended token fails at once (exit 7), never with a silent prompt, and says what to do:

      error: LOCKET_TOKEN ended when its session (claude 4242) exited
        locket request --env staging --only PSQL_URL,STRIPE_KEY   # ask for a new token
        env -u LOCKET_TOKEN locket run --env staging -- npm test   # approve this run once instead

- A run that needs a name the token lacks fails with what it does cover (exit 8).
- `--for`: `15m`, `1h` (the default), `4h`, `session`, `<N>m`, `<N>h`, `<N>d`, up to 30 days.
- Tokens need the Secure Enclave key (Touch ID, or the login password), the native helper and this Mac's screen.
  An agent recognised only by an environment marker (Cursor's IDE agent) has no process of its own to bind to and
  gets no token (exit 5); each of its runs asks instead.

`locket grants ls` lists your grants and the agents' tokens; `locket grants revoke ID` (or `--all`) ends them, and
so does the window's Sessions view.

### Inspect

    $ locket ls                   # api  github.com/acme/api  default staging, then names × environments
    $ locket project ls           # every project; * marks the one this directory loads
    $ locket grants ls            # run, write and token grants: who, what, until when
    $ locket log -n 5             # the audit log, with the process chain and agent of each request
    $ locket doctor               # includes how the daemon sees this process: chain, agent, where a token would bind
    $ locket lock                 # ends every grant and token

## The approval rule

The same in every environment, prod included:

| Action | Needs |
|---|---|
| `run` | a fresh approval, or your grant for that project, environment and entries, or an agent token covering them |
| `get --reveal`, `get --copy`, `export`, reveal and copy in the window | a fresh approval every time; no grant or token ever covers them |
| CLI `add`, `edit`, `rm`, `mv`, `import` | a fresh approval, or your write grant for that project and environment |
| CLI `cp`, environment and project changes | a fresh approval |
| adding, editing, deleting, moving and organizing in the native app | the app's authenticated edit session |
| security settings, protectors | a fresh approval |
| listing names, status, grants, revoke, lock | nothing (names are not secret) |

A verified native app uses the system Touch ID prompt directly for its initial unlock and each Reveal/Copy.
Its edit session belongs to that running signed app only; terminal commands and AI agents cannot reuse it.
If lifecycle monitoring is unavailable, the session is limited to 15 minutes.

The CLI uses the approval window for fresh run permissions. Commands such as `get` and `add` can also ask for the
passphrase on the terminal when the panel is unavailable. An eligible write approval offers a duration (Once, 15 minutes, 1 hour, 4 hours, Until the screen locks,
Custom… up to 12 hours). Choosing a longer duration creates a write grant. **Your grants never cover a process chain that contains
an AI agent, or one that cannot be verified**: those requests get Once only, and agents use tokens. Grants and tokens
live in the daemon's memory and end when the vault locks (screen lock, sleep, `locket lock`), when the daemon exits,
on revoke, and when their project or environment is removed.

## Commands

| Command | |
|---|---|
| `locket` / `locket window` | the window (bare `locket` only on a terminal) |
| `locket setup` · `passphrase` · `enroll-touch-id [--remove]` | the vault and its protectors |
| `locket add\|edit NAME [--env E] [--project P]` | store a value |
| `locket rm NAME [--env E] [--yes]` · `mv OLD NEW [--env E]` | one entry; through the default environment they ask first |
| `locket cp NAME --from E --to E2 [--to-project P2] [--replace]` | copy a value inside the vault |
| `locket ls [--env E] [--project P \| --all]` | names, never values |
| `locket get NAME [--env E] (--reveal \| --copy)` | one value, explicitly |
| `locket import FILE [--env E] [--dry-run]` · `export [--env E] --i-know` | dotenv in and out |
| `locket run [--env E] [--project P] [--only A,B] [--strict] [-q] [--no-mask] -- CMD…` | run a program |
| `locket request --env E --only A,B [--for D] [--as LABEL]` | an agent token |
| `locket project ls \| add NAME \| rename OLD NEW \| rm NAME [--yes]` | projects |
| `locket env ls \| add E [--inject-as VAR] \| rename A B \| rm E [--yes] \| default [E]` | environments |
| `locket grants ls \| revoke (ID \| --all)` · `lock` · `log` | grants, tokens, audit |
| `locket settings` · `agent status \| stop` · `doctor` | settings, the daemon, diagnostics |

A directory loads its repository's project, including from nested folders and any worktree. If more than one
project matches an existing repository association, select one with `--project NAME`. There is no scope picker,
scope editing command or scope flag. Each project has exactly one repository association. `env add E --inject-as APP_ENV` also gives the program `APP_ENV=E`.

Exit codes: 0 ok, 1 error, 2 usage, 3 no project or environment selected, 4 wrong passphrase or approval denied, 5 no
way to approve (no terminal, no panel, SSH for a token), 6 `--strict` with a missing entry, 7 token unusable, 8 token
does not cover the run, 130 cancelled. `run` otherwise mirrors the program's exit code.

## Over SSH

Over SSH, `locket run` exits with code 5 if it needs fresh approval. Runs covered by a valid token or grant can proceed.
`locket request` also exits with code 5 because the approval window needs the Mac's screen. Other commands that support
passphrase approval prompt in the terminal. Bare `locket` prints the command summary, and `get --copy` is refused
(the clipboard is the Mac's; use `--reveal`). A daemon started over SSH exits two
seconds after its last request while nothing is live. A tmux session last attached over SSH counts as SSH.

## Limits

What this does not stop, plainly:

- **Agent detection is a heuristic.** Known agent executables (`claude`, `codex`, `cursor-agent`, `gemini`, `aider`,
  `opencode`, by path, name, argv[0] or interpreter script) and environment markers (`CLAUDECODE=1`, `AI_AGENT`, …) in
  the kernel-verified process chain. A renamed binary, an unlisted agent, a stripped marker, or an agent that escapes
  its own process tree (a double fork, `launchctl submit`, typing into a terminal, clicking the window through
  Accessibility) looks like you, and your grants cover it. The lists are editable (`locket settings --agents …
  --agent-markers …`), only from a verified process with no agent in its chain.
- **Masking stops accidents, not exfiltration.** It catches the exact value and common encodings (URL, base64, JSON)
  in stdout and stderr. A program run with your secrets can do anything with them: `sh -c 'curl -d "$DB_URL" …'`.
  Approving a token is approving whatever the agent will run; keep the names and the duration small.
- **Process binding does not stop code inside the session.** A token works for anything in the agent's process tree
  that gets hold of it: its subagents, a test suite or an install script it starts, anything that reads the token
  from the transcript, the inline command, or the running `locket run`'s environment.
- **A panel can be imitated.** Code running as you can show a panel that looks like ours and use the Secure Enclave key
  in the vault file; our helper refuses to show panels for anything but the locket daemon, which stops only the
  cheap version. Trust whether you expected a panel at that moment, and deny one you did not cause.
- **Repository associations are not a boundary**: code running as you can `cd` anywhere or pass `--project`. They select the project
  and make unexpected access visible in the panel and the audit log.
- **Code running as you can change locket itself** when its files are writable by you (an npm prefix in your
  home), or attach a native debugger when Developer Tools access is enabled; the next approval then unlocks into that
  code. The daemon refuses Node's own debugger (the signal that opens it does nothing, and an open one ends the
  daemon). Install where only an administrator can write if that matters to you.
- **The helper shows its panels only to the daemon of its own installation**, started as `node <entry>` with no
  `NODE_OPTIONS` or `DYLD_*`. A pnpm or Yarn PnP layout whose real paths do not match, or a daemon started any other
  way, cannot open the approval window. Runs needing approval and token requests then exit with code 5.
- Names, value lengths and metadata are readable by anyone who can read the 0600 vault file; values are not.
- Anything running as you can read a running program's environment.
- Not verified by a person yet (scripts/manual-test.sh): whether the Touch ID panel takes keyboard focus over the
  window on every macOS 13-26 (the "M19 gate"), AutoFill on the window's passphrase field, and screen-capture
  exclusion of the window (not relied upon). The downloadable app requires Developer ID signing and notarization.

## Files

Existing installations keep using their vault in `~/Library/Application Support/load-secrets/`.

New installations store their data in `~/Library/Application Support/locket/` (`LOCKET_HOME` overrides it): `vault.json`
(0600), `backups/` (the last five versions), `audit.jsonl` (every request: time,
operation, project, environment, command, names, outcome, process chain, agent; never values), `agent.log` (one line
per request, never bodies), the daemon's `agent.sock`, and the window's `window.json`. `locket log` reads the audit
log without starting the daemon.

## From a checkout

For UI development (macOS, Command Line Tools and Node 22.12+):

    npm install
    npm run dev

This opens **Locket — Development** with Vite on `http://127.0.0.1:5173/dev.html`. Edit React components or
CSS in `src/window/ui/` to see changes immediately; React Fast Refresh preserves component state when possible.
The native host builds automatically on first use. Restart the command after Swift or daemon changes; changed
Swift sources are rebuilt automatically. Close the window or press Ctrl-C to stop Vite, the window and its agent.

`npm run dev` signs the app, helper, and activation addon ad hoc by default, so local builds need no Keychain
signing approval. The dev helper verifies the app by its code hash. To test Team ID verification and library
validation, set `CODESIGN_IDENTITY` to your signing certificate name.

The dev vault is separate and persistent at `.tmp-dist/window-dev/`: set it up once in the window. Use
`npm run dev -- --port 5174` for a different port, or `--home /tmp/lsdev` for another dev vault. The regular vault
is refused in this mode. Use the window opened by the command to review UI changes. Run `npm test` for backend
and CLI coverage and `npm run typecheck` to check TypeScript across the project.

In a second terminal in this checkout, add data to the same dev vault:

    npm run dev:cli -- setup                       # only if not already set up in the window
    npm run dev:cli -- add API_KEY --env dev        # prompts for the value and approval
    npm run dev:cli -- ls --all

`dev:cli` defaults to the dev app's vault and prints its path before running. An explicit `LOCKET_HOME`
overrides it: if the window uses `--home /tmp/lsdev`, use
`LOCKET_HOME=/tmp/lsdev npm run dev:cli -- …`. Ordinary `locket` commands still use the regular vault unless
you set that variable. Before 2026-11-14, `dev:cli` also defaulted to the regular vault; data added then stays there.

The UI has shadcn Button, Input, Textarea and Badge components with Lucide icons. See
[the component guide](src/window/ui/components/README.md) to add more.

For the regular CLI and packaged app:

    npm install && npm run build && npm link     # `locket` on your PATH, from dist/
    npm run typecheck && npm test                # the tests never touch your real vault, panel or clipboard

The native parts (Command Line Tools only; each build writes its pinned hashes into `src/native/`):

    bash native/window/build.sh                                    # signed apps and their code-identity pins
    bash native/helper/build.sh                                    # helper embeds those app pins; build second
    bash native/helper/test.sh                                     # no UI
    bash native/window/test.sh --no-build                           # offscreen; uses matching signed bundles
    npm run build:window                                            # only the window's page (esbuild)
    npm run build                                                   # refresh compiled native hashes after builds

`npm run dev:cli -- <command>` runs the CLI from TypeScript source against the dev vault by default.

A checkout uses the dev builds (`native/helper/bin`, `native/window/bin`, bundle id `com.locket.window.dev`)
and, from source, the daemon as `node --import <tsx loader> src/agent/main.ts`. What only a person can check (the
panels, Touch ID, the window, Claude Code, screen lock, SSH) is walked through by
`bash scripts/manual-test.sh` in throwaway homes; it never builds `dist/` or touches your real vault.

## Publishing an update

Keep the version in `package.json`, `HelperInfo.version` in `native/helper/Sources/Protocol.swift`,
and both bundle version fields in `native/helper/Info.plist` in sync. Sign successive releases
with the same Apple Developer ID team and bundle identifier. Set `CODESIGN_IDENTITY` to the
Developer ID Application identity and `LOCKET_NOTARY_PROFILE` to the notarytool keychain profile,
then run `npm run build:app -- --arch both`.

Use a stable release tag matching `package.json`, such as `v1.2.3` or `1.2.3`. Attach all four
artifacts from the corresponding directories under `.tmp-dist/app-release/` and publish the
release as the latest stable version on the public [Locket GitHub Releases page](https://github.com/Standlc/locket/releases).

| Mac | First installation | In-app update |
| --- | --- | --- |
| Apple silicon | `Locket-1.2.3-arm64.dmg` | `Locket-1.2.3-darwin-arm64.zip` |
| Intel | `Locket-1.2.3-x64.dmg` | `Locket-1.2.3-darwin-x64.zip` |

Electron’s update service uses the `-darwin-` and architecture markers to select the ZIP for each Mac.
Keep the generated archive names when uploading. [Electron update asset naming](https://github.com/electron/update.electronjs.org#macos-assets)

For distributions that supply a Squirrel.Mac feed, pass `--update-feed URL` when building the app.
That build checks the configured feed for its updates.

## License

MIT
