---
name: locket
description: Use when a command in this repository needs development credentials from Locket, such as an API key or database URL for integration tests, or when a `locket` command fails.
---

# Run a program with Locket secrets

Locket puts secrets in a program's environment after the user approves on their Mac. You only need the names, never the values.

1. Find the environment and names the program needs from the task and the repository's instructions. `locket env ls` lists environments and `locket ls --env staging` lists names. If the environment is unclear, ask.
2. If you expect more than one run, such as an edit-and-test loop, follow [references/repeated-runs.md](references/repeated-runs.md) so the user approves only once.
3. For a single run, put `locket run` in front of the program, from this checkout and with only the names it needs:

```sh
locket run --env staging --only DB_URL --strict -- npm run test:db
```

The user has one minute to approve, so allow for that in the command's timeout. Use the program's own result to check that it worked.

Only the program after `--` gets the secrets. Your shell does not, so `$DB_URL` is empty there and a command after `&&` runs without them. Prefer programs that read the variable themselves, and wrap several commands as `-- sh -c 'npm run migrate && npm test'`.

Keep secret values and tokens out of chat, logs, repository files and command arguments. Leave masking on, and don't print the environment or use `locket get` or `locket export`.

If Locket says `cannot reach the agent (EPERM)`, `could not start the agent` or `the installed Locket bundle failed signature verification`, the cause is probably your own sandbox, not Locket. Ask for permission to run your `locket` commands outside it. If they fail there too, show the user the message.

For any other error or a missing secret, see [references/troubleshooting.md](references/troubleshooting.md). If `locket` is not installed, ask the user to install it on their Mac.
