/**
 * Finding and launching the window, `Load Secrets.app` (docs/electron-app.md §5.3, §8.2; ARCHITECTURE §15.3).
 *
 * - findWindow(env, from): the bundle to launch, or null. `LOAD_SECRETS_HELPER=none` → null (one switch for every
 *   native part). Never a path from the environment or Node's module resolution: when this module's real path is
 *   inside `Load Secrets.app` (`BUNDLE/Contents/Resources/cli/dist/window/launch.js`), the window is BUNDLE itself
 *   (bundle id `com.load-secrets.app`, no file-set or hash check: the helper attests the running app by its code
 *   signature, §5.2). Otherwise, in a checkout, the dev app `<repo>/.tmp-dist/electron-dev/Load Secrets Dev.app`
 *   (`com.load-secrets.app.dev`, made by `npm run dev`) while its real path is inside that directory and the app code
 *   `<repo>/.tmp-dist/electron-dev/build` exists; it is launched with that build directory as its first argument.
 * - windowAvailable(): the same resolution as `{ok, bundle}`, or `{ok: false, why}` naming what is missing (never in
 *   a release install, where the window is the bundle the CLI runs from).
 * - launchWindow(launch): connect to pathsFor(home).windowSocket (500 ms). A running host gets WindowShow, then
 *   `/usr/bin/open -a <bundle>` brings it forward (a LaunchServices reopen; skipped for a non-default home, where the
 *   host activates itself) → `focused`. Otherwise the agent is started (AgentClient.connect), the bundle resolved
 *   again (findWindow) and opened with `/usr/bin/open [-n] -a <bundle> --args [<build>] --home <home>` (`-n` for a
 *   non-default home: a second instance for a test or dev home), and WindowShow is sent once the socket answers
 *   (≤ 5 s) → `opened`. Any failure → SecretsError('io', 'the load-secrets window did not start (WHY)').
 *
 * `open` is the only way the window is started: LaunchServices makes launchd its parent, so the window's requests
 * never carry the shell or agent that typed `secrets`. `open` runs with helperEnv() (never process.env).
 */
import { execFile } from 'node:child_process'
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
import { APP_BUNDLE_ID, APP_NAME, DEV_APP_BUNDLE_ID, DEV_APP_REL, DEV_BUILD_REL, bundleOfCliModule } from '../bundle.js'

export const WINDOW_APP = APP_NAME
export const WINDOW_BUNDLE_ID = APP_BUNDLE_ID
export const WINDOW_DEV_BUNDLE_ID = DEV_APP_BUNDLE_ID
export const OPEN = '/usr/bin/open'
/** How long a connect to window.sock may take before the host counts as not running. */
export const SHOW_CONNECT_MS = 500
/** How long a running host may take to answer a WindowShow. */
export const SHOW_REPLY_MS = 5_000
/** How long a freshly opened host may take to answer on window.sock. */
export const START_WAIT_MS = 5_000

export interface WindowBundle {
  /** Realpath of the app directory (`Load Secrets.app`, or `Load Secrets Dev.app` in a checkout). */
  path: string
  /** The dev app of this checkout. */
  dev: boolean
  /** `com.load-secrets.app`, or `com.load-secrets.app.dev` for the dev app. */
  bundleId: string
  /** Arguments before `--home`: the dev app's build directory (realpath), none for the release app. */
  args: string[]
}

export type WindowResolution = { ok: true; bundle: WindowBundle } | { ok: false; why: string }

// ---------------------------------------------------------------------------
// Resolution

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** The window bundle with how it was found, or why there is none (findWindow / windowAvailable). */
export function resolveWindow(env: NodeJS.ProcessEnv = process.env, from: string = import.meta.url): WindowResolution {
  if (env['LOAD_SECRETS_HELPER'] === 'none') return { ok: false, why: 'LOAD_SECRETS_HELPER=none turns the native parts off' }
  if (process.platform !== 'darwin') return { ok: false, why: 'the window needs macOS' }
  let module: string | null
  try {
    module = realpathOrNull(fileURLToPath(from))
  } catch {
    module = null
  }
  if (module === null) return { ok: false, why: 'cannot locate the load-secrets installation' }
  const bundle = bundleOfCliModule(module, 'window', 'launch.js')
  if (bundle !== null) return { ok: true, bundle: { path: bundle, dev: false, bundleId: WINDOW_BUNDLE_ID, args: [] } }

  const root = realpathOrNull(path.resolve(path.dirname(module), '..', '..'))
  if (root === null) return { ok: false, why: 'cannot locate the load-secrets installation' }
  // Both by real path, and only where they belong: a link out of the checkout is not this checkout's dev app.
  const app = realpathOrNull(path.join(root, DEV_APP_REL))
  if (app === null || app !== path.join(root, DEV_APP_REL) || !isDirectory(app)) {
    return { ok: false, why: `no ${DEV_APP_REL} in this checkout (npm run dev makes it)` }
  }
  const build = realpathOrNull(path.join(root, DEV_BUILD_REL))
  if (build === null || !isDirectory(build) || build !== path.join(root, DEV_BUILD_REL)) {
    return { ok: false, why: `no ${DEV_BUILD_REL} in this checkout (npm run dev builds it)` }
  }
  return { ok: true, bundle: { path: app, dev: true, bundleId: WINDOW_DEV_BUNDLE_ID, args: [build] } }
}

export function findWindow(env: NodeJS.ProcessEnv = process.env, from: string = import.meta.url): WindowBundle | null {
  const r = resolveWindow(env, from)
  return r.ok ? r.bundle : null
}

export function windowAvailable(): WindowResolution {
  return resolveWindow()
}

// ---------------------------------------------------------------------------
// Launch

export interface LaunchDeps {
  /** The bundle, resolved again before each launch. */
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
  const args = [...(isDefault ? [] : ['-n']), '-a', r.bundle.path, '--args', ...r.bundle.args, '--home', launch.home]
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
