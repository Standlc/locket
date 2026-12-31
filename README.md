# Locket

Locket keeps development secrets in an encrypted vault on your Mac. Use `locket run -- <command>`
to load one Git project’s secrets into a child process for a single run. You can keep the values
out of your shell profile and the repository’s `.env` files.

For an AI coding agent, you can approve specific secret names for repeated runs in its session.
Reading a value with Reveal, Copy, or Export requires fresh approval each time. Locket masks
matching values in command output by default when it detects an agent. The program itself
receives the values and can use them. See [Limits](#limits).

## Install

Locket 0.5.1 is available for Apple silicon Macs running macOS Ventura 13.5 or later.
Download the [signed disk image](https://github.com/Standlc/locket/releases/download/v0.5.1/Locket-0.5.1-arm64.dmg).
You can also run Locket [from a checkout](#from-a-checkout).

1. Open the disk image and drag **Locket.app** onto the **Applications** shortcut.
2. Open **Locket.app** from Applications. To use it in Terminal, choose **Locket → Install “locket” Command…**.
3. Run `locket --version` in Terminal. The command at `/usr/local/bin/locket` uses the Node runtime bundled with the app.

## Quick start

In a terminal on your Mac, open a Git repository where you want to use a secret.
Run `locket setup` once to create your vault if you haven’t already set it up in the app.

```sh
locket add API_KEY --env staging
locket run --env staging --only API_KEY --strict -- sh -c 'test -n "$API_KEY"'
```

Confirm creation of `staging` if prompted, then enter a nonempty value at the masked prompt.
Approve the run in the Locket window. The example exits successfully when the child shell receives
`API_KEY`, without printing its value. Replace everything after `--` with your own command.

## Updates

Locket checks for stable releases in the background. To check now, choose **Locket → Check for Updates…**.
When the signed download is ready, click **Update and restart** in the notification. Locket locks the
vault, installs the update, and reopens. If you dismiss the notification, the downloaded update can
install when you quit. The bundled `locket` command updates with the app. In an interactive terminal,
the CLI also tells you when a newer version is available.

If you opened a separate vault using `--home` or `LOCKET_HOME`, finish any open approval prompts
and close that vault’s window. Open **Locket.app** from **Applications** and check for updates there.
After the update, reopen the separate vault the way you usually do.

If you use 0.5.0, update to 0.5.1. From 0.5.1, the app and the `locket` command check that they are
talking to the genuine Locket agent before they send it anything, including your passphrase. The one
exception is `locket agent stop`, which can send a stop request, with no secret in it, to an agent it cannot check.
In 0.5.0, choose **Locket → Check for Updates…**. Before it installs 0.5.1, the app stops the agent
of its vault. It does not stop the agent of a separate vault. For each separate vault, close its window,
then run `LOCKET_HOME=/path/to/vault locket agent stop` before you update. An open window starts the agent
again. To install 0.5.1 from the disk image instead, quit Locket and run `locket agent stop` first. Then do
the same for each separate vault. If you did not install the `locket` command, use the copy inside the app
in its place: `/Applications/Locket.app/Contents/Resources/bin/locket`.

If 0.5.1 reports “could not authenticate the agent”, an agent from 0.5.0 is probably still running.
Do not switch to an older copy of Locket to get around it, because older copies do not check the agent.
Close every window of the older version, run the `agent stop` command shown with the error, then try again.
If the agent does not stop, restart your Mac. Either way ends the old agent and its remembered approvals.
Your encrypted vault stays on disk.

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
      remembered until 14:37 for api [staging] (writes) from zsh (4242)  (locket grants ls)
    $ pbpaste | locket add STRIPE_KEY --env staging       # same shell, covered by the write grant: no panel
    $ locket env default staging                          # remember staging for api (asks: environment change)

Adding the first secret creates a project named after the repo (`api`), shared across its worktrees.
New projects start with `prod`. At a terminal, `add` offers to create a missing environment. In scripts,
create it first with `locket env add staging`. Supply values at the masked prompt or through stdin.
Use `locket edit` to replace an existing value.

File secrets and `--file` are no longer supported. Older file entries become ordinary values after unlocking;
their saved contents are preserved. Commands receive the contents directly, instead of a temporary file path.

### Manage secrets in the app

    $ cd ~/src/web && locket          # opens the window on a draft: Create project "web" (github.com/acme/web)

A draft shows the repository or folder it will be tied to, beside its name and in its Add secret and Add an
environment forms. Check it before you create the project. Control and format characters, line and paragraph
separators, and blank Hangul fillers in it show as �. If `locket` suggests a draft for another repository or folder
(another scope), the new draft replaces the old one. A suggestion for the same repository or folder keeps the draft as
you left it. While one of these forms is open, the window shows what `locket` asks for only after you close the form,
so the form keeps what you typed.

Unlock the app, choose a project, and select its environment tab. To create an environment, click
**+ Environment**, enter its name, and click **Add**. Choose **Add secret**, enter a name and value,
and click **Save secret**. Each row shows the date the entry was last updated, or its creation date
if it has never been updated.

Click a secret’s name to copy the name. Click the masked value to copy the value, or the eye to
reveal it inline. Copying or revealing a stored value asks for fresh authentication. A revealed
value hides after five seconds or when the window loses focus. You can add, edit, move, and delete
entries during the unlocked edit session. After a minute away, the app locks and asks you to unlock
it when you return. Closing the app, locking the vault or Mac, or putting the Mac to sleep also ends the session.
`locket` with no arguments opens the window only on a terminal
(scripts get the help); `locket window` opens it from anywhere.

Projects live in the sidebar, with environment tabs above the secret list. Locket automatically selects
a project’s only environment. Use **Settings** to manage projects and environments, including the default
when there are several. **Sessions** lists current approvals and agent access and lets you revoke them or lock the vault.
The app follows your Mac's light or dark appearance.

When creating a project, choose its folder. The repository association is automatic and cannot be changed.
If the folder is not a Git repository yet, the project is saved immediately and connects when you run `git init`
in that same folder. Until then, select the project in the app or pass `--project NAME` in the CLI. From the CLI,
`locket project add NAME` uses the current folder. Adding an origin remote later keeps the association intact.

### Import a .env

In an existing project, click **Import**, choose a dotenv file, and select the destination
environment. The preview flags names that already exist and entries with empty values.
Edit or remove rows before confirming. Importing replaces matching entries in that environment.

From the CLI, preview the names first, then import the file.

    $ locket import .env --env staging --dry-run           # names only
    $ locket import .env --env staging
      imported 6 into api [staging] (4 new, 2 replaced)
    $ locket ls --env staging

### Run

    $ locket run -- npm test                               # the project's default environment (staging)
      → 8 secrets from api [staging] into npm test
    $ locket run --env prod -- npm run migrate             # select prod for this invocation
    $ locket run --only PSQL_URL -- node probe.js          # just these names; --strict makes a missing one fatal

When a run needs approval on this Mac, the app opens a standalone window showing the command, working directory,
project, environment and secret names. Approval in this window covers one invocation.
A long command says how many lines continue below it. Approve stays off until you scroll to the end of the command.
It also waits until each of these has been fully on screen, at once or while scrolling: the title, the requesting
processes, the working directory, the command box, the project and environment, and any warning about the requester. In
a window that fits, they are on screen at once.
In a token request, Allow waits the same way for the title, the count of secrets and the duration, with its custom
amount and unit when shown. Neither waits for the lists of secret names. The run window's title and the token
request's count say how many secrets are asked for.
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
If a program pauses for over a second partway through a value, the label appears early. Rarely, that label replaces
ordinary text that only began like a value, such as a prompt ending in `https://`.

### A second worktree, a second project with the same name

    $ git worktree add ../api-payments && cd ../api-payments
    $ locket run -- npm test                    # uses the same project and default environment
    $ cd ~/src/other/api && locket add KEY --env prod
      created project other/api for this repo (github.com/other/api)

A repo without a remote is named after its directory. Names are unique ignoring case; `locket project rename`
changes one. `--project NAME` picks any project from any directory, `run` included.

### Let an agent run programs: tokens

To give Codex and Claude Code the instructions for this project, open the project’s **Settings** in Locket,
click **Add agent skill…**, and select the checkout to use. From a terminal in the repo you can also run
`locket skill install`. Commit `.agents/skills/locket` and `.claude/skills/locket` to share the skill. Agents read
its short `SKILL.md` first, and open the files in `references` only when they need more. Installing the skill grants no
access to secrets.

If a later version of Locket changes the skill, delete both folders and install it again. Locket never overwrites a
skill file that is already there.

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

    LOCKET_TOKEN=locket_Q2x0…
    LOCKET_TOKEN_ID=5c41e0a2-…
    LOCKET_TOKEN_PROJECT=api
    LOCKET_TOKEN_ENV=staging
    LOCKET_TOKEN_NAMES=PSQL_URL,STRIPE_KEY
    LOCKET_TOKEN_NOT_GRANTED=
    LOCKET_TOKEN_UNTIL=time                  # or session (then EXPIRES is empty)
    LOCKET_TOKEN_EXPIRES=2026-11-08T15:04:05.000Z

Then, inside the same agent session:

    $ LOCKET_TOKEN=locket_Q2x0… locket run -- npm test       # env, project and names from the token; no panel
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

`locket grants ls` lists your grants, with the shell each one is bound to, and the agents' tokens;
`locket grants revoke ID` (or `--all`) ends them, and so does the window's Sessions view.

### Inspect

    $ locket ls                   # api  github.com/acme/api  default staging, then names × environments
    $ locket project ls           # every project; * marks the one this directory loads
    $ locket grants ls            # run, write and token grants: which session, what, until when
    $ locket log -n 5             # the audit log, with the process chain and agent of each request
    $ locket doctor               # includes how the daemon sees this process: chain, agent, where a token would bind
    $ locket lock                 # ends every grant and token

## The approval rule

The same in every environment, prod included:

| Action | Needs |
|---|---|
| `run` | a fresh approval, or your grant for that project, environment and entries from the same shell, or an agent token covering them |
| `get --reveal`, `get --copy`, `export`, reveal and copy in the window | a fresh approval every time; no grant or token ever covers them |
| CLI `add`, `edit`, `rm`, `mv`, `import` | a fresh approval, or your write grant for that project and environment from the same shell |
| CLI `cp`, environment and project changes | a fresh approval |
| adding, editing, deleting, moving and organizing in the native app | the app's authenticated edit session |
| security settings, protectors | a fresh approval |
| listing names, status, grants, revoke, lock | nothing (names are not secret) |

A verified native app uses the system Touch ID prompt directly for its initial unlock and each Reveal/Copy.
Its edit session belongs to that running signed app only; terminal commands and AI agents cannot reuse it.
If lifecycle monitoring is unavailable, the session is limited to 15 minutes.

The CLI uses the approval window for fresh run permissions. Commands such as `get` and `add` can also ask for the
passphrase on the terminal when the panel is unavailable. An eligible write approval offers a duration (Once, 15
minutes, 1 hour, 4 hours, Until the screen locks, Custom… up to 12 hours). Choosing a longer duration creates a write
grant.

A grant is bound to the process that ran the approved `locket` command, usually your shell. It covers later
commands from that process and the programs it starts, such as a script. When a script runs the approved command,
the grant is bound to that script and ends with it. Another terminal tab is asked again. So is a process that left
that shell's session, for example through a double fork, `launchctl submit`, `open -a Terminal` or a new tmux window.

The approval is Once only when the process that ran `locket` is launchd, when its own parent is launchd, or when its
executable is inside an app bundle (its path contains `.app/Contents/`). Examples are a tmux server running
`tmux new-window 'locket add KEY'`, an app that runs `locket` itself, a shell that launchd adopted after its parent
exited, and a VS Code task, which runs from the VS Code helper process that also hosts every VS Code terminal. A grant
bound to such a process could cover commands that do not come from your shell. A shell in a VS Code terminal still
gets durations, because the shell ran `locket`. So does Python, which often runs from inside `Python.app`. Other
tools inside an app bundle, such as Xcode's `make`, get Once only, and so does a process whose executable path cannot
be read. **Your grants never cover a process chain that contains an AI agent, or one that cannot be verified**:
those requests get Once only, and agents use tokens. Grants and tokens live in the daemon's memory. They end when the
vault locks (screen lock, sleep, `locket lock`), when the daemon exits, on revoke, and when their project or
environment is removed. A grant also ends when the process it is bound to exits.

## Commands

| Command | Purpose |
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
| `locket request --env E --only A,B [--project P] [--for D] [--as LABEL]` | request an agent token |
| `locket skill install` | add the repo skill for Codex and Claude Code |
| `locket project ls \| add NAME \| rename OLD NEW \| rm NAME [--yes]` | projects |
| `locket env ls \| add E [--inject-as VAR] \| rename A B \| rm E [--yes] \| default [E]` | environments |
| `locket grants ls \| revoke (ID \| --all)` · `lock` · `log` | grants, tokens, audit |
| `locket settings` · `agent status \| stop` · `doctor` | settings, the daemon, diagnostics |

A directory loads its repository's project, including from nested folders and any worktree. If more than one
project matches the repository, select one with `--project NAME`. Like Git, Locket ignores a repository whose folder,
`.git` or Git directory belongs to another user account. Locket also ignores it when a worktree's shared Git directory
belongs to another account, or when its `config` or `commondir` file belongs to anyone but you or root. Git's
`safe.directory` setting does not change this. Such a repository's folder, and every folder inside it that is not in
a repository of your own, loads no project. Use `--project NAME` there.
To pass the environment name to a program alongside its secrets, create the environment with
`locket env add staging --inject-as APP_ENV`. Runs in that environment receive `APP_ENV=staging`.

Exit codes: 0 ok, 1 error, 2 usage, 3 no project or environment selected, 4 wrong passphrase or approval denied, 5 no
way to approve (no terminal, no panel, SSH for a token), 6 `--strict` with a missing entry, 7 token unusable, 8 token
does not cover the run, 130 cancelled. `run` otherwise mirrors the program's exit code.

### Names Locket refuses

Some variables control which code programs load or run, or which certificates they trust. Locket refuses them as
secret names and as `--inject-as` variables. The list includes:

- which programs run and what shells read first: `PATH`, `SHELL`, `BASH_ENV`, `ZDOTDIR`, `DEVELOPER_DIR`
- code and options a runtime or tool loads: `NODE_OPTIONS`, `NODE_PATH`, `PYTHONPATH`, `PYTHONUSERBASE`, `RUBYOPT`,
  `PERL5OPT`, `JAVA_TOOL_OPTIONS`, `LD_PRELOAD`, every `DYLD_*`, `OPENSSL_CONF`, `OPENSSL_MODULES`, `MAKEFLAGS`,
  `MAKEFILES`
- where configuration is read: `HOME`, `XDG_CONFIG_HOME`, `GIT_DIR`, `GIT_COMMON_DIR`, `GIT_TEMPLATE_DIR`, every
  `GIT_CONFIG*`
- commands other programs run: `GIT_SSH_COMMAND`, `PAGER`, `GIT_PAGER`, `GIT_EXTERNAL_DIFF`, `LESSOPEN`
- which certificates are trusted: `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE` and similar
- in any letter case, because npm reads its settings that way: `npm_config_script_shell`, `npm_config_node_options`,
  `npm_config_git`, `npm_config_node_gyp`, `npm_config_userconfig`, `npm_config_globalconfig`, `npm_config_prefix`,
  `npm_config_strict_ssl`, `npm_config_ca` and `npm_config_cafile`

`src/denied-names.ts` has every refused name, with the reason for each. The list does not cover every variable that can
make a program run code. Common settings such as `NODE_ENV`, `HTTPS_PROXY`, `EDITOR`, `BUNDLE_GEMFILE` and `LD_SDK_KEY` are
allowed, although some of them can: git runs `EDITOR` as a command, and Bundler runs the Ruby code in the file
`BUNDLE_GEMFILE` names.

Many of these names hold harmless settings, such as `NODE_OPTIONS=--max-old-space-size=4096`. Keep such a setting
outside Locket. `locket run` passes your shell's environment to the program, so set it in the shell, or on the command:

    $ export NODE_OPTIONS=--max-old-space-size=4096        # in the shell, or its startup file
    $ locket run -- env NODE_OPTIONS=--max-old-space-size=4096 npm run dev

macOS drops `DYLD_*` variables set in the shell when it starts `locket`, so set those on the command.

Other processes can see a command line, so use this for settings only. Store a secret under another name.

`add`, `mv`, `cp`, `import` and the app refuse to create a secret with such a name. An import file that contains one
is refused whole. The file may hold your only copy of the setting: save it before you remove its line, then import
again. Import skips commented-out lines.

A vault that already holds such a secret still opens, but `locket run` refuses an environment that would inject it. To
keep a setting, read its value, remove the entry, then set it as above:

    $ locket get NODE_OPTIONS --env staging --reveal       # prints the value: save it first
    $ locket rm NODE_OPTIONS --env staging

If it is a secret, rename it with `locket mv` instead. For an environment that injects such a variable, use
`locket env add E --no-inject-as` or choose another variable.

## Over SSH

Over SSH, `locket run` exits with code 5 if it needs fresh approval. Runs covered by a valid token or grant can proceed.
`locket request` also exits with code 5 because the approval window needs the Mac's screen. Other commands that support
passphrase approval prompt in the terminal. Bare `locket` prints the command summary, and `get --copy` is refused
(the clipboard is the Mac's; use `--reveal`). A daemon started over SSH exits two
seconds after its last request while nothing is live. A tmux session last attached over SSH counts as SSH.

## Limits

- **An approved program receives the actual values.** It can write them to files or send them over the network.
  Output masking replaces matching values of at least eight bytes and common encodings such as URL, base64,
  and JSON in the streams Locket masks. Other processes running as you may also read the program’s environment.
- **Refused names are a guard, not a sandbox.** The list covers common runtimes and tools. A name that is not on
  the list can still make a program run code. A program that receives a secret can still do anything with it.
- **A token covers commands in one session.** Any process in that agent’s session that obtains the token can
  use it, including a subagent or a test script. Choose the names and duration with those commands in mind.
- **Agent detection is a heuristic.** Locket looks for known executables and environment markers in the process
  chain. An unrecognized agent can look like an ordinary shell. If you start it from a shell that holds a grant, that
  grant covers it. Inspect detection with `locket doctor`. A verified shell outside an agent session can change the
  lists with `locket settings`.
- **A grant covers everything that runs in its shell.** That includes code you run there after an agent changed it,
  such as a script or a file watcher like `npm run dev`. A process that can type into that terminal can also use the
  grant, for example AppleScript `do script` into that tab or `tmux send-keys` into that pane. Keep grants short, and
  run `locket lock` when you leave such a session.
- **Repository associations select the project.** A caller can select another with `--project`. Review the
  project and environment in the approval window. Both appear in the audit log.
- **Local agent connections.** In signed builds with authenticated connections, the app and bundled CLI
  verify the daemon's signing identity, launcher and vault directory before sending a request. Only `locket agent stop`
  also contacts a daemon it cannot verify, with a stop request that holds no secret. The daemon
  also checks the receiving process before it releases values or an agent token. Use the app and CLI from
  the same installed copy of Locket.
- **Approve prompts you expect.** The packaged Swift helper verifies the bundled daemon and signed app before
  showing a panel. Other software running as you can still present a lookalike prompt. Writable checkout files
  and native debugger access also affect which code you can trust.
- **Rollback is caught only while the daemon runs.** The daemon refuses an older copy of the vault file, but it
  remembers the newest one only in memory. The daemon exits on its own after 30 minutes without a request while no
  grant, token or app edit session is live, or after two seconds if it was started over SSH.
  `locket settings --idle-minutes` changes the 30 minutes. The daemon also exits on `locket agent stop`, when the app
  installs an update, and when you log out or restart the Mac. After it exits, software running as you can put back
  an older copy, such as one from `backups/`, and Locket accepts it without a warning. Deleted secrets, old values and
  older settings come back. So does an old passphrase or Touch ID key if the copy predates the change. Such software
  need not wait: it can stop the daemon at any time without approval, with `locket agent stop` or a signal. A running
  daemon also has nothing to compare against until it first unlocks the vault. So this check catches a file replaced
  while a daemon that has unlocked the vault is running. It does not stop software running as you from rolling the
  vault back.
- **Vault metadata is visible on disk.** Anyone able to read the vault file can see names, value lengths, and
  project metadata. Secret values are encrypted. Revealing a value displays it on screen, where it may be captured.

## Files

Locket stores its data in `~/Library/Application Support/locket/` (`LOCKET_HOME` overrides it): `vault.json`
(0600), `backups/` (the last five versions), `audit.jsonl` (every request: time,
operation, project, environment, command, names, outcome, process chain, agent; never values), `agent.log` (one line
per request, never bodies), the daemon's `agent.sock`, and the window's `window.json`. `locket log` reads the audit
log without starting the daemon. The file keeps each command exactly as it ran. `locket log`, `grants ls`,
`project ls`, `ls`, `doctor`, `agent status`, the approval header in the terminal, and error messages and notes show
control and invisible formatting characters as `�`. Joiners and soft hyphens count as invisible, so some emoji and
some words in scripts such as Persian show a `�` there. A tab shows as a space. A newline or carriage return inside a
name, command or path shows as `↵`, and in `ls` notes as a space. Error messages keep their newlines, so a newline in
a name or path that one quotes can start a new line. A no-project or ambiguous-project error shows a newline in the
folder and repositories it lists as `↵`. The `locket run` banner prints the command as you gave it. An error about an
unknown option or command quotes it as you typed it.

Opened from Finder or the Dock, the app always uses this folder in your account's home folder, even when `HOME`
points elsewhere. A window on any other vault, opened with `--home` or `LOCKET_HOME`, says so. Its title and the
unlock, setup and passphrase prompts show the vault's folder. The sidebar says **Separate vault**, with the folder
shown when you point at it.

## From a checkout

On macOS with the Xcode Command Line Tools and Node.js 22.12 or later, run these commands from the repository root.

    npm ci
    npm run dev

This runs the Electron binary from `node_modules`. Vite serves the UI on `http://127.0.0.1:5173/dev.html`
or the next free port. The first run builds the native helper and activation addon. Later runs reuse them
until their sources change. No signing certificate or custom Electron bundle is needed.

- React Fast Refresh and CSS updates handle edits in `src/window/ui/`.
- Approval sheets pick up changes the next time they open, including changes to shared controls.
- Editing the main window's preload reloads the page. Editing the main process restarts Electron.
- Add `--watch-agent` or `--watch-helper` after `npm run dev --` to watch the daemon or Swift helper.
  Restarting the daemon locks the dev vault. Press Ctrl-C to stop the session.

Use test secrets in development. The dev helper trusts the local checkout and checks that the window
and agent use the same separate vault. Packaged apps still require signature verification.

Set up the dev vault once in the window. It persists at `.tmp-dist/locket-dev/` and is shared by
`npm run dev:cli`. In a second terminal in this checkout, try the CLI against that vault.

    npm run dev:cli -- setup                       # only if not already set up in the window
    npm run dev:cli -- add API_KEY --env dev        # prompts for the value and approval
    npm run dev:cli -- ls --all

To use another port or dev vault, run `npm run dev -- --port 5174 --home /tmp/lsdev`.
Point the CLI at that same vault with `LOCKET_HOME=/tmp/lsdev npm run dev:cli -- ls --all`.
The CLI prints its vault path before running. `npm run dev:cli` runs the CLI from a wrapper process, and a grant
is bound to that wrapper. So a grant approved through `npm run dev:cli` ends when that command ends.

The UI has shadcn Button, Input, Textarea and Badge components with Lucide icons. See
[the component guide](src/window/ui/components/README.md) to add more.

Run `npm run typecheck` and `npm test` for automated checks. On a Mac, `npm test` also lays out the
approval windows in a hidden Electron, which shows nothing on screen. To compile the standalone CLI into
`dist/`, run `npm run build`. The [manual test script](scripts/manual-test.sh) walks through
Touch ID, approval windows, screen lock, and SSH on a Mac using temporary vaults.
For the packaged app and its bundled CLI, follow [Publishing an update](#publishing-an-update).

## Publishing an update

Keep one version in all of these places:

- the root `package.json`
- `HelperInfo.version` in `native/helper/Sources/Protocol.swift` and both bundle version fields in
  `native/helper/Info.plist`
- `HostInfo.version` in `native/window/Sources/Options.swift` and both bundle version fields in
  `native/window/Info.plist`
- `version` in `packages/darwin-arm64/package.json` and `packages/darwin-x64/package.json`
- the two `optionalDependencies` pins in step 7 and the expected output in step 8 of
  [the npm package guide](packages/README.md)
- both root `version` fields in `package-lock.json`
- the version and the download link in [Install](#install)
- `version` in `packaging/homebrew/locket.rb`
- [the helper guide](native/helper/README.md) and the checks in `native/helper/test.sh`

`native/helper/build.sh` and `native/window/build.sh` refuse to build when the versions they read
differ. `test/smoke.test.ts` runs both version checks without building. It also checks that the
other places in this list match `package.json`.

Sign successive releases with the same Apple Developer ID team and bundle identifier.
Set `CODESIGN_IDENTITY` to the Developer ID Application identity and `LOCKET_NOTARY_PROFILE` to
the notarytool keychain profile, then run `npm run build:app -- --arch arm64` from a clean
checkout for Apple silicon.
Use `--arch both` for a release that also ships an Intel build.

The build checks the Electron download against the checksum in the `electron` package that
`package-lock.json` pins. It also hashes the copy it packages and compares that hash with the pin.
A download that does not match stops the build, even from a mirror set with `ELECTRON_MIRROR`.
The build stops before building anything if `ELECTRON_CUSTOM_VERSION`, `ELECTRON_CUSTOM_DIR`,
`ELECTRON_CUSTOM_FILENAME` or `ELECTRON_NIGHTLY_MIRROR` is set. This includes their `npm_config_`
and `npm_package_config_` forms, which npm sets from `.npmrc` and `package.json`.

The build creates a temporary Python environment for the DMG installer tools and installs their
pinned dependencies. It verifies the app inside both the DMG and the update ZIP. It then records
the archive checksums and the update feed in `.tmp-dist/app-release/<arch>/build-info.json`.

Use a stable release tag matching `package.json`, such as `v1.2.3` or `1.2.3`. Attach the DMG and
update ZIP for each architecture you built from `.tmp-dist/app-release/` and publish the
release as the latest stable version on the public [Locket GitHub Releases page](https://github.com/Standlc/locket/releases).

Keep the version change off the public `main` branch until the release is out. The download link in
[Install](#install) does not work before then.

1. Build from the exact commit you will release. `build-info.json` records it as `commit`, and `dirty` must be `false`.
2. Tag that commit and push only the tag.
3. Publish the release for that tag, with its archives attached.
4. Open the download link in [Install](#install) to check it, then push `main` without rewriting the tagged commit.
5. Copy `packaging/homebrew/locket.rb` to the Homebrew tap, then fill in the checksum of each disk image you released.
   Without an Intel build, limit the cask to Apple silicon.

| Mac | First installation | In-app update |
| --- | --- | --- |
| Apple silicon | `Locket-1.2.3-arm64.dmg` | `Locket-1.2.3-darwin-arm64.zip` |
| Intel | `Locket-1.2.3-x64.dmg` | `Locket-1.2.3-darwin-x64.zip` |

Electron’s update service uses the `-darwin-` and architecture markers to select the ZIP for each Mac.
Keep the generated archive names when uploading. [Electron update asset naming](https://github.com/electron/update.electronjs.org#macos-assets)

For distributions that supply a Squirrel.Mac feed, pass `--update-feed URL` when building the app.
That build checks the configured feed for its updates. Setting `LOCKET_UPDATE_FEED` in the build's
environment does the same, so unset it for a GitHub release. The build prints the feed it uses
and records it in `build-info.json`.

## License

MIT
