/**
 * The host → agent link (docs/electron-app.md §7.3 agent.ts; 0.4 AgentLink.swift, UnixSocket.swift): one connection
 * per request on `<home>/agent.sock`, protocol 2 framing (one JSON line out, one JSON line back).
 *
 * Rules enforced here:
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
}

/** The link, plus what the tests read. */
export interface AgentLinkState extends AgentLink {
  readonly up: boolean | null
  readonly startsAttempted: number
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
export function roundTrip(socketPath: string, line: Buffer, timeoutMs: number, maxResponse = MAX_RESPONSE): Promise<RoundTrip> {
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
    s.on('connect', () => { s.write(line) })
    s.on('data', (chunk: Buffer) => {
      chunks.push(chunk)
      const i = chunk.indexOf(0x0a)
      if (i < 0) {
        size += chunk.length
        if (size > maxResponse) finish({ ok: false, code: 'EMSGSIZE' })
        return
      }
      const all = Buffer.concat([...chunks.slice(0, -1), chunk.subarray(0, i)])
      const text = all.toString('utf8')
      all.fill(0)
      finish({ ok: true, text })
    })
    s.on('error', e => finish({ ok: false, code: errnoCode(e) }))
    s.on('close', () => finish({ ok: false, code: 'ECONNRESET' }))
  })
}

/** Something answers a connect on `socketPath` (UnixSocket.answers). */
export function answers(socketPath: string, timeoutMs = 1_000): Promise<boolean> {
  if (Buffer.byteLength(socketPath) >= SUN_PATH) return Promise.resolve(false)
  return new Promise(resolve => {
    let done = false
    const s = net.connect(socketPath)
    const finish = (ok: boolean): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      s.destroy()
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    s.on('connect', () => finish(true))
    s.on('error', () => finish(false))
  })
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
  const timing: AgentTiming = { ...DEFAULT_TIMING, ...opts.timing }
  const spawner = opts.spawn ?? spawnDetached
  const listeners = new Set<(state: 'up' | 'down') => void>()
  let up: boolean | null = null
  let starting: Promise<boolean> | null = null
  let lastStart: number | null = null
  let startsAttempted = 0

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
        ? { code: 'agent_unavailable', message: 'the agent is not running and this app cannot start it', hints: ['secrets doctor'] }
        : { code: 'agent_unavailable', message: 'the agent is not running; start it once from a terminal: secrets window', hints: ['secrets window'] }
    }
    return { code: 'agent_unavailable', message: 'the agent did not start', hints: [`tail -n 40 ${shellQuote(opts.paths.agentLog)}`, 'secrets doctor'] }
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
      if (await answers(opts.paths.socket)) return true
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

    async send(request, timeoutMs = APPROVAL_TIMEOUT_MS, sendOpts = {}): Promise<AgentResult> {
      let line: Buffer
      try {
        line = Buffer.from(JSON.stringify({ ...request, v: PROTOCOL_VERSION, caller: windowCaller() }) + '\n', 'utf8')
      } catch {
        return { ok: false, failure: { code: 'internal', message: 'the request is not JSON', hints: [] } }
      }
      try {
        let r = await roundTrip(opts.paths.socket, line, timeoutMs)
        if (!r.ok && NOT_LISTENING.has(r.code) && sendOpts.start !== false && await ensureAgent()) {
          r = await roundTrip(opts.paths.socket, line, timeoutMs)
        }
        if (!r.ok) {
          if (NOT_LISTENING.has(r.code)) {
            setUp(false)
            return { ok: false, failure: downFailure() }
          }
          const message = TIMEOUT.has(r.code)
            ? `the agent did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s`
            : 'the agent stopped while handling the request'
          return { ok: false, failure: { code: 'agent_unavailable', message, hints: ['secrets doctor'] } }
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
