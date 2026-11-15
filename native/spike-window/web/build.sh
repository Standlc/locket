#!/bin/bash
# Bundle the React UI into web/dist/{index.html,app.js,app.css} with the repo's esbuild. react / react-dom 19.2.9 come
# from web/node_modules (`npm install` here; the repo root has react but not react-dom).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
ESBUILD="$ROOT/node_modules/.bin/esbuild"
[ -d "$HERE/node_modules/react-dom" ] || (cd "$HERE" && npm install --no-audit --no-fund --ignore-scripts)
rm -rf "$HERE/dist" && mkdir -p "$HERE/dist"
"$ESBUILD" "$HERE/src/main.jsx" --bundle --minify --format=iife --platform=browser --target=safari16 \
  --jsx=automatic --define:process.env.NODE_ENV='"production"' --legal-comments=none \
  --outfile="$HERE/dist/app.js" --log-level=warning
cp "$HERE/static/index.html" "$HERE/static/app.css" "$HERE/dist/"
echo "== web/dist: $(stat -f %z "$HERE/dist/app.js") bytes app.js (React $(node -p "require('$HERE/node_modules/react-dom/package.json').version"))"
