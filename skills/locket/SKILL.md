---
name: locket
description: Use when a command in this repository needs development credentials from Locket, such as an API key or database URL for integration tests, or when a `locket` command fails.
---

# Run a program with Locket secrets

Locket puts secrets in a program's environment after the user approves on their Mac. You only need the names, never the values.

1. Find the environment and names the program needs from the task and the repository's instructions. `locket env ls` lists environments and `locket ls --env staging` lists names. If the environment is unclear, ask.
2. Run the program through `locket run` from this checkout, with only the names it needs:

```sh
locket run --env staging --only DB_URL --strict -- npm run test:db
```

3. Use the program's result to check that it worked. The user has one minute to approve, so allow for that in the command's timeout.

Keep secret values and tokens out of chat, logs, repository files and command arguments. Leave masking on, and don't print the environment or use `locket get` or `locket export`.

If Locket reports a permission error such as `cannot reach the agent (EPERM)`, your own sandbox blocked the connection. Locket is not broken: ask to run the same command outside the sandbox.

If `locket` is not installed, ask the user to install it on their Mac.

## Read only when needed

- [references/repeated-runs.md](references/repeated-runs.md): run several commands, or edit and test in a loop, with one approval.
- [references/troubleshooting.md](references/troubleshooting.md): a `locket` command failed, or a secret is missing.
