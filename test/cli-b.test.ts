/**
 * CLI group B (ARCHITECTURE §13, §16): project, env, grants, lock, log, settings, agent status, doctor, import,
 * export and migrate, through run(argv) with the fakes of test/helpers/cli.ts and the real send() over a fake agent
 * client. The migrate rendering and its questions are golden-tested on a fake TTY and without one, over the core's
 * golden plans of the v1 fixtures (test/fixtures/v1/plans).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { table, when } from '../src/cli/format.js'
import { formatDotenv } from '../src/dotenv.js'
import {
  CHANGES_HEADLINE, NOTHING_CHANGED, PLAN_HEADLINE, catchAllQuestion, changesBlock, noteLine, renderPlan, totalsLine, undoLines,
} from '../src/cli/commands/migrate.js'
import { requesterLines } from '../src/cli/commands/agent.js'
import type { GrantView, Request, Response, StatusResponse, TokenView } from '../src/protocol.js'
import type { AuditEntry, MigrationNote, MigrationPlan } from '../src/types.js'
import { DEFAULT_SETTINGS, NESTED_MARKER, TOKEN_ENV } from '../src/types.js'
import {
  API, IN_API, IN_NEW, IN_WEB, OUTSIDE, STATUS, WEB, cleanupHomes, errorText, fake, listFor, projectResponse,
  resetOutput, startCapture, stderr, stdout, stopCapture, type ProjectSpec,
} from './helpers/cli.js'

beforeEach(() => {
  startCapture()
  delete process.env[NESTED_MARKER]
  delete process.env[TOKEN_ENV]
})

afterEach(() => {
  stopCapture()
  cleanupHomes()
})

const NOW = new Date(2026, 10, 8, 14, 22, 0).getTime()
const NEW: ProjectSpec = {
  id: 'p-new', name: 'new', scopes: [{ kind: 'repo', identity: 'github.com/acme/new' }],
  environments: [{ name: 'prod' }], default_env: null, entries: [],
}

// ---------------------------------------------------------------------------
// project

describe('project', () => {
  it('ls: NAME REPOSITORY ENVIRONMENTS DEFAULT ENTRIES, * before the project this directory resolves to (golden)', async () => {
    const f = fake()
    expect(await f.run(['project', 'ls'])).toBe(0)
    expect(stdout()).toBe([
      '   NAME    REPOSITORY           ENVIRONMENTS   DEFAULT  ENTRIES',
      '*  api     github.com/acme/api  prod, staging  staging  5',
      '   global  not linked           prod, staging  -        2',
      '   web     github.com/acme/web  prod           prod     0',
      '',
    ].join('\n'))
    resetOutput()
    expect(await fake().run(['project'])).toBe(0)
    expect(stdout()).toContain('*  api')
  })

  it('add fixes the repository association from the current folder, including before git init', async () => {
    const pending: ProjectSpec = { id: 'p-pending', name: 'scratch', scopes: [{ kind: 'repo', identity: 'dir:/work/scratch/.git' }], environments: [{ name: 'prod' }], default_env: null, entries: [] }
    const f = fake({ caller: OUTSIDE, respond: () => projectResponse(pending, OUTSIDE) })
    expect(await f.run(['project', 'add', 'scratch'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ type: 'project_add', name: 'scratch', caller: OUTSIDE })
    expect(f.requests[0]).not.toHaveProperty('scopes')
    expect(stderr()).toBe('created project scratch (/work/scratch), environments prod\n')
    resetOutput()
    const g = fake({ caller: IN_NEW, respond: () => projectResponse(NEW, IN_NEW) })
    expect(await g.run(['project', 'add', 'new'])).toBe(0)
    expect(g.requests[0]).not.toHaveProperty('scopes')
    expect(stderr()).toBe('created project new (github.com/acme/new), environments prod\n')
  })

  it('rename', async () => {
    const f = fake({ respond: () => projectResponse({ ...API, name: 'backend' }, IN_API) })
    expect(await f.run(['project', 'rename', 'api', 'backend'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ type: 'project_rename', project: { name: 'api' }, to: 'backend' })
    expect(stderr()).toBe('renamed project api to backend\n')
  })

  it('rm of a project with entries: the TTY question; y → deleteEntries; n → cancelled', async () => {
    const f = fake({ respond: () => ({ type: 'ok' }) })
    expect(await f.run(['project', 'rm', 'api'])).toBe(0)
    expect(f.confirmLabels).toEqual(['api has 5 secrets. Delete them too? [y/N]'])
    expect(f.requests[1]).toEqual(expect.objectContaining({ type: 'project_remove', project: { id: 'p-api' }, deleteEntries: true }))
    expect(stderr()).toBe('removed project api and its 5 secrets\n')
    resetOutput()
    const g = fake({ confirms: [false] })
    expect(await g.run(['project', 'rm', 'api'])).toBe(130)
    expect(g.requests.map(r => r.type)).toEqual(['list'])
  })

  it('rm without a TTY: --yes means yes; without it the agent refuses (exit 2); an empty project asks nothing', async () => {
    const f = fake({ tty: false, respond: () => ({ type: 'ok' }) })
    expect(await f.run(['project', 'rm', 'api', '--yes'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'project_remove', deleteEntries: true })
    resetOutput()
    const refusal: Response = { type: 'error', code: 'invalid_request', message: 'api still has 5 entries', hints: ['secrets project rm api --yes  # deletes them too'] }
    const g = fake({ tty: false, respond: () => refusal })
    expect(await g.run(['project', 'rm', 'api'])).toBe(2)
    expect((g.requests[1] as Extract<Request, { type: 'project_remove' }>).deleteEntries).toBeUndefined()
    expect(stderr()).toBe(errorText('api still has 5 entries', ['secrets project rm api --yes  # deletes them too']))
    resetOutput()
    const h = fake({ respond: () => ({ type: 'ok' }) })
    expect(await h.run(['project', 'rm', 'web'])).toBe(0)
    expect(h.confirmLabels).toEqual([])
    expect(stderr()).toBe('removed project web\n')
  })
})

// ---------------------------------------------------------------------------
// Removed scope controls

describe('fixed repository associations', () => {
  it.each([['scope', 'ls'], ['scope', 'add', 'repo:github.com/acme/api'], ['scope', 'rm', 'repo:github.com/acme/api'], ['project', 'add', 'api', '--scope', 'any']])('rejects removed scope controls: %s', async (...argv) => {
    const f = fake()
    expect(await f.run(argv)).toBe(2)
    expect(f.requests).toEqual([])
  })

  it('does not advertise scope commands or project scope options', async () => {
    const f = fake()
    expect(await f.run(['--help'])).toBe(0)
    expect(stdout()).not.toMatch(/scope\s+\[/)
    resetOutput()
    expect(await f.run(['project', 'add', '--help'])).toBe(0)
    expect(stdout()).not.toContain('--scope')
  })
})

// ---------------------------------------------------------------------------
// env

describe('env', () => {
  it('ls: the project, then NAME INJECT_AS ENTRIES DEFAULT', async () => {
    const f = fake()
    expect(await f.run(['env', 'ls'])).toBe(0)
    expect(stdout()).toBe('api\nNAME     INJECT_AS  ENTRIES  DEFAULT\nprod     -          1\nstaging  APP_ENV    4        default\n')
  })

  it('add in a fresh repo creates the repo\'s project with it (golden)', async () => {
    const created: ProjectSpec = { ...NEW, environments: [{ name: 'prod' }, { name: 'staging' }] }
    const f = fake({ caller: IN_NEW, list: listFor(IN_NEW, [API, WEB]), respond: () => projectResponse(created, IN_NEW, { created: { project: true, env: true } }) })
    expect(await f.run(['env', 'add', 'staging'])).toBe(0)
    const req = f.requests[1] as Extract<Request, { type: 'env_add' }>
    expect(req).toMatchObject({ type: 'env_add', name: 'staging', create: { project: true } })
    expect(req.project).toBeUndefined()
    expect(stderr()).toBe('created project new for this repo (github.com/acme/new)\nadded environment staging to new\n')
  })

  it('add on an existing environment with --inject-as / --no-inject-as is env_update; without a flag the agent says exists', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['env', 'add', 'staging', '--inject-as', 'RUN_ENV'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'env_update', name: 'staging', inject_as: 'RUN_ENV' })
    expect(stderr()).toBe('api [staging]: inject_as RUN_ENV\n')
    resetOutput()
    const g = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await g.run(['env', 'add', 'staging', '--no-inject-as'])).toBe(0)
    expect(g.requests[1]).toMatchObject({ type: 'env_update', name: 'staging', inject_as: null })
    resetOutput()
    const h = fake({ respond: () => ({ type: 'error', code: 'exists', message: 'environment staging already exists in api' }) })
    expect(await h.run(['env', 'add', 'staging'])).toBe(1)
    expect(h.requests[1]).toMatchObject({ type: 'env_add', name: 'staging' })
    resetOutput()
    const k = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await k.run(['env', 'add', 'dev', '--inject-as', 'APP_ENV'])).toBe(0)
    expect(k.requests[1]).toMatchObject({ type: 'env_add', name: 'dev', inject_as: 'APP_ENV' })
    expect(stderr()).toBe('added environment dev to api (inject_as APP_ENV)\n')
  })

  it('rename and default', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['env', 'rename', 'staging', 'stage'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ type: 'env_rename', from: 'staging', to: 'stage' })
    expect(stderr()).toBe('renamed api [staging] to [stage]; its entries were re-encrypted, its grants and tokens ended\n')
    resetOutput()
    expect(await fake().run(['env', 'default'])).toBe(0)
    expect(stdout()).toBe('staging\n')
    resetOutput()
    expect(await fake({ caller: IN_WEB }).run(['env', 'default'])).toBe(0)
    expect(stdout()).toBe('prod\n')
    expect(stderr()).toBe('')
    resetOutput()
    const g = fake({ caller: IN_WEB, respond: () => projectResponse(WEB, IN_WEB) })
    expect(await g.run(['env', 'default', 'prod'])).toBe(0)
    expect(g.requests[0]).toMatchObject({ type: 'env_default', env: 'prod' })
    expect(stderr()).toBe('the default environment of web is now prod\n')
  })

  it('default reports a sole custom environment, while multiple environments still need a choice', async () => {
    const sandbox: ProjectSpec = { ...WEB, environments: [{ name: 'sandbox' }] }
    expect(await fake({ caller: IN_WEB, list: listFor(IN_WEB, [sandbox]) }).run(['env', 'default'])).toBe(0)
    expect(stdout()).toBe('sandbox\n')
    expect(stderr()).toBe('')
    expect(sandbox.default_env).toBeNull()
    resetOutput()
    const multiple = { ...sandbox, environments: [...sandbox.environments, { name: 'prod' }] }
    expect(await fake({ caller: IN_WEB, list: listFor(IN_WEB, [multiple]) }).run(['env', 'default'])).toBe(0)
    expect(stdout()).toBe('')
    expect(stderr()).toBe('web has no default environment  (secrets env default sandbox)\n')
  })

  it('rm with entries: the TTY question; --yes without one; an empty environment asks nothing', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['env', 'rm', 'staging'])).toBe(0)
    expect(f.confirmLabels).toEqual(['api [staging] has 4 secrets. Delete them too? [y/N]'])
    expect(f.requests[1]).toMatchObject({ type: 'env_remove', name: 'staging', deleteEntries: true })
    expect(stderr()).toBe('removed environment staging from api and its 4 secrets\n')
    resetOutput()
    const g = fake({ tty: false, respond: () => projectResponse(API, IN_API) })
    expect(await g.run(['env', 'rm', 'prod', '--yes'])).toBe(0)
    expect(g.requests[1]).toMatchObject({ type: 'env_remove', name: 'prod', deleteEntries: true })
    resetOutput()
    const h = fake({ caller: IN_WEB, respond: () => projectResponse(WEB, IN_WEB) })
    expect(await h.run(['env', 'rm', 'prod'])).toBe(0)
    expect(h.confirmLabels).toEqual([])
    expect((h.requests[1] as Extract<Request, { type: 'env_remove' }>).deleteEntries).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// grants, lock

const RUN_GRANT: GrantView = {
  id: 'aaaa1111-0000-4000-8000-000000000001', kind: 'run', project: { id: 'p-api', name: 'api' }, env: 'staging', names: 'all',
  until: 'time', created_at: NOW, expires_at: NOW + 15 * 60_000, requester: 'secrets ← zsh ← iTerm2',
}
const WRITE_GRANT: GrantView = { ...RUN_GRANT, id: 'bbbb2222-0000-4000-8000-000000000002', kind: 'write', until: 'lock', expires_at: NOW + 12 * 3_600_000 }
const SESSION_TOKEN: TokenView = {
  id: 'cccc3333-0000-4000-8000-000000000003', project: { id: 'p-api', name: 'api' }, env: 'staging', names: ['PSQL_URL', 'STRIPE_KEY'],
  requested: ['PSQL_URL', 'STRIPE_KEY'], label: 'claude: fix the failing payment tests',
  root: { pid: 4242, name: 'claude', path: '/Users/me/.local/share/claude/versions/2.1.319' }, agent: 'claude (4242)',
  until: 'session', created_at: NOW, expires_at: null,
}
const TIMED_TOKEN: TokenView = {
  ...SESSION_TOKEN, id: 'abcd4444-0000-4000-8000-000000000004', names: ['DB_URL'], requested: ['DB_URL'], label: null,
  root: { pid: 812, name: 'zsh', path: '/bin/zsh' }, agent: null, until: 'time', expires_at: NOW + 60 * 60_000,
}

describe('grants and lock', () => {
  it('grants ls: KIND PROJECT ENV NAMES EXPIRES WHO ID, tokens included (golden)', async () => {
    const f = fake({ now: NOW, respond: () => ({ type: 'grants', grants: [RUN_GRANT, WRITE_GRANT], tokens: [SESSION_TOKEN, TIMED_TOKEN] }) })
    expect(await f.run(['grants', 'ls'])).toBe(0)
    expect(stdout()).toBe(table([
      ['run', 'api', 'staging', 'all', when(NOW + 15 * 60_000, NOW), 'secrets ← zsh ← iTerm2', 'aaaa1111'],
      ['write', 'api', 'staging', 'all', `lock (max ${when(NOW + 12 * 3_600_000, NOW)})`, 'secrets ← zsh ← iTerm2', 'bbbb2222'],
      ['token', 'api', 'staging', 'PSQL_URL,STRIPE_KEY', 'claude (4242) exits', 'claude (4242) "claude: fix the failing…"', 'cccc3333'],
      ['token', 'api', 'staging', 'DB_URL', when(NOW + 60 * 60_000, NOW), 'zsh (812)', 'abcd4444'],
    ], { header: ['KIND', 'PROJECT', 'ENV', 'NAMES', 'EXPIRES', 'WHO', 'ID'] }) + '\n')
    resetOutput()
    expect(await fake({ respond: () => ({ type: 'grants', grants: [], tokens: [] }) }).run(['grants'])).toBe(0)
    expect(stderr()).toBe('no grants or tokens\n')
  })

  it('revoke resolves a unique prefix among grants and tokens; ambiguous and unknown prefixes fail', async () => {
    const list: Response = { type: 'grants', grants: [RUN_GRANT, WRITE_GRANT], tokens: [SESSION_TOKEN, TIMED_TOKEN] }
    const f = fake({ respond: req => (req.type === 'grants_list' ? list : { type: 'revoked', count: 1 }) })
    expect(await f.run(['grants', 'revoke', 'cccc'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'grant_revoke', id: SESSION_TOKEN.id })
    expect(stderr()).toBe('revoked token cccc3333 (api [staging])\n')
    resetOutput()
    const g = fake({ respond: () => list })
    expect(await g.run(['grants', 'revoke', 'a'])).toBe(1)
    expect(stderr().split('\n')[0]).toBe('error: several grants or tokens match a; use a longer prefix')
    resetOutput()
    expect(await fake({ respond: () => list }).run(['grants', 'revoke', 'zz'])).toBe(1)
    expect(stderr()).toBe(errorText('no grant or token matching zz', ['secrets grants ls']))
    resetOutput()
    const h = fake({ respond: () => ({ type: 'revoked', count: 3 }) })
    expect(await h.run(['grants', 'revoke', '--all'])).toBe(0)
    expect(h.requests[0]).toMatchObject({ type: 'grant_revoke', id: 'all' })
    expect(stderr()).toBe('revoked 3 grants and tokens\n')
    expect(await fake().run(['grants', 'revoke'])).toBe(2)
  })

  it('lock', async () => {
    const f = fake({ respond: () => ({ type: 'revoked', count: 2 }) })
    expect(await f.run(['lock'])).toBe(0)
    expect(stderr()).toBe('locked; 2 grants and tokens ended\n')
  })
})

// ---------------------------------------------------------------------------
// log

describe('log', () => {
  it('reads audit.jsonl without the agent; --project and --env filter; BY is the agent, unverified or the chain', async () => {
    const f = fake({ now: NOW })
    const base = { pid: 1, cwd: '/work/api', repo: 'github.com/acme/api', names: ['DB_URL'] }
    const entries: AuditEntry[] = [
      { ...base, ts: new Date(NOW - 60_000).toISOString(), op: 'run', project: 'api', env: 'staging', command: ['npm', 'test'], outcome: 'token', token_id: 'cccc3333-x', agent: 'claude (4242)', chain: 'secrets ← zsh ← claude (4242)', verified: true },
      { ...base, ts: new Date(NOW - 30_000).toISOString(), op: 'set', project: 'api', env: 'prod', command: [], outcome: 'prompt', verified: false, detail: 'unverified: no_helper' },
      { ...base, ts: new Date(NOW - 10_000).toISOString(), op: 'get', project: 'web', env: 'prod', command: [], outcome: 'denied', detail: 'user', chain: 'secrets ← zsh ← iTerm2', verified: true },
    ]
    fs.writeFileSync(path.join(f.home, 'audit.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n')
    expect(await f.run(['log'])).toBe(0)
    expect(stdout()).toBe(table([
      [when(NOW - 60_000, NOW), 'api', 'staging', 'npm test', '1', 'token cccc3333', 'claude (4242)'],
      [when(NOW - 30_000, NOW), 'api', 'prod', 'set', '1', 'prompt', 'unverified'],
      [when(NOW - 10_000, NOW), 'web', 'prod', 'get', '1', 'denied user', 'secrets ← zsh ← iTerm2'],
    ], { header: ['TIME', 'PROJECT', 'ENV', 'WHAT', 'N', 'OUTCOME', 'BY'] }) + '\n')
    expect(f.requests).toEqual([])
    resetOutput()
    expect(await f.run(['log', '--project', 'API', '--env', 'prod', '-n', '5'])).toBe(0)
    expect(stdout().trim().split('\n')).toHaveLength(2)
    resetOutput()
    expect(await fake().run(['log'])).toBe(0)
    expect(stderr()).toBe('no log entries\n')
  })
})

// ---------------------------------------------------------------------------
// settings, agent status, doctor

describe('settings', () => {
  it('shows the settings, the agent lists included', async () => {
    const f = fake()
    expect(await f.run(['settings'])).toBe(0)
    expect(stdout()).toBe([
      'lock-on-sleep      on',
      'idle-minutes       30',
      'clipboard-seconds  30',
      `agents             ${DEFAULT_SETTINGS.agent_executables.join(',')}`,
      `agent-markers      ${DEFAULT_SETTINGS.agent_env_markers.join(',')}`,
      '',
    ].join('\n'))
  })

  it('--agents and --agent-markers replace whole lists; scalar flags are validated before any request', async () => {
    const updated: StatusResponse = { ...STATUS, settings: { ...STATUS.settings, agent_executables: ['claude', 'myagent'], agent_env_markers: ['CLAUDECODE=1'] } }
    const f = fake({ respond: () => updated })
    expect(await f.run(['settings', '--agents', 'claude, myagent,', '--agent-markers', 'CLAUDECODE=1', '--idle-minutes', '45'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ type: 'settings_update', settings: { agent_executables: ['claude', 'myagent'], agent_env_markers: ['CLAUDECODE=1'], agent_idle_minutes: 45 } })
    expect(stdout()).toContain('agents             claude,myagent\n')
    const refusal: Response = { type: 'error', code: 'invalid_request', message: 'the agent lists can be changed only by a verified process with no AI agent in its chain' }
    resetOutput()
    expect(await fake({ respond: () => refusal }).run(['settings', '--agents', ''])).toBe(2)
    expect(stderr()).toBe(errorText(refusal.message))
    resetOutput()
    const g = fake()
    expect(await g.run(['settings', '--idle-minutes', '0'])).toBe(2)
    expect(await g.run(['settings', '--lock-on-sleep', 'maybe'])).toBe(2)
    expect(g.requests).toEqual([])
  })
})

describe('agent status and doctor', () => {
  it('agent status without an agent never starts one', async () => {
    const f = fake({ running: null })
    expect(await f.run(['agent', 'status'])).toBe(0)
    expect(stdout()).toBe([
      'agent: not running',
      `vault: ${f.home}/vault.json (missing)`,
      'unlocked: no',
      'grants: 0',
      'tokens: 0',
      'protectors: none',
      'helper: unknown (agent not running)',
      'peer identity: unknown (agent not running)',
      'window: unavailable (the window is not built in this version)',
      'settings: idle 30m, lock on sleep yes, clipboard clear 30s',
      '',
    ].join('\n'))
    expect(f.connects).toEqual([])
  })

  it('agent status of a running agent: vault format, peer identity, tokens, the window', async () => {
    const f = fake({ running: { ...STATUS, tokens: [SESSION_TOKEN], vaultFormat: 1 }, window: { ok: true, bundle: { path: '/opt/ls/Load Secrets.app', dev: false, bundleId: 'com.load-secrets.window' } } })
    expect(await f.run(['agent', 'status'])).toBe(0)
    const lines = stdout().split('\n')
    expect(lines).toContain('agent: running (pid 777)')
    expect(lines).toContain(`vault: ${f.home}/vault.json (format 1, load-secrets 0.3: run secrets migrate)`)
    expect(lines).toContain('tokens: 1')
    expect(lines).toContain('peer identity: none (the native helper is disabled (LOAD_SECRETS_HELPER=none); no user grants, no tokens: every run asks)')
    expect(lines).toContain('window: /opt/ls/Load Secrets.app')
    expect(f.connects).toEqual([{ home: f.home, autoStart: false }])
  })

  it('doctor asks the agent who this process is (whoami) and prints the chain, the agent and the token root', async () => {
    const requester = { verified: true, chain: 'secrets ← zsh ← iTerm2', agent: null, tokenRoot: 'zsh (812)' }
    const f = fake({ running: { ...STATUS, requester } })
    const code = await f.run(['doctor'])
    expect(code).toBe(1)   // the fake home has no vault: a failed check
    const out = stdout()
    expect(out).toContain('✗ vault ')
    expect(out).toContain('! window unavailable (the window is not built in this version)\n')
    expect(out).toContain('! peer identity: none (')
    expect(out).toContain('\nthis process: secrets ← zsh ← iTerm2\n  no AI agent detected\n  a token would bind to zsh (812)\n')
    expect(out).toContain(`agent executables: ${DEFAULT_SETTINGS.agent_executables.join(', ')}\nagent markers: ${DEFAULT_SETTINGS.agent_env_markers.join(', ')}\n`)
    expect(f.requests.find(r => r.type === 'status' && r.whoami === true)).toBeDefined()
    expect(f.connects).toContainEqual({ home: f.home, autoStart: true })
  })

  it('requesterLines: an agent, refused tokens, an unverified process', () => {
    expect(requesterLines({ verified: true, chain: 'secrets ← bash ← claude (4242) ← zsh', agent: 'claude (4242)', tokenRoot: 'claude (4242)' })).toEqual([
      'this process: secrets ← bash ← claude (4242) ← zsh',
      '  AI agent: claude (4242) (user grants never cover it)',
      '  a token would bind to claude (4242)',
    ])
    expect(requesterLines({ verified: true, chain: 'secrets ← zsh ← Cursor', agent: 'an AI agent (CURSOR_AGENT=1)', tokenRoot: null, tokenRefused: 'marker-only agent' })[2]).toBe('  no token: marker-only agent')
    expect(requesterLines({ verified: false, whyUnverified: 'the native helper is not available, so the calling process cannot be verified', chain: '', agent: null, tokenRoot: null })).toEqual([
      'this process: not verified (the native helper is not available, so the calling process cannot be verified)',
      '  treated as possibly an AI agent: no user grant covers it and no token is issued or accepted',
    ])
  })
})

// ---------------------------------------------------------------------------
// import / export

describe('import and export', () => {
  it('import: one request with every entry; the summary line; --dry-run sends nothing', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API, { imported: { created: ['NEW_ONE'], updated: ['DB_URL'] } }) })
    const file = path.join(f.home, 'staging.env')
    fs.writeFileSync(file, 'NEW_ONE=1\nDB_URL="postgres://x"\n')
    expect(await f.run(['import', file, '--env', 'staging'])).toBe(0)
    const req = f.requests[1] as Extract<Request, { type: 'import' }>
    expect(req).toMatchObject({ type: 'import', env: 'staging' })
    expect(req.entries.map(e => [e.name, Buffer.from(e.value, 'base64').toString()])).toEqual([['NEW_ONE', '1'], ['DB_URL', 'postgres://x']])
    expect(stderr()).toBe('imported 2 into api [staging] (1 new, 1 replaced)\n')
    resetOutput()
    const g = fake()
    expect(await g.run(['import', file, '--dry-run'])).toBe(0)
    expect(stdout()).toBe('NEW_ONE\nDB_URL\n')
    expect(g.requests).toEqual([])
  })

  it('import in a fresh repo creates the project and asks about a missing environment', async () => {
    const f = fake({ caller: IN_NEW, list: listFor(IN_NEW, [API, WEB]), respond: () => projectResponse(NEW, IN_NEW, { created: { project: true, env: true }, imported: { created: ['A'], updated: [] } }) })
    const file = path.join(f.home, 'x.env')
    fs.writeFileSync(file, 'A=1\n')
    expect(await f.run(['import', file, '--env', 'staging'])).toBe(0)
    expect(f.confirmLabels).toEqual(['"staging" doesn\'t exist in new yet. Create it? [y/N]'])
    expect(f.requests[1]).toMatchObject({ type: 'import', env: 'staging', create: { project: true, env: true } })
    expect(stderr()).toBe('created project new for this repo (github.com/acme/new)\nimported 1 into new [staging] (1 new, 0 replaced)\n')
  })

  it('import refuses invalid names by line, before any request (exit 2)', async () => {
    const f = fake()
    const file = path.join(f.home, 'bad.env')
    fs.writeFileSync(file, 'GOOD=1\n-----BEGIN=x\n')
    expect(await f.run(['import', file, '--env', 'staging'])).toBe(2)
    expect(f.requests).toEqual([])
  })

  it('export needs --i-know; prints NAME=value lines and a warning', async () => {
    expect(await fake().run(['export', '--env', 'prod'])).toBe(2)
    expect(stderr()).toBe(errorText('export prints every value in plaintext; add --i-know to confirm', ['secrets export --env prod --i-know']))
    resetOutput()
    const res: Response = { type: 'export', project: { id: 'p-api', name: 'api' }, env: 'prod', entries: [{ name: 'DB_URL', kind: 'value', value: Buffer.from('postgres://p').toString('base64') }] }
    const f = fake({ respond: () => res })
    expect(await f.run(['export', '--env', 'prod', '--i-know'])).toBe(0)
    expect(stdout()).toBe(formatDotenv([{ name: 'DB_URL', value: 'postgres://p' }]))
    expect(stderr()).toBe('! 1 value printed in plaintext from api [prod]\n')
  })
})

// ---------------------------------------------------------------------------
// migrate

const PLANS = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'v1', 'plans')
const plan = (name: string): MigrationPlan => JSON.parse(fs.readFileSync(path.join(PLANS, `${name}.json`), 'utf8')) as MigrationPlan

describe('migrate rendering', () => {
  it('reproduces the pinned example of ARCHITECTURE §16 byte for byte', () => {
    const own = (env: string, name: string) => ({ env, name, kind: 'value' as const, source: { recordId: `r-${name}`, recordName: name, envKey: env }, via: 'own' as const })
    const example: MigrationPlan = {
      projects: [
        {
          name: 'api', scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }], environments: [{ name: 'prod' }, { name: 'staging' }],
          default_env: 'staging', catchAll: false,
          entries: [own('prod', 'DATABASE_URL'), own('staging', 'DATABASE_URL'), { ...own('staging', 'OPENAI_API_KEY'), via: 'catch_all_copy' }],
        },
        {
          name: 'global', scopes: [{ kind: 'any' }], environments: [{ name: 'prod' }, { name: 'staging' }], default_env: null, catchAll: true,
          entries: [{ ...own('prod', 'OPENAI_API_KEY'), via: 'all' }, { ...own('staging', 'OPENAI_API_KEY'), via: 'all' }],
        },
      ],
      notes: [],
      counts: { records: 9, values: 14, projects: 3, entries: 15 },
      digest: 'd',
    }
    expect(renderPlan(example)).toBe([
      'load-secrets 0.4 keeps secrets per project and environment. Your 0.3 vault becomes:',
      '',
      'api       repo:github.com/acme/api   environments prod, staging   default staging',
      '  prod     DATABASE_URL     own value',
      '  staging  DATABASE_URL     own value',
      '  staging  OPENAI_API_KEY   copied from the catch-all',
      'global    any (catch-all)            environments prod, staging   no default',
      '  prod     OPENAI_API_KEY   all value',
      '  staging  OPENAI_API_KEY   all value',
      '',
      'What changes for your runs:',
      '  - a directory loads one project now (0.3 merged every matching scope)',
      '  - only repository projects load automatically; use --project NAME for legacy folder, glob and catch-all projects',
      '',
      '14 values from 9 secrets → 15 entries in 3 projects. Nothing is dropped.',
      '',
    ].join('\n'))
    expect(catchAllQuestion(example)).toBe("0.3 loaded the catch-all's OPENAI_API_KEY in every directory. Copy it into api so its runs keep it?")
  })

  it('the 0.3 walkthrough vault, default plan and declined plan (golden)', () => {
    expect(renderPlan(plan('walkthrough.copy'))).toBe([
      PLAN_HEADLINE,
      '',
      'app       repo:github.com/cleavr/app   environments dev, staging, prod   default dev',
      '  dev      DATABASE_URL                     own value',
      '  dev      GOOGLE_APPLICATION_CREDENTIALS   own value',
      '  dev      NEXT_PUBLIC_API_URL              own value',
      '  dev      OPENAI_API_KEY                   copied from the catch-all',
      '  dev      REDIS_URL                        own value',
      '  dev      SENTRY_DSN                       own value',
      '  staging  OPENAI_API_KEY                   copied from the catch-all',
      '  staging  STRIPE_KEY                       own value',
      '  prod     OPENAI_API_KEY                   copied from the catch-all',
      'global    any (catch-all)              environments dev, staging, prod   no default',
      '  dev      OPENAI_API_KEY                   all value',
      '  staging  OPENAI_API_KEY                   all value',
      '  prod     OPENAI_API_KEY                   all value',
      '',
      CHANGES_HEADLINE,
      '  - a directory loads one project now (0.3 merged every matching scope)',
      '  - only repository projects load automatically; use --project NAME for legacy folder, glob and catch-all projects',
      '  - prod is no longer protected: every environment asks the same way',
      '',
      '7 values from 7 secrets → 12 entries in 2 projects. Nothing is dropped.',
      '',
    ].join('\n'))
    expect(catchAllQuestion(plan('walkthrough.copy'))).toBe("0.3 loaded the catch-all's OPENAI_API_KEY in every directory. Copy it into app so its runs keep it?")
    expect(catchAllQuestion(plan('walkthrough.keep'))).toBeNull()
    expect(changesBlock(plan('walkthrough.keep'))).toEqual([
      CHANGES_HEADLINE,
      '  - a directory loads one project now (0.3 merged every matching scope)',
      '  - only repository projects load automatically; use --project NAME for legacy folder, glob and catch-all projects',
      '  - runs in app no longer get OPENAI_API_KEY (0.3 loaded it from the catch-all)',
      '  - prod is no longer protected: every environment asks the same way',
    ])
  })

  it('a 0.3 secret added from home: path_shadows_repos (golden)', () => {
    expect(renderPlan(plan('home.copy'))).toBe([
      PLAN_HEADLINE,
      '',
      'api        repo:github.com/fixture/api   environments dev   no default',
      '  dev  API_KEY      own value',
      'fixture    path:/Users/fixture           environments dev   no default',
      '  dev  HOME_TOKEN   own value',
      '',
      CHANGES_HEADLINE,
      '  - a directory loads one project now (0.3 merged every matching scope)',
      '  - only repository projects load automatically; use --project NAME for legacy folder, glob and catch-all projects',
      '  - fixture keeps its legacy folder association for /Users/fixture; use --project fixture to access it explicitly',
      '  - prod is no longer protected: every environment asks the same way',
      '',
      '2 values from 2 secrets → 2 entries in 2 projects. Nothing is dropped.',
      '',
    ].join('\n'))
  })

  it('an empty vault', () => {
    expect(renderPlan(plan('empty.copy'))).toBe(`${PLAN_HEADLINE}\n\n${CHANGES_HEADLINE}\n  - a directory loads one project now (0.3 merged every matching scope)\n  - the vault has no secrets\n\n0 values from 0 secrets → 0 entries in 0 projects. Nothing is dropped.\n`)
  })

  it('every note kind has its pinned line; renamed and shadowed entries show their source', () => {
    const p = plan('ambiguous.copy')
    const text = renderPlan(p)
    expect(text).toContain('(renamed from ')
    const lines: Record<MigrationNote['kind'], string> = {
      catch_all_not_merged: noteLine({ kind: 'catch_all_not_merged', project: 'api', catchAll: 'global', names: ['A', 'B'] }, p),
      nested_project: noteLine({ kind: 'nested_project', inner: 'tools', outer: 'api' }, p),
      path_shadows_repos: noteLine({ kind: 'path_shadows_repos', project: 'src', dir: '/work/src' }, p),
      renamed: noteLine({ kind: 'renamed', project: 'api', env: 'staging', from: 'KEY', to: 'KEY_2' }, p),
      default_dropped: noteLine({ kind: 'default_dropped', scope: { kind: 'path', dir: '/work/gone' }, env: 'dev' }, p),
      shadowed_all: noteLine({ kind: 'shadowed_all', project: 'nowhere', name: 'TOKEN' }, p),
      protected_dropped: noteLine({ kind: 'protected_dropped', envs: ['prod', 'live'] }, p),
      multi_scope: noteLine({ kind: 'multi_scope', recordId: 'r', name: 'SHARED', projects: ['api', 'web'] }, p),
      no_values: noteLine({ kind: 'no_values', recordId: 'r', name: 'EMPTY' }, p),
      empty_vault: noteLine({ kind: 'empty_vault' }, p),
    }
    expect(lines).toEqual({
      catch_all_not_merged: 'runs in api no longer get A, B (0.3 loaded them from the catch-all)',
      nested_project: "api loads automatically in its repository; use --project tools for tools's legacy folder project",
      path_shadows_repos: 'src keeps its legacy folder association for /work/src; use --project src to access it explicitly',
      renamed: 'api [staging]: KEY is now KEY_2 (two 0.3 secrets had the same name); runs get KEY_2',
      default_dropped: 'the 0.3 default dev of path:/work/gone has no project; runs there need --env',
      shadowed_all: "nowhere keeps TOKEN's unused all value in environment v1-all (runs load it only with --env v1-all)",
      protected_dropped: 'prod, live are no longer protected: every environment asks the same way',
      multi_scope: 'SHARED was loadable from several scopes; it is copied into api, web',
      no_values: 'EMPTY had no value; skipped',
      empty_vault: 'the vault has no secrets',
    })
    // the plans the core computes render every note they hold
    for (const name of ['ambiguous.copy', 'ambiguous.keep', 'authz-world.copy', 'authz-world.keep', 'edge.copy', 'edge.keep']) {
      const q = plan(name)
      const r = renderPlan(q)
      for (const n of q.notes) expect(r).toContain(`  - ${noteLine(n, q)}\n`)
      expect(r.endsWith(`${totalsLine(q)}\n`)).toBe(true)
      for (const proj of q.projects) for (const e of proj.entries) expect(r).toMatch(new RegExp(`\\n  ${e.env} +${e.name} +`))
    }
    // a shadowed all value names the environment it was kept in
    const edge = plan('edge.copy')
    const shadow = edge.notes.find(n => n.kind === 'shadowed_all')
    expect(shadow).toBeDefined()
    expect(noteLine(shadow!, edge)).toMatch(/in environment v1-all(-\d+)? \(runs load it only with --env v1-all(-\d+)?\)$/)
    expect(renderPlan(edge)).toContain('unused all value (kept)')
  })
})

describe('migrate', () => {
  const copy = plan('walkthrough.copy')
  const keep = plan('walkthrough.keep')
  const migrate = (backups: string[] = ['format1-vault-2026-11-08T13-00-00-000Z-111.json', 'vault-x.json']) => {
    let applied: MigrationPlan | null = null
    return {
      respond: (req: Request): Response => {
        if (req.type !== 'migrate') throw new Error(`unexpected ${req.type}`)
        if (req.dryRun) return { type: 'migration', plan: req.copyCatchAll === false ? keep : copy, applied: false }
        applied = req.copyCatchAll === false ? keep : copy
        return { type: 'migration', plan: applied, applied: true }
      },
      readdir: backups,
    }
  }

  it('the backup the agent names in its response is the one printed (no listing of backups/)', async () => {
    const f = fake({
      respond: (req: Request): Response => {
        if (req.type !== 'migrate') throw new Error(`unexpected ${req.type}`)
        if (req.dryRun) return { type: 'migration', plan: req.copyCatchAll === false ? keep : copy, applied: false }
        return { type: 'migration', plan: copy, applied: true, backup: path.join(f.home, 'backups', 'format1-vault-named.json') }
      },
      readdir: ['format1-vault-2099-01-01T00-00-00-000Z-1.json'],
    })
    expect(await f.run(['migrate', '--yes'])).toBe(0)
    expect(stderr()).toContain(`the 0.3 vault is kept as ${path.join(f.home, 'backups', 'format1-vault-named.json')}`)
  })

  it('on a TTY: both dry runs, the plan, the catch-all question (yes), Apply? (yes), the result and the undo steps (golden)', async () => {
    const m = migrate()
    const f = fake({ respond: m.respond, readdir: m.readdir })
    expect(await f.run(['migrate'])).toBe(0)
    expect(f.requests.map(r => (r.type === 'migrate' ? `${r.dryRun}:${r.copyCatchAll}` : r.type))).toEqual(['true:true', 'true:false', 'false:true'])
    expect(f.requests[2]).toMatchObject({ planDigest: copy.digest })
    expect(stdout()).toBe(renderPlan(copy))
    expect(f.confirmLabels).toEqual([`${catchAllQuestion(copy)} [Y/n]`, 'Apply? [y/N]'])
    const backup = path.join(f.home, 'backups', 'format1-vault-2026-11-08T13-00-00-000Z-111.json')
    expect(stderr()).toBe([
      `migrated: 12 entries in 2 projects; the 0.3 vault is kept as ${backup}`,
      ...undoLines(backup, path.join(f.home, 'vault.json')),
      '',
    ].join('\n'))
    expect(undoLines(backup, path.join(f.home, 'vault.json'))).toEqual([
      'to undo it (changes made since are lost):',
      '  secrets agent stop',
      `  cp ${backup} ${path.join(f.home, 'vault.json')}`,
      'then run secrets migrate again, or reinstall load-secrets 0.3.0',
    ])
  })

  it('declining the catch-all copy applies the other plan and prints its "What changes" block', async () => {
    const m = migrate()
    const f = fake({ respond: m.respond, readdir: m.readdir, confirms: [false, true] })
    expect(await f.run(['migrate'])).toBe(0)
    expect(f.requests[2]).toMatchObject({ type: 'migrate', dryRun: false, copyCatchAll: false, planDigest: keep.digest })
    expect(stdout()).toBe(renderPlan(copy) + '\n' + changesBlock(keep).join('\n') + '\n\n' + totalsLine(keep) + '\n')
    expect(stderr().split('\n')[0]).toMatch(/^migrated: 9 entries in 2 projects; /)
  })

  it('Apply? answered no: cancelled (130), nothing applied', async () => {
    const m = migrate()
    const f = fake({ respond: m.respond, confirms: [true, false] })
    expect(await f.run(['migrate'])).toBe(130)
    expect(f.requests.filter(r => r.type === 'migrate' && !r.dryRun)).toEqual([])
  })

  it('without a TTY: prints the plan and says nothing changed (exit 0); --yes applies the default plan without asking', async () => {
    const m = migrate()
    const f = fake({ tty: false, respond: m.respond })
    expect(await f.run(['migrate'])).toBe(0)
    expect(stdout()).toBe(renderPlan(copy))
    expect(stderr()).toBe(`${NOTHING_CHANGED}\n`)
    expect(NOTHING_CHANGED).toBe('nothing changed; run secrets migrate on a terminal, or secrets migrate --yes')
    expect(f.confirmLabels).toEqual([])
    expect(f.requests.filter(r => r.type === 'migrate' && !r.dryRun)).toEqual([])
    resetOutput()
    const n = migrate()
    const g = fake({ tty: false, respond: n.respond, readdir: n.readdir })
    expect(await g.run(['migrate', '--yes'])).toBe(0)
    expect(g.confirmLabels).toEqual([])
    expect(g.requests.at(-1)).toMatchObject({ type: 'migrate', dryRun: false, copyCatchAll: true, planDigest: copy.digest })
  })

  it('--dry-run only prints; without catch-all copies there is one dry run and no question', async () => {
    const m = migrate()
    const f = fake({ respond: m.respond })
    expect(await f.run(['migrate', '--dry-run'])).toBe(0)
    expect(stdout()).toBe(renderPlan(copy))
    expect(f.confirmLabels).toEqual([])
    expect(f.requests.every(r => r.type === 'migrate' && r.dryRun)).toBe(true)
    resetOutput()
    const home = plan('home.copy')
    const g = fake({ respond: req => ({ type: 'migration', plan: home, applied: req.type === 'migrate' && !req.dryRun }) })
    expect(await g.run(['migrate'])).toBe(0)
    expect(g.requests.map(r => (r.type === 'migrate' ? r.dryRun : r.type))).toEqual([true, false])
    expect(g.confirmLabels).toEqual(['Apply? [y/N]'])
    expect(await fake().run(['migrate', '--dry-run', '--yes'])).toBe(2)
  })

  it('a format-2 vault is the agent\'s invalid_request (exit 2)', async () => {
    const f = fake({ respond: () => ({ type: 'error', code: 'invalid_request', message: 'already format 2' }) })
    expect(await f.run(['migrate'])).toBe(2)
    expect(stderr()).toBe(errorText('already format 2'))
  })
})
