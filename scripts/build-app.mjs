#!/usr/bin/env node
// Builds Locket.app, one per arch (docs/electron-app.md §3, §9.1):
//
//   node scripts/build-app.mjs [--arch arm64|x64|both] [--identity NAME | --allow-ad-hoc] [--allow-dirty] [--update-feed URL] [--no-addon]
//
//   --identity NAME   the Developer ID Application identity (default: $CODESIGN_IDENTITY). `-` means ad hoc.
//   --allow-ad-hoc    sign ad hoc when no identity is given: a local test build that no Gatekeeper accepts, whose
//                     helper has no Team ID (no Touch ID trust) and whose CLI trusts no bundled helper. It implies
//                     --allow-dirty (an ad hoc build is never shipped); `--identity -` alone does not.
//   --allow-dirty     build a working tree that differs from HEAD (see "Source"); recorded as dirty.
//   --no-addon        build without the activation addon (§7.4 falls back to a click); verify-app must then be run
//                     with --no-addon too. Without it, a missing addon fails the build.
//   --update-feed URL the Squirrel.Mac feed the app checks instead of the GitHub release feed (default:
//                     $LOCKET_UPDATE_FEED); the bundled CLI then shows no update notice. Whether set or not, the
//                     effective feed is printed, loudly when overridden, and recorded in build-info.json.
//   LOCKET_NOTARY_PROFILE   the notarytool keychain profile (xcrun notarytool store-credentials); never in the
//                     repository. Without it, or ad hoc, notarization is skipped, loudly.
//
// Source: the build reads the repository only through a staged copy (a fresh 0700 directory under the system's temporary
// directory, outside the repository so no module resolution can climb into its node_modules; removed at the end):
//  - git first: HEAD's commit, and `git status --porcelain` under CLEAN_PATHS (native/, src/, packaging/, scripts/,
//    package.json, package-lock.json, tsconfig.json, tailwind.config.js). Any change, untracked files included, refuses
//    the build unless --allow-dirty (or --allow-ad-hoc).
//  - the files git sees under SOURCE_PATHS (`git ls-files --cached --others --exclude-standard`: never an ignored file
//    such as a generated SigningTeam.swift or a build output, never a file deleted from the tree; a link or a
//    submodule fails the build) are copied there. In a clean tree, every copied file is then checked against HEAD's
//    blob (id and mode) and the file set against HEAD's tree, so the build is exactly that commit's.
//  - `npm ci --ignore-scripts` there: node_modules installed from package-lock.json, each package checked against its
//    integrity, no install script run. The bundled code (tsc, esbuild, Tailwind) and the build libraries
//    (@electron/packager, fuses, notarize; verify-app's asar and fuses) all come from it, never from the repository's
//    node_modules, which may hold anything (a local patch, a package's install script).
//  - The commit, the dirty flag and the changed paths go into the log and into
//    .tmp-dist/app-release/<arch>/build-info.json, with the lockfile's SHA-256, the Electron zip's SHA-256 (the pin
//    step 4 checks it against), the update feed (`updateFeed`: its URL, and `overridden` with where from), the
//    identity, TEAM, the app's CDHash and the archives' SHA-256.
//
// Steps, per arch, from the staged copy (SRC), everything else under .tmp-dist/ (app-build/<arch> staging,
// app-build/helper, cache, app-release/<arch> output); nothing is written to native/helper/bin or src/:
//  1. SRC's tsc into the staged CLI (a fresh dist/, never the repository's) and the app code (SRC's
//     build-app-code.mjs, release).
//  2. SRC/native/helper/build.sh --release --out .tmp-dist/app-build/helper with CODESIGN_IDENTITY: the release
//     flavour, which knows no dev layout, compiled from SRC's Sources (the files git sees); TEAM is what it compiled
//     in (that directory's SigningTeam.swift).
//  3. The pinned Node, downloaded once into .tmp-dist/cache, checked against the release's SHASUMS256.txt and the
//     checksums pinned below; only bin/node is extracted.
//  4. The Electron zip, pinned by the SHA-256 that SRC's node_modules/electron/checksums.json lists: that package is
//     installed from the lockfile, checked against its integrity, and must be ELECTRON_VERSION, else the build fails
//     before step 2. SRC's @electron/get downloads the zip, or takes it from its cache, and checks it against the pin.
//     Without the pin it would fetch SHASUMS256.txt from wherever the zip comes from, which only detects a damaged
//     download. The build then copies the zip into staging, hashes the copy itself and compares it with the pin, and
//     @electron/packager unpacks that copy (electronZipDir) and downloads nothing. ELECTRON_MIRROR (in any form
//     @electron/get reads) and ELECTRON_GET_USE_PROXY are printed when set: they only move the download. A setting for
//     another version, URL path, file name or nightly mirror (ELECTRON_CUSTOM_VERSION, ELECTRON_CUSTOM_DIR,
//     ELECTRON_CUSTOM_FILENAME, ELECTRON_NIGHTLY_MIRROR, and their npm_config_ and npm_package_config_ forms, which npm
//     sets from .npmrc and package.json) fails the build before anything else: a release never needs one, and
//     @electron/get checks no checksum for a version before 1.3.2. Then @electron/packager (asar, no prune, no
//     signing) and a check that Info.plist carries ElectronAsarIntegrity (and without Electron's ATS exception and
//     privacy usage strings); packaging/Info.plist adds LSEnvironment
//     NODE_DISABLE_COMPILE_CACHE=1 (node in the main process never loads a compile cache; Electron's MallocNanoZone=0
//     kept); then Contents/Helpers/{locket-helper,node}, Contents/Resources/cli (dist, package.json,
//     production node_modules from `npm ci --omit=dev --ignore-scripts`; no native module, no link),
//     Contents/Resources/bin/locket (0755), TEAM in the staged dist/native/signing.js, and the activation addon,
//     rebuilt for the arch by SRC/native/app-addon/build.sh just before it is copied (Resources/addon/activation.node).
//  5. @electron/fuses with §7.2's values, then explicit codesign calls, inside out: every Mach-O inside Electron's
//     frameworks, the frameworks, the Electron helper apps (app.plist), Helpers/node (com.locket.node,
//     node.plist, node-x64.plist for x64), Helpers/locket-helper (com.locket.helper), the addon, then the
//     app (com.locket.app, app.plist). Every signature has the hardened runtime and --timestamp with a real
//     identity. Ad hoc, Electron's code (the app, its helper apps, frameworks and the addon) is signed without the
//     runtime: its library validation needs a Team ID, so a hardened ad hoc app cannot load its own framework
//     (native/spike-electron/README.md); node and the helper keep it. Explicit calls rather than @electron/osx-sign:
//     each binary's identifier and entitlements are stated here once, in order, and any code in an unexpected place
//     stops the build (verify-app.mjs's table).
//  6. @electron/notarize (notarytool, which also staples), then xcrun stapler validate.
//  7. Locket-<version>-darwin-<arch>.zip (ditto -c -k --keepParent, for updates) and Locket-<version>-<arch>.dmg
//     (dmgbuild, HFS+, UDZO, with the drag-to-Applications Finder layout from packaging/dmg; signed,
//     notarized and stapled with a real identity).
//  8. SRC's scripts/verify-app.mjs on the app and both archives, then build-info.json.
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ADDON_ID, APP_ID, APP_NAME, EXPECTED_FUSES, HELPER_ID, NODE_ID, NODE_VERSION, ROOT,
  cdhashOf, electronSigningTargets, expectedCode, isMachO, readPlist, releaseArchivePaths, walk,
} from './verify-app.mjs'

/** SHA-256 of the official tarballs (https://nodejs.org/dist/v24.22.3/SHASUMS256.txt). */
export const NODE_SHA256 = Object.freeze({
  arm64: 'ff6e17d4874b76d272212b908cc020d6e815fba5a6c7eaaa06add725840307fd',
  x64: '977614af0504c81045e7fd85596dbca0e5f951b96681516dadafedcca8c447f7',
})
const NODE_DIST = `https://nodejs.org/dist/${NODE_VERSION}`
const TMP = path.join(ROOT, '.tmp-dist')
const CACHE = path.join(TMP, 'cache')
/** SRC's entitlement files; the node's per arch (verify-app.mjs NODE_ENTITLEMENTS: x64 also needs allow-unsigned-executable-memory). */
const entitlements = src => ({
  app: path.join(src, 'packaging', 'entitlements', 'app.plist'),
  node: { arm64: path.join(src, 'packaging', 'entitlements', 'node.plist'), x64: path.join(src, 'packaging', 'entitlements', 'node-x64.plist') },
})
/** What the build reads from the repository, copied into the staged source (see "Source" in the header). */
export const SOURCE_PATHS = Object.freeze([
  'package.json', 'package-lock.json', 'tsconfig.json', 'tailwind.config.js', 'src', 'scripts', 'skills/locket', 'packaging', 'native/helper', 'native/app-addon',
])
/** A change under these (SOURCE_PATHS and the rest of native/) refuses a build without --allow-dirty. */
export const CLEAN_PATHS = Object.freeze([
  'package.json', 'package-lock.json', 'tsconfig.json', 'tailwind.config.js', 'src', 'scripts', 'skills/locket', 'packaging', 'native',
])
const SWIFT_ARCH = { arm64: 'arm64', x64: 'x86_64' }
/** The one line tsc emits for src/native/signing.ts's TEAM, replaced in the staged copy only. */
export const SIGNING_LINE = 'export const SIGNING_TEAM = null;'
export const PACKAGE_LINE = 'export const PACKAGED = false;'

class Fail extends Error {}

function log(line) { console.log(`== ${line}`) }

function run(file, args, opts = {}) {
  const r = spawnSync(file, args, { stdio: opts.capture ? ['ignore', 'pipe', 'pipe'] : 'inherit', encoding: 'utf8', cwd: opts.cwd ?? ROOT, env: opts.env ?? process.env, maxBuffer: 64 * 1024 * 1024 })
  if (r.status !== 0) throw new Fail(`${path.basename(file)} ${args.slice(0, 3).join(' ')}… failed (exit ${r.status})${opts.capture ? `\n${r.stderr}` : ''}`)
  return r.stdout ?? ''
}

/** `git -C root …` (no optional locks: status does not rewrite the index), its stdout. */
function git(root, args) {
  return run('git', ['--no-optional-locks', '-C', root, ...args], { capture: true, cwd: root })
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

// ---------------------------------------------------------------------------
// Options

export function parseArgs(argv, env = process.env) {
  const host = process.arch === 'arm64' ? 'arm64' : 'x64'
  const o = {
    archs: [host], identity: env['CODESIGN_IDENTITY'] ?? null, allowAdHoc: false, allowDirty: false, noAddon: false,
    updateFeed: env['LOCKET_UPDATE_FEED'] ?? '', updateFeedFrom: 'LOCKET_UPDATE_FEED',
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--arch') {
      const v = argv[++i]
      if (v === 'both') o.archs = ['arm64', 'x64']
      else if (v === 'arm64' || v === 'x64') o.archs = [v]
      else throw new Fail(`--arch must be arm64, x64 or both (got ${v})`)
    } else if (a === '--identity') {
      o.identity = argv[++i] ?? null
      if (o.identity === null || o.identity === '') throw new Fail('--identity needs a value')
    } else if (a === '--allow-ad-hoc') {
      o.allowAdHoc = true
    } else if (a === '--allow-dirty') {
      o.allowDirty = true
    } else if (a === '--no-addon') {
      o.noAddon = true
    } else if (a === '--update-feed') {
      o.updateFeed = argv[++i] ?? ''
      o.updateFeedFrom = '--update-feed'
    } else {
      throw new Fail(`unknown option ${a}`)
    }
  }
  // Where a compiled-in feed came from; null for none (the GitHub release feed).
  if (o.updateFeed === '') o.updateFeedFrom = null
  if (o.identity === null || o.identity === '') {
    if (!o.allowAdHoc) throw new Fail('no signing identity: pass --identity "Developer ID Application: …" (or set CODESIGN_IDENTITY), or --allow-ad-hoc for a local test build')
    o.identity = '-'
  }
  o.adHoc = o.identity === '-'
  // A dirty tree needs --allow-dirty, except for an ad hoc build asked for with --allow-ad-hoc (never shipped).
  o.dirtyAllowed = o.allowDirty ? '--allow-dirty' : o.allowAdHoc && o.adHoc ? '--allow-ad-hoc' : null
  return o
}

/** The `codesign` argv for one signature (pure; see the header for the order). */
export function codesignArgs({ identity, identifier = null, entitlements = null, runtime = true, file }) {
  const args = ['--force', '--sign', identity]
  if (runtime) args.push('--options', 'runtime')
  if (identity !== '-') args.push('--timestamp')
  if (identifier !== null) args.push('--identifier', identifier)
  if (entitlements !== null) args.push('--entitlements', entitlements)
  args.push(file)
  return args
}

/** TEAM from the generated SigningTeam.swift: a Team ID, or null for an ad hoc helper; throws on anything else. */
export function teamFromSwift(source) {
  const m = source.match(/static let team: String\? = (nil|"([A-Z0-9]{10})")/)
  if (m === null) throw new Fail('the helper build\'s SigningTeam.swift has no team line')
  return m[2] ?? null
}

/** Stamp the packaged trust boundary before signing. An ad hoc build is still a packaged build. */
export function withTeam(source, team) {
  if (team !== null && !/^[A-Z0-9]{10}$/.test(team)) throw new Fail(`bad Team ID ${team}`)
  for (const line of [SIGNING_LINE, PACKAGE_LINE]) {
    if (source.split(line).length !== 2) throw new Fail(`signing.js does not hold exactly one "${line}"`)
  }
  return source.replace(SIGNING_LINE, `export const SIGNING_TEAM = ${JSON.stringify(team)};`)
    .replace(PACKAGE_LINE, 'export const PACKAGED = true;')
}

/** The repository whose releases the default feed serves (src/updates.ts REPOSITORY; the tests hold them equal). */
export const RELEASE_REPOSITORY = 'Standlc/locket'

/**
 * build-info.json's `updateFeed` for one arch: the feed the app checks (src/app/main/updates.ts: the compiled-in feed,
 * else src/updates.ts githubUpdateFeed for the running version and arch), and whether, and by what, it was overridden.
 */
export function updateFeedInfo(o, version, arch) {
  if (o.updateFeed !== '') return { url: o.updateFeed, overridden: true, from: o.updateFeedFrom }
  return { url: `https://update.electronjs.org/${RELEASE_REPOSITORY}/darwin-${arch}/${encodeURIComponent(version)}`, overridden: false }
}

/** The build's line about the update feed: loud when the feed is not the GitHub release feed. */
export function updateFeedLine(o) {
  if (o.updateFeed === '') return `== update feed: the GitHub release feed (update.electronjs.org/${RELEASE_REPOSITORY}); the CLI shows update notices`
  return `!! UPDATE FEED OVERRIDDEN by ${o.updateFeedFrom}: ${o.updateFeed}. The app takes its updates from there only and the CLI shows no update notice; recorded in build-info.json`
}

/**
 * The pinned SHA-256 of `electron-v<electronVersion>-darwin-<arch>.zip`, as @electron/get's `checksums` (step 4),
 * from the electron package's parsed package.json (`pkg`) and checksums.json (`checksums`). Fails unless the package is
 * electron `electronVersion` and lists that zip with a SHA-256.
 */
export function electronChecksums({ pkg, checksums, electronVersion, arch }) {
  if (pkg?.name !== 'electron' || pkg.version !== electronVersion) {
    throw new Fail(`node_modules/electron is ${pkg?.name === 'electron' ? pkg.version : 'not the electron package'}; this build pins Electron ${electronVersion}`)
  }
  const zip = `electron-v${electronVersion}-darwin-${arch}.zip`
  const hash = checksums !== null && typeof checksums === 'object' && Object.hasOwn(checksums, zip) ? checksums[zip] : undefined
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new Fail(`node_modules/electron/checksums.json lists no SHA-256 for ${zip}`)
  return { [zip]: hash }
}

/** electronChecksums from `src`'s node_modules/electron, installed by npm ci from the staged lockfile (regular files in `src` only). */
export function stagedElectronChecksums(src, electronVersion, arch) {
  const read = name => {
    const file = path.join(src, 'node_modules', 'electron', name)
    const st = fs.lstatSync(file, { throwIfNoEntry: false })
    if (st === undefined || !st.isFile() || !fs.realpathSync(file).startsWith(fs.realpathSync(src) + path.sep)) {
      throw new Fail(`node_modules/electron/${name} is not a regular file of the staged source`)
    }
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch (e) {
      throw new Fail(`node_modules/electron/${name}: ${e.message}`)
    }
  }
  return electronChecksums({ pkg: read('package.json'), checksums: read('checksums.json'), electronVersion, arch })
}

/**
 * The names @electron/get's artifact-utils.js mirrorVar reads, in every spelling it tries: npm_config_electron_* and
 * NPM_CONFIG_ELECTRON_* (npm sets these from .npmrc when it runs the build), npm_package_config_electron_* (npm sets
 * these from package.json "config"), and ELECTRON_*. @electron/get reads no .npmrc or package.json itself, only these
 * variables. Case is ignored, so this matches a few names @electron/get does not read.
 */
const ELECTRON_GET_SETTING = /^(?:npm_config_electron_|npm_package_config_electron_|electron_)(mirror|nightly_?mirror|custom_?dir|custom_?filename|custom_?version)$/i

/**
 * The variables in `env` that change @electron/get's download, sorted. `refused`: another version, URL path, file name
 * or nightly mirror, set at all (even empty). A release never needs them, and another version can be one that
 * @electron/get checks no checksum for (before 1.3.2). `noted`: a mirror, or ELECTRON_GET_USE_PROXY, when not empty.
 * These only move the download, which is still checked against the pin.
 */
export function electronDownloadSettings(env) {
  const refused = []
  const noted = []
  for (const name of Object.keys(env).sort()) {
    const setting = ELECTRON_GET_SETTING.exec(name)?.[1].toLowerCase()
    if (setting !== undefined && setting !== 'mirror') refused.push(name)
    else if (env[name] && (setting === 'mirror' || name === 'ELECTRON_GET_USE_PROXY')) noted.push(name)
  }
  return { refused, noted }
}

/** Fails when `env` holds a refused @electron/get setting (electronDownloadSettings); returns the noted ones. */
export function checkElectronDownloadSettings(env) {
  const { refused, noted } = electronDownloadSettings(env)
  if (refused.length > 0) {
    throw new Fail(`${refused.join(', ')} set: @electron/get would fetch another Electron version, path or file, which a release never uses. ` +
      `Unset ${refused.length === 1 ? 'it' : 'them'} (npm also sets npm_config_* from .npmrc and npm_package_config_* from package.json "config")`)
  }
  return noted
}

// ---------------------------------------------------------------------------
// Source

/** The paths of `git status --porcelain=v1 -z` output, one `XY path` per change (a rename's source path dropped). */
export function parsePorcelain(z) {
  const out = []
  const fields = z.split('\0')
  for (let i = 0; i < fields.length; i++) {
    if (fields[i] === '') continue
    out.push(fields[i])
    if (fields[i][0] === 'R' || fields[i][0] === 'C') i++
  }
  return out
}

/** HEAD's commit and the tree's changes from it under CLEAN_PATHS (untracked files included). `root` is the repository's top. */
export function sourceState(root = ROOT) {
  let top
  try {
    top = git(root, ['rev-parse', '--show-toplevel']).trim()
  } catch {
    throw new Fail(`${root} is not a git checkout: a build records the commit it was made from`)
  }
  if (fs.realpathSync(top) !== fs.realpathSync(root)) throw new Fail(`${root} is not the top of its git checkout (${top})`)
  const commit = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']).trim()
  const changes = parsePorcelain(git(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none', '--', ...CLEAN_PATHS]))
  return { commit, dirty: changes.length > 0, changes }
}

/** Refuses a dirty tree unless the options allow it (parseArgs dirtyAllowed). */
export function checkSource(state, o) {
  if (!state.dirty || o.dirtyAllowed !== null) return
  const shown = state.changes.slice(0, 12).map(c => `\n  ${c}`).join('')
  const more = state.changes.length > 12 ? `\n  … and ${state.changes.length - 12} more` : ''
  throw new Fail(`the tree differs from HEAD ${state.commit.slice(0, 12)} under ${CLEAN_PATHS.join(', ')}:${shown}${more}\n` +
    'commit (a release is built from a commit), or pass --allow-dirty for a build recorded as dirty')
}

/**
 * Copies the files git sees under SOURCE_PATHS into `dir` (see "Source" in the header) and, for a clean tree, checks
 * the copy against `state.commit`'s blobs. Returns the copied paths, sorted.
 */
export function stageSource(root, dir, state) {
  const listed = [...new Set(git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_PATHS]).split('\0').filter(Boolean))].sort()
  const files = []
  for (const rel of listed) {
    const abs = path.join(root, rel)
    const st = fs.lstatSync(abs, { throwIfNoEntry: false })
    if (st === undefined) continue
    if (!st.isFile()) throw new Fail(`${rel}: ${st.isSymbolicLink() ? 'a link' : 'not a regular file (a submodule?)'}; the build copies regular files only`)
    const dest = path.join(dir, rel)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    fs.copyFileSync(abs, dest)
    fs.chmodSync(dest, (st.mode & 0o111) !== 0 ? 0o755 : 0o644)
    files.push(rel)
  }
  if (!state.dirty) checkAgainstCommit(root, dir, files, state.commit)
  return files
}

/** The staged copy of a clean tree is exactly `commit`'s files under SOURCE_PATHS: the same paths, blob ids and modes. */
function checkAgainstCommit(root, dir, files, commit) {
  const tree = new Map()
  for (const record of git(root, ['ls-tree', '-r', '-z', '--full-tree', commit, '--', ...SOURCE_PATHS]).split('\0').filter(Boolean)) {
    const tab = record.indexOf('\t')
    const [mode, type, id] = record.slice(0, tab).split(' ')
    tree.set(record.slice(tab + 1), { mode, type, id })
  }
  const staged = new Set(files)
  const wrong = [...tree.keys()].filter(rel => !staged.has(rel)).map(rel => `${rel} (not staged)`)
  for (const rel of files) {
    const want = tree.get(rel)
    if (want === undefined) { wrong.push(`${rel} (not in the commit)`); continue }
    const data = fs.readFileSync(path.join(dir, rel))
    const id = crypto.createHash(want.id.length === 64 ? 'sha256' : 'sha1').update(`blob ${data.length}\0`).update(data).digest('hex')
    const mode = (fs.statSync(path.join(dir, rel)).mode & 0o111) !== 0 ? '100755' : '100644'
    if (want.type !== 'blob' || want.id !== id || want.mode !== mode) wrong.push(`${rel} (${want.id !== id ? 'content' : 'mode'})`)
  }
  if (wrong.length > 0) throw new Fail(`the staged source is not ${commit.slice(0, 12)}'s, although git status shows no change: ${wrong.slice(0, 12).join(', ')}`)
}

/** Fails when a directory above `dir` holds a node_modules, which module resolution from `dir` could fall back to. */
export function checkNoNodeModulesAbove(dir) {
  for (let d = path.dirname(dir); ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'node_modules'))) throw new Fail(`${path.join(d, 'node_modules')} is above the staged source; module resolution could reach it`)
    if (path.dirname(d) === d) return
  }
}

/** The staged source: `{ dir, files }`, node_modules installed from its package-lock.json. */
function prepareSource(state) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lsbuild-')))
  try {
    checkNoNodeModulesAbove(dir)
    const files = stageSource(ROOT, dir, state)
    run('npm', ['ci', '--ignore-scripts', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir })
    return { dir, files }
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true })
    throw e
  }
}

/**
 * A module of the staged source's node_modules (by package name) or its scripts (by path), never the repository's. With
 * `from`, a package name resolves the way package `from` resolves it (@electron/get as @electron/packager imports it).
 */
async function stagedImport(src, name, from = null) {
  const root = createRequire(path.join(src, 'package.json'))
  const file = name.startsWith('scripts/') ? path.join(src, name) : (from === null ? root : createRequire(root.resolve(from))).resolve(name)
  if (!file.startsWith(src + path.sep)) throw new Fail(`${name} resolves outside the staged source: ${file}`)
  return import(pathToFileURL(file).href)
}

// ---------------------------------------------------------------------------
// Steps

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok || res.body === null) throw new Fail(`download ${url}: HTTP ${res.status}`)
  const tmp = `${dest}.part`
  fs.writeFileSync(tmp, Buffer.from(await res.arrayBuffer()))
  fs.renameSync(tmp, dest)
}

/** Step 3: bin/node of the pinned release for `arch`, verified twice, into `out`. */
async function fetchNode(arch, out) {
  const dir = path.join(CACHE, `node-${NODE_VERSION}`)
  fs.mkdirSync(dir, { recursive: true })
  const name = `node-${NODE_VERSION}-darwin-${arch}`
  const tarball = path.join(dir, `${name}.tar.gz`)
  const sums = path.join(dir, 'SHASUMS256.txt')
  if (!fs.existsSync(sums)) await download(`${NODE_DIST}/SHASUMS256.txt`, sums)
  if (!fs.existsSync(tarball)) { log(`downloading ${name}.tar.gz`); await download(`${NODE_DIST}/${name}.tar.gz`, tarball) }
  const listed = fs.readFileSync(sums, 'utf8').split('\n').map(l => l.trim().split(/\s+/)).find(f => f[1] === `${name}.tar.gz`)?.[0]
  const actual = sha256(tarball)
  if (listed !== NODE_SHA256[arch] || actual !== NODE_SHA256[arch]) {
    fs.rmSync(tarball, { force: true })
    throw new Fail(`${name}.tar.gz: SHA-256 ${actual}, SHASUMS256.txt ${listed}, pinned ${NODE_SHA256[arch]}; removed`)
  }
  const x = path.join(path.dirname(out), 'node-extract')
  fs.rmSync(x, { recursive: true, force: true })
  fs.mkdirSync(x, { recursive: true })
  run('/usr/bin/tar', ['-xzf', tarball, '-C', x, `${name}/bin/node`])
  const node = path.join(x, name, 'bin', 'node')
  const st = fs.lstatSync(node)
  if (!st.isFile()) throw new Fail(`${name}/bin/node is not a regular file`)
  const archs = run('/usr/bin/lipo', ['-archs', node], { capture: true }).trim()
  if (archs !== SWIFT_ARCH[arch]) throw new Fail(`${name}/bin/node is ${archs}, expected ${SWIFT_ARCH[arch]}`)
  fs.copyFileSync(node, out)
  fs.chmodSync(out, 0o755)
  fs.rmSync(x, { recursive: true, force: true })
}

/** Step 1 (CLI half) and the production node_modules: a self-contained Resources/cli, compiled from `src`. */
function stageCli(src, cli, githubReleaseUpdates) {
  const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
  fs.rmSync(cli, { recursive: true, force: true })
  fs.mkdirSync(cli, { recursive: true })
  run(path.join(src, 'node_modules', '.bin', 'tsc'), ['-p', path.join(src, 'tsconfig.json'), '--outDir', path.join(cli, 'dist'), '--sourceMap', 'false'])
  fs.copyFileSync(path.join(src, 'package.json'), path.join(cli, 'package.json'))
  fs.cpSync(path.join(src, 'skills', 'locket'), path.join(cli, 'skills', 'locket'), { recursive: true })
  fs.copyFileSync(path.join(src, 'package-lock.json'), path.join(cli, 'package-lock.json'))
  run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: cli })
  fs.rmSync(path.join(cli, 'package-lock.json'))
  fs.rmSync(path.join(cli, 'node_modules', '.package-lock.json'), { force: true })
  fs.rmSync(path.join(cli, 'node_modules', '.bin'), { recursive: true, force: true })
  // The packaged CLI shares the app's version and release channel, wherever the user installs the bundle.
  fs.writeFileSync(path.join(cli, 'package.json'), JSON.stringify({ name: pkg.name, version: pkg.version, githubReleaseUpdates, private: true, type: 'module', license: pkg.license }, null, 2) + '\n')
  for (const e of walk(cli)) {
    if (e.kind === 'link' || e.kind === 'other') throw new Fail(`Resources/cli/${e.rel}: a link or special file`)
    if (e.kind === 'file' && (e.rel.endsWith('.node') || isMachO(e.abs))) throw new Fail(`Resources/cli/${e.rel}: a native module; the CLI must be JavaScript only`)
  }
}

/** Step 4 (the addon): `src`'s native/app-addon/build.sh for `arch`, then its fresh output; null with --no-addon. */
function buildAddon(src, arch, identity, noAddon) {
  if (noAddon) {
    console.log('!! NO ACTIVATION ADDON (--no-addon): the focus hand-off falls back to a click (§7.4)')
    return null
  }
  const addon = path.join(src, 'native', 'app-addon', 'bin', `activation-${SWIFT_ARCH[arch]}.node`)
  const started = Date.now()
  run('/bin/bash', [path.join(src, 'native', 'app-addon', 'build.sh')], { env: { ...process.env, CODESIGN_IDENTITY: identity, ARCHS: SWIFT_ARCH[arch] } })
  const st = fs.lstatSync(addon, { throwIfNoEntry: false })
  if (st === undefined || !st.isFile() || st.mtimeMs < started - 1000 || !isMachO(addon)) {
    throw new Fail(`native/app-addon/build.sh did not produce a fresh ${path.relative(src, addon)} (pass --no-addon to build without it)`)
  }
  return addon
}

/**
 * Step 4 (the Electron zip): the zip `checksums` pins (stagedElectronChecksums), fetched by `src`'s @electron/get
 * (downloaded, or from its cache) and checked by it against the pin. Then a copy in `dir`, hashed here and compared
 * with the pin again, so the check holds even where @electron/get skips its own (versions before 1.3.2) and whatever
 * happens to its cache afterwards. Returns `dir`, for packager's electronZipDir. `get` is for the tests only (a
 * downloader, a cache root, mirror options); buildApp passes none.
 */
export async function fetchElectronZip({ src, electronVersion, arch, checksums, dir, get = {} }) {
  checkElectronDownloadSettings(process.env)
  const [[name, pinned]] = Object.entries(checksums)
  const { downloadArtifact } = await stagedImport(src, '@electron/get', '@electron/packager')
  const fetched = await downloadArtifact({ ...get, version: electronVersion, platform: 'darwin', arch, artifactName: 'electron', checksums })
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  const zip = path.join(dir, name)
  fs.copyFileSync(fetched, zip)
  const actual = sha256(zip)
  if (actual !== pinned) throw new Fail(`${name}: SHA-256 ${actual}, but node_modules/electron/checksums.json pins ${pinned}`)
  log(`${name}: SHA-256 ${actual}, as pinned`)
  return dir
}

/** Step 4: packager on the pinned Electron zip (fetchElectronZip), then our parts (from `src`). Returns the app path. */
async function packageApp({ src, electronVersion, checksums, arch, stage, appCode, team, helperDir, identity, noAddon }) {
  const { packager } = await stagedImport(src, '@electron/packager')
  const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
  const electronZipDir = await fetchElectronZip({ src, electronVersion, arch, checksums, dir: path.join(stage, 'electron-zip') })
  const out = path.join(stage, 'packager')
  fs.rmSync(out, { recursive: true, force: true })
  const tmpdir = path.join(stage, 'packager-tmp')
  fs.mkdirSync(tmpdir, { recursive: true })
  const [dir] = await packager({
    dir: appCode, out, tmpdir, platform: 'darwin', arch, electronVersion,
    // The zip fetchElectronZip hashed: packager unpacks it and downloads nothing.
    electronZipDir,
    asar: true, prune: false, overwrite: true, quiet: true, junk: true, derefSymlinks: true,
    name: 'Locket', executableName: 'Locket', appBundleId: APP_ID, appVersion: pkg.version, buildVersion: pkg.version,
    appCategoryType: 'public.app-category.developer-tools', icon: path.join(src, 'packaging', 'AppIcon.icns'),
    extendInfo: { ...readPlist(path.join(src, 'packaging', 'Info.plist')), CFBundleIconFile: 'AppIcon.icns' },
  })
  const app = path.join(dir, APP_NAME)
  const contents = path.join(app, 'Contents')
  const info = readPlist(path.join(contents, 'Info.plist'))
  if (typeof info.ElectronAsarIntegrity?.['Resources/app.asar']?.hash !== 'string') throw new Fail('Info.plist has no ElectronAsarIntegrity for Resources/app.asar')
  // Electron's template allows arbitrary loads (ATS) and carries privacy usage strings (camera, microphone, …): the app
  // makes no requests and asks for no device, so both go, and macOS refuses such access outright.
  for (const key of Object.keys(info).filter(k => k === 'NSAppTransportSecurity' || /^NS[A-Za-z]+UsageDescription$/.test(k))) {
    run('/usr/bin/plutil', ['-remove', key, path.join(contents, 'Info.plist')], { capture: true })
  }
  fs.rmSync(path.join(contents, 'Resources', 'electron.icns'), { force: true })
  if (!fs.existsSync(path.join(contents, 'Resources', 'AppIcon.icns'))) throw new Fail('packager did not install AppIcon.icns')

  fs.mkdirSync(path.join(contents, 'Helpers'), { recursive: true })
  const helper = path.join(helperDir, SWIFT_ARCH[arch], 'locket-helper')
  fs.copyFileSync(helper, path.join(contents, 'Helpers', 'locket-helper'))
  fs.chmodSync(path.join(contents, 'Helpers', 'locket-helper'), 0o755)
  await fetchNode(arch, path.join(contents, 'Helpers', 'node'))

  const cli = path.join(contents, 'Resources', 'cli')
  fs.cpSync(path.join(stage, 'cli'), cli, { recursive: true, verbatimSymlinks: true })
  const signing = path.join(cli, 'dist', 'native', 'signing.js')
  fs.writeFileSync(signing, withTeam(fs.readFileSync(signing, 'utf8'), team))
  fs.mkdirSync(path.join(contents, 'Resources', 'bin'), { recursive: true })
  fs.copyFileSync(path.join(src, 'packaging', 'bin', 'locket'), path.join(contents, 'Resources', 'bin', 'locket'))
  fs.chmodSync(path.join(contents, 'Resources', 'bin', 'locket'), 0o755)

  const addon = buildAddon(src, arch, identity, noAddon)
  if (addon !== null) {
    fs.mkdirSync(path.join(contents, 'Resources', 'addon'), { recursive: true })
    fs.copyFileSync(addon, path.join(contents, 'Resources', 'addon', 'activation.node'))
    log(`activation addon: ${path.relative(src, addon)}, built now`)
  }
  return app
}

/** Step 5: fuses, then every signature inside out (`src`'s entitlements). */
async function fuseAndSign(src, app, arch, identity, adHoc) {
  const { flipFuses, FuseVersion, FuseV1Options } = await stagedImport(src, '@electron/fuses')
  const ENTITLEMENTS = entitlements(src)
  const config = { version: FuseVersion.V1, resetAdHocDarwinSignature: adHoc }
  for (const [name, on] of Object.entries(EXPECTED_FUSES)) config[FuseV1Options[name]] = on
  await flipFuses(app, config)

  const sign = (file, extra = {}) => run('/usr/bin/codesign', codesignArgs({ identity, file, ...extra }), { capture: true })
  // Electron's code: hardened with a Team ID only (see the header).
  const signElectron = (file, extra = {}) => sign(file, { runtime: !adHoc, ...extra })
  const contents = path.join(app, 'Contents')
  const covered = new Set()
  for (const { file, executable } of electronSigningTargets(app, 'Locket Helper')) {
    signElectron(file, file.endsWith('.app') ? { entitlements: ENTITLEMENTS.app } : {})
    covered.add(path.relative(app, executable))
  }
  sign(path.join(contents, 'Helpers', 'node'), { identifier: NODE_ID, entitlements: ENTITLEMENTS.node[arch] })
  sign(path.join(contents, 'Helpers', 'locket-helper'), { identifier: HELPER_ID })
  covered.add('Contents/Helpers/node').add('Contents/Helpers/locket-helper')
  const addon = path.join(contents, 'Resources', 'addon', 'activation.node')
  if (fs.existsSync(addon)) { signElectron(addon, { identifier: ADDON_ID }); covered.add('Contents/Resources/addon/activation.node') }
  covered.add('Contents/MacOS/Locket')
  for (const e of walk(app)) {
    if (e.kind === 'file' && isMachO(e.abs) && (!covered.has(e.rel) || expectedCode(e.rel, arch) === null)) {
      throw new Fail(`unexpected code at ${e.rel}: not signed by this build`)
    }
  }
  signElectron(app, { identifier: APP_ID, entitlements: ENTITLEMENTS.app })
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', app], { capture: true })
}

/** Step 6 for `target` (the app or the dmg): notarize (which staples), then validate the ticket. */
async function notarizeAndStaple(src, target, profile) {
  const { notarize } = await stagedImport(src, '@electron/notarize')
  log(`notarizing ${path.basename(target)} (keychain profile ${profile}); this takes minutes`)
  await notarize({ appPath: target, keychainProfile: profile })
  run('/usr/bin/xcrun', ['stapler', 'validate', target], { capture: true })
}

/** Create the Finder installer around an already signed app. */
export async function buildDmg({ src, app, dmg, identity, adHoc, profile }) {
  const layout = path.join(src, 'packaging', 'dmg')
  const work = fs.mkdtempSync(path.join(path.dirname(dmg), '.dmg-'))
  try {
    const venv = path.join(work, 'venv')
    const python = path.join(venv, 'bin', 'python')
    run('/usr/bin/python3', ['-m', 'venv', venv])
    run(python, ['-m', 'pip', '--disable-pip-version-check', 'install', '--only-binary=:all:', '--require-hashes', '-r', path.join(layout, 'requirements.txt')])
    run('/usr/bin/xcrun', ['swift', path.join(layout, 'background.swift'), work])
    const background = path.join(work, 'installer.tiff')
    run('/usr/bin/tiffutil', ['-cathidpicheck', path.join(work, 'background.tiff'), path.join(work, 'background@2x.tiff'), '-out', background])
    const candidate = path.join(work, path.basename(dmg))
    run(python, ['-I', path.join(layout, 'build.py'), app, background, candidate])
    if (!adHoc) {
      run('/usr/bin/codesign', ['--force', '--sign', identity, '--timestamp', candidate], { capture: true })
      if (profile) await notarizeAndStaple(src, candidate, profile)
    }
    fs.renameSync(candidate, dmg)
  } finally {
    fs.rmSync(work, { recursive: true, force: true })
  }
}

/** Step 7: the zip and the dmg next to the app. */
async function archives({ src, app, outDir, arch, identity, adHoc, profile }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'))
  const { zip, dmg } = releaseArchivePaths(outDir, pkg.version, arch)
  fs.rmSync(zip, { force: true })
  run('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip])
  await buildDmg({ src, app, dmg, identity, adHoc, profile })
  log(`${path.relative(ROOT, zip)} (${fs.statSync(zip).size} B), ${path.relative(ROOT, dmg)} (${fs.statSync(dmg).size} B)`)
  return { zip, dmg }
}

/** build-info.json's content for one arch (see "Source" in the header). */
export function buildInfo({ state, o, team, arch, version, electronVersion, electronZip, lockfile, cdhash, files, notarized }) {
  const [[zip, zipSha256]] = Object.entries(electronZip)
  return {
    name: 'Locket', version, arch,
    commit: state.commit, dirty: state.dirty, ...(state.dirty ? { changes: state.changes, dirtyAllowedBy: o.dirtyAllowed } : {}),
    packageLock: { sha256: lockfile },
    node: NODE_VERSION, electron: electronVersion, electronZip: { file: zip, sha256: zipSha256 },
    updateFeed: updateFeedInfo(o, version, arch),
    identity: o.adHoc ? 'ad hoc' : o.identity, team, notarized,
    app: { cdhash },
    archives: Object.fromEntries(Object.entries(files).map(([kind, file]) => [kind, { file: path.basename(file), sha256: sha256(file) }])),
  }
}

export async function buildApp(o) {
  log(`Locket.app ${o.archs.join(' + ')}, identity ${o.adHoc ? 'ad hoc' : o.identity}`)
  console.log(updateFeedLine(o))
  // Before anything else: a setting for another Electron version, path or file fails the build (step 4).
  const electronGet = checkElectronDownloadSettings(process.env)
  if (electronGet.length > 0) {
    console.log(`!! ${electronGet.join(', ')} set: @electron/get may download Electron from elsewhere; the zip must still match the pinned SHA-256`)
  }
  const profile = process.env['LOCKET_NOTARY_PROFILE'] ?? ''
  const state = sourceState()
  checkSource(state, o)
  if (state.dirty) {
    console.log(`!! DIRTY TREE (${o.dirtyAllowed}): HEAD ${state.commit} plus ${state.changes.length} changed path(s) under ${CLEAN_PATHS.join(', ')}; recorded in build-info.json`)
  }
  const source = prepareSource(state)
  const src = source.dir
  try {
    log(`source: ${source.files.length} files ${state.dirty ? 'from the working tree (as git sees it)' : `exactly as in ${state.commit}`}, in ${src}; node_modules from package-lock.json (npm ci --ignore-scripts)`)
    const { buildAppCode, ELECTRON_VERSION: electronVersion } = await stagedImport(src, 'scripts/build-app-code.mjs')
    const { verifyApp } = await stagedImport(src, 'scripts/verify-app.mjs')
    const version = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8')).version
    const lockfile = sha256(path.join(src, 'package-lock.json'))
    // 4's pin, read before anything is built: the staged electron package must be ELECTRON_VERSION and list each zip.
    const electronZips = Object.fromEntries(o.archs.map(arch => [arch, stagedElectronChecksums(src, electronVersion, arch)]))
    log(`Electron ${electronVersion}: ${Object.values(electronZips).map(c => Object.keys(c)[0]).join(', ')} pinned by the lockfile's node_modules/electron/checksums.json`)
    // 2. The helper's release flavour, both requested arches at once, into staging; TEAM is what it compiled in.
    const helperDir = path.join(TMP, 'app-build', 'helper')
    fs.rmSync(helperDir, { recursive: true, force: true })
    run('/bin/bash', [path.join(src, 'native', 'helper', 'build.sh'), '--release', '--out', helperDir], {
      env: { ...process.env, CODESIGN_IDENTITY: o.identity, ARCHS: o.archs.map(a => SWIFT_ARCH[a]).join(' ') },
    })
    const team = teamFromSwift(fs.readFileSync(path.join(helperDir, 'SigningTeam.swift'), 'utf8'))
    if ((team === null) !== o.adHoc) throw new Fail(`the helper's TEAM (${team}) does not match the identity (${o.identity})`)
    log(`TEAM ${team ?? 'none (ad hoc)'}`)

    const results = []
    const githubReleaseUpdates = o.updateFeed === ''
    for (const arch of o.archs) {
      const stage = path.join(TMP, 'app-build', arch)
      fs.rmSync(stage, { recursive: true, force: true })
      fs.mkdirSync(stage, { recursive: true })
      // 1. The CLI and the app code.
      stageCli(src, path.join(stage, 'cli'), githubReleaseUpdates)
      const appCode = await buildAppCode({ mode: 'release', out: path.join(stage, 'app-code'), updateFeed: o.updateFeed, signingTeam: team })
      // 4, 5.
      const built = await packageApp({ src, electronVersion, checksums: electronZips[arch], arch, stage, appCode, team, helperDir, identity: o.identity, noAddon: o.noAddon })
      await fuseAndSign(src, built, arch, o.identity, o.adHoc)
      const outDir = path.join(TMP, 'app-release', arch)
      fs.rmSync(outDir, { recursive: true, force: true })
      fs.mkdirSync(outDir, { recursive: true })
      const app = path.join(outDir, APP_NAME)
      run('/usr/bin/ditto', [built, app])
      fs.rmSync(stage, { recursive: true, force: true })
      // 6.
      const notarized = !o.adHoc && profile !== ''
      if (notarized) {
        await notarizeAndStaple(src, app, profile)
      } else {
        console.log(`!! NOT NOTARIZED: ${o.adHoc ? 'the build is ad hoc' : 'LOCKET_NOTARY_PROFILE is not set'}. Gatekeeper will refuse this app on another Mac.`)
      }
      // 7, 8.
      const files = await archives({ src, app, outDir, arch, identity: o.identity, adHoc: o.adHoc, profile })
      const failed = await verifyApp(app, { noAddon: o.noAddon, archives: files, githubReleaseUpdates })
      if (failed > 0) throw new Fail(`verify-app: ${failed} check(s) failed for ${arch}`)
      const info = buildInfo({ state, o, team, arch, version, electronVersion, electronZip: electronZips[arch], lockfile, cdhash: cdhashOf(app), files, notarized })
      fs.writeFileSync(path.join(outDir, 'build-info.json'), JSON.stringify(info, null, 2) + '\n')
      log(`${path.relative(ROOT, path.join(outDir, 'build-info.json'))}: ${state.commit}${state.dirty ? ' (dirty)' : ''}`)
      results.push({ arch, app, ...files })
    }
    fs.rmSync(helperDir, { recursive: true, force: true })
    return results
  } finally {
    fs.rmSync(src, { recursive: true, force: true })
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const results = await buildApp(parseArgs(process.argv.slice(2)))
    for (const r of results) log(`${r.arch}: ${path.relative(ROOT, r.app)}`)
  } catch (e) {
    if (e instanceof Fail) { console.error(`build-app: ${e.message}`); process.exit(1) }
    throw e
  }
}
