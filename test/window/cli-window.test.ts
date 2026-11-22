/**
 * Integration: bare `secrets` and `secrets window` (src/cli/commands/window.ts) through the REAL src/window/launch.ts
 * (resolveWindow over a temporary checkout holding the dev app, launchWindowWith, sendShow), with only `open` and the
 * agent start replaced, and a fake host on <home>/window.sock. The real `agentCommand()` is what the host receives.
 * Nothing here runs /usr/bin/open, starts an agent or shows a window.
 */
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { WindowShow } from '../../src/protocol.js'
import { agentCommand } from '../../src/cli/context.js'
import { launchWindowWith, resolveWindow, WINDOW_DEV_BUNDLE_ID, type LaunchDeps } from '../../src/window/launch.js'
import { IN_API, IN_NEW, cleanupHomes, fake, startCapture, stderr, stopCapture } from '../helpers/cli.js'

/** A checkout with the dev app (§8.2): <repo>/src/window/launch.ts, .tmp-dist/electron-dev/{Load Secrets Dev.app,build}. */
const REPO = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-co-')))
const DEV_BUNDLE = path.join(REPO, '.tmp-dist', 'electron-dev', 'Load Secrets Dev.app')
const DEV_BUILD = path.join(REPO, '.tmp-dist', 'electron-dev', 'build')
fs.mkdirSync(path.join(DEV_BUNDLE, 'Contents', 'MacOS'), { recursive: true })
fs.mkdirSync(DEV_BUILD, { recursive: true })
fs.mkdirSync(path.join(REPO, 'src', 'window'), { recursive: true })
fs.writeFileSync(path.join(REPO, 'src', 'window', 'launch.ts'), '')
const LAUNCH_URL = pathToFileURL(path.join(REPO, 'src', 'window', 'launch.ts')).href
const servers: net.Server[] = []
afterAll(() => { fs.rmSync(REPO, { recursive: true, force: true }) })

beforeEach(() => { startCapture() })
afterEach(async () => {
  stopCapture()
  for (const s of servers.splice(0)) await new Promise<void>(r => s.close(() => r()))
  cleanupHomes()
})

function fakeHost(home: string): Promise<{ shows: WindowShow[] }> {
  const host = { shows: [] as WindowShow[] }
  const server = net.createServer(c => {
    let buf = ''
    c.setEncoding('utf8')
    c.on('data', (d: string) => {
      buf += d
      const i = buf.indexOf('\n')
      if (i < 0) return
      host.shows.push(JSON.parse(buf.slice(0, i)) as WindowShow)
      c.end(JSON.stringify({ type: 'ok', pid: 4242 }) + '\n')
    })
    c.on('error', () => undefined)
  })
  servers.push(server)
  return new Promise(resolve => server.listen(path.join(home, 'window.sock'), () => resolve(host)))
}

/** The real resolution with the native switch on (the suite runs with LOAD_SECRETS_HELPER=none). */
const realResolve = () => resolveWindow({}, LAUNCH_URL)

function launchDeps(home: string, onOpen: (args: string[]) => Promise<void>): LaunchDeps & { opened: string[][]; agents: string[] } {
  const opened: string[][] = []
  const agents: string[] = []
  return {
    resolve: realResolve,
    open: async args => { opened.push(args); await onOpen(args) },
    startAgent: async h => { agents.push(h) },
    defaultHome: '/nonexistent/default-home',
    connectMs: 300, replyMs: 1000, startWaitMs: 2000,
    opened, agents,
  }
}

describe.skipIf(process.platform !== 'darwin')('secrets → the real launch.ts (fake open, fake host)', () => {
  it('windowAvailable() finds the dev app of the checkout under the dev bundle id, with its build directory', () => {
    expect(realResolve()).toEqual({ ok: true, bundle: { path: DEV_BUNDLE, dev: true, bundleId: WINDOW_DEV_BUNDLE_ID, args: [DEV_BUILD] } })
  })

  it('bare secrets in a repo with no project: no host yet → the agent, open -n -a <app> --args <build> --home, then the show', async () => {
    const f = fake({ stdoutTty: true, caller: IN_NEW })
    let host: { shows: WindowShow[] } | null = null
    const d = launchDeps(f.home, async () => { host = await fakeHost(f.home) })
    const code = await f.run([], {
      windowAvailable: realResolve,
      agentCommand,
      launchWindow: l => launchWindowWith(l, d),
    })
    expect(code).toBe(0)
    expect(d.agents).toEqual([f.home])
    expect(d.opened).toEqual([['-n', '-a', DEV_BUNDLE, '--args', DEV_BUILD, '--home', f.home]])
    expect(host!.shows).toEqual([{
      v: 1, type: 'show', selection: { kind: 'create', name: 'new', scope: { kind: 'repo', identity: 'github.com/acme/new' } },
      agentCommand: agentCommand(),
    }])
    // The saved command is one the host accepts: node, then the tsx form from source (native/window AgentStart).
    expect(agentCommand()[0]).toBe(process.execPath)
    expect(agentCommand().slice(1, 2)).toEqual(['--import'])
    expect(stderr()).toBe('')
  })

  it('secrets window with a host running: the show selects the project, no open for a non-default home (focused)', async () => {
    const f = fake({ caller: IN_API })
    const host = await fakeHost(f.home)
    const d = launchDeps(f.home, async () => undefined)
    expect(await f.run(['window'], { windowAvailable: realResolve, agentCommand, launchWindow: l => launchWindowWith(l, d) })).toBe(0)
    expect(host.shows).toEqual([{ v: 1, type: 'show', selection: { kind: 'project', projectId: 'p-api' }, agentCommand: agentCommand() }])
    expect(d.opened).toEqual([])
    expect(d.agents).toEqual([])
  })

  it('secrets window when the host never comes up: io "the load-secrets window did not start (…)", exit 1', async () => {
    const f = fake({ caller: IN_API })
    const d = launchDeps(f.home, async () => undefined)
    d.startWaitMs = 300
    expect(await f.run(['window'], { windowAvailable: realResolve, agentCommand, launchWindow: l => launchWindowWith(l, d) })).toBe(1)
    expect(stderr()).toMatch(/the load-secrets window did not start \(no answer on .+window\.sock within 1 s\)/)
    expect(d.opened).toHaveLength(1)
  })
})
