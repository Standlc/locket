/**
 * Environment selection, run resolution and hint helpers (ARCHITECTURE §6). Owner: core. Pure: no clock, no
 * filesystem.
 * Error texts and hints are pinned here because the CLI prints them verbatim.
 * Hint convention: a shell command, optionally followed by two spaces and `# note`. Detail lines go in the message
 * after a "\n".
 */
import type { Entry, Environment, MissingEntry, Project, ScopeRule } from './types.js'
import { ENV_NAME_RE, RESERVED_ENV_NAMES, SecretsError } from './types.js'
import { formatScopeRule } from './scopes.js'

/** Project or ProjectSummary: what selectEnvironment needs. */
export interface EnvironmentHolder { name: string; environments: Environment[]; default_env?: string | null }

/** The saved default, or the only environment. Inferring a default never changes the stored project. */
export function effectiveDefaultEnvironment(project: EnvironmentHolder): string | null {
  const { environments, default_env } = project
  // Invalid saved defaults are never selected (the vault's invariants normally prevent them).
  if (typeof default_env === 'string' && environments.some(e => e.name === default_env)) return default_env
  return environments.length === 1 ? environments[0]!.name : null
}

/** "prod, staging" in project order; "(none)" for an empty list. */
export function environmentList(envs: Environment[]): string {
  if (envs.length === 0) return '(none)'
  return envs.map(e => e.name).join(', ')
}

/**
 * ` --project NAME` (NAME shell-quoted) for hints, or '' for none. Extra export: the `<flag>` of ARCHITECTURE §6, for
 * requests that named their project.
 */
export function projectFlag(name: string | null | undefined): string {
  return name === null || name === undefined || name === '' ? '' : ` --project ${shellJoin([name])}`
}

/** `opts.projectFlag` is the ` --project NAME` text; a bare project name is accepted too. */
function flagText(flag: string | undefined): string {
  if (flag === undefined || flag === '') return ''
  return flag.startsWith(' ') ? flag : projectFlag(flag)
}

/** True for a name `secrets env add` would accept: ENV_NAME_RE and not reserved. Extra export. */
export function isValidEnvName(name: unknown): name is string {
  return typeof name === 'string' && ENV_NAME_RE.test(name) && !RESERVED_ENV_NAMES.includes(name)
}

/**
 * The environment a hint suggests: the first one not named `prod`, else `prod` (a pasted hint should not reach prod;
 * wording only, authorization never looks at the name). null when the project has none.
 */
function suggestedEnvironment(envs: Environment[]): string | null {
  return (envs.find(e => e.name !== 'prod') ?? envs[0])?.name ?? null
}

/**
 * ARCHITECTURE §6. `explicit` must be an environment of the project, else `unknown_env`
 * `"E" doesn't exist in PROJECT yet\nenvironments: prod, staging`, hints `secrets env add E<flag>` (only for a valid,
 * unreserved name) and `secrets env ls<flag>`. Without `explicit`: the saved default, or the sole environment;
 * otherwise `no_env`
 * `no environment selected for PROJECT\nenvironments: …`, hints: the one-off form (`secrets run --env E<flag> -- CMD
 * # once` when `opts.command` is non-empty, else `opts.onceHint(E)  # once` when given), then `secrets env default
 * E<flag>  # remember for PROJECT`. No environment variable or built-in name selects an environment.
 * `opts.projectFlag`: the ` --project NAME` text when the request named its project (see projectFlag()), else absent.
 */
export function selectEnvironment(
  project: EnvironmentHolder,
  explicit?: string,
  opts?: { command?: string[]; onceHint?: (env: string) => string; projectFlag?: string },
): string {
  const envs = project.environments
  const flag = flagText(opts?.projectFlag)
  if (explicit !== undefined) {
    if (envs.some(e => e.name === explicit)) return explicit
    const hints: string[] = []
    if (isValidEnvName(explicit)) hints.push(`secrets env add ${explicit}${flag}`)
    hints.push(`secrets env ls${flag}`)
    throw new SecretsError(
      'unknown_env',
      `${JSON.stringify(explicit)} doesn't exist in ${project.name} yet\nenvironments: ${environmentList(envs)}`,
      hints,
    )
  }

  const def = effectiveDefaultEnvironment(project)
  if (def !== null) return def

  const hints: string[] = []
  const e = suggestedEnvironment(envs)
  if (e !== null) {
    const command = opts?.command ?? []
    if (command.length > 0) hints.push(`secrets run --env ${e}${flag} -- ${shellJoin(command)}  # once`)
    else if (opts?.onceHint !== undefined) hints.push(`${opts.onceHint(e)}  # once`)
    hints.push(`secrets env default ${e}${flag}  # remember for ${project.name}`)
  }
  throw new SecretsError(
    'no_env',
    `no environment selected for ${project.name}\nenvironments: ${environmentList(envs)}`,
    hints,
  )
}

function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

/**
 * ARCHITECTURE §6 (pure). With `only` (deduplicated): each name with an entry in `env` → chosen; a name with entries
 * only in other environments → `missing` {name, has}; a name with no entry at all → `not_found`
 * `no entry named X in PROJECT` (hint `secrets add X --env ENV<flag>`). Without `only`: every entry of `env` → chosen,
 * and `missing` = the names the project has in other environments only. Both sorted by name; `has` in project order.
 */
export function resolveRun(
  project: Project,
  env: string,
  opts?: { only?: string[]; projectFlag?: string },
): { chosen: Entry[]; missing: MissingEntry[] } {
  const flag = flagText(opts?.projectFlag)
  const inEnv = new Map<string, Entry>()
  for (const entry of project.entries) if (entry.env === env) inEnv.set(entry.name, entry)
  const hasOf = (name: string): string[] => project.environments
    .map(e => e.name)
    .filter(e => e !== env && project.entries.some(x => x.env === e && x.name === name))

  let names: string[]
  if (opts?.only !== undefined) {
    names = [...new Set(opts.only)]
    for (const name of names) {
      if (!project.entries.some(x => x.name === name)) {
        throw new SecretsError('not_found', `no entry named ${name} in ${project.name}`, [`secrets add ${name} --env ${env}${flag}`])
      }
    }
  } else {
    names = [...new Set(project.entries.map(x => x.name))]
  }

  const chosen: Entry[] = []
  const missing: MissingEntry[] = []
  for (const name of names) {
    const entry = inEnv.get(name)
    if (entry !== undefined) chosen.push(entry)
    else missing.push({ name, has: hasOf(name) })
  }
  chosen.sort(byName)
  missing.sort(byName)
  return { chosen, missing }
}

/** Characters that need no quoting in a POSIX shell word. */
const PLAIN_WORD_RE = /^[A-Za-z0-9_\-.,:/=+@%]+$/

/** POSIX single-quote shell joining for hints and banners. */
export function shellJoin(argv: string[]): string {
  return argv.map(word => {
    if (word.length === 0) return "''"
    if (PLAIN_WORD_RE.test(word)) return word
    return `'${word.replace(/'/g, `'\\''`)}'`
  }).join(' ')
}

/**
 * A scope rule as one pasteable shell word for hints (`secrets scope rm RULE`, `--scope RULE`): its display form (home
 * as `~`), shell-quoted when it needs it, except that a `~` right after `path:`/`glob:` stays bare (`path:~/me/x`),
 * since a shell only expands a `~` at the start of a word and parseScopeRule expands it itself. Extra export.
 */
export function ruleArg(rule: ScopeRule): string {
  const text = formatScopeRule(rule, { tilde: true })
  const bare = PLAIN_WORD_RE.test(text.replace(/^((?:path|glob):)~(?=\/|$)/, '$1'))
  return bare ? text : shellJoin([text])
}
