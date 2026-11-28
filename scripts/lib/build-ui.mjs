// The page bundle shared by the Swift host (scripts/build-window.mjs, target safari15) and the Electron app
// (scripts/build-app-code.mjs, target the pinned Electron's Chrome): index.html + app.js + app.css, plus Electron's
// passphrase/setup, token request and run approval pages.
//
// app.js is one IIFE, minified, React in production mode, no inline code and no eval: the page runs under
// `script-src 'self'` with no 'unsafe-inline' or 'unsafe-eval'. The HTML must not carry an inline script or style, or
// an external URL; the build refuses one. The output is deterministic for the same sources and toolchain.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'
import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import autoprefixer from 'autoprefixer'
import tailwindConfig from '../../tailwind.config.js'
import { radixCspPlugin } from '../radix-csp.mjs'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const UI = path.join(ROOT, 'src', 'window', 'ui')
export const SHEETS = path.join(ROOT, 'src', 'app', 'sheets')
export const SHEET_PAGES = ['sheet', 'token', 'run']

export class BuildError extends Error {}

/** Every <script> must load `script` and be empty; no inline handlers, no <style>, no other URL. */
export function checkHtml(html, script, name) {
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (!new RegExp(`\\bsrc="${script.replace('.', '\\.')}"`).test(m[1]) || m[2].trim() !== '') throw new BuildError(`${name} has an inline script`)
  }
  if (/<style\b/i.test(html) || /\son[a-z]+\s*=/i.test(html)) throw new BuildError(`${name} has inline style or an event handler attribute`)
  const allowed = new RegExp(`(?:src|href)="(?!(?:${script.replace('.', '\\.')}|app\\.css)")`, 'i')
  if (allowed.test(html)) throw new BuildError(`${name} references something other than ${script} and app.css`)
}

/** Nothing Node-only may be bundled into a page: only the UI (and the sheets), contract files and node_modules. */
function checkInputs(metafile, extraRoots) {
  const shared = new Set(['types.ts', 'protocol.ts', 'dotenv.ts', 'import-file.ts'].map(name => path.join(ROOT, 'src', name)))
  shared.add(path.join(ROOT, 'src', 'app', 'contracts.ts'))
  const roots = [UI, ...extraRoots, path.join(ROOT, 'node_modules')]
  for (const input of Object.keys(metafile.inputs)) {
    const abs = path.resolve(input)
    const ok = roots.some(r => abs.startsWith(r + path.sep)) || shared.has(abs)
    if (input.startsWith('node:') || !ok) throw new BuildError(`the page bundle pulls in ${input}`)
  }
}

function noEval(file) {
  const js = fs.readFileSync(file, 'utf8')
  if (/\beval\(|new Function\(/.test(js)) throw new BuildError(`${path.basename(file)} uses eval or new Function`)
}

/** esbuild options for one page script. */
export function pageScriptOptions({ entry, outfile, target, mode }) {
  return {
    logLevel: 'warning', legalComments: 'none', charset: 'utf8', target,
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: 'iife',
    platform: 'browser',
    plugins: [radixCspPlugin()],
    jsx: 'automatic',
    alias: { '@': UI },
    define: { 'process.env.NODE_ENV': '"production"', __LOCKET_BUILD__: JSON.stringify(mode ?? 'release') },
    outfile,
    metafile: true,
    sourcemap: false,
    tsconfig: path.join(UI, 'tsconfig.json'),
  }
}

/** app.css: Tailwind over the UI (and the sheets when `sheets`), autoprefixed for `browsers`, minified. */
export async function buildCss({ out, browsers, sheets }) {
  const cssFile = path.join(UI, 'app.css')
  const content = [path.join(UI, '**/*.{html,ts,tsx}')]
  if (sheets) content.push(path.join(SHEETS, '**/*.{html,ts,tsx}'))
  const css = await postcss([
    tailwindcss({ ...tailwindConfig, content }),
    autoprefixer({ overrideBrowserslist: browsers }),
  ]).process(fs.readFileSync(cssFile, 'utf8'), { from: cssFile, map: false })
  for (const warning of css.warnings()) console.warn(warning.toString())
  await esbuild.build({
    logLevel: 'warning', legalComments: 'none', charset: 'utf8',
    stdin: { contents: css.css, loader: 'css', resolveDir: UI, sourcefile: 'app.css' },
    bundle: true,
    minify: true,
    outfile: path.join(out, 'app.css'),
  })
}

/** Bundle each standalone sheet's renderer. */
export async function buildSheetScript({ out, target, mode }) {
  for (const name of SHEET_PAGES) {
    const outfile = path.join(out, name + '.js')
    const r = await esbuild.build(pageScriptOptions({ entry: path.join(SHEETS, name + '.tsx'), outfile, target, mode }))
    checkInputs(r.metafile, [SHEETS])
    noEval(outfile)
  }
}

/**
 * Builds the page into `out` (emptied first). `target`: esbuild target (e.g. 'safari15', 'chrome156');
 * `browsers`: autoprefixer's list; `sheets`: also build the Electron sheet pages.
 */
export async function buildUi({ out, target, browsers, sheets = false, mode = 'release' }) {
  const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8')
  checkHtml(html, 'app.js', 'index.html')
  fs.rmSync(out, { recursive: true, force: true })
  fs.mkdirSync(out, { recursive: true })

  const js = await esbuild.build(pageScriptOptions({ entry: path.join(UI, 'index.tsx'), outfile: path.join(out, 'app.js'), target, mode }))
  checkInputs(js.metafile, [])
  noEval(path.join(out, 'app.js'))
  await buildCss({ out, browsers, sheets })
  fs.writeFileSync(path.join(out, 'index.html'), html)
  if (sheets) {
    await buildSheetScript({ out, target, mode })
    for (const name of SHEET_PAGES) {
      const html = fs.readFileSync(path.join(SHEETS, name + '.html'), 'utf8')
      checkHtml(html, name + '.js', name + '.html')
      fs.writeFileSync(path.join(out, name + '.html'), html)
    }
  }
  return { files: fs.readdirSync(out).sort() }
}
