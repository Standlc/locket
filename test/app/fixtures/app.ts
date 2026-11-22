// The Playwright harness for the Electron app (docs/electron-app.md §10.2; the e2e suites port SelfTest*.swift onto
// it, with ui.ts's helpers). Every launch gets its own temporary root under /tmp (short: socket paths are limited to 104 bytes):
//
//   <root>/h          the app's --home (0700), with the fake agent on h/agent.sock
//   <root>/u          the app's $HOME, so the "default home" the app computes lies inside the root too
//
// The app is the test-mode build in .tmp-dist/app-test (npm run test:app builds it), run by node_modules/electron with
// `--home <root>/h --offscreen` (hidden windows, activation policy 'prohibited'), LOAD_SECRETS_HELPER=none, and no
// NODE_OPTIONS or ELECTRON_RUN_AS_NODE. Teardown closes the app, kills it if it lingers, stops the fake agent (and an
// agent the app may have started on that home), and removes the root.
import { spawn, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { _electron, test as base, type ElectronApplication, type Page } from '@playwright/test'

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const APP_DIR = path.join(ROOT, '.tmp-dist', 'app-test')
export const FAKE_AGENT = path.join(ROOT, 'test', 'app', 'fixtures', 'fake-agent.mjs')
export const START_URL = 'lsw://app/index.html'
export const SHEET_URL = 'lsw://app/sheet.html'

export type LogEvent = Record<string, unknown> & { type: string }

export interface LaunchOptions {
  /** Start the fake agent on the home first (default true). */
  fakeAgent?: boolean
  /** <home>/fake-mode before launch. */
  fakeMode?: string
  /** Replaces the app's arguments after the build directory (default: --home <home> --offscreen). */
  args?: (o: { home: string; userHome: string }) => string[]
  env?: Record<string, string>
  /** Wait for the main window's page (default true). */
  window?: boolean
}

export interface Harness {
  root: string
  /** The app's --home (a real path). */
  home: string
  /** The app's $HOME. */
  userHome: string
  app: ElectronApplication
  /** The main window's page. */
  page: Page
  /** Every log event the app recorded (test-hooks.ts `__lsTest.events`). */
  events(): Promise<LogEvent[]>
  /** Waits for an event of `type` matching `fields`. */
  waitForEvent(type: string, fields?: Record<string, unknown>, timeoutMs?: number): Promise<LogEvent>
  /** One JSON line each way on <home>/window.sock. */
  socket(message: unknown): Promise<Record<string, unknown>>
  /** The page of the open sheet (passphrase or setup). */
  sheet(timeoutMs?: number): Promise<Page>
  /** Resolves when the app process has exited, with its exit code. */
  exited: Promise<number | null>
  stop(): Promise<void>
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

export function makeRoot(): { root: string; home: string; userHome: string } {
  const root = fs.realpathSync(fs.mkdtempSync('/tmp/ls'))
  const home = path.join(root, 'h')
  const userHome = path.join(root, 'u')
  fs.mkdirSync(home, { mode: 0o700 })
  fs.mkdirSync(userHome, { mode: 0o700 })
  return { root, home, userHome }
}

export function appEnv(home: string, userHome: string, extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v
  delete env['NODE_OPTIONS']
  delete env['ELECTRON_RUN_AS_NODE']
  return { ...env, LOAD_SECRETS_HELPER: 'none', LOAD_SECRETS_HOME: home, HOME: userHome, ...extra }
}

export function windowSock(home: string, message: unknown, timeoutMs = 5_000): Promise<Record<string, unknown>> {
  return lineRoundTrip(path.join(home, 'window.sock'), JSON.stringify(message), timeoutMs)
}

export function lineRoundTrip(socketPath: string, line: string, timeoutMs = 5_000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socketPath)
    let buf = ''
    const timer = setTimeout(() => { c.destroy(); reject(new Error('socket timeout')) }, timeoutMs)
    c.on('connect', () => c.write(line + '\n'))
    c.on('data', d => {
      buf += String(d)
      const i = buf.indexOf('\n')
      if (i < 0) return
      clearTimeout(timer)
      c.destroy()
      try { resolve(JSON.parse(buf.slice(0, i)) as Record<string, unknown>) } catch (e) { reject(e as Error) }
    })
    c.on('error', e => { clearTimeout(timer); reject(e) })
    c.on('close', () => { clearTimeout(timer); reject(new Error('socket closed')) })
  })
}

async function startFakeAgent(home: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, [FAKE_AGENT, home], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, LOAD_SECRETS_HELPER: 'none' } })
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the fake agent did not start')), 10_000)
    child.stdout?.on('data', d => { if (String(d).includes('ready')) { clearTimeout(timer); resolve() } })
    child.on('exit', code => { clearTimeout(timer); reject(new Error(`the fake agent exited with ${code}`)) })
  })
  return child
}

async function kill(child: ChildProcess | null): Promise<void> {
  if (child === null || child.exitCode !== null || child.signalCode !== null) return
  const gone = new Promise<void>(resolve => child.once('exit', () => resolve()))
  child.kill('SIGTERM')
  await Promise.race([gone, sleep(3_000)])
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGKILL')
    await Promise.race([gone, sleep(2_000)])
  }
}

/** Pages whose renderer crashed (Playwright keeps them open until their window goes). */
const crashed = new WeakSet<Page>()

function watchCrashes(app: ElectronApplication): void {
  const watch = (p: Page): void => { p.once('crash', () => crashed.add(p)) }
  for (const p of app.windows()) watch(p)
  app.on('window', watch)
}

/** The newest live page whose URL is `url` among the app's windows, waiting for it. */
export async function pageAt(app: ElectronApplication, url: string, timeoutMs = 10_000): Promise<Page> {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const p = app.windows().filter(w => !w.isClosed() && !crashed.has(w) && w.url() === url).at(-1)
    if (p !== undefined) return p
    await sleep(50)
  }
  throw new Error(`no window at ${url}`)
}

export function checkBuilt(): void {
  if (!fs.existsSync(path.join(APP_DIR, 'main', 'main.mjs'))) {
    throw new Error(`${path.relative(ROOT, APP_DIR)} is missing: run npm run test:app (it builds the test-mode app first)`)
  }
}

export async function launchApp(o: LaunchOptions = {}): Promise<Harness> {
  checkBuilt()
  const { root, home, userHome } = makeRoot()
  let fake: ChildProcess | null = null
  let app: ElectronApplication | null = null
  try {
    if (o.fakeMode !== undefined) fs.writeFileSync(path.join(home, 'fake-mode'), o.fakeMode + '\n', { mode: 0o600 })
    if (o.fakeAgent !== false) fake = await startFakeAgent(home)
    const args = o.args?.({ home, userHome }) ?? ['--home', home, '--offscreen']
    app = await _electron.launch({ args: [APP_DIR, ...args], env: appEnv(home, userHome, o.env), cwd: root, timeout: 30_000 })
    const launched = app
    watchCrashes(launched)
    const proc = launched.process()
    const exited = new Promise<number | null>(resolve => {
      if (proc.exitCode !== null) resolve(proc.exitCode)
      else proc.once('exit', code => resolve(code))
    })
    const page = o.window === false ? (null as unknown as Page) : await launched.firstWindow({ timeout: 20_000 })
    if (o.window !== false) await page.waitForLoadState('domcontentloaded')
    const events = (): Promise<LogEvent[]> => launched.evaluate(() => (globalThis as unknown as { __lsTest: { events: LogEvent[] } }).__lsTest.events.slice())
    let stopped = false
    const harness: Harness = {
      root, home, userHome, app: launched, page, exited, events,
      async waitForEvent(type, fields = {}, timeoutMs = 10_000) {
        const end = Date.now() + timeoutMs
        while (Date.now() < end) {
          const hit = (await events()).find(e => e.type === type && Object.entries(fields).every(([k, v]) => JSON.stringify(e[k]) === JSON.stringify(v)))
          if (hit !== undefined) return hit
          await sleep(50)
        }
        throw new Error(`no ${type} event matching ${JSON.stringify(fields)}`)
      },
      socket: message => windowSock(home, message),
      sheet: (timeoutMs = 10_000) => pageAt(launched, SHEET_URL, timeoutMs),
      async stop() {
        if (stopped) return
        stopped = true
        await teardown(launched, proc, fake, home, root)
      },
    }
    return harness
  } catch (e) {
    await teardown(app, app?.process() ?? null, fake, home, root)
    throw e
  }
}

async function teardown(app: ElectronApplication | null, proc: ChildProcess | null, fake: ChildProcess | null, home: string, root: string): Promise<void> {
  if (app !== null && proc !== null) {
    if (proc.exitCode === null && proc.signalCode === null) {
      await Promise.race([app.close().catch(() => undefined), sleep(10_000)])
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
    }
  }
  await kill(fake)
  // An agent the app started itself (from a saved agentCommand) on this home.
  await lineRoundTrip(path.join(home, 'agent.sock'), JSON.stringify({ v: 2, type: 'shutdown' }), 1_000).catch(() => undefined)
  fs.rmSync(root, { recursive: true, force: true })
}

/**
 * Launches the app expecting it to exit before it serves (a refused command line, a second instance). Resolves with
 * Playwright's launch error text, which carries the app's stdout (its JSON log lines); call cleanup() afterwards.
 */
export async function launchRefused(args: (o: { home: string; userHome: string }) => string[], env: Record<string, string> = {}):
  Promise<{ output: string; home: string; userHome: string; root: string; cleanup(): void }> {
  checkBuilt()
  const { root, home, userHome } = makeRoot()
  const cleanup = (): void => fs.rmSync(root, { recursive: true, force: true })
  const app = await _electron.launch({ args: [APP_DIR, ...args({ home, userHome })], env: appEnv(home, userHome, env), cwd: root, timeout: 20_000 })
    .catch((e: Error) => e)
  if (!(app instanceof Error)) {
    await app.close().catch(() => undefined)
    cleanup()
    throw new Error('the app started')
  }
  return { output: app.message, home, userHome, root, cleanup }
}

/** One harness per test, torn down after it (`await harness()` launches). */
export const test = base.extend<{ harness: (o?: LaunchOptions) => Promise<Harness> }>({
  // eslint-disable-next-line no-empty-pattern
  harness: async ({}, use) => {
    const started: Harness[] = []
    await use(async o => {
      const h = await launchApp(o)
      started.push(h)
      return h
    })
    for (const h of started) await h.stop()
  },
})

export { expect } from '@playwright/test'
