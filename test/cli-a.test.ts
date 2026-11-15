/**
 * CLI group A (ARCHITECTURE §13-§16): main wiring, bare `secrets` and `secrets window`, setup, add/edit/rm/mv/cp/ls/get,
 * run and request, through run(argv) with fakes for everything outside (test/helpers/cli.ts) and the real send() over a
 * fake agent client. Golden outputs on a fake TTY (hasTty true, confirm answers scripted) and without one.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execFileSync } from 'node:child_process'
import { run, splitRunArgv } from '../src/cli/main.js'
import { clock, count, table, timeLeft, truncate, when } from '../src/cli/format.js'
import { COMMAND_SUMMARY, HELP_FIRST_LINE, NO_GUI_MESSAGE, SSH_LINE } from '../src/cli/commands/window.js'
import { parseDuration, tokenLines } from '../src/cli/commands/request.js'
import { TOKEN_NEEDS_UNLOCK } from '../src/cli/unlock.js'
import type { GrantView, Request, Response, TokenView } from '../src/protocol.js'
import { NESTED_MARKER, TOKEN_ENV, TOKEN_RE } from '../src/types.js'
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
  delete process.env[TOKEN_ENV]
  cleanupHomes()
})

const NOW = new Date(2026, 10, 8, 14, 22, 0).getTime()

function writeGrant(project: string, env: string, over: Partial<GrantView> = {}): GrantView {
  return {
    id: '7c1d2e3f-0000-4000-8000-000000000001', kind: 'write', project: { id: `p-${project}`, name: project }, env,
    names: 'all', until: 'time', created_at: NOW, expires_at: NOW + 15 * 60_000, requester: 'secrets ← zsh ← iTerm2', ...over,
  }
}

/** The new repo's project, as the agent answers after creating it. */
const NEW: ProjectSpec = {
  id: 'p-new', name: 'new', scopes: [{ kind: 'repo', identity: 'github.com/acme/new' }],
  environments: [{ name: 'prod' }, { name: 'staging' }], default_env: null, entries: [],
}

// ---------------------------------------------------------------------------
// format.ts

describe('format', () => {
  it('table pads columns, keeps the header first and trims trailing spaces; gap is configurable', () => {
    expect(table([['A', '●', '·'], ['LONGER_NAME', '·', '●']], { header: ['NAME', 'prod', 'staging'] }).split('\n')).toEqual([
      'NAME         prod  staging',
      'A            ●     ·',
      'LONGER_NAME  ·     ●',
    ])
    expect(table([['a'], ['bb', 'c']], { indent: 2 })).toBe('  a\n  bb  c')
    expect(table([['a', 'b']], { gap: 4 })).toBe('a    b')
    expect(table([])).toBe('')
  })
  it('clock, when (MMM D HH:MM when not today), timeLeft, count, truncate', () => {
    expect(clock(new Date(2026, 0, 1, 9, 7).getTime())).toBe('09:07')
    expect(when(NOW + 60_000, NOW)).toBe('14:23')
    expect(when(new Date(2026, 10, 11, 8, 5).getTime(), NOW)).toBe('Nov 11 08:05')
    expect(timeLeft(NOW + 47 * 60_000, NOW)).toBe('47m left')
    expect(timeLeft(NOW, NOW)).toBe('expired')
    expect(count(1, 'secret')).toBe('1 secret')
    expect(count(2, 'entry', 'entries')).toBe('2 entries')
    expect(truncate('abcdef', 4)).toBe('abc…')
    expect(truncate('abc', 4)).toBe('abc')
  })
})

// ---------------------------------------------------------------------------
// main, bare secrets, window

describe('main', () => {
  it('splitRunArgv splits only `run` on the first --', () => {
    expect(splitRunArgv(['run', '--env', 'a', '--', 'x', '--', 'y'])).toEqual({ head: ['run', '--env', 'a'], tail: ['x', '--', 'y'] })
    expect(splitRunArgv(['ls', '--', 'x'])).toEqual({ head: ['ls', '--', 'x'], tail: null })
    expect(splitRunArgv(['run', 'x'])).toEqual({ head: ['run', 'x'], tail: null })
  })

  it('bare secrets without a terminal prints the help, whose first line says how to open the window; no request', async () => {
    const f = fake()
    expect(await f.run([])).toBe(0)
    expect(stdout().split('\n')[0]).toBe(HELP_FIRST_LINE)
    expect(HELP_FIRST_LINE).toBe('open the window: secrets window')
    expect(stdout()).toContain('Usage: secrets')
    expect(f.requests).toEqual([])
    expect(f.launched).toEqual([])
  })

  it('--help starts with the same line; --version prints 0.4.0', async () => {
    expect(await fake().run(['--help'])).toBe(0)
    expect(stdout().split('\n')[0]).toBe(HELP_FIRST_LINE)
    resetOutput()
    expect(await fake().run(['--version'])).toBe(0)
    expect(stdout()).toBe('0.4.0\n')
  })

  it('the tui command is gone (unknown command, exit 2)', async () => {
    expect(await fake().run(['tui'])).toBe(2)
    expect(stderr()).toContain("unknown command 'tui'")
  })

  it('bare secrets on a terminal over SSH prints that the window needs the Mac and the CLI summary (exit 0)', async () => {
    const f = fake({ stdoutTty: true, gui: false, window: { ok: true, bundle: { path: '/x/Load Secrets.app', dev: false, bundleId: 'com.load-secrets.window' } } })
    expect(await f.run([])).toBe(0)
    expect(stdout()).toBe([SSH_LINE, ...COMMAND_SUMMARY.map(l => `  ${l}`)].join('\n') + '\n')
    expect(SSH_LINE).toBe("the load-secrets window needs this Mac's screen; over SSH, use the CLI:")
    expect(f.launched).toEqual([])
    expect(f.requests).toEqual([])
  })

  it('bare secrets on a terminal without a window says why and prints the summary (exit 0, nothing launched)', async () => {
    const f = fake({ stdoutTty: true })
    expect(await f.run([])).toBe(0)
    expect(stderr()).toBe('the load-secrets window is not available (the window is not built in this version)\n')
    expect(stdout().split('\n')[0]).toBe('use the CLI:')
    expect(f.launched).toEqual([])
  })

  const WINDOW = { ok: true as const, bundle: { path: '/opt/ls/Load Secrets.app', dev: false, bundleId: 'com.load-secrets.window' } }

  it('bare secrets on a terminal opens the window on the resolved project', async () => {
    const f = fake({ stdoutTty: true, window: WINDOW, caller: IN_API })
    expect(await f.run([])).toBe(0)
    expect(f.launched).toEqual([{ home: f.home, selection: { kind: 'project', projectId: 'p-api' }, agentCommand: ['/usr/local/bin/node', '/opt/load-secrets/dist/agent/main.js'] }])
    expect(f.requests.map(r => r.type)).toEqual(['list'])
    expect(stdout()).toBe('')
  })

  it('selection: a repo with no project of its own → create (legacy catch-all ignored); nothing is created', async () => {
    const withCatchAll = fake({ stdoutTty: true, window: WINDOW, caller: IN_NEW })
    expect(await withCatchAll.run([])).toBe(0)
    expect(withCatchAll.launched[0]?.selection).toEqual({ kind: 'create', name: 'new', scope: { kind: 'repo', identity: 'github.com/acme/new' } })
    const none = fake({ stdoutTty: true, window: WINDOW, caller: IN_NEW, list: listFor(IN_NEW, [API, WEB]) })
    expect(await none.run([])).toBe(0)
    expect(none.launched[0]?.selection).toEqual({ kind: 'create', name: 'new', scope: { kind: 'repo', identity: 'github.com/acme/new' } })
    expect([...withCatchAll.requests, ...none.requests].map(r => r.type)).toEqual(['list', 'list'])
  })

  it('selection: outside any repo with no match → last; no vault and a format-1 vault → last', async () => {
    const outside = fake({ stdoutTty: true, window: WINDOW, caller: OUTSIDE, list: listFor(OUTSIDE, [API, WEB]) })
    expect(await outside.run([])).toBe(0)
    expect(outside.launched[0]?.selection).toEqual({ kind: 'last' })
    for (const code of ['no_vault', 'needs_migration'] as const) {
      const f = fake({ stdoutTty: true, window: WINDOW, list: { type: 'error', code, message: 'x' } })
      expect(await f.run([])).toBe(0)
      expect(f.launched[0]?.selection).toEqual({ kind: 'last' })
    }
    // Legacy catch-all projects never auto-select outside a repository.
    const catchAll = fake({ stdoutTty: true, window: WINDOW, caller: OUTSIDE })
    expect(await catchAll.run([])).toBe(0)
    expect(catchAll.launched[0]?.selection).toEqual({ kind: 'last' })
  })

  it('agentCommand: node and the realpath of the agent entry next to the CLI (from source: the tsx loader form)', async () => {
    const { agentCommand } = await import('../src/cli/context.js')
    const fs = await import('node:fs')
    const path = await import('node:path')
    const cmd = agentCommand()
    expect(cmd[0]).toBe(process.execPath)
    expect(cmd[1]).toBe('--import')
    expect(cmd[2]).toMatch(/^file:\/\/.+\/tsx\/dist\/loader\.mjs$/)
    expect(cmd[3]).toBe(fs.realpathSync(path.resolve('src/agent/main.ts')))
    expect(cmd).toHaveLength(4)
  })

  it('secrets window: no terminal needed; no_gui over SSH (exit 5); io when the window is not available (exit 1)', async () => {
    const ok = fake({ window: WINDOW, caller: IN_API })
    expect(await ok.run(['window'])).toBe(0)
    expect(ok.launched).toHaveLength(1)
    const ssh = fake({ window: WINDOW, gui: false })
    expect(await ssh.run(['window'])).toBe(5)
    expect(stderr()).toBe(errorText(NO_GUI_MESSAGE))
    resetOutput()
    const missing = fake()
    expect(await missing.run(['window'])).toBe(1)
    expect(stderr()).toBe(errorText('the load-secrets window is not available (the window is not built in this version)', ['secrets doctor']))
    expect(missing.launched).toEqual([])
  })

  it('a failing launch is the io error of launchWindow', async () => {
    const { SecretsError } = await import('../src/types.js')
    const f = fake({ window: WINDOW, launch: async () => { throw new SecretsError('io', 'the load-secrets window did not start (timeout)') } })
    expect(await f.run(['window'])).toBe(1)
    expect(stderr()).toBe(errorText('the load-secrets window did not start (timeout)'))
  })

  it('unknown commands and options are usage errors (exit 2); SecretsError maps through exitCodeFor', async () => {
    expect(await fake().run(['bogus'])).toBe(2)
    expect(await fake().run(['ls', '--nope'])).toBe(2)
    resetOutput()
    const f = fake({ list: { type: 'error', code: 'needs_migration', message: 'this vault is format 1 (load-secrets 0.3); secrets migrate converts it to projects and shows the plan before changing anything', hints: ['secrets migrate'] } })
    expect(await f.run(['ls'])).toBe(1)
    expect(stderr()).toBe(errorText('this vault is format 1 (load-secrets 0.3); secrets migrate converts it to projects and shows the plan before changing anything', ['secrets migrate']))
  })
})

// ---------------------------------------------------------------------------
// setup

describe('setup', () => {
  const vaultFile = {
    format: 2 as const,
    file: { identity: { public_key: 'AbCdEfGhIjKl', private_key: { nonce: '', ct: '', updated_at: '' } }, protectors: [] } as never,
  }

  it('asks twice, sends setup, prints the report with aligned labels', async () => {
    const f = fake({
      status: { ...STATUS, vaultExists: false, vaultFormat: null },
      respond: () => ({ type: 'setup', touch_id: 'unavailable', detail: 'helper disabled' }),
      vaultFile,
    })
    expect(await f.run(['setup'])).toBe(0)
    expect(f.prompts).toEqual(['New passphrase', 'Repeat new passphrase'])
    expect(f.requests.map(r => r.type)).toEqual(['setup'])
    expect((f.requests[0] as Extract<Request, { type: 'setup' }>).passphrase).toBe('hunter2hunter2')
    expect((f.requests[0] as Extract<Request, { type: 'setup' }>).caller.client).toBe('cli')
    expect(stderr()).toBe([
      `vault       ${f.home}/vault.json`,
      'passphrase  set (asked at every approval)',
      'touch id    unavailable (helper disabled)',
      'identity    x25519:AbCdEfGh…',
      'next        cd into a repository and run: secrets add NAME --env ENV',
      '',
    ].join('\n'))
  })

  it('enrolled: the passphrase is for recovery and SSH only', async () => {
    const f = fake({ status: { ...STATUS, vaultExists: false }, respond: () => ({ type: 'setup', touch_id: 'enrolled' }), vaultFile })
    expect(await f.run(['setup'])).toBe(0)
    expect(stderr()).toContain('passphrase  set (recovery and SSH only)\ntouch id    enrolled\n')
  })

  it('refuses a second setup without prompting (exit 1), and without a terminal (exit 5)', async () => {
    const f = fake()
    expect(await f.run(['setup'])).toBe(1)
    expect(stderr()).toBe(errorText('a vault already exists', ['secrets agent status', 'secrets passphrase  # change the passphrase']))
    expect(f.prompts).toEqual([])
    resetOutput()
    const g = fake({ status: { ...STATUS, vaultExists: false }, tty: false })
    expect(await g.run(['setup'])).toBe(5)
    expect(stderr()).toBe(errorText('cannot set up: no terminal for the passphrase prompt', ['run from an interactive shell']))
  })

  it('enroll-touch-id reports unavailable before any prompt (exit 1); passphrase changes it', async () => {
    const f = fake()
    expect(await f.run(['enroll-touch-id'])).toBe(1)
    expect(stderr()).toBe('touch id    unavailable (helper disabled by LOAD_SECRETS_HELPER=none)\n')
    expect(f.prompts).toEqual([])
    resetOutput()
    const g = fake({ respond: () => ({ type: 'ok' }) })
    expect(await g.run(['passphrase'])).toBe(0)
    expect(g.prompts).toEqual(['Current passphrase', 'New passphrase', 'Repeat new passphrase'])
    expect(g.requests[0]?.type).toBe('passphrase_change')
    expect(stderr()).toContain('passphrase changed; older backups were purged\n')
  })
})

// ---------------------------------------------------------------------------
// add / edit

describe('add: auto-creation of the repo\'s project', () => {
  it('in a repo with no project at all: create.project, the missing-environment question, the created line (golden, TTY)', async () => {
    const grant = writeGrant('new', 'staging')
    const f = fake({
      caller: IN_NEW, list: listFor(IN_NEW, [API, WEB]), stdinTty: true, now: NOW,
      respond: () => projectResponse(NEW, IN_NEW, { created: { project: true, env: true }, grant }),
    })
    expect(await f.run(['add', 'PSQL_URL', '--env', 'staging'])).toBe(0)
    expect(f.confirmLabels).toEqual(['"staging" doesn\'t exist in new yet. Create it? [y/N]'])
    expect(f.prompts).toEqual(['Value for PSQL_URL [new/staging]'])
    const set = f.requests[1] as Extract<Request, { type: 'set' }>
    expect(set).toMatchObject({ type: 'set', name: 'PSQL_URL', env: 'staging', replace: false, create: { project: true, env: true } })
    expect(set.project).toBeUndefined()
    expect(Buffer.from(set.value, 'base64').toString('utf8')).toBe('hunter2hunter2')
    expect(stderr()).toBe([
      'created project new for this repo (github.com/acme/new)',
      'added PSQL_URL to new [staging]',
      `remembered until ${clock(grant.expires_at)} for new [staging] (writes)  (secrets grants ls)`,
      '',
    ].join('\n'))
  })

  it('a legacy catch-all does not capture a new repository (golden)', async () => {
    const f = fake({
      caller: IN_NEW, now: NOW,
      respond: () => projectResponse(NEW, IN_NEW, { created: { project: true, env: false } }),
    })
    expect(listFor(IN_NEW).resolved).toMatchObject({ kind: 'none' })
    expect(await f.run(['add', 'PSQL_URL', '--env', 'prod'])).toBe(0)
    expect(f.confirmLabels).toEqual([])
    expect(f.requests[1]).toMatchObject({ type: 'set', env: 'prod', create: { project: true } })
    expect((f.requests[1] as Extract<Request, { type: 'set' }>).create?.env).toBeUndefined()
    expect(stderr()).toBe([
      'created project new for this repo (github.com/acme/new)',
      'added PSQL_URL to new [prod]',
      '',
    ].join('\n'))
  })

  it('without a TTY the same creation (golden): nothing is asked, the value comes from stdin', async () => {
    for (const list of [listFor(IN_NEW, [API, WEB]), listFor(IN_NEW)]) {
      resetOutput()
      const f = fake({ caller: IN_NEW, list, tty: false, stdin: 'postgres://piped', respond: () => projectResponse(NEW, IN_NEW, { created: { project: true, env: false } }) })
      expect(await f.run(['add', 'PSQL_URL', '--env', 'prod'])).toBe(0)
      expect(f.confirmLabels).toEqual([])
      expect(f.prompts).toEqual([])
      const set = f.requests[1] as Extract<Request, { type: 'set' }>
      expect(set.create).toEqual({ project: true })
      expect(Buffer.from(set.value, 'base64').toString()).toBe('postgres://piped')
      expect(stderr()).toBe([
        'created project new for this repo (github.com/acme/new)',
        'added PSQL_URL to new [prod]',
        '',
      ].join('\n'))
    }
  })

  it('missing environment without a TTY: the unknown_env error and secrets env add (exit 2), before the value is read', async () => {
    const f = fake({ caller: IN_NEW, list: listFor(IN_NEW, [API, WEB]), tty: false })
    expect(await f.run(['add', 'PSQL_URL', '--env', 'staging'])).toBe(2)
    expect(stderr()).toBe(errorText('"staging" doesn\'t exist in new yet\nenvironments: prod', ['secrets env add staging']))
    expect(f.requests.map(r => r.type)).toEqual(['list'])
    expect(f.prompts).toEqual([])
    resetOutput()
    // an existing project: both hints
    const g = fake({ caller: IN_WEB, tty: false })
    expect(await g.run(['add', 'X', '--env', 'staging'])).toBe(2)
    expect(stderr()).toBe(errorText('"staging" doesn\'t exist in web yet\nenvironments: prod', ['secrets env add staging', 'secrets env ls']))
  })

  it('missing environment on a TTY answered no: cancelled (exit 130), nothing sent', async () => {
    const f = fake({ caller: IN_WEB, confirms: [false], stdinTty: true })
    expect(await f.run(['add', 'X', '--env', 'staging'])).toBe(130)
    expect(f.confirmLabels).toEqual(['"staging" doesn\'t exist in web yet. Create it? [y/N]'])
    expect(f.requests.map(r => r.type)).toEqual(['list'])
    expect(f.prompts).toEqual([])
    expect(stderr()).toBe('')
  })

  it('missing environment of an existing project on a TTY: create.env only', async () => {
    const f = fake({ caller: IN_WEB, respond: () => projectResponse(WEB, IN_WEB, { created: { project: false, env: true } }) })
    expect(await f.run(['add', 'X', '--env', 'staging'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'set', env: 'staging', create: { env: true } })
    expect((f.requests[1] as Extract<Request, { type: 'set' }>).create?.project).toBeUndefined()
    expect(stderr()).toBe('added X to web [staging]\n')
  })

  it('no --env and no default: no_env with the add form as the once hint (exit 3)', async () => {
    const f = fake({ caller: IN_API, list: listFor(IN_API, [{ ...API, default_env: null }]) })
    expect(await f.run(['add', 'PSQL_URL'])).toBe(3)
    expect(stderr()).toBe(errorText('no environment selected for api\nenvironments: prod, staging', [
      'secrets add PSQL_URL --env staging  # once',
      'secrets env default staging  # remember for api',
    ]))
  })

  it('a new repo uses its sole seeded environment without --env or a saved default', async () => {
    const created = { ...NEW, environments: [{ name: 'prod' }] }
    const f = fake({ caller: IN_NEW, list: listFor(IN_NEW, [API, WEB]),
      respond: () => projectResponse(created, IN_NEW, { created: { project: true, env: false } }) })
    expect(await f.run(['add', 'NEW_KEY'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'set', env: 'prod', create: { project: true } })
    expect(stderr()).toContain('added NEW_KEY to new [prod]')
  })

  it('an existing project uses its sole environment even when it is not named prod', async () => {
    const sandbox: ProjectSpec = { ...WEB, environments: [{ name: 'sandbox' }] }
    const f = fake({ caller: IN_WEB, list: listFor(IN_WEB, [sandbox]), respond: () => projectResponse(sandbox, IN_WEB) })
    expect(await f.run(['add', 'NEW_KEY'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'set', env: 'sandbox' })
    expect((f.requests[1] as Extract<Request, { type: 'set' }>).create).toBeUndefined()
    expect(stderr()).toBe('added NEW_KEY to web [sandbox]\n')
    expect(sandbox.default_env).toBeNull()
  })

  it('a project of its own matches: no create, the default environment, no project ref', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['add', 'NEW_KEY'])).toBe(0)
    const set = f.requests[1] as Extract<Request, { type: 'set' }>
    expect(set.env).toBe('staging')
    expect(set.create).toBeUndefined()
    expect(set.project).toBeUndefined()
    expect(Buffer.from(set.value, 'base64').toString()).toBe('from-stdin')
    expect(stderr()).toBe('added NEW_KEY to api [staging]\n')
  })

  it('--project names the project from anywhere (no create)', async () => {
    const f = fake({ caller: OUTSIDE, respond: () => projectResponse(WEB, OUTSIDE) })
    expect(await f.run(['add', 'K', '--project', 'web', '--env', 'prod'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'set', project: { name: 'web' }, env: 'prod' })
    expect((f.requests[1] as Extract<Request, { type: 'set' }>).create).toBeUndefined()
  })
})

describe('add / edit', () => {
  it('add refuses an existing entry before reading the value (exit 1)', async () => {
    const f = fake({ stdinTty: true })
    expect(await f.run(['add', 'DB_URL', '--env', 'staging'])).toBe(1)
    expect(stderr()).toBe(errorText('DB_URL already has a staging entry in api', ['secrets edit DB_URL --env staging  # replace it']))
    expect(f.prompts).toEqual([])
    expect(f.requests.map(r => r.type)).toEqual(['list'])
  })

  it('edit refuses a missing entry (exit 1) and replaces an existing one', async () => {
    const f = fake()
    expect(await f.run(['edit', 'NOPE', '--env', 'staging'])).toBe(1)
    expect(stderr()).toBe(errorText('no entry named NOPE in api', ['secrets add NOPE --env staging']))
    resetOutput()
    const g = fake()
    expect(await g.run(['edit', 'STRIPE_KEY', '--env', 'prod'])).toBe(1)
    expect(stderr()).toBe(errorText('STRIPE_KEY has no prod entry in api (has: staging)', ['secrets add STRIPE_KEY --env prod']))
    resetOutput()
    const h = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await h.run(['edit', 'DB_URL', '--env', 'prod'])).toBe(0)
    expect(h.requests[1]).toMatchObject({ type: 'set', name: 'DB_URL', env: 'prod', replace: true })
    expect((h.requests[1] as Extract<Request, { type: 'set' }>).kind).toBeUndefined()
    expect(stderr()).toBe('updated DB_URL in api [prod]\n')
  })

  it('values never come from argv; invalid names are refused before anything else (exit 2)', async () => {
    const f = fake()
    expect(await f.run(['add', 'FOO', 'hunter2'])).toBe(2)
    expect(stderr().split('\n')[0]).toBe('error: values are never passed on the command line')
    expect(f.requests).toEqual([])
    resetOutput()
    expect(await fake().run(['add', 'bad-name'])).toBe(2)
    expect(stderr().split('\n')[0]).toBe('error: invalid secret name "bad-name"')
  })

  it.each(['add', 'edit'])('%s rejects the removed --file option before reading or requesting anything', async verb => {
    const f = fake()
    expect(await f.run([verb, 'SA', '--env', 'prod', '--file', './sa.json'])).toBe(2)
    expect(stderr()).toContain("unknown option '--file'")
    expect(f.requests).toEqual([])
    expect(f.prompts).toEqual([])
  })

  it('an empty value is refused', async () => {
    const f = fake({ stdin: '' })
    expect(await f.run(['add', 'EMPTY', '--env', 'prod'])).toBe(2)
    expect(stderr().split('\n')[0]).toBe('error: empty value for EMPTY')
  })
})

// ---------------------------------------------------------------------------
// rm / mv / cp

describe('rm and mv through the default environment', () => {
  it('rm on a TTY confirms with the pinned question, then removes with the environment pinned', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['rm', 'STRIPE_KEY'])).toBe(0)
    expect(f.confirmLabels).toEqual(['Remove STRIPE_KEY from api [staging] (the default environment)? [y/N]'])
    expect(f.requests[1]).toMatchObject({ type: 'remove', name: 'STRIPE_KEY', env: 'staging' })
    expect(stderr()).toBe('removed STRIPE_KEY from api [staging]\n')
  })

  it('rm answered no: cancelled (130), nothing removed', async () => {
    const f = fake({ confirms: [false] })
    expect(await f.run(['rm', 'STRIPE_KEY'])).toBe(130)
    expect(f.requests.map(r => r.type)).toEqual(['list'])
  })

  it('rm without a TTY needs --yes or --env (no_env, exit 3); with --yes it uses the default', async () => {
    const f = fake({ tty: false })
    expect(await f.run(['rm', 'STRIPE_KEY'])).toBe(3)
    expect(stderr()).toBe(errorText('name the environment: --env staging (the default of api is used only after a confirmation)', ['secrets rm STRIPE_KEY --env staging']))
    resetOutput()
    const g = fake({ tty: false, respond: () => projectResponse(API, IN_API) })
    expect(await g.run(['rm', 'STRIPE_KEY', '--yes'])).toBe(0)
    expect(g.confirmLabels).toEqual([])
    expect(g.requests[1]).toMatchObject({ type: 'remove', env: 'staging' })
  })

  it('rm --env asks nothing; a missing entry is reported before any question', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['rm', 'DB_URL', '--env', 'prod'])).toBe(0)
    expect(f.confirmLabels).toEqual([])
    expect(f.requests[1]).toMatchObject({ type: 'remove', name: 'DB_URL', env: 'prod' })
    resetOutput()
    const g = fake()
    expect(await g.run(['rm', 'NOPE'])).toBe(1)
    expect(stderr()).toBe(errorText('no entry named NOPE in api', ['secrets ls']))
    expect(g.confirmLabels).toEqual([])
  })

  it('rm in a project without a default: no_env with the rm form as the once hint', async () => {
    const f = fake({ caller: IN_WEB, list: listFor(IN_WEB, [{ ...WEB, environments: [{ name: 'prod' }, { name: 'staging' }] }]) })
    expect(await f.run(['rm', 'X'])).toBe(3)
    expect(stderr()).toBe(errorText('no environment selected for web\nenvironments: prod, staging', ['secrets rm X --env staging  # once', 'secrets env default staging  # remember for web']))
  })

  it('mv confirms on a TTY, never takes the default without one (exit 3)', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['mv', 'STRIPE_KEY', 'STRIPE_SECRET'])).toBe(0)
    expect(f.confirmLabels).toEqual(['Rename STRIPE_KEY to STRIPE_SECRET in api [staging] (the default environment)? [y/N]'])
    expect(f.requests[1]).toMatchObject({ type: 'rename', from: 'STRIPE_KEY', to: 'STRIPE_SECRET', env: 'staging' })
    expect(stderr()).toBe('renamed STRIPE_KEY to STRIPE_SECRET in api [staging]\n')
    resetOutput()
    const g = fake({ tty: false })
    expect(await g.run(['mv', 'STRIPE_KEY', 'STRIPE_SECRET'])).toBe(3)
    expect(stderr()).toBe(errorText('name the environment: --env staging (the default of api is used only after a confirmation)', ['secrets mv STRIPE_KEY STRIPE_SECRET --env staging']))
    resetOutput()
    const h = fake({ tty: false, respond: () => projectResponse(API, IN_API) })
    expect(await h.run(['mv', 'DB_URL', 'DATABASE_URL', '--env', 'prod'])).toBe(0)
    expect(h.confirmLabels).toEqual([])
  })
})

describe('cp', () => {
  it('copies across projects inside the agent; refuses an existing target without --replace', async () => {
    const f = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await f.run(['cp', 'OPENAI_API_KEY', '--project', 'global', '--to-project', 'api', '--from', 'prod', '--to', 'staging'])).toBe(0)
    expect(f.requests[1]).toMatchObject({ type: 'copy_value', project: { name: 'global' }, name: 'OPENAI_API_KEY', from: 'prod', to: 'staging', toProject: { name: 'api' } })
    expect(stderr()).toBe('copied OPENAI_API_KEY from global [prod] to api [staging]\n')
    resetOutput()
    const g = fake()
    expect(await g.run(['cp', 'DB_URL', '--from', 'prod', '--to', 'staging'])).toBe(1)
    expect(stderr()).toBe(errorText('DB_URL already has a staging entry in api', ['secrets cp DB_URL --from prod --to staging --replace  # replace it']))
    resetOutput()
    const h = fake({ respond: () => projectResponse(API, IN_API) })
    expect(await h.run(['cp', 'DB_URL', '--from', 'prod', '--to', 'staging', '--replace'])).toBe(0)
    expect(h.requests[1]).toMatchObject({ type: 'copy_value', replace: true })
  })
})

// ---------------------------------------------------------------------------
// ls / get

describe('ls', () => {
  it('the project line, then NAME × environments with NOTES (golden)', async () => {
    const f = fake()
    expect(await f.run(['ls'])).toBe(0)
    expect(stdout()).toBe([
      'api  github.com/acme/api  default staging',
      'NAME        prod  staging  NOTES',
      'DB_URL      ●     ●',
      'PIN         ·     ●        too short to mask in staging',
      `SA_KEY      ·     ●        ${truncate('the service account of the staging cluster, rotated monthly', 40)}`,
      'STRIPE_KEY  ·     ●',
      '',
    ].join('\n'))
    expect(stderr()).toBe('')
  })

  it('--env narrows to one column; --all repeats per project; an empty project says how to add', async () => {
    const f = fake()
    expect(await f.run(['ls', '--env', 'prod'])).toBe(0)
    expect(stdout()).toBe('api  github.com/acme/api  default staging\nNAME    prod\nDB_URL  ●\n')
    resetOutput()
    expect(await fake().run(['ls', '--all'])).toBe(0)
    expect(stdout()).toContain('global  not linked  no default\nNAME            prod  staging\nOPENAI_API_KEY  ●     ●\n\nweb  github.com/acme/web  default prod\n')
    expect(stderr()).toBe('no secrets in web yet  (secrets add NAME --env prod --project web)\n')
    resetOutput()
    expect(await fake({ caller: IN_WEB }).run(['ls'])).toBe(0)
    expect(stdout()).toBe('web  github.com/acme/web  default prod\n')
    expect(stderr()).toBe('no secrets in web yet  (secrets add NAME --env prod)\n')
  })

  it('no project here: the pinned no_project error (exit 3)', async () => {
    const f = fake({ caller: OUTSIDE, list: listFor(OUTSIDE, [API, WEB]) })
    expect(await f.run(['ls'])).toBe(3)
    expect(stderr().split('\n')[0]).toBe('error: no project for /work/scratch')
  })
})

describe('get', () => {
  const value = (v: string): Response => ({ type: 'value', project: { id: 'p-api', name: 'api' }, env: 'staging', name: 'DB_URL', kind: 'value', value: Buffer.from(v).toString('base64') })

  it('--reveal prints the raw value; --copy hands it to the clipboard with the configured delay', async () => {
    const f = fake({ respond: () => value('postgres://x') })
    expect(await f.run(['get', 'DB_URL', '--reveal'])).toBe(0)
    expect(stdout()).toBe('postgres://x')
    expect(f.requests[1]).toMatchObject({ type: 'get', name: 'DB_URL', env: 'staging', purpose: 'reveal' })
    expect((f.requests[1] as Extract<Request, { type: 'get' }>).deliver).toBeUndefined()
    resetOutput()
    const g = fake({ respond: () => value('postgres://y') })
    expect(await g.run(['get', 'DB_URL', '--copy'])).toBe(0)
    expect(g.copied).toEqual([{ value: 'postgres://y', seconds: 30 }])
    expect(g.requests[1]).toMatchObject({ type: 'get', purpose: 'copy' })
    expect(stderr()).toBe('copied DB_URL from api [staging] to the clipboard; clears in 30s\n')
    expect(stdout()).toBe('')
  })

  it('--copy over SSH fails before any request (exit 1); exactly one of --reveal/--copy (exit 2)', async () => {
    const f = fake({ caller: { ...IN_API, gui: false } })
    expect(await f.run(['get', 'DB_URL', '--copy'])).toBe(1)
    expect(stderr()).toBe(errorText("get --copy is not available over SSH: the clipboard is the Mac's, not this terminal's", ['secrets get DB_URL --reveal  # prints the value here instead']))
    expect(f.requests).toEqual([])
    resetOutput()
    expect(await fake().run(['get', 'DB_URL'])).toBe(2)
  })

  it('no default: the once hint carries the purpose flag', async () => {
    const f = fake({ caller: IN_WEB, list: listFor(IN_WEB, [{ ...WEB, environments: [{ name: 'prod' }, { name: 'staging' }] }]) })
    expect(await f.run(['get', 'X', '--copy'])).toBe(3)
    expect(stderr()).toBe(errorText('no environment selected for web\nenvironments: prod, staging', ['secrets get X --env staging --copy  # once', 'secrets env default staging  # remember for web']))
  })
})

// ---------------------------------------------------------------------------
// run

describe('run', () => {
  const runRes = (over: Partial<Extract<Response, { type: 'run' }>> = {}): Response => ({
    type: 'run', project: { id: 'p-api', name: 'api' }, env: 'staging', environment: { name: 'staging', inject_as: 'APP_ENV' },
    values: [{ name: 'DB_URL', kind: 'value', value: Buffer.from('postgres://s').toString('base64') }],
    missing: [{ name: 'X', has: ['prod'] }], outcome: 'prompt', agent: null, ...over,
  })

  it('sends run with the command, then runWithSecrets with masking on, the agent flag and the outcome', async () => {
    const f = fake({ respond: () => runRes() })
    expect(await run(['run', '--', 'npm', 'test'], { ...f.deps, tail: ['npm', 'test'] })).toBe(0)
    const req = f.requests[0] as Extract<Request, { type: 'run' }>
    expect(req).toMatchObject({ type: 'run', caller: { command: ['npm', 'test'], client: 'cli' } })
    expect(req.env).toBeUndefined()
    expect(req.token).toBeUndefined()
    expect(f.spawned).toHaveLength(1)
    expect(f.spawned[0]?.injected).toEqual([{ name: 'DB_URL', kind: 'value', value: 'postgres://s' }])
    expect(f.spawned[0]?.opts).toMatchObject({
      project: { id: 'p-api', name: 'api' }, env: 'staging', environment: { name: 'staging', inject_as: 'APP_ENV' },
      quiet: false, missing: [{ name: 'X', has: ['prod'] }], mask: true, agent: null, outcome: 'prompt',
    })
  })

  it('maps --project, --env, --only, --strict, -q and --no-mask; mirrors the child exit code', async () => {
    const f = fake({ respond: () => runRes({ agent: 'claude (4242)', outcome: 'grant' }), childCode: 3 })
    const argv = ['run', '--project', 'api', '--env', 'prod', '--only', 'A,B', '--only', 'C', '--strict', '-q', '--no-mask', '--', 'x']
    expect(await run(argv, { ...f.deps, tail: ['x'] })).toBe(3)
    expect(f.requests[0]).toMatchObject({ type: 'run', project: { name: 'api' }, env: 'prod', only: ['A', 'B', 'C'], strict: true })
    expect(f.spawned[0]?.opts).toMatchObject({ quiet: true, mask: false, agent: 'claude (4242)', outcome: 'grant' })
  })

  it('SECRETS_TOKEN is sent with run (and only run); the token outcome reaches the runner', async () => {
    process.env[TOKEN_ENV] = 'lst_' + 'A'.repeat(43)
    const f = fake({ respond: () => runRes({ outcome: 'token', token: { id: 't1', expires_at: null }, agent: 'claude (4242)' }) })
    expect(await run(['run', '--', 'npm', 'test'], { ...f.deps, tail: ['npm', 'test'] })).toBe(0)
    expect((f.requests[0] as Extract<Request, { type: 'run' }>).token).toBe('lst_' + 'A'.repeat(43))
    expect(f.spawned[0]?.opts).toMatchObject({ outcome: 'token', agent: 'claude (4242)' })
  })

  it('a token run is never prompted: needs_unlock is internal; token errors exit 7 and 8 with their hints', async () => {
    process.env[TOKEN_ENV] = 'lst_x'
    const needs: Response = {
      type: 'needs_unlock', methods: ['passphrase'], reason: 'run', op: 'run', project: { id: 'p-api', name: 'api' }, env: 'staging',
      names: ['DB_URL'], missing: [], canGrant: false, agent: null, verified: false,
    }
    const f = fake({ respond: () => needs })
    expect(await run(['run', '--', 'x'], { ...f.deps, tail: ['x'] })).toBe(1)
    expect(stderr()).toBe(errorText(TOKEN_NEEDS_UNLOCK))
    expect(f.requests).toHaveLength(1)
    expect(f.prompts).toEqual([])
    expect(f.spawned).toEqual([])
    resetOutput()
    const hints = ['secrets request --env staging --only PSQL_URL,STRIPE_KEY  # ask for a new token', 'env -u SECRETS_TOKEN secrets run --env staging -- npm test  # approve this run once instead']
    const g = fake({ respond: () => ({ type: 'error', code: 'token_invalid', message: 'SECRETS_TOKEN ended when its session (claude 4242) exited', hints }) })
    expect(await run(['run', '--', 'npm', 'test'], { ...g.deps, tail: ['npm', 'test'] })).toBe(7)
    expect(stderr()).toBe(errorText('SECRETS_TOKEN ended when its session (claude 4242) exited', hints))
    resetOutput()
    const h = fake({ respond: () => ({ type: 'error', code: 'token_mismatch', message: 'SECRETS_TOKEN covers api [staging]: A, B\nthis run needs api [staging]: A, C (not covered: C)' }) })
    expect(await run(['run', '--', 'x'], { ...h.deps, tail: ['x'] })).toBe(8)
  })

  it('usage: -- is required before the command; nothing after -- is a usage error', async () => {
    expect(await fake().run(['run', 'node', '-e', '1'])).toBe(2)
    expect(stderr()).toBe(errorText('put -- before the command', ['secrets run -- node -e 1']))
    resetOutput()
    expect(await run(['run', '--'], { ...fake().deps, tail: [] })).toBe(2)
    expect(stderr()).toBe(errorText('no command given', ['secrets run --env staging -- npm test  # example']))
  })

  it('a nested run passes through without contacting the agent', async () => {
    process.env[NESTED_MARKER] = 'staging'
    try {
      const f = fake()
      expect(await run(['run', '--only', 'A', '--', 'x'], { ...f.deps, tail: ['x'] })).toBe(0)
      expect(f.passed).toEqual([{ command: ['x'], env: 'staging', ignored: true }])
      expect(f.requests).toEqual([])
    } finally {
      delete process.env[NESTED_MARKER]
    }
  })
})

// ---------------------------------------------------------------------------
// request

const TOKEN = 'lst_' + 'Q2x0aGlzaXNub3RhcmVhbHRva2VuYnV0aXRsb29rc2xp'.slice(0, 43)

function tokenView(over: Partial<TokenView> = {}): TokenView {
  return {
    id: '5c41e0a2-1111-4222-8333-444455556666', project: { id: 'p-api', name: 'api' }, env: 'staging',
    names: ['DB_URL', 'STRIPE_KEY'], requested: ['DB_URL', 'STRIPE_KEY'], label: null,
    root: { pid: 4242, name: 'claude', path: '/Users/me/.local/share/claude/versions/2.1.319' }, agent: 'claude (4242)',
    until: 'time', created_at: NOW, expires_at: NOW + 60 * 60_000, ...over,
  }
}

/** Parse the stdout block exactly as an agent would: one KEY=value per line, split on the first '='. */
function parseAsAgent(text: string): { keys: string[]; vars: Record<string, string> } {
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
  const keys: string[] = []
  const vars: Record<string, string> = {}
  for (const l of lines) {
    const i = l.indexOf('=')
    expect(i).toBeGreaterThan(0)
    keys.push(l.slice(0, i))
    vars[l.slice(0, i)] = l.slice(i + 1)
  }
  return { keys, vars }
}

const KEYS = ['SECRETS_TOKEN', 'SECRETS_TOKEN_ID', 'SECRETS_TOKEN_PROJECT', 'SECRETS_TOKEN_ENV', 'SECRETS_TOKEN_NAMES', 'SECRETS_TOKEN_NOT_GRANTED', 'SECRETS_TOKEN_UNTIL', 'SECRETS_TOKEN_EXPIRES']

describe('request', () => {
  it('a timed token: the KEY=value block on stdout, parsed as an agent would; the human lines on stderr (golden)', async () => {
    const view = tokenView({ names: ['DB_URL'], requested: ['DB_URL', 'STRIPE_KEY'] })
    const f = fake({ now: NOW, respond: () => ({ type: 'token', token: TOKEN, view }) })
    expect(await f.run(['request', '--env', 'staging', '--only', 'DB_URL,STRIPE_KEY'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ type: 'token_request', env: 'staging', names: ['DB_URL', 'STRIPE_KEY'], duration: { type: 'minutes', minutes: 60 } })
    const { keys, vars } = parseAsAgent(stdout())
    expect(keys).toEqual(KEYS)
    expect(vars).toEqual({
      SECRETS_TOKEN: TOKEN,
      SECRETS_TOKEN_ID: view.id,
      SECRETS_TOKEN_PROJECT: 'api',
      SECRETS_TOKEN_ENV: 'staging',
      SECRETS_TOKEN_NAMES: 'DB_URL',
      SECRETS_TOKEN_NOT_GRANTED: 'STRIPE_KEY',
      SECRETS_TOKEN_UNTIL: 'time',
      SECRETS_TOKEN_EXPIRES: new Date(NOW + 60 * 60_000).toISOString(),
    })
    expect(TOKEN_RE.test(vars['SECRETS_TOKEN'] as string)).toBe(true)
    expect(Date.parse(vars['SECRETS_TOKEN_EXPIRES'] as string)).toBe(NOW + 60 * 60_000)
    expect(stderr()).toBe(`granted 1 secret from api [staging] until ${clock(NOW + 60 * 60_000)}\nuse it: SECRETS_TOKEN=<token> secrets run -- <command>\n`)
    expect(stderr()).not.toContain(TOKEN)
  })

  it('a session token: UNTIL=session, empty EXPIRES; stderr names the session root; --as is the label', async () => {
    const view = tokenView({ until: 'session', expires_at: null, label: 'claude: fix the failing payment tests' })
    const f = fake({ now: NOW, respond: () => ({ type: 'token', token: TOKEN, view }) })
    expect(await f.run(['request', '--env', 'staging', '--only', 'DB_URL', '--only', 'STRIPE_KEY', '--for', 'session', '--as', 'claude: fix the failing payment tests'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ type: 'token_request', names: ['DB_URL', 'STRIPE_KEY'], duration: { type: 'session' }, label: 'claude: fix the failing payment tests' })
    expect(stdout()).toBe([
      `SECRETS_TOKEN=${TOKEN}`,
      `SECRETS_TOKEN_ID=${view.id}`,
      'SECRETS_TOKEN_PROJECT=api',
      'SECRETS_TOKEN_ENV=staging',
      'SECRETS_TOKEN_NAMES=DB_URL,STRIPE_KEY',
      'SECRETS_TOKEN_NOT_GRANTED=',
      'SECRETS_TOKEN_UNTIL=session',
      'SECRETS_TOKEN_EXPIRES=',
      '',
    ].join('\n'))
    const { vars } = parseAsAgent(stdout())
    expect(vars['SECRETS_TOKEN_UNTIL']).toBe('session')
    expect(vars['SECRETS_TOKEN_EXPIRES']).toBe('')
    expect(stderr()).toBe('granted 2 secrets from api [staging] until claude (4242) exits\nuse it: SECRETS_TOKEN=<token> secrets run -- <command>\n')
  })

  it('the block is shell-safe: eval "$(secrets request …)" sets every variable', () => {
    const block = tokenLines(TOKEN, tokenView({ project: { id: 'p', name: 'acme/api.v2' }, names: ['A', 'B_2'], requested: ['A', 'B_2', 'C'] }))
    const out = execFileSync('/bin/sh', ['-c', 'eval "$1"; printf "%s|%s|%s|%s|%s" "$SECRETS_TOKEN" "$SECRETS_TOKEN_PROJECT" "$SECRETS_TOKEN_NAMES" "$SECRETS_TOKEN_NOT_GRANTED" "$SECRETS_TOKEN_EXPIRES"', 'sh', block], { encoding: 'utf8' })
    expect(out).toBe(`${TOKEN}|acme/api.v2|A,B_2|C|${new Date(NOW + 60 * 60_000).toISOString()}`)
  })

  it('--for 3d: 4320 minutes; the expiry on another day reads MMM D HH:MM', async () => {
    const exp = NOW + 3 * 24 * 60 * 60_000
    const f = fake({ now: NOW, respond: () => ({ type: 'token', token: TOKEN, view: tokenView({ expires_at: exp }) }) })
    expect(await f.run(['request', '--env', 'staging', '--only', 'DB_URL', '--for', '3d'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ duration: { type: 'minutes', minutes: 4320 } })
    expect(stderr().split('\n')[0]).toBe(`granted 2 secrets from api [staging] until ${when(exp, NOW)}`)
    expect(when(exp, NOW)).toMatch(/^Nov 11 \d\d:\d\d$/)
  })

  it('parseDuration: presets, m/h/d up to 30 days, session; anything else is a usage error before any request', async () => {
    expect(parseDuration(undefined)).toEqual({ type: 'minutes', minutes: 60 })
    expect(parseDuration('15m')).toEqual({ type: 'minutes', minutes: 15 })
    expect(parseDuration('1h')).toEqual({ type: 'minutes', minutes: 60 })
    expect(parseDuration('4h')).toEqual({ type: 'minutes', minutes: 240 })
    expect(parseDuration('session')).toEqual({ type: 'session' })
    expect(parseDuration('90m')).toEqual({ type: 'minutes', minutes: 90 })
    expect(parseDuration('43200m')).toEqual({ type: 'minutes', minutes: 43200 })
    expect(parseDuration('720h')).toEqual({ type: 'minutes', minutes: 43200 })
    expect(parseDuration('30d')).toEqual({ type: 'minutes', minutes: 43200 })
    expect(parseDuration('1d')).toEqual({ type: 'minutes', minutes: 1440 })
    for (const bad of ['0m', '43201m', '721h', '31d', '1.5h', '', 'abc', '10', '-5m', '05m', '1w', ' ', 'sessions']) {
      expect(() => parseDuration(bad), bad).toThrow(/^--for takes 15m, 1h, 4h, session/)
    }
    const f = fake()
    expect(await f.run(['request', '--env', 'staging', '--only', 'A', '--for', '31d'])).toBe(2)
    expect(f.requests).toEqual([])
  })

  it('--env and --only are required (commander, exit 2); denied → 4; no way to approve → 5', async () => {
    expect(await fake().run(['request', '--only', 'A'])).toBe(2)
    expect(await fake().run(['request', '--env', 'staging'])).toBe(2)
    resetOutput()
    expect(await fake({ respond: () => ({ type: 'error', code: 'denied', message: 'request denied' }) }).run(['request', '--env', 'staging', '--only', 'A'])).toBe(4)
    const marker = 'this command runs under an AI agent (marker CURSOR_AGENT=1) that has no process of its own in the chain, so a token cannot be bound to its session'
    resetOutput()
    expect(await fake({ respond: () => ({ type: 'error', code: 'no_auth_method', message: marker }) }).run(['request', '--env', 'staging', '--only', 'A'])).toBe(5)
    expect(stderr()).toBe(errorText(marker))
    expect(stdout()).toBe('')
  })

  it('--project is a project ref; names are deduplicated', async () => {
    const f = fake({ respond: () => ({ type: 'token', token: TOKEN, view: tokenView() }) })
    expect(await f.run(['request', '--project', 'api', '--env', 'staging', '--only', 'A,A,B'])).toBe(0)
    expect(f.requests[0]).toMatchObject({ project: { name: 'api' }, names: ['A', 'B'] })
  })
})
