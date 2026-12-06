#!/usr/bin/env node
// Builds the Electron app's code (docs/electron-app.md §3, §8, §9.1 step 1) into OUT:
//
//   OUT/package.json               name, productName "Locket", version, main
//   OUT/main/main.mjs              the main process (ESM, `electron` external), from src/app/main/main.ts
//   OUT/preload/bridge.cjs         the main page's preload (sandboxed: CommonJS, only `electron` external)
//   OUT/preload/{sheet,token,run}.cjs   each standalone sheet's preload
//   OUT/web/                       local HTML, JavaScript and shared CSS served at locket://app/ (scheme.ts)
//   OUT/addon/…                    (when present) the activation addon, copied by whoever builds it
//
//   node scripts/build-app-code.mjs --mode release|dev|test --out DIR
//
// --mode sets __LOCKET_BUILD__: release builds carry no dev or test code (dead branches are dropped by minification), and
// a release main.mjs or preload holding a marker of that code (RELEASE_FORBIDDEN) fails the build.
// Exports buildAppCode() and watchAppCode() for scripts/dev-app.mjs and scripts/build-app.mjs.
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import * as esbuild from 'esbuild'
import { buildUi, buildSheetScript, buildCss, BuildError, ROOT, SHEETS, SHEET_PAGES } from './lib/build-ui.mjs'

const APP = path.join(ROOT, 'src', 'app')
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

/** The Chrome of the pinned Electron (node_modules/electron, ELECTRON_RUN_AS_NODE). Pinned here to stay deterministic. */
export const ELECTRON_VERSION = '45.4.1'
export const CHROME_TARGET = 'chrome156'
export const NODE_TARGET = 'node24'
const BROWSERS = ['Chrome >= 156']

function checkElectron() {
  const pkg = path.join(ROOT, 'node_modules', 'electron', 'package.json')
  const v = fs.existsSync(pkg) ? JSON.parse(fs.readFileSync(pkg, 'utf8')).version : null
  if (v !== ELECTRON_VERSION) throw new BuildError(`node_modules/electron is ${v ?? 'missing'}; this build pins ${ELECTRON_VERSION}`)
}

function defines(mode, updateFeed, signingTeam) {
  return {
    __LOCKET_BUILD__: JSON.stringify(mode),
    __LOCKET_SIGNING_TEAM__: JSON.stringify(mode === 'release' ? signingTeam ?? null : null),
    __LOCKET_VERSION__: JSON.stringify(PKG.version),
    __LOCKET_UPDATE_FEED__: JSON.stringify(mode === 'release' ? updateFeed ?? '' : ''),
    'process.env.NODE_ENV': '"production"',
  }
}

function mainOptions(mode, out, updateFeed, signingTeam) {
  return {
    logLevel: 'warning', legalComments: 'none', charset: 'utf8',
    entryPoints: [path.join(APP, 'main', 'main.ts')],
    outfile: path.join(out, 'main', 'main.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: NODE_TARGET,
    external: ['electron'],
    // ESM output still needs `require` for CommonJS dependencies bundled in.
    banner: { js: "import { createRequire as __locketCreateRequire } from 'node:module'; const require = __locketCreateRequire(import.meta.url);" },
    minify: mode === 'release',
    keepNames: true,
    sourcemap: mode === 'release' ? false : 'inline',
    define: defines(mode, updateFeed, signingTeam),
    tsconfig: path.join(APP, 'tsconfig.json'),
    metafile: true,
  }
}

function preloadOptions(mode, out) {
  return {
    logLevel: 'warning', legalComments: 'none', charset: 'utf8',
    entryPoints: Object.fromEntries(['bridge', ...SHEET_PAGES].map(name => [name, path.join(APP, 'preload', name + '.ts')])),
    outdir: path.join(out, 'preload'),
    outExtension: { '.js': '.cjs' },
    bundle: true,
    // Sandboxed preloads: a browser-like context whose `require` knows only a few modules (electron among them).
    platform: 'browser',
    format: 'cjs',
    target: CHROME_TARGET,
    external: ['electron'],
    minify: mode === 'release',
    sourcemap: false,
    define: defines(mode, ''),
    tsconfig: path.join(APP, 'tsconfig.json'),
    metafile: true,
  }
}

/** A preload may import only `electron` and our own browser-safe modules; never a node: builtin. */
function checkPreloads(metafile) {
  for (const [file, out] of Object.entries(metafile.outputs)) {
    for (const imp of out.imports ?? []) {
      if (imp.external && imp.path !== 'electron') throw new BuildError(`${path.basename(file)} imports ${imp.path}; a sandboxed preload may import only electron`)
    }
  }
  for (const input of Object.keys(metafile.inputs)) {
    if (input.startsWith('node:')) throw new BuildError(`a preload pulls in ${input}`)
  }
}

/**
 * Strings that only dev and test code carries: the test hooks, the dev messages on window.sock, the Playwright launch
 * prefix and the test and dev switches with their parsers.
 */
export const RELEASE_FORBIDDEN = [
  '__locketTest', 'installTestHooks', 'recordingWriter', 'dev-reload', 'dev-status', 'dev-quit', 'devControls',
  'playwright-core/lib/server/electron', '--inspect=0', '--remote-debugging-port=0', '--offscreen', '--dev-url',
  'parseTestArgs', 'parseDevArgs',
]
export const RELEASE_CHECKED = ['main/main.mjs', 'preload/bridge.cjs', ...SHEET_PAGES.map(name => `preload/${name}.cjs`)]

/** Throws when a release build's main process or a preload carries test or dev code. */
export function checkRelease(out) {
  for (const rel of RELEASE_CHECKED) {
    const text = fs.readFileSync(path.join(out, rel), 'utf8')
    const found = RELEASE_FORBIDDEN.filter(marker => text.includes(marker))
    if (found.length > 0) throw new BuildError(`the release ${rel} carries test or dev code: ${found.join(', ')}`)
  }
}

function writePackageJson(out) {
  const pkg = { name: 'locket-app', productName: 'Locket', version: PKG.version, private: true, main: 'main/main.mjs' }
  fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify(pkg, null, 2) + '\n')
}

/** One full build. Returns the output directory. */
export async function buildAppCode({ mode, out, updateFeed = '', signingTeam = null }) {
  if (!['release', 'dev', 'test'].includes(mode)) throw new BuildError(`--mode must be release, dev or test (got ${mode})`)
  checkElectron()
  fs.rmSync(out, { recursive: true, force: true })
  fs.mkdirSync(out, { recursive: true })
  await buildUi({ out: path.join(out, 'web'), target: CHROME_TARGET, browsers: BROWSERS, sheets: true, mode })
  await esbuild.build(mainOptions(mode, out, updateFeed, signingTeam))
  const pre = await esbuild.build(preloadOptions(mode, out))
  checkPreloads(pre.metafile)
  if (mode === 'release') checkRelease(out)
  writePackageJson(out)
  return out
}

/**
 * Watch mode for `npm run dev` (§8.1): a full build first, then esbuild contexts for the main process (onMain: the
 * app must restart) and for the preloads and sheet page (onReload: the window reloads). The main page itself is
 * served by Vite in development. Returns { dispose }.
 */
export async function watchAppCode({ mode, out, onMain, onReload, onError = e => console.error(e) }) {
  await buildAppCode({ mode, out })
  const notify = (fn, what) => ({
    name: `notify-${what}`,
    setup(build) {
      let first = true
      build.onEnd(async result => {
        if (first) { first = false; return }
        if (result.errors.length > 0) return onError(new BuildError(`${what}: ${result.errors.length} error(s)`))
        try {
          if (what === 'sheets') await buildCss({ out: path.join(out, 'web'), browsers: BROWSERS, sheets: true })
          await fn(what)
        } catch (e) {
          onError(e)
        }
      })
    },
  })
  const main = await esbuild.context({ ...mainOptions(mode, out), plugins: [notify(onMain, 'main')] })
  const pre = await esbuild.context({ ...preloadOptions(mode, out), plugins: [notify(onReload, 'preload')] })
  const sheetOpts = {
    logLevel: 'warning', legalComments: 'none', charset: 'utf8', target: CHROME_TARGET,
    entryPoints: SHEET_PAGES.map(name => path.join(SHEETS, name + '.tsx')), outdir: path.join(out, 'web'),
    bundle: true, minify: false, format: 'iife', platform: 'browser', jsx: 'automatic',
    alias: { '@': path.join(ROOT, 'src', 'window', 'ui') },
    define: { 'process.env.NODE_ENV': '"development"', __LOCKET_BUILD__: JSON.stringify(mode) },
    tsconfig: path.join(APP, 'tsconfig.json'),
    plugins: [notify(onReload, 'sheets')],
  }
  const sheets = await esbuild.context(sheetOpts)
  await Promise.all([main.watch(), pre.watch(), sheets.watch()])
  return { async dispose() { await Promise.all([main.dispose(), pre.dispose(), sheets.dispose()]) } }
}

// Kept for scripts that rebuild only the sheet script.
export { buildSheetScript }

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  let mode = 'release'
  let out = null
  let updateFeed = process.env['LOCKET_UPDATE_FEED'] ?? ''
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--mode') mode = args[++i]
    else if (args[i] === '--out') out = path.resolve(args[++i])
    else if (args[i] === '--update-feed') updateFeed = args[++i]
    else { console.error(`build-app-code: unknown option ${args[i]}`); process.exit(2) }
  }
  out ??= path.join(ROOT, '.tmp-dist', `app-${mode}`)
  try {
    await buildAppCode({ mode, out, updateFeed })
  } catch (e) {
    if (e instanceof BuildError) { console.error(`build-app-code: ${e.message}`); process.exit(1) }
    throw e
  }
  const rel = path.relative(ROOT, out) || out
  console.log(`== ${rel} (${mode}): ${['main/main.mjs', 'preload/bridge.cjs', 'preload/sheet.cjs', 'web/app.js', 'web/sheet.js'].map(f => `${f} ${fs.statSync(path.join(out, f)).size} B`).join(', ')}`)
}

