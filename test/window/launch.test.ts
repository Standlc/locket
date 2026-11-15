/**
 * src/window/launch.ts: findWindow's resolution and pinning on temporary bundles, and launchWindow against a fake host
 * on window.sock with `open` replaced by a fake. Nothing here runs /usr/bin/open or shows a window.
 */
import { createHash } from 'node:crypto'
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
  WINDOW_APP, WINDOW_BUNDLE_ID, WINDOW_DEV_BUNDLE_ID, bundleFiles, findWindow, launchWindowWith, resolveWindow, verifyBundle,
  windowAvailable, type LaunchDeps, type WindowResolution,
} from '../../src/window/launch.js'
import { WINDOW_SHA256 } from '../../src/native/window-hashes.js'

const ARCH = process.arch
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

/** A minimal bundle; returns its path and the hash table of its files. */
function makeBundle(at: string, extra: Record<string, string> = {}): { app: string; hashes: Record<string, string> } {
  const app = path.join(at, WINDOW_APP)
  const files: Record<string, string> = {
    'Contents/Info.plist': '<plist/>',
    'Contents/MacOS/load-secrets-window': 'binary',
    'Contents/Resources/web/app.js': 'js',
    'Contents/_CodeSignature/CodeResources': 'sig',
    ...extra,
  }
  const hashes: Record<string, string> = {}
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(app, rel)), { recursive: true })
    fs.writeFileSync(path.join(app, rel), content)
    hashes[rel] = createHash('sha256').update(content).digest('hex')
  }
  return { app, hashes }
}

/** `from` for a package root: <root>/dist/window/launch.js. */
const fromRoot = (root: string): string => pathToFileURL(path.join(root, 'dist', 'window', 'launch.js')).href
const pkgDir = (nodeModules: string): string => path.join(nodeModules, '@load-secrets', `darwin-${ARCH}`, 'app')
const ON: NodeJS.ProcessEnv = {}

describe('findWindow: resolution and pinning', () => {
  it('LOAD_SECRETS_HELPER=none turns the window off, whatever is installed', () => {
    const root = tmp()
    const { hashes } = makeBundle(pkgDir(path.join(root, 'node_modules')))
    expect(findWindow({ LOAD_SECRETS_HELPER: 'none' }, fromRoot(root), { hashes: { [ARCH]: hashes } })).toBeNull()
    expect(resolveWindow({ LOAD_SECRETS_HELPER: 'none' }, fromRoot(root))).toEqual({ ok: false, why: expect.stringContaining('LOAD_SECRETS_HELPER=none') })
    // test/setup.ts sets it for the whole suite: the real windowAvailable() says so.
    expect(windowAvailable()).toEqual({ ok: false, why: expect.stringContaining('LOAD_SECRETS_HELPER=none') })
  })

  it('accepts a package bundle whose file set and hashes match, as the release bundle id', () => {
    const root = tmp()
    const { app, hashes } = makeBundle(pkgDir(path.join(root, 'node_modules')))
    expect(findWindow(ON, fromRoot(root), { hashes: { [ARCH]: hashes } })).toEqual({ path: app, dev: false, bundleId: WINDOW_BUNDLE_ID })
  })

  it('refuses a modified file, an extra file, a missing file, a link inside, and an arch with no hashes', () => {
    const cases: [string, (app: string) => void, string][] = [
      ['modified', app => fs.writeFileSync(path.join(app, 'Contents/Resources/web/app.js'), 'evil'), 'Contents/Resources/web/app.js does not match its pinned hash'],
      ['extra', app => fs.writeFileSync(path.join(app, 'Contents/Resources/web/extra.js'), 'x'), 'Contents/Resources/web/extra.js is not part of the build'],
      ['missing', app => fs.rmSync(path.join(app, 'Contents/Info.plist')), 'Contents/Info.plist is missing'],
      ['link', app => fs.symlinkSync('/etc/hosts', path.join(app, 'Contents/Resources/link')), 'it holds a link or a special file'],
    ]
    for (const [, mutate, why] of cases) {
      const root = tmp()
      const { app, hashes } = makeBundle(pkgDir(path.join(root, 'node_modules')))
      mutate(app)
      expect(findWindow(ON, fromRoot(root), { hashes: { [ARCH]: hashes } })).toBeNull()
      const r = resolveWindow(ON, fromRoot(root), { hashes: { [ARCH]: hashes } })
      expect(r).toEqual({ ok: false, why: `the bundle at ${app} does not match this version of load-secrets: ${why}` })
    }
    const root = tmp()
    const { hashes } = makeBundle(pkgDir(path.join(root, 'node_modules')))
    expect(findWindow(ON, fromRoot(root), { hashes: { other: hashes } })).toBeNull()
    expect(resolveWindow(ON, fromRoot(root), { hashes: {} })).toMatchObject({ ok: false, why: expect.stringContaining('no hashes are pinned') })
  })

  it('finds the package hoisted next to our package root (…/node_modules/load-secrets)', () => {
    const prefix = tmp()
    const root = path.join(prefix, 'node_modules', 'load-secrets')
    fs.mkdirSync(root, { recursive: true })
    const { app, hashes } = makeBundle(pkgDir(path.join(prefix, 'node_modules')))
    expect(findWindow(ON, fromRoot(root), { hashes: { [ARCH]: hashes } })).toEqual({ path: app, dev: false, bundleId: WINDOW_BUNDLE_ID })
  })

  it('prefers our own node_modules over the hoisted copy, and skips a stale package for the next candidate', () => {
    const prefix = tmp()
    const root = path.join(prefix, 'node_modules', 'load-secrets')
    const own = makeBundle(pkgDir(path.join(root, 'node_modules')))
    const hoisted = makeBundle(pkgDir(path.join(prefix, 'node_modules')))
    expect(findWindow(ON, fromRoot(root), { hashes: { [ARCH]: own.hashes } })?.path).toBe(own.app)
    fs.writeFileSync(path.join(own.app, 'Contents/Info.plist'), 'stale')
    expect(findWindow(ON, fromRoot(root), { hashes: { [ARCH]: hoisted.hashes } })?.path).toBe(hoisted.app)
  })

  it('takes the dev build only while its real path is inside this checkout’s native/window/bin, unpinned', () => {
    const repo = tmp()
    const dev = makeBundle(path.join(repo, 'native', 'window', 'bin'))
    const from = pathToFileURL(path.join(repo, 'src', 'window', 'launch.ts')).href
    expect(findWindow(ON, from, { hashes: {} })).toEqual({ path: dev.app, dev: true, bundleId: WINDOW_DEV_BUNDLE_ID })
    // A link from bin to a bundle elsewhere is refused (the exemption follows the real path).
    const other = tmp()
    const elsewhere = makeBundle(other)
    fs.rmSync(dev.app, { recursive: true })
    fs.symlinkSync(elsewhere.app, dev.app)
    expect(findWindow(ON, from, { hashes: {} })).toBeNull()
    // A package bundle wins over the dev build.
    const pkg = makeBundle(pkgDir(path.join(repo, 'node_modules')))
    expect(findWindow(ON, from, { hashes: { [ARCH]: pkg.hashes } })?.dev).toBe(false)
  })

  it('names what is missing when nothing is installed', () => {
    const root = tmp()
    expect(resolveWindow(ON, fromRoot(root))).toEqual({ ok: false, why: `no ${WINDOW_APP} found (the @load-secrets/darwin-${ARCH} package is not installed)` })
  })

  it('bundleFiles lists regular files with / paths, sorted; verifyBundle is null on a match', () => {
    const d = tmp()
    const { app, hashes } = makeBundle(d, { 'Contents/Resources/AppIcon.icns': 'icon' })
    expect(bundleFiles(app)).toEqual(Object.keys(hashes).sort())
    expect(verifyBundle(app, hashes)).toBeNull()
  })

  const built = path.resolve('packages', `darwin-${ARCH}`, 'app', WINDOW_APP)
  it.skipIf(!fs.existsSync(built) || WINDOW_SHA256[ARCH] === undefined)('the built package bundle matches the committed WINDOW_SHA256', () => {
    const root = tmp()
    fs.mkdirSync(pkgDir(path.join(root, 'node_modules')), { recursive: true })
    fs.symlinkSync(built, path.join(pkgDir(path.join(root, 'node_modules')), WINDOW_APP))
    expect(resolveWindow(ON, fromRoot(root))).toEqual({ ok: true, bundle: { path: fs.realpathSync(built), dev: false, bundleId: WINDOW_BUNDLE_ID } })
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
const LAUNCH = (home: string): WindowLaunch => ({
  home,
  selection: { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } },
  agentCommand: ['/usr/local/bin/node', '/opt/load-secrets/dist/agent/main.js'],
})

function deps(over: Partial<LaunchDeps> & { opened?: string[][]; agents?: string[] } = {}): LaunchDeps & { opened: string[][]; agents: string[] } {
  const opened = over.opened ?? []
  const agents = over.agents ?? []
  return {
    resolve: (): WindowResolution => ({ ok: true, bundle: { path: BUNDLE, dev: false, bundleId: WINDOW_BUNDLE_ID } }),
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

  it('fails with io before any open when the bundle does not verify or the agent cannot start', async () => {
    const h1 = tmp()
    const d1 = deps({ resolve: () => ({ ok: false, why: 'the bundle at X does not match this version of load-secrets: app.js does not match its pinned hash' }) })
    expect((await ioError(launchWindowWith(LAUNCH(h1), d1))).message).toContain('does not match its pinned hash')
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
