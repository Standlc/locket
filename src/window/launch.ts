/**
 * Finding and launching the `Load Secrets.app` window (ARCHITECTURE §15.1, §15.3). Owner: window.
 *
 * - findWindow(env, from): the bundle to launch, or null. `LOAD_SECRETS_HELPER=none` → null (one switch for every
 *   native part). Otherwise the candidates, each realpath'd, in findHelper's order, never through Node's module
 *   resolution or a path from the environment: `@load-secrets/darwin-<arch>/app/Load Secrets.app` in our package
 *   root's node_modules, the same package hoisted next to our package root, and the dev build
 *   `<repo>/native/window/bin/Load Secrets.app` (bundle id `com.load-secrets.window.dev`, exempt from pinning while its
 *   real path is inside this repo's native/window/bin). A package bundle is accepted only when its file set (regular
 *   files only: a link or a special file anywhere refuses it) and the SHA-256 of every file equal WINDOW_SHA256 for
 *   its arch (native/window-hashes.ts, written by native/window/build.sh).
 * - windowAvailable(): the same resolution as `{ok, bundle}`, or `{ok: false, why}` naming what is missing.
 * - launchWindow(launch): connect to pathsFor(home).windowSocket (500 ms). A running host gets WindowShow, then
 *   `/usr/bin/open -a <bundle>` brings it forward (a LaunchServices reopen; skipped for a non-default home, where the
 *   host activates itself) → `focused`. Otherwise the agent is started (AgentClient.connect), the bundle verified
 *   again (findWindow) and opened with `/usr/bin/open [-n] -a <bundle> --args --home <home>` (`-n` for a non-default
 *   home: a second instance for a test or dev home), and WindowShow is sent once the socket answers (≤ 5 s) →
 *   `opened`. Any failure → SecretsError('io', 'the load-secrets window did not start (WHY)').
 *
 * `open` is the only way the window is started: LaunchServices makes launchd its parent, so the window's requests
 * never carry the shell or agent that typed `secrets`. `open` runs with helperEnv() (never process.env).
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { WindowShow, WindowShowReply } from '../protocol.js'
import type { WindowLaunch } from '../types.js'
import { SecretsError } from '../types.js'
import { pathsFor } from '../paths.js'
import { AgentClient } from '../agent/client.js'
import { helperEnv } from '../run/spawn.js'
import { WINDOW_SHA256 } from '../native/window-hashes.js'

export const WINDOW_APP = 'Load Secrets.app'
export const WINDOW_BUNDLE_ID = 'com.load-secrets.window'
export const WINDOW_DEV_BUNDLE_ID = 'com.load-secrets.window.dev'
export const OPEN = '/usr/bin/open'
/** How long a connect to window.sock may take before the host counts as not running. */
export const SHOW_CONNECT_MS = 500
/** How long a running host may take to answer a WindowShow. */
export const SHOW_REPLY_MS = 5_000
/** How long a freshly opened host may take to answer on window.sock. */
export const START_WAIT_MS = 5_000

export interface WindowBundle {
  /** Realpath of the `Load Secrets.app` directory. */
  path: string
  /** The dev build in this repo's native/window/bin (exempt from pinning). */
  dev: boolean
  /** `com.load-secrets.window`, or `com.load-secrets.window.dev` for the dev build. */
  bundleId: string
}

export type WindowHashes = Readonly<Record<string, Readonly<Record<string, string>>>>

export interface FindWindowOptions {
  /** Tests: the hash table, npm arch → bundle-relative path → hex SHA-256. Default WINDOW_SHA256. */
  hashes?: WindowHashes
  /** Tests: the arch whose package is looked up. Default process.arch. */
  arch?: string
}

export type WindowResolution = { ok: true; bundle: WindowBundle } | { ok: false; why: string }

// ---------------------------------------------------------------------------
// Resolution and pinning

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

/** The package root of the module at `from`: two levels above src/window/launch.ts or dist/window/launch.js. */
function packageRootOf(from: string): string {
  return path.resolve(path.dirname(fileURLToPath(from)), '..', '..')
}

function packageApp(nodeModules: string, arch: string): string {
  return path.join(nodeModules, '@load-secrets', `darwin-${arch}`, 'app', WINDOW_APP)
}

/** findHelper's candidates (helper.ts helperCandidates), with the app directory instead of the helper binary. */
function windowCandidates(root: string, arch: string): { path: string; source: 'package' | 'hoisted' | 'dev' }[] {
  const out: { path: string; source: 'package' | 'hoisted' | 'dev' }[] = [{ path: packageApp(path.join(root, 'node_modules'), arch), source: 'package' }]
  const parent = path.dirname(root)
  if (path.basename(parent) === 'node_modules') {
    out.push({ path: packageApp(parent, arch), source: 'hoisted' })
  } else if (path.basename(parent).startsWith('@') && path.basename(path.dirname(parent)) === 'node_modules') {
    out.push({ path: packageApp(path.dirname(parent), arch), source: 'hoisted' })
  }
  out.push({ path: path.join(root, 'native', 'window', 'bin', WINDOW_APP), source: 'dev' })
  return out
}

/**
 * Every file of the bundle, as sorted bundle-relative paths with `/`; null when it holds anything but directories and
 * regular files (a symlink could point the signed bundle at unpinned code).
 */
export function bundleFiles(dir: string): string[] | null {
  const out: string[] = []
  const walk = (rel: string): boolean => {
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true })
    } catch {
      return false
    }
    for (const e of entries) {
      const r = rel === '' ? e.name : `${rel}/${e.name}`
      if (e.isDirectory()) {
        if (!walk(r)) return false
      } else if (e.isFile()) {
        out.push(r)
      } else {
        return false
      }
    }
    return true
  }
  if (!walk('')) return null
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

function sha256File(p: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  } catch {
    return null
  }
}

/** null when `dir` holds exactly the pinned files with the pinned hashes; else why not (names a path, never content). */
export function verifyBundle(dir: string, expected: Readonly<Record<string, string>> | undefined): string | null {
  if (expected === undefined || Object.keys(expected).length === 0) return 'no hashes are pinned for this arch in this build'
  const files = bundleFiles(dir)
  if (files === null) return 'it holds a link or a special file'
  const want = Object.keys(expected).sort()
  const missing = want.filter(f => !files.includes(f))
  if (missing.length > 0) return `${missing[0]} is missing`
  const extra = files.filter(f => !(f in expected))
  if (extra.length > 0) return `${extra[0]} is not part of the build`
  for (const f of want) {
    const h = expected[f]
    if (typeof h !== 'string' || !/^[0-9a-f]{64}$/.test(h) || sha256File(path.join(dir, f)) !== h) return `${f} does not match its pinned hash`
  }
  return null
}

/** The window bundle with how it was found, or why there is none (findWindow / windowAvailable). */
export function resolveWindow(env: NodeJS.ProcessEnv = process.env, from: string = import.meta.url, opts: FindWindowOptions = {}): WindowResolution {
  if (env['LOAD_SECRETS_HELPER'] === 'none') return { ok: false, why: 'LOAD_SECRETS_HELPER=none turns the native parts off' }
  if (process.platform !== 'darwin') return { ok: false, why: 'the window needs macOS' }
  const hashes = opts.hashes ?? WINDOW_SHA256
  const arch = opts.arch ?? process.arch
  let root: string
  try {
    root = packageRootOf(from)
  } catch {
    return { ok: false, why: 'cannot locate the load-secrets installation' }
  }
  const realRoot = realpathOrNull(root)
  let rejected: string | null = null
  for (const c of windowCandidates(root, arch)) {
    const real = realpathOrNull(c.path)
    if (real === null) continue
    let isDir = false
    try {
      isDir = fs.statSync(real).isDirectory()
    } catch {
      isDir = false
    }
    if (!isDir) continue
    if (c.source === 'dev') {
      if (realRoot === null || path.dirname(real) !== path.join(realRoot, 'native', 'window', 'bin')) continue
      return { ok: true, bundle: { path: real, dev: true, bundleId: WINDOW_DEV_BUNDLE_ID } }
    }
    const why = verifyBundle(real, hashes[arch])
    if (why === null) return { ok: true, bundle: { path: real, dev: false, bundleId: WINDOW_BUNDLE_ID } }
    rejected ??= `the bundle at ${real} does not match this version of load-secrets: ${why}`
  }
  return { ok: false, why: rejected ?? `no ${WINDOW_APP} found (the @load-secrets/darwin-${arch} package is not installed)` }
}

export function findWindow(env: NodeJS.ProcessEnv = process.env, from: string = import.meta.url, opts: FindWindowOptions = {}): WindowBundle | null {
  const r = resolveWindow(env, from, opts)
  return r.ok ? r.bundle : null
}

export function windowAvailable(): { ok: true; bundle: WindowBundle } | { ok: false; why: string } {
  return resolveWindow()
}

// ---------------------------------------------------------------------------
// Launch

export interface LaunchDeps {
  /** The bundle, verified again before each launch. */
  resolve: () => WindowResolution
  /** `/usr/bin/open` with these arguments; resolves once it exited 0. */
  open: (args: string[]) => Promise<void>
  /** Makes sure the agent runs (AgentClient.connect auto-starts it). */
  startAgent: (home: string) => Promise<void>
  /** The default home (`-n` and the reopen depend on it). */
  defaultHome: string
  connectMs?: number
  replyMs?: number
  startWaitMs?: number
  sleep?: (ms: number) => Promise<void>
}

type ShowResult = { kind: 'ok'; pid: number } | { kind: 'absent' } | { kind: 'error'; message: string }

/** One WindowShow round trip on window.sock: one JSON line each way, then the host ends the connection. */
export function sendShow(socketPath: string, show: WindowShow, connectMs = SHOW_CONNECT_MS, replyMs = SHOW_REPLY_MS): Promise<ShowResult> {
  return new Promise(resolve => {
    let settled = false
    let buf = ''
    let connected = false
    const s = net.connect(socketPath)
    const done = (r: ShowResult): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      s.destroy()
      resolve(r)
    }
    let timer = setTimeout(() => done({ kind: 'absent' }), connectMs)
    s.setEncoding('utf8')
    s.on('connect', () => {
      connected = true
      clearTimeout(timer)
      timer = setTimeout(() => done({ kind: 'error', message: `the running window did not answer within ${Math.ceil(replyMs / 1000)} s` }), replyMs)
      s.write(JSON.stringify(show) + '\n')
    })
    s.on('data', (d: string) => {
      buf += d
      if (buf.length > 64 * 1024) return done({ kind: 'error', message: 'the running window sent an oversized reply' })
      const i = buf.indexOf('\n')
      if (i < 0) return
      let reply: WindowShowReply
      try {
        reply = JSON.parse(buf.slice(0, i)) as WindowShowReply
      } catch {
        return done({ kind: 'error', message: 'the running window sent an unreadable reply' })
      }
      if (reply.type === 'ok' && Number.isSafeInteger(reply.pid)) return done({ kind: 'ok', pid: reply.pid })
      const msg = reply.type === 'error' && typeof reply.message === 'string' ? reply.message.slice(0, 200) : 'unexpected reply'
      done({ kind: 'error', message: `the running window refused the request: ${msg}` })
    })
    s.on('error', (e: NodeJS.ErrnoException) => {
      if (!connected) return done({ kind: 'absent' })   // ENOENT, ECONNREFUSED (a stale socket), …: nothing serves it
      done({ kind: 'error', message: `window.sock: ${e.code ?? 'error'}` })
    })
    s.on('close', () => {
      if (connected) done({ kind: 'error', message: 'the running window closed the connection without answering' })
    })
  })
}

function sameDir(a: string, b: string): boolean {
  const ra = realpathOrNull(a) ?? path.resolve(a)
  const rb = realpathOrNull(b) ?? path.resolve(b)
  return ra === rb
}

function io(why: string): SecretsError {
  return new SecretsError('io', `the load-secrets window did not start (${why})`, ['secrets doctor'])
}

/** launchWindow with its outside world injected (tests: a fake host on window.sock and a fake `open`). */
export async function launchWindowWith(launch: WindowLaunch, deps: LaunchDeps): Promise<'opened' | 'focused'> {
  const sock = pathsFor(launch.home).windowSocket
  const show: WindowShow = { v: 1, type: 'show', selection: launch.selection, agentCommand: launch.agentCommand }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)))
  const isDefault = sameDir(launch.home, deps.defaultHome)

  const first = await sendShow(sock, show, deps.connectMs ?? SHOW_CONNECT_MS, deps.replyMs ?? SHOW_REPLY_MS)
  if (first.kind === 'ok') {
    // LaunchServices reopen brings it forward like a Dock click; for another home the host activates itself.
    if (isDefault) {
      const r = deps.resolve()
      if (r.ok) await deps.open(['-a', r.bundle.path]).catch(() => undefined)
    }
    return 'focused'
  }
  if (first.kind === 'error') throw io(first.message)

  try {
    await deps.startAgent(launch.home)
  } catch (e) {
    throw io(e instanceof SecretsError ? e.message : 'the agent did not start')
  }
  const r = deps.resolve()
  if (!r.ok) throw io(r.why)
  const args = [...(isDefault ? [] : ['-n']), '-a', r.bundle.path, '--args', '--home', launch.home]
  try {
    await deps.open(args)
  } catch (e) {
    throw io(`open failed: ${e instanceof Error ? e.message.split('\n')[0] : 'error'}`)
  }
  const deadline = Date.now() + (deps.startWaitMs ?? START_WAIT_MS)
  for (;;) {
    const res = await sendShow(sock, show, deps.connectMs ?? SHOW_CONNECT_MS, deps.replyMs ?? SHOW_REPLY_MS)
    if (res.kind === 'ok') return 'opened'
    if (res.kind === 'error') throw io(res.message)
    if (Date.now() >= deadline) throw io(`no answer on ${sock} within ${Math.ceil((deps.startWaitMs ?? START_WAIT_MS) / 1000)} s`)
    await sleep(100)
  }
}

function runOpen(args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(OPEN, args, { env: helperEnv(), timeout: 15_000 }, (err, _stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).trim() || 'open failed'))
      else resolve()
    })
  })
}

export const defaultLaunchDeps: LaunchDeps = {
  resolve: () => resolveWindow(),
  open: runOpen,
  startAgent: async (home: string) => {
    await AgentClient.connect({ home })
  },
  defaultHome: path.join(os.homedir(), 'Library', 'Application Support', 'load-secrets'),
}

export function launchWindow(launch: WindowLaunch): Promise<'opened' | 'focused'> {
  return launchWindowWith(launch, defaultLaunchDeps)
}
