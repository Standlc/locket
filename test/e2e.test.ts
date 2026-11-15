/**
 * End-to-end, the minimal v2 flow of ARCHITECTURE §18 "cli": the real CLI as a subprocess (tsx), a real auto-started
 * agent with the helper off (LOAD_SECRETS_HELPER=none, test/helpers/e2e.ts), a real git repo with a second worktree,
 * a pseudo-terminal (macOS `script`) for the /dev/tty prompts. Setup, add (the repo's project created, the missing
 * environment asked), run with masked output into a pipe, ls, rm through the default environment. Nothing is ever
 * verified without the helper, so no grant is ever offered or created: every approval is a passphrase. Tests run in
 * order and share one vault.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { pathsFor } from '../src/paths.js'
import { displayPath } from '../src/scopes.js'
import {
  PASSPHRASE, REPO_IDENTITY, agentPid, cli, cliTty, createWorld, destroyWorld, errorText, nodePrint, pidAlive, waitFor,
  type World,
} from './helpers/e2e.js'

const T = 60_000
const DB_URL = 'postgres://app:s3cr3t-pa55@db.internal:5432/app'
const API_TOKEN = 'tok_live_0123456789abcdef'
const NO_TERMINAL = 'cannot authenticate: no terminal for the passphrase prompt'

let w: World
let vaultShown: string

beforeAll(async () => {
  w = await createWorld()
  vaultShown = displayPath(pathsFor(w.home).vault)
}, T)

afterAll(async () => {
  if (w === undefined) return
  const pid = await agentPid(w)
  if (pid !== null && pidAlive(pid)) await cli(w, ['agent', 'stop']).catch(() => undefined)
  await destroyWorld(w)
  if (pid !== null) expect(pidAlive(pid)).toBe(false)
}, T)

describe('e2e (helper off)', () => {
  it('without a terminal, bare secrets prints the help, first line first; --version is 0.4.0', async () => {
    const help = await cli(w, [])
    expect(help.code).toBe(0)
    expect(help.stdout.split('\n')[0]).toBe('open the window: secrets window')
    const v = await cli(w, ['--version'])
    expect(v.stdout).toBe('0.4.0\n')
  }, T)

  it('setup: the passphrase twice on the tty, a 0600 vault, the agent started', async () => {
    const r = await cliTty(w, ['setup'], {
      cwd: w.plain,
      steps: [
        { expect: 'New passphrase: ', send: `${PASSPHRASE}\r` },
        { expect: 'Repeat new passphrase: ', send: `${PASSPHRASE}\r` },
      ],
    })
    expect(r.stderr).toContain(`vault       ${vaultShown}\n`)
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('')
    expect(r.stderr).toContain('passphrase  set (asked at every approval)\n')
    expect(r.stderr).toMatch(/^touch id {4}unavailable( \(.+\))?$/m)
    expect(r.stderr).toContain('next        cd into a repository and run: secrets add NAME --env ENV\n')
    expect(r.stderr).not.toContain('waiting for approval')
    expect((await fs.stat(pathsFor(w.home).vault)).mode & 0o777).toBe(0o600)
    const pid = await agentPid(w)
    expect(pid).not.toBeNull()
    expect(pidAlive(pid as number)).toBe(true)
  }, T)

  it('add in a fresh repo: the missing environment is asked, the repo\'s project created, no grant offered', async () => {
    const r = await cliTty(w, ['add', 'DATABASE_URL', '--env', 'staging'], {
      cwd: w.repo,
      stdin: DB_URL,
      steps: [
        { expect: '"staging" doesn\'t exist in app yet. Create it? [y/N] ', send: 'y' },
        { expect: 'Passphrase: ', send: `${PASSPHRASE}\r` },
      ],
    })
    expect(r.stderr).toContain('created project app for this repo')
    expect(r.code).toBe(0)
    expect(r.pty).not.toContain('Remember for')
    expect(r.stderr.split('\n')[0]).toBe('secrets: change DATABASE_URL in app [staging]')
    expect(r.stderr).toMatch(/^this approval covers this request only: .+$/m)
    expect(r.stderr).toContain(`created project app for this repo (${REPO_IDENTITY})\nadded DATABASE_URL to app [staging]\n`)
    expect(r.stderr).not.toContain('remembered until')
    expect(r.stderr).not.toContain(DB_URL)
  }, T)

  it('add from the second worktree lands in the same project (the repo rule matches every worktree)', async () => {
    const r = await cliTty(w, ['add', 'API_TOKEN', '--env', 'staging'], {
      cwd: w.wt,
      stdin: API_TOKEN,
      steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }],
    })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('added API_TOKEN to app [staging]\n')
    expect(r.stderr).not.toContain('created project')
  }, T)

  it('a missing environment without a terminal fails with the env add hint (exit 2)', async () => {
    const r = await cli(w, ['add', 'X', '--env', 'qa'], { cwd: w.repo, stdin: 'value-not-read' })
    expect(r.code).toBe(2)
    expect(r.stderr).toBe(errorText('"qa" doesn\'t exist in app yet\nenvironments: prod, staging', ['secrets env add qa', 'secrets env ls']))
  }, T)

  it('ls: the project line and the names per environment, never values', async () => {
    const r = await cli(w, ['ls'], { cwd: w.sub })
    expect(r.code).toBe(0)
    expect(r.stdout).toBe([
      `app  ${REPO_IDENTITY}  no default`,
      'NAME          prod  staging',
      'API_TOKEN     ·     ●',
      'DATABASE_URL  ·     ●',
      '',
    ].join('\n'))
    expect(r.stdout + r.stderr).not.toContain(DB_URL)
  }, T)

  it('run: the output into a pipe is masked, encodings included; --no-mask shows it; the child gets the values', async () => {
    const print = nodePrint('process.env.DATABASE_URL + "|" + encodeURIComponent(process.env.DATABASE_URL) + "|" + Buffer.from(process.env.API_TOKEN).toString("base64") + "|" + process.env.__LOAD_SECRETS_RUN_ENV + "|" + (process.env.SECRETS_TOKEN === undefined)')
    const r = await cliTty(w, ['run', '--env', 'staging', '--', ...print], {
      cwd: w.repo,
      steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }],
    })
    expect(r.code).toBe(0)
    expect(r.stdout).toBe('[DATABASE_URL]|[DATABASE_URL]|[API_TOKEN]|staging|true')
    expect(r.stderr.split('\n')[0]).toMatch(/^secrets: node -e '.+' needs 2 secrets from app \[staging\]$/)
    expect(r.stderr).toMatch(/^→ 2 secrets from app \[staging\] into node -e /m)
    expect(r.pty).not.toContain('Remember for')
    const raw = await cliTty(w, ['run', '--env', 'staging', '--no-mask', '--', ...nodePrint('process.env.DATABASE_URL')], {
      cwd: w.repo,
      steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }],
    })
    expect(raw.code).toBe(0)
    expect(raw.stdout).toBe(DB_URL)
  }, T)

  it('run without a terminal cannot ask for the passphrase (exit 5); no grant ever covered it', async () => {
    const r = await cli(w, ['run', '--env', 'staging', '--', 'true'], { cwd: w.repo })
    expect(r.code).toBe(5)
    expect(r.stderr).toBe(errorText(NO_TERMINAL, ['run from an interactive shell']))
    const g = await cli(w, ['grants', 'ls'], { cwd: w.repo })
    expect(g.code).toBe(0)
    expect(g.stderr).toBe('no grants or tokens\n')
  }, T)

  it('a presented token is the only path: malformed and unknown tokens fail at once (exit 7), nothing prompted', async () => {
    const bad = await cli(w, ['run', '--env', 'staging', '--', 'true'], { cwd: w.repo, env: { SECRETS_TOKEN: 'not-a-token' } })
    expect(bad.code).toBe(7)
    expect(bad.stderr.split('\n')[0]).toBe('error: SECRETS_TOKEN is not a load-secrets token')
    const unknown = await cli(w, ['run', '--env', 'staging', '--', 'true'], { cwd: w.repo, env: { SECRETS_TOKEN: 'lst_' + 'A'.repeat(43) } })
    expect(unknown.code).toBe(7)
    expect(unknown.stderr.split('\n')[0]).toBe('error: SECRETS_TOKEN is not known to this agent (it was never issued here, or the agent restarted since)')
    expect(unknown.stderr).not.toContain(NO_TERMINAL)
  }, T)

  it('request without the helper: tokens need a verified identity (exit 5), stdout empty', async () => {
    const r = await cli(w, ['request', '--env', 'staging', '--only', 'DATABASE_URL'], { cwd: w.repo })
    expect(r.code).toBe(5)
    expect(r.stdout).toBe('')
    expect(r.stderr.split('\n')[0]).toMatch(/^error: agent tokens need the kernel-verified identity of the requesting process: /)
  }, T)

  it('rm through the default environment: set it, then rm asks first on the tty; without one it needs --env', async () => {
    const def = await cliTty(w, ['env', 'default', 'staging'], {
      cwd: w.repo,
      steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }],
    })
    expect(def.code).toBe(0)
    expect(def.stderr).toContain('the default environment of app is now staging\n')
    const noTty = await cli(w, ['rm', 'API_TOKEN'], { cwd: w.repo })
    expect(noTty.code).toBe(3)
    expect(noTty.stderr).toBe(errorText('name the environment: --env staging (the default of app is used only after a confirmation)', ['secrets rm API_TOKEN --env staging']))
    const r = await cliTty(w, ['rm', 'API_TOKEN'], {
      cwd: w.repo,
      steps: [
        { expect: 'Remove API_TOKEN from app [staging] (the default environment)? [y/N] ', send: 'y' },
        { expect: 'Passphrase: ', send: `${PASSPHRASE}\r` },
      ],
    })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('removed API_TOKEN from app [staging]\n')
    const ls = await cli(w, ['ls'], { cwd: w.repo })
    expect(ls.stdout).toBe(`app  ${REPO_IDENTITY}  default staging\nNAME          prod  staging\nDATABASE_URL  ·     ●\n`)
  }, T)

  it('import into the default environment, then export (each one passphrase)', async () => {
    const file = `${w.repo}/.env`
    await fs.writeFile(file, 'REDIS_URL=redis://cache.internal:6379/0\nDATABASE_URL="postgres://app:rotated-pa55@db.internal:5432/app"\n')
    const r = await cliTty(w, ['import', '.env'], { cwd: w.repo, steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }] })
    expect(r.code).toBe(0)
    expect(r.stderr).toContain('imported 2 into app [staging] (1 new, 1 replaced)\nnext: rm .env && echo .env >> .gitignore\n')
    await fs.rm(file)
    const e = await cliTty(w, ['export', '--i-know'], { cwd: w.repo, steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }] })
    expect(e.code).toBe(0)
    expect(e.stdout).toContain('DATABASE_URL=')
    expect(e.stdout).toContain('rotated-pa55')
    expect(e.stdout).toContain('REDIS_URL=')
    expect(e.stderr).toContain('! 2 values printed in plaintext from app [staging]\n')
  }, T)

  it('project ls, env ls, removed scope command, log and removed migration command, against the real agent', async () => {
    const p = await cli(w, ['project', 'ls'], { cwd: w.repo })
    expect(p.code).toBe(0)
    expect(p.stdout).toBe([
      '   NAME  REPOSITORY           ENVIRONMENTS   DEFAULT  ENTRIES',
      `*  app   ${REPO_IDENTITY}  prod, staging  staging  2`,
      '',
    ].join('\n'))
    const e = await cli(w, ['env', 'ls'], { cwd: w.repo })
    expect(e.stdout).toBe('app\nNAME     INJECT_AS  ENTRIES  DEFAULT\nprod     -          0\nstaging  -          2        default\n')
    const s = await cli(w, ['scope', 'ls'], { cwd: w.wt })
    expect(s.code).toBe(2)
    expect(s.stderr).toContain("unknown command 'scope'")
    const l = await cli(w, ['log', '--project', 'app', '-n', '50'])
    expect(l.code).toBe(0)
    expect(l.stdout.split('\n')[0]).toMatch(/^TIME +PROJECT +ENV +WHAT +N +OUTCOME +BY$/)
    expect(l.stdout).toMatch(/ app +staging +remove +1 +prompt +unverified/)
    expect(l.stdout).not.toContain(DB_URL)
    const m = await cli(w, ['migrate', '--dry-run'])
    expect(m.code).toBe(2)
    expect(m.stderr).toContain("unknown command 'migrate'")
    const outside = await cli(w, ['ls'], { cwd: w.plain })
    expect(outside.code).toBe(3)
    expect(outside.stderr.split('\n')[0]).toBe(`error: no project for ${displayPath(w.plain)}`)
  }, T)

  it('a project created before git init connects automatically, including after adding origin and from a worktree', async () => {
    const create = await cliTty(w, ['project', 'add', 'future'], {
      cwd: w.scratch,
      steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }],
    })
    expect(create.code).toBe(0)
    expect(create.stderr).toContain(`created project future (${displayPath(w.scratch)})`)
    expect(await fs.stat(`${w.scratch}/.git`).catch(() => null)).toBeNull()
    const add = await cliTty(w, ['add', 'PENDING', '--project', 'future', '--env', 'prod'], {
      cwd: w.scratch,
      stdin: 'pending-before-git',
      steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }],
    })
    expect(add.code).toBe(0)
    const before = await cli(w, ['ls'], { cwd: w.scratch })
    expect(before.code).toBe(3)
    expect(before.stderr).toMatch(/git init\s+# connects future/)

    const git = (...args: string[]): void => {
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], {
        cwd: w.scratch,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    }
    git('init', '-q')
    git('commit', '-q', '--allow-empty', '-m', 'init')
    const connected = await cli(w, ['ls'], { cwd: w.scratch })
    expect(connected.code).toBe(0)
    expect(connected.stdout).toContain(`future  ${displayPath(w.scratch)}  default prod`)
    expect(connected.stdout).toContain('PENDING')
    git('remote', 'add', 'origin', 'git@github.com:acme/future.git')
    const worktree = `${w.root}/future-worktree`
    git('worktree', 'add', '-q', '--detach', worktree)
    const nested = `${worktree}/packages/api`
    await fs.mkdir(nested, { recursive: true })
    const run = await cliTty(w, ['run', '--', ...nodePrint('process.env.PENDING')], {
      cwd: nested,
      steps: [{ expect: 'Passphrase: ', send: `${PASSPHRASE}\r` }],
    })
    expect(run.code).toBe(0)
    expect(run.stdout).toBe('[PENDING]')
    expect(run.stderr).toContain('future [prod]')
  }, T)

  it('doctor shows this process as unverified (no helper) and the agent lists', async () => {
    const r = await cli(w, ['doctor'], { cwd: w.repo })
    expect(r.stdout).toMatch(/^this process: not verified \(.+\)$/m)
    expect(r.stdout).toContain('treated as possibly an AI agent: no user grant covers it and no token is issued or accepted\n')
    expect(r.stdout).toMatch(/^agent executables: claude, /m)
    expect(r.stdout).toMatch(/^! peer identity: none \(/m)
  }, T)

  it('agent stop', async () => {
    const pid = await agentPid(w)
    const r = await cli(w, ['agent', 'stop'])
    expect(r.code).toBe(0)
    expect(r.stderr).toBe('agent stopped\n')
    // the socket goes first; the process exits right after
    if (pid !== null) await waitFor(() => !pidAlive(pid), 5000, 'the agent to exit')
  }, T)
})
