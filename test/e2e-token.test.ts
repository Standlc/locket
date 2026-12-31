/**
 * End to end, the agent-token flow (SPEC §6.4, ARCHITECTURE §9.5, docs/v2-plan.md C-integration): the real CLI
 * (`node tsx src/cli/main.ts`, a subprocess, its stdout a pipe) against the real agent server (startAgent, in this
 * process) with the fake helper (the token panel's decision, the Secure Enclave key) and the fake peer provider (the
 * kernel-verified process chain of whatever connects). Nothing shows a panel, touches the Secure Enclave or reads a
 * real process.
 *
 *   locket request → the token panel's decision → LOCKET_TOKEN=… locket run → masked output into a pipe (and no
 *   LOCKET_TOKEN in the child) → expiry → exit 7; another session → exit 7; a session root that exits → exit 7;
 *   a run the token does not cover → exit 8; a marker-only caller → no token, exit 5.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startAgent } from '../src/agent/server.js'
import type { AgentHandle } from '../src/agent/server.js'
import { readAudit } from '../src/agent/audit.js'
import { pathsFor } from '../src/paths.js'
import { SCRYPT_TEST } from '../src/crypto/index.js'
import type { PeerIdentity } from '../src/types.js'
import { EXIT, TOKEN_RE } from '../src/types.js'
import { FAKE_HELPER, VALUES, buildWorld, cleanup, homeWith, sensitive } from './helpers/authz.js'
import type { World } from './helpers/authz.js'
import { CLAUDE_NATIVE, CLAUDE_NPM, FakeExitWatcher, FakePeerProvider, HUMAN_API, MARKER_ONLY } from './fixtures/fake-peer.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const TSX_CLI = path.join(ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs')
const CLI_MAIN = path.join(ROOT, 'src', 'cli', 'main.ts')

let world: World
let worldDir: string
beforeAll(async () => {
  worldDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-world-'))
  world = await buildWorld(worldDir)
})
afterAll(async () => {
  await fs.rm(worldDir, { recursive: true, force: true })
})

interface Setup {
  home: string
  agent: AgentHandle
  peer: FakePeerProvider
  exits: FakeExitWatcher
  clock: { now: number }
  modeFile: string
}
const agents: AgentHandle[] = []
afterEach(async () => {
  for (const a of agents.splice(0)) await a.close()
  await cleanup()   // checks every home: no value, passphrase or token string in the agent log, audit or helper log
})

async function setup(identity: PeerIdentity): Promise<Setup> {
  const home = await homeWith(world)
  const modeFile = path.join(home, 'fake-mode')
  await fs.writeFile(modeFile, 'token')
  const clock = { now: Date.now() }
  // Whatever connects is identified as `identity` (the fake ignores the real pid of the CLI subprocess).
  const peer = new FakePeerProvider({ identities: new Map(), fallback: identity })
  const exits = new FakeExitWatcher()
  const agent = await startAgent({
    home, now: () => clock.now, scrypt: SCRYPT_TEST, idleMs: 60 * 60 * 1000,
    helper: FAKE_HELPER,
    helperOptions: { extraEnv: { FAKE_HELPER_MODE_FILE: modeFile, FAKE_HELPER_LOG: path.join(home, 'fake-helper.jsonl') } },
    peerIdentity: peer as never, exitWatcher: exits,
  })
  agents.push(agent)
  return { home, agent, peer, exits, clock, modeFile }
}

interface Result { code: number | null; stdout: string; stderr: string }

/** The real CLI, stdout and stderr pipes (not a terminal), a plain environment plus `env`. */
function secrets(s: Setup, args: string[], env: Record<string, string> = {}): Promise<Result> {
  return runProgram(s, '/', process.execPath, [TSX_CLI, CLI_MAIN, ...args], env)
}

function runProgram(s: Setup, cwd: string, program: string, args: string[], env: Record<string, string>): Promise<Result> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: os.tmpdir(), LANG: 'en_US.UTF-8',
        LOCKET_HOME: s.home, LOCKET_HELPER: 'none', NO_COLOR: '1', ...env,
      },
    })
    let out = ''
    let err = ''
    child.stdout.on('data', (d: Buffer) => { out += d.toString('utf8') })
    child.stderr.on('data', (d: Buffer) => { err += d.toString('utf8') })
    child.on('error', reject)
    child.on('close', code => resolve({ code, stdout: out, stderr: err }))
  })
}

/** The `KEY=value` block of `locket request`, parsed the way an agent would. */
function parseRequest(stdout: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of stdout.trim().split('\n')) {
    const i = line.indexOf('=')
    out[line.slice(0, i)] = line.slice(i + 1)
  }
  return out
}

const PRINT = ['--', process.execPath, '-e', "console.log('db=' + process.env.DB_URL); console.log('key=' + process.env.API_KEY); console.log('tok=' + (process.env.LOCKET_TOKEN ?? 'none'))"]

it('a UI-approved run starts the child and masks piped output, and a timeout stops it', async () => {
  const s = await setup(HUMAN_API)
  const args = ['run', '--project', 'api', '--env', 'staging']
  await fs.writeFile(s.modeFile, 'approve')
  const print = ['--', process.execPath, '-e', `
    const { DB_URL, API_KEY, __LOCKET_RUN_ENV, LOCKET_TOKEN } = process.env
    console.log([DB_URL, encodeURIComponent(DB_URL), Buffer.from(API_KEY).toString('base64'), __LOCKET_RUN_ENV, LOCKET_TOKEN === undefined].join('|'))
  `]
  const masked = await secrets(s, [...args, ...print])
  expect(masked.code).toBe(0)
  expect(masked.stdout).toBe('[DB_URL]|[DB_URL]|[API_KEY]|staging|true\n')
  const raw = await secrets(s, [...args, '--no-mask', ...print])
  expect(raw.code).toBe(0)
  const { DB_URL, API_KEY } = VALUES.api.staging
  expect(raw.stdout).toBe([DB_URL, encodeURIComponent(DB_URL), Buffer.from(API_KEY).toString('base64'), 'staging', 'true'].join('|') + '\n')
  await fs.writeFile(s.modeFile, 'deny:timeout')
  const expired = await secrets(s, [...args, ...print])
  expect(expired.code).toBe(4)
  expect(expired.stdout).toBe('')
  expect(expired.stderr).toContain('no answer within')
  expect(expired.stderr).not.toMatch(/Remember for|Passphrase:/)
}, 60_000)

describe('e2e: an agent token from request to expiry (fake helper, fake peer)', () => {
  it('runs the shipped skill examples without exposing values or tokens, including a partial approval', async () => {
    const s = await setup(CLAUDE_NATIVE)
    const examples = async (name: string): Promise<string[]> => Array.from(
      (await fs.readFile(new URL(`../skills/locket/${name}`, import.meta.url), 'utf8')).matchAll(/^```sh\n([\s\S]*?)^```$/gm), match => match[1]!)
    const [single, ...others] = await examples('SKILL.md')
    const [ask, use, clean, ...rest] = await examples('references/repeated-runs.md')
    expect([...others, ...rest]).toEqual([])
    const checkout = await fs.mkdtemp(path.join(worldDir, 'skill-guide-'))
    await fs.mkdir(path.join(checkout, '.git'))
    await fs.writeFile(path.join(checkout, '.git/config'), '[remote "origin"]\n url = https://github.com/acme/api.git\n')
    const bin = path.join(checkout, 'bin')
    await fs.mkdir(bin)
    // Only the examples use this folder; tsx's own socket path would be too long in it.
    const tmp = path.join(checkout, 'tmp')
    await fs.mkdir(tmp)
    await fs.writeFile(path.join(bin, 'locket'), '#!/bin/sh\nTMPDIR=$TEST_TMPDIR exec "$TEST_NODE" "$TEST_TSX" "$TEST_CLI" "$@"\n', { mode: 0o755 })
    // A stand-in for the project's tests: it gets the one value the run names, and never the token.
    await fs.writeFile(path.join(bin, 'npm'), [
      '#!/bin/sh', 'set -eu', '[ "$*" = "run test:db" ]', '[ -z "${LOCKET_TOKEN+x}" ]', '[ -z "${API_KEY+x}" ]',
      `[ "$DB_URL" = '${VALUES.api.staging.DB_URL}' ]`, 'echo passed', '',
    ].join('\n'), { mode: 0o755 })
    const env = { PATH: `${bin}:${process.env['PATH']}`, TMPDIR: tmp, TEST_TMPDIR: os.tmpdir(), TEST_NODE: process.execPath, TEST_TSX: TSX_CLI, TEST_CLI: CLI_MAIN }
    const seen: Result[] = []
    // Each example runs in a shell of its own, as agent tools run them.
    const shell = async (script: string): Promise<Result> => {
      const result = await runProgram(s, checkout, '/bin/sh', ['-c', script], env)
      seen.push(result)
      return result
    }
    const approvals = async (): Promise<number> => (await fs.readFile(path.join(s.home, 'fake-helper.jsonl'), 'utf8')).split('\n').filter(line => line.includes('se-agree')).length
    expect(await shell(single!)).toMatchObject({ code: 0, stdout: 'passed\n' })

    const before = await approvals()
    const asked = await shell(ask!)
    expect(asked.code).toBe(0)
    const file = asked.stdout.trim()
    expect(path.dirname(file)).toBe(tmp)
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
    const withFile = (script: string): string => script.replaceAll('/tmp/locket.EXAMPLE', file)
    for (let i = 0; i < 2; i++) expect(await shell(withFile(use!))).toMatchObject({ code: 0, stdout: 'passed\n' })
    expect(await approvals()).toBe(before + 1)
    expect((await shell(withFile(clean!))).code).toBe(0)
    expect(await fs.readdir(tmp)).toEqual([])

    await fs.writeFile(s.modeFile, 'token:API_KEY:15')
    const partial = (await shell(ask!.replace('--only DB_URL ', '--only DB_URL,API_KEY '))).stdout.trim()
    expect(await shell(use!.replaceAll('/tmp/locket.EXAMPLE', partial))).toMatchObject({ code: EXIT.token_mismatch, stdout: '' })
    await fs.rm(partial)
    await fs.writeFile(s.modeFile, 'deny:user')
    expect(await shell(ask!)).toMatchObject({ code: EXIT.denied, stdout: '' })
    expect(await fs.readdir(tmp)).toEqual([])
    for (const { stdout, stderr } of seen) {
      expect(stdout + stderr).not.toMatch(/locket_[A-Za-z0-9_-]{43}/)
      expect(stdout + stderr).not.toContain(VALUES.api.staging.DB_URL)
      expect(stdout + stderr).not.toContain(VALUES.api.staging.API_KEY)
    }
  }, 60_000)

  it('request → panel decision → run with LOCKET_TOKEN, masked into a pipe → another session 7 → mismatch 8 → expiry 7', async () => {
    const s = await setup(CLAUDE_NATIVE)
    const req = await secrets(s, ['request', '--project', 'api', '--env', 'staging', '--only', 'DB_URL,API_KEY', '--for', '1h', '--as', 'claude: e2e'])
    expect(req.code).toBe(0)
    const got = parseRequest(req.stdout)
    sensitive(got['LOCKET_TOKEN']!)
    expect(got['LOCKET_TOKEN']).toMatch(TOKEN_RE)
    expect(got).toMatchObject({ LOCKET_TOKEN_PROJECT: 'api', LOCKET_TOKEN_ENV: 'staging', LOCKET_TOKEN_NAMES: 'DB_URL,API_KEY', LOCKET_TOKEN_NOT_GRANTED: '', LOCKET_TOKEN_UNTIL: 'time' })
    // HH:MM, or MMM D HH:MM when the hour ends tomorrow
    expect(req.stderr).toMatch(/^granted 2 secrets from api \[staging\] until (?:[A-Z][a-z]{2} \d{1,2} )?\d\d:\d\d\n/)
    expect(req.stderr).toContain('use it: LOCKET_TOKEN=<token> locket run -- <command>')
    expect(req.stderr).not.toContain(got['LOCKET_TOKEN'])
    const panel = (await fs.readFile(path.join(s.home, 'fake-helper.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l) as { sub: string; request?: { panel?: { kind?: string; root?: { name: string } } } })
      .filter(c => c.sub === 'se-agree').at(-1)!.request!.panel!
    expect(panel).toMatchObject({ kind: 'token', root: { name: 'claude' } })

    const env = { LOCKET_TOKEN: got['LOCKET_TOKEN']! }
    const run = await secrets(s, ['run', '--project', 'api', '--env', 'staging', ...PRINT], env)
    expect(run.code).toBe(0)
    // Masked (stdout is a pipe), and the child never sees the token.
    expect(run.stdout).toBe('db=[DB_URL]\nkey=[API_KEY]\ntok=none\n')
    expect(run.stdout + run.stderr).not.toContain(VALUES.api.staging.DB_URL)
    expect(run.stdout + run.stderr).not.toContain(got['LOCKET_TOKEN'])

    // Another Claude session (another root) presenting the same token: exit 7, nothing injected.
    s.peer.fallback = CLAUDE_NPM
    const other = await secrets(s, ['run', '--project', 'api', '--env', 'staging', ...PRINT], env)
    expect(other.code).toBe(EXIT.token_invalid)
    expect(other.code).toBe(7)
    expect(other.stderr).toMatch(/^error: LOCKET_TOKEN belongs to another session \(claude 4242\); this process does not descend from it\n/)
    expect(other.stdout).toBe('')

    // Back in the session: a run the token does not cover (another environment): exit 8, saying what it covers.
    s.peer.fallback = CLAUDE_NATIVE
    const mismatch = await secrets(s, ['run', '--project', 'api', '--env', 'prod', ...PRINT], env)
    expect(mismatch.code).toBe(EXIT.token_mismatch)
    expect(mismatch.code).toBe(8)
    expect(mismatch.stderr).toMatch(/^error: LOCKET_TOKEN covers api \[staging\]: DB_URL, API_KEY\n  this run needs api \[prod\]: API_KEY, DB_URL \(not covered: API_KEY, DB_URL\)\n/)
    expect(mismatch.stderr).toMatch(/locket request --env prod --only DB_URL,API_KEY --project api +# ask for a new token/)
    expect(mismatch.stdout).toBe('')

    // Expiry: an hour later the token is over: exit 7, no fallback to a prompt.
    s.clock.now += 61 * 60 * 1000
    const expired = await secrets(s, ['run', '--project', 'api', '--env', 'staging', ...PRINT], env)
    expect(expired.code).toBe(7)
    expect(expired.stderr).toMatch(/expired at (?:[A-Z][a-z]{2} \d{1,2} )?\d\d:\d\d/)
    expect(expired.stdout).toBe('')

    const audit = await readAudit(pathsFor(s.home).audit)
    expect(audit.map(a => [a.op, a.outcome])).toEqual(expect.arrayContaining([['token_request', 'prompt'], ['run', 'token']]))
  }, 60_000)

  it('a session token ends when its session root exits: the next run is refused with exit 7', async () => {
    const s = await setup(CLAUDE_NATIVE)
    const req = await secrets(s, ['request', '--project', 'api', '--env', 'staging', '--only', 'DB_URL', '--for', 'session'])
    expect(req.code).toBe(0)
    const got = parseRequest(req.stdout)
    sensitive(got['LOCKET_TOKEN']!)
    expect(got['LOCKET_TOKEN_UNTIL']).toBe('session')
    expect(got['LOCKET_TOKEN_EXPIRES']).toBe('')
    const env = { LOCKET_TOKEN: got['LOCKET_TOKEN']! }
    const ok = await secrets(s, ['run', '--project', 'api', '--env', 'staging', '--only', 'DB_URL', ...PRINT], env)
    expect(ok.code).toBe(0)
    expect(ok.stdout).toContain('db=[DB_URL]')
    // Claude Code (pid 4242, the root) quits.
    expect(s.exits.exit(4242)).toBe(1)
    await new Promise(r => setTimeout(r, 50))
    const after = await secrets(s, ['run', '--project', 'api', '--env', 'staging', '--only', 'DB_URL', ...PRINT], env)
    expect(after.code).toBe(7)
    expect(after.stderr).toMatch(/session ended|session.*(ended|exited)/)
    expect(after.stdout).toBe('')
  }, 60_000)

  it('a marker-only caller (no agent process of its own in the chain) gets no token: exit 5, no panel', async () => {
    const s = await setup(MARKER_ONLY)
    const req = await secrets(s, ['request', '--project', 'api', '--env', 'staging', '--only', 'DB_URL'])
    expect(req.code).toBe(EXIT.no_auth_method)
    expect(req.code).toBe(5)
    expect(req.stdout).toBe('')
    expect(req.stderr).toContain('has no process of its own in the chain, so a token cannot be bound to its session')
    const log = await fs.readFile(path.join(s.home, 'fake-helper.jsonl'), 'utf8').catch(() => '')
    expect(log).not.toContain('se-agree')
  }, 60_000)
})
