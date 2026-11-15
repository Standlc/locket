One file per command group (ARCHITECTURE §16). Each exports `register(program: Command, deps: CliDeps): void`;
`CliDeps` (main.ts) is the only way a command reaches the agent, the terminal, the clipboard, a child process or the
window, so tests replace it with fakes.

- window.ts    bare `secrets` (the window on a terminal; the CLI summary over SSH or without a window; the help
               otherwise, first line `open the window: secrets window`) and `secrets window`
- setup.ts     setup | passphrase | enroll-touch-id [--remove]
- migrate.ts   migrate [--dry-run | --yes]: the two dry runs, the pinned plan rendering, the catch-all question,
               apply with the plan digest, the undo steps
- secrets.ts   add | edit | rm | mv | cp | ls | get
- transfer.ts  import | export
- run.ts       run (nested pass-through, SECRETS_TOKEN through unlock.ts, masking, the agent flag)
- request.ts   request (`--for` parsing, the KEY=value stdout block)
- project.ts   project ls | add | rename | rm (and the "delete its secrets too?" question env rm shares)
- env.ts       env ls | add | rename | rm | default
- grants.ts    grants ls | revoke, lock (grants and tokens)
- log.ts       log (reads audit.jsonl; never contacts the agent)
- agent.ts     agent status | stop, settings, doctor
- shared.ts    resolveTarget / chooseEnv (the client-side checks of ARCHITECTURE §13: auto-creation of the repo's
               project, the missing-environment question), importEntries, repository labels and output helpers

The checks before any prompt use the `list` response only (projects, entries, `resolved`), with core's
selectProject / findProject / selectEnvironment, so the errors are the pinned ones and nobody is asked for a value or a
passphrase for a request that would then fail.
