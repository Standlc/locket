/**
 * The host → agent link (docs/electron-app.md §7.3 agent.ts; 0.4 AgentLink.swift, UnixSocket.swift): one connection
 * per request on `<home>/agent.sock`, protocol 2 framing (one JSON line out, one JSON line back).
 *
 * Rules enforced here:
 * - Release connections verify the signed daemon for this vault via the connected descriptor before writing a request.
 * - Every request gets `v` and the window's own caller `{pid, cwd: '/', repo: null, command: [], tty: false,
 *   gui: true, client: 'window'}`, replacing anything the request carried (the bridge rebuilt it already).
 * - When nothing listens (ENOENT, ECONNREFUSED, ENOTSOCK), the agent is started as agent-start.ts decides (at most
 *   one start at a time, at most one per 10 s), its socket awaited for 3 s, and the request sent once more; a request
 *   that reached a listening agent is never sent twice.
 * - A total deadline per request (120 s for anything that can show a panel, 15 s for polls) and a 16 MiB response
 *   bound; the line buffers are zeroed after use. Responses must be JSON objects with a string `type`.
 * - onState reports `up` / `down` only on a change, from what the requests found (the page polls; nothing else does).
 * - The agent is detached (its own session), cwd `/`, stdin /dev/null, stdout and stderr appended to agent.log
 *   (0600), with agentEnvironment() only.
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import type { AgentFailure, AgentLink, AgentResult, BuildKind, Logger, StatePaths, WindowStateStore } from '../contracts.js'
import { bundleOfMainExecutable, layout } from '../../bundle.js'
import { AGENT_TRUST_FAILURE, releaseAgentAuthenticator, stopAgentHint, type AgentAuthenticator } from '../../native/agent-auth.js'
import { PROTOCOL_VERSION } from '../../protocol.js'
import type { CallerContext } from '../../types.js'
import { agentEnvironment, decide, type Decision } from './agent-start.js'
import { APPROVAL_TIMEOUT_MS } from './approval.js'
import { isObject } from './validate.js'

/** Requests that never authorize (status, list, the session status, the pickers' lookups). */
export const POLL_TIMEOUT_MS = 15_000
export const MAX_RESPONSE = 16 * 1024 * 1024
/** sizeof(sockaddr_un.sun_path) on macOS, terminator included. */
const SUN_PATH = 104
const NOT_LISTENING: ReadonlySet<string> = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'])
const TIMEOUT: ReadonlySet<string> = new Set(['ETIMEDOUT', 'EAGAIN', 'EWOULDBLOCK'])

/** Starts `argv` detached with exactly `env`; returns its pid, or null when it could not be started. */
export type AgentSpawner = (argv: readonly string[], env: Record<string, string>, logPath: string) => number | null

export interface AgentTiming {
  /** How long the socket is awaited after a start (3 s). */
  startWindowMs: number
  /** Between two connect attempts while waiting (100 ms). */
  retryMs: number
  /** An agent that dies at once is not restarted on every poll: at most one start per this many ms (10 s). */
  minMsBetweenStarts: number
}

export const DEFAULT_TIMING: AgentTiming = { startWindowMs: 3_000, retryMs: 100, minMsBetweenStarts: 10_000 }

export interface AgentLinkOptions {
  paths: StatePaths
  build: BuildKind
  log: Logger
  state: WindowStateStore
  /** Real path of the running main executable (process.execPath): release builds start the agent from its bundle. */
  execPath: string
  /** Tests: replaces the real detached spawn, so no test ever starts an agent. */
  spawn?: AgentSpawner
  /** Tests: shorter waits. */
  timing?: Partial<AgentTiming>
  /** Test transport; a release build always uses its signed helper. */
  authenticate?: AgentAuthenticator
}

/** The link, plus what the tests read. */
export interface AgentLinkState extends AgentLink {
  readonly up: boolean | null
  readonly startsAttempted: number
  /** On success, leave this link quiescent until exit. On failure it can serve ordinary requests again. */
  stopForUpdate(timeoutMs: number): Promise<boolean>
}

/** The window's caller (never anything the page sent). */
export function windowCaller(): CallerContext {
  return { pid: process.pid, cwd: '/', repo: null, command: [], tty: false, gui: true, client: 'window' }
}

type RoundTrip = { ok: true; text: string } | { ok: false; code: string }

function errnoCode(e: unknown): string {
  return typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : 'EIO'
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** One request on its own connection: writes `line` (newline included), reads up to the first newline. */
export function roundTrip(socketPath: string, line: Buffer, timeoutMs: number, maxResponse = MAX_RESPONSE, authenticate?: AgentAuthenticator): Promise<RoundTrip> {
  if (Buffer.byteLength(socketPath) >= SUN_PATH) return Promise.resolve({ ok: false, code: 'ENAMETOOLONG' })
  return new Promise(resolve => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const zero = (): void => { for (const c of chunks) c.fill(0) }
    const s = net.connect(socketPath)
    const finish = (r: RoundTrip): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      zero()
      s.destroy()
      resolve(r)
    }
    const timer = setTimeout(() => finish({ ok: false, code: 'ETIMEDOUT' }), Math.max(1, timeoutMs))
    const receive = (chunk: Buffer): void => {
      chunks.push(chunk)
      const i = chunk.indexOf(0x0a)
      if (i < 0) {
        size += chunk.length
        if (size > maxResponse) finish({ ok: false, code: 'EMSGSIZE' })
        return
      }
      if (size + i > maxResponse) { finish({ ok: false, code: 'EMSGSIZE' }); return }
      const all = Buffer.concat([...chunks.slice(0, -1), chunk.subarray(0, i)])
      const text = all.toString('utf8')
      all.fill(0)
      finish({ ok: true, text })
    }
    const deadline = performance.now() + timeoutMs
    s.once('connect', async () => {
      try {
        if (authenticate !== undefined) await authenticate(s, deadline - performance.now())
        if (done || s.destroyed) return
        s.on('data', receive)
        s.resume()
        s.write(line)
      } catch {
        finish({ ok: false, code: 'EAGENTTRUST' })
      }
    })
    s.on('error', e => finish({ ok: false, code: errnoCode(e) }))
    s.on('close', () => finish({ ok: false, code: 'ECONNRESET' }))
  })
}

type SocketState = 'listening' | 'absent' | 'unknown'

/** A timeout or permission failure is insufficient to establish that an agent has stopped. */
function probe(socketPath: string, timeoutMs: number, authenticate?: AgentAuthenticator): Promise<SocketState> {
  if (Buffer.byteLength(socketPath) >= SUN_PATH) return Promise.resolve('unknown')
  return new Promise(resolve => {
    let done = false
    const s = net.connect(socketPath)
    const finish = (state: SocketState): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      s.destroy()
      resolve(state)
    }
    const timer = setTimeout(() => finish('unknown'), timeoutMs)
    const deadline = performance.now() + timeoutMs
    s.once('connect', async () => {
      try {
        if (authenticate !== undefined) await authenticate(s, deadline - performance.now())
        finish('listening')
      } catch {
        finish('unknown')
      }
    })
    s.on('error', err => finish(NOT_LISTENING.has(errnoCode(err)) ? 'absent' : 'unknown'))
  })
}

export async function answers(socketPath: string, timeoutMs = 1_000, authenticate?: AgentAuthenticator): Promise<boolean> {
  return (await probe(socketPath, timeoutMs, authenticate)) === 'listening'
}

/** The agent removes its pid file only after closing the vault. A crashed process can leave a stale pid behind. */
function agentPidGone(file: string): boolean {
  try {
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    let pid: number
    try {
      const stat = fs.fstatSync(fd)
      if (!stat.isFile() || stat.size === 0 || stat.size > 16) return false
      const buf = Buffer.alloc(16)
      const size = fs.readSync(fd, buf, 0, buf.length, 0)
      const value = buf.toString('utf8', 0, size).trim()
      if (!/^[1-9]\d*$/.test(value)) return false
      pid = Number(value)
    } finally {
      fs.closeSync(fd)
    }
    process.kill(pid, 0)
    return false
  } catch (error) {
    const code = errnoCode(error)
    return code === 'ENOENT' || code === 'ESRCH'
  }
}

/** child_process.spawn, detached (setsid), cwd `/`, stdin ignored, stdout and stderr appended to `logPath`. */
export const spawnDetached: AgentSpawner = (argv, env, logPath) => {
  const [file, ...args] = argv
  if (file === undefined) return null
  let fd: number | null = null
  try {
    const { O_WRONLY, O_APPEND, O_CREAT, O_NOFOLLOW } = fs.constants
    fd = fs.openSync(logPath, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o600)
    const child = spawn(file, args, { detached: true, cwd: '/', stdio: ['ignore', fd, fd], env })
    // A spawn failure surfaces as "the agent did not start" once the socket wait runs out.
    child.on('error', () => undefined)
    child.unref()
    return child.pid ?? null
  } catch {
    return null
  } finally {
    if (fd !== null) fs.closeSync(fd)
  }
}

const shellQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`

export function createAgentLink(opts: AgentLinkOptions): AgentLinkState {
  const authenticate = opts.build === 'release'
    ? releaseAgentAuthenticator(bundleOfMainExecutable(opts.execPath),
        typeof __LOCKET_SIGNING_TEAM__ === 'string' ? __LOCKET_SIGNING_TEAM__ : null, opts.paths.home)
    : opts.authenticate
  const timing: AgentTiming = { ...DEFAULT_TIMING, ...opts.timing }
  const spawner = opts.spawn ?? spawnDetached
  const listeners = new Set<(state: 'up' | 'down') => void>()
  let up: boolean | null = null
  let starting: Promise<boolean> | null = null
  let lastStart: number | null = null
  let startsAttempted = 0
  let stoppingForUpdate = false

  const bundle = bundleOfMainExecutable(opts.execPath)
  /** This app's own `locket`: /usr/local/bin/locket exists only once the user installed it. */
  const launcher = bundle === null ? 'locket' : layout(bundle).launcher
  const decision = (): Decision => decide(opts.build, opts.execPath, opts.state.read().agentCommand)

  function setUp(value: boolean): void {
    if (up === value) return
    up = value
    for (const fn of listeners) {
      try {
        fn(value ? 'up' : 'down')
      } catch {
        // a listener's own failure never breaks the link
      }
    }
  }

  function downFailure(): AgentFailure {
    const d = decision()
    if (d.kind === 'refuse') {
      return opts.build === 'release'
        ? { code: 'agent_unavailable', message: 'the agent is not running and this app cannot start it', hints: ['locket doctor'] }
        : { code: 'agent_unavailable', message: 'the agent is not running; start it once from a terminal: locket window', hints: ['locket window'] }
    }
    return { code: 'agent_unavailable', message: 'the agent did not start', hints: [`tail -n 40 ${shellQuote(opts.paths.agentLog)}`, 'locket doctor'] }
  }

  async function start(): Promise<boolean> {
    const d = decision()
    if (d.kind === 'refuse') {
      opts.log.event('agent_start_refused', { why: d.why })
      return false
    }
    const now = Date.now()
    if (lastStart !== null && now - lastStart < timing.minMsBetweenStarts) return false
    lastStart = now
    startsAttempted++
    const pid = spawner(d.argv, agentEnvironment(opts.paths.home), opts.paths.agentLog)
    if (pid === null) {
      opts.log.event('agent_spawn_failed', { argc: d.argv.length })
      return false
    }
    opts.log.event('agent_started', { pid, argc: d.argv.length })
    const deadline = Date.now() + timing.startWindowMs
    while (Date.now() < deadline) {
      if (await answers(opts.paths.socket, Math.max(1, deadline - Date.now()), authenticate)) return true
      await sleep(timing.retryMs)
    }
    return false
  }

  /** Starts the agent (once at a time) and waits for its socket. */
  function ensureAgent(): Promise<boolean> {
    starting ??= start().finally(() => { starting = null })
    return starting
  }

  return {
    get up() { return up },
    get startsAttempted() { return startsAttempted },

    async stopForUpdate(timeoutMs) {
      stoppingForUpdate = true
      let verified = false
      const deadline = performance.now() + timeoutMs
      const remaining = (): number => Math.max(0, Math.ceil(deadline - performance.now()))
      try {
        // A previously spawned process can bind agent.sock after an early absence check.
        if (starting !== null) {
          const timeout = new Promise<boolean>(resolve => setTimeout(() => resolve(false), remaining()).unref())
          if (!await Promise.race([starting, timeout])) return false
        }
        if (remaining() === 0) return false
        const request = Buffer.from(JSON.stringify({ type: 'shutdown', v: PROTOCOL_VERSION }) + '\n')
        const reply = await roundTrip(opts.paths.socket, request, remaining(), MAX_RESPONSE, authenticate)
        if (reply.ok) {
          const response: unknown = JSON.parse(reply.text)
          if (!isObject(response) || response['type'] !== 'ok') return false
        } else if (!NOT_LISTENING.has(reply.code)) {
          return false
        }
        while (remaining() > 0) {
          // 'unknown' is not final: an agent that is closing can accept the connection and drop it before it is verified.
          const state = await probe(opts.paths.socket, remaining(), authenticate)
          if (state === 'absent' && agentPidGone(opts.paths.pidFile)) {
            verified = true
            return true
          }
          await sleep(Math.min(remaining(), 50))
        }
      } catch {
        // Invalid replies and unreadable process state leave the app available for a retry.
      } finally {
        if (!verified) stoppingForUpdate = false
      }
      return false
    },

    async send(request, timeoutMs = APPROVAL_TIMEOUT_MS, sendOpts = {}): Promise<AgentResult> {
      if (stoppingForUpdate) return { ok: false, failure: { code: 'agent_unavailable', message: 'Locket is preparing to update.', hints: [] } }
      let line: Buffer
      try {
        line = Buffer.from(JSON.stringify({ ...request, v: PROTOCOL_VERSION, caller: windowCaller() }) + '\n', 'utf8')
      } catch {
        return { ok: false, failure: { code: 'internal', message: 'the request is not JSON', hints: [] } }
      }
      try {
        let r = await roundTrip(opts.paths.socket, line, timeoutMs, MAX_RESPONSE, authenticate)
        if (!r.ok && NOT_LISTENING.has(r.code) && sendOpts.start !== false && !stoppingForUpdate) {
          // A restart can start quiescing the link while the agent is launching.
          if (await ensureAgent() && !stoppingForUpdate) r = await roundTrip(opts.paths.socket, line, timeoutMs, MAX_RESPONSE, authenticate)
        }
        if (!r.ok) {
          if (NOT_LISTENING.has(r.code)) {
            setUp(false)
            return { ok: false, failure: downFailure() }
          }
          if (r.code === 'EAGENTTRUST') {
            setUp(false)
            return { ok: false, failure: { code: 'agent_unavailable', message: AGENT_TRUST_FAILURE, hints: [stopAgentHint(opts.paths.home, launcher)] } }
          }
          const message = TIMEOUT.has(r.code)
            ? `the agent did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s`
            : 'the agent stopped while handling the request'
          return { ok: false, failure: { code: 'agent_unavailable', message, hints: ['locket doctor'] } }
        }
        setUp(true)
        let parsed: unknown
        try {
          parsed = JSON.parse(r.text)
        } catch {
          parsed = null
        }
        if (!isObject(parsed) || typeof parsed['type'] !== 'string') {
          return { ok: false, failure: { code: 'internal', message: 'unreadable response from the agent', hints: [] } }
        }
        return { ok: true, response: parsed }
      } finally {
        line.fill(0)
      }
    },

    onState(fn) {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    },
  }
}
