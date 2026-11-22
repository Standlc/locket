/**
 * src/window/launch.ts: findWindow's resolution (docs/electron-app.md §5.3, §8.2) on temporary trees (a fake
 * `Load Secrets.app` holding the CLI, a fake checkout with the dev app), and launchWindow against a fake host on
 * window.sock with `open` replaced by a fake. Nothing here runs /usr/bin/open or shows a window.
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import type { WindowShow } from '../../src/protocol.js'
import { SecretsError } from '../../src/types.js'
import type { WindowLaunch } from '../../src/types.js'
import {
  WINDOW_APP, WINDOW_BUNDLE_ID, WINDOW_DEV_BUNDLE_ID, findWindow, launchWindowWith, resolveWindow, windowAvailable,
  type LaunchDeps, type WindowResolution,
} from '../../src/window/launch.js'

const tmps: string[] = []
const servers: net.Server[] = []

function tmp(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-')))
  tmps.push(d)
  return d
}

afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>(r => s.close(() => r()))
  for (const d of tmps.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

function touch(file: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '')
  return file
}

/** A release install: `<at>/Load Secrets.app` with the CLI's dist/window/launch.js inside. Returns [bundle, from]. */
function releaseInstall(at: string, app = WINDOW_APP): [string, string] {
  const bundle = path.join(at, app)
  touch(path.join(bundle, 'Contents', 'MacOS', 'Load Secrets'))
  const module = touch(path.join(bundle, 'Contents', 'Resources', 'cli', 'dist', 'window', 'launch.js'))
  return [bundle, pathToFileURL(module).href]
}

/** A checkout: <repo>/src/window/launch.ts, and (when `dev`) the dev app and its build directory. */
function checkout(repo: string, dev = true): string {
  const module = touch(path.join(repo, 'src', 'window', 'launch.ts'))
  if (dev) {
    touch(path.join(repo, '.tmp-dist', 'electron-dev', 'Load Secrets Dev.app', 'Contents', 'MacOS', 'Electron'))
    fs.mkdirSync(path.join(repo, '.tmp-dist', 'electron-dev', 'build'), { recursive: true })
  }
  return pathToFileURL(module).href
}

const ON: NodeJS.ProcessEnv = {}

describe('findWindow: resolution', () => {
  it('LOAD_SECRETS_HELPER=none turns the window off, whatever is installed', () => {
    const [, from] = releaseInstall(tmp())
    expect(findWindow({ LOAD_SECRETS_HELPER: 'none' }, from)).toBeNull()
    expect(resolveWindow({ LOAD_SECRETS_HELPER: 'none' }, from)).toEqual({ ok: false, why: expect.stringContaining('LOAD_SECRETS_HELPER=none') })
    // test/setup.ts sets it for the whole suite: the real windowAvailable() says so.
    expect(windowAvailable()).toEqual({ ok: false, why: expect.stringContaining('LOAD_SECRETS_HELPER=none') })
  })

  it('in a release install, the window is the bundle the CLI runs from, with no file check', () => {
    const [bundle, from] = releaseInstall(path.join(tmp(), 'Applications'))
    expect(findWindow(ON, from)).toEqual({ path: bundle, dev: false, bundleId: WINDOW_BUNDLE_ID, args: [] })
    // Nothing in the bundle is inspected: an extra file, a link or a missing executable change nothing.
    fs.writeFileSync(path.join(bundle, 'Contents', 'Resources', 'extra'), 'x')
    fs.symlinkSync('/etc/hosts', path.join(bundle, 'Contents', 'Resources', 'link'))
    fs.rmSync(path.join(bundle, 'Contents', 'MacOS', 'Load Secrets'))
    expect(findWindow(ON, from)?.path).toBe(bundle)
    expect(WINDOW_BUNDLE_ID).toBe('com.load-secrets.app')
  })

  it('the bundle comes from the real path of the module: a CLI reached through a link still finds its own bundle', () => {
    const root = tmp()
    const [bundle] = releaseInstall(path.join(root, 'Applications'))
    fs.symlinkSync(path.join(bundle, 'Contents', 'Resources', 'cli'), path.join(root, 'cli-link'))
    const from = pathToFileURL(path.join(root, 'cli-link', 'dist', 'window', 'launch.js')).href
    expect(findWindow(ON, from)).toEqual({ path: bundle, dev: false, bundleId: WINDOW_BUNDLE_ID, args: [] })
  })

  it('a bundle with another name is not a release install', () => {
    const [, from] = releaseInstall(tmp(), 'Load Secrets 2.app')
    expect(findWindow(ON, from)).toBeNull()
  })

  it('in a checkout: the dev app, launched with its build directory, while both are inside .tmp-dist/electron-dev', () => {
    const repo = tmp()
    const from = checkout(repo)
    const app = path.join(repo, '.tmp-dist', 'electron-dev', 'Load Secrets Dev.app')
    const build = path.join(repo, '.tmp-dist', 'electron-dev', 'build')
    expect(findWindow(ON, from)).toEqual({ path: app, dev: true, bundleId: WINDOW_DEV_BUNDLE_ID, args: [build] })
    expect(WINDOW_DEV_BUNDLE_ID).toBe('com.load-secrets.app.dev')

    fs.rmSync(build, { recursive: true })
    expect(resolveWindow(ON, from)).toEqual({ ok: false, why: `no ${path.join('.tmp-dist', 'electron-dev', 'build')} in this checkout (npm run dev builds it)` })
    const other = tmp()
    fs.symlinkSync(other, build)
    expect(findWindow(ON, from), 'a build directory linked out of the checkout').toBeNull()
    fs.rmSync(build)
    fs.mkdirSync(build)

    const elsewhere = path.join(tmp(), 'Load Secrets Dev.app')
    fs.mkdirSync(elsewhere)
    fs.rmSync(app, { recursive: true })
    fs.symlinkSync(elsewhere, app)
    expect(findWindow(ON, from), 'a dev app linked out of the checkout').toBeNull()
    fs.rmSync(app)
    fs.writeFileSync(app, '')
    expect(findWindow(ON, from), 'a file is not an app').toBeNull()
  })

  it('names what is missing in a checkout without the dev app; the 0.4 Swift window and npm packages are no candidates', () => {
    const repo = tmp()
    const from = checkout(repo, false)
    fs.mkdirSync(path.join(repo, 'native', 'window', 'bin', WINDOW_APP), { recursive: true })
    fs.mkdirSync(path.join(repo, 'node_modules', '@load-secrets', `darwin-${process.arch}`, 'app', WINDOW_APP), { recursive: true })
    expect(resolveWindow(ON, from)).toEqual({ ok: false, why: `no ${path.join('.tmp-dist', 'electron-dev', 'Load Secrets Dev.app')} in this checkout (npm run dev makes it)` })
  })

  it('a module that does not exist resolves to nothing', () => {
    expect(resolveWindow(ON, pathToFileURL(path.join(tmp(), 'nope', 'dist', 'window', 'launch.js')).href))
      .toEqual({ ok: false, why: 'cannot locate the load-secrets installation' })
  })
})

// ---------------------------------------------------------------------------------------------------------- launch

interface FakeHost { shows: WindowShow[]; peers: number; server: net.Server }

/** A fake window host on <home>/window.sock: records WindowShow lines, answers with `reply`. */
function fakeHost(home: string, reply: (m: WindowShow) => unknown = () => ({ type: 'ok', pid: 4242 })): Promise<FakeHost> {
  const host: FakeHost = { shows: [], peers: 0, server: net.createServer() }
  host.server.on('connection', c => {
    host.peers++
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      const m = JSON.parse(buf.slice(0, i)) as WindowShow
      host.shows.push(m)
      const r = reply(m)
      if (r === undefined) return          // never answers
      c.end(JSON.stringify(r) + '\n')
    })
    c.on('error', () => undefined)
  })
  servers.push(host.server)
  return new Promise(resolve => host.server.listen(path.join(home, 'window.sock'), () => resolve(host)))
}

const BUNDLE = '/Applications/Fake/Load Secrets.app'
const DEV_APP = '/repo/.tmp-dist/electron-dev/Load Secrets Dev.app'
const DEV_BUILD = '/repo/.tmp-dist/electron-dev/build'
const LAUNCH = (home: string): WindowLaunch => ({
  home,
  selection: { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } },
  agentCommand: ['/usr/local/bin/node', '/opt/load-secrets/dist/agent/main.js'],
})

function deps(over: Partial<LaunchDeps> & { opened?: string[][]; agents?: string[] } = {}): LaunchDeps & { opened: string[][]; agents: string[] } {
  const opened = over.opened ?? []
  const agents = over.agents ?? []
  return {
    resolve: (): WindowResolution => ({ ok: true, bundle: { path: BUNDLE, dev: false, bundleId: WINDOW_BUNDLE_ID, args: [] } }),
    open: async args => { opened.push(args) },
    startAgent: async home => { agents.push(home) },
    defaultHome: '/nonexistent/default-home',
    connectMs: 300,
    replyMs: 1000,
    startWaitMs: 1500,
    ...over,
    opened,
    agents,
  }
}

async function ioError(p: Promise<unknown>): Promise<SecretsError> {
  const e = await p.then(() => null, (x: unknown) => x)
  expect(e).toBeInstanceOf(SecretsError)
  expect((e as SecretsError).code).toBe('io')
  return e as SecretsError
}

describe('launchWindow', () => {
  it('a running host gets the WindowShow and the window is focused; for the default home `open -a` reopens it', async () => {
    const home = tmp()
    const host = await fakeHost(home)
    const d = deps({ defaultHome: home })
    expect(await launchWindowWith(LAUNCH(home), d)).toBe('focused')
    expect(host.shows).toEqual([{ v: 1, type: 'show', selection: LAUNCH(home).selection, agentCommand: LAUNCH(home).agentCommand }])
    expect(d.opened).toEqual([['-a', BUNDLE]])
    expect(d.agents).toEqual([])
  })

  it('for another home, the running host activates itself: no open at all', async () => {
    const home = tmp()
    await fakeHost(home)
    const d = deps()
    expect(await launchWindowWith(LAUNCH(home), d)).toBe('focused')
    expect(d.opened).toEqual([])
  })

  it('no host: starts the agent, opens the bundle with -n --args --home for another home, then sends the show', async () => {
    const home = tmp()
    let host: FakeHost | null = null
    const d = deps({ open: async args => { d.opened.push(args); host = await fakeHost(home) } })
    expect(await launchWindowWith(LAUNCH(home), d)).toBe('opened')
    expect(d.agents).toEqual([home])
    expect(d.opened).toEqual([['-n', '-a', BUNDLE, '--args', '--home', home]])
    expect(host!.shows).toHaveLength(1)
    expect(host!.shows[0]).toMatchObject({ v: 1, type: 'show', agentCommand: LAUNCH(home).agentCommand })
  })

  it('the dev app gets its build directory before --home', async () => {
    const home = tmp()
    const d = deps({
      resolve: () => ({ ok: true, bundle: { path: DEV_APP, dev: true, bundleId: WINDOW_DEV_BUNDLE_ID, args: [DEV_BUILD] } }),
      open: async args => { d.opened.push(args); await fakeHost(home) },
    })
    expect(await launchWindowWith(LAUNCH(home), d)).toBe('opened')
    expect(d.opened).toEqual([['-n', '-a', DEV_APP, '--args', DEV_BUILD, '--home', home]])
  })

  it('no host on the default home: open without -n; a host that binds late is waited for', async () => {
    const home = tmp()
    let host: FakeHost | null = null
    const d = deps({
      defaultHome: home,
      open: async args => {
        d.opened.push(args)
        setTimeout(() => { void fakeHost(home).then(h => { host = h }) }, 400)
      },
    })
    expect(await launchWindowWith(LAUNCH(home), d)).toBe('opened')
    expect(d.opened).toEqual([['-a', BUNDLE, '--args', '--home', home]])
    expect(host!.shows).toHaveLength(1)
  })

  it('a stale window.sock (nothing listening) counts as no host', async () => {
    const home = tmp()
    fs.writeFileSync(path.join(home, 'window.sock'), '')
    const d = deps({ open: async args => { d.opened.push(args); fs.rmSync(path.join(home, 'window.sock')); await fakeHost(home) } })
    expect(await launchWindowWith(LAUNCH(home), d)).toBe('opened')
  })

  it('fails with io when the host refuses, does not answer, or never comes up', async () => {
    const h1 = tmp()
    await fakeHost(h1, () => ({ type: 'error', message: 'invalid selection' }))
    expect((await ioError(launchWindowWith(LAUNCH(h1), deps()))).message)
      .toBe('the load-secrets window did not start (the running window refused the request: invalid selection)')

    const h2 = tmp()
    await fakeHost(h2, () => undefined)
    expect((await ioError(launchWindowWith(LAUNCH(h2), deps()))).message).toMatch(/did not start \(the running window did not answer within 1 s\)$/)

    const h3 = tmp()
    const d3 = deps({ startWaitMs: 400 })
    expect((await ioError(launchWindowWith(LAUNCH(h3), d3))).message).toBe(`the load-secrets window did not start (no answer on ${path.join(h3, 'window.sock')} within 1 s)`)
    expect(d3.opened).toHaveLength(1)
  })

  it('fails with io before any open when there is no window or the agent cannot start', async () => {
    const h1 = tmp()
    const d1 = deps({ resolve: () => ({ ok: false, why: 'no .tmp-dist/electron-dev/Load Secrets Dev.app in this checkout (npm run dev makes it)' }) })
    expect((await ioError(launchWindowWith(LAUNCH(h1), d1))).message)
      .toBe('the load-secrets window did not start (no .tmp-dist/electron-dev/Load Secrets Dev.app in this checkout (npm run dev makes it))')
    expect(d1.opened).toEqual([])

    const h2 = tmp()
    const d2 = deps({ startAgent: async () => { throw new SecretsError('agent_unavailable', 'could not start the agent') } })
    expect((await ioError(launchWindowWith(LAUNCH(h2), d2))).message).toBe('the load-secrets window did not start (could not start the agent)')
    expect(d2.opened).toEqual([])

    const h3 = tmp()
    const d3 = deps({ open: async () => { throw new Error('LSOpenURLsWithRole() failed') } })
    expect((await ioError(launchWindowWith(LAUNCH(h3), d3))).message).toBe('the load-secrets window did not start (open failed: LSOpenURLsWithRole() failed)')
  })
})
