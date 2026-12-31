# Use Locket secrets in a program

Work in the intended Git checkout. Use the task and the repo's instructions to identify the environment and the names the program needs. If the environment is unclear, ask. `locket env ls` lists environments and `locket ls --env staging` lists names. If a required entry is missing, ask the user to add it to that environment in Locket.

## One command

Wrap the program with `locket run`. For example, if the database tests read `DB_URL` from their environment:

```sh
locket run --env staging --only DB_URL --strict -- npm run test:db
```

Replace the environment, names and program with the ones needed for the task. The user can approve the run on their Mac. The child receives the values as environment variables. Keep masking enabled and use the program's result to verify success. Avoid printing the environment, expanding a secret into command arguments, or using Reveal, Copy or Export for injection.

## Repeated commands in one agent session

Request only the names and duration needed. `locket request` writes a session token and metadata to stdout. Capture the response inside the shell with tracing off. Parse the token field as data. Keep the request and runs together when your tool starts a fresh shell for each call.

```sh
(
  set +x
  grant=$(locket request --env staging --only DB_URL,API_KEY --for 15m \
    --as 'Run integration tests') || exit $?
  LOCKET_TOKEN=$(printf '%s\n' "$grant" | sed -n '1s/^LOCKET_TOKEN=//p')
  unset grant
  [ -n "$LOCKET_TOKEN" ] || exit 1
  export LOCKET_TOKEN
  locket run --env staging --only DB_URL,API_KEY --strict -- npm run test:integration || exit $?
  locket run --env staging --only DB_URL --strict -- npm run test:db
)
```

Keep each run's required names explicit. The user may approve fewer names than requested. Locket refuses a run outside the approved scope (exit 8). Respect a denial or a reduced scope. If the token has expired or belongs to another session (exit 7), explain that fresh approval is needed. If the Mac's approval panel is unavailable, tell the user what is needed. For agents that cannot obtain a session token, a single `locket run` can request its own approval at the Mac.
