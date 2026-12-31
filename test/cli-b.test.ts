/**
 * CLI group B (ARCHITECTURE §13, §16): project, env, grants, lock, log, settings, agent status, doctor, import and
 * export through run(argv) with the fakes of test/helpers/cli.ts and the real send() over a fake agent client.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { table, when } from '../src/cli/format.js'
import { formatDotenv } from '../src/dotenv.js'
import { NoAnswerError, type AgentClient, type ClientOptions } from '../src/agent/client.js'
import { requesterLines } from '../src/cli/commands/agent.js'
import { outcomeCell } from '../src/cli/commands/log.js'
import type { GrantView, Request, Response, StatusResponse, TokenView } from '../src/protocol.js'
import type { AuditEntry } from '../src/types.js'
import { DEFAULT_SETTINGS, NESTED_MARKER, TOKEN_ENV } from '../src/types.js'
import {
  API, IN_API, IN_NEW, IN_WEB, OUTSIDE, STATUS, WEB, callerAt, cleanupHomes, entry, errorText, fake, listFor,
  projectResponse, resetOutput, startCapture, stderr, stdout, stopCapture, type ProjectSpec,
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
      '   NAME    REPOSITORY              ENVIRONMENTS   DEFAULT  ENTRIES',
      '*  api     github.com/acme/api     prod, staging  staging  5',
      '   global  github.com/acme/global  prod, staging  -        2',
      '   web     github.com/acme/web     prod           prod     0',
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
    const refusal: Response = { type: 'error', code: 'invalid_request', message: 'api still has 5 entries', hints: ['locket project rm api --yes  # deletes them too'] }
    const g = fake({ tty: false, respond: () => refusal })
    expect(await g.run(['project', 'rm', 'api'])).toBe(2)
    expect((g.requests[1] as Extract<Request, { type: 'project_remove' }>).deleteEntries).toBeUndefined()
    expect(stderr()).toBe(errorText('api still has 5 entries', ['locket project rm api --yes  # deletes them too']))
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
    // A denied variable is refused before any request (the agent would refuse it too).
    const d = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await d.run(['env', 'add', 'staging', '--inject-as', 'PATH'])).toBe(2)
    expect(stderr().split('\n')[0]).toBe('error: PATH cannot be an inject_as variable: it chooses which programs run')
    expect(stderr()).not.toContain('keep a setting')   // an inject_as holds the environment's name, not a setting
    expect(d.requests).toEqual([])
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
    expect(stderr()).toBe('web has no default environment  (locket env default sandbox)\n')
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
  until: 'time', created_at: NOW, expires_at: NOW + 15 * 60_000, requester: 'locket ← zsh (800) ← iTerm2',
  root: { pid: 800, name: 'zsh', path: '/bin/zsh' },
}
/** From an older protocol-2 agent, which sends no root: WHO falls back to the requester's chain. */
const WRITE_GRANT: GrantView = {
  id: 'bbbb2222-0000-4000-8000-000000000002', kind: 'write', project: { id: 'p-api', name: 'api' }, env: 'staging', names: 'all',
  until: 'lock', created_at: NOW, expires_at: NOW + 12 * 3_600_000, requester: 'locket ← zsh ← iTerm2',
}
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
  it('grants ls: KIND PROJECT ENV NAMES EXPIRES WHO ID, tokens included; WHO of a grant is the session it is bound to (golden)', async () => {
    const f = fake({ now: NOW, respond: () => ({ type: 'grants', grants: [RUN_GRANT, WRITE_GRANT], tokens: [SESSION_TOKEN, TIMED_TOKEN] }) })
    expect(await f.run(['grants', 'ls'])).toBe(0)
    expect(stdout()).toBe(table([
      ['run', 'api', 'staging', 'all', when(NOW + 15 * 60_000, NOW), 'zsh (800) session', 'aaaa1111'],
      ['write', 'api', 'staging', 'all', `lock (max ${when(NOW + 12 * 3_600_000, NOW)})`, 'locket ← zsh ← iTerm2', 'bbbb2222'],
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
    expect(stderr()).toBe(errorText('no grant or token matching zz', ['locket grants ls']))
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
      { ...base, ts: new Date(NOW - 60_000).toISOString(), op: 'run', project: 'api', env: 'staging', command: ['npm', 'test'], outcome: 'token', token_id: 'cccc3333-x', agent: 'claude (4242)', chain: 'locket ← zsh ← claude (4242)', verified: true },
      { ...base, ts: new Date(NOW - 30_000).toISOString(), op: 'set', project: 'api', env: 'prod', command: [], outcome: 'prompt', verified: false, detail: 'unverified: no_helper' },
      { ...base, ts: new Date(NOW - 10_000).toISOString(), op: 'get', project: 'web', env: 'prod', command: [], outcome: 'denied', detail: 'user', chain: 'locket ← zsh ← iTerm2', verified: true },
    ]
    fs.writeFileSync(path.join(f.home, 'audit.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n')
    expect(await f.run(['log'])).toBe(0)
    expect(stdout()).toBe(table([
      [when(NOW - 60_000, NOW), 'api', 'staging', 'npm test', '1', 'token cccc3333', 'claude (4242)'],
      [when(NOW - 30_000, NOW), 'api', 'prod', 'set', '1', 'prompt', 'unverified'],
      [when(NOW - 10_000, NOW), 'web', 'prod', 'get', '1', 'denied user', 'locket ← zsh ← iTerm2'],
    ], { header: ['TIME', 'PROJECT', 'ENV', 'WHAT', 'N', 'OUTCOME', 'BY'] }) + '\n')
    expect(f.requests).toEqual([])
    resetOutput()
    expect(await f.run(['log', '--project', 'API', '--env', 'prod', '-n', '5'])).toBe(0)
    expect(stdout().trim().split('\n')).toHaveLength(2)
    resetOutput()
    expect(await fake().run(['log'])).toBe(0)
    expect(stderr()).toBe('no log entries\n')
  })

  it('agent-initiated ends: a token or grant whose session exited, a lock event', () => {
    const base = { ts: new Date(NOW).toISOString(), pid: 1, project: 'api', env: 'staging', cwd: '/', repo: null, command: [], names: [], outcome: 'none' as const }
    expect(outcomeCell({ ...base, op: 'grant_end', grant_id: 'aaaa1111-x', detail: 'session_ended' })).toBe('none session_ended')
    expect(outcomeCell({ ...base, op: 'token_end', token_id: 'cccc3333-x', detail: 'session_ended' })).toBe('none session_ended')
    expect(outcomeCell({ ...base, op: 'lock', detail: 'screen_locked' })).toBe('none screen_locked')
  })
})

// ---------------------------------------------------------------------------
// terminal-safe output (displaySafe): what callers and processes chose is shown, never acted on

describe('terminal-safe output', () => {
  const RLO = String.fromCodePoint(0x202e)
  const ZWSP = String.fromCodePoint(0x200b)
  /** Any control character but the newline that ends each line. */
  const CONTROL = /[\x00-\x09\x0b-\x1f\x7f-\x9f]/

  it('log: escape sequences, bidi overrides and line breaks in the audit log show as text; columns still line up', async () => {
    const f = fake({ now: NOW })
    const base = { pid: 1, cwd: '/work/api', repo: null, names: ['DB_URL'], verified: true }
    const entries: AuditEntry[] = [
      // A caller that erases the row above when the user reads the log, and a process that renames itself.
      { ...base, ts: new Date(NOW - 30_000).toISOString(), op: 'run', project: 'api', env: 'prod', command: ['sh', '-c', ": '\x1b[1A\x1b[2K';echo done"], outcome: 'grant', grant_id: 'aaaa1111-x', chain: `locket ← ev${RLO}il\x1b]0;title\x07 ← zsh` },
      { ...base, ts: new Date(NOW - 20_000).toISOString(), op: 'run', project: 'api', env: 'prod', command: ['printf', `\x1b[2J\x1b[H${'x'.repeat(60)}`], outcome: 'prompt', agent: `claude${RLO} (4242)` },
      // A line no agent writes (the file is the user's): every field is still shown as text.
      { ...base, ts: new Date(NOW - 10_000).toISOString(), op: 'get', project: 'api\x1b[8m', env: 'prod\nfake', command: [], outcome: 'error', detail: `bad\x1b[2J${ZWSP}` },
    ]
    const file = path.join(f.home, 'audit.jsonl')
    const written = entries.map(e => JSON.stringify(e)).join('\n') + '\n'
    fs.writeFileSync(file, written)
    expect(await f.run(['log'])).toBe(0)
    expect(stdout()).toBe(table([
      [when(NOW - 30_000, NOW), 'api', 'prod', `sh -c ': '\\''�[1A�[2K'\\'';echo done'`, '1', 'grant aaaa1111', 'locket ← ev�il�]0;title� ← zsh'],
      [when(NOW - 20_000, NOW), 'api', 'prod', `printf '�[2J�[H${'x'.repeat(24)}…`, '1', 'prompt', 'claude� (4242)'],
      [when(NOW - 10_000, NOW), 'api�[8m', 'prod↵fake', 'get', '1', 'error bad�[2J�', '-'],
    ], { header: ['TIME', 'PROJECT', 'ENV', 'WHAT', 'N', 'OUTCOME', 'BY'] }) + '\n')
    expect(stdout()).not.toMatch(CONTROL)
    expect(fs.readFileSync(file, 'utf8')).toBe(written)                       // the log itself stays exact
  })

  it('grants ls: requesters, process names and token labels show as text; the label is cut after cleaning', async () => {
    // A bound grant shows its session root; one from an older agent (no root) falls back to the requester's chain.
    const bound: GrantView = { ...RUN_GRANT, root: { ...RUN_GRANT.root!, name: 'zsh\x1b[2K\r' } }
    const legacy: GrantView = { ...WRITE_GRANT, requester: 'locket ← zsh\x1b[2K\r ← iTerm2' }
    const token: TokenView = {
      ...SESSION_TOKEN, agent: null, label: `fix tests${RLO}${ZWSP} now\x1b[8m hidden`,
      root: { ...SESSION_TOKEN.root, name: 'cla\x1b[31mude' },
    }
    const f = fake({ now: NOW, respond: () => ({ type: 'grants', grants: [bound, legacy], tokens: [token] }) })
    expect(await f.run(['grants', 'ls'])).toBe(0)
    expect(stdout()).toBe(table([
      ['run', 'api', 'staging', 'all', when(NOW + 15 * 60_000, NOW), 'zsh�[2K↵ (800) session', 'aaaa1111'],
      ['write', 'api', 'staging', 'all', `lock (max ${when(NOW + 12 * 3_600_000, NOW)})`, 'locket ← zsh�[2K↵ ← iTerm2', 'bbbb2222'],
      ['token', 'api', 'staging', 'PSQL_URL,STRIPE_KEY', 'cla�[31mude (4242) exits', 'cla�[31mude (4242) "fix tests�� now�[8m hid…"', 'cccc3333'],
    ], { header: ['KIND', 'PROJECT', 'ENV', 'NAMES', 'EXPIRES', 'WHO', 'ID'] }) + '\n')
    expect(stdout()).not.toMatch(CONTROL)
  })

  it('doctor: the chain, the agent and the token root show as text', async () => {
    const requester = { verified: true, chain: `locket ← ev\x1b[1Ail${RLO} ← zsh`, agent: 'claude\x1b[8m (4242)', tokenRoot: 'zsh\n(812)' }
    const f = fake({ running: { ...STATUS, requester } })
    await f.run(['doctor'])
    expect(stdout()).toContain('\nthis process: locket ← ev�[1Ail� ← zsh\n  AI agent: claude�[8m (4242) (user grants never cover it)\n  a token would bind to zsh↵(812)\n')
    expect(stdout()).not.toMatch(CONTROL)
    expect(requesterLines({ verified: false, whyUnverified: 'odd\x1b[2Jreason', chain: '', agent: null, tokenRoot: null })[0])
      .toBe('this process: not verified (odd�[2Jreason)')
    expect(requesterLines({ verified: true, chain: 'locket', agent: null, tokenRoot: null, tokenRefused: `x${RLO}y` })[2]).toBe('  no token: x�y')
  })

  it('project ls, ls and errors: repository identities, folder paths and notes show as text', async () => {
    const odd: ProjectSpec = {
      ...API, id: 'p-odd', name: 'odd', scopes: [{ kind: 'repo', identity: `github.com/acme/od\x1b[8md${RLO}` }],
      entries: [entry('prod', 'TOKEN', { notes: `rotate\x1b[2J monthly${ZWSP}` })],
    }
    const dir: ProjectSpec = { ...API, id: 'p-dir', name: 'dir', scopes: [{ kind: 'repo', identity: 'dir:/work/a\x1b[1Ab/.git' }], entries: [] }
    const f = fake({ list: listFor(IN_API, [odd, dir]) })
    expect(await f.run(['project', 'ls'])).toBe(0)
    expect(stdout()).toBe(table([
      ['', 'dir', '/work/a�[1Ab', 'prod, staging', 'staging', '0'],
      ['', 'odd', 'github.com/acme/od�[8md�', 'prod, staging', 'staging', '1'],
    ], { header: ['', 'NAME', 'REPOSITORY', 'ENVIRONMENTS', 'DEFAULT', 'ENTRIES'] }) + '\n')
    resetOutput()
    expect(await f.run(['ls', '--project', 'odd'])).toBe(0)
    expect(stdout()).toContain('odd  github.com/acme/od�[8md�  default staging\n')
    expect(stdout()).toContain('rotate�[2J monthly�')
    expect(stdout()).not.toMatch(CONTROL)
    // An error quoting every project's repository (selectProject's no_project), and one from the agent.
    resetOutput()
    expect(await fake({ caller: OUTSIDE, list: listFor(OUTSIDE, [odd, dir]) }).run(['ls'])).toBe(3)
    expect(stderr()).toContain('projects: dir (repo:dir:/work/a�[1Ab/.git), odd (repo:github.com/acme/od�[8md�)\n')
    expect(stderr()).not.toMatch(CONTROL)
    resetOutput()
    const refusal: Response = { type: 'error', code: 'token_invalid', message: `LOCKET_TOKEN belongs to another session (cl\x1b[2Kaude${RLO} 4242)` }
    expect(await fake({ respond: () => refusal }).run(['grants', 'ls'])).not.toBe(0)
    expect(stderr()).toBe(errorText('LOCKET_TOKEN belongs to another session (cl�[2Kaude� 4242)'))
  })

  it('errors: a line break in the folder or a repository of no_project shows as ↵; the message keeps its own lines', async () => {
    const odd: ProjectSpec = { ...API, id: 'p-odd', name: 'odd', scopes: [{ kind: 'repo', identity: 'dir:/work/a\nerror: fake\r/.git' }], entries: [] }
    const caller = callerAt('/work/b\nc', null)
    expect(await fake({ caller, list: listFor(caller, [odd]) }).run(['ls'])).toBe(3)
    expect(stderr()).toBe(errorText('no project for /work/b↵c\nprojects: odd (repo:dir:/work/a↵error: fake↵/.git)', [
      'locket project add b-c  # links when Git is initialized here',
      'locket project ls',
    ]))
    expect(stderr().split('\n')).toHaveLength(5)
  })

  it('commander\'s own parse errors quote the caller\'s argv as given (README: not sanitized)', async () => {
    expect(await fake().run(['ls', '--bo\x1b[2Jgus'])).toBe(2)
    expect(stderr()).toContain("unknown option '--bo\x1b[2Jgus'")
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

  it('an agent this build cannot authenticate: status and doctor say so, and never call it "not running" or stale', async () => {
    const f = fake({ presence: 'unauthenticated' })
    fs.writeFileSync(path.join(f.home, 'agent.sock'), '', { mode: 0o600 })
    const stop = `LOCKET_HOME=${f.home} locket agent stop`
    expect(await f.run(['agent', 'status'])).toBe(0)
    expect(stdout().split('\n').slice(0, 8)).toEqual([
      `agent: running, but this version of Locket cannot authenticate it; it may be from another version (stop it: ${stop})`,
      `vault: ${f.home}/vault.json (missing)`,
      'unlocked: unknown',
      'grants: unknown',
      'tokens: unknown',
      'protectors: none',
      'helper: unknown (agent not authenticated)',
      'peer identity: unknown (agent not authenticated)',
    ])
    resetOutput()
    expect(await f.run(['doctor'])).toBe(1)
    expect(stdout()).toContain(`✗ agent running, but this version of Locket cannot authenticate it; it may be from another version (stop it: ${stop})\n`)
    expect(stdout()).not.toMatch(/stale|agent not running|agent did not answer/)
    expect(f.connects).toEqual([])   // nothing is sent to it, and no second agent is started
    expect(f.unauthenticatedStops).toEqual([])
  })

  it('agent stop ends an agent this build cannot authenticate, and says when it does not stop', async () => {
    const f = fake({ presence: 'unauthenticated' })
    const socket = path.join(f.home, 'agent.sock')
    fs.writeFileSync(socket, '')
    expect(await f.run(['agent', 'stop'], { stopUnauthenticated: async home => { f.unauthenticatedStops.push(home); fs.rmSync(socket) } })).toBe(0)
    expect(f.unauthenticatedStops).toEqual([f.home])
    expect(stderr()).toBe('agent stopped\nThis version of Locket could not authenticate it. If it comes back, quit every older Locket window and run this again.\n')
    resetOutput()
    fs.writeFileSync(socket, '')
    expect(await f.run(['agent', 'stop'])).toBe(1)
    expect(stderr()).toContain('the agent did not stop within 3 s')
    expect(stderr()).toContain(`kill $(cat ${f.home}/agent.pid)`)
    expect(stderr()).not.toContain('agent stopped')
    expect(f.connects).toEqual([])
  })

  it('an agent that does not answer, as while an approval is open: never called "not running", and stop still asks it to exit', async () => {
    const f = fake({ presence: 'busy' })
    const socket = path.join(f.home, 'agent.sock')
    fs.writeFileSync(socket, '', { mode: 0o600 })
    expect(await f.run(['agent', 'status'])).toBe(0)
    const lines = stdout().split('\n')
    expect(lines[0]).toBe('agent: running, but it did not answer in time; it may be waiting for an approval')
    expect(lines).toEqual(expect.arrayContaining(['unlocked: unknown', 'grants: unknown', 'tokens: unknown', 'helper: unknown (agent did not answer)', 'settings: unknown']))
    resetOutput()
    expect(await f.run(['doctor'])).toBe(1)   // the fake home has no vault
    expect(stdout()).toContain('! agent running, but it did not answer in time; it may be waiting for an approval\n')
    expect(stdout()).not.toMatch(/stale|agent not running|agent did not answer \(/)
    expect(f.requests).toEqual([])
    resetOutput()
    const sent: Request[] = []
    const connect = async (opts: ClientOptions): Promise<AgentClient> => {
      expect(opts).toEqual({ home: f.home, autoStart: false, timeoutMs: 3000 })
      return { request: async (req: Request) => { sent.push(req); throw new NoAnswerError('agent_unavailable', 'the agent did not answer within 3 s') } } as unknown as AgentClient
    }
    expect(await f.run(['agent', 'stop'], { connect })).toBe(1)
    expect(sent).toEqual([{ type: 'shutdown', v: 2 }])
    expect(stderr()).toContain('the agent has not stopped yet; if an approval is open, answer it and the agent stops')
    // Bare commands: pasted into an interactive zsh, a trailing `# …` would become arguments.
    expect(stderr()).toMatch(/^  LOCKET_HOME=\S+ locket agent stop$/m)
    expect(stderr().split('\n')).toContain(`  kill -9 $(cat ${f.home}/agent.pid)`)
    expect(stderr()).not.toMatch(/was not running|kill \$/)
    resetOutput()
    // The stop never reached the agent: do not promise that answering the approval ends it.
    expect(await f.run(['agent', 'stop'], { connect: async () => { throw new Error('refused') } })).toBe(1)
    expect(stderr()).toContain('the agent did not stop within 3 s')
    expect(stderr()).not.toContain('answer it and the agent stops')
  })

  it('agent stop without an agent says so and sends nothing', async () => {
    const f = fake({ running: null })
    expect(await f.run(['agent', 'stop'])).toBe(0)
    expect(stderr()).toBe('agent was not running\n')
    expect(f.connects).toEqual([])
    expect(f.unauthenticatedStops).toEqual([])
  })

  it('agent status of a running agent: vault format, peer identity, tokens, the window', async () => {
    const f = fake({ running: { ...STATUS, tokens: [SESSION_TOKEN], vaultFormat: 2 }, window: { ok: true, bundle: { path: '/opt/ls/Locket.app', dev: false, bundleId: 'com.locket.app', args: [] } } })
    expect(await f.run(['agent', 'status'])).toBe(0)
    const lines = stdout().split('\n')
    expect(lines).toContain('agent: running (pid 777)')
    expect(lines).toContain(`vault: ${f.home}/vault.json (format 2)`)
    expect(lines).toContain('tokens: 1')
    expect(lines).toContain('peer identity: none (the native helper is disabled (LOCKET_HELPER=none); no user grants, no tokens: every run asks)')
    expect(lines).toContain('window: /opt/ls/Locket.app')
    expect(f.connects).toEqual([{ home: f.home, autoStart: false }])
  })

  it('doctor asks the agent who this process is (whoami) and prints the chain, the agent and the token root', async () => {
    const requester = { verified: true, chain: 'locket ← zsh ← iTerm2', agent: null, tokenRoot: 'zsh (812)' }
    const f = fake({ running: { ...STATUS, requester } })
    const code = await f.run(['doctor'])
    expect(code).toBe(1)   // the fake home has no vault: a failed check
    const out = stdout()
    expect(out).toContain('✗ vault ')
    expect(out).toContain('! window unavailable (the window is not built in this version)\n')
    expect(out).toContain('! peer identity: none (')
    expect(out).toContain('\nthis process: locket ← zsh ← iTerm2\n  no AI agent detected\n  a token would bind to zsh (812)\n')
    expect(out).toContain(`agent executables: ${DEFAULT_SETTINGS.agent_executables.join(', ')}\nagent markers: ${DEFAULT_SETTINGS.agent_env_markers.join(', ')}\n`)
    expect(f.requests.find(r => r.type === 'status' && r.whoami === true)).toBeDefined()
    expect(f.connects).toContainEqual({ home: f.home, autoStart: true })
  })

  it('requesterLines: an agent, refused tokens, an unverified process', () => {
    expect(requesterLines({ verified: true, chain: 'locket ← bash ← claude (4242) ← zsh', agent: 'claude (4242)', tokenRoot: 'claude (4242)' })).toEqual([
      'this process: locket ← bash ← claude (4242) ← zsh',
      '  AI agent: claude (4242) (user grants never cover it)',
      '  a token would bind to claude (4242)',
    ])
    expect(requesterLines({ verified: true, chain: 'locket ← zsh ← Cursor', agent: 'an AI agent (CURSOR_AGENT=1)', tokenRoot: null, tokenRefused: 'marker-only agent' })[2]).toBe('  no token: marker-only agent')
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

  it('import refuses a denied setting whole: how to keep it outside locket, and to save it before removing its line', async () => {
    const f = fake()
    const file = path.join(f.home, 'app.env')
    fs.writeFileSync(file, 'DB_URL=postgres://x\nNODE_OPTIONS=--max-old-space-size=4096\n')
    const refusal = errorText('NODE_OPTIONS on line 2 cannot be imported (nothing was imported)\n'
      + 'NODE_OPTIONS: Node loads code from its --require and --import options\n'
      + 'locket does not set variables that change how programs start: the code they load, the programs they run, the certificates they trust\n'
      + "keep a setting outside locket: set it in your shell or on the command, for example: locket run -- env NODE_OPTIONS='VALUE' CMD\n"
      + 'other processes can see command lines: give a secret another name instead\n'
      + 'the file may hold the only copy of a setting: save it before you remove that line, then import again')
    expect(await f.run(['import', file, '--env', 'staging'])).toBe(2)
    expect(stderr()).toBe(refusal)
    resetOutput()
    expect(await f.run(['import', file, '--dry-run'])).toBe(2)
    expect(stderr()).toBe(refusal)
    expect(f.requests).toEqual([])
  })

  it('after importing ./.env: the suggestion to delete it, after a warning when it has commented-out lines', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API, { imported: { created: ['A'], updated: [] } }) })
    const summary = 'imported 1 into api [staging] (1 new, 0 replaced)\n'
    const next = 'next: rm .env && echo .env >> .gitignore\n'
    const cwd = process.cwd()
    process.chdir(f.home)
    try {
      fs.writeFileSync('.env', '# the database\nA=1 # not = a setting\n')
      expect(await f.run(['import', '.env', '--env', 'staging'])).toBe(0)
      expect(stderr()).toBe(summary + next)
      // The line Locket refused, commented out to get past the refusal: deleting the file would lose it.
      for (const line of ['# NODE_OPTIONS=--max-old-space-size=4096', '  #export NODE_OPTIONS = x', '## NODE_OPTIONS=x']) {
        resetOutput()
        fs.writeFileSync('.env', `A=1\n${line}\n`)
        expect(await f.run(['import', '.env', '--env', 'staging'])).toBe(0)
        expect(stderr()).toBe(`${summary}! .env has commented-out lines, which were not imported: save any you need before you delete it\n${next}`)
      }
    } finally {
      process.chdir(cwd)
    }
  })

  it('export needs --i-know; prints NAME=value lines and a warning', async () => {
    expect(await fake().run(['export', '--env', 'prod'])).toBe(2)
    expect(stderr()).toBe(errorText('export prints every value in plaintext; add --i-know to confirm', ['locket export --env prod --i-know']))
    resetOutput()
    const res: Response = { type: 'export', project: { id: 'p-api', name: 'api' }, env: 'prod', entries: [{ name: 'DB_URL', kind: 'value', value: Buffer.from('postgres://p').toString('base64') }] }
    const f = fake({ respond: () => res })
    expect(await f.run(['export', '--env', 'prod', '--i-know'])).toBe(0)
    expect(stdout()).toBe(formatDotenv([{ name: 'DB_URL', value: 'postgres://p' }]))
    expect(stderr()).toBe('! 1 value printed in plaintext from api [prod]\n')
  })
})

// ---------------------------------------------------------------------------
