#!/usr/bin/env node
// Bundle the window UI (src/window/ui) into index.html + app.js + app.css for `Load Secrets.app`
// (ARCHITECTURE §15.1). native/window/build.sh copies the output into Contents/Resources/web/.
//
//   node scripts/build-window.mjs [OUT_DIR]        default: native/window/.build/web
//
// app.js is one IIFE, minified, target safari15, React in production mode, no inline code and no eval: the page runs
// under `script-src 'self'` with no 'unsafe-inline' or 'unsafe-eval'. index.html must not carry an inline script or
// style, or an external URL; the build refuses one. The output is deterministic for the same sources and toolchain.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import tailwindConfig from '../tailwind.config.js'
import { radixCspPlugin } from './radix-csp.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const UI = path.join(ROOT, 'src', 'window', 'ui')
const OUT = path.resolve(process.argv[2] ?? path.join(ROOT, 'native', 'window', '.build', 'web'))

function fail(message) {
  console.error(`build-window: ${message}`)
  process.exit(1)
}

const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8')
// Every <script> must load app.js and be empty; no inline handlers, no <style>, no remote URL.
for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
  if (!/\bsrc="app\.js"/.test(m[1]) || m[2].trim() !== '') fail('index.html has an inline script')
}
if (/<style\b/i.test(html) || /\son[a-z]+\s*=/i.test(html)) fail('index.html has inline style or an event handler attribute')
if (/(?:src|href)="(?!app\.(?:js|css)")/i.test(html)) fail('index.html references something other than app.js and app.css')

fs.rmSync(OUT, { recursive: true, force: true })
fs.mkdirSync(OUT, { recursive: true })

const common = { logLevel: 'warning', legalComments: 'none', charset: 'utf8', target: 'safari15' }
const js = await esbuild.build({
  ...common,
  entryPoints: [path.join(UI, 'index.tsx')],
  bundle: true,
  minify: true,
  format: 'iife',
  platform: 'browser',
  plugins: [radixCspPlugin()],
  jsx: 'automatic',
  define: { 'process.env.NODE_ENV': '"production"' },
  outfile: path.join(OUT, 'app.js'),
  metafile: true,
  sourcemap: false,
  tsconfig: path.join(UI, 'tsconfig.json'),
})
// Nothing Node-only may be bundled into the page: no node: builtin, nothing of the agent, the CLI, the native
// boundary, the vault or crypto. Only the UI, contract files, browser-safe import parsing and React.
const sharedPageModules = new Set(['types.ts', 'protocol.ts', 'dotenv.ts', 'import-file.ts'].map(name => path.join(ROOT, 'src', name)))
for (const input of Object.keys(js.metafile.inputs)) {
  const abs = path.resolve(input)
  const ok = abs.startsWith(UI + path.sep) || sharedPageModules.has(abs)
    || abs.startsWith(path.join(ROOT, 'node_modules') + path.sep)
  if (input.startsWith('node:') || !ok) fail(`the page bundle pulls in ${input}`)
}
const appJs = fs.readFileSync(path.join(OUT, 'app.js'), 'utf8')
if (/\beval\(|new Function\(/.test(appJs)) fail('app.js uses eval or new Function')

const cssFile = path.join(UI, 'app.css')
const css = await postcss([
  tailwindcss({ ...tailwindConfig, content: [path.join(UI, '**/*.{html,ts,tsx}')] }),
  autoprefixer({ overrideBrowserslist: ['Safari >= 15'] }),
]).process(fs.readFileSync(cssFile, 'utf8'), { from: cssFile, map: false })
for (const warning of css.warnings()) console.warn(warning.toString())

await esbuild.build({
  ...common,
  stdin: { contents: css.css, loader: 'css', resolveDir: UI, sourcefile: 'app.css' },
  bundle: true,
  minify: true,
  outfile: path.join(OUT, 'app.css'),
})
fs.writeFileSync(path.join(OUT, 'index.html'), html)

const size = f => fs.statSync(path.join(OUT, f)).size
const react = JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'react-dom', 'package.json'), 'utf8')).version
console.log(`== ${path.relative(ROOT, OUT) || OUT}: app.js ${size('app.js')} B, app.css ${size('app.css')} B, index.html ${size('index.html')} B (react-dom ${react})`)
