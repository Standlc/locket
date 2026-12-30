/**
 * Thin client used by the CLI (and, for its own requests, the window host speaks the same framing). Owner: daemon.
 * Protocol 2 (protocol.ts): one JSON line out, one JSON line back, the agent ends the connection.
 *
 * connect(): try net.connect(pathsFor(home).socket). The client NEVER unlinks the socket. On ENOENT/ECONNREFUSED
 * with autoStart: spawn the agent and retry every 50 ms for up to 3 s. Many clients may spawn concurrently; the
 * agents sort it out (server bind protocol). Packaged clients wait for the daemon preface and verify the actual
 * peer with the signed helper on every connection, before they write to it (stopUnauthenticated() is the one
 * exception). Only the bundle's launch-agent helper may start a release daemon.
 * Development entry resolution (works from dist, `tsx src/...`, and vitest):
 *
 *   const here = fileURLToPath(import.meta.url)          // .../dist/agent/client.js | .../src/agent/client.ts
 *   const isTs = here.endsWith('.ts')
 *   const entry = path.join(path.dirname(here), isTs ? 'main.ts' : 'main.js')
 *   const loader = isTs
 *     ? pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs')).href
 *     : null
 *   spawn(process.execPath, loader ? ['--import', loader, entry] : [entry],
 *         { detached: true, cwd: '/', stdio: ['ignore', logFd, logFd], env: agentEnv(home) }).unref()
 *
 * Never use process.execArgv (vitest's flags are not a TS loader) and never import.meta.resolve.
 * The agent's environment is an allow-list (helperEnv in run/spawn.ts: PATH, HOME, USER, LOGNAME, SHELL, TMPDIR,
 * LANG, LC_*) plus LOCKET_HOME pinned to `home`, plus LOCKET_HELPER=none when the CLI has it (the only
 * value the agent honours), plus LOCKET_AGENT_ORIGIN=ssh|gui (guiSession() of the starting CLI); never
 * process.env: a CLI typed inside `locket run -- zsh` holds every injected plaintext value, NESTED_MARKER and maybe
 * LOCKET_TOKEN in its environment, and the agent it auto-starts lives as long as grants and tokens do.
 *
 * Errors: cannot start → SecretsError('agent_unavailable', 'could not start the agent',
 *   [`tail -n 40 ${shellJoin([agentLog])}`, 'locket doctor']); connection closed before a response line →
 *   'agent_unavailable' "the agent stopped while handling the request", same hints.
 *
 * Another protocol on the same socket (an agent of another locket version, e.g. a 0.3 agent still running
 * after an upgrade): it answers `error invalid_request` "protocol v<ours> != v<theirs>" and acts on nothing (both
 * versions check `v` before anything else, so a request of the other version can neither unlock nor write). Then:
 * - the agent is OLDER (theirs < ours): send it `{type: 'shutdown', v: theirs}` (the shutdown of ITS protocol: an
 *   agent refuses a shutdown of another version, so ours would never stop it), wait ≤ 3 s for the socket to vanish,
 *   auto-start a fresh agent and replay the request once. Ending the old agent ends its grants, as any agent exit
 *   does; the vault file is never touched by any of this.
 * - the agent is NEWER (theirs > ours), or its version cannot be read: nothing is stopped (an older agent cannot
 *   read a newer vault, and stopping the newer one would end its grants and tokens for nothing); the answer is
 *   `agent_unavailable` naming both versions, with the hint to use the newer `locket`.
 * Either way the exchange is bounded (the 120 s deadline, 3 s waits) and a request carrying `auth` is never
 * replayed. A request that waited in the agent's queue for more than 45 s gets needs_unlock instead of a panel, and
 * when this client gives up (deadline, Ctrl-C) the closed socket makes the agent drop the request, or kill its panel.
 *
 * An agent this build cannot authenticate (0.5.0 sends no preface; a 0.5.0 agent may outlive the upgrade): every
 * request is refused before it is written, with AGENT_TRUST_FAILURE and the command that stops that agent. presence()
 * tells it apart from "nothing is listening", and stopUnauthenticated() sends it the one request that needs no trust.
 *
 * Other errors (not pinned by the contract): autoStart off and nothing listens → 'agent_unavailable'
 * "the agent is not running" (hints `locket agent status`, `locket doctor`); no response within the timeout →
 * 'agent_unavailable' "the agent did not answer within N s" (log/doctor hints); an unparseable response line →
 * 'internal' "unreadable response from the agent".
 */
import { bundleOfNode, nativePartsDisabled } from '../bundle.js'
import { signedHelper } from '../native/signed-helper.js'
import { PACKAGED, SIGNING_TEAM } from '../native/signing.js'
import { AGENT_TRUST_FAILURE, releaseAgentAuthenticator, stopAgentHint, type AgentAuthenticator } from '../native/agent-auth.js'
import fsSync from 'node:fs'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Request, Response } from '../protocol.js'
import { PROTOCOL_VERSION, SHUTTING_DOWN_MESSAGE, isResponse } from '../protocol.js'
import type { CallerContext } from '../types.js'
import { SecretsError } from '../types.js'
import { ensureHome, homeDir, pathsFor } from '../paths.js'
import { detectRepo } from '../repo.js'
import { hasTty } from '../prompt/tty.js'
import { shellJoin } from '../resolve.js'
import { helperEnv } from '../run/spawn.js'

export interface ClientOptions {
  autoStart?: boolean      // default true
  timeoutMs?: number       // default 120_000
  home?: string            // default homeDir(); tests pass the agent's temp home
  /** Extra (tests): replaces spawning the real agent process when auto-start kicks in. */
  startAgent?: (home: string) => void | Promise<void>
  /** Test transport for a checkout. A packaged client always authenticates with its own signed helper. */
  authenticate?: AgentAuthenticator
}

/**
 * What answers on the agent socket: an agent of this or another protocol version (`running`), an agent that took the
 * request but did not answer in time, as while an approval is open (`busy`), something this build cannot authenticate,
 * such as an agent left running by an older version (`unauthenticated`), or nothing usable (`none`).
 */
export type AgentPresence = 'running' | 'busy' | 'unauthenticated' | 'none'

/** The agent took the request and did not answer before the deadline. It may still act on it. */
export class NoAnswerError extends SecretsError {}

/** request() deadline: longer than the helper's 60 s Touch ID timeout, so the agent always answers first. */
export const DEFAULT_TIMEOUT_MS = 120_000
const START_RETRY_MS = 50
const START_WINDOW_MS = 3_000
const VANISH_WINDOW_MS = 3_000
const PRESENCE_TIMEOUT_MS = 5_000

/** Connect errors that mean "nothing is listening here" (and so an agent may be started). */
const NOT_LISTENING: ReadonlySet<string> = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK'])

function errnoCode(e: unknown): string {
  if (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string') {
    return (e as { code: string }).code
  }
  return 'unknown'
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function exists(p: string): Promise<boolean> {
  return fs.lstat(p).then(() => true, () => false)
}

/** The hints every agent_unavailable error carries. */
function agentHints(home: string): string[] {
  return [`tail -n 40 ${shellJoin([pathsFor(home).agentLog])}`, 'locket doctor']
}

function trustFailure(home: string): SecretsError {
  return new SecretsError('agent_unavailable', AGENT_TRUST_FAILURE, [stopAgentHint(home), 'locket doctor'])
}

function isProtocolMismatch(res: Response): boolean {
  return res.type === 'error' && res.code === 'invalid_request' && res.message.startsWith('protocol v')
}

/**
 * The other agent's protocol version from its mismatch answer "protocol v<ours> != v<theirs>" (the agent writes the
 * request's version first, its own second), or null when the text does not have that shape.
 */
export function agentProtocolOf(res: Response): number | null {
  if (res.type !== 'error') return null
  const m = /^protocol v(\d{1,6}) != v(\d{1,6})$/.exec(res.message)
  if (m === null) return null
  const theirs = Number(m[2])
  return Number.isSafeInteger(theirs) && theirs > 0 ? theirs : null
}

/** The agent was closing (idle) when the request reached it, and did nothing for it. */
function isShuttingDown(res: Response): boolean {
  return res.type === 'error' && res.code === 'agent_unavailable' && res.message === SHUTTING_DOWN_MESSAGE
}

/** Open one connection. Rejects with the raw errno error so callers can tell ENOENT/ECONNREFUSED apart. */
function connectOnce(socketPath: string, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect(socketPath)
    // Errors after connect belong to exchange(); this keeps one from ever being unhandled in between.
    s.on('error', () => undefined)
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      s.destroy()
      reject(Object.assign(new Error('connect timed out'), { code: 'ETIMEDOUT' }))
    }, timeoutMs)
    s.once('connect', () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(s)
    })
    s.once('error', (e: Error) => {
      if (done) return
      done = true
      clearTimeout(timer)
      s.destroy()
      reject(e)
    })
  })
}

/** Write one JSON line and resolve on the first '\n' of the reply. The agent ends the connection afterwards. */
function exchange(socket: net.Socket, line: string, deadlineMs: number, timeoutMs: number, home: string): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const hints = agentHints(home)
    let buffered = ''
    let settled = false
    const finish = (err: SecretsError | null, value?: Response): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeListener('data', onData)
      socket.removeListener('error', onError)
      socket.removeListener('close', onClose)
      socket.end()
      socket.destroy()
      if (err) reject(err)
      else resolve(value as Response)
    }
    const timer = setTimeout(() => {
      finish(new NoAnswerError('agent_unavailable', `the agent did not answer within ${Math.max(1, Math.round(timeoutMs / 1000))} s`, hints))
    }, Math.max(1, deadlineMs - Date.now()))
    const onData = (chunk: string | Buffer): void => {
      buffered += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const i = buffered.indexOf('\n')
      if (i < 0) return
      const text = buffered.slice(0, i)
      buffered = ''
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        finish(new SecretsError('internal', 'unreadable response from the agent', hints))
        return
      }
      if (!isResponse(parsed)) {
        finish(new SecretsError('internal', 'unreadable response from the agent', hints))
        return
      }
      finish(null, parsed)
    }
    const onError = (): void => {
      finish(new SecretsError('agent_unavailable', 'the agent stopped while handling the request', hints))
    }
    const onClose = (): void => {
      finish(new SecretsError('agent_unavailable', 'the agent stopped while handling the request', hints))
    }
    socket.setEncoding('utf8')
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    socket.resume()
    socket.write(line + '\n')
  })
}

/**
 * The auto-started agent's environment: helperEnv() + LOCKET_HOME pinned to `home`, + LOCKET_HELPER=none
 * when this process has exactly that (tests and users opting out of Touch ID). Exported for tests.
 */
export function agentEnv(home: string, env: NodeJS.ProcessEnv = process.env, tmux: TmuxProbe = tmuxSessionSsh): Record<string, string> {
  const extra: Record<string, string> = { LOCKET_HOME: home, LOCKET_AGENT_ORIGIN: guiSession(env, tmux) ? 'gui' : 'ssh' }
  if (nativePartsDisabled(env)) extra['LOCKET_HELPER'] = 'none'
  return helperEnv(extra)
}

/**
 * Spawn the real agent, detached, logging to agentLog, with an allow-listed environment and LOCKET_HOME
 * pinned to `home` (never process.env: see the module header).
 */
async function spawnAgentProcess(home: string): Promise<void> {
  await ensureHome(home)
  const p = pathsFor(home)
  const here = fileURLToPath(import.meta.url)
  const isTs = here.endsWith('.ts')
  const entry = path.join(path.dirname(here), isTs ? 'main.ts' : 'main.js')
  const loader = isTs
    ? pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs')).href
    : null
  let executable = process.execPath
  let argv = loader ? ['--import', loader, entry] : [entry]
  if (PACKAGED) {
    const bundle = bundleOfNode(fsSync.realpathSync.native(process.execPath))
    const helper = bundle === null ? null : signedHelper(bundle, SIGNING_TEAM)
    if (helper === null) throw new SecretsError('agent_unavailable', AGENT_TRUST_FAILURE)
    executable = helper
    argv = ['launch-agent']
  }
  const logFd = fsSync.openSync(p.agentLog, 'a', 0o600)
  try {
    const child = spawn(executable, argv, {
      detached: true,
      cwd: '/',
      stdio: ['ignore', logFd, logFd],
      env: agentEnv(PACKAGED ? fsSync.realpathSync.native(home) : home),
    })
    // A spawn failure surfaces as "could not start the agent" once the connect retries run out.
    child.on('error', () => undefined)
    child.unref()
  } finally {
    fsSync.closeSync(logFd)
  }
}

export class AgentClient {
  /** The state directory this client talks to (pathsFor(home).socket / promptLock). */
  readonly home: string
  private readonly authenticate?: AgentAuthenticator
  private readonly autoStart: boolean
  private readonly timeoutMs: number
  private readonly starter: (home: string) => void | Promise<void>

  private constructor(opts: ClientOptions) {
    this.home = opts.home ?? homeDir()
    this.authenticate = PACKAGED
      ? releaseAgentAuthenticator(bundleOfNode(fsSync.realpathSync.native(process.execPath)), SIGNING_TEAM, this.home)
      : opts.authenticate
    this.autoStart = opts.autoStart ?? true
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
    this.starter = opts.startAgent ?? spawnAgentProcess
  }

  static async connect(opts: ClientOptions = {}): Promise<AgentClient> {
    const client = new AgentClient(opts)
    const probe = await client.open()
    probe.end()
    probe.destroy()
    return client
  }

  /**
   * One request, one response. Opens its own connection. An agent that answers "shutting down" did nothing for the
   * request: with autoStart, wait for it to go, then send the request again (once) to the agent open() starts.
   */
  async request(req: Request): Promise<Response> {
    let res = await this.requestOnce(req)
    if (isShuttingDown(res) && this.autoStart) {
      await this.waitForVanish()
      res = await this.requestOnce(req)
    }
    if (!isProtocolMismatch(res) || !this.autoStart || ('auth' in req && req.auth !== undefined)) return res
    const theirs = agentProtocolOf(res)
    if (theirs === null || theirs >= PROTOCOL_VERSION) {
      return {
        type: 'error',
        code: 'agent_unavailable',
        message: theirs === null
          ? `the running agent speaks another protocol (${res.type === 'error' ? res.message : 'unknown'}); it was left running`
          : `the running agent speaks protocol ${theirs}, newer than this locket (protocol ${PROTOCOL_VERSION}); it was left running`,
        hints: ['locket --version  # use the newest locket, or stop that agent with it: locket agent stop'],
      }
    }
    await this.recoverProtocol(theirs)
    // A shutdown is done once the old agent is gone: starting this version's agent only to stop it is pointless.
    if (req.type === 'shutdown' && !(await exists(this.socketPath))) return { type: 'ok' }
    return this.requestOnce(req)
  }

  /** What answers on the socket (a status, or another version's protocol mismatch, is `running`). Never starts an agent. */
  static async presence(opts: Pick<ClientOptions, 'home' | 'authenticate' | 'timeoutMs'> = {}): Promise<AgentPresence> {
    try {
      const client = await AgentClient.connect({ timeoutMs: PRESENCE_TIMEOUT_MS, ...opts, autoStart: false })
      const res = await client.request({ type: 'status', v: PROTOCOL_VERSION })
      return res.type === 'status' || isProtocolMismatch(res) ? 'running' : 'none'
    } catch (e) {
      if (e instanceof NoAnswerError) return 'busy'
      return e instanceof SecretsError && e.message === AGENT_TRUST_FAILURE ? 'unauthenticated' : 'none'
    }
  }

  /**
   * Ask an agent this build cannot authenticate to exit, in its own protocol when that is older. Only for `locket agent
   * stop`: the request is a constant that carries nothing secret, whoever reads it. The answer proves nothing, so the
   * caller waits for the socket to vanish.
   */
  static async stopUnauthenticated(home: string): Promise<void> {
    const shutdown = async (v: number): Promise<Response> => {
      const deadline = Date.now() + PRESENCE_TIMEOUT_MS
      const socket = await connectOnce(pathsFor(home).socket, PRESENCE_TIMEOUT_MS)
      return exchange(socket, JSON.stringify({ type: 'shutdown', v }), deadline, PRESENCE_TIMEOUT_MS, home)
    }
    const theirs = agentProtocolOf(await shutdown(PROTOCOL_VERSION))
    if (theirs !== null && theirs < PROTOCOL_VERSION) await shutdown(theirs)
  }

  private get socketPath(): string {
    return pathsFor(this.home).socket
  }

  private async openVerified(timeoutMs: number): Promise<net.Socket> {
    const start = performance.now()
    const socket = await connectOnce(this.socketPath, timeoutMs)
    try {
      if (this.authenticate !== undefined) await this.authenticate(socket, timeoutMs - (performance.now() - start))
      return socket
    } catch {
      socket.destroy()
      throw Object.assign(new Error(AGENT_TRUST_FAILURE), { code: 'EAGENTTRUST' })
    }
  }

  private async requestOnce(req: Request): Promise<Response> {
    const deadline = Date.now() + this.timeoutMs
    const socket = await this.open()
    return exchange(socket, JSON.stringify(req), deadline, this.timeoutMs, this.home)
  }

  /**
   * Connect to the agent socket; with autoStart, start an agent when nothing listens and retry every 50 ms for
   * up to 3 s. Never touches the socket file.
   */
  private async open(): Promise<net.Socket> {
    try {
      return await this.openVerified(this.timeoutMs)
    } catch (e) {
      const code = errnoCode(e)
      if (code === 'EAGENTTRUST') throw trustFailure(this.home)
      if (!NOT_LISTENING.has(code)) {
        throw new SecretsError('agent_unavailable', `cannot reach the agent (${code})`, agentHints(this.home))
      }
      if (!this.autoStart) {
        throw new SecretsError('agent_unavailable', 'the agent is not running', ['locket agent status', 'locket doctor'])
      }
    }
    try {
      await this.starter(this.home)
    } catch {
      throw new SecretsError('agent_unavailable', 'could not start the agent', agentHints(this.home))
    }
    const deadline = Date.now() + START_WINDOW_MS
    for (;;) {
      try {
        return await this.openVerified(Math.max(1, deadline - Date.now()))
      } catch (e) {
        if (errnoCode(e) === 'EAGENTTRUST') throw trustFailure(this.home)
        if (!NOT_LISTENING.has(errnoCode(e)) || Date.now() >= deadline) {
          throw new SecretsError('agent_unavailable', 'could not start the agent', agentHints(this.home))
        }
      }
      await sleep(START_RETRY_MS)
    }
  }

  /**
   * Ask an OLDER agent to stop with the shutdown of its own protocol (`{type, v}` has the same shape in every
   * version), then wait up to 3 s for its socket to vanish; open() then auto-starts this version's agent.
   */
  private async recoverProtocol(theirs: number): Promise<void> {
    try {
      const shutdown = { type: 'shutdown', v: theirs } as unknown as Request
      await this.requestOnce(shutdown)
    } catch {
      // The other agent may have dropped the connection; the socket check below decides what happens next.
    }
    await this.waitForVanish()
  }

  /** Wait up to 3 s for the agent's socket to vanish (a closing agent unlinks it). */
  private async waitForVanish(): Promise<void> {
    const deadline = Date.now() + VANISH_WINDOW_MS
    while (await exists(this.socketPath) && Date.now() < deadline) {
      await sleep(START_RETRY_MS)
    }
  }
}

/** The variables sshd sets: any of them means the user is not (necessarily) at this Mac's screen. */
const SSH_VARS = ['SSH_CONNECTION', 'SSH_TTY', 'SSH_CLIENT'] as const
const TMUX_TIMEOUT_MS = 1_000

/**
 * What `tmux show-environment SSH_CONNECTION` prints for the session of this pane (`SSH_CONNECTION=…` when the
 * session was last attached over SSH, `-SSH_CONNECTION` once a local client attached since), or null when tmux
 * cannot tell. Injectable for tests.
 */
export type TmuxProbe = (env: NodeJS.ProcessEnv) => string | null

let tmuxCache: { tmux: string; out: string | null } | null = null

/** The real probe: tmux with the allow-listed environment plus this pane's TMUX (its server socket); cached per process. */
export function tmuxSessionSsh(env: NodeJS.ProcessEnv): string | null {
  const tmux = env['TMUX']
  if (tmux === undefined || tmux === '') return null
  if (tmuxCache !== null && tmuxCache.tmux === tmux) return tmuxCache.out
  const out = tmuxSessionSshNow(env)
  tmuxCache = { tmux, out }
  return out
}

/**
 * The same probe, never cached: for a long-running client, whose tmux session may be detached at the Mac
 * and re-attached over SSH (or the other way round) while it runs.
 */
export function tmuxSessionSshNow(env: NodeJS.ProcessEnv): string | null {
  const tmux = env['TMUX']
  if (tmux === undefined || tmux === '') return null
  try {
    const r = spawnSync('tmux', ['show-environment', 'SSH_CONNECTION'], {
      env: helperEnv({ TMUX: tmux }), encoding: 'utf8', timeout: TMUX_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'],
    })
    return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : null
  } catch {
    return null
  }
}

/**
 * `caller.gui`: false when SSH_CONNECTION, SSH_TTY or SSH_CLIENT is set (even to an empty string), or when this is a
 * tmux pane whose session environment holds SSH_CONNECTION (a session re-attached over SSH: the pane's shell kept
 * the environment of the local attach and has no SSH_* variables); true otherwise. Over SSH the agent must never put
 * its Touch ID panel on the Mac's screen; it answers needs_unlock and the passphrase is typed on this terminal
 * instead (docs/m2-design.md §4).
 */
export function guiSession(env: NodeJS.ProcessEnv = process.env, tmux: TmuxProbe = tmuxSessionSsh): boolean {
  if (!SSH_VARS.every(name => env[name] === undefined)) return false
  const t = env['TMUX']
  if (t !== undefined && t !== '') {
    const out = tmux(env)
    if (out !== null && /^SSH_CONNECTION=/m.test(out)) return false
  }
  return true
}

/**
 * cwd = fs.realpath(process.cwd()); repo = detectRepo(cwd); tty = hasTty(); command ?? []; pid = process.pid;
 * gui = guiSession() (SSH variables, or a tmux session attached over SSH), always set; client 'cli'. Self-reported:
 * the agent never trusts any of it for identity (it reads the kernel's, ARCHITECTURE §8).
 */
export async function currentCaller(command?: string[]): Promise<CallerContext> {
  let cwd: string
  try {
    cwd = await fs.realpath(process.cwd())
  } catch (e) {
    throw new SecretsError('io', `cannot resolve the current directory (${errnoCode(e)})`)
  }
  const repo = await detectRepo(cwd)
  return { pid: process.pid, cwd, repo, command: command ? [...command] : [], tty: hasTty(), gui: guiSession(), client: 'cli' }
}
