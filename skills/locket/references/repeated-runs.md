# Several runs with one approval

`locket request` asks the user once and returns a session token. The token works only for the approved names, for the approved time, and from your own agent session.

## 1. Ask once

Request every name the runs need, for a short time. This saves the token in a private temporary file and prints only the file's path:

```sh
file=$(mktemp "${TMPDIR:-/tmp}/locket.XXXXXX") &&
  if locket request --env staging --only DB_URL,API_KEY --for 15m --as 'Run integration tests' > "$file"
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

## 3. Clean up

```sh
rm -f /tmp/locket.EXAMPLE
```

If a run exits with 7 or 8, see [troubleshooting.md](troubleshooting.md).
