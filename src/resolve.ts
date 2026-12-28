/**
 * Environment selection, run resolution and hint helpers (ARCHITECTURE §6). Owner: core. Pure: no clock, no
 * filesystem.
 * Error texts and hints are pinned here because the CLI prints them verbatim.
 * Hint convention: a shell command, optionally followed by two spaces and `# note`. Detail lines go in the message
 * after a "\n".
 */
import { DENIED_NAME_RULE, DENIED_NAME_SECRET, deniedEnvName, settingPlace } from './denied-names.js'
import type { Entry, Environment, MissingEntry, Project } from './types.js'
import { ENV_NAME_RE, RESERVED_ENV_NAMES, SecretsError } from './types.js'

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

/** True for a name `locket env add` would accept: ENV_NAME_RE and not reserved. Extra export. */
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
 * `"E" doesn't exist in PROJECT yet\nenvironments: prod, staging`, hints `locket env add E<flag>` (only for a valid,
 * unreserved name) and `locket env ls<flag>`. Without `explicit`: the saved default, or the sole environment;
 * otherwise `no_env`
 * `no environment selected for PROJECT\nenvironments: …`, hints: the one-off form (`locket run --env E<flag> -- CMD
 * # once` when `opts.command` is non-empty, else `opts.onceHint(E)  # once` when given), then `locket env default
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
    if (isValidEnvName(explicit)) hints.push(`locket env add ${explicit}${flag}`)
    hints.push(`locket env ls${flag}`)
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
    if (command.length > 0) hints.push(`locket run --env ${e}${flag} -- ${shellJoin(command)}  # once`)
    else if (opts?.onceHint !== undefined) hints.push(`${opts.onceHint(e)}  # once`)
    hints.push(`locket env default ${e}${flag}  # remember for ${project.name}`)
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
 * `no entry named X in PROJECT` (hint `locket add X --env ENV<flag>`). Without `only`: every entry of `env` → chosen,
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
        throw new SecretsError('not_found', `no entry named ${name} in ${project.name}`, [`locket add ${name} --env ${env}${flag}`])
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

/**
 * ARCHITECTURE §3 "Denied variable names": why a run may not inject `names` or set `injectAs`, or null when it may.
 * Shared by the agent's `run` and the CLI's own guard (run/spawn.ts), so both say the same.
 * - Denied entries: `invalid_name` "A, B in PROJECT [ENV] cannot be injected by locket run (nothing was run)", each
 *   reason, and hints for every one of them, in the order that never loses a value: read it (`locket get --reveal`),
 *   remove the entry, set it on the command; or rename the entry. `VALUE`, `CMD` and `NEW_NAME` are for the user to
 *   fill in: no value is shown, and a pasted command must not lose the `--only` this run had.
 * - A denied inject_as: `invalid_request`; its value is the environment's name, so there is nothing to keep.
 * `flag` is the ` --project NAME` text (projectFlag), or ''.
 */
export function deniedRunError(
  run: { project: string; env: string; flag: string; names: string[]; injectAs: string | undefined },
): SecretsError | null {
  const { project, env, flag, injectAs } = run
  const denied = run.names.flatMap(n => { const why = deniedEnvName(n); return why === null ? [] : [{ n: shellJoin([n]), why }] })
  if (denied.length > 0) {
    const names = denied.map(d => d.n)
    const at = `--env ${env}${flag}`
    return new SecretsError(
      'invalid_name',
      `${names.join(', ')} in ${project} [${env}] cannot be injected by locket run (nothing was run)\n`
        + `${denied.map(d => `${d.n}: ${d.why}`).join('\n')}\n${DENIED_NAME_RULE}\n`
        + `keep a setting outside locket: save its value, remove the entry, then set it ${settingPlace(names)}\n${DENIED_NAME_SECRET}`,
      [
        ...names.map(n => `locket get ${n} ${at} --reveal  # for a setting: save the value it prints`),
        ...names.map(n => `locket rm ${n} ${at}  # then remove the entry`),
        `locket run ${at} -- env ${names.map(n => `${n}='VALUE'`).join(' ')} CMD  # and set it ${settingPlace(names)}`,
        ...names.map(n => `locket mv ${n} NEW_NAME ${at}  # for a secret: rename it instead`),
      ],
    )
  }
  const why = injectAs !== undefined ? deniedEnvName(injectAs) : null
  if (injectAs === undefined || why === null) return null
  return new SecretsError(
    'invalid_request',
    `environment ${env} of ${project} sets ${injectAs} (inject_as), which locket run does not set (nothing was run)\n`
      + `${injectAs}: ${why}\n${DENIED_NAME_RULE}`,
    [
      `locket env add ${env} --inject-as APP_ENV${flag}  # another variable`,
      `locket env add ${env} --no-inject-as${flag}`,
    ],
  )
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
