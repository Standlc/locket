/**
 * End-to-end helpers: drive the real CLI (`node node_modules/tsx/dist/cli.mjs src/cli/main.ts …`) as a
 * subprocess against a throwaway LOAD_SECRETS_HOME, with or without a pseudo-terminal for the /dev/tty prompts.
 *
 * - `cli()` spawns the CLI detached (its own session → no controlling terminal → /dev/tty is NOT openable), so
 *   every prompt path fails the way it does over a plain pipe, whatever terminal vitest itself runs in.
 * - `cliTty()` wraps the CLI in macOS `/usr/bin/script -q /dev/null`, which gives it a pty as controlling
 *   terminal. Inside the pty session a `/bin/sh` redirects the CLI's stdout/stderr to files (so data and messages
 *   stay separable) and records the exit code; only the /dev/tty prompts and their echo travel over the pty.
 *   `script` refuses a socket on its stdin (Node's 'pipe' stdio is a socketpair), so the answers go through
 *   `cat |`, which hands `script` a real pipe. Answers are written only after the matching prompt text has
 *   appeared on the pty, so no timing guesses are needed.
 */
import { spawn, execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pathsFor } from '../../src/paths.js'

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
export const TSX_CLI = path.join(PROJECT_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
export const CLI_MAIN = path.join(PROJECT_ROOT, 'src', 'cli', 'main.ts')
/** The words that start the CLI: `node tsx/cli.mjs src/cli/main.ts`. */
export const CLI_COMMAND: readonly string[] = [process.execPath, TSX_CLI, CLI_MAIN]

export const PASSPHRASE = 'correct horse battery staple'
export const REMOTE_URL = 'git@github.com:acme/app.git'
export const REPO_IDENTITY = 'github.com/acme/app'

const DEFAULT_TIMEOUT_MS = 30_000
const CODE_POLL_MS = 25

export interface World {
  /** LOAD_SECRETS_HOME (raw mkdtemp path, as a user would set it). */
  home: string
  /** realpath of the scratch tree root. */
  root: string
  /** git repo with an origin remote. */
  repo: string
  /** a subdirectory of the repo. */
  sub: string
  /** a second worktree of the same repo (`git worktree add`). */
  wt: string
  /** a directory that is not inside any git repo. */
  plain: string
  /** another non-repo directory (for out-of-scope checks). */
  scratch: string
  /** per-call io files for cliTty. */
  io: string
}

export interface CliResult {
  code: number
  stdout: string
  stderr: string
}

export interface TtyResult extends CliResult {
  /** Everything that crossed the pty: prompt labels, echoed keys, newlines. */
  pty: string
}

export interface CliOptions {
  cwd?: string
  /** Bytes piped into the CLI's stdin (stdin is a pipe either way). */
  stdin?: string
  env?: Record<string, string>
  timeoutMs?: number
}

/** One prompt interaction: once `expect` has appeared on the pty, `send` is typed. */
export interface Step {
  expect: string
  send: string
}

export interface TtyOptions {
  cwd?: string
  /** When given, the CLI's stdin inside the pty session is a pipe carrying these bytes (else it is the pty). */
  stdin?: string
  /** Extra environment for the CLI (LOAD_SECRETS_HELPER=none always wins). */
  env?: Record<string, string>
  steps: Step[]
  timeoutMs?: number
}

function git(cwd: string, home: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
}

/** Fresh home + scratch tree: repo (origin remote, one commit, a subdirectory), a second worktree, two non-repo dirs. */
export async function createWorld(): Promise<World> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ls-')))
  const repo = path.join(root, 'app')
  const sub = path.join(repo, 'packages', 'api')
  const wt = path.join(root, 'app-wt')
  const plain = path.join(root, 'other-project')
  const scratch = path.join(root, 'scratch')
  const io = path.join(root, 'io')
  for (const d of [repo, sub, plain, scratch, io]) await fs.mkdir(d, { recursive: true })
  git(repo, root, 'init', '-q')
  git(repo, root, 'remote', 'add', 'origin', REMOTE_URL)
  git(repo, root, 'commit', '-q', '--allow-empty', '-m', 'init')
  git(repo, root, 'worktree', 'add', '-q', wt)
  return { home, root, repo, sub, wt, plain, scratch, io }
}

/** Stop a leftover agent (if any) and remove the home and the scratch tree. */
export async function destroyWorld(w: World): Promise<void> {
  await killAgent(w)
  await fs.rm(w.home, { recursive: true, force: true })
  await fs.rm(w.root, { recursive: true, force: true })
}

/**
 * Environment for the CLI: the throwaway home, colours off, never inside a nested run, and always
 * LOAD_SECRETS_HELPER=none (set last, so no `extra` can override it): the CLI never uses the helper and the agent it
 * auto-starts inherits the variable (agent/client.ts allow-list), so no real Touch ID panel or pasteboard write can
 * ever happen in an e2e run, even with native/helper/bin/load-secrets-helper built.
 */
export function cliEnv(w: World, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LOAD_SECRETS_HOME: w.home, NO_COLOR: '1', TERM: 'dumb', ...extra, LOAD_SECRETS_HELPER: 'none' }
  delete env['__LOAD_SECRETS_RUN_ENV']
  delete env['FORCE_COLOR']
  return env
}

/** True when this test process runs in an SSH session: the CLI then reports `caller.gui` false. */
export const OVER_SSH = ['SSH_CONNECTION', 'SSH_TTY', 'SSH_CLIENT'].some(name => process.env[name] !== undefined)

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return
  try { process.kill(-pid, 'SIGKILL') } catch { /* already gone */ }
  try { process.kill(pid, 'SIGKILL') } catch { /* already gone */ }
}

function exitStatus(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code
  if (signal !== null) return 128 + (os.constants.signals[signal] ?? 0)
  return -1
}

/** Run the CLI without any terminal (own session; stdin/stdout/stderr are pipes). */
export function cli(w: World, args: string[], opts: CliOptions = {}): Promise<CliResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const [file, ...rest] = CLI_COMMAND
  return new Promise<CliResult>((resolve, reject) => {
    const child = spawn(file as string, [...rest, ...args], {
      cwd: opts.cwd ?? w.scratch,
      env: cliEnv(w, opts.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => { stdout += d })
    child.stderr.on('data', (d: string) => { stderr += d })
    const timer = setTimeout(() => {
      killGroup(child.pid)
      reject(new Error(`secrets ${args.join(' ')} did not exit within ${timeoutMs} ms\n--- stdout\n${stdout}\n--- stderr\n${stderr}`))
    }, timeoutMs)
    child.once('error', e => { clearTimeout(timer); reject(e) })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      resolve({ code: exitStatus(code, signal), stdout, stderr })
    })
    child.stdin.on('error', () => undefined)
    if (opts.stdin !== undefined) child.stdin.write(opts.stdin)
    child.stdin.end()
  })
}

async function readWhenReady(p: string): Promise<string | null> {
  try {
    const text = await fs.readFile(p, 'utf8')
    return text.trim().length > 0 ? text : null
  } catch {
    return null
  }
}

/** Run the CLI inside a pty (macOS `script`), answering prompts as they appear. */
export async function cliTty(w: World, args: string[], opts: TtyOptions): Promise<TtyResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const dir = await fs.mkdtemp(path.join(w.io, 'tty-'))
  const outFile = path.join(dir, 'out')
  const errFile = path.join(dir, 'err')
  const codeFile = path.join(dir, 'code')
  // Inside the pty session: optional stdin pipe, stdout/stderr to files, exit code to a file.
  const inner = (opts.stdin !== undefined ? 'printf \'%s\' "$E2E_STDIN" | ' : '')
    + '"$@" >"$E2E_OUT" 2>"$E2E_ERR"; echo $? >"$E2E_CODE"'
  // Outside: `cat` turns our socketpair into a real pipe for script's stdin.
  const outer = 'cat | /usr/bin/script -q /dev/null /bin/sh -c "$E2E_INNER" sh "$@"'

  return new Promise<TtyResult>((resolve, reject) => {
    const child = spawn('/bin/sh', ['-c', outer, 'sh', ...CLI_COMMAND, ...args], {
      cwd: opts.cwd ?? w.scratch,
      env: {
        ...cliEnv(w, opts.env),
        E2E_INNER: inner,
        E2E_OUT: outFile,
        E2E_ERR: errFile,
        E2E_CODE: codeFile,
        E2E_STDIN: opts.stdin ?? '',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    })
    let pty = ''
    let scriptErr = ''
    let step = 0
    let searchFrom = 0
    let settled = false
    const steps = opts.steps

    const feed = (): void => {
      while (step < steps.length) {
        const s = steps[step] as Step
        const i = pty.indexOf(s.expect, searchFrom)
        if (i < 0) return
        searchFrom = i + s.expect.length
        step++
        child.stdin.write(s.send)
      }
    }

    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (d: string) => { pty += d; feed() })
    child.stderr.on('data', (d: string) => { scriptErr += d })
    child.stdin.on('error', () => undefined)

    const finish = async (): Promise<void> => {
      clearInterval(poll)
      clearTimeout(timer)
      const code = Number.parseInt(((await readWhenReady(codeFile)) ?? '-1').trim(), 10)
      const stdout = await fs.readFile(outFile, 'utf8').catch(() => '')
      const stderr = await fs.readFile(errFile, 'utf8').catch(() => '')
      resolve({ code, stdout, stderr, pty })
    }

    // The inner command is done once the code file has content; end stdin so `cat` (and the outer sh) exit.
    const poll = setInterval(() => {
      void readWhenReady(codeFile).then(text => {
        if (text === null || settled) return
        settled = true
        clearInterval(poll)
        child.stdin.end()
      })
    }, CODE_POLL_MS)

    const timer = setTimeout(() => {
      killGroup(child.pid)
      void Promise.all([fs.readFile(outFile, 'utf8').catch(() => ''), fs.readFile(errFile, 'utf8').catch(() => '')]).then(([o, e]) => {
        reject(new Error(
          `secrets ${args.join(' ')} (pty) did not finish within ${timeoutMs} ms; ${step}/${steps.length} prompts answered`
          + `\n--- pty\n${pty}\n--- script stderr\n${scriptErr}\n--- stdout\n${o}\n--- stderr\n${e}`,
        ))
      })
    }, timeoutMs)

    child.once('error', e => { clearTimeout(timer); clearInterval(poll); reject(e) })
    child.once('close', () => { void finish() })
  })
}

/** The agent's pid from its pid file, or null. */
export async function agentPid(w: World): Promise<number | null> {
  const text = await fs.readFile(pathsFor(w.home).pidFile, 'utf8').catch(() => null)
  if (text === null) return null
  const pid = Number.parseInt(text.trim(), 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

/** Last resort for cleanup: SIGTERM then SIGKILL whatever the pid file names. */
export async function killAgent(w: World): Promise<void> {
  const pid = await agentPid(w)
  if (pid === null || !pidAlive(pid)) return
  try { process.kill(pid, 'SIGTERM') } catch { /* gone */ }
  await waitFor(() => !pidAlive(pid), 3000, 'leftover agent to exit').catch(() => {
    try { process.kill(pid, 'SIGKILL') } catch { /* gone */ }
  })
}

/** Exactly what ui.error prints without colours: `error: first`, detail lines, hints with aligned `# notes`. */
export function errorText(message: string, hints: string[] = []): string {
  const [first, ...rest] = message.split('\n')
  let s = `error: ${first ?? ''}\n`
  for (const line of rest) s += `  ${line}\n`
  const parts = hints.map(h => {
    const i = h.indexOf('  # ')
    return i < 0 ? { cmd: h, note: null } : { cmd: h.slice(0, i), note: h.slice(i + 4) }
  })
  const width = Math.max(0, ...parts.map(p => p.cmd.length))
  for (const p of parts) s += '  ' + p.cmd + (p.note ? ' '.repeat(width - p.cmd.length + 3) + '# ' + p.note : '') + '\n'
  return s
}

/** POSIX single-quote joining for words without single quotes (mirrors resolve.ts shellJoin for our commands). */
export function sj(words: readonly string[]): string {
  return words.map(wd => (/^[A-Za-z0-9_\-.,:/=+@%]+$/.test(wd) ? wd : `'${wd}'`)).join(' ')
}

/** `node -e` command that prints the given JS expression to stdout (no single quotes allowed in `expr`). */
export function nodePrint(expr: string): string[] {
  return ['node', '-e', `process.stdout.write(String(${expr}))`]
}
