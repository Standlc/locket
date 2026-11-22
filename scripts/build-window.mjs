#!/usr/bin/env node
// Bundle the window UI (src/window/ui) into index.html + app.js + app.css for the Swift `Load Secrets.app`
// (ARCHITECTURE §15.1). native/window/build.sh copies the output into Contents/Resources/web/. The Electron app
// builds the same page with scripts/build-app-code.mjs (docs/electron-app.md §8.1).
//
//   node scripts/build-window.mjs [OUT_DIR]        default: native/window/.build/web
import fs from 'node:fs'
import path from 'node:path'
import { buildUi, BuildError, ROOT } from './lib/build-ui.mjs'

const OUT = path.resolve(process.argv[2] ?? path.join(ROOT, 'native', 'window', '.build', 'web'))
try {
  await buildUi({ out: OUT, target: 'safari15', browsers: ['Safari >= 15'] })
} catch (e) {
  if (e instanceof BuildError) {
    console.error(`build-window: ${e.message}`)
    process.exit(1)
  }
  throw e
}
const size = f => fs.statSync(path.join(OUT, f)).size
const react = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'react-dom', 'package.json'), 'utf8')).version
console.log(`== ${path.relative(ROOT, OUT) || OUT}: app.js ${size('app.js')} B, app.css ${size('app.css')} B, index.html ${size('index.html')} B (react-dom ${react})`)
