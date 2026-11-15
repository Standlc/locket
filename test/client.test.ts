/**
 * The client (ARCHITECTURE §13, protocol.ts transport): one JSON line each way, auto-start with an allow-listed
 * environment, the 120 s deadline, and how a protocol-2 client meets an agent of another version on the same socket:
 * an older one is stopped with the shutdown of ITS protocol, then this version's agent starts and the request is sent
 * again once; a newer one is left running. Neither ever hangs or touches the vault file (also shown against the real
 * 0.3.0 agent of the v1 reference tree when LOAD_SECRETS_BASELINE names it).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { AgentClient, DEFAULT_TIMEOUT_MS, agentEnv, agentProtocolOf, currentCaller, guiSession, tmuxSessionSsh } from '../src/agent/client.js'
import { startAgent } from '../src/agent/server.js'
import type { AgentHandle } from '../src/agent/server.js'
import { cliContext } from '../src/cli/context.js'
import { SCRYPT_TEST } from '../src/crypto/index.js'
import { pathsFor } from '../src/paths.js'
import { PROTOCOL_VERSION } from '../src/protocol.js'
import type { Request, Response } from '../src/protocol.js'
import { shellJoin } from '../src/resolve.js'
import { DEFAULT_SETTINGS, NESTED_MARKER, SecretsError } from '../src/types.js'
import type { CallerContext } from '../src/types.js'

let home: string
let handles: AgentHandle[]
let fakes: Fake[]

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  handles = []
  fakes = []
})

afterEach(async () => {
  for (const h of handles) await h.close()
  for (const f of fakes) await f.close()
  await killLeftoverAgent(home)
  await fs.rm(home, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// helpers

const STATUS: Response = {
  type: 'status', version: PROTOCOL_VERSION, vaultExists: false, vaultFormat: null, unlocked: false, grants: [], tokens: [], pid: 1,
  settings: { ...DEFAULT_SETTINGS }, protectors: [], helper: null, watch: 'unavailable', startedFrom: 'unknown', peerIdentity: 'none',
}
/** What a 0.3 agent (protocol 1) answers a protocol-2 request: "protocol v<the request's> != v<its own>". */
const MISMATCH: Response = { type: 'error', code: 'invalid_request', message: 'protocol v2 != v1' }
const caller: CallerContext = { pid: 7, cwd: '/work/app', repo: null, command: ['npm', 'start'], tty: true, gui: true, client: 'cli' }
const statusReq: Request = { type: 'status', v: PROTOCOL_VERSION }

type Handler = (req: Request, socket: net.Socket, fake: Fake) => void | Promise<void>

interface Fake {
  received: Request[]
  listen(): Promise<void>
  close(): Promise<void>
}

/** A newline-JSON Unix-socket server with a scripted handler. Connections that send no line are ignored. */
function fakeServer(socketPath: string, handler: Handler): Fake {
  const received: Request[] = []
  let server: net.Server | null = null
  const sockets = new Set<net.Socket>()
  const fake: Fake = {
    received,
    async listen() {
      const s = net.createServer(socket => {
        sockets.add(socket)
        socket.on('close', () => sockets.delete(socket))
        socket.on('error', () => undefined)
        socket.setEncoding('utf8')
        let buffered = ''
        socket.on('data', (chunk: string) => {
          buffered += chunk
          const i = buffered.indexOf('\n')
          if (i < 0) return
          const line = buffered.slice(0, i)
          buffered = ''
          const req = JSON.parse(line) as Request
          received.push(req)
          void handler(req, socket, fake)
        })
      })
      server = s
      await new Promise<void>((resolve, reject) => {
        s.once('error', reject)
        s.listen(socketPath, () => resolve())
      })
    },
    async close() {
      const s = server
      if (s === null) return
      server = null
      for (const sock of sockets) sock.destroy()
      await new Promise<void>(resolve => s.close(() => resolve()))   // node unlinks the socket path
    },
  }
  fakes.push(fake)
  return fake
}

const reply = (socket: net.Socket, res: Response): void => { socket.end(JSON.stringify(res) + '\n') }

async function failure(p: Promise<unknown>): Promise<SecretsError> {
  try { await p } catch (e) { return e as SecretsError }
  throw new Error('expected rejection')
}

const exists = (p: string) => fs.lstat(p).then(() => true, () => false)
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

async function waitFor(cond: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (await cond()) return
    await sleep(25)
  }
  throw new Error(`timed out waiting for ${what}`)
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
}

/** Safety net for the auto-start test: never leave a real agent running. */
async function killLeftoverAgent(h: string): Promise<void> {
  const text = await fs.readFile(pathsFor(h).pidFile, 'utf8').catch(() => null)
  if (text === null) return
  const pid = Number.parseInt(text.trim(), 10)
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !alive(pid)) return
  try { process.kill(pid, 'SIGTERM') } catch { /* gone */ }
  await waitFor(() => !alive(pid), 3000, 'leftover agent to exit').catch(() => { try { process.kill(pid, 'SIGKILL') } catch { /* gone */ } })
}

async function realAgent(): Promise<AgentHandle> {
  const h = await startAgent({ home, scrypt: SCRYPT_TEST, idleMs: 60 * 60 * 1000 })
  handles.push(h)
  return h
}

// ---------------------------------------------------------------------------

describe('AgentClient against a fake server', () => {
  it('writes exactly one JSON line with v and resolves on the first newline, even in pieces and without EOF', async () => {
    const text = JSON.stringify(STATUS) + '\n'
    const fake = fakeServer(pathsFor(home).socket, (_req, socket) => {
      socket.write(text.slice(0, 10))
      setTimeout(() => { socket.write(text.slice(10) + '{"type":"garbage"}\n') }, 20)   // never ends the connection
    })
    await fake.listen()
    const client = await AgentClient.connect({ home, autoStart: false })
    expect(client.home).toBe(home)
    const res = await client.request(statusReq)
    expect(res).toEqual(STATUS)
    expect(fake.received).toEqual([{ type: 'status', v: 2 }])
    // a second request opens its own connection
    const again = await client.request({ type: 'list', v: PROTOCOL_VERSION, caller })
    expect(again).toEqual(STATUS)
    expect(fake.received).toHaveLength(2)
    expect(fake.received[1]).toMatchObject({ type: 'list', v: 2, caller })
  })

  it('times out when the agent never answers', async () => {
    const fake = fakeServer(pathsFor(home).socket, () => undefined)
    await fake.listen()
    const client = await AgentClient.connect({ home, autoStart: false, timeoutMs: 300 })
    const t0 = Date.now()
    const e = await failure(client.request(statusReq))
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(e).toBeInstanceOf(SecretsError)
    expect(e.code).toBe('agent_unavailable')
    expect(e.message).toMatch(/^the agent did not answer within \d+ s$/)
    expect(e.hints).toEqual([`tail -n 40 ${shellJoin([pathsFor(home).agentLog])}`, 'secrets doctor'])
  })

  it('a connection closed before a response line → agent_unavailable with the pinned text, socket left alone', async () => {
    const fake = fakeServer(pathsFor(home).socket, (_req, socket) => { socket.end() })
    await fake.listen()
    const client = await AgentClient.connect({ home, autoStart: false })
    const e = await failure(client.request(statusReq))
    expect(e.code).toBe('agent_unavailable')
    expect(e.message).toBe('the agent stopped while handling the request')
    expect(e.hints).toEqual([`tail -n 40 ${shellJoin([pathsFor(home).agentLog])}`, 'secrets doctor'])
    expect(await exists(pathsFor(home).socket)).toBe(true)
  })

  it('an unparseable response line → internal', async () => {
    const fake = fakeServer(pathsFor(home).socket, (_req, socket) => { socket.end('not json\n') })
    await fake.listen()
    const client = await AgentClient.connect({ home, autoStart: false })
    const e = await failure(client.request(statusReq))
    expect(e.code).toBe('internal')
    expect(e.message).toBe('unreadable response from the agent')
  })

  it('an older agent: stopped with the shutdown of ITS protocol (v1), the socket vanishes, this agent auto-starts, the request is sent again once', async () => {
    const p = pathsFor(home)
    // The 0.3 agent: it answers any request of another version with a mismatch and acts on nothing; only a v1
    // shutdown stops it (a v2 one is a mismatch like the rest).
    const old = fakeServer(p.socket, (req, socket, f) => {
      if ((req as { v?: unknown }).v !== 1) { reply(socket, MISMATCH); return }
      if (req.type === 'shutdown') {
        reply(socket, { type: 'ok' })
        setTimeout(() => { void f.close() }, 30)   // the old agent goes away, unlinking its socket
        return
      }
      reply(socket, { type: 'error', code: 'internal', message: 'unexpected' })
    })
    await old.listen()
    const fresh = fakeServer(p.socket, (_req, socket) => reply(socket, STATUS))
    const starts: string[] = []
    const client = await AgentClient.connect({
      home,
      startAgent: async h => {
        starts.push(h)
        await sleep(120)   // the client must keep retrying meanwhile
        await fresh.listen()
      },
    })
    expect(await client.request(statusReq)).toEqual(STATUS)
    expect(old.received).toEqual([{ type: 'status', v: 2 }, { type: 'shutdown', v: 1 }])
    expect(fresh.received).toEqual([{ type: 'status', v: 2 }])
    expect(starts).toEqual([home])
  })

  it('a shutdown meeting an older agent stops it with its own shutdown and starts nothing', async () => {
    const p = pathsFor(home)
    const old = fakeServer(p.socket, (req, socket, f) => {
      if ((req as { v?: unknown }).v !== 1) { reply(socket, MISMATCH); return }
      reply(socket, { type: 'ok' })
      setTimeout(() => { void f.close() }, 30)
    })
    await old.listen()
    const starts: string[] = []
    const client = await AgentClient.connect({ home, startAgent: h => { starts.push(h) } })
    expect(await client.request({ type: 'shutdown', v: PROTOCOL_VERSION })).toEqual({ type: 'ok' })
    expect(old.received).toEqual([{ type: 'shutdown', v: 2 }, { type: 'shutdown', v: 1 }])
    expect(starts).toEqual([])
    expect(await exists(p.socket)).toBe(false)
  })

  it('an older agent that does not stop: bounded (about 3 s), its mismatch comes back, nothing hangs', async () => {
    const p = pathsFor(home)
    const stubborn = fakeServer(p.socket, (_req, socket) => reply(socket, MISMATCH))
    await stubborn.listen()
    const starts: string[] = []
    const client = await AgentClient.connect({ home, startAgent: h => { starts.push(h) } })
    const t0 = Date.now()
    expect(await client.request(statusReq)).toEqual(MISMATCH)
    expect(Date.now() - t0).toBeLessThan(6000)
    expect(stubborn.received).toEqual([{ type: 'status', v: 2 }, { type: 'shutdown', v: 1 }, { type: 'status', v: 2 }])
    expect(starts).toEqual([])
  }, 10_000)

  it('a newer agent (or an unreadable version) is left running: agent_unavailable naming both versions, no shutdown sent', async () => {
    const p = pathsFor(home)
    const newer = fakeServer(p.socket, (_req, socket) => reply(socket, { type: 'error', code: 'invalid_request', message: 'protocol v2 != v3' }))
    await newer.listen()
    const client = await AgentClient.connect({ home, startAgent: () => undefined })
    const r = await client.request(statusReq)
    expect(r).toEqual({
      type: 'error', code: 'agent_unavailable',
      message: 'the running agent speaks protocol 3, newer than this secrets (protocol 2); it was left running',
      hints: ['secrets --version  # use the newest load-secrets, or stop that agent with it: secrets agent stop'],
    })
    expect(newer.received).toEqual([{ type: 'status', v: 2 }])
    expect(await AgentClient.isRunning(home)).toBe(true)   // an agent answers, in another protocol
    await newer.close()
    const odd = fakeServer(p.socket, (_req, socket) => reply(socket, { type: 'error', code: 'invalid_request', message: 'protocol vX != v?' }))
    await odd.listen()
    const r2 = await (await AgentClient.connect({ home, startAgent: () => undefined })).request(statusReq)
    expect(r2).toMatchObject({ type: 'error', code: 'agent_unavailable' })
    expect(odd.received.map(x => x.type)).toEqual(['status'])
  })

  it('agentProtocolOf reads the agent\'s version from its mismatch answer', () => {
    expect(agentProtocolOf(MISMATCH)).toBe(1)
    expect(agentProtocolOf({ type: 'error', code: 'invalid_request', message: 'protocol v2 != v3' })).toBe(3)
    expect(agentProtocolOf({ type: 'error', code: 'invalid_request', message: 'protocol v2 != v1 and more' })).toBeNull()
    expect(agentProtocolOf(STATUS)).toBeNull()
  })

  it('an agent answering "shutting down" did nothing: wait for it to go, auto-start, send it again once (final review #8)', async () => {
    const p = pathsFor(home)
    const SHUTTING: Response = { type: 'error', code: 'agent_unavailable', message: 'the agent is shutting down' }
    let first = true
    const fake = fakeServer(p.socket, (_req, socket, f) => {
      if (first) {
        first = false
        reply(socket, SHUTTING)
        setTimeout(() => { void f.close() }, 60)   // the closing agent goes away, unlinking its socket
        return
      }
      reply(socket, STATUS)
    })
    await fake.listen()
    const starts: string[] = []
    const client = await AgentClient.connect({ home, startAgent: async h => { starts.push(h); await fake.listen() } })
    const authed: Request = { type: 'run', v: PROTOCOL_VERSION, caller, auth: { passphrase: 'pw' } }
    expect(await client.request(authed)).toEqual(STATUS)
    expect(fake.received.map(r => r.type)).toEqual(['run', 'run'])
    expect(starts).toEqual([home])
    // Without auto-start it is returned as is.
    first = true
    const noStart = await AgentClient.connect({ home, autoStart: false })
    expect(await noStart.request(statusReq)).toEqual(SHUTTING)
  })

  it('protocol mismatch is returned as is for a request carrying auth, and when autoStart is off', async () => {
    const p = pathsFor(home)
    const fake = fakeServer(p.socket, (_req, socket) => reply(socket, MISMATCH))
    await fake.listen()
    const starts: string[] = []
    const client = await AgentClient.connect({ home, startAgent: h => { starts.push(h) } })
    const authed: Request = { type: 'run', v: PROTOCOL_VERSION, caller, auth: { passphrase: 'pw' } }
    expect(await client.request(authed)).toEqual(MISMATCH)
    expect(fake.received.map(r => r.type)).toEqual(['run'])
    expect(starts).toEqual([])

    const noStart = await AgentClient.connect({ home, autoStart: false })
    expect(await noStart.request(statusReq)).toEqual(MISMATCH)
    expect(fake.received.map(r => r.type)).toEqual(['run', 'status'])
  })

  it('auto-start: nothing listening → start once, retry every 50 ms until the socket answers', async () => {
    const p = pathsFor(home)
    const fake = fakeServer(p.socket, (_req, socket) => reply(socket, STATUS))
    const starts: number[] = []
    const client = await AgentClient.connect({
      home,
      startAgent: () => { starts.push(Date.now()); setTimeout(() => { void fake.listen() }, 150) },
    })
    expect(starts).toHaveLength(1)
    expect(await client.request(statusReq)).toEqual(STATUS)
    expect(starts).toHaveLength(1)   // a reachable agent is never restarted
  })

  it('autoStart off and nothing listening → agent_unavailable "the agent is not running"; a stale file is never unlinked', async () => {
    const p = pathsFor(home)
    const e = await failure(AgentClient.connect({ home, autoStart: false }))
    expect(e.code).toBe('agent_unavailable')
    expect(e.message).toBe('the agent is not running')
    expect(e.hints).toEqual(['secrets agent status', 'secrets doctor'])

    await fs.writeFile(p.socket, '')   // a regular file where the socket should be
    const e2 = await failure(AgentClient.connect({ home, autoStart: false }))
    expect(e2.code).toBe('agent_unavailable')
    expect(await exists(p.socket)).toBe(true)
    expect(await AgentClient.isRunning(home)).toBe(false)
  })

  it('auto-start that never produces a socket → "could not start the agent" after about 3 s', async () => {
    const t0 = Date.now()
    const e = await failure(AgentClient.connect({ home, startAgent: () => undefined }))
    const elapsed = Date.now() - t0
    expect(e.code).toBe('agent_unavailable')
    expect(e.message).toBe('could not start the agent')
    expect(e.hints).toEqual([`tail -n 40 ${shellJoin([pathsFor(home).agentLog])}`, 'secrets doctor'])
    expect(elapsed).toBeGreaterThanOrEqual(2900)
    expect(elapsed).toBeLessThan(6000)
  }, 10_000)

  it('a starter that throws → "could not start the agent" immediately', async () => {
    const e = await failure(AgentClient.connect({ home, startAgent: () => { throw new Error('nope') } }))
    expect(e.code).toBe('agent_unavailable')
    expect(e.message).toBe('could not start the agent')
  })
})

describe('AgentClient against the real agent', () => {
  it('connect({autoStart:false}) and status; isRunning is true', async () => {
    await realAgent()
    const client = await AgentClient.connect({ home, autoStart: false })
    const res = await client.request(statusReq)
    expect(res).toMatchObject({ type: 'status', version: PROTOCOL_VERSION, vaultExists: false, vaultFormat: null, unlocked: false, pid: process.pid, tokens: [] })
    expect(await AgentClient.isRunning(home)).toBe(true)
  })

  it('cliContext: home from LOAD_SECRETS_HOME, caller, client, status() cached', async () => {
    await realAgent()
    const saved = process.env['LOAD_SECRETS_HOME']
    process.env['LOAD_SECRETS_HOME'] = home
    try {
      const ctx = await cliContext(['npm', 'start'])
      expect(ctx.home).toBe(home)
      expect(ctx.client.home).toBe(home)
      expect(ctx.caller.command).toEqual(['npm', 'start'])
      expect(ctx.caller.pid).toBe(process.pid)
      expect(ctx.caller.cwd).toBe(await fs.realpath(process.cwd()))
      expect(ctx.caller.client).toBe('cli')
      const a = ctx.status()
      const b = ctx.status()
      expect(b).toBe(a)
      const s = await a
      expect(s.type).toBe('status')
      expect(s.settings.clipboard_clear_seconds).toBe(30)
      expect(await ctx.status()).toBe(s)
    } finally {
      if (saved === undefined) delete process.env['LOAD_SECRETS_HOME']
      else process.env['LOAD_SECRETS_HOME'] = saved
    }
  })

  it('auto-start spawns the real agent via tsx, status answers, shutdown stops it and nothing is left running', async () => {
    const p = pathsFor(home)
    const client = await AgentClient.connect({ home })
    const res = await client.request(statusReq)
    expect(res.type).toBe('status')
    const pid = Number.parseInt((await fs.readFile(p.pidFile, 'utf8')).trim(), 10)
    expect(Number.isInteger(pid) && pid > 0).toBe(true)
    expect(pid).not.toBe(process.pid)
    expect((res as Extract<Response, { type: 'status' }>).pid).toBe(pid)
    expect(alive(pid)).toBe(true)
    expect((await fs.stat(p.socket)).mode & 0o777).toBe(0o600)

    expect(await client.request({ type: 'shutdown', v: PROTOCOL_VERSION })).toEqual({ type: 'ok' })
    await waitFor(async () => !(await exists(p.socket)), 5000, 'the socket to vanish')
    await waitFor(() => !alive(pid), 5000, 'the agent process to exit')
    expect(await exists(p.pidFile)).toBe(false)
    const log = await fs.readFile(p.agentLog, 'utf8')
    expect(log).toContain('status status')
    expect(log).toContain('shutdown ok')
    expect(await AgentClient.isRunning(home)).toBe(false)
  }, 15_000)

  it('the auto-started agent gets an allow-listed environment: a planted secret and NESTED_MARKER never reach it', async () => {
    // R-1 / S-5: a CLI typed inside `secrets run -- zsh` holds injected plaintext values in its environment.
    const canaryName = `LS_CANARY_${randomBytes(4).toString('hex').toUpperCase()}`
    const canaryValue = `planted-${randomBytes(8).toString('hex')}`
    const planted: Record<string, string> = { [canaryName]: canaryValue, [NESTED_MARKER]: 'dev', NODE_OPTIONS: '--no-warnings' }
    const saved = Object.fromEntries(Object.keys(planted).map(k => [k, process.env[k]]))
    Object.assign(process.env, planted)
    let pid: number
    try {
      const client = await AgentClient.connect({ home })
      expect((await client.request(statusReq)).type).toBe('status')
      pid = Number.parseInt((await fs.readFile(pathsFor(home).pidFile, 'utf8')).trim(), 10)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
    expect(Number.isInteger(pid) && pid > 0 && pid !== process.pid).toBe(true)
    // `ps -E` prints the command line followed by the environment the process was started with.
    const environ = execFileSync('/bin/ps', ['-E', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' })
    expect(environ).toContain(` LOAD_SECRETS_HOME=${home}`)
    expect(environ).toContain(' PATH=')
    // test/setup.ts sets LOAD_SECRETS_HELPER=none: it must reach the agent, or a real Touch ID panel could appear
    expect(process.env['LOAD_SECRETS_HELPER']).toBe('none')
    expect(environ).toContain(' LOAD_SECRETS_HELPER=none')
    expect(environ).not.toContain(canaryName)
    expect(environ).not.toContain(canaryValue)
    expect(environ).not.toContain(`${NESTED_MARKER}=`)
    expect(environ).not.toContain(' NODE_OPTIONS=')
    expect(environ).not.toContain(' VITEST')   // nothing from the test runner's own environment either
    await AgentClient.connect({ home, autoStart: false }).then(c => c.request({ type: 'shutdown', v: PROTOCOL_VERSION }))
    await waitFor(() => !alive(pid), 5000, 'the agent process to exit')
  }, 15_000)
})

const BASELINE = process.env['LOAD_SECRETS_BASELINE'] ?? ''
const haveBaseline = BASELINE !== '' && await fs.stat(path.join(BASELINE, 'dist', 'agent', 'main.js')).then(() => true, () => false)

describe('a v2 client meets the real 0.3.0 agent on the same socket (LOAD_SECRETS_BASELINE)', () => {
  it.skipIf(!haveBaseline)('the 0.3 agent is stopped by its own shutdown, this agent starts, the format-1 vault is left byte for byte', async () => {
    const p = pathsFor(home)
    const fixture = JSON.parse(await fs.readFile(new URL('./fixtures/v1/walkthrough.json', import.meta.url), 'utf8')) as { vault: unknown }
    await fs.writeFile(p.vault, JSON.stringify(fixture.vault, null, 2), { mode: 0o600 })
    const before = await fs.readFile(p.vault)
    // BASELINE has no node_modules: its bare imports (zod, picomatch) resolve from this repository's.
    const hooks = path.join(home, 'resolve-hooks.mjs')
    await fs.writeFile(hooks, `
let fallback
export async function initialize(data) { fallback = data.fallback }
export async function resolve(specifier, context, next) {
  try { return await next(specifier, context) } catch (e) {
    if (e?.code !== 'ERR_MODULE_NOT_FOUND' || /^(?:[./]|node:|file:)/.test(specifier)) throw e
    return next(specifier, { ...context, parentURL: fallback })
  }
}`)
    const loader = path.join(home, 'loader.mjs')
    await fs.writeFile(loader, `import { register } from 'node:module'\nregister(${JSON.stringify(pathToFileURL(hooks).href)}, import.meta.url, { data: { fallback: ${JSON.stringify(pathToFileURL(path.resolve('package.json')).href)} } })\n`)
    const oldAgent = spawn(process.execPath, ['--import', pathToFileURL(loader).href, path.join(BASELINE, 'dist', 'agent', 'main.js')], {
      cwd: '/', stdio: 'ignore', env: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: os.homedir(), LOAD_SECRETS_HOME: home, LOAD_SECRETS_HELPER: 'none' },
    })
    const oldPid = oldAgent.pid!
    try {
      await waitFor(() => exists(p.socket), 8000, 'the 0.3 agent socket')
      const client = await AgentClient.connect({ home })
      const res = await client.request(statusReq)
      expect(res).toMatchObject({ type: 'status', version: 2, vaultExists: true, vaultFormat: 1 })
      await waitFor(() => !alive(oldPid), 5000, 'the 0.3 agent to exit')
      const newPid = Number.parseInt((await fs.readFile(p.pidFile, 'utf8')).trim(), 10)
      expect(newPid).not.toBe(oldPid)
      expect((res as Extract<Response, { type: 'status' }>).pid).toBe(newPid)
      expect((await fs.readFile(p.vault)).equals(before)).toBe(true)
      expect(await exists(p.backups)).toBe(false)
      // The new agent answers the format-1 vault as the contract says, and still changes nothing.
      const run = await client.request({ type: 'run', v: PROTOCOL_VERSION, caller })
      expect(run).toMatchObject({ type: 'error', code: 'needs_migration' })
      expect((await fs.readFile(p.vault)).equals(before)).toBe(true)
      expect(await client.request({ type: 'shutdown', v: PROTOCOL_VERSION })).toEqual({ type: 'ok' })
      await waitFor(() => !alive(newPid), 5000, 'the v2 agent to exit')
    } finally {
      if (alive(oldPid)) oldAgent.kill('SIGKILL')
    }
  }, 30_000)
})

describe('agentEnv: the auto-started agent\'s allow-list', () => {
  it('pins LOAD_SECRETS_HOME and passes LOAD_SECRETS_HELPER only as "none"', () => {
    expect(agentEnv('/h', { LOAD_SECRETS_HELPER: 'none' })).toMatchObject({ LOAD_SECRETS_HOME: '/h', LOAD_SECRETS_HELPER: 'none' })
    // any other value is dropped: the agent ignores it anyway, and a secret could be called LOAD_SECRETS_HELPER
    for (const v of ['/bin/sh', 'NONE', '', 'none ']) expect(agentEnv('/h', { LOAD_SECRETS_HELPER: v })).not.toHaveProperty('LOAD_SECRETS_HELPER')
    expect(agentEnv('/h', {})).not.toHaveProperty('LOAD_SECRETS_HELPER')
  })

  it('tells the agent which session started it: LOAD_SECRETS_AGENT_ORIGIN gui or ssh (review #8)', () => {
    const noTmux = () => { throw new Error('tmux must not be asked without TMUX') }
    expect(agentEnv('/h', {}, noTmux)['LOAD_SECRETS_AGENT_ORIGIN']).toBe('gui')
    expect(agentEnv('/h', { SSH_CONNECTION: '10.0.0.2 51022 10.0.0.1 22' }, noTmux)['LOAD_SECRETS_AGENT_ORIGIN']).toBe('ssh')
    expect(agentEnv('/h', { TMUX: '/tmp/t,1,0' }, () => 'SSH_CONNECTION=10.0.0.2 51022 10.0.0.1 22\n')['LOAD_SECRETS_AGENT_ORIGIN']).toBe('ssh')
    // only the value it computed: a planted LOAD_SECRETS_AGENT_ORIGIN never passes through
    expect(agentEnv('/h', { LOAD_SECRETS_AGENT_ORIGIN: 'ssh' }, noTmux)['LOAD_SECRETS_AGENT_ORIGIN']).toBe('gui')
  })

  it('the request timeout is 120 s, longer than the helper\'s 60 s Touch ID timeout', () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(120_000)
  })
})

describe('currentCaller', () => {
  it('gui is false when SSH_CONNECTION, SSH_TTY or SSH_CLIENT is set (even empty), true otherwise', async () => {
    expect(guiSession({})).toBe(true)
    expect(guiSession({ TERM_PROGRAM: 'Apple_Terminal' })).toBe(true)
    for (const name of ['SSH_CONNECTION', 'SSH_TTY', 'SSH_CLIENT']) {
      expect(guiSession({ [name]: '10.0.0.2 51022 10.0.0.1 22' })).toBe(false)
      expect(guiSession({ [name]: '' })).toBe(false)
    }
    const saved = Object.fromEntries(['SSH_CONNECTION', 'SSH_TTY', 'SSH_CLIENT'].map(k => [k, process.env[k]]))
    try {
      for (const k of Object.keys(saved)) delete process.env[k]
      expect((await currentCaller()).gui).toBe(true)
      process.env['SSH_TTY'] = '/dev/ttys004'
      expect((await currentCaller()).gui).toBe(false)
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  it('a tmux pane whose session was last attached over SSH counts as SSH, though its shell has no SSH_* (review #2)', () => {
    const tmux = (out: string | null) => () => out
    const pane = { TMUX: '/private/tmp/tmux-501/default,4242,0' }
    expect(guiSession(pane, tmux('SSH_CONNECTION=10.0.0.2 51022 10.0.0.1 22\n'))).toBe(false)
    expect(guiSession(pane, tmux('-SSH_CONNECTION\n')), 'a local attach since marks it removed').toBe(true)
    expect(guiSession(pane, tmux(null)), 'tmux cannot tell').toBe(true)
    expect(guiSession({ TMUX: '' }, () => { throw new Error('not asked') })).toBe(true)
    expect(guiSession({}, () => { throw new Error('not asked') })).toBe(true)
    expect(guiSession({ ...pane, SSH_TTY: '/dev/ttys003' }, () => { throw new Error('not asked') })).toBe(false)
  })

  it('the tmux probe runs `tmux show-environment SSH_CONNECTION` with the allow-listed environment and the pane\'s TMUX, once', async () => {
    const bin = path.join(home, 'bin')
    await fs.mkdir(bin)
    const record = path.join(home, 'tmux-calls')
    await fs.writeFile(path.join(bin, 'tmux'), `#!/bin/sh\nprintf '%s|%s|%s\\n' "$*" "$TMUX" "\${LS_CANARY:-}" >> ${JSON.stringify(record)}\necho SSH_CONNECTION=1.2.3.4 5 6.7.8.9 22\n`, { mode: 0o755 })
    const savedPath = process.env['PATH']
    process.env['PATH'] = `${bin}:${savedPath ?? ''}`
    process.env['LS_CANARY'] = 'planted'
    try {
      const tmuxVar = `/private/tmp/tmux-test/${randomBytes(4).toString('hex')},1,0`
      expect(tmuxSessionSsh({ TMUX: tmuxVar })).toBe('SSH_CONNECTION=1.2.3.4 5 6.7.8.9 22\n')
      expect(guiSession({ TMUX: tmuxVar })).toBe(false)   // cached: tmux ran once
      expect((await fs.readFile(record, 'utf8')).trim().split('\n')).toEqual([`show-environment SSH_CONNECTION|${tmuxVar}|`])
    } finally {
      process.env['PATH'] = savedPath
      delete process.env['LS_CANARY']
    }
  })

  it('reports the realpath cwd, pid, a copy of the command and a boolean tty', async () => {
    const command = ['npm', 'run', 'dev']
    const c = await currentCaller(command)
    expect(c.cwd).toBe(await fs.realpath(process.cwd()))
    expect(c.pid).toBe(process.pid)
    expect(c.command).toEqual(command)
    expect(c.command).not.toBe(command)
    expect(typeof c.tty).toBe('boolean')
    expect(typeof c.gui).toBe('boolean')
    expect(c.client).toBe('cli')
    expect(c.repo === null || typeof c.repo.identity === 'string').toBe(true)
    expect((await currentCaller()).command).toEqual([])
  })
})
