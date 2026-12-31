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
import { buildUi, buildPage, buildCss, buildSheetHtml, sheetOptions, BuildError, ROOT, SHEETS, SHEET_PAGES, UI } from './lib/build-ui.mjs'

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

function preloadOptions(mode, out, pages = ['bridge', ...SHEET_PAGES]) {
  return {
    logLevel: 'warning', legalComments: 'none', charset: 'utf8',
    entryPoints: Object.fromEntries(pages.map(name => [name, path.join(APP, 'preload', name + '.ts')])),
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
  '__locketTest', 'installTestHooks', 'recordingWriter',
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

// Vite handles the main page. Let esbuild track the dependencies of each Electron
// entry separately. Rebuilding a shared component for a sheet never reloads the page.
export async function watchAppCode({ mode, out, onMain, onPreload }) {
  checkElectron()
  if (mode !== 'dev' && mode !== 'test') throw new BuildError('Watch mode requires dev or test')
  const web = path.join(out, 'web')
  fs.mkdirSync(web, { recursive: true })
  writePackageJson(out)
  const contexts = []
  const dispose = () => Promise.all(contexts.map(ctx => ctx.dispose()))

  async function watch(options, { onChange, afterBuild, assets } = {}) {
    const ready = Promise.withResolvers()
    let first = true
    const plugin = {
      name: 'electron-watch',
      setup(build) {
        if (assets) build.onLoad({ filter: /\.tsx$/ }, () => ({ watchFiles: assets }))
        build.onEnd(async result => {
          try {
            if (result.errors.length) throw new BuildError('Electron build failed')
            await afterBuild?.(result)
            if (first) ready.resolve()
            else onChange?.()
            first = false
          } catch (error) {
            if (first) ready.reject(error)
            else console.error(error.message)
          }
        })
      },
    }
    const ctx = await esbuild.context({ ...options, plugins: [...(options.plugins ?? []), plugin] })
    contexts.push(ctx)
    await ctx.watch()
    await ready.promise
  }

  try {
    await watch(mainOptions(mode, out), { onChange: onMain })
    const afterBuild = result => checkPreloads(result.metafile)
    await watch(preloadOptions(mode, out, ['bridge']), { afterBuild, onChange: onPreload })
    await watch(preloadOptions(mode, out, SHEET_PAGES), { afterBuild })
    await watch(sheetOptions({ out: web, target: CHROME_TARGET, mode }), {
      assets: [path.join(UI, 'app.css'), ...SHEET_PAGES.map(name => path.join(SHEETS, name + '.html'))],
      afterBuild() {
        buildSheetHtml(web)
        return buildCss({ out: web, browsers: BROWSERS, sheets: true })
      },
    })
    // Keep a static page for a later CLI launch without --dev-url.
    await buildPage({ out: web, target: CHROME_TARGET, mode })
    return { dispose }
  } catch (error) {
    await dispose()
    throw error
  }
}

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

