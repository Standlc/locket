/**
 * agent.ts and agent-start.ts against AgentLink.swift, AgentStart.swift and native/window/test.sh's agent checks: a
 * fake agent on a Unix socket in a temporary home (framing, caller fields, timeouts, unreadable answers), up/down
 * reporting, starting through an injected spawn (never a real agent), and the start rules as pure functions.
 */
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { pathsFor } from '../../src/paths.js'
import { startAgent } from '../../src/agent/server.js'
import { createAgentLink, spawnDetached, type AgentLinkOptions } from '../../src/app/main/agent.js'
import { agentEnvironment, decide, decideDev, decideRelease, devEntries, devRepoOf, loaderPath } from '../../src/app/main/agent-start.js'
import { FakeLog, FakeState, type Json } from './fixtures/bridge-fakes.js'

let dir: string
const servers: net.Server[] = []

beforeEach(() => {
  // Unix socket paths are limited to 104 bytes.
  dir = fs.realpathSync(fs.mkdtempSync('/tmp/ls'))
})

afterEach(async () => {
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))))
  vi.unstubAllEnvs()
  fs.rmSync(dir, { recursive: true, force: true })
})

/** A fake agent: one JSON line in, `answer` decides what goes back. */
function listen(socket: string, answer: (req: Json, conn: net.Socket) => void): Promise<net.Server> {
  const server = net.createServer(conn => {
    let buf = ''
    conn.setEncoding('utf8')
    conn.on('data', (d: string) => {
      buf += d
      const i = buf.indexOf('\n')
      if (i >= 0) answer(JSON.parse(buf.slice(0, i)) as Json, conn)
    })
    conn.on('error', () => undefined)
  })
  servers.push(server)
  return new Promise(resolve => server.listen(socket, () => resolve(server)))
}

const reply = (conn: net.Socket, res: unknown): void => { conn.end(JSON.stringify(res) + '\n') }

function link(home: string, opts: Partial<AgentLinkOptions> = {}) {
  const log = new FakeLog()
  const state = new FakeState()
  const spawn = vi.fn((_argv: readonly string[], _env: Record<string, string>, _log: string): number | null => null)
  const l = createAgentLink({ paths: pathsFor(home), build: 'test', log, state, execPath: '/nonexistent/Electron', spawn, ...opts })
  return { link: l, log, state, spawn }
}

describe('framing', () => {
  it('one JSON line with v and the window caller, replacing what the request carried', async () => {
    const seen: Json[] = []
    let raw = ''
    const server = net.createServer(conn => {
      conn.setEncoding('utf8')
      conn.on('data', (d: string) => {
        raw += d
        if (raw.includes('\n')) {
          seen.push(JSON.parse(raw.slice(0, raw.indexOf('\n'))) as Json)
          conn.end(JSON.stringify({ type: 'status', version: 2 }) + '\n')
        }
      })
    })
    servers.push(server)
    await new Promise<void>(r => server.listen(pathsFor(dir).socket, r))
    const { link: l } = link(dir)
    const r = await l.send({ type: 'status', v: 1, caller: { pid: 1, cwd: '/spoofed', client: 'cli' } }, 5_000)
    expect(r).toEqual({ ok: true, response: { type: 'status', version: 2 } })
    expect(raw.endsWith('\n')).toBe(true)
    expect(raw.indexOf('\n')).toBe(raw.length - 1)
    expect(seen).toEqual([{ type: 'status', v: 2, caller: { pid: process.pid, cwd: '/', repo: null, command: [], tty: false, gui: true, client: 'window' } }])
    expect(l.up).toBe(true)
  })

  it('unreadable answers, a closed connection, a timeout and an oversized path', async () => {
    const socket = pathsFor(dir).socket
    let mode = 'garbage'
    await listen(socket, (_req, conn) => {
      if (mode === 'garbage') conn.end('not json\n')
      else if (mode === 'array') conn.end('[1]\n')
      else if (mode === 'notype') reply(conn, { ok: true })
      else if (mode === 'close') conn.end('{"type":')
      // 'silent': never answers
    })
    const { link: l } = link(dir)
    const unreadable = { ok: false, failure: { code: 'internal', message: 'unreadable response from the agent', hints: [] } }
    expect(await l.send({ type: 'status' }, 2_000)).toEqual(unreadable)
    mode = 'array'
    expect(await l.send({ type: 'status' }, 2_000)).toEqual(unreadable)
    mode = 'notype'
    expect(await l.send({ type: 'status' }, 2_000)).toEqual(unreadable)
    mode = 'close'
    expect(await l.send({ type: 'status' }, 2_000)).toEqual({ ok: false, failure: { code: 'agent_unavailable', message: 'the agent stopped while handling the request', hints: ['locket doctor'] } })
    mode = 'silent'
    const t0 = Date.now()
    expect(await l.send({ type: 'status' }, 300)).toEqual({ ok: false, failure: { code: 'agent_unavailable', message: 'the agent did not answer within 1 s', hints: ['locket doctor'] } })
    expect(Date.now() - t0).toBeLessThan(2_000)
    const long = createAgentLink({ paths: pathsFor(dir + '/' + 'x'.repeat(100)), build: 'test', log: new FakeLog(), state: new FakeState(), execPath: '/x', spawn: () => null })
    expect(await long.send({ type: 'status' }, 1_000)).toMatchObject({ ok: false, failure: { message: 'the agent stopped while handling the request' } })
  })

  it('a response larger than 16 MiB is refused', async () => {
    await listen(pathsFor(dir).socket, (_req, conn) => {
      const chunk = Buffer.alloc(1024 * 1024, 0x61)
      for (let i = 0; i < 17; i++) conn.write(chunk)
      conn.end('\n')
    })
    const { link: l } = link(dir)
    expect(await l.send({ type: 'status' }, 10_000)).toMatchObject({ ok: false, failure: { message: 'the agent stopped while handling the request' } })
  })
})

describe('up and down', () => {
  it('reports changes only, and the dev hint when there is nothing to start', async () => {
    const { link: l, spawn, log } = link(dir)
    const states: string[] = []
    l.onState(s => states.push(s))
    const down = await l.send({ type: 'status' }, 1_000)
    expect(down).toEqual({ ok: false, failure: { code: 'agent_unavailable', message: 'the agent is not running; start it once from a terminal: locket window', hints: ['locket window'] } })
    await l.send({ type: 'status' }, 1_000)
    expect(states).toEqual(['down'])
    expect(spawn).not.toHaveBeenCalled()
    expect(log.types()).toContain('agent_start_refused')
    await listen(pathsFor(dir).socket, (_req, conn) => reply(conn, { type: 'status' }))
    await l.send({ type: 'status' }, 1_000)
    await l.send({ type: 'status' }, 1_000)
    expect(states).toEqual(['down', 'up'])
    expect(l.startsAttempted).toBe(0)
  })

  it('release builds outside a bundle do not start anything and say so', async () => {
    const { link: l, spawn } = link(dir, { build: 'release' })
    expect(await l.send({ type: 'status' }, 1_000)).toEqual({ ok: false, failure: { code: 'agent_unavailable', message: 'the agent is not running and this app cannot start it', hints: ['locket doctor'] } })
    expect(spawn).not.toHaveBeenCalled()
  })
})

/** `<dir>/repo` laid out as a development checkout, with Playwright's Electron executable. */
function devRepo(): { repo: string; exe: string; entry: string; ts: string; loader: string } {
  const repo = path.join(dir, 'repo')
  const exe = path.join(repo, 'node_modules', 'electron', 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron')
  const e = devEntries(repo)
  for (const f of [exe, e.js[0] as string, e.ts, e.loader, path.join(repo, 'elsewhere', 'main.js'), path.join(repo, 'evil-loader.mjs')]) {
    fs.mkdirSync(path.dirname(f), { recursive: true })
    fs.writeFileSync(f, '')
  }
  return { repo, exe, entry: e.js[0] as string, ts: e.ts, loader: e.loader }
}

describe('agent shutdown for a staged update', () => {
  it('waits for a real isolated agent to finish closing', async () => {
    const agent = await startAgent({ home: dir, helper: null })
    try {
      expect(await link(dir).link.stopForUpdate(3_000)).toBe(true)
      await agent.closed
      expect(fs.existsSync(pathsFor(dir).pidFile)).toBe(false)
      expect(fs.existsSync(pathsFor(dir).socket)).toBe(false)
    } finally {
      await agent.close()
    }
  })

  it('requires a valid acknowledgement, a closed socket and a retired pid before allowing relaunch', async () => {
    const paths = pathsFor(dir)
    const { link: l } = link(dir)
    let mode: 'reject' | 'ack' | 'stop' = 'reject'
    const server = await listen(paths.socket, (req, conn) => {
      if (req['type'] !== 'shutdown') { reply(conn, { type: 'status' }); return }
      reply(conn, mode === 'reject' ? { type: 'error', code: 'denied' } : { type: 'ok' })
      if (mode === 'stop') server.close()
    })
    expect(await l.stopForUpdate(500)).toBe(false)
    expect(await l.send({ type: 'status' })).toMatchObject({ ok: true })
    mode = 'ack'
    expect(await l.stopForUpdate(100)).toBe(false)
    mode = 'stop'
    fs.writeFileSync(paths.pidFile, String(process.pid))
    expect(await l.stopForUpdate(100)).toBe(false)
    fs.unlinkSync(paths.pidFile)
    expect(await l.stopForUpdate(500)).toBe(true)
    expect(await l.send({ type: 'status' })).toMatchObject({ ok: false })
  })

  it('keeps checking when the closing agent drops a connection before it is verified', async () => {
    const paths = pathsFor(dir)
    // As the release authenticator: the connection counts only once the agent has sent its first byte.
    const authenticate = (socket: net.Socket): Promise<void> => new Promise((resolve, reject) => {
      const check = (): void => {
        if (socket.read(1) !== null) { socket.off('readable', check); resolve() } else if (socket.readableEnded) reject(new Error('refused'))
      }
      socket.on('readable', check)
      socket.once('close', () => reject(new Error('refused')))
    })
    let connections = 0
    const server = net.createServer(conn => {
      conn.on('error', () => undefined)
      if (++connections > 1) { conn.destroy(); server.close(); return }
      conn.write(' ')
      conn.once('data', () => reply(conn, { type: 'ok' }))
    })
    servers.push(server)
    await new Promise<void>(r => server.listen(paths.socket, r))
    expect(await link(dir, { authenticate }).link.stopForUpdate(2_000)).toBe(true)
    expect(connections).toBe(2)
  })

  it('stops an agent already starting and suppresses subsequent poll-driven starts', async () => {
    const r = devRepo()
    const paths = pathsFor(dir)
    const { link: l, state, spawn } = link(dir, { execPath: r.exe, timing: { retryMs: 10 } })
    state.state = { lastProjectId: null, agentCommand: [process.execPath, r.entry] }
    const spawned = Promise.withResolvers<void>()
    spawn.mockImplementation(() => { spawned.resolve(); return 4242 })
    const poll = l.send({ type: 'status' })
    await spawned.promise
    const stopping = l.stopForUpdate(2_000)
    const requests: unknown[] = []
    const server = await listen(paths.socket, (req, conn) => {
      requests.push(req['type'])
      reply(conn, { type: 'ok' })
      server.close()
    })
    expect(await stopping).toBe(true)
    expect(await poll).toMatchObject({ ok: false })
    expect(requests).toEqual(['shutdown'])
    expect(await l.send({ type: 'status' })).toMatchObject({ ok: false })
    expect(spawn).toHaveBeenCalledOnce()
  })

  it('does not interpret an unprobeable socket as proof that the agent is absent', async () => {
    const { link: l } = link(dir + '/' + 'x'.repeat(110))
    expect(await l.stopForUpdate(100)).toBe(false)
  })
})

describe('starting the agent', () => {
  it('runs the saved dev command through the spawner, with the allow-listed environment, then sends again', async () => {
    vi.stubEnv('NODE_OPTIONS', '--no-warnings')
    vi.stubEnv('DYLD_TEST_MARKER', '1')
    vi.stubEnv('SECRET_IN_HOST_ENV', 'do-not-pass')
    vi.stubEnv('LOCKET_HELPER', 'none')
    const r = devRepo()
    const socket = pathsFor(dir).socket
    const { link: l, state, spawn, log } = link(dir, { execPath: r.exe, timing: { startWindowMs: 2_000, retryMs: 20 } })
    state.state = { lastProjectId: null, agentCommand: [process.execPath, r.entry] }
    spawn.mockImplementation(() => {
      void listen(socket, (req, conn) => reply(conn, { type: 'status', echo: req['type'] }))
      return 4242
    })
    const res = await l.send({ type: 'status' }, 2_000)
    expect(res).toEqual({ ok: true, response: { type: 'status', echo: 'status' } })
    expect(spawn).toHaveBeenCalledTimes(1)
    const [argv, env, logPath] = spawn.mock.calls[0] as [string[], Record<string, string>, string]
    expect(argv).toEqual([process.execPath, r.entry])
    expect(logPath).toBe(pathsFor(dir).agentLog)
    expect(env['LOCKET_HOME']).toBe(dir)
    expect(env['LOCKET_AGENT_ORIGIN']).toBe('gui')
    expect(env['LOCKET_HELPER']).toBe('none')
    expect(Object.keys(env).filter(k => !/^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|LANG|LC_[A-Z_]+|LOCKET_HOME|LOCKET_AGENT_ORIGIN|LOCKET_HELPER)$/.test(k))).toEqual([])
    expect(log.lines.find(x => x.includes('agent_started'))).toContain('"argc":2')
    expect(l.startsAttempted).toBe(1)
  })

  it('{start: false} (shutdown, session end) never starts an agent, even when it could', async () => {
    const r = devRepo()
    const { link: l, state, spawn } = link(dir, { execPath: r.exe, timing: { startWindowMs: 150, retryMs: 20 } })
    state.state = { lastProjectId: null, agentCommand: [process.execPath, r.entry] }
    spawn.mockImplementation(() => 4242)
    const res = await l.send({ type: 'shutdown' }, 1_000, { start: false })
    expect(res.ok).toBe(false)
    expect(spawn).not.toHaveBeenCalled()
    expect(l.startsAttempted).toBe(0)
  })

  it('one start at a time, at most one per 10 s, and "did not start" with the log hint', async () => {
    const r = devRepo()
    const { link: l, state, spawn } = link(dir, { execPath: r.exe, timing: { startWindowMs: 150, retryMs: 20 } })
    state.state = { lastProjectId: null, agentCommand: [process.execPath, r.entry] }
    spawn.mockImplementation(() => 4242)
    const [a, b] = await Promise.all([l.send({ type: 'status' }, 1_000), l.send({ type: 'list' }, 1_000)])
    expect(spawn).toHaveBeenCalledTimes(1)
    const didNotStart = { ok: false, failure: { code: 'agent_unavailable', message: 'the agent did not start', hints: [`tail -n 40 '${pathsFor(dir).agentLog}'`, 'locket doctor'] } }
    expect(a).toEqual(didNotStart)
    expect(b).toEqual(didNotStart)
    await l.send({ type: 'status' }, 1_000)
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('spawnDetached: its own session, cwd /, exactly the given environment, output appended to the 0600 log', async () => {
    const logPath = path.join(dir, 'agent.log')
    const pid = spawnDetached(['/bin/sh', '-c', 'echo "cwd=$(pwd) pgid=$(ps -o pgid= -p $$ | tr -d " ") pid=$$ marker=$MARKER other=${OTHER:-none}"'], { MARKER: 'm', PATH: '/usr/bin:/bin' }, logPath)
    expect(pid).toBeGreaterThan(0)
    for (let i = 0; i < 100 && !fs.readFileSync(logPath, 'utf8').includes('marker'); i++) await new Promise(res => setTimeout(res, 20))
    const out = fs.readFileSync(logPath, 'utf8')
    expect(out).toContain('cwd=/ ')
    expect(out).toContain(`pgid=${pid} pid=${pid}`)
    expect(out).toContain('marker=m other=none')
    expect(fs.statSync(logPath).mode & 0o777).toBe(0o600)
    expect(spawnDetached([], {}, logPath)).toBeNull()
  })
})

describe('the start rules', () => {
  it('derives the repository only from its installed Electron', () => {
    expect(devRepoOf('/r/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')).toBe('/r')
    expect(devRepoOf('/r/.tmp-dist/electron-dev/Locket Dev.app/Contents/MacOS/Electron')).toBeNull()
    for (const p of ['/Applications/Locket.app/Contents/MacOS/Locket', '/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron',
      'r/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', '/r/native/window/bin/Locket.app/Contents/MacOS/Locket']) {
      expect(devRepoOf(p), p).toBeNull()
    }
  })

  it('refuses everything test.sh refuses and accepts the two dev forms', () => {
    const r = devRepo()
    const e = devEntries(r.repo)
    const node = process.execPath
    const refused: string[][] = [
      [node, path.join(r.repo, 'elsewhere', 'main.js')],
      [node, r.entry, 'extra'],
      [node, '--no-warnings', r.entry],
      [node, '--import', path.join(r.repo, 'evil-loader.mjs'), r.ts],
      [node, '--require', r.loader, r.ts],
      [node, '--import', r.loader, r.entry],
      ['/bin/sh', r.entry],
      ['relative/node', r.entry],
      [node, path.relative(process.cwd(), r.entry)],
      [r.entry, r.entry],
      [],
    ]
    for (const c of refused) expect(decideDev(c, e).kind, JSON.stringify(c)).toBe('refuse')
    expect(decideDev([node, r.entry], null)).toEqual({ kind: 'refuse', why: 'this window is not inside a Locket installation' })
    expect(decideDev([node, r.entry], e)).toEqual({ kind: 'run', argv: [node, fs.realpathSync(r.entry)] })
    expect(decideDev([node, '--import', pathToFileURL(r.loader).href, r.ts], e)).toEqual({ kind: 'run', argv: [node, '--import', r.loader, r.ts] })
    expect(decideDev([node, '--import', r.loader, r.ts], e).kind).toBe('run')
    fs.symlinkSync(r.entry, path.join(dir, 'link.js'))
    expect(decideDev([node, path.join(dir, 'link.js')], e)).toEqual({ kind: 'run', argv: [node, r.entry] })
    expect(decide('test', r.exe, [node, r.entry]).kind).toBe('run')
    expect(decide('dev', r.exe, undefined).kind).toBe('refuse')
    expect(decide('test', '/nonexistent', [node, r.entry]).kind).toBe('refuse')
  })

  it('release: only the verified helper can launch the bundled agent', () => {
    const bundle = path.join(dir, 'Locket.app')
    const exe = path.join(bundle, 'Contents', 'MacOS', 'Locket')
    const node = path.join(bundle, 'Contents', 'Helpers', 'node')
    const entry = path.join(bundle, 'Contents', 'Resources', 'cli', 'dist', 'agent', 'main.js')
    for (const f of [exe, node, entry]) {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, '')
    }
    expect(decideRelease(exe)).toEqual({ kind: 'refuse', why: 'the bundle has no agent to start' })
    fs.chmodSync(node, 0o755)
    const helper = path.join(bundle, 'Contents', 'Helpers', 'locket-helper')
    fs.writeFileSync(helper, '', { mode: 0o755 })
    expect(decide('release', exe, ['/usr/bin/evil']).kind).toBe('refuse')
    expect(decideRelease(exe, 'ABCDE12345', () => false).kind).toBe('refuse')
    expect(decideRelease(exe, 'ABCDE12345', () => true)).toEqual({ kind: 'run', argv: [helper, 'launch-agent'] })
    expect(decideRelease(path.join(dir, 'Other.app', 'Contents', 'MacOS', 'Locket')).kind).toBe('refuse')
    expect(decideRelease(null).kind).toBe('refuse')
    const r = devRepo()
    expect(decide('release', r.exe, [process.execPath, r.entry]).kind).toBe('refuse')
  })

  it('loader paths: absolute or file: URLs only', () => {
    expect(loaderPath('/a/b.mjs')).toBe('/a/b.mjs')
    expect(loaderPath('file:///a/b%20c.mjs')).toBe('/a/b c.mjs')
    expect(loaderPath('file://localhost/a/b.mjs')).toBe('/a/b.mjs')
    for (const s of ['file://evil/a.mjs', 'a/b.mjs', 'data:text/javascript,1', 'file:///a%2Fb']) expect(loaderPath(s), s).toBeNull()
  })

  it('agentEnvironment: helperEnv plus the agent\'s variables, LOCKET_HELPER only when none', () => {
    vi.stubEnv('NODE_OPTIONS', '--inspect')
    vi.stubEnv('LOCKET_HELPER', '/evil/helper')
    const env = agentEnvironment('/h')
    expect(env['NODE_OPTIONS']).toBeUndefined()
    expect(env['LOCKET_HELPER']).toBeUndefined()
    expect(env).toMatchObject({ LOCKET_HOME: '/h', LOCKET_AGENT_ORIGIN: 'gui' })
    expect(agentEnvironment('/h', { LOCKET_HELPER: 'none' })['LOCKET_HELPER']).toBe('none')
  })
})
