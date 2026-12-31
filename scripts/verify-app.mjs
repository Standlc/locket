#!/usr/bin/env node
// Checks a packaged Locket.app (docs/electron-app.md §10.3) and fails on the first class of problem it finds:
//
//   node scripts/verify-app.mjs [APP] [--no-addon] [--dmg DMG] [--zip ZIP] [--run-as-node] [--live]
//
// APP defaults to .tmp-dist/app-release/<host arch>/Locket.app; DMG and ZIP to the build's archives next to it
// (`Locket-<version>-<arch>.dmg` and `Locket-<version>-darwin-<arch>.zip`, skipped loudly when absent).
// Headless checks (never a window, a prompt or focus; the dmg is attached -nobrowse -noautoopen at a temporary mount point):
//   - codesign --verify --strict --deep; every Mach-O in the bundle is one of expectedCode's places with exactly its
//     identifier, entitlements and the hardened runtime (Electron's code ad hoc excepted: build-app.mjs signs it without
//     the runtime then, as a hardened ad hoc app cannot load its own framework), and all carry the same signer (one
//     Team ID, or all ad hoc);
//   - the fuses of §7.2 (@electron/fuses); Info.plist's ElectronAsarIntegrity equals the hash of app.asar's header
//     (@electron/asar), and app.asar holds exactly the app's files;
//   - the layout of §3 and the Info.plist keys (LSEnvironment exactly MallocNanoZone=0 and NODE_DISABLE_COMPILE_CACHE=1);
//     the activation addon Resources/addon/activation.node (com.locket.app.activation) unless --no-addon;
//     Resources/bin/locket is packaging/bin/locket, mode 0755; the CLI under Resources/cli holds no native module, no
//     Mach-O and no link;
//   - TEAM: the bundled helper's (its `debug-trust`), the app's Team ID and the CLI's signing.js are one value (all
//     null ad hoc); the helper is the release flavour (no dev layout) and derives this bundle from its own path; with a
//     real identity, its launcher check's static validation passes for the bundle and fails for a clone whose
//     Resources/cli was changed;
//   - the bundled node runs under the hardened runtime, and `locket --version` answers (a temporary home,
//     LOCKET_HELPER=none), with NODE_OPTIONS set, and with NODE_COMPILE_CACHE set without node writing a cache
//     there (the launcher keeps every NODE_* from the bundled node);
//   - the archives: the dmg holds Locket.app, the Applications link, the Finder store and its background; the zip holds
//     Locket.app, always a real directory (a link would carry codesign to the build's own copy); the app in each
//     is this build (same CDHash) and passes codesign --verify --strict --deep; with a real identity, spctl -a -t open
//     --context context:primary-signature on the dmg;
//   - with a real identity: spctl --assess --type execute and xcrun stapler validate (skipped, loudly, when ad hoc);
//   - --run-as-node: ELECTRON_RUN_AS_NODE=1 "<app>/Contents/MacOS/Locket" -e 'console.log(1)' --refused-switch
//     must not print 1 and must exit 64: with RunAsNode off it starts the app, whose release argv check refuses the
//     switches before any window (src/app/main/args.ts). Killed after 60 s (Rosetta's first translation of an x64 build is slow).
// --live (manual, scripts/manual-test.sh; it opens the app, so an agent never runs it): the app opened normally is
// attested by its own helper (`nativeWindow`); opened with NODE_COMPILE_CACHE in its environment it is not, and node
// writes no cache (LSEnvironment); opened with --remote-debugging-port=0 or --inspect it exits at once without a
// window.sock.
//
// Exports the expectations (expectedCode, EXPECTED_FUSES, …) for scripts/build-app.mjs and the tests.
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { once } from 'node:events'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
export const APP_NAME = 'Locket.app'
export const APP_ID = 'com.locket.app'
export const HELPER_APP_ID = 'com.locket.app.helper'
export const NODE_ID = 'com.locket.node'
export const HELPER_ID = 'com.locket.helper'
export const ADDON_ID = 'com.locket.app.activation'
export const NODE_VERSION = 'v24.22.3'
export const JIT = Object.freeze({ 'com.apple.security.cs.allow-jit': true })
/**
 * The bundled node's entitlements per arch: the official x64 Node's V8 does not use MAP_JIT and aborts under the
 * hardened runtime without allow-unsigned-executable-memory (native/spike-electron/README.md); arm64 needs allow-jit.
 */
export const NODE_ENTITLEMENTS = Object.freeze({
  arm64: JIT,
  x64: Object.freeze({ ...JIT, 'com.apple.security.cs.allow-unsigned-executable-memory': true }),
})
export const LAUNCHER_SOURCE = path.join(ROOT, 'packaging', 'bin', 'locket')

/** The Electron helper apps packager makes, by suffix of `Locket Helper`. */
export const HELPER_APPS = ['', ' (GPU)', ' (Plugin)', ' (Renderer)']
/** Electron's frameworks: their code carries no entitlements and Electron's own identifiers. */
export const FRAMEWORKS = ['Electron Framework', 'Mantle', 'ReactiveObjC', 'Squirrel']

/**
 * What every Mach-O at `rel` (bundle-relative, `/`) of an `arch` (arm64, x64) bundle must be signed as:
 * `{identifier, entitlements, electron}`, identifier null when it is Electron's own (framework code), `electron` for
 * code the Electron app loads (hardened only with a Team ID); null when no Mach-O may be there at all.
 */
export function expectedCode(rel, arch) {
  if (rel === 'Contents/MacOS/Locket') return { identifier: APP_ID, entitlements: JIT, electron: true }
  if (rel === 'Contents/Helpers/node') return { identifier: NODE_ID, entitlements: NODE_ENTITLEMENTS[arch] ?? null, electron: false }
  if (rel === 'Contents/Helpers/locket-helper') return { identifier: HELPER_ID, entitlements: {}, electron: false }
  if (rel === 'Contents/Resources/addon/activation.node') return { identifier: ADDON_ID, entitlements: {}, electron: true }
  for (const s of HELPER_APPS) {
    if (rel === `Contents/Frameworks/Locket Helper${s}.app/Contents/MacOS/Locket Helper${s}`) {
      return { identifier: HELPER_APP_ID, entitlements: JIT, electron: true }
    }
  }
  for (const f of FRAMEWORKS) {
    if (rel.startsWith(`Contents/Frameworks/${f}.framework/Versions/A/`)) return { identifier: null, entitlements: {}, electron: true }
  }
  return null
}

/** §7.2, set before signing (build-app.mjs) and checked here. Keys are FuseV1Options names. */
export const EXPECTED_FUSES = Object.freeze({
  RunAsNode: false,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
  GrantFileProtocolExtraPrivileges: false,
})

/** What app.asar holds (scripts/build-app-code.mjs), as @electron/asar lists it. */
export const ASAR_FILES = Object.freeze([
  '/main', '/main/main.mjs', '/package.json', '/preload', '/preload/bridge.cjs', '/preload/run.cjs', '/preload/sheet.cjs', '/preload/token.cjs',
  '/web', '/web/app.css', '/web/app.js', '/web/index.html', '/web/run.html', '/web/run.js', '/web/sheet.html', '/web/sheet.js', '/web/token.html', '/web/token.js',
])

/** Info.plist's LSEnvironment (packaging/Info.plist): Electron's MallocNanoZone=0, and no compile cache in main. */
export const LS_ENVIRONMENT = Object.freeze({ MallocNanoZone: '0', NODE_DISABLE_COMPILE_CACHE: '1' })

/** Info.plist keys and values §3 requires (plus the version, checked separately). */
export const INFO_PLIST = Object.freeze({
  CFBundleIdentifier: APP_ID,
  CFBundleExecutable: 'Locket',
  CFBundleName: 'Locket',
  CFBundleIconFile: 'AppIcon.icns',
  ElectronSquirrelPreventDowngrades: true,
  LSMinimumSystemVersion: '13.5',
  LSApplicationCategoryType: 'public.app-category.developer-tools',
})

const MACHO_MAGIC = new Set(['feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca'])

/** Whether the regular file `p` starts with a Mach-O (thin or fat) magic. */
export function isMachO(p) {
  let fd
  try {
    fd = fs.openSync(p, 'r')
    const b = Buffer.alloc(4)
    return fs.readSync(fd, b, 0, 4, 0) === 4 && MACHO_MAGIC.has(b.toString('hex'))
  } catch {
    return false
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
}

/** Every entry below `dir`, as `{rel, abs, kind: 'file'|'dir'|'link'|'other'}`, sorted, without following links. */
export function walk(dir) {
  const out = []
  const visit = rel => {
    for (const name of fs.readdirSync(path.join(dir, rel)).sort()) {
      const r = rel === '' ? name : `${rel}/${name}`
      const abs = path.join(dir, r)
      const st = fs.lstatSync(abs)
      const kind = st.isSymbolicLink() ? 'link' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other'
      out.push({ rel: r, abs, kind })
      if (kind === 'dir') visit(r)
    }
  }
  visit('')
  return out
}

/** Nested signing targets inside out. Signing a bundle also signs its main executable. */
export function* electronSigningTargets(app, helperName) {
  const frameworks = path.join(app, 'Contents', 'Frameworks')
  for (const name of fs.readdirSync(frameworks).filter(name => name.endsWith('.framework')).sort()) {
    const file = path.join(frameworks, name)
    const main = `Versions/A/${path.basename(name, '.framework')}`
    const inner = walk(file).filter(e => e.kind === 'file' && e.rel !== main && isMachO(e.abs))
    for (const e of inner.sort((a, b) => b.rel.split('/').length - a.rel.split('/').length)) {
      yield { file: e.abs, executable: e.abs }
    }
    yield { file, executable: path.join(file, main) }
  }
  for (const suffix of HELPER_APPS) {
    const name = helperName + suffix
    const file = path.join(frameworks, name + '.app')
    yield { file, executable: path.join(file, 'Contents', 'MacOS', name) }
  }
}

/** The signature of `file` as codesign reports it: identifier, flags, team, ad hoc, entitlements (an object). */
export function signatureOf(file) {
  const d = spawnSync('/usr/bin/codesign', ['-d', '--verbose=2', file], { encoding: 'utf8' })
  if (d.status !== 0) return null
  const field = name => d.stderr.match(new RegExp(`^${name}=(.*)$`, 'm'))?.[1] ?? null
  const flags = d.stderr.match(/flags=0x[0-9a-f]+\(([^)]*)\)/)?.[1]?.split(',') ?? []
  const team = field('TeamIdentifier')
  const e = spawnSync('/usr/bin/codesign', ['-d', '--entitlements', '-', '--xml', file], { encoding: 'utf8' })
  let entitlements = {}
  if (e.status === 0 && e.stdout.trim() !== '') {
    entitlements = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', '-'], { input: e.stdout, encoding: 'utf8' }))
  }
  return {
    identifier: field('Identifier'),
    runtime: flags.includes('runtime'),
    adhoc: field('Signature') === 'adhoc' || flags.includes('adhoc'),
    team: team === 'not set' ? null : team,
    entitlements,
  }
}

/** The CDHash codesign reports for `file` (a bundle: its main executable), or null. */
export function cdhashOf(file) {
  const d = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', file], { encoding: 'utf8' })
  return d.status === 0 ? d.stderr.match(/^CDHash=([0-9a-f]{40})$/m)?.[1] ?? null : null
}

/** The answer of `helper debug-trust` to `request` (it attests nothing and shows nothing), or null. */
export function helperTrust(helper, request) {
  const r = spawnSync(helper, ['debug-trust'], { input: JSON.stringify(request), env: { PATH: '/usr/bin:/bin', HOME: os.homedir() }, encoding: 'utf8', timeout: 60_000 })
  try {
    const answer = JSON.parse(r.stdout.split('\n')[0] ?? '')
    return r.status === 0 && answer?.type === 'trust' ? answer : null
  } catch {
    return null
  }
}

export function readPlist(file) {
  return JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '--', file], { encoding: 'utf8' }))
}

function sameJson(a, b) {
  const norm = o => JSON.stringify(Object.keys(o).sort().map(k => [k, o[k]]))
  return norm(a) === norm(b)
}

/** The compiled signing.js TEAM: a string, null, or undefined when the file does not have the expected shape. */
export function compiledTeam(source) {
  const m = source.match(/^export const SIGNING_TEAM = (null|"([A-Z0-9]{10})");$/m)
  if (m === null) return undefined
  return m[2] ?? null
}

/** The checks' tally and output (`log`: console.log, or a collector in the tests). */
export class Checks {
  constructor(log = line => console.log(line)) { this.failed = 0; this.log = log }
  ok(what) { this.log(`ok   ${what}`) }
  fail(what, detail = '') { this.failed++; this.log(`FAIL ${what}${detail ? `\n     ${detail}` : ''}`) }
  check(cond, what, detail) { (cond ? this.ok(what) : this.fail(what, detail)) }
  skip(what) { this.log(`skip ${what}`) }
}

/** The ZIP name identifies its platform and CPU to update.electronjs.org. */
export function releaseArchivePaths(dir, version, arch) {
  return {
    dmg: path.join(dir, `Locket-${version}-${arch}.dmg`),
    zip: path.join(dir, `Locket-${version}-darwin-${arch}.zip`),
  }
}

/** The archives build-app.mjs writes next to `app`, those that exist (null otherwise). */
export function archivesNextTo(app, version, arch) {
  const { dmg, zip } = releaseArchivePaths(path.dirname(app), version, arch)
  return { dmg: fs.existsSync(dmg) ? dmg : null, zip: fs.existsSync(zip) ? zip : null }
}

/** What the top level of a mounted dmg or an extracted zip holds as built (archives() in build-app.mjs). */
const DMG_LAYOUT_FILES = ['.DS_Store', '.background.tiff']
export const ARCHIVE_ROOT = Object.freeze({
  dmg: Object.freeze([APP_NAME, 'Applications', ...DMG_LAYOUT_FILES]),
  zip: Object.freeze([APP_NAME]),
})

/**
 * How the top level `dir` of a mounted dmg or an extracted zip (`kind`) differs from ARCHIVE_ROOT: exactly those names
 * (ditto -x -k folds the zip's __MACOSX back into the files), `Locket.app` a directory and never a link
 * (codesign --verify and cdhashOf follow one to whatever it names, the build's own copy included), and the dmg's
 * Applications a link to /Applications. An empty list: as built.
 */
export function archiveRootFailures(dir, kind) {
  const failures = []
  const names = fs.readdirSync(dir).sort()
  const want = [...ARCHIVE_ROOT[kind]].sort()
  if (JSON.stringify(names) !== JSON.stringify(want)) failures.push(`holds ${JSON.stringify(names)}, not exactly ${JSON.stringify(want)}`)
  const app = fs.lstatSync(path.join(dir, APP_NAME), { throwIfNoEntry: false })
  if (app === undefined || !app.isDirectory()) {
    failures.push(`${APP_NAME} is ${app === undefined ? 'missing' : app.isSymbolicLink() ? `a link to ${fs.readlinkSync(path.join(dir, APP_NAME))}` : 'not a directory'}`)
  }
  if (kind === 'dmg') {
    const link = fs.lstatSync(path.join(dir, 'Applications'), { throwIfNoEntry: false })
    const target = link?.isSymbolicLink() === true ? fs.readlinkSync(path.join(dir, 'Applications')) : null
    if (target !== '/Applications') failures.push(`Applications is ${link === undefined ? 'missing' : target === null ? 'not a link' : `a link to ${target}`}`)
    for (const name of DMG_LAYOUT_FILES) {
      const file = fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (!file?.isFile() || file.size === 0) failures.push(`${name} must be a nonempty regular file`)
    }
  }
  return failures
}

/**
 * The archives hold the app (plus the dmg's installation link and Finder layout), as a real directory that is this build and
 * strictly valid; the dmg is attached hidden and detached again.
 */
export function verifyArchives(c, app, { dmg, zip }, team) {
  const want = cdhashOf(app)
  const inner = (where, root, kind) => {
    const failures = archiveRootFailures(root, kind)
    c.check(failures.length === 0, `${where}: the top level is exactly ${APP_NAME}, a directory${kind === 'dmg' ? ', the Applications link and the Finder layout' : ''}`, failures.join('; '))
    const copy = path.join(root, APP_NAME)
    if (fs.lstatSync(copy, { throwIfNoEntry: false })?.isDirectory() !== true) {
      c.fail(`${where}: the app is this build`, `${APP_NAME} is not a directory in the archive; nothing of it is checked`)
      return
    }
    const deep = spawnSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', '--verbose=1', copy], { encoding: 'utf8' })
    c.check(deep.status === 0, `${where}: the app passes codesign --verify --strict --deep`, deep.stderr.trim())
    c.check(want !== null && cdhashOf(copy) === want, `${where}: the app is this build (CDHash ${want})`)
  }
  if (dmg === null) c.skip('the .dmg: none next to the app (pass --dmg)')
  else {
    const mnt = fs.mkdtempSync('/tmp/lsdmg')
    const attach = spawnSync('/usr/bin/hdiutil', ['attach', '-quiet', '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mnt, dmg], { encoding: 'utf8', timeout: 120_000 })
    c.check(attach.status === 0, `${path.basename(dmg)} attaches (hidden, read-only)`, attach.stderr.trim())
    if (attach.status === 0) {
      try {
        inner(path.basename(dmg), mnt, 'dmg')
        const applications = fs.lstatSync(path.join(mnt, 'Applications'), { throwIfNoEntry: false })?.isSymbolicLink() === true ? fs.readlinkSync(path.join(mnt, 'Applications')) : null
        c.check(applications === '/Applications', `${path.basename(dmg)}: the Applications link`, `${applications}`)
      } finally {
        if (spawnSync('/usr/bin/hdiutil', ['detach', '-quiet', mnt], { timeout: 60_000 }).status !== 0) {
          spawnSync('/usr/bin/hdiutil', ['detach', '-quiet', '-force', mnt], { timeout: 60_000 })
        }
      }
    }
    // rmdir, never a recursive removal: should the detach have failed, the mount point still holds the volume.
    try { fs.rmdirSync(mnt) } catch {}
    if (team !== null) {
      const spctl = spawnSync('/usr/sbin/spctl', ['-a', '-t', 'open', '--context', 'context:primary-signature', '-vv', dmg], { encoding: 'utf8' })
      c.check(spctl.status === 0, `spctl -a -t open --context context:primary-signature ${path.basename(dmg)}`, spctl.stderr.trim())
    } else {
      c.skip(`spctl on ${path.basename(dmg)}: ad hoc, the dmg is not signed`)
    }
  }
  if (zip === null) c.skip('the .zip: none next to the app (pass --zip)')
  else {
    const x = fs.mkdtempSync('/tmp/lszip')
    try {
      const unzip = spawnSync('/usr/bin/ditto', ['-x', '-k', zip, x], { encoding: 'utf8', timeout: 120_000 })
      c.check(unzip.status === 0, `${path.basename(zip)} extracts (ditto -x -k)`, unzip.stderr.trim())
      if (unzip.status === 0) inner(path.basename(zip), x, 'zip')
    } finally {
      fs.rmSync(x, { recursive: true, force: true })
    }
  }
}

/** The headless checks. Returns the number of failures. */
export async function verifyApp(app, { runAsNode = false, noAddon = false, archives = {}, githubReleaseUpdates } = {}) {
  const c = new Checks()
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
  console.log(`# ${app}`)
  if (!fs.existsSync(path.join(app, 'Contents', 'Info.plist'))) {
    c.fail('the app exists', `no ${app}/Contents/Info.plist`)
    return c.failed
  }

  const lipo = spawnSync('/usr/bin/lipo', ['-archs', path.join(app, 'Contents', 'MacOS', 'Locket')], { encoding: 'utf8' }).stdout.trim()
  const arch = lipo === 'arm64' ? 'arm64' : lipo === 'x86_64' ? 'x64' : null
  c.check(arch !== null, `one arch per build (${lipo})`)

  // Signatures.
  const deep = spawnSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', '--verbose=1', app], { encoding: 'utf8' })
  c.check(deep.status === 0, 'codesign --verify --strict --deep', deep.stderr.trim())
  const entries = walk(app)
  const signers = new Set()
  let machos = 0
  for (const e of entries) {
    if (e.kind === 'other') c.fail(`no special file in the bundle (${e.rel})`)
    if (e.kind !== 'file' || !isMachO(e.abs)) continue
    machos++
    const want = expectedCode(e.rel, arch)
    if (want === null) { c.fail(`no unexpected code in the bundle (${e.rel})`); continue }
    const sig = signatureOf(e.abs)
    if (sig === null) { c.fail(`${e.rel} is signed`); continue }
    signers.add(sig.adhoc ? 'ad hoc' : sig.team ?? 'no team')
    const problems = []
    if (want.identifier !== null && sig.identifier !== want.identifier) problems.push(`identifier ${sig.identifier}, expected ${want.identifier}`)
    if (want.entitlements === null || !sameJson(sig.entitlements, want.entitlements)) problems.push(`entitlements ${JSON.stringify(sig.entitlements)}, expected ${JSON.stringify(want.entitlements)}`)
    if (!sig.runtime && !(want.electron && sig.adhoc)) problems.push('no hardened runtime')
    if (problems.length > 0) c.fail(`${e.rel}`, problems.join('; '))
  }
  c.check(machos > 0, `every Mach-O (${machos}) has the identifier, entitlements and hardened runtime of its place`)
  if (signers.has('ad hoc')) console.log('#    ad hoc: Electron\'s code is not hardened (it could not load its own framework); node and the helper are')
  c.check(signers.size === 1, `one signer for all code (${[...signers].join(', ')})`)
  const appSig = signatureOf(path.join(app, 'Contents', 'MacOS', 'Locket'))
  const team = appSig?.adhoc === false ? appSig.team : null

  // Fuses.
  const { getCurrentFuseWire, FuseV1Options, FuseState } = await import('@electron/fuses')
  const wire = await getCurrentFuseWire(app)
  for (const [name, on] of Object.entries(EXPECTED_FUSES)) {
    const state = wire[FuseV1Options[name]]
    c.check(state === (on ? FuseState.ENABLE : FuseState.DISABLE), `fuse ${name} ${on ? 'on' : 'off'}`, `state ${state}`)
  }
  for (const [index, state] of Object.entries(wire)) {
    if (index === 'version') continue
    const name = FuseV1Options[Number(index)]
    if (!(name in EXPECTED_FUSES)) console.log(`#    fuse ${name ?? index}: ${state === FuseState.ENABLE ? 'on' : state === FuseState.DISABLE ? 'off' : state} (not set by §7.2)`)
  }

  // Info.plist and asar integrity.
  const info = readPlist(path.join(app, 'Contents', 'Info.plist'))
  for (const [k, v] of Object.entries(INFO_PLIST)) c.check(info[k] === v, `Info.plist ${k} = ${v}`, `got ${JSON.stringify(info[k])}`)
  c.check(info.LSEnvironment !== null && typeof info.LSEnvironment === 'object' && sameJson(info.LSEnvironment, LS_ENVIRONMENT),
    'Info.plist LSEnvironment is exactly MallocNanoZone=0 and NODE_DISABLE_COMPILE_CACHE=1', JSON.stringify(info.LSEnvironment))
  c.check(info.CFBundleShortVersionString === pkg.version, `Info.plist version ${pkg.version}`, `got ${info.CFBundleShortVersionString}`)
  c.check(typeof info.NSHumanReadableCopyright === 'string' && info.NSHumanReadableCopyright !== '', 'Info.plist NSHumanReadableCopyright')
  c.check(info.NSAppTransportSecurity === undefined, 'Info.plist has no App Transport Security exceptions')
  const usage = Object.keys(info).filter(k => /^NS[A-Za-z]+UsageDescription$/.test(k))
  c.check(usage.length === 0, 'Info.plist asks for no privacy-protected resource (no NS…UsageDescription)', usage.join(' '))
  const asarPath = path.join(app, 'Contents', 'Resources', 'app.asar')
  const integrity = info.ElectronAsarIntegrity
  c.check(integrity !== null && typeof integrity === 'object' && sameJson(Object.keys(integrity).reduce((o, k) => ({ ...o, [k]: true }), {}), { 'Resources/app.asar': true }),
    'Info.plist ElectronAsarIntegrity covers Resources/app.asar only', JSON.stringify(integrity))
  const asar = await import('@electron/asar')
  const header = asar.getRawHeader(asarPath)
  const headerHash = crypto.createHash('sha256').update(header.headerString).digest('hex')
  const entry = integrity?.['Resources/app.asar']
  c.check(entry?.algorithm === 'SHA256' && entry?.hash === headerHash, 'ElectronAsarIntegrity equals the SHA-256 of app.asar\'s header', `${JSON.stringify(entry)} vs ${headerHash}`)
  const listed = asar.listPackage(asarPath, { isPack: false }).map(p => p.split(path.sep).join('/')).sort()
  c.check(JSON.stringify(listed) === JSON.stringify([...ASAR_FILES].sort()), 'app.asar holds exactly the app\'s files', listed.join(' '))

  // Layout (§3).
  for (const rel of [
    'Contents/MacOS/Locket', 'Contents/Frameworks/Electron Framework.framework', 'Contents/Helpers/locket-helper',
    'Contents/Helpers/node', 'Contents/Resources/app.asar', 'Contents/Resources/cli/dist/agent/main.js',
    'Contents/Resources/cli/dist/cli/main.js', 'Contents/Resources/cli/dist/native/signing.js', 'Contents/Resources/cli/package.json',
    'Contents/Resources/cli/skills/locket/SKILL.md', 'Contents/Resources/cli/skills/locket/references/repeated-runs.md',
    'Contents/Resources/cli/skills/locket/references/troubleshooting.md',
    'Contents/Resources/bin/locket', 'Contents/Resources/AppIcon.icns',
    ...HELPER_APPS.map(s => `Contents/Frameworks/Locket Helper${s}.app`),
  ]) c.check(fs.existsSync(path.join(app, rel)), `layout: ${rel}`)
  for (const rel of ['Contents/Resources/app.asar.unpacked', 'Contents/Resources/app', 'Contents/Resources/default_app.asar', 'Contents/Resources/electron.icns']) {
    c.check(!fs.existsSync(path.join(app, rel)), `layout: no ${rel}`)
  }
  const addon = 'Contents/Resources/addon/activation.node'
  if (noAddon) console.log(`!!   --no-addon: ${addon} not required; the focus hand-off falls back to a click (§7.4)`)
  else c.check(fs.lstatSync(path.join(app, addon), { throwIfNoEntry: false })?.isFile() === true && signatureOf(path.join(app, addon))?.identifier === ADDON_ID,
    `layout: ${addon}, the activation addon (${ADDON_ID}; --no-addon builds without it)`)
  const launcher = path.join(app, 'Contents', 'Resources', 'bin', 'locket')
  const lst = fs.lstatSync(launcher, { throwIfNoEntry: false })
  c.check(lst?.isFile() === true && (lst.mode & 0o7777) === 0o755 && fs.readFileSync(launcher).equals(fs.readFileSync(LAUNCHER_SOURCE)),
    'Resources/bin/locket is packaging/bin/locket, mode 0755')

  // The CLI: JavaScript only.
  const cli = path.join(app, 'Contents', 'Resources', 'cli')
  const cliEntries = walk(cli)
  const native = cliEntries.filter(e => e.kind === 'link' || e.kind === 'other' || (e.kind === 'file' && (e.rel.endsWith('.node') || isMachO(e.abs))))
  c.check(native.length === 0, 'Resources/cli holds no native module, no Mach-O and no link', native.map(e => e.rel).slice(0, 5).join(' '))
  const cliPkg = JSON.parse(fs.readFileSync(path.join(cli, 'package.json'), 'utf8'))
  c.check(cliPkg.type === 'module' && cliPkg.version === pkg.version, 'Resources/cli/package.json: type module, the version')
  c.check(typeof cliPkg.githubReleaseUpdates === 'boolean' &&
    (githubReleaseUpdates === undefined || cliPkg.githubReleaseUpdates === githubReleaseUpdates),
    'Resources/cli/package.json: CLI release channel matches the build')
  const signingSource = fs.readFileSync(path.join(cli, 'dist', 'native', 'signing.js'), 'utf8')
  const compiled = compiledTeam(signingSource)
  c.check(/^export const PACKAGED = true;$/m.test(signingSource), 'the CLI is stamped as a packaged build')
  c.check(compiled !== undefined && compiled === team, `the CLI's TEAM is the app's Team ID (${team ?? 'none: ad hoc, so no bundled helper is trusted'})`, `signing.js has ${compiled}`)

  // The bundled helper, as it judges itself (debug-trust).
  const helper = path.join(app, 'Contents', 'Helpers', 'locket-helper')
  const trust = helperTrust(helper, { bundle: true })
  const realApp = fs.realpathSync(app)
  c.check(trust?.flavor === 'release', 'the bundled helper is the release flavour (it knows no dev layout)', JSON.stringify(trust?.flavor))
  c.check(trust?.installation?.kind === 'release' && trust.installation.bundle === realApp, 'the bundled helper derives this bundle from its own path', JSON.stringify(trust?.installation))
  c.check(trust !== null && trust.team === team && compiled === team,
    `one TEAM: the helper's compiled one, the app's Team ID and signing.js's (${team ?? 'all none: ad hoc'})`, `helper ${trust?.team}, app ${team}, signing.js ${compiled}`)
  if (team !== null) {
    c.check(trust?.bundle_ok === true, 'the launcher check\'s static validation passes for this bundle', JSON.stringify(trust?.bundle_ok))
    const tmp = fs.mkdtempSync('/tmp/lsvc')
    try {
      const clone = path.join(tmp, APP_NAME)
      // Gatekeeper can stop a helper inside a damaged bundle before it can report the result.
      // Run the helper's production validation code in an independent process for both checks.
      const probe = path.join(tmp, 'verify-bundle-seal')
      execFileSync('/usr/bin/xcrun', ['swiftc', '-swift-version', '6', '-D', 'LS_RELEASE',
        path.join(ROOT, 'native/helper/Sources/Installation.swift'), path.join(ROOT, 'scripts/verify-bundle-seal.swift'), '-o', probe])
      execFileSync('/bin/cp', ['-cR', app, clone])
      const checkSeal = () => execFileSync(probe, [team, clone], { encoding: 'utf8' }).trim()
      c.check(checkSeal() === 'valid', 'the launcher check accepts the intact copy before modification')
      fs.appendFileSync(path.join(clone, 'Contents', 'Resources', 'cli', 'dist', 'agent', 'main.js'), '\n')
      c.check(checkSeal() === 'invalid', 'the launcher check rejects the copy with a changed Resources/cli/dist/agent/main.js')
    } catch (error) {
      c.fail('the launcher bundle seal check ran to completion', error.message)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  } else {
    c.skip('the launcher check\'s static validation of the bundle: ad hoc, there is no TEAM to validate against')
  }

  // Runs, headless.
  const home = fs.mkdtempSync('/tmp/lsv')
  try {
    const env = { PATH: '/usr/bin:/bin', HOME: os.homedir(), LOCKET_HOME: home, LOCKET_HELPER: 'none' }
    const node = spawnSync(path.join(app, 'Contents', 'Helpers', 'node'), ['-e', 'process.stdout.write(process.version + " " + (1 + 1))'], { env, encoding: 'utf8', timeout: 60_000 })
    c.check(node.status === 0 && node.stdout === `${NODE_VERSION} 2`, `the bundled node runs (${NODE_VERSION}, JIT under the hardened runtime)`, `${node.status} ${node.stdout} ${node.stderr.split('\n').slice(0, 3).join(' ')}`)
    const v = spawnSync(launcher, ['--version'], { env: { ...env, NODE_OPTIONS: '--require /nonexistent.js' }, encoding: 'utf8', timeout: 60_000 })
    c.check(v.status === 0 && v.stdout.trim() === pkg.version, `locket --version (through the launcher, NODE_OPTIONS dropped) prints ${pkg.version}`, `${v.status} ${v.stdout} ${v.stderr}`)
    // NODE_COMPILE_CACHE would make the bundled node run other bytecode as main.js: the launcher moves it away too.
    const cache = fs.mkdtempSync(path.join(home, 'compile-cache-'))
    const cc = spawnSync(launcher, ['--version'], { env: { ...env, NODE_COMPILE_CACHE: cache }, encoding: 'utf8', timeout: 60_000 })
    const written = walk(cache).filter(e => e.kind !== 'dir')
    c.check(cc.status === 0 && cc.stdout.trim() === pkg.version && written.length === 0,
      'locket --version with NODE_COMPILE_CACHE set: the bundled node neither writes nor reads a compile cache', `${cc.status} ${cc.stdout.trim()} ${written.length} cache file(s)`)
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
  if (team !== null) c.failed += await verifyLocalPeers(app)
  if (runAsNode) {
    const r = await runBounded(path.join(app, 'Contents', 'MacOS', 'Locket'), ['-e', 'console.log(1)', '--refused-switch'],
      { PATH: '/usr/bin:/bin', HOME: os.homedir(), ELECTRON_RUN_AS_NODE: '1' }, 60_000)
    c.check(!r.timedOut && r.code === 64 && !/^1$/m.test(r.stdout), 'ELECTRON_RUN_AS_NODE=1 has no effect: the app starts and its argv check exits 64',
      `exit ${r.code}${r.timedOut ? ' (killed)' : ''}; stdout ${JSON.stringify(r.stdout.slice(0, 200))}`)
  } else {
    c.skip('ELECTRON_RUN_AS_NODE (pass --run-as-node)')
  }

  verifyArchives(c, app, { ...archivesNextTo(app, pkg.version, arch), ...archives }, team)

  // Gatekeeper and the notarization ticket: a real identity only.
  if (team !== null) {
    const spctl = spawnSync('/usr/sbin/spctl', ['--assess', '--type', 'execute', '-vv', app], { encoding: 'utf8' })
    c.check(spctl.status === 0, 'spctl --assess --type execute', spctl.stderr.trim())
    const staple = spawnSync('/usr/bin/xcrun', ['stapler', 'validate', app], { encoding: 'utf8' })
    c.check(staple.status === 0, 'xcrun stapler validate', (staple.stdout + staple.stderr).trim())
  } else {
    c.skip('spctl --assess and xcrun stapler validate: the app is signed ad hoc (no Team ID); run them on a Developer ID build')
  }
  console.log(`# ${c.failed === 0 ? 'all checks passed' : `${c.failed} failed`}`)
  return c.failed
}

/** Runs `file args` with `env`, killing it (and its process group) after `ms`. */
function runBounded(file, args, env, ms) {
  return new Promise(resolve => {
    const child = spawn(file, args, { env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    let stdout = ''
    let timedOut = false
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', () => undefined)
    const timer = setTimeout(() => { timedOut = true; try { process.kill(-child.pid, 'SIGKILL') } catch {} }, ms)
    child.on('error', () => { clearTimeout(timer); resolve({ code: null, stdout, timedOut }) })
    child.on('exit', code => { clearTimeout(timer); resolve({ code, stdout, timedOut }) })
  })
}

/** Real signed peer checks use an empty disposable vault. A run must reach the vault lookup, which follows
 * recipient attestation. The window's first status request must appear in this daemon's log. */
export async function verifyLocalPeers(app, withWindow = false) {
  app = fs.realpathSync(app)
  const c = new Checks()
  const home = fs.realpathSync(fs.mkdtempSync('/tmp/lsp'))
  const launcher = path.join(app, 'Contents', 'Resources', 'bin', 'locket')
  const env = { PATH: '/usr/bin:/bin', HOME: home, LOCKET_HOME: home }
  const run = args => spawnSync(launcher, args, { env, cwd: home, encoding: 'utf8', timeout: 30_000 })
  const log = path.join(home, 'agent.log')
  const logs = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
  let win
  try {
    const result = run(['run', '--env', 'test', '--only', 'LOCKET_SYNTHETIC_PROBE', '--', '/usr/bin/true'])
    c.check(result.status !== 0 && /run error no_vault/.test(logs()),
      'signed CLI authenticates the daemon and the daemon accepts its run recipient before finding the empty vault',
      `exit ${result.status}: ${result.stderr?.trim() ?? result.error?.message ?? ''}`)
    // The genuine daemon is signed for this installation but serves only its own vault home.
    const otherHome = fs.mkdtempSync(path.join(home, 'other-'))
    const socket = net.connect(path.join(home, 'agent.sock'))
    socket.on('error', () => {})
    try {
      const [preface] = await once(socket, 'data', { signal: AbortSignal.timeout(5_000) })
      if (!preface.equals(Buffer.from(' '))) throw new Error('unexpected daemon preface')
      const helper = path.join(app, 'Contents', 'Helpers', 'locket-helper')
      const child = spawn(helper, ['verify-agent'], { cwd: home, env, timeout: 5_000, killSignal: 'SIGKILL',
        stdio: ['pipe', 'pipe', 'ignore', socket] })
      let output = ''
      child.stdout.on('data', chunk => { output += chunk })
      child.stdin.on('error', () => {})
      child.stdin.end(JSON.stringify({ home: otherHome }) + '\n')
      const [code] = await once(child, 'close')
      const response = JSON.parse(output)
      c.check(code === 0 && response.type === 'error' && response.code === 'peer_unavailable',
        'signed verifier refuses the connected daemon for a different existing vault directory')
    } catch (error) {
      c.fail('signed verifier checks the connected daemon against the expected vault directory', error.message)
    } finally {
      socket.destroy()
      fs.rmdirSync(otherHome)
    }
    if (withWindow) {
      const prefix = logs().length
      // Only this new instance is stopped. The real user's vault and other instances stay outside this check.
      win = spawn(path.join(app, 'Contents', 'MacOS', 'Locket'), ['--home', home], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] })
      let diagnostic = ''
      const record = chunk => { diagnostic = (diagnostic + chunk).slice(-2000) }
      win.stdout.on('data', record)
      win.stderr.on('data', record)
      let error
      win.once('error', e => { error = e })
      for (let i = 0; i < 120 && win.exitCode === null && win.signalCode === null && !error && !/ status status\b/.test(logs().slice(prefix)); i++) {
        await new Promise(resolve => setTimeout(resolve, 250))
      }
      c.check(/ status status\b/.test(logs().slice(prefix)),
        'signed Electron release authenticates the real daemon and sends its initial status request', error?.message ?? diagnostic)
    }
  } finally {
    if (win?.pid && win.exitCode === null && win.signalCode === null) {
      const closed = new Promise(resolve => win.once('exit', resolve))
      win.kill('SIGTERM')
      await Promise.race([closed, new Promise(resolve => setTimeout(resolve, 3000))])
      if (win.exitCode === null && win.signalCode === null) win.kill('SIGKILL')
    }
    run(['agent', 'stop'])
    fs.rmSync(home, { recursive: true, force: true })
  }
  return c.failed
}

/**
 * --live (manual): opens the app with a temporary home and a fake agent.sock that asks the bundle's own helper whether
 * the connecting process is the attested window; opens it again with NODE_COMPILE_CACHE set (open --env) and expects
 * no attestation and no cache written; then opens it with each refused switch and expects it gone at once.
 */
export async function verifyWindowPeer(app, checkLaunchGuards = true) {
  app = fs.realpathSync(app)
  const c = new Checks()
  const helper = path.join(app, 'Contents', 'Helpers', 'locket-helper')
  const exe = path.join(app, 'Contents', 'MacOS', 'Locket')
  const home = fs.mkdtempSync('/tmp/lsl')
  fs.chmodSync(home, 0o700)
  const sock = path.join(home, 'agent.sock')
  const attested = []
  let receivedBytes = 0
  const server = net.createServer(socket => {
    socket.on('error', () => {})
    socket.on('data', chunk => { receivedBytes += chunk.length })
    // Wait for this connection to close before asserting that it carried no request.
    const closed = new Promise(resolve => socket.once('close', resolve))
    socket.setTimeout(8000, () => socket.destroy())
    const p = spawn(helper, ['peer'], { stdio: ['pipe', 'pipe', 'ignore', socket] })
    let out = ''
    p.stdout.on('data', d => { out += d })
    p.on('close', async () => {
      // Capture the connecting app before its own helper is passed the descriptor to verify the server.
      socket.write(' ')
      socket.resume()
      await closed
      try { attested.push(JSON.parse(out.split('\n')[0]).nativeWindow === true) } catch { attested.push(false) }
    })
    p.stdin.end('{"markers":[]}\n')
  })
  await new Promise(r => server.listen(sock, r))
  const literal = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const appPids = () => spawnSync('/usr/bin/pgrep', ['-f', `^${literal(exe)} --home ${literal(home)}( |$)`],
    { encoding: 'utf8' }).stdout.split('\n').filter(Boolean)
  const quit = () => { for (const pid of appPids()) try { process.kill(Number(pid), 'SIGTERM') } catch {} }
  const sleep = ms => new Promise(r => setTimeout(r, ms))
  try {
    console.log('# --live: opening the app normally (a window appears; close nothing, it is quit at the end)')
    spawnSync('/usr/bin/open', ['-n', '-a', app, '--args', '--home', home])
    for (let i = 0; i < 100 && attested.length === 0; i++) await sleep(100)
    c.check(attested.length > 0 && attested.every(Boolean), 'launched normally: the helper attests the app (nativeWindow true)', JSON.stringify(attested))
    c.check(receivedBytes === 0, 'the window sends no request bytes to an unverified daemon')
    if (!checkLaunchGuards) return c.failed
    quit()
    await sleep(1000)
    attested.length = 0
    const cache = path.join(home, 'compile-cache')
    fs.mkdirSync(cache, { mode: 0o700 })
    console.log('# --live: opening the app with NODE_COMPILE_CACHE in its environment (a window appears; it is quit)')
    spawnSync('/usr/bin/open', ['-n', '-a', app, '--env', `NODE_COMPILE_CACHE=${cache}`, '--args', '--home', home])
    for (let i = 0; i < 100 && attested.length === 0; i++) await sleep(100)
    c.check(attested.length > 0 && !attested.some(Boolean), 'with NODE_COMPILE_CACHE: the helper does not attest the app (nativeWindow false)', JSON.stringify(attested))
    c.check(walk(cache).length === 0, 'with NODE_COMPILE_CACHE: node wrote no cache (LSEnvironment NODE_DISABLE_COMPILE_CACHE=1)')
    quit()
    await sleep(1000)
    for (const sw of ['--remote-debugging-port=0', '--inspect', '--inspect-brk=0', '--js-flags=--expose-gc']) {
      attested.length = 0
      spawnSync('/usr/bin/open', ['-n', '-a', app, '--args', '--home', home, sw])
      await sleep(3000)
      c.check(appPids().length === 0 && attested.length === 0 && !fs.existsSync(path.join(home, 'window.sock')),
        `opened with ${sw}: exits at once, never connects, no window.sock`)
      quit()
    }
  } finally {
    quit()
    server.close()
    // An agent the app may have started on this home (once the fake socket is gone) is stopped before the home goes.
    spawnSync(path.join(app, 'Contents', 'Resources', 'bin', 'locket'), ['agent', 'stop'],
      { env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), LOCKET_HOME: home }, stdio: 'ignore', timeout: 10_000 })
    fs.rmSync(home, { recursive: true, force: true })
  }
  return c.failed
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2)
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64'
  let app = path.join(ROOT, '.tmp-dist', 'app-release', arch, APP_NAME)
  let runAsNode = false
  let liveMode = false
  let noAddon = false
  const given = {}
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--run-as-node') runAsNode = true
    else if (a === '--live') liveMode = true
    else if (a === '--no-addon') noAddon = true
    else if ((a === '--dmg' || a === '--zip') && args[i + 1] !== undefined) given[a.slice(2)] = path.resolve(args[++i])
    else if (!a.startsWith('-')) app = path.resolve(a)
    else { console.error(`verify-app: unknown option ${a}`); process.exit(2) }
  }
  let failed = await verifyApp(app, { runAsNode, noAddon, archives: given })
  if (liveMode) {
    failed += await verifyLocalPeers(app, true)
    failed += await verifyWindowPeer(app)
  }
  process.exit(failed === 0 ? 0 : 1)
}
