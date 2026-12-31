/**
 * The run and token windows laid out for real: the built pages in the real windows of consent-panel.ts, in a hidden
 * Electron (fixtures/consent-window.ts), with and without macOS's Reduce Motion. sheets/review.ts is tested on made-up
 * measurements (review.test.ts); this checks that the pages measure themselves, and measure again when they must:
 * - an ordinary agent request, which does not fit in the 440 px the window starts with, can be approved at once;
 * - a request taller than the window cannot, until it has been scrolled through, project and environment included;
 * - a crafted name wraps inside the window, and a page that did not wrap could not be approved.
 * Nothing is shown and nothing outside a temporary directory is written. Skipped where the pinned Electron is not
 * installed or there is no graphical session to start it in (ssh).
 */
import { spawn, spawnSync } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import readline from 'node:readline'
import { build } from 'esbuild'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
// @ts-expect-error a plain .mjs script without declarations
import { buildAppCode } from '../../scripts/build-app-code.mjs'
import type { RunPresentation } from '../../src/app/sheets/run-model.js'
import type { TokenPresentation } from '../../src/app/sheets/token-model.js'
import type { PageState, Rect, Request } from './fixtures/consent-window.js'

const ROOT = path.resolve(import.meta.dirname, '..', '..')
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
const AVAILABLE = process.platform === 'darwin' && fs.existsSync(ELECTRON) &&
  spawnSync('/bin/launchctl', ['managername'], { encoding: 'utf8' }).stdout?.trim() === 'Aqua'
const CALL_MS = 30_000

/** One hidden Electron. */
class Windows {
  private readonly child: ChildProcess
  private readonly waiting = new Map<number, { resolve(result: unknown): void; reject(e: Error): void }>()
  private readonly exited: Promise<void>
  private stderr = ''
  private last = 0

  constructor(app: string, home: string, motion: string) {
    // HOME for the shell's conventions, CFFIXED_USER_HOME for macOS's own: every default path is in `home`.
    this.child = spawn(ELECTRON, [motion, app], {
      env: { PATH: '/usr/bin:/bin', HOME: home, CFFIXED_USER_HOME: home, TMPDIR: home, LOCKET_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stderr?.on('data', (part: Buffer) => { this.stderr = (this.stderr + part.toString()).slice(-4000) })
    this.child.stdin?.on('error', () => { /* it exited: `exited` says so */ })
    this.exited = new Promise(resolve => {
      const gone = (why: string): void => {
        for (const w of this.waiting.values()) w.reject(new Error(`Electron ${why}\n${this.stderr}`))
        this.waiting.clear()
        resolve()
      }
      this.child.once('error', e => gone(`did not start: ${e.message}`))
      this.child.once('exit', (code, signal) => gone(`exited (${code ?? signal})`))
    })
    readline.createInterface({ input: this.child.stdout! }).on('line', line => {
      const message = JSON.parse(line) as { id: number; result?: unknown; error?: string }
      const w = this.waiting.get(message.id)
      this.waiting.delete(message.id)
      if (message.error === undefined) w?.resolve(message.result)
      else w?.reject(new Error(message.error))
    })
  }

  private wait(id: number, what: string): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        reject(new Error(`no answer to ${what}\n${this.stderr}`))
      }, CALL_MS)
      const settle = <T>(fn: (value: T) => void) => (value: T): void => { clearTimeout(timer); fn(value) }
      this.waiting.set(id, { resolve: settle(resolve), reject: settle(reject) })
    })
  }

  /** The first message, once Electron is ready. */
  ready(): Promise<unknown> {
    return this.wait(0, 'start')
  }

  private call(request: Request): Promise<unknown> {
    const id = ++this.last
    const answered = this.wait(id, request.op)
    this.child.stdin?.write(JSON.stringify({ id, ...request }) + '\n')
    return answered
  }

  run(model: RunPresentation, room = 720): Promise<PageState> { return this.call({ op: 'open', kind: 'run', model, room }) as Promise<PageState> }
  token(model: TokenPresentation, room = 720): Promise<PageState> { return this.call({ op: 'open', kind: 'token', model, room }) as Promise<PageState> }
  state(): Promise<PageState> { return this.call({ op: 'state' }) as Promise<PageState> }
  scroll(top: number): Promise<PageState> { return this.call({ op: 'scroll', top }) as Promise<PageState> }
  text(selector: string, text: string): Promise<Rect | null> { return this.call({ op: 'text', selector, text }) as Promise<Rect | null> }
  async do(request: Extract<Request, { op: 'enter' | 'submit' | 'width' | 'style' | 'close' }>): Promise<void> { await this.call(request) }

  /** The state once `reached` holds; the last one after 5 s, for the assertion to show. */
  async until(reached: (state: PageState) => boolean): Promise<PageState> {
    const deadline = Date.now() + 5000
    for (;;) {
      const state = await this.state()
      if (reached(state) || Date.now() > deadline) return state
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  /** What the window answered: undefined when it is still open after `ms`. */
  async answer(ms: number): Promise<unknown> {
    const deadline = Date.now() + ms
    for (;;) {
      const answer = await this.call({ op: 'answer' })
      if (answer !== undefined || Date.now() > deadline) return answer
      await new Promise(resolve => setTimeout(resolve, 20))
    }
  }

  async stop(): Promise<void> {
    this.child.stdin?.end()
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 5000)
    await this.exited
    clearTimeout(timer)
  }
}

const AGENT = 'Requested by an AI agent (claude (4242)); this approval covers this request only.'
const run = (o: Partial<RunPresentation> = {}): RunPresentation => ({
  title: 'Allow npm to use 3 secrets?', project: 'api', env: 'dev', command: 'npm test', cwd: '~/me/api',
  chain: 'locket (900) ← zsh (100)', agent: AGENT, names: ['A_KEY', 'B_KEY', 'C_KEY'], missing: [], ...o,
})
const token = (o: Partial<TokenPresentation> = {}): TokenPresentation => ({
  title: 'claude (4242) asks for a token', chain: 'claude (4242) ← zsh (100)', bound: 'Bound to claude', project: 'api',
  env: 'prod', footer: 'The token lets processes in this session run with these secrets.', names: ['PSQL_URL', 'STRIPE_KEY'],
  duration: 'minutes:60', amount: '30', unit: 'minutes', cwd: '~/me/api', ...o,
})
const APPROVED = { duration: 'once', amount: '30', unit: 'minutes' }
/** Under the drag strip, over whatever covers the bottom. */
const inView = (r: Rect | undefined, s: PageState): boolean => r !== undefined && r.top >= 28 && r.bottom <= s.covered

describe.skipIf(!AVAILABLE)('consent windows in a hidden Electron', () => {
  let tmp: string
  const app = (): string => path.join(tmp, 'app')

  beforeAll(async () => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-consent-')))
    await buildAppCode({ mode: 'test', out: app() })
    await build({
      entryPoints: [path.join(import.meta.dirname, 'fixtures', 'consent-window.ts')], outfile: path.join(app(), 'main', 'consent-window.mjs'),
      bundle: true, platform: 'node', format: 'esm', target: 'node24', external: ['electron'], logLevel: 'warning',
      tsconfig: path.join(ROOT, 'src', 'app', 'tsconfig.json'), define: { __LOCKET_BUILD__: '"test"' },
    })
    // Not the app's name: Electron derives its default data directory from it.
    fs.writeFileSync(path.join(app(), 'package.json'), JSON.stringify({ name: 'locket-consent-test', main: 'main/consent-window.mjs' }))
  }, 120_000)

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 })
  })

  describe.each([
    ['normal motion', false, '--force-prefers-no-reduced-motion'],
    ['Reduce Motion', true, '--force-prefers-reduced-motion'],
  ])('%s', (_, reducedMotion, flag) => {
    let windows: Windows

    beforeAll(async () => {
      const home = path.join(tmp, reducedMotion ? 'reduced' : 'normal')
      fs.mkdirSync(home)
      windows = new Windows(app(), home, flag)
      await windows.ready()
    }, 60_000)

    afterEach(() => windows.do({ op: 'close' }))
    afterAll(() => windows.stop())

    it.each([
      ['a short command', run()],
      ['a command of nine lines', run({ command: 'echo step; '.repeat(40) })],
    ])('an agent request with %s fits the window: Approve is on, and one Enter approves', async (_, model) => {
      await windows.run(model)
      const state = await windows.until(s => s.enabled)
      expect(state).toMatchObject({ enabled: true, cue: null, reducedMotion, scrollEnd: 0 })
      expect(state.height, 'taller than the 440 px the window starts with').toBeGreaterThan(440)
      await windows.do({ op: 'enter' })
      expect(await windows.answer(5000)).toEqual(APPROVED)
    }, 60_000)

    it('a request taller than the window: Approve is off, and Enter does nothing, until it has been scrolled through', async () => {
      const chain = Array.from({ length: 32 }, (_, i) => `${'p'.repeat(20)}${i} (${1000 + i})`).join(' ← ')
      const start = await windows.run(run({ chain }), 520)
      expect(start).toMatchObject({ enabled: false, cue: 'Scroll to see the requesting processes in full.', height: 520 })
      expect(start.scrollEnd).toBeGreaterThan(200)
      await windows.do({ op: 'enter' })
      await windows.do({ op: 'submit' })
      expect(await windows.answer(600)).toBeUndefined()
      for (let top = 0; top < start.scrollEnd; top += 200) expect((await windows.scroll(top)).enabled, `at ${top}`).toBe(false)
      await windows.scroll(start.scrollEnd)
      expect(await windows.until(s => s.enabled)).toMatchObject({ enabled: true, cue: null })
      await windows.do({ op: 'submit' })
      expect(await windows.answer(5000)).toEqual(APPROVED)
    }, 60_000)

    it('Approve waits for the project and environment', async () => {
      const model = run({ cwd: '~/' + 'directory/'.repeat(40), project: 'billing', env: 'production', agent: undefined })
      const whole = await windows.run(model, 1200)
      expect(whole.scrollEnd).toBe(0)
      await windows.do({ op: 'close' })
      // A display on which the line starts out under the footer, and all that comes before it is in view.
      const start = await windows.run(model, Math.round(whole.regions['command']!.bottom) + 84)
      expect(inView(start.regions['command'], start)).toBe(true)
      const line = (): Promise<Rect | null> => windows.text('#requested-secrets', 'from billing (production)')
      expect((await line())!.bottom).toBeGreaterThan(start.covered)
      expect(start).toMatchObject({ enabled: false, cue: 'Scroll to see the project and environment in full.' })
      let state = start
      for (let top = 0; !state.enabled && top < start.scrollEnd; top += 4) state = await windows.scroll(Math.min(top, start.scrollEnd))
      expect(state.enabled).toBe(true)
      const shown = (await line())!
      expect(shown.top).toBeGreaterThanOrEqual(28)
      expect(shown.bottom).toBeLessThanOrEqual(state.covered)
    }, 60_000)

    it('a name made to push the real count of secrets out of the window wraps inside it', async () => {
      // A process called "npm to use 1 secret?" and two runs of figure spaces, which neither collapse nor break: in a
      // column as wide as the longer run, the shorter one pushes "to use 40 secrets?" past the right edge.
      const title = `Allow npm to use 1 secret? ${'\u2007'.repeat(58)} ${'\u2007'.repeat(40)} to use 40 secrets?`
      await windows.run(run({ title }))
      const state = await windows.until(s => s.enabled)
      expect(state).toMatchObject({ enabled: true, cue: null })
      for (const text of [title, 'to use 40 secrets?']) {
        const at = (await windows.text('h1', text))!
        expect(at.left).toBeGreaterThanOrEqual(0)
        expect(at.right).toBeLessThanOrEqual(state.width)
        expect(inView(at, state)).toBe(true)
      }
    }, 60_000)

    it('were a title not to wrap, Approve would wait until the window is wide enough for all of it', async () => {
      await windows.run(run({ title: `Allow ${'npm-run-build-'.repeat(3)} to use 3 secrets?` }))
      expect((await windows.until(s => s.enabled)).enabled).toBe(true)
      await windows.do({ op: 'style', selector: 'h1', property: 'white-space', value: 'nowrap' })
      expect(await windows.until(s => !s.enabled)).toMatchObject({ enabled: false, cue: 'Widen the window to see the title in full.' })
      await windows.do({ op: 'submit' })
      expect(await windows.answer(300)).toBeUndefined()
      await windows.do({ op: 'width', width: 800 })
      expect(await windows.until(s => s.enabled)).toMatchObject({ enabled: true, cue: null, width: 800 })
    }, 60_000)

    it.each([
      ['run', '#requested-secrets'],
      ['token', 'header'],
    ])('a long project and its environment wrap inside the %s window', async (kind, selector) => {
      const long = { project: 'paymentsandbilling'.repeat(6), env: 'production'.repeat(8) }
      await (kind === 'run' ? windows.run(run(long)) : windows.token(token({ ...long, title: 'a'.repeat(120) + ' (4242) asks for a token' })))
      const state = await windows.until(s => s.enabled)
      expect(state).toMatchObject({ enabled: true, cue: null })
      for (const text of [long.project, long.env]) {
        const at = (await windows.text(selector, text))!
        expect(at.left).toBeGreaterThanOrEqual(0)
        expect(at.right).toBeLessThanOrEqual(state.width)
        expect(at.bottom).toBeLessThanOrEqual(state.covered)
      }
    }, 60_000)
  })
})
