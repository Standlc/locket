/**
 * resolve.ts (ARCHITECTURE §6): environment selection over a Project and a ProjectSummary, run resolution, and the
 * pinned texts both raise. Every message and hint is asserted byte for byte.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  deniedRunError, environmentList, isValidEnvName, projectFlag, resolveRun, selectEnvironment, shellJoin,
} from '../src/resolve.js'
import { projectSummary } from '../src/projects.js'
import type { Entry, Environment, Project } from '../src/types.js'
import { SecretsError, exitCodeFor } from '../src/types.js'

const ISO = '2026-11-08T09:00:00.000Z'
const HOME = '/Users/resolve-test'
let savedHome: string | undefined
beforeEach(() => { savedHome = process.env['HOME']; process.env['HOME'] = HOME })
afterEach(() => { if (savedHome === undefined) delete process.env['HOME']; else process.env['HOME'] = savedHome })

let serial = 0
function entry(env: string, name: string): Entry {
  serial++
  return {
    id: `00000000-0000-4000-8000-${String(serial).padStart(12, '0')}`, env, name, kind: 'value',
    value: { nonce: Buffer.alloc(12).toString('base64'), ct: Buffer.alloc(30).toString('base64'), updated_at: ISO }, created_at: ISO,
  }
}

function project(envs: string[], entries: [string, string][] = [], defaultEnv?: string, name = 'api'): Project {
  const p: Project = {
    id: '0b7e0000-0000-4000-8000-000000000001', name, scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }],
    environments: envs.map((n): Environment => ({ name: n })), entries: entries.map(([e, n]) => entry(e, n)), created_at: ISO,
  }
  if (defaultEnv !== undefined) p.default_env = defaultEnv
  return p
}

function caught(fn: () => unknown): SecretsError {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(SecretsError)
    return e as SecretsError
  }
  throw new Error('expected a SecretsError')
}

const CTX = { cwd: '/work/api', repo: null }

describe('environmentList', () => {
  it('names in project order, or (none)', () => {
    expect(environmentList([{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }])).toBe('prod, staging')
    expect(environmentList([])).toBe('(none)')
  })
})

describe('selectEnvironment', () => {
  const both = (p: Project) => [p, projectSummary(p, CTX)] as const

  it('an explicit environment of the project is returned, also with a default set (Project and ProjectSummary)', () => {
    for (const holder of both(project(['prod', 'staging'], [], 'staging'))) {
      expect(selectEnvironment(holder, 'prod')).toBe('prod')
      expect(selectEnvironment(holder, 'staging')).toBe('staging')
    }
  })

  it('without an explicit environment, uses the saved default; multiple environments still need a choice', () => {
    for (const holder of both(project(['prod', 'staging'], [], 'staging'))) expect(selectEnvironment(holder)).toBe('staging')
    expect(projectSummary(project(['prod', 'staging']), CTX).default_env).toBeNull()
  })

  it.each(['prod', 'dev', 'preview'])('uses the sole environment %s without requiring or storing a default', env => {
    const p = project([env])
    const before = structuredClone(p)
    for (const holder of both(p)) {
      expect(selectEnvironment(holder)).toBe(env)
      expect(selectEnvironment(holder, env)).toBe(env)
      expect(caught(() => selectEnvironment(holder, 'missing')).code).toBe('unknown_env')
    }
    expect(projectSummary(p, CTX).default_env).toBe(env)
    expect(p).toEqual(before)
    expect(p).not.toHaveProperty('default_env')
  })

  it('recomputes an inferred default when an environment is added, renamed, or removed', () => {
    const p = project(['dev'])
    expect(selectEnvironment(p)).toBe('dev')
    p.environments.push({ name: 'staging' })
    for (const holder of both(p)) expect(caught(() => selectEnvironment(holder)).code).toBe('no_env')
    p.environments.shift()
    for (const holder of both(p)) expect(selectEnvironment(holder)).toBe('staging')
    p.environments[0]!.name = 'preview'
    for (const holder of both(p)) expect(selectEnvironment(holder)).toBe('preview')
    expect(p).not.toHaveProperty('default_env')
  })

  it('retains an explicitly saved default when another environment is added', () => {
    const p = project(['dev'], [], 'dev')
    p.environments.push({ name: 'prod' })
    for (const holder of both(p)) expect(selectEnvironment(holder)).toBe('dev')
  })

  it('an unknown explicit environment: unknown_env, pinned message and hints', () => {
    for (const holder of both(project(['prod', 'staging']))) {
      const e = caught(() => selectEnvironment(holder, 'dev'))
      expect(e.code).toBe('unknown_env')
      expect(exitCodeFor(e.code)).toBe(2)
      expect(e.message).toBe('"dev" doesn\'t exist in api yet\nenvironments: prod, staging')
      expect(e.hints).toEqual(['locket env add dev', 'locket env ls'])
    }
  })

  it('unknown_env with a named project: the hints carry --project; an invalid or reserved name gets no env add hint', () => {
    const p = project(['prod'])
    expect(caught(() => selectEnvironment(p, 'staging', { projectFlag: ' --project api' })).hints)
      .toEqual(['locket env add staging --project api', 'locket env ls --project api'])
    // A bare project name is accepted as the flag too, and shell-quoted.
    expect(caught(() => selectEnvironment(project(['prod'], [], undefined, 'my app'), 'qa', { projectFlag: 'my app' })).hints)
      .toEqual(["locket env add qa --project 'my app'", "locket env ls --project 'my app'"])
    expect(caught(() => selectEnvironment(p, 'all')).hints).toEqual(['locket env ls'])
    expect(caught(() => selectEnvironment(p, 'Prod')).hints).toEqual(['locket env ls'])
    expect(caught(() => selectEnvironment(p, 'all')).message).toBe('"all" doesn\'t exist in api yet\nenvironments: prod')
  })

  it('an empty project: environments (none)', () => {
    expect(caught(() => selectEnvironment(project([]), 'dev')).message).toBe('"dev" doesn\'t exist in api yet\nenvironments: (none)')
  })

  it('no default: no_env with the one-off run form (the first environment not named prod) and the default hint', () => {
    for (const holder of both(project(['prod', 'staging', 'dev']))) {
      const e = caught(() => selectEnvironment(holder, undefined, { command: ['npm', 'start'] }))
      expect(e.code).toBe('no_env')
      expect(exitCodeFor(e.code)).toBe(3)
      expect(e.message).toBe('no environment selected for api\nenvironments: prod, staging, dev')
      expect(e.hints).toEqual([
        'locket run --env staging -- npm start  # once',
        'locket env default staging  # remember for api',
      ])
    }
  })

  it('no_env: the one-off form from onceHint when there is no command; nothing but the default hint without either', () => {
    const p = project(['staging', 'prod'])
    expect(caught(() => selectEnvironment(p, undefined, { onceHint: e => `locket get KEY --env ${e} --reveal` })).hints).toEqual([
      'locket get KEY --env staging --reveal  # once',
      'locket env default staging  # remember for api',
    ])
    expect(caught(() => selectEnvironment(p)).hints).toEqual(['locket env default staging  # remember for api'])
    // An empty command is "no command".
    expect(caught(() => selectEnvironment(p, undefined, { command: [] })).hints).toEqual(['locket env default staging  # remember for api'])
  })

  it('no_env: a project without environments gets no hint', () => {
    const e = caught(() => selectEnvironment(project([])))
    expect(e.message).toBe('no environment selected for api\nenvironments: (none)')
    expect(e.hints).toEqual([])
  })

  it('no_env with a named project: --project in both hints; the command is shell-quoted', () => {
    const e = caught(() => selectEnvironment(project(['prod', 'staging']), undefined, {
      command: ['sh', '-c', 'psql "$DATABASE_URL"'], projectFlag: projectFlag('api'),
    }))
    expect(e.hints).toEqual([
      `locket run --env staging --project api -- sh -c 'psql "$DATABASE_URL"'  # once`,
      'locket env default staging --project api  # remember for api',
    ])
  })

  it('ignores environment variables and invalid saved defaults; only a sole environment is inferred', () => {
    process.env['LOCKET_ENV'] = 'prod'
    try {
      expect(caught(() => selectEnvironment(project(['prod', 'staging']))).code).toBe('no_env')
      const broken = { name: 'api', environments: [{ name: 'prod' }, { name: 'staging' }], default_env: 'gone' }
      expect(caught(() => selectEnvironment(broken)).code).toBe('no_env')
      expect(selectEnvironment({ name: 'api', environments: [{ name: 'dev' }], default_env: null })).toBe('dev')
      expect(selectEnvironment({ name: 'api', environments: [{ name: 'dev' }], default_env: 'gone' })).toBe('dev')
    } finally {
      delete process.env['LOCKET_ENV']
    }
  })
})

describe('resolveRun', () => {
  const p = project(['prod', 'staging', 'dev'], [
    ['staging', 'DB_URL'], ['prod', 'DB_URL'], ['staging', 'API_KEY'], ['dev', 'REDIS_URL'], ['prod', 'REDIS_URL'],
    ['prod', 'STRIPE_KEY'],
  ])
  const names = (es: Entry[]) => es.map(e => `${e.env}/${e.name}`)

  it('without only: every entry of env, sorted by name; missing = names only in other environments (has in project order)', () => {
    const r = resolveRun(p, 'staging')
    expect(names(r.chosen)).toEqual(['staging/API_KEY', 'staging/DB_URL'])
    expect(r.missing).toEqual([{ name: 'REDIS_URL', has: ['prod', 'dev'] }, { name: 'STRIPE_KEY', has: ['prod'] }])
  })

  it('returns the project entries themselves (ids kept for grant and token coverage)', () => {
    const r = resolveRun(p, 'prod')
    expect(r.chosen.every(c => p.entries.includes(c))).toBe(true)
    expect(names(r.chosen)).toEqual(['prod/DB_URL', 'prod/REDIS_URL', 'prod/STRIPE_KEY'])
    expect(r.missing).toEqual([{ name: 'API_KEY', has: ['staging'] }])
  })

  it('with only: deduplicated; present → chosen, only elsewhere → missing; sorted by name', () => {
    const r = resolveRun(p, 'staging', { only: ['REDIS_URL', 'DB_URL', 'DB_URL'] })
    expect(names(r.chosen)).toEqual(['staging/DB_URL'])
    expect(r.missing).toEqual([{ name: 'REDIS_URL', has: ['prod', 'dev'] }])
    expect(resolveRun(p, 'staging', { only: [] })).toEqual({ chosen: [], missing: [] })
  })

  it('with only: a name with no entry at all → not_found, pinned (with --project when named)', () => {
    const e = caught(() => resolveRun(p, 'staging', { only: ['DB_URL', 'NOPE'] }))
    expect(e.code).toBe('not_found')
    expect(e.message).toBe('no entry named NOPE in api')
    expect(e.hints).toEqual(['locket add NOPE --env staging'])
    expect(caught(() => resolveRun(p, 'staging', { only: ['NOPE'], projectFlag: ' --project api' })).hints)
      .toEqual(['locket add NOPE --env staging --project api'])
  })

  it('an environment without entries: nothing chosen, every name missing', () => {
    const q = project(['prod', 'qa'], [['prod', 'A']])
    expect(resolveRun(q, 'qa')).toEqual({ chosen: [], missing: [{ name: 'A', has: ['prod'] }] })
    expect(resolveRun(project(['prod']), 'prod')).toEqual({ chosen: [], missing: [] })
  })
})

describe('deniedRunError (§3)', () => {
  const RULE = 'locket does not set variables that change how programs start: the code they load, the programs they run, the certificates they trust'
  const KEEP = 'keep a setting outside locket: save its value, remove the entry, then set it in your shell or on the command\n'
    + 'other processes can see command lines: give a secret another name instead'

  it('null when nothing is denied', () => {
    expect(deniedRunError({ project: 'api', env: 'prod', flag: '', names: ['DB_URL', 'NODE_ENV'], injectAs: 'APP_ENV' })).toBeNull()
    expect(deniedRunError({ project: 'api', env: 'prod', flag: '', names: [], injectAs: undefined })).toBeNull()
    expect(deniedRunError({ project: 'api', env: 'prod', flag: '', names: [], injectAs: '' })).toBeNull()
  })

  it('one denied entry: read the value, then remove the entry, then set it on the command; or rename it', () => {
    const e = deniedRunError({ project: 'api', env: 'prod', flag: '', names: ['DB_URL', 'NODE_OPTIONS'], injectAs: undefined })!
    expect(e).toBeInstanceOf(SecretsError)
    expect(e.code).toBe('invalid_name')
    expect(e.message).toBe('NODE_OPTIONS in api [prod] cannot be injected by locket run (nothing was run)\n'
      + `NODE_OPTIONS: Node loads code from its --require and --import options\n${RULE}\n${KEEP}`)
    expect(e.hints).toEqual([
      'locket get NODE_OPTIONS --env prod --reveal  # for a setting: save the value it prints',
      'locket rm NODE_OPTIONS --env prod  # then remove the entry',
      "locket run --env prod -- env NODE_OPTIONS='VALUE' CMD  # and set it in your shell or on the command",
      'locket mv NODE_OPTIONS NEW_NAME --env prod  # for a secret: rename it instead',
    ])
  })

  it('several: hints for every one (the run would be refused again for the ones left), with the project, quoted', () => {
    const e = deniedRunError({ project: "it's", env: 'dev', flag: projectFlag("it's"), names: ['PATH', 'A', 'npm_config_prefix'], injectAs: 'BASH_ENV' })!
    expect(e.message.split('\n')[0]).toBe("PATH, npm_config_prefix in it's [dev] cannot be injected by locket run (nothing was run)")
    const at = `--env dev --project 'it'\\''s'`
    expect(e.hints).toEqual([
      `locket get PATH ${at} --reveal  # for a setting: save the value it prints`,
      `locket get npm_config_prefix ${at} --reveal  # for a setting: save the value it prints`,
      `locket rm PATH ${at}  # then remove the entry`,
      `locket rm npm_config_prefix ${at}  # then remove the entry`,
      `locket run ${at} -- env PATH='VALUE' npm_config_prefix='VALUE' CMD  # and set it in your shell or on the command`,
      `locket mv PATH NEW_NAME ${at}  # for a secret: rename it instead`,
      `locket mv npm_config_prefix NEW_NAME ${at}  # for a secret: rename it instead`,
    ])
  })

  it('a DYLD_* setting is only offered on the command: macOS drops one set in the shell', () => {
    const e = deniedRunError({ project: 'api', env: 'dev', flag: '', names: ['DYLD_LIBRARY_PATH', 'NODE_OPTIONS'], injectAs: undefined })!
    const place = 'set it on the command (macOS drops DYLD_ variables set in the shell)'
    expect(e.message).toContain(`remove the entry, then ${place}\n`)
    expect(e.hints).toContain(`locket run --env dev -- env DYLD_LIBRARY_PATH='VALUE' NODE_OPTIONS='VALUE' CMD  # and ${place}`)
    expect([e.message, ...e.hints!].join('\n')).not.toContain('in your shell')
  })

  it("a denied inject_as holds the environment's name: no setting to keep, another variable or none", () => {
    const e = deniedRunError({ project: 'api', env: 'dev', flag: ' --project api', names: ['DB_URL'], injectAs: 'BASH_ENV' })!
    expect(e.code).toBe('invalid_request')
    expect(e.message).toBe('environment dev of api sets BASH_ENV (inject_as), which locket run does not set (nothing was run)\n'
      + `BASH_ENV: bash runs the file it names before every script\n${RULE}`)
    expect(e.hints).toEqual(['locket env add dev --inject-as APP_ENV --project api  # another variable', 'locket env add dev --no-inject-as --project api'])
  })
})

describe('helpers', () => {
  it('projectFlag', () => {
    expect(projectFlag('api')).toBe(' --project api')
    expect(projectFlag('acme/api')).toBe(' --project acme/api')
    expect(projectFlag(null)).toBe('')
    expect(projectFlag(undefined)).toBe('')
  })

  it('isValidEnvName: ENV_NAME_RE and not reserved', () => {
    for (const ok of ['prod', 'staging-2', 'a', 'v1-all', 'x'.repeat(32)]) expect(isValidEnvName(ok)).toBe(true)
    for (const bad of ['all', 'Prod', '-x', '', 'x'.repeat(33), 'a b', 3]) expect(isValidEnvName(bad)).toBe(false)
  })
})

describe('shellJoin', () => {
  it('leaves plain words unquoted', () => {
    expect(shellJoin(['npm', 'run', 'dev'])).toBe('npm run dev')
    expect(shellJoin(['./script.sh', '--flag=value', '-n', '3', 'a,b:c', 'user@host', '50%', 'x+y'])).toBe('./script.sh --flag=value -n 3 a,b:c user@host 50% x+y')
  })
  it('single-quotes words with spaces, quotes and shell metacharacters', () => {
    expect(shellJoin(['sh', '-c', 'psql "$DATABASE_URL"'])).toBe(`sh -c 'psql "$DATABASE_URL"'`)
    expect(shellJoin(['echo', 'hello world'])).toBe(`echo 'hello world'`)
    expect(shellJoin(['echo', '$HOME'])).toBe(`echo '$HOME'`)
    expect(shellJoin(['ls', '*.js'])).toBe(`ls '*.js'`)
    expect(shellJoin(['cat', '~/x'])).toBe(`cat '~/x'`)
    expect(shellJoin(['a;b'])).toBe(`'a;b'`)
    expect(shellJoin(['a|b', 'a&b', 'a>b', 'a<b', '(a)', '`a`', 'a\\b', '!a', 'a#b', 'a?b', '[a]', '{a}', 'a^b'])).toBe(
      `'a|b' 'a&b' 'a>b' 'a<b' '(a)' '\`a\`' 'a\\b' '!a' 'a#b' 'a?b' '[a]' '{a}' 'a^b'`,
    )
  })
  it('escapes embedded single quotes POSIX-style', () => {
    expect(shellJoin(["it's"])).toBe(`'it'\\''s'`)
    expect(shellJoin(["'"])).toBe(`''\\'''`)
  })
  it('represents an empty word and an empty argv', () => {
    expect(shellJoin([''])).toBe(`''`)
    expect(shellJoin(['echo', '', 'x'])).toBe(`echo '' x`)
    expect(shellJoin([])).toBe('')
  })
  it('quotes newlines and tabs', () => {
    expect(shellJoin(['a\nb'])).toBe(`'a\nb'`)
    expect(shellJoin(['a\tb'])).toBe(`'a\tb'`)
  })
})
