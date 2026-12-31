# Several runs with one approval

`locket request` asks the user once and returns a token. It works only for the approved names and time, and only in commands started by the same running agent.

## 1. Ask once

Request every name the runs need, for a short time. The user has one minute to approve. This keeps the token in a private temporary file and prints the file's path, never the token:

```sh
file=$(mktemp "${TMPDIR:-/tmp}/locket.XXXXXX") &&
  if locket request --env staging --only DB_URL --for 15m --as 'Run the database tests' > "$file"
  then echo "$file"
  else code=$?; rm -f "$file"; (exit "$code")
  fi
```

## 2. Run as often as needed

Each shell call may start fresh, so use the printed path in place of `/tmp/locket.EXAMPLE`:

```sh
LOCKET_TOKEN=$(sed -n 's/^LOCKET_TOKEN=//p' /tmp/locket.EXAMPLE) locket run --env staging --only DB_URL --strict -- npm run test:db
```

Name only the secrets each run needs. Don't print the file or turn on shell tracing (`set -x`).

If a run exits with 7 (the token ended) or 8 (a name was not approved), see [troubleshooting.md](troubleshooting.md).

## 3. Clean up

Delete the file when you finish. The approval ends by itself when its time is up.

```sh
rm -f /tmp/locket.EXAMPLE
```
