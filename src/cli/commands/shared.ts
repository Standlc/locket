/**
 * Helpers shared by the command files. Owner: CLI.
 *
 * Client-side checks before any prompt (ARCHITECTURE §13) use the `list` metadata only: resolveTarget picks the
 * project the way the agent does (`--project`, else cwd through selectProject), or, for the writes that start a
 * project (`add`, `import`, `env add`), the repo's project to create when `resolved.create` is non-null (no project
 * of its own matches here). chooseEnv picks the environment with
 * selectEnvironment (the pinned `unknown_env` / `no_env` errors) and asks the missing-environment question on a TTY.
 * So the user is never prompted for a value or a passphrase for a request that will then fail, and the messages are
 * the pinned ones.
 */
import fs from 'node:fs/promises'
import type { CliDeps } from '../main.js'
import type { CliContext } from '../context.js'
import type { CreateSuggestion, EntrySummary, ProjectSummary, Response } from '../../protocol.js'
import { PROTOCOL_VERSION } from '../../protocol.js'
import type { EnvironmentHolder } from '../../resolve.js'
import { environmentList, isValidEnvName, projectFlag, selectEnvironment } from '../../resolve.js'
import { findProject, selectProject } from '../../projects.js'
import type { ScopeContext } from '../../scopes.js'
import { displayPath } from '../../scopes.js'
import type { CallerContext, ProjectRef, ScopeRule } from '../../types.js'
import { NAME_RE, RESERVED_NAME_PREFIX, SEEDED_ENVIRONMENTS, SecretsError } from '../../types.js'
import { parseDotenvLines } from '../../dotenv.js'
import type { DotenvEntry } from '../../dotenv.js'
import { ui } from '../../ui.js'
import { table } from '../format.js'

export type ListResponse = Extract<Response, { type: 'list' }>
export type ProjectResponse = Extract<Response, { type: 'project' }>

/** `v` and `caller` of every request. */
export function base(ctx: CliContext): { v: typeof PROTOCOL_VERSION; caller: CallerContext } {
  return { v: PROTOCOL_VERSION, caller: ctx.caller }
}

export function sctxOf(caller: { cwd: string; repo: ScopeContext['repo'] }): ScopeContext {
  return { cwd: caller.cwd, repo: caller.repo }
}

/** `list`: no authorization (never prompts). */
export async function fetchList(deps: CliDeps, ctx: CliContext): Promise<ListResponse> {
  return deps.expect(await deps.send(ctx.client, { type: 'list', ...base(ctx) }), 'list')
}

/** A command-line usage error (exit 2 via exitCodeFor). */
export function usage(message: string, hints: string[] = []): SecretsError {
  return new SecretsError('invalid_request', message, hints)
}

/** NAME_RE and not the reserved prefix: the rule the agent applies to entry names. */
export function isValidName(name: string): boolean {
  return NAME_RE.test(name) && !name.startsWith(RESERVED_NAME_PREFIX)
}

export function invalidNameError(name: string): SecretsError {
  return new SecretsError(
    'invalid_name',
    `invalid secret name ${JSON.stringify(name)}\nnames match [A-Za-z_][A-Za-z0-9_]* and may not start with ${RESERVED_NAME_PREFIX}`,
  )
}

/** `[staging]` with the environment in colour. */
export function envTag(env: string): string {
  return `[${ui.envLabel(env)}]`
}

/** `api [staging]`. */
export function placeText(project: string, env: string): string {
  return `${project} ${envTag(env)}`
}

/** Repository labels, including a local folder waiting for Git; legacy unlinked projects remain named-accessible. */
export function repositoryText(scopes: readonly ScopeRule[]): string {
  const repositories = scopes.filter((r): r is Extract<ScopeRule, { kind: 'repo' }> => r.kind === 'repo')
  return repositories.map(r => r.identity.startsWith('dir:')
    ? displayPath(r.identity.slice(4).replace(/\/\.git\/?$/, ''))
    : r.identity).join(', ') || 'not linked'
}

/** The project a command acts on, as the client sees it before sending (see the module header). */
export interface Target {
  /** The existing project, or null when the write creates the repo's project (`create`). */
  project: ProjectSummary | null
  /** The repo's project this write creates (`create.project: true`), or null. */
  create: CreateSuggestion | null
  /** Display name: the project's, or the one being created. */
  name: string
  /** `--project` was given. */
  named: boolean
  /** ` --project NAME` for hints when named, else ''. */
  flag: string
  /** The `project` ref to send: `{name}` when named; absent otherwise (the agent resolves cwd the same way). */
  ref: ProjectRef | undefined
  /** What selectEnvironment needs: the project, or a new project's SEEDED_ENVIRONMENTS without a default. */
  holder: EnvironmentHolder
}

/**
 * `--project NAME` → that project (findProject: exact name, then ignoring case, else `not_found`). Otherwise, with
 * `create` (add, import, env add) and `resolved.create` non-null → the repo's project to create. Otherwise cwd
 * resolves it (selectProject: the pinned `no_project` / `ambiguous` errors).
 */
export function resolveTarget(list: ListResponse, sctx: ScopeContext, projectName: string | undefined, opts: { create?: boolean } = {}): Target {
  if (projectName !== undefined) {
    const project = findProject(list.projects, { name: projectName })
    return { project, create: null, name: project.name, named: true, flag: projectFlag(project.name), ref: { name: projectName }, holder: project }
  }
  if (opts.create === true && list.resolved.kind !== 'ambiguous' && list.resolved.create !== null) {
    const create = list.resolved.create
    return {
      project: null, create, name: create.name, named: false, flag: '', ref: undefined,
      holder: { name: create.name, environments: SEEDED_ENVIRONMENTS.map(e => ({ ...e })), default_env: null },
    }
  }
  const project = selectProject(list.projects, sctx)
  return { project, create: null, name: project.name, named: false, flag: '', ref: undefined, holder: project }
}

/** `["--project", NAME]` when the target was named, for pasteable hints. */
export function projectArgs(t: Target): string[] {
  return t.named ? ['--project', t.name] : []
}

export interface EnvChoice {
  env: string
  /** The environment does not exist yet and the user agreed to create it (`create.env`). */
  createEnv: boolean
}

/**
 * The environment of a command (ARCHITECTURE §6 and §13): `explicit` must exist in the target, else, for a write that
 * may create it (`create`) on a TTY, `"E" doesn't exist in PROJECT yet. Create it? [y/N]` (y → createEnv, n →
 * `cancelled`); without a TTY (or for other commands) the `unknown_env` error. Without `explicit`: the default, else
 * `no_env` with the one-off hint (`onceHint`, or the run form for `command`). For a project that does not exist yet
 * the `secrets env ls` hint is dropped (it would list another project).
 */
export async function chooseEnv(
  deps: CliDeps, t: Target, explicit: string | undefined,
  opts: { create?: boolean; onceHint?: (env: string) => string; command?: string[] } = {},
): Promise<EnvChoice> {
  const sel = { projectFlag: t.flag, ...(opts.onceHint !== undefined ? { onceHint: opts.onceHint } : {}), ...(opts.command !== undefined ? { command: opts.command } : {}) }
  if (explicit !== undefined && !t.holder.environments.some(e => e.name === explicit)) {
    if (opts.create === true && isValidEnvName(explicit) && deps.hasTty()) {
      if (await deps.confirm(`${JSON.stringify(explicit)} doesn't exist in ${t.name} yet. Create it?`, false)) return { env: explicit, createEnv: true }
      throw new SecretsError('cancelled', 'cancelled')
    }
    try {
      selectEnvironment(t.holder, explicit, sel)
    } catch (e) {
      if (t.project === null && e instanceof SecretsError) throw new SecretsError(e.code, e.message, e.hints.filter(h => !h.startsWith('secrets env ls')))
      throw e
    }
  }
  return { env: selectEnvironment(t.holder, explicit, sel), createEnv: false }
}

/** The entry (env, name) of a project, from the list metadata. */
export function entryIn(project: ProjectSummary | null, env: string, name: string): EntrySummary | undefined {
  return project?.entries.find(e => e.env === env && e.name === name)
}

/**
 * `NAME has no ENV entry in PROJECT (has: a, b)` when the name exists in other environments, else `no entry named
 * NAME in PROJECT` (the agent's wording, ARCHITECTURE §10), `not_found`.
 */
export function noEntryError(project: ProjectSummary, env: string, name: string, hints: string[] = []): SecretsError {
  const has = project.environments.map(e => e.name).filter(e => project.entries.some(x => x.env === e && x.name === name))
  if (has.length > 0) return new SecretsError('not_found', `${name} has no ${env} entry in ${project.name} (has: ${has.join(', ')})`, hints)
  return new SecretsError('not_found', `no entry named ${name} in ${project.name}`, hints)
}

/** "prod, staging" (or "(none)"). */
export function envNames(project: { environments: { name: string }[] }): string {
  return environmentList(project.environments)
}

/**
 * The entries `import` sends: parseDotenvLines (which refuses an unclosed quote and an unquoted PEM block), at least
 * one entry, every name valid. Errors name line numbers, never text from the file: a name that is not valid may be a
 * piece of a value (a multi-line value left unquoted). `what` names the file in the message.
 */
export function importEntries(text: string, what: string): DotenvEntry[] {
  const parsed = parseDotenvLines(text)
  if (parsed.length === 0) throw new SecretsError('invalid_request', `nothing to import: ${what} has no NAME=value lines`)
  const bad = [...new Set(parsed.filter(e => !isValidName(e.name)).map(e => e.line))]
  if (bad.length > 0) {
    const shown = bad.length > 10 ? `${bad.slice(0, 10).join(', ')}, …` : bad.join(', ')
    throw new SecretsError(
      'invalid_name',
      `invalid secret name${bad.length > 1 ? 's on lines' : ' on line'} ${shown} (nothing was imported)\n`
        + `names match [A-Za-z_][A-Za-z0-9_]* and may not start with ${RESERVED_NAME_PREFIX}; the text is not shown, it may be part of a value`,
    )
  }
  return parsed.map(e => ({ name: e.name, value: e.value }))
}

/** Positive integer option value, or a usage error naming the flag. */
export function parseCount(text: string, flag: string): number {
  const n = Number(text)
  if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(n) || n < 1) throw usage(`${flag} must be a positive integer (got ${JSON.stringify(text)})`)
  return n
}

/** A table to stdout with exactly one trailing newline. */
export function printTable(deps: CliDeps, rows: string[][], header?: string[]): void {
  if (rows.length === 0 && header === undefined) return
  deps.out(table(rows, header !== undefined ? { header } : {}) + '\n')
}

/** Lines to stdout, one per entry, each newline-terminated. */
export function printLines(deps: CliDeps, lines: string[]): void {
  if (lines.length === 0) return
  deps.out(lines.join('\n') + '\n')
}

export async function fileExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/** `created project NAME for this repo (REPOSITORY)` (after a write that created the repo's project). */
export function createdProjectLine(res: ProjectResponse): string | null {
  if (res.created?.project !== true) return null
  return `created project ${res.project.name} for this repo (${repositoryText(res.project.scopes)})`
}

/** The request's `project` and `create` fields for a target and an environment choice. */
export function targetFields(t: Target, choice?: EnvChoice): { project?: ProjectRef; create?: { project?: true; env?: boolean } } {
  const out: { project?: ProjectRef; create?: { project?: true; env?: boolean } } = {}
  if (t.ref !== undefined) out.project = t.ref
  const create: { project?: true; env?: boolean } = {}
  if (t.create !== null) create.project = true
  if (choice?.createEnv === true) create.env = true
  if (create.project !== undefined || create.env !== undefined) out.create = create
  return out
}
