/**
 * `locket add | edit | rm | mv | cp | ls | get`. Owner: CLI.
 *
 * Values never travel on argv: `add`/`edit` take them from stdin when it is not a terminal, or from a masked
 * /dev/tty prompt `Value for NAME [PROJECT/ENV]:`. The only outputs that carry a value are `get --reveal` (stdout) and `get --copy` (clipboard).
 *
 * Checks before any prompt (ARCHITECTURE §13), from the `list` metadata:
 * - `add` in a git repo without a project of its own (`resolved.create`) sends `create.project: true` and no project
 *   ref, checks the environment against a new project's environments, and prints `created project NAME for this repo
 *   (REPOSITORY)` after success. A missing
 *   environment: on a TTY `"E" doesn't exist in PROJECT yet. Create it? [y/N]` (y → `create.env`), else the
 *   `unknown_env` error (exit 2).
 * - `add` refuses an existing entry, `edit` a missing one, before the value is read. `add` and `mv` refuse a denied
 *   variable name (denied-names.ts, such as PATH or NODE_OPTIONS) before anything else; `edit` and `rm` of an entry
 *   that already has one still work.
 * - `rm`/`mv` without `--env` use the default environment and confirm on a TTY (`Remove NAME from PROJECT [ENV] (the
 *   default environment)? [y/N]`); without a TTY `rm` needs `--yes` and `mv` needs `--env` (`no_env`, exit 3).
 * - `get --copy` over SSH fails before any request; the value comes back and clipboard.ts writes it (the window's
 *   `deliver: 'clipboard'` is not used by the CLI).
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import type { CliContext } from '../context.js'
import type { ProjectSummary } from '../../protocol.js'
import { SecretsError } from '../../types.js'
import { shellJoin } from '../../resolve.js'
import { zero } from '../../crypto/index.js'
import { displaySafe, table, truncate } from '../format.js'
import { ui } from '../../ui.js'
import type { Target } from './shared.js'
import {
  base, chooseEnv, createdProjectLine, deniedNameError, entryIn, fetchList, invalidNameError, isValidName, noEntryError,
  placeText, projectArgs, resolveTarget, sctxOf, repositoryText, targetFields, usage,
} from './shared.js'
import { reportOutcome } from '../unlock.js'

const MARK_SET = '●'
const MARK_NONE = '·'
const NOTES_MAX = 40

// ---------------------------------------------------------------------------
// add / edit

interface SetOptions {
  env?: string
  project?: string
}

/** The value for `add`/`edit`: stdin when it is not a terminal, else a masked prompt. */
async function readValue(deps: CliDeps, label: string): Promise<Buffer> {
  if (!deps.stdinIsTty()) return deps.readStdin()
  return deps.readSecret(label)
}

function rejectPositionalValue(cmd: Command, verb: string, name: string, env: string | undefined): void {
  if (cmd.args.length <= 1) return
  const e = env ?? 'ENV'
  throw usage('values are never passed on the command line', [
    `locket ${verb} ${name} --env ${e}  # prompts for the value`,
    `pbpaste | locket ${verb} ${name} --env ${e}`,
  ])
}

/** The command as typed with `--env E` (value source aside): the `# once` hint of no_env. */
function setArgv(verb: 'add' | 'edit', name: string, t: Target, env: string): string {
  return shellJoin(['locket', verb, name, '--env', env, ...projectArgs(t)])
}

async function setValue(deps: CliDeps, cmd: Command, verb: 'add' | 'edit', name: string, opts: SetOptions): Promise<void> {
  rejectPositionalValue(cmd, verb, name, opts.env)
  if (!isValidName(name)) throw invalidNameError(name)
  const replace = verb === 'edit'
  const denied = replace ? null : deniedNameError(name)   // `edit` of an entry that already has such a name works
  if (denied !== null) throw denied
  const ctx = await deps.cliContext()
  const list = await fetchList(deps, ctx)
  const t = resolveTarget(list, sctxOf(ctx.caller), opts.project, { create: !replace })
  const choice = await chooseEnv(deps, t, opts.env, { create: !replace, onceHint: e => setArgv(verb, name, t, e) })
  const env = choice.env
  const existing = entryIn(t.project, env, name)
  if (!replace && existing !== undefined) {
    throw new SecretsError('exists', `${name} already has a ${env} entry in ${t.name}`, [
      `${shellJoin(['locket', 'edit', name, '--env', env, ...projectArgs(t)])}  # replace it`,
    ])
  }
  if (replace && existing === undefined && t.project !== null) {
    throw noEntryError(t.project, env, name, [shellJoin(['locket', 'add', name, '--env', env, ...projectArgs(t)])])
  }

  const value = await readValue(deps, `Value for ${name} [${t.name}/${env}]`)
  try {
    if (value.length === 0) {
      throw usage(`empty value for ${name}`, [
        `locket ${verb} ${name} --env ${env}  # prompts for the value`,
        `pbpaste | locket ${verb} ${name} --env ${env}`,
      ])
    }
    const req = {
      type: 'set' as const, ...base(ctx), ...targetFields(t, choice), name, env, value: value.toString('base64'), replace,
    }
    const res = deps.expect(await deps.send(ctx.client, req, { report: false }), 'project')
    const created = createdProjectLine(res)
    if (created !== null) ui.info(created)
    for (const w of res.warnings ?? []) ui.note(w)
    ui.info(verb === 'add' ? `added ${name} to ${placeText(res.project.name, env)}` : `updated ${name} in ${placeText(res.project.name, env)}`)
    reportOutcome({ ...res, warnings: [] }, deps.now())
  } finally {
    zero(value)
  }
}

// ---------------------------------------------------------------------------
// rm / mv: the default environment only after a confirmation

async function defaultEnvConfirmed(
  deps: CliDeps, t: Target, explicit: string | undefined, yes: boolean, onceHint: (env: string) => string,
  question: (env: string) => string, allowYes: boolean,
): Promise<string> {
  const { env } = await chooseEnv(deps, t, explicit, { onceHint })
  if (explicit !== undefined) return env
  if (allowYes && yes) return env
  if (!deps.hasTty()) {
    throw new SecretsError('no_env', `name the environment: --env ${env} (the default of ${t.name} is used only after a confirmation)`, [onceHint(env)])
  }
  if (!(await deps.confirm(question(env), false))) throw new SecretsError('cancelled', 'cancelled')
  return env
}

function requireProject(t: Target): ProjectSummary {
  if (t.project === null) throw new SecretsError('internal', 'no project resolved')
  return t.project
}

// ---------------------------------------------------------------------------
// get

/** Write to stdout and wait until it reached the OS. False when the reader has gone away (EPIPE). */
function writeStdout(data: Buffer): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    process.stdout.write(data, err => {
      if (err === null || err === undefined) resolve(true)
      else if ((err as NodeJS.ErrnoException).code === 'EPIPE') resolve(false)
      else reject(err)
    })
  })
}

// ---------------------------------------------------------------------------
// ls

/** `api  github.com/acme/api  default staging` (or `no default`). */
export function projectLine(p: ProjectSummary): string {
  return `${p.name}  ${repositoryText(p.scopes)}  ${p.default_env !== null ? `default ${p.default_env}` : 'no default'}`
}

/** The NOTES cell of a name: `too short to mask in E1, E2`, the notes text cut to 40 characters. */
export function notesCell(p: ProjectSummary, name: string, envs: string[]): string {
  const entries = p.entries.filter(e => e.name === name && envs.includes(e.env))
  const parts: string[] = []
  const short = entries.filter(e => e.masking === 'too_short').map(e => e.env)
  if (short.length > 0) parts.push(`too short to mask in ${short.join(', ')}`)
  const notes = [...new Set(entries.map(e => e.notes).filter((n): n is string => n !== undefined && n.trim() !== ''))]
  if (notes.length > 0) parts.push(truncate(displaySafe(notes.join('; ').replace(/\s+/g, ' ').trim()), NOTES_MAX))
  return parts.join('; ')
}

/** The table of one project: NAME × environments (● an entry, · none), with NOTES when any. */
export function projectTable(p: ProjectSummary, onlyEnv: string | null): string | null {
  const envs = onlyEnv !== null ? [onlyEnv] : p.environments.map(e => e.name)
  const names = [...new Set(p.entries.filter(e => envs.includes(e.env)).map(e => e.name))].sort()
  if (names.length === 0) return null
  const notes = names.map(n => notesCell(p, n, envs))
  const withNotes = notes.some(n => n !== '')
  const header = ['NAME', ...envs, ...(withNotes ? ['NOTES'] : [])]
  const rows = names.map((n, i) => [
    n,
    ...envs.map(e => (p.entries.some(x => x.env === e && x.name === n) ? MARK_SET : MARK_NONE)),
    ...(withNotes ? [notes[i] ?? ''] : []),
  ])
  return table(rows, { header })
}

function suggestedEnv(p: ProjectSummary): string {
  return (p.environments.find(e => e.name !== 'prod') ?? p.environments[0])?.name ?? 'ENV'
}

function printProject(deps: CliDeps, p: ProjectSummary, onlyEnv: string | null, flag: string[]): void {
  const t = projectTable(p, onlyEnv)
  deps.out(projectLine(p) + '\n' + (t !== null ? t + '\n' : ''))
  if (t === null) {
    const env = onlyEnv ?? suggestedEnv(p)
    ui.info(onlyEnv !== null
      ? `no ${onlyEnv} entries in ${p.name}`
      : `no secrets in ${p.name} yet  (${shellJoin(['locket', 'add', 'NAME', '--env', env, ...flag])})`)
  }
}

export function register(program: Command, deps: CliDeps): void {
  program
    .command('add')
    .description('store a value (masked prompt or stdin; never on the command line); refuses to overwrite')
    .argument('<name>', 'the variable name `locket run` injects')
    .option('--env <name>', 'environment (default: the project\'s default environment)')
    .option('--project <name>', 'project (default: the one this directory belongs to; in a repo without one, it is created)')
    .allowExcessArguments(true)
    .action(async (name: string, opts: SetOptions, cmd: Command) => { await setValue(deps, cmd, 'add', name, opts) })

  program
    .command('edit')
    .description('replace an existing value (masked prompt or stdin; never on the command line)')
    .argument('<name>')
    .option('--env <name>', 'environment (default: the project\'s default environment)')
    .option('--project <name>', 'project (default: the one this directory belongs to)')
    .allowExcessArguments(true)
    .action(async (name: string, opts: SetOptions, cmd: Command) => { await setValue(deps, cmd, 'edit', name, opts) })

  program
    .command('rm')
    .description('remove one entry; through the default environment it asks first (--yes without a terminal)')
    .argument('<name>')
    .option('--env <name>', 'environment (default: the project\'s default, after a confirmation)')
    .option('--project <name>', 'project (default: the one this directory belongs to)')
    .option('-y, --yes', 'use the default environment without asking')
    .action(async (name: string, opts: { env?: string; project?: string; yes?: boolean }) => {
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project)
      const p = requireProject(t)
      const once = (e: string): string => shellJoin(['locket', 'rm', name, '--env', e, ...projectArgs(t)])
      const check = (env: string): void => {
        if (entryIn(p, env, name) === undefined) throw noEntryError(p, env, name, [shellJoin(['locket', 'ls', ...projectArgs(t)])])
      }
      // An entry that does not exist is reported before the confirmation, never after.
      if (opts.env === undefined && p.default_env !== null) check(p.default_env)
      const env = await defaultEnvConfirmed(deps, t, opts.env, opts.yes === true, once,
        e => `Remove ${name} from ${placeText(p.name, e)} (the default environment)?`, true)
      check(env)
      deps.expect(await deps.send(ctx.client, { type: 'remove', ...base(ctx), ...targetFields(t), name, env }), 'project')
      ui.info(`removed ${name} from ${placeText(p.name, env)}`)
    })

  program
    .command('mv')
    .description('rename one entry within its environment (its value and id stay)')
    .argument('<old>')
    .argument('<new>')
    .option('--env <name>', 'environment (default: the project\'s default, after a confirmation on a terminal)')
    .option('--project <name>', 'project (default: the one this directory belongs to)')
    .action(async (from: string, to: string, opts: { env?: string; project?: string }) => {
      if (!isValidName(to)) throw invalidNameError(to)
      const denied = deniedNameError(to)
      if (denied !== null) throw denied
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project)
      const p = requireProject(t)
      const once = (e: string): string => shellJoin(['locket', 'mv', from, to, '--env', e, ...projectArgs(t)])
      const check = (env: string): void => {
        if (entryIn(p, env, from) === undefined) throw noEntryError(p, env, from, [shellJoin(['locket', 'ls', ...projectArgs(t)])])
        if (entryIn(p, env, to) !== undefined) throw new SecretsError('exists', `${to} already has a ${env} entry in ${p.name}`, [shellJoin(['locket', 'ls', ...projectArgs(t)])])
      }
      if (opts.env === undefined && p.default_env !== null) check(p.default_env)
      const env = await defaultEnvConfirmed(deps, t, opts.env, false, once,
        e => `Rename ${from} to ${to} in ${placeText(p.name, e)} (the default environment)?`, false)
      check(env)
      deps.expect(await deps.send(ctx.client, { type: 'rename', ...base(ctx), ...targetFields(t), from, to, env }), 'project')
      ui.info(`renamed ${from} to ${to} in ${placeText(p.name, env)}`)
    })

  program
    .command('cp')
    .description('copy a value to another environment or project inside the agent (never printed); --replace to overwrite')
    .argument('<name>')
    .requiredOption('--from <env>', 'the environment to copy from')
    .requiredOption('--to <env>', 'the environment to copy to')
    .option('--project <name>', 'the source project (default: the one this directory belongs to)')
    .option('--to-project <name>', 'the target project (default: the source project)')
    .option('--replace', 'overwrite the target entry when it exists')
    .action(async (name: string, opts: { from: string; to: string; project?: string; toProject?: string; replace?: boolean }) => {
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const sctx = sctxOf(ctx.caller)
      const src = resolveTarget(list, sctx, opts.project)
      const dst = opts.toProject !== undefined ? resolveTarget(list, sctx, opts.toProject) : src
      const sp = requireProject(src)
      const dp = requireProject(dst)
      await chooseEnv(deps, src, opts.from)
      await chooseEnv(deps, dst, opts.to)
      if (sp.id === dp.id && opts.from === opts.to) throw usage('--from and --to name the same environment of the same project')
      if (entryIn(sp, opts.from, name) === undefined) throw noEntryError(sp, opts.from, name, [shellJoin(['locket', 'ls', ...projectArgs(src)])])
      if (opts.replace !== true && entryIn(dp, opts.to, name) !== undefined) {
        const again = ['locket', 'cp', name, '--from', opts.from, '--to', opts.to, ...projectArgs(src),
          ...(opts.toProject !== undefined ? ['--to-project', opts.toProject] : []), '--replace']
        throw new SecretsError('exists', `${name} already has a ${opts.to} entry in ${dp.name}`, [`${shellJoin(again)}  # replace it`])
      }
      const req = {
        type: 'copy_value' as const, ...base(ctx), ...targetFields(src), name, from: opts.from, to: opts.to,
        ...(opts.toProject !== undefined ? { toProject: { name: opts.toProject } } : {}),
        ...(opts.replace === true ? { replace: true } : {}),
      }
      deps.expect(await deps.send(ctx.client, req), 'project')
      ui.info(`copied ${name} from ${placeText(sp.name, opts.from)} to ${placeText(dp.name, opts.to)}`)
    })

  program
    .command('ls')
    .description('the names of a project per environment (● an entry, · none) and what masking does with them; never values')
    .option('--env <name>', 'only this environment')
    .option('--project <name>', 'project (default: the one this directory belongs to)')
    .option('--all', 'every project')
    .action(async (opts: { env?: string; project?: string; all?: boolean }) => {
      if (opts.all === true && opts.project !== undefined) throw usage('--all and --project are exclusive', ['locket ls --all'])
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      if (opts.all === true) {
        const projects = opts.env !== undefined ? list.projects.filter(p => p.environments.some(e => e.name === opts.env)) : list.projects
        if (projects.length === 0) {
          ui.info(list.projects.length === 0 ? 'no projects yet  (cd into a repository and run: locket add NAME --env ENV)' : `no project has a ${opts.env} environment`)
          return
        }
        projects.forEach((p, i) => {
          if (i > 0) deps.out('\n')
          printProject(deps, p, opts.env ?? null, ['--project', p.name])
        })
        return
      }
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project)
      const p = requireProject(t)
      if (opts.env !== undefined) await chooseEnv(deps, t, opts.env)
      printProject(deps, p, opts.env ?? null, projectArgs(t))
    })

  program
    .command('get')
    .description('one value, to the clipboard (--copy) or printed (--reveal); always asks for approval')
    .argument('<name>')
    .option('--env <name>', 'environment (default: the project\'s default environment)')
    .option('--project <name>', 'project (default: the one this directory belongs to)')
    .option('--reveal', 'print the raw value to stdout (newline added only on a terminal)')
    .option('--copy', 'copy to the clipboard; cleared after the configured delay')
    .action(async (name: string, opts: { env?: string; project?: string; reveal?: boolean; copy?: boolean }) => {
      const reveal = opts.reveal === true
      const copy = opts.copy === true
      const typed = (env: string | undefined): string[] => [
        'locket', 'get', name,
        ...(env !== undefined ? ['--env', env] : []),
        ...(opts.project !== undefined ? ['--project', opts.project] : []),
      ]
      if (reveal === copy) {
        throw usage('get needs exactly one of --reveal or --copy', [
          `${shellJoin([...typed(opts.env), '--copy'])}  # clipboard, cleared after a delay`,
          `${shellJoin([...typed(opts.env), '--reveal'])}  # prints the value`,
        ])
      }
      const ctx: CliContext = await deps.cliContext()
      if (copy && ctx.caller.gui === false) {
        throw new SecretsError('io', "get --copy is not available over SSH: the clipboard is the Mac's, not this terminal's", [
          `${shellJoin([...typed(opts.env), '--reveal'])}  # prints the value here instead`,
        ])
      }
      const list = await fetchList(deps, ctx)
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project)
      const p = requireProject(t)
      const purposeFlag = reveal ? '--reveal' : '--copy'
      const { env } = await chooseEnv(deps, t, opts.env, { onceHint: e => shellJoin([...typed(e), purposeFlag]) })
      if (entryIn(p, env, name) === undefined) throw noEntryError(p, env, name, [shellJoin(['locket', 'ls', ...projectArgs(t)])])
      const seconds = copy ? (await ctx.status()).settings.clipboard_clear_seconds : 0
      const req = { type: 'get' as const, ...base(ctx), ...targetFields(t), name, env, purpose: copy ? 'copy' as const : 'reveal' as const }
      const res = deps.expect(await deps.send(ctx.client, req), 'value')
      const value = Buffer.from(res.value, 'base64')
      try {
        if (reveal) {
          if (await writeStdout(value) && deps.stdoutIsTty()) process.stdout.write('\n')
        } else {
          await deps.copyToClipboard(value, seconds)
          ui.info(`copied ${res.name} from ${placeText(res.project.name, res.env)} to the clipboard; clears in ${seconds}s`)
        }
      } finally {
        zero(value)
      }
    })
}
