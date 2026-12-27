/**
 * Spawn a child with secrets in its environment, masking its output (ARCHITECTURE "Run and masking"). Owner: cli.
 * - Empty command → SecretsError('invalid_request', 'no command given').
 * - env: process.env minus TOKEN_ENV (LOCKET_TOKEN), then the runtime variables the launcher handed over (takeLauncherEnv),
 *   then injected values, then inject_as, then NESTED_MARKER=<env> (last wins). passThrough removes TOKEN_ENV and
 *   restores the handed-over runtime variables too, and changes nothing else.
 * - stdio: stdin always inherited. stdout and stderr decided per stream (maskedStreams): a masked stream is a pipe from
 *   the child whose data goes through its own Masker (run/mask.ts) to the parent's fd; an unmasked one is inherited
 *   (byte for byte, TTY semantics kept). A stream is masked when masking is on (no --no-mask), there is something to
 *   mask (at least one pattern), and either that fd of `locket` is not a TTY or the run response's `agent` is
 *   non-null (an AI agent may read a terminal it drives, such as a tmux pane).
 * - Masked relay (relayMasked): written with backpressure (pause the pipe on a full write, resume on drain); after
 *   MASK_IDLE_FLUSH_MS without data from the child the masker's idle() output is written, after MASK_IDLE_RELEASE_MS
 *   its release() output, so a program waiting for input is never held up more than a second. EPIPE (or any error)
 *   on the parent's fd stops that relay and destroys the read side, so the child gets EPIPE/SIGPIPE itself;
 *   supervision continues and the exit code is still mirrored. The patterns are copies of the values: zeroed when
 *   the run ends.
 * - Resolve with the child's exit code, or 128+signal number if signalled, once the child has exited and every masked
 *   pipe reached EOF and was written out (shell-pipeline semantics: a background process holding a pipe keeps the
 *   run waiting; `--no-mask` avoids that). Signal forwarding stops when the child exits.
 * - Signals while the child runs: SIGTERM/SIGHUP are always forwarded. SIGINT is forwarded only when the terminal
 *   cannot have delivered it to the child itself. The child runs in the parent's process group, so a Ctrl-C typed
 *   at the terminal reaches both, and forwarding that one would deliver it twice (many dev servers force-quit on
 *   a second SIGINT). Rule, decided per SIGINT (shouldForwardSigint):
 *     - the parent shares a terminal with the child, i.e. it has a controlling terminal and its process group is
 *       that terminal's foreground group (asked of `ps -o tpgid= -o pgid=`) → IGNORED: the child got its own copy.
 *       This holds even when stdin/stdout are redirected or piped (`concurrently`, `| tee`) in a terminal.
 *     - otherwise → FORWARDED: no controlling terminal (pm2, launchd, CI, docker without -t, an IDE without a
 *       pty) or a background job, so the signal cannot have come from a Ctrl-C at the terminal (`kill -INT <pid>`).
 *     - `ps` cannot answer → the TTY check decides: forwarded when neither stdin nor stdout is a TTY, else ignored.
 *   Limit: while the parent is in a terminal's foreground, a SIGINT sent to its pid alone looks like a Ctrl-C and
 *   is ignored; supervisors that can choose should send SIGTERM, which is always forwarded.
 * - Helper processes (not the user's command) get helperEnv(): an allow-list (PATH, HOME, USER, LOGNAME, SHELL,
 *   TMPDIR, LANG, LC_*), never process.env, so values injected by an enclosing `locket run` and NESTED_MARKER do
 *   not reach the auto-started agent, pbcopy, the clipboard clearer or `ps`; nor does any NODE_* variable.
 * - The packaged launcher moves NODE_*, OPENSSL_*, DYLD_* and ICU_DATA into LOCKET_CHILD_<name>.
 *   takeLauncherEnv removes those from the CLI environment and restores them only for the user's command.
 * - Never sets a denied variable (denied-names.ts): an injected entry or an inject_as with such a name (an agent of an
 *   older version could return one) → SecretsError before anything is printed or spawned; the agent refuses such a run
 *   itself before asking for approval.
 * - Zero every injected Buffer right after spawn returns.
 * - Output (stderr, unless quiet), before spawning. This is the only place missing-entry warnings are printed (the
 *   unlock header in cli/unlock.ts does not repeat them), so `run -q` suppresses them here:
 *     each missing: ui.warn(`${name} has no ${env} entry (has: a, b)`)   (omit the parenthesis when `has` is empty)
 *     injected.length === 0: ui.warn(`no secrets in ${project} [${env}]  (locket ls)`)
 *     else: `→ ${n} secret${n === 1 ? '' : 's'} from ${project} [${ui.envLabel(env)}] into ${shellJoin(command)}`
 *           + ` (token)` when outcome is 'token' + ` (output masked: AI agent)` when the agent flag masks a TTY stream
 */
import { execFile, spawn } from 'node:child_process'
import type { StdioOptions } from 'node:child_process'
import os from 'node:os'
import type { Readable } from 'node:stream'
import tty from 'node:tty'
import type { ProjectLabel } from '../protocol.js'
import type { Environment, InjectedValue, MissingEntry } from '../types.js'
import { MASK_IDLE_FLUSH_MS, MASK_IDLE_RELEASE_MS, NESTED_MARKER, SecretsError, TOKEN_ENV } from '../types.js'
import { DENIED_NAME_RULE, deniedEnvName } from '../denied-names.js'
import { ui } from '../ui.js'
import { shellJoin } from '../resolve.js'
import { Masker, maskPatterns } from './mask.js'
import type { MaskPattern } from './mask.js'

export interface RunOptions {
  /** The project the run response names (banner). */
  project: ProjectLabel
  env: string
  environment: Environment
  quiet?: boolean
  missing?: MissingEntry[]
  /** Masking on (default). `--no-mask` → false: both streams inherited. */
  mask?: boolean
  /** The run response's `agent` ("claude (4242)"): non-null masks terminal streams too. */
  agent?: string | null
  /** The run response's `outcome`: 'token' adds ` (token)` to the banner. */
  outcome?: 'prompt' | 'grant' | 'token' | 'none'
  /** Extra (tests): the parent's side of stdout/stderr. */
  stdio?: RunStdio
}

/** Extra (tests): what the runner treats as its own fd 1 and fd 2. Default: tty.isatty, process.stdout/stderr. */
export interface RunStdio {
  isatty?: (fd: 1 | 2) => boolean
  stdout?: NodeJS.WritableStream
  stderr?: NodeJS.WritableStream
}

/** The launcher's prefix (module header): LOCKET_CHILD_NODE_OPTIONS holds the user's NODE_OPTIONS. */
export const LAUNCHER_ENV_PREFIX = 'LOCKET_CHILD_'
/** What the launcher moves, and so the only names handed back. */
const HANDED_OVER_NAME = /^(?:(?:NODE|OPENSSL|DYLD)_[A-Za-z0-9_]*|ICU_DATA)$/
/** The runtime variables taken from the launcher's LOCKET_CHILD_* (takeLauncherEnv), for `locket run` children. */
let handedOver: Record<string, string> = {}

/**
 * At CLI startup (cli/main.ts, before any command): remove every LOCKET_CHILD_* variable from `env` and keep
 * the supported runtime settings under their own names for childBaseEnv (any other name is dropped: the launcher never makes one).
 * Replaces what an earlier call kept. Returns the names kept.
 */
export function takeLauncherEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const kept: Record<string, string> = {}
  for (const key of Object.keys(env)) {
    if (!key.startsWith(LAUNCHER_ENV_PREFIX)) continue
    const name = key.slice(LAUNCHER_ENV_PREFIX.length)
    const value = env[key]
    delete env[key]
    if (value !== undefined && HANDED_OVER_NAME.test(name)) kept[name] = value
  }
  handedOver = kept
  return Object.keys(kept)
}

/** Names a helper process may inherit; LC_* is matched by LOCALE_VAR. Nothing else, ever (see helperEnv). */
const HELPER_ENV_NAMES: ReadonlySet<string> = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG'])
const LOCALE_VAR = /^LC_[A-Z_]+$/

/**
 * The environment for a helper process the CLI spawns for itself (the auto-started agent, pbcopy, the clipboard
 * clearer, `ps`): PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, LANG and LC_* copied from process.env, then `extra`.
 * Never spreads process.env: inside `locket run -- zsh` it holds every injected plaintext value and
 * NESTED_MARKER, and a detached helper would carry them in its environ (`ps -E`) long after the shell exits.
 * LANG/LC_* matter to pbcopy/pbpaste, which pick the text encoding from the locale.
 */
export function helperEnv(extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, v] of Object.entries(process.env)) {
    if (v !== undefined && (HELPER_ENV_NAMES.has(name) || LOCALE_VAR.test(name))) out[name] = v
  }
  return { ...out, ...extra }
}

/** `ps -o tpgid= -o pgid=` for this process: its controlling terminal's foreground group (<= 0: none) and its own. */
export interface TerminalGroups {
  tpgid: number
  pgid: number
}

/**
 * The SIGINT rule (module header): ignore when this process is in the foreground process group of its controlling
 * terminal (the terminal delivered the same Ctrl-C to the child); forward otherwise. `groups` is null when `ps`
 * could not tell; then forward only when neither stdin nor stdout is a TTY.
 */
export function shouldForwardSigint(groups: TerminalGroups | null, stdinIsTty: boolean, stdoutIsTty: boolean): boolean {
  if (groups !== null) return !(groups.tpgid > 0 && groups.tpgid === groups.pgid)
  return !stdinIsTty && !stdoutIsTty
}

/** Inputs of the per-stream decision. */
export interface StreamMaskingInput {
  /** Masking on (no --no-mask). */
  mask: boolean
  /** The run response's agent. */
  agent: string | null
  /** How many patterns the injected values yield (0: nothing could be masked). */
  patterns: number
  stdoutIsTty: boolean
  stderrIsTty: boolean
}

export interface StreamMasking {
  stdout: boolean
  stderr: boolean
  /** An agent in the chain forced masking onto a terminal stream: the banner says so. */
  agentOnTty: boolean
}

/**
 * Which of stdout/stderr go through a Masker (module header). Pure: a stream is masked when masking is on, there is
 * a pattern, and its fd is not a TTY or an agent is in the requester's chain.
 */
export function maskedStreams(input: StreamMaskingInput): StreamMasking {
  const on = input.mask && input.patterns > 0
  const agent = input.agent !== null
  const stdout = on && (!input.stdoutIsTty || agent)
  const stderr = on && (!input.stderrIsTty || agent)
  return { stdout, stderr, agentOnTty: (stdout && input.stdoutIsTty) || (stderr && input.stderrIsTty) }
}

/** Ask `ps` for this process's terminal groups; null when it cannot answer. Never touches the terminal. */
function terminalGroups(): Promise<TerminalGroups | null> {
  return new Promise(resolve => {
    const args = ['-o', 'tpgid=', '-o', 'pgid=', '-p', String(process.pid)]
    execFile('/bin/ps', args, { env: helperEnv(), timeout: 2_000 }, (err, stdout) => {
      if (err) { resolve(null); return }
      const [tpgid, pgid] = String(stdout).trim().split(/\s+/).map(w => Number.parseInt(w, 10))
      resolve(tpgid !== undefined && pgid !== undefined && Number.isInteger(tpgid) && Number.isInteger(pgid) ? { tpgid, pgid } : null)
    })
  })
}

/** Overwrite a Buffer with zeros. Local so this module does not depend on crypto/ (same semantics as crypto.zero). */
function zeroBuffer(buf: Buffer | undefined | null): void {
  if (buf && buf.length > 0) buf.fill(0)
}

function noCommand(): SecretsError {
  return new SecretsError('invalid_request', 'no command given')
}

/** The stderr lines printed before the child starts. Never prints a value. */
function printPreamble(command: string[], injected: InjectedValue[], opts: RunOptions, agentOnTty: boolean): void {
  for (const m of opts.missing ?? []) {
    const has = m.has.length > 0 ? ` (has: ${m.has.join(', ')})` : ''
    ui.warn(`${m.name} has no ${opts.env} entry${has}`)
  }
  if (injected.length === 0) {
    ui.warn(`no secrets in ${opts.project.name} [${ui.envLabel(opts.env)}]  (locket ls)`)
    return
  }
  const n = injected.length
  const token = opts.outcome === 'token' ? ' (token)' : ''
  const masked = agentOnTty ? ' (output masked: AI agent)' : ''
  ui.info(`→ ${n} secret${n === 1 ? '' : 's'} from ${opts.project.name} [${ui.envLabel(opts.env)}] into ${shellJoin(command)}${token}${masked}`)
}

/** Exit status the way a shell reports it: the code, or 128 + signal number. */
function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  if (signal !== null) return 128 + (os.constants.signals[signal] ?? 0)
  return code ?? 1
}

function spawnFailure(command: string[], err: NodeJS.ErrnoException): SecretsError {
  const name = command[0] ?? ''
  switch (err.code) {
    case 'ENOENT': return new SecretsError('io', `command not found: ${name}`)
    case 'EACCES': return new SecretsError('io', `permission denied: ${name}`)
    default: return new SecretsError('io', `cannot run ${name}: ${err.code ?? err.message}`)
  }
}

/**
 * Relay one masked stream: `source` (the child's pipe) through `masker` into `sink` (the parent's fd), with
 * backpressure and the idle/release timers (module header). Resolves once the source ended and the last bytes were
 * written out, or once the sink failed (EPIPE: the source is destroyed so the child gets EPIPE/SIGPIPE). Never rejects.
 */
export function relayMasked(source: Readable, sink: NodeJS.WritableStream, masker: Masker): Promise<void> {
  return new Promise<void>(resolve => {
    let stopped = false
    let ending = false
    let finished = false
    let waitingDrain = false
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let releaseTimer: ReturnType<typeof setTimeout> | undefined

    const clearTimers = (): void => {
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (releaseTimer !== undefined) clearTimeout(releaseTimer)
      idleTimer = undefined
      releaseTimer = undefined
    }
    const done = (): void => {
      if (finished) return
      finished = true
      clearTimers()
      source.off('data', onData)
      source.off('end', onEnd)
      source.off('close', onEnd)
      source.off('error', onEnd)
      sink.off('drain', onDrain)
      // A failed write calls back first and emits 'error' on a later tick: keep listening until that has happened.
      setImmediate(() => { sink.off('error', onSinkError) })
      resolve()
    }
    const stop = (): void => {
      if (stopped) return
      stopped = true
      clearTimers()
      source.destroy()
      done()
    }
    const onSinkError = (): void => { stop() }
    const onDrain = (): void => {
      waitingDrain = false
      if (!stopped && !finished) source.resume()
    }
    const sinkUsable = (): boolean => {
      const s = sink as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean }
      return s.writable !== false && s.destroyed !== true && s.writableEnded !== true
    }
    const write = (bytes: Buffer): void => {
      if (bytes.length === 0 || stopped) return
      if (!sinkUsable()) { stop(); return }
      if (!sink.write(bytes) && !waitingDrain) {
        waitingDrain = true
        source.pause()
        sink.once('drain', onDrain)
      }
    }
    const arm = (): void => {
      clearTimers()
      if (masker.held === 0) return
      idleTimer = setTimeout(() => {
        idleTimer = undefined
        write(masker.idle())
        if (masker.held === 0) clearTimers()
      }, MASK_IDLE_FLUSH_MS)
      releaseTimer = setTimeout(() => {
        releaseTimer = undefined
        write(masker.release())
      }, MASK_IDLE_RELEASE_MS)
    }
    const onData = (chunk: Buffer | string): void => {
      if (stopped) return
      write(masker.write(typeof chunk === 'string' ? Buffer.from(chunk) : chunk))
      if (!stopped) arm()
    }
    const onEnd = (): void => {
      if (finished || ending) return
      ending = true
      clearTimers()
      const rest = masker.end()
      if (stopped || !sinkUsable()) { done(); return }
      // The callback runs once everything queued before it reached the fd (or the sink failed).
      sink.write(rest.length > 0 ? rest : '', () => done())
    }

    sink.on('error', onSinkError)
    source.on('data', onData)
    source.once('end', onEnd)
    source.once('close', onEnd)
    source.once('error', onEnd)
  })
}

interface MaskedOutput {
  patterns: MaskPattern[]
  stdout: NodeJS.WritableStream | null   // null: inherited
  stderr: NodeJS.WritableStream | null
}

/**
 * Spawn and wait. While the child runs the parent forwards SIGTERM/SIGHUP, and forwards SIGINT only when the terminal
 * cannot have delivered it to the child (shouldForwardSigint, module header). `afterSpawn` runs synchronously right
 * after spawn() returns (the caller zeroes its Buffers there).
 */
function spawnAndWait(
  command: string[], env: NodeJS.ProcessEnv, afterSpawn: () => void,
  output: MaskedOutput | null = null,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const [file, ...args] = command
    if (file === undefined) { reject(noCommand()); return }
    const stdio: StdioOptions = ['inherit', output?.stdout ? 'pipe' : 'inherit', output?.stderr ? 'pipe' : 'inherit']
    const child = spawn(file, args, { stdio, env })
    afterSpawn()

    const relays: Promise<void>[] = []
    if (output !== null) {
      if (output.stdout && child.stdout) relays.push(relayMasked(child.stdout, output.stdout, new Masker(output.patterns)))
      if (output.stderr && child.stderr) relays.push(relayMasked(child.stderr, output.stderr, new Masker(output.patterns)))
    }

    let settled = false
    let exited = false
    const onSigint = (): void => {
      // isatty(fd), not process.stdin: creating the stdin stream could start reading what belongs to the child.
      void terminalGroups().then(groups => {
        if (!exited && shouldForwardSigint(groups, tty.isatty(0), tty.isatty(1))) child.kill('SIGINT')
      })
    }
    const onSigterm = (): void => { child.kill('SIGTERM') }
    const onSighup = (): void => { child.kill('SIGHUP') }
    process.on('SIGINT', onSigint)
    process.on('SIGTERM', onSigterm)
    process.on('SIGHUP', onSighup)

    const childGone = (): void => {
      if (exited) return
      exited = true
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
      process.off('SIGHUP', onSighup)
    }
    child.once('error', (err: NodeJS.ErrnoException) => {
      childGone()
      child.stdout?.destroy()
      child.stderr?.destroy()
      if (!settled) { settled = true; reject(spawnFailure(command, err)) }
    })
    child.once('exit', (code, signal) => {
      childGone()
      void Promise.all(relays).then(() => {
        if (!settled) { settled = true; resolve(exitStatus(code, signal)) }
      })
    })
  })
}

/** The CLI's own guard (module header): never set a denied variable, whatever the agent returned. */
function refuseDeniedVariables(injected: InjectedValue[], opts: RunOptions): void {
  const names = injected.map(i => i.name).filter(n => deniedEnvName(n) !== null)
  if (names.length > 0) {
    throw new SecretsError(
      'invalid_name',
      `${names.join(', ')} in ${opts.project.name} [${opts.env}] cannot be injected by locket run (nothing was run)\n${DENIED_NAME_RULE}`,
      [`locket mv ${shellJoin([names[0]!])} NEW_NAME --env ${opts.env}  # rename it`, `locket rm ${shellJoin([names[0]!])} --env ${opts.env}  # or remove it`],
    )
  }
  const injectAs = opts.environment.inject_as
  if (injectAs !== undefined && injectAs !== '' && deniedEnvName(injectAs) !== null) {
    throw new SecretsError(
      'invalid_request',
      `environment ${opts.env} of ${opts.project.name} sets ${injectAs} (inject_as), which locket run does not set (nothing was run)\n${DENIED_NAME_RULE}`,
      [`locket env add ${opts.env} --no-inject-as`],
    )
  }
}

/**
 * process.env without TOKEN_ENV (a token presented to `locket run` never reaches the child), with the NODE_*
 * variables the launcher handed over (takeLauncherEnv) back under their own names.
 */
function childBaseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...handedOver }
  delete env[TOKEN_ENV]
  return env
}

export async function runWithSecrets(command: string[], injected: InjectedValue[], opts: RunOptions): Promise<number> {
  let patterns: MaskPattern[] = []

  try {
    if (command.length === 0) throw noCommand()
    refuseDeniedVariables(injected, opts)

    const isatty = opts.stdio?.isatty ?? ((fd: 1 | 2) => tty.isatty(fd))
    const mask = opts.mask !== false
    if (mask) patterns = maskPatterns(injected)
    const streams = maskedStreams({
      mask, agent: opts.agent ?? null, patterns: patterns.length, stdoutIsTty: isatty(1), stderrIsTty: isatty(2),
    })
    if (!opts.quiet) printPreamble(command, injected, opts, streams.agentOnTty)

    const env = childBaseEnv()
    for (const inj of injected) env[inj.name] = inj.value.toString('utf8')
    if (opts.environment.inject_as) env[opts.environment.inject_as] = opts.env
    env[NESTED_MARKER] = opts.env

    const output: MaskedOutput | null = streams.stdout || streams.stderr
      ? {
          patterns,
          stdout: streams.stdout ? (opts.stdio?.stdout ?? process.stdout) : null,
          stderr: streams.stderr ? (opts.stdio?.stderr ?? process.stderr) : null,
        }
      : null
    return await spawnAndWait(command, env, () => {
      for (const inj of injected) zeroBuffer(inj.value)
    }, output)
  } finally {
    // Also covers the paths where spawn never happened (invalid or missing command).
    for (const inj of injected) zeroBuffer(inj.value)
    for (const p of patterns) zeroBuffer(p.bytes)
  }
}

/**
 * If NESTED_MARKER is set in process.env: when explicitEnv is given and differs → SecretsError('nested_env_mismatch',
 * `nested run with a different environment (running inside ${marker}, --env ${explicit} requested)`); else return
 * the marker env. Not set → null.
 */
export function nestedEnv(explicitEnv?: string): string | null {
  const marker = process.env[NESTED_MARKER]
  if (marker === undefined || marker === '') return null
  if (explicitEnv !== undefined && explicitEnv !== marker) {
    throw new SecretsError(
      'nested_env_mismatch',
      `nested run with a different environment (running inside ${marker}, --env ${explicitEnv} requested)`,
    )
  }
  return marker
}

/**
 * Pass-through for nested runs: ALWAYS writes `↪ nested run [${env}]: secrets already loaded, passing through` to
 * stderr (not suppressible) and `! --only/--strict are ignored in a nested run` when `ignoredFlags`; then spawns
 * the command with the current environment minus TOKEN_ENV and returns its exit code. Output is not masked here:
 * the enclosing run already masks the streams this child writes to.
 */
export async function passThrough(command: string[], env: string, ignoredFlags: boolean): Promise<number> {
  if (command.length === 0) throw noCommand()
  ui.info(`↪ nested run [${env}]: secrets already loaded, passing through`)
  if (ignoredFlags) ui.warn('--only/--strict are ignored in a nested run')
  return spawnAndWait(command, childBaseEnv(), () => { /* nothing injected, nothing to zero */ })
}
