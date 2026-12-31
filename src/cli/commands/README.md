One file per command group (ARCHITECTURE §16). Each exports `register(program: Command, deps: CliDeps): void`;
`CliDeps` (main.ts) is the only way a command reaches the agent, the terminal, the clipboard, a child process or the
window, so tests replace it with fakes.

- window.ts    bare `locket` (the window on a terminal; the CLI summary over SSH or without a window; the help
               otherwise, first line `open the window: locket window`) and `locket window`
- setup.ts     setup | passphrase | enroll-touch-id [--remove]

- secrets.ts   add | edit | rm | mv | cp | ls | get
- transfer.ts  import | export
- run.ts       run (nested pass-through, LOCKET_TOKEN through unlock.ts, masking, the agent flag)
- request.ts   request (`--for` parsing, the KEY=value stdout block)
- skill.ts     skill install | show (repository instructions and the guide bundled with this CLI)
- project.ts   project ls | add | rename | rm (and the "delete its secrets too?" question env rm shares)
- env.ts       env ls | add | rename | rm | default
- grants.ts    grants ls | revoke, lock (grants and tokens)
- log.ts       log (reads audit.jsonl; never contacts the agent)
- agent.ts     agent status | stop, settings, doctor
- shared.ts    resolveTarget / chooseEnv (the client-side checks of ARCHITECTURE §13: auto-creation of the repo's
               project, the missing-environment question), importEntries, repository labels and output helpers

Output: `log`, `grants ls`, `project ls`, `ls`, `doctor`, `agent status`, the repository labels (repositoryText),
request's `until NAME (PID) exits` and the terminal approval header (unlock.ts) pass each string that a caller or
another process chose (a command, a process name or chain, an agent or token label, a requester, a path, a repository
identity, notes, any audit field) through `displaySafe` (cli/format.ts) before printing it and before adding colour,
so it cannot move the cursor, rewrite a line or reorder it. Names that match NAME_RE, ENV_NAME_RE or PROJECT_NAME_RE
need nothing. `ui.error` and `ui.note` apply it to every line themselves; an error message therefore carries no
colour. `ui.error` splits the message at each `\n` first, so a `\n` inside a value that the message quotes starts a
new line. selectProject (projects.ts) shows each `\n` and `\r` in the folder and repositories it lists as `↵`.
`ui.info` and `ui.warn` do not: the run banner (run/spawn.ts) prints the command as given, the caller's own
argv on its own stderr. Commander's own parse errors (`unknown option '…'`, `unknown command '…'`) also quote argv
as given. Data on stdout (`get --reveal`, `export`, request's KEY=value block) is printed as it is.

The checks before any prompt use the `list` response only (projects, entries, `resolved`), with core's
selectProject / findProject / selectEnvironment, so the errors are the pinned ones and nobody is asked for a value or a
passphrase for a request that would then fail.
