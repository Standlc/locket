#!/usr/bin/env node
// `npm run dev` (docs/electron-app.md §8): Vite + the Electron dev app, with a persistent vault separate from normal
// use. Replaces scripts/dev-window.mjs, with its flags and safeguards:
//
//   npm run dev -- [--home PATH] [--port PORT] [--offscreen] [--watch-agent] [--watch-helper]
//
// - Refuses the default vault, keeps the socket paths under 104 bytes, allows one dev session per home, and stops
//   Vite, the app and its agent on Ctrl-C or when the app exits.
// - src/window/ui/**: Vite HMR (React Fast Refresh, CSS updates). src/app/preload/** and src/app/sheets/**: rebuilt,
//   then the window reloads (`dev-reload` on window.sock, which only a dev or test build started with --dev-url
//   honours, and which only this user can reach: the home is 0700). src/app/main/**: rebuilt, then the app restarts
//   (the agent keeps running). --watch-agent stops the agent when src/agent/** or a shared src/*.ts changes (the
//   window starts it again on its next request; the vault locks). --watch-helper rebuilds the helper in the
//   background when native/helper/Sources changes; the next call uses it.
// - The dev app (§8.2) is made once per Electron version at .tmp-dist/electron-dev/Load Secrets Dev.app: a copy of
//   node_modules/electron's Electron.app named "Load Secrets Dev" (com.load-secrets.app.dev) with our icon, the
//   RunAsNode, NODE_OPTIONS and inspect fuses off, signed ad hoc with the hardened runtime. The helper verifies the
//   window by its CDHash. Setting CODESIGN_IDENTITY to a certificate opts into Team ID verification. It runs the app code
//   built in dev mode into .tmp-dist/electron-dev/build, launched with `open -n -a` so its parent is launchd:
//   `<dev app> --args <build> --home H --dev-url http://127.0.0.1:PORT/dev.html`.
// - --offscreen (integration checks) never opens or activates a window: it runs the plain Electron binary with a
//   test-mode build (.tmp-dist/electron-dev/build-test), --offscreen and LOAD_SECRETS_HELPER=none, logging to
//   <home>/dev-window.log.
// - The window gets its agent from <home>/window.json's agentCommand (the source agent through tsx), as with
//   dev-window.mjs. The dev app is made (or re-signed) first; then the helper (and, for the dev app, the activation
//   addon of §7.4) are signed with the dev app's identity (CODESIGN_IDENTITY for their build.sh: the helper's TEAM is
//   then the dev app's, and library validation accepts the addon; ad hoc, the helper pins the dev app's CDHash, and the
//   app's disable-library-validation lets the ad hoc addon load) and rebuilt at start when their sources changed or
//   their marker (.tmp-dist/electron-dev/native-builds.json: the identity, the binary's mtime and, for the helper, the
//   dev app's CDHash) does not match, so a change of identity, a remade or re-signed dev app, or a build made
//   elsewhere is rebuilt.
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { DEFAULT_DEV_HOME, PROJECT_ROOT as ROOT } from './dev-paths.mjs'
import { electronSigningTargets } from './verify-app.mjs'

// src/bundle.ts DEV_APP_REL, DEV_BUILD_REL, DEV_APP_BUNDLE_ID, DEV_APP_EXECUTABLE.
export const DEV_DIR = path.join(ROOT, '.tmp-dist', 'electron-dev')
export const DEV_APP = path.join(DEV_DIR, 'Load Secrets Dev.app')
export const DEV_EXE = path.join(DEV_APP, 'Contents', 'MacOS', 'Electron')
export const DEV_BUILD = path.join(DEV_DIR, 'build')
export const TEST_BUILD = path.join(DEV_DIR, 'build-test')
export const DEV_BUNDLE_ID = 'com.load-secrets.app.dev'
export const DEV_NAME = 'Load Secrets Dev'
const MARKER = path.join(DEV_DIR, 'dev-app.json')
const NATIVE_MARKER = path.join(DEV_DIR, 'native-builds.json')
const SOURCE_APP = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app')
const ICON = path.join(ROOT, 'packaging', 'AppIcon.icns')
const ENTITLEMENTS = path.join(ROOT, 'packaging', 'entitlements', 'app.plist')
const ENTITLEMENTS_ADHOC = path.join(ROOT, 'packaging', 'entitlements', 'app-dev-adhoc.plist')
const HELPER = path.join(ROOT, 'native', 'helper', 'bin', 'load-secrets-helper')
const ARCH = process.arch === 'arm64' ? 'arm64' : 'x86_64'
const ADDON = path.join(ROOT, 'native', 'app-addon', 'bin', `activation-${ARCH}.node`)
const MAX_SOCKET = 103
const execFileAsync = promisify(execFile)

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export class DevError extends Error {}

/** Parses the command line; throws DevError on anything unknown. */
export function parseArgs(args) {
  const o = { home: DEFAULT_DEV_HOME, port: 5173, offscreen: false, watchAgent: false, watchHelper: false, help: false }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--help') { o.help = true; continue }
    if (flag === '--offscreen') { o.offscreen = true; continue }
    if (flag === '--watch-agent') { o.watchAgent = true; continue }
    if (flag === '--watch-helper') { o.watchHelper = true; continue }
    if ((flag !== '--home' && flag !== '--port') || !args[i + 1] || args[i + 1].startsWith('--')) {
      throw new DevError(`Unknown option or missing value: ${flag}. Run npm run dev -- --help.`)
    }
    const value = args[++i]
    if (flag === '--home') o.home = path.resolve(value)
    else o.port = Number(value)
  }
  return o
}

/**
 * The comparison of src/app/main/home.ts samePath: realpath(3) (the on-disk case) of the path as given, never
 * resolved lexically first (the kernel follows a link before the `..` after it), or of its nearest existing ancestor
 * followed by the rest; compared without normalization form and with full case folding (home.ts foldedName), as APFS
 * compares names by default: it folds ſ to s and ß to ss, which toLowerCase alone does not (folding more, or a
 * case-sensitive volume, can only make it refuse more).
 */
export function samePath(a, b) {
  const fold = s => s.normalize('NFD').toUpperCase().toLowerCase().normalize('NFC')
  const key = p => {
    let dir = path.isAbsolute(p) ? p : `${process.cwd()}/${p}`
    const rest = []
    for (;;) {
      try { return fold(path.join(fs.realpathSync.native(dir), ...rest)) } catch {}
      const parent = path.dirname(dir)
      if (parent === dir) return fold(path.join(dir, ...rest))
      rest.unshift(path.basename(dir))
      dir = parent
    }
  }
  return key(a) === key(b)
}

const NORMAL_VAULT = 'Use a separate dev home, not the normal vault.'
/**
 * The default vault under `homedir` ($HOME) or under `userHome`, the user's home directory from the user database, as
 * home.ts isDefaultHome: a $HOME set for one run must not hide the real vault.
 */
const isDefaultVault = (home, homedir, userHome) => [homedir, userHome]
  .some(h => samePath(home, path.join(h, 'Library', 'Application Support', 'load-secrets')))

/** The safeguards that need no process: platform, port, the default vault, socket path lengths. */
export function checkOptions(o, { platform = process.platform, homedir = os.homedir(), userHome = os.userInfo().homedir } = {}) {
  if (platform !== 'darwin') throw new DevError('The dev app needs macOS.')
  if (!Number.isInteger(o.port) || o.port < 1 || o.port > 65535) throw new DevError('--port must be between 1 and 65535')
  if (isDefaultVault(o.home, homedir, userHome)) throw new DevError(NORMAL_VAULT)
  for (const name of ['window.sock', 'agent.sock']) {
    if (Buffer.byteLength(path.join(o.home, name)) > MAX_SOCKET) throw new DevError('The dev home path is too long; use --home /tmp/lsdev.')
  }
}

/**
 * Creates the dev home (0700) and checks its real path once it exists: a home that turns out to be the default vault
 * (a link made after checkOptions, a spelling the comparison missed) is refused, and removed again when this call
 * created it (an empty directory only). Returns `home`.
 */
export function prepareDevHome(home, { homedir = os.homedir(), userHome = os.userInfo().homedir } = {}) {
  const existed = fs.lstatSync(home, { throwIfNoEntry: false }) !== undefined
  fs.mkdirSync(home, { recursive: true, mode: 0o700 })
  const real = fs.realpathSync.native(home)
  if (isDefaultVault(real, homedir, userHome)) {
    if (!existed) try { fs.rmdirSync(real) } catch {}
    throw new DevError(NORMAL_VAULT)
  }
  fs.chmodSync(real, 0o700)
  return home
}

export function request(socketPath, body, timeout = 1000) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection(socketPath)
    let buffer = ''
    const timer = setTimeout(() => { client.destroy(); reject(new Error('socket response timed out')) }, timeout)
    client.on('connect', () => client.write(JSON.stringify(body) + '\n'))
    client.on('data', chunk => {
      buffer += chunk.toString()
      const end = buffer.indexOf('\n')
      if (end < 0) return
      clearTimeout(timer)
      client.destroy()
      try { resolve(JSON.parse(buffer.slice(0, end))) } catch (error) { reject(error) }
    })
    client.on('error', error => { clearTimeout(timer); reject(error) })
    client.on('close', () => { clearTimeout(timer); reject(new Error('socket closed')) })
  })
}

/**
 * The environment `open` gets when it launches the dev app. `open` hands its own environment to the app, and the
 * helper refuses to verify a window whose environment has any NODE_*, ELECTRON_* or DYLD_* variable (§5.2): npm run
 * dev's would carry NODE_ENV (Vite) and npm's variables. So the app gets only what src/run/spawn.ts helperEnv() keeps,
 * as `secrets window` does.
 */
export function launchEnv(env = process.env) {
  const out = {}
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && (/^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG)$/.test(name) || /^LC_[A-Z_]+$/.test(name))) out[name] = value
  }
  return out
}

async function command(bin, argv, extra = {}) {
  const child = spawn(bin, argv, { cwd: ROOT, stdio: 'inherit', ...extra })
  const [code] = await once(child, 'exit')
  if (code !== 0) throw new DevError(`${path.basename(bin)} exited with ${code}`)
}

function nativeMarker() {
  try { return JSON.parse(fs.readFileSync(NATIVE_MARKER, 'utf8')) } catch { return {} }
}

/** The CDHash of `codesign -dvvv` output (40 lowercase hex digits, as native/helper/build.sh reads it), or null. */
export function parseCDHash(output) {
  return /^CDHash=([0-9a-f]{40})$/m.exec(output)?.[1] ?? null
}

/**
 * The dev app's CDHash for this arch: what native/helper/build.sh pins in the dev helper without TEAM (§8.2). Null
 * when there is no dev app or no valid signature.
 */
export function devAppCDHash() {
  if (!fs.existsSync(DEV_APP)) return null
  const r = spawnSync('/usr/bin/codesign', ['-dvvv', '--arch', ARCH, DEV_APP], { encoding: 'utf8' })
  return r.status === 0 ? parseCDHash(`${r.stdout}\n${r.stderr}`) : null
}

/**
 * What the marker records for `component` built with `identity` into the binary whose mtime is `mtimeMs`. The helper
 * also records `devApp`, the dev app's CDHash when it was built (devAppCDHash), which an ad hoc helper pins: remaking
 * or re-signing the dev app rebuilds it.
 */
export function markerEntry(component, identity, mtimeMs, devApp = null) {
  return component === 'helper' ? { identity: identity.id, mtimeMs, devApp } : { identity: identity.id, mtimeMs }
}

/** The marker says `component` was built here as markerEntry(component, identity, mtimeMs, devApp) records. */
export function markerCurrent(marker, component, identity, mtimeMs, devApp = null) {
  const m = marker?.[component]
  if (m?.identity !== identity.id || m?.mtimeMs !== mtimeMs) return false
  return component !== 'helper' || (m.devApp ?? null) === devApp
}

/** The environment of native/helper/build.sh and native/app-addon/build.sh: this arch, the dev app's identity. */
export function nativeEnv(identity) {
  return { ...process.env, ARCHS: ARCH, CODESIGN_IDENTITY: identity.id }
}

async function needsBuild(component, executable, identity, devApp = null) {
  try {
    const built = (await fsp.stat(executable)).mtimeMs
    if (!markerCurrent(nativeMarker(), component, identity, built, devApp)) return true
    const componentDir = path.join(ROOT, 'native', component)
    const inputs = component === 'app-addon'
      ? [path.join(componentDir, 'activation.m')]
      : (await fsp.readdir(path.join(componentDir, 'Sources'))).map(name => path.join(componentDir, 'Sources', name))
    inputs.push(path.join(componentDir, 'build.sh'))
    if (component !== 'app-addon') inputs.push(path.join(componentDir, 'Info.plist'))
    for (const input of inputs) {
      if ((await fsp.stat(input)).mtimeMs > built) return true
    }
    return false
  } catch { return true }
}

/**
 * Builds native/<component> (the helper: no flavour flag, its dev build) with `identity`, then records it; `devApp`
 * is the dev app's CDHash the helper's build.sh reads (devAppCDHash, after ensureDevApp).
 */
async function buildNative(component, executable, identity, devApp = null) {
  await command('bash', [`native/${component}/build.sh`], { env: nativeEnv(identity), stdio: ['ignore', 'ignore', 'inherit'] })
  const marker = nativeMarker()
  marker[component] = markerEntry(component, identity, (await fsp.stat(executable)).mtimeMs, devApp)
  fs.mkdirSync(DEV_DIR, { recursive: true })
  fs.writeFileSync(NATIVE_MARKER, JSON.stringify(marker) + '\n')
}

/** Dev builds use a signing certificate only when CODESIGN_IDENTITY selects one. */
export function signingIdentity(env = process.env) {
  const id = env.CODESIGN_IDENTITY || '-'
  return { id, label: id === '-' ? 'ad hoc' : id, adhoc: id === '-' }
}

function electronVersion() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'electron', 'package.json'), 'utf8')).version
}

/** Bumped when the signing below changes, so an existing dev app is signed again. */
const SIGNING_SCHEME = 4

/**
 * The dev app's codesign arguments, always with the hardened runtime (§8.2). With an identity: exactly app.plist's
 * entitlements, as the helper's Team ID attestation requires. Ad hoc: app-dev-adhoc.plist, allow-jit and
 * disable-library-validation, because library validation needs a Team ID and an ad hoc Electron cannot load its own
 * framework without it (dyld: "different Team IDs"). The runtime still refuses debugger attachment and DYLD_
 * injection; only library validation is off, for the dev app only. The dev helper built without TEAM attests this app
 * by its CDHash and exactly these two entitlements (WindowTrust.swift).
 */
export function* devSigningCommands(identity, app) {
  const args = ['--force', '--options', 'runtime', '--sign', identity.id]
  const appArgs = [...args, '--entitlements', identity.adhoc ? ENTITLEMENTS_ADHOC : ENTITLEMENTS]
  for (const { file } of electronSigningTargets(app, 'Electron Helper')) {
    yield [...(file.endsWith('.app') ? appArgs : args), file]
  }
  yield [...appArgs, app]
}

/**
 * Makes .tmp-dist/electron-dev/Load Secrets Dev.app, signed with `identity` (signingIdentity()), when it is missing,
 * or was made for another Electron version or identity. Returns { rebuilt }. Never launches it.
 */
export async function ensureDevApp({ identity, log = console.log }) {
  const version = electronVersion()
  let marker = null
  try { marker = JSON.parse(fs.readFileSync(MARKER, 'utf8')) } catch {}
  if (marker?.electron === version && marker?.identity === identity.id && marker?.signing === SIGNING_SCHEME && fs.existsSync(DEV_EXE)) {
    return { rebuilt: false }
  }
  log(`Making ${path.relative(ROOT, DEV_APP)} (Electron ${version}, signed ${identity.adhoc ? 'ad hoc' : `by ${identity.label}`})…`)
  fs.mkdirSync(DEV_DIR, { recursive: true })
  fs.rmSync(MARKER, { force: true })
  fs.rmSync(DEV_APP, { recursive: true, force: true })
  await command('/usr/bin/ditto', [SOURCE_APP, DEV_APP])
  const plist = path.join(DEV_APP, 'Contents', 'Info.plist')
  for (const [key, value] of [['CFBundleName', DEV_NAME], ['CFBundleDisplayName', DEV_NAME], ['CFBundleIdentifier', DEV_BUNDLE_ID]]) {
    await command('/usr/bin/plutil', ['-replace', key, '-string', value, plist])
  }
  fs.copyFileSync(ICON, path.join(DEV_APP, 'Contents', 'Resources', 'electron.icns'))
  const { flipFuses, FuseVersion, FuseV1Options } = await import('@electron/fuses')
  await flipFuses(DEV_APP, {
    version: FuseVersion.V1,
    [FuseV1Options.RunAsNode]: false,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
  })
  // codesign reports each replaced signature on stderr. execFile includes that output in the error if signing fails.
  for (const args of devSigningCommands(identity, DEV_APP)) await execFileAsync('/usr/bin/codesign', args)
  await command('/usr/bin/codesign', ['--verify', '--strict', '--deep', DEV_APP])
  fs.writeFileSync(MARKER, JSON.stringify({ electron: version, identity: identity.id, signing: SIGNING_SCHEME }) + '\n')
  return { rebuilt: true }
}

/** <home>/window.json with the source agent's command (the window starts it when the agent is not running). */
async function writeAgentCommand(home) {
  const agentCommand = [fs.realpathSync(process.execPath), '--import', path.join(ROOT, 'node_modules/tsx/dist/loader.mjs'), path.join(ROOT, 'src/agent/main.ts')]
  const statePath = path.join(home, 'window.json')
  let lastProjectId = null
  try { lastProjectId = JSON.parse(await fsp.readFile(statePath, 'utf8')).lastProjectId ?? null } catch {}
  await fsp.writeFile(statePath, JSON.stringify({ lastProjectId, agentCommand }) + '\n', { mode: 0o600 })
  await fsp.chmod(statePath, 0o600)
}

/** Debounced fs.watch on several roots; returns { close }. */
function watch(targets, delayMs, fn) {
  let timer = null
  const watchers = targets.map(({ dir, recursive, filter }) => fs.watch(dir, { recursive }, (_event, name) => {
    if (filter && !filter(String(name ?? ''))) return
    clearTimeout(timer)
    timer = setTimeout(fn, delayMs)
  }))
  return { close() { clearTimeout(timer); for (const w of watchers) w.close() } }
}

async function main() {
  let o
  try {
    o = parseArgs(process.argv.slice(2))
  } catch (e) {
    console.error(e.message)
    process.exit(1)
  }
  if (o.help) {
    console.log('Usage: npm run dev -- [--home PATH] [--port PORT] [--offscreen] [--watch-agent] [--watch-helper]')
    console.log('Opens the Electron dev app with Vite and a separate persistent dev vault. Default port: 5173.')
    process.exit(0)
  }
  const { home, port, offscreen } = o
  const socket = path.join(home, 'window.sock')
  const agentSocket = path.join(home, 'agent.sock')
  const url = `http://127.0.0.1:${port}/dev.html`
  const build = offscreen ? TEST_BUILD : DEV_BUILD

  let server
  let watcher
  let child
  let monitor
  let logFd
  let appStarted = false
  let stopping = false
  let relaunching = false
  let restarting = Promise.resolve()
  const watchers = []

  const devStatus = () => request(socket, { v: 1, type: 'dev-status' }, 500).catch(() => null)

  async function stopApp() {
    await request(socket, { v: 1, type: 'dev-quit' }).catch(() => {})
    child?.kill('SIGTERM')
    for (let attempt = 0; attempt < 100; attempt++) {
      if (!await devStatus()) return true
      await sleep(50)
    }
    return false
  }

  async function launch() {
    if (offscreen) {
      logFd ??= fs.openSync(path.join(home, 'dev-window.log'), 'a', 0o600)
      const electron = createRequire(import.meta.url)('electron')
      const env = { ...process.env, LOAD_SECRETS_HELPER: 'none' }
      delete env.ELECTRON_RUN_AS_NODE
      delete env.NODE_OPTIONS
      child = spawn(electron, [build, '--home', home, '--offscreen', '--dev-url', url], { cwd: ROOT, env, stdio: ['ignore', logFd, logFd] })
      child.on('error', error => { console.error(error.message); void stop(1) })
      child.on('exit', code => { if (!stopping && !relaunching) void stop(code ?? 0) })
    } else {
      await command('/usr/bin/open', ['-n', '-a', DEV_APP, '--args', build, '--home', home, '--dev-url', url], { env: launchEnv() })
    }
    appStarted = true
    for (let attempt = 0; attempt < 150 && !stopping; attempt++) {
      const reply = await devStatus()
      if (reply?.type === 'dev-status' && reply.url === url) return
      await sleep(100)
    }
    throw new DevError('The dev app did not start. See the terminal or dev-window.log.')
  }

  async function stop(code = 0) {
    if (stopping) return
    stopping = true
    clearInterval(monitor)
    for (const w of watchers) w.close()
    await watcher?.dispose().catch(() => {})
    if (appStarted) {
      // Let the app exit before stopping its agent, otherwise its next poll can restart the agent.
      if (await stopApp()) await request(agentSocket, { v: 2, type: 'shutdown' }).catch(() => {})
      else { console.error(`The dev app did not close. Quit ${DEV_NAME} to finish stopping it.`); code = 1 }
    }
    await server?.close()
    if (logFd !== undefined) fs.closeSync(logFd)
    process.exit(code)
  }

  process.on('SIGINT', () => void stop())
  process.on('SIGTERM', () => void stop())

  try {
    checkOptions(o)
    prepareDevHome(home)
    if (await request(socket, { v: 1, type: 'dev-status' }).catch(() => null)) {
      throw new DevError('A window already uses this dev home. Close it before starting another dev session.')
    }
    const identity = signingIdentity()
    // The dev app first: an ad hoc helper pins its CDHash, so the helper is built against the app as signed now.
    if (!offscreen) await ensureDevApp({ identity })
    const devApp = devAppCDHash()
    if (await needsBuild('helper', HELPER, identity, devApp)) {
      console.log('Building the native authentication helper…')
      await buildNative('helper', HELPER, identity, devApp)
    }
    if (!offscreen && await needsBuild('app-addon', ADDON, identity)) {
      console.log('Building the activation addon…')
      await buildNative('app-addon', ADDON, identity)
    }
    await writeAgentCommand(home)

    const { createServer } = await import('vite')
    server = await createServer({ configFile: path.join(ROOT, 'vite.config.mjs'), server: { port }, logLevel: 'warn' })
    await server.listen()

    const { watchAppCode } = await import('./build-app-code.mjs')
    watcher = await watchAppCode({
      mode: offscreen ? 'test' : 'dev',
      out: build,
      onMain: () => {
        restarting = restarting.then(async () => {
          if (stopping) return
          console.log('Main process changed: restarting the app (unlock again for edits).')
          relaunching = true
          try {
            await stopApp()
            await launch()
          } finally {
            relaunching = false
          }
        }).catch(error => { console.error(error.message); void stop(1) })
        return restarting
      },
      onReload: async what => {
        console.log(`${what === 'sheets' ? 'Sheets' : 'Preloads'} changed: reloading the window.`)
        await request(socket, { v: 1, type: 'dev-reload' }).catch(error => console.error(`reload: ${error.message}`))
      },
      onError: error => console.error(`build: ${error.message}`),
    })

    await launch()
    const signing = !offscreen && identity.adhoc ? ' (ad hoc signing)' : ''
    console.log(`${DEV_NAME} ready${signing} · ${url} · vault ${home}`)

    if (o.watchAgent) {
      watchers.push(watch([
        { dir: path.join(ROOT, 'src', 'agent'), recursive: true },
        { dir: path.join(ROOT, 'src'), recursive: false, filter: name => name.endsWith('.ts') },
      ], 300, async () => {
        await request(agentSocket, { v: 2, type: 'shutdown' }).catch(() => {})
        console.log('Agent sources changed: the agent stopped (the vault is locked); the window starts it again on its next request.')
      }))
    }
    if (o.watchHelper) {
      let building = null
      let again = false
      const rebuild = async () => {
        if (building) { again = true; return }
        building = buildNative('helper', HELPER, identity, devAppCDHash())
          .then(() => console.log('Helper rebuilt; the next call uses it.'), error => console.error(`helper: ${error.message}`))
        await building
        building = null
        if (again) { again = false; void rebuild() }
      }
      watchers.push(watch([{ dir: path.join(ROOT, 'native', 'helper', 'Sources'), recursive: true }], 500, () => void rebuild()))
    }

    let misses = 0
    monitor = setInterval(async () => {
      if (stopping) return
      await restarting
      const reply = await devStatus()
      misses = reply?.type === 'dev-status' ? 0 : misses + 1
      if (misses >= 3) void stop()
    }, 1000)
  } catch (error) {
    console.error(error.message)
    await stop(1)
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
