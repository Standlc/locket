#!/usr/bin/env node
/**
 * CLI entrypoint (`locket`). Owner: CLI. Wires the commander commands of ./commands/*.ts (ARCHITECTURE §16).
 *
 * Every command builds its CallerContext through cliContext() (AgentClient.connect auto-starts the agent), sends
 * through cli/unlock.ts send() (approval loop, LOCKET_TOKEN for `run`), and ends via exitCodeFor on SecretsError
 * (printed with ui.error), 130 silently on `cancelled`, 2 on commander usage errors.
 *
 * Bare `locket`: on a terminal (stdout is a TTY) it opens the window, or prints the CLI summary over SSH or when no
 * window is available (commands/window.ts); without a terminal it prints the help, whose first line is `open the
 * window: locket window`. Values never appear on argv: `add`/`edit` refuse positional values.
 *
 * `run(argv)` returns the exit code instead of exiting, so tests drive the whole program in-process. Commands reach
 * the outside world only through `CliDeps`, which tests replace with fakes. The real entry at the bottom runs only
 * when this file is the main module (dist, or tsx), takes the launcher's runtime environment hand-over out of process.env
 * (run/spawn.ts takeLauncherEnv), flushes stdout/stderr and exits. A reader that goes away
 * (`locket log | head -1`) ends the program quietly with exit 0 (EPIPE), except while `run` supervises a child,
 * whose exit code is still mirrored.
 */
import { ignoreInspectorSignal, requirePackagedNodeArgs, watchInspector } from '../agent/inspector-guard.js'
import { PACKAGED } from '../native/signing.js'
import { nativePartsDisabled } from '../bundle.js'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Command, CommanderError } from 'commander'
import type { Request, Response } from '../protocol.js'
import type { VaultFile } from '../types.js'
import { SecretsError, exitCodeFor, EXIT } from '../types.js'
import { ui } from '../ui.js'
import { getAvailableUpdate, type AvailableUpdate } from '../updates.js'
import { AgentClient, guiSession } from '../agent/client.js'
import type { AgentPresence } from '../agent/client.js'
import type { ClientOptions } from '../agent/client.js'
import type { CliContext } from './context.js'
import { agentCommand, cliContext } from './context.js'
import type { SendOptions } from './unlock.js'
import { send, expect } from './unlock.js'
import { confirm, hasTty, readSecret, readStdin } from '../prompt/tty.js'
import { copyToClipboard } from '../clipboard.js'
import type { ClipboardMethod } from '../clipboard.js'
import { nestedEnv, passThrough, runWithSecrets, takeLauncherEnv } from '../run/spawn.js'
import { readVaultFile } from '../vault/index.js'
import { Helper, findHelper } from '../native/helper.js'
import { launchWindow, windowAvailable } from '../window/launch.js'
import { homeDir } from '../paths.js'
import { register as registerWindow, bareSecrets, HELP_FIRST_LINE } from './commands/window.js'
import { register as registerSetup } from './commands/setup.js'
import { register as registerSecrets } from './commands/secrets.js'
import { register as registerTransfer } from './commands/transfer.js'
import { register as registerRun } from './commands/run.js'
import { register as registerRequest } from './commands/request.js'
import { register as registerProject } from './commands/project.js'
import { register as registerEnv } from './commands/env.js'
import { register as registerGrants } from './commands/grants.js'
import { register as registerLog } from './commands/log.js'
import { register as registerAgent } from './commands/agent.js'
import { register as registerSkill } from './commands/skill.js'

/** Everything a command needs from outside: injectable so tests never spawn an agent, open /dev/tty or a window. */
export interface CliDeps {
  cliContext: (command?: string[]) => Promise<CliContext>
  send: (client: AgentClient, req: Request, opts?: SendOptions) => Promise<Response>
  expect: <T extends Response['type']>(res: Response, type: T) => Extract<Response, { type: T }>
  readSecret: (label: string) => Promise<Buffer>
  confirm: (label: string, dflt?: boolean) => Promise<boolean>
  readStdin: () => Promise<Buffer>
  /** /dev/tty can be opened (prompts and confirmations possible): "on a TTY" in ARCHITECTURE §13. */
  hasTty: () => boolean
  /** process.stdin is a terminal (otherwise `add` reads the value from stdin). */
  stdinIsTty: () => boolean
  /** process.stdout is a terminal (bare `locket` opens the window only then; `get --reveal` appends a newline). */
  stdoutIsTty: () => boolean
  stderrIsTty: () => boolean
  checkForUpdate: (home: string) => Promise<AvailableUpdate | null>
  copyToClipboard: (value: Buffer, clearAfterSeconds: number) => Promise<ClipboardMethod | void>
  runWithSecrets: typeof runWithSecrets
  passThrough: typeof passThrough
  nestedEnv: typeof nestedEnv
  /** The words after the first `--` when the command is `run`; null when there was no `--`. */
  tail: string[] | null
  /** Ends the program with this exit code (throws; `run()` turns it into its return value). */
  exit: (code: number) => never
  /** stdout sink: data only (tables, request's KEY=value lines, export, plans). Messages go through ui.* (stderr). */
  out: (text: string) => void
  now: () => number
  /** The state directory (LOCKET_HOME or the default), without contacting the agent. */
  home: () => string
  /** caller.gui for this process: false over SSH (guiSession()). */
  gui: () => boolean
  /** AgentClient.presence: never starts an agent. */
  agentPresence: (home: string) => Promise<AgentPresence>
  /** AgentClient.stopUnauthenticated: asks an agent this build cannot authenticate to exit (`agent stop` only). */
  stopUnauthenticated: (home: string) => Promise<void>
  connect: (opts: ClientOptions) => Promise<AgentClient>
  /** The helper this CLI would use (findHelper), for `doctor`; `disabled` when LOCKET_HELPER=none. */
  locateHelper: () => { helper: Helper | null; disabled: boolean }
  windowAvailable: typeof windowAvailable
  launchWindow: typeof launchWindow
  agentCommand: () => string[]
  /** The vault file's plaintext header without the agent (agent status, doctor, log): format and protectors. */
  readVaultFile: (p: string) => Promise<VaultFile>
}

/** Thrown by `deps.exit` so `run()` can return the code. */
class CliExit {
  constructor(public readonly code: number) {}
}

function readPackage(): { version: string; githubReleaseUpdates: boolean } {
  try {
    const pkg = createRequire(import.meta.url)('../../package.json') as { version?: unknown; githubReleaseUpdates?: unknown }
    if (typeof pkg.version === 'string') return { version: pkg.version, githubReleaseUpdates: pkg.githubReleaseUpdates === true }
  } catch {
    // A missing package has neither a known version nor a release channel.
  }
  return { version: '0.0.0', githubReleaseUpdates: false }
}
const pkg = readPackage()

/** Children currently supervised by `run` (spawn or pass-through): an EPIPE must not end the parent under them. */
let supervising = 0

function supervised<A extends unknown[], R>(fn: (...args: A) => Promise<R>): (...args: A) => Promise<R> {
  return async (...args) => {
    supervising++
    try {
      return await fn(...args)
    } finally {
      supervising--
    }
  }
}

/** findHelper() as a Helper, or why there is none. */
export function locateHelper(env: NodeJS.ProcessEnv = process.env): { helper: Helper | null; disabled: boolean } {
  if (nativePartsDisabled(env)) return { helper: null, disabled: true }
  const found = findHelper(env)
  return { helper: found === null ? null : new Helper(found), disabled: false }
}

function defaultDeps(tail: string[] | null): CliDeps {
  return {
    cliContext,
    send,
    expect,
    readSecret,
    confirm,
    readStdin,
    hasTty,
    stdinIsTty: () => process.stdin.isTTY === true,
    stdoutIsTty: () => process.stdout.isTTY === true,
    stderrIsTty: () => process.stderr.isTTY === true,
    checkForUpdate: async home => pkg.githubReleaseUpdates ? getAvailableUpdate(pkg.version, home) : null,
    copyToClipboard: (value, seconds) => copyToClipboard(value, seconds),
    runWithSecrets: supervised(runWithSecrets),
    passThrough: supervised(passThrough),
    nestedEnv,
    tail,
    exit: code => { throw new CliExit(code) },
    out: text => { process.stdout.write(text) },
    now: Date.now,
    home: homeDir,
    gui: () => guiSession(),
    agentPresence: home => AgentClient.presence({ home }),
    stopUnauthenticated: home => AgentClient.stopUnauthenticated(home),
    connect: opts => AgentClient.connect(opts),
    locateHelper: () => locateHelper(),
    windowAvailable,
    launchWindow,
    agentCommand,
    readVaultFile,
  }
}

/**
 * `locket run [flags] -- cmd args…`: everything after the first `--` is the child command and must never be
 * parsed by commander (the child's own `--env` or `-q` belong to the child). Returns commander's argv and the tail.
 */
export function splitRunArgv(argv: string[]): { head: string[]; tail: string[] | null } {
  if (argv[0] !== 'run') return { head: argv, tail: null }
  const i = argv.indexOf('--')
  if (i < 0) return { head: argv, tail: null }
  return { head: argv.slice(0, i), tail: argv.slice(i + 1) }
}

export function createProgram(deps: CliDeps): Command {
  const program = new Command()
  program
    .name('locket')
    .description('Development secrets in a locally encrypted vault, per project and environment, injected into one process. Values never travel on argv.')
    .version(pkg.version, '-V, --version', 'print the version')
    .exitOverride()
    .configureOutput({
      writeOut: s => { process.stdout.write(s) },
      writeErr: s => { process.stderr.write(s) },
    })
    .addHelpText('before', HELP_FIRST_LINE + '\n')
  registerWindow(program, deps)
  registerSetup(program, deps)
  registerSecrets(program, deps)
  registerTransfer(program, deps)
  registerRun(program, deps)
  registerRequest(program, deps)
  registerProject(program, deps)
  registerEnv(program, deps)
  registerGrants(program, deps)
  registerLog(program, deps)
  registerAgent(program, deps)
  registerSkill(program, deps)
  return program
}

/**
 * Run the CLI on `argv` (without node and script) and return the exit code. Never calls process.exit.
 * SecretsError → ui.error + exitCodeFor(code); 'cancelled' → 130 silently; commander usage errors → 2;
 * anything else → "error: internal: <message>" and 1.
 */
export async function run(argv: string[], overrides: Partial<CliDeps> = {}): Promise<number> {
  const { head, tail } = splitRunArgv(argv)
  const deps: CliDeps = { ...defaultDeps(tail), ...overrides }
  const program = createProgram(deps)
  const quiet = head[0] === 'run' && (head.includes('-q') || head.includes('--quiet'))
  const interactive = deps.stdinIsTty() && deps.stdoutIsTty() && deps.stderrIsTty()
  // Start the bounded check alongside the command. Print only once its output and prompts have finished.
  const update = interactive && head[0] !== 'skill' && !quiet && deps.nestedEnv() === null
    ? deps.checkForUpdate(deps.home()).catch(() => null)
    : null
  let code: number = EXIT.ok
  try {
    if (head.length === 0) {
      if (deps.stdoutIsTty()) code = await bareSecrets(deps)
      else program.outputHelp()
    } else {
      await program.parseAsync(head, { from: 'user' })
    }
  } catch (e) {
    code = exitCodeForError(e)
  }
  if (code === EXIT.ok && update !== null) {
    const release = await update
    if (release !== null) {
      ui.info(`Locket ${release.version} is available. Open Locket from Applications on your Mac and choose Locket → Check for Updates…`)
    }
  }
  return code
}

function exitCodeForError(e: unknown): number {
  if (e instanceof CliExit) return e.code
  if (e instanceof CommanderError) {
    // help / version already printed; usage errors already reported by commander on stderr
    return e.exitCode === 0 ? EXIT.ok : EXIT.usage
  }
  if (e instanceof SecretsError) {
    if (e.code === 'cancelled') return EXIT.cancelled
    ui.error(e.message, e.hints)
    return exitCodeFor(e.code)
  }
  const message = e instanceof Error ? e.message : String(e)
  ui.error(`internal: ${message}`)
  return EXIT.error
}

/** True when this module is the process entry (node dist/cli/main.js, a bin symlink to it, or tsx src/cli/main.ts). */
function isEntry(): boolean {
  const script = process.argv[1]
  if (script === undefined) return false
  let real = script
  try { real = fs.realpathSync(script) } catch { /* keep as given */ }
  return pathToFileURL(real).href === import.meta.url || pathToFileURL(script).href === import.meta.url
}

/**
 * Listen for write errors on stdout/stderr: EPIPE (the reader went away) calls `handler` instead of crashing with
 * Node's "Unhandled 'error' event"; any other error is rethrown.
 */
export function onEpipe(streams: NodeJS.WritableStream[], handler: () => void): void {
  for (const stream of streams) {
    stream.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code !== 'EPIPE') throw e
      handler()
    })
  }
}

/** Wait until everything queued on the stream reached the OS (stdout is asynchronous on pipes on macOS). */
function flush(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise(resolve => {
    try {
      stream.write('', () => resolve())
    } catch {
      resolve()
    }
  })
}

if (isEntry()) {
  if (PACKAGED) {
    requirePackagedNodeArgs('CLI')
    ignoreInspectorSignal()
    watchInspector(250, 'CLI')
  }
  // The app's launcher moved the user's runtime variables to LOCKET_CHILD_*: out of this process's environment,
  // back only in the commands `locket run` starts (run/spawn.ts).
  takeLauncherEnv()
  // Nothing more can be shown to a reader that is gone; while `run` supervises a child, keep going so the
  // child's exit code is still mirrored (the child gets its own EPIPE/SIGPIPE).
  onEpipe([process.stdout, process.stderr], () => { if (supervising === 0) process.exit(EXIT.ok) })
  const code = await run(process.argv.slice(2))
  await Promise.all([flush(process.stdout), flush(process.stderr)])
  process.exit(code)
}
