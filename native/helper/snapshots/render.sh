#!/bin/bash
# Re-render the panel snapshots from the *.json fixtures in this directory: each is {panel, state?} (panel-snapshot's
# request without out/appearance), rendered to <name>.png (light) and <name>-dark.png (dark) at 2x.
# Offscreen only: no window is shown, the app never activates. Usage: ./render.sh [helper-path]
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
HELPER="${1:-$HERE/../bin/load-secrets-helper}"
for fixture in "$HERE"/*.json; do
  base="${fixture%.json}"
  for appearance in light dark; do
    out="$base.png"
    [ "$appearance" = dark ] && out="$base-dark.png"
    answer="$(node -e '
      const fs = require("fs");
      const [fixture, out, appearance] = process.argv.slice(1);
      const f = JSON.parse(fs.readFileSync(fixture, "utf8"));
      process.stdout.write(JSON.stringify({ ...f, out, appearance }));
    ' "$fixture" "$out" "$appearance" | "$HELPER" panel-snapshot)"
    case "$answer" in
      *'"type":"snapshot"'*) echo "$(basename "$out"): $answer" ;;
      *) echo "$(basename "$fixture") ($appearance): $answer" >&2; exit 1 ;;
    esac
  done
done
