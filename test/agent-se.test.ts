/**
 * The agent through the fake helper (test/fixtures/fake-helper, helper protocol 2): Touch ID enrolment, the approval
 * panel v2 (§9.2, §12.1, §12.3: what it shows, which durations, the decision replacing the client's grant), denials
 * and the passphrase fallbacks, the token panel and token issuing (§9.5 "Issuing"), every token error of §9.5
 * "Using" with its exact message and exit code, session-root exits through the helper's `watch` (`proc_exit`) and
 * through an injected exit watcher, and lock events. FAKE_HELPER_LOG records each helper call (panel and reason,
 * never a secret); every home is checked for leaks after each test.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAgentCore } from '../src/agent/server.js'
import { pathsFor } from '../src/paths.js'
import { SCRYPT_TEST } from '../src/crypto/index.js'
import type { ApprovalPanel, ChainItem, TokenPanel, VaultFile } from '../src/types.js'
import { DEFAULT_SETTINGS, TOKEN_RE, UNTIL_LOCK_MAX_MS, exitCodeFor } from '../src/types.js'
import {
  FAKE_HELPER, PW, T0, V, VALUES, WRITTEN, WRONG_PW, b64, buildWorld, callerFor, cleanup, expectError, expectType, harness,
  homeWith, human, makeRunGrant, makeToken, rq, sensitive, unb64,
} from './helpers/authz.js'
import type { Harness, World } from './helpers/authz.js'
import { FakePeerProvider } from './fixtures/fake-peer.js'

let world: World
let plain: World     // the same world without a Secure Enclave protector
let worldDir: string

beforeAll(async () => {
  worldDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-world-'))
  world = await buildWorld(worldDir)
  await fs.mkdir(path.join(worldDir, 'plain'))
  plain = await buildWorld(path.join(worldDir, 'plain'), { se: false })
})
afterAll(async () => {
  await fs.rm(worldDir, { recursive: true, force: true })
})
afterEach(async () => {
  await cleanup()
})

interface HelperCall { sub: string; request: { panel?: ApprovalPanel | TokenPanel; reason?: string; timeout_s?: number } | null; outcome: string }
async function helperCalls(h: Harness): Promise<HelperCall[]> {
  try {
    return (await fs.readFile(h.helperLog, 'utf8')).trim().split('\n').filter(l => l !== '').map(l => JSON.parse(l) as HelperCall)
  } catch {
    return []
  }
}
async function agrees(h: Harness): Promise<HelperCall[]> {
  return (await helperCalls(h)).filter(c => c.sub === 'se-agree')
}
async function lastPanel<T extends ApprovalPanel | TokenPanel>(h: Harness): Promise<T> {
  const a = await agrees(h)
  expect(a.length).toBeGreaterThan(0)
  return a.at(-1)!.request!.panel as T
}
async function mode(h: Harness, m: string): Promise<void> {
  await fs.writeFile(h.modeFile, m)
}

const run = (fields: Parameters<typeof rq<'run'>>[1] = {}, c = human()) => rq('run', fields, c)

const HUMAN_CHAIN: ChainItem[] = [
  { name: 'secrets', pid: 5101, agent: false, root: false }, { name: 'zsh', pid: 5100, agent: false, root: true },
  { name: 'login', pid: 5099, agent: false, root: false }, { name: 'iTerm2', pid: 5000, agent: false, root: false },
]
const CLAUDE_CHAIN: ChainItem[] = [
  { name: 'secrets', pid: 6102, agent: false, root: false }, { name: 'zsh', pid: 6101, agent: false, root: false },
  { name: 'claude', pid: 4242, agent: true, root: true }, { name: 'zsh', pid: 6000, agent: false, root: false },
  { name: 'login', pid: 5999, agent: false, root: false }, { name: 'iTerm2', pid: 5000, agent: false, root: false },
]
const ALL_DURATIONS = ['once', 'minutes:15', 'minutes:60', 'minutes:240', 'until-lock', 'custom']

// ---------------------------------------------------------------------------

describe('Touch ID enrolment (setup, protector_enroll, protector_remove)', () => {
  it('setup enrols through one verifying se-agree: panel "Confirm Touch ID", no durations, the chain of the requester', async () => {
    const h = await harness(null, { helper: true })
    expect(await h.core.handle({ type: 'setup', v: V, caller: human({ command: [] }), passphrase: PW })).toEqual({ type: 'setup', touch_id: 'enrolled' })
    const subs = (await helperCalls(h)).map(c => c.sub)
    expect(subs).toEqual(['version', 'available', 'se-create', 'se-agree'])
    const a = (await agrees(h))[0]!
    expect(a.request!.reason).toBe('confirm Touch ID for load-secrets')
    expect(a.request!.panel).toEqual({
      kind: 'approval', op: 'setup', title: 'Confirm Touch ID', project: null, env: null, names: [], missing: [],
      command: 'secrets setup', cwd: '/work/api', chain: HUMAN_CHAIN, verified: true, agent: null, durations: [], maxMinutes: 720,
    })
    const file = JSON.parse(await fs.readFile(pathsFor(h.home).vault, 'utf8')) as VaultFile
    expect(file.protectors.map(p => p.type)).toEqual(['passphrase', 'se'])
  })

  it('declined (denied, cancelled, timeout), failed (se-create error, crash) and unavailable (SSH, no Secure Enclave) save no protector', async () => {
    for (const [m, extra, want] of [
      ['deny:user', {}, { touch_id: 'declined', detail: 'user' }],
      ['deny:timeout', {}, { touch_id: 'declined', detail: 'timeout' }],
      ['approve', { FAKE_HELPER_OVERRIDES: JSON.stringify({ 'se-create': 'error:se_create_failed' }) }, { touch_id: 'failed', detail: 'se_create_failed' }],
      ['crash', {}, { touch_id: 'failed', detail: 'internal' }],
      ['approve', { FAKE_HELPER_AVAILABLE: JSON.stringify({ se: false }) }, { touch_id: 'unavailable', detail: 'no Secure Enclave' }],
    ] as const) {
      const h = await harness(null, { helper: true, mode: m, extraEnv: extra })
      expect(await h.core.handle({ type: 'setup', v: V, caller: human(), passphrase: PW })).toEqual({ type: 'setup', ...want })
      const file = JSON.parse(await fs.readFile(pathsFor(h.home).vault, 'utf8')) as VaultFile
      expect(file.protectors.map(p => p.type)).toEqual(['passphrase'])
    }
    const ssh = await harness(null, { helper: true })
    expect(await ssh.core.handle({ type: 'setup', v: V, caller: human({ gui: false }), passphrase: PW })).toEqual({ type: 'setup', touch_id: 'unavailable', detail: 'no GUI session (SSH)' })
    expect(await helperCalls(ssh)).toEqual([])
  })

  it('protector_enroll: a wrong passphrase spawns nothing; replacing a key purges the backups; protector_remove falls back to the passphrase', async () => {
    const h = await harness(world, { helper: true })
    expectError(await h.core.handle(rq('protector_enroll', { current: WRONG_PW }, human())), 'bad_passphrase')
    expect(await helperCalls(h)).toEqual([])
    await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), auth: { passphrase: PW } }, human({ gui: false })))
    expect((await fs.readdir(pathsFor(h.home).backups)).length).toBeGreaterThan(0)
    expect(await h.core.handle(rq('protector_enroll', { current: PW }, human()))).toEqual({ type: 'setup', touch_id: 'enrolled' })
    expect(await fs.readdir(pathsFor(h.home).backups)).toEqual([])
    expect((await lastPanel<ApprovalPanel>(h))).toMatchObject({ op: 'protector_enroll', title: 'Confirm Touch ID', durations: [], command: 'npm test' })
    expectType(await h.core.handle(rq('protector_remove', { kind: 'se', current: PW }, human())), 'ok')
    const file = JSON.parse(await fs.readFile(pathsFor(h.home).vault, 'utf8')) as VaultFile
    expect(file.protectors.map(p => p.type)).toEqual(['passphrase'])
    const n = (await agrees(h)).length
    expectType(await h.core.handle(run()), 'needs_unlock')   // no se protector: no panel at all
    expect((await agrees(h)).length).toBe(n)
  })
})

// ---------------------------------------------------------------------------

describe('the approval panel v2 (§9.2, §12.3)', () => {
  it('a person: panel with title, names, command, cwd, chain and every duration; the reason names the command', async () => {
    const h = await harness(world, { helper: true, mode: 'approve' })
    const r = expectType(await h.core.handle(run()), 'run')
    expect(r.outcome).toBe('prompt')
    expect(r.grant).toBeUndefined()   // approve = Once
    const a = (await agrees(h))[0]!
    expect(a.request!.reason).toBe('unlock 3 secrets from api [staging] for npm test')
    expect(a.request!.timeout_s).toBe(60)
    expect(a.request!.panel).toEqual({
      kind: 'approval', op: 'run', title: 'Run npm test with 3 secrets', project: 'api', env: 'staging',
      names: ['API_KEY', 'DB_URL', 'STRIPE_KEY'], missing: [], command: 'npm test', cwd: '/work/api', chain: HUMAN_CHAIN,
      verified: true, agent: null, durations: ALL_DURATIONS, maxMinutes: 720,
    })
    expect(h.audits.at(-1)).toMatchObject({ op: 'run', outcome: 'prompt' })
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
  })

  it("the panel's choice becomes the grant (and replaces the client's): 1 hour, until the screen locks", async () => {
    const h = await harness(world, { helper: true, mode: 'approve:minutes:60' })
    const r = expectType(await h.core.handle(run({ grant: { type: 'minutes', minutes: 480 } })), 'run')
    expect(r.grant).toMatchObject({ kind: 'run', until: 'time', expires_at: T0 + 3_600_000, names: 'all' })
    expect(expectType(await h.core.handle(run()), 'run').outcome).toBe('grant')
    const n = (await agrees(h)).length
    expect(n).toBe(1)
    const h2 = await harness(world, { helper: true, mode: 'approve:until-lock' })
    const r2 = expectType(await h2.core.handle(run({ only: ['DB_URL'] })), 'run')
    expect(r2.grant).toMatchObject({ until: 'lock', expires_at: T0 + UNTIL_LOCK_MAX_MS, names: ['DB_URL'] })
    const h3 = await harness(world, { helper: true, mode: 'approve:once' })
    expect(expectType(await h3.core.handle(run({ grant: { type: 'minutes', minutes: 60 } })), 'run').grant).toBeUndefined()
  })

  it('an AI agent: the panel names it and offers no duration; a duration answered anyway creates nothing', async () => {
    const h = await harness(world, { helper: true, mode: 'approve:minutes:60' })
    const r = expectType(await h.core.handle(run({}, callerFor('claude'))), 'run')
    expect(r).toMatchObject({ outcome: 'prompt', agent: 'claude (4242)' })
    expect(r.grant).toBeUndefined()
    expect(h.core.grantCount).toBe(0)
    expect(await lastPanel<ApprovalPanel>(h)).toMatchObject({ verified: true, agent: 'claude (4242)', chain: CLAUDE_CHAIN, durations: [] })
    expectType(await h.core.handle(run({}, callerFor('marker'))), 'run')
    expect(await lastPanel<ApprovalPanel>(h)).toMatchObject({ verified: true, agent: 'an AI agent (CURSOR_AGENT=1)', durations: [] })
  })

  it('an unverified process: no chain, why, no duration (fail closed); the window host is a verified requester', async () => {
    const h = await harness(world, { helper: true, mode: 'approve:minutes:60' })
    expectType(await h.core.handle(run({}, callerFor('helper_failed'))), 'run')
    const p = await lastPanel<ApprovalPanel>(h)
    expect(p).toMatchObject({ verified: false, chain: [], agent: null, durations: [], whyUnverified: 'the native helper could not read the calling process' })
    expect(h.core.grantCount).toBe(0)
    const w = expectType(await h.core.handle(rq('update_entry', { project: { id: world.ids.api }, env: 'staging', name: 'DB_URL', notes: 'n' }, callerFor('window'))), 'project')
    expect(w.grant).toMatchObject({ kind: 'write', requester: 'Load Secrets' })
    expect(await lastPanel<ApprovalPanel>(h)).toMatchObject({
      op: 'update_entry', title: 'Edit DB_URL', command: 'Load Secrets window', cwd: '/', verified: true, agent: null,
      chain: [{ name: 'Load Secrets', pid: 7001, agent: false, root: false }], durations: ALL_DURATIONS, detail: 'DB_URL: changes its notes',
    })
  })

  it('titles and reasons of every kind of request (§12.3); reveals, exports and admin ops offer no duration', async () => {
    const h = await harness(world, { helper: true, mode: 'approve' })
    const cases: [Parameters<AgentCoreHandle>[0], string, string, string[]][] = [
      [rq('get', { name: 'DB_URL', purpose: 'reveal' }, human()), 'Reveal DB_URL', 'reveal DB_URL from api [staging]', []],
      [rq('get', { name: 'DB_URL', purpose: 'copy' }, human()), 'Copy DB_URL', 'copy DB_URL from api [staging]', []],
      [rq('export', {}, human()), 'Export 3 secrets', 'export 3 secrets from api [staging]', []],
      [rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE) }, human()), 'Add NEW_KEY', 'change secrets in api [staging]', ALL_DURATIONS],
      [rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.EDIT_VALUE), replace: true }, human()), 'Edit NEW_KEY', 'change secrets in api [staging]', ALL_DURATIONS],
      [rq('import', { entries: [{ name: 'I1', value: b64(WRITTEN.IMPORT_VALUE) }, { name: 'I2', value: b64(WRITTEN.IMPORT_VALUE) }] }, human()), 'Import 2 secrets', 'change secrets in api [staging]', ALL_DURATIONS],
      [rq('rename', { from: 'I1', to: 'I3' }, human()), 'Rename I1 to I3', 'change secrets in api [staging]', ALL_DURATIONS],
      [rq('remove', { name: 'I3' }, human()), 'Remove I3', 'change secrets in api [staging]', ALL_DURATIONS],
      [rq('env_add', { name: 'qa' }, human()), 'Change api', 'change api', []],
      [rq('copy_value', { name: 'OTHER_TOKEN', project: { name: 'other' }, from: 'prod', to: 'prod', toProject: { name: 'scratch' } }, human()), 'Change scratch', 'change scratch', []],
      [rq('settings_update', { settings: { agent_idle_minutes: 45 } }, human()), 'Change load-secrets settings', 'change load-secrets settings', []],
    ]
    for (const [req, title, reason, durations] of cases) {
      const r = await h.core.handle(req)
      expect(r.type, JSON.stringify(r)).not.toBe('error')
      const a = (await agrees(h)).at(-1)!
      expect(a.request!.panel).toMatchObject({ title, durations })
      expect(a.request!.reason).toBe(reason)
    }
  })

  it('denials: request denied / authentication cancelled / no answer, audited denied with why; a timeout at a terminal falls back to the passphrase', async () => {
    const h = await harness(world, { helper: true, mode: 'deny:user' })
    expect(expectError(await h.core.handle(run()), 'denied', 'request denied')).not.toHaveProperty('cancelled')
    expect(exitCodeFor('denied')).toBe(4)
    await mode(h, 'deny:cancelled')
    expect(expectError(await h.core.handle(run()), 'denied', 'authentication cancelled')).toHaveProperty('cancelled', true)
    await mode(h, 'deny:timeout')
    expect(expectError(await h.core.handle(run({}, human({ tty: false }))), 'denied', 'no answer within 60 s')).not.toHaveProperty('cancelled')
    expect(expectType(await h.core.handle(run()), 'needs_unlock').canGrant).toBe(true)
    expect(h.audits.map(a => [a.outcome, a.detail])).toEqual([['denied', 'user'], ['denied', 'cancelled'], ['denied', 'timeout']])
    expect(h.core.grantCount).toBe(0)
  })

  it('a helper error, an untrusted launcher, a crash or a key that opens nothing: needs_unlock (the passphrase), never an approval', async () => {
    for (const m of ['error:auth_failed', 'untrusted_launcher', 'crash', 'raw:{"type":"shared","shared_secret":"AAAA","decision":{"kind":"approval","choice":{"type":"once"}}}']) {
      const h = await harness(world, { helper: true, mode: m })
      const nu = expectType(await h.core.handle(run()), 'needs_unlock')
      expect(nu).toMatchObject({ reason: 'run', canGrant: true, verified: true })
      expect(h.audits).toEqual([])
    }
  })

  it('no panel over SSH, without the Secure Enclave key, or for a request that waited too long in the queue', async () => {
    const h = await harness(world, { helper: true })
    expectType(await h.core.handle(run({}, human({ gui: false }))), 'needs_unlock')
    expect(await helperCalls(h)).toEqual([])
    const p = await harness(plain, { helper: true })
    expectType(await p.core.handle(run()), 'needs_unlock')
    expect(await agrees(p)).toEqual([])
    const q = await harness(world, { helper: true, agent: { queuedPanelLimitMs: -1 } })
    expectType(await q.core.handle(run()), 'needs_unlock')
    expect(await agrees(q)).toEqual([])
  })

  it('until lock is offered only while the lock watch is ready; an until-lock answered anyway grants nothing', async () => {
    const h = await harness(world, { helper: true, mode: 'approve:until-lock', extraEnv: { FAKE_HELPER_OVERRIDES: JSON.stringify({ watch: 'hang' }) }, agent: { watchReadyMs: 100 } })
    const r = expectType(await h.core.handle(run()), 'run')
    expect(r.grant).toBeUndefined()
    expect((await lastPanel<ApprovalPanel>(h)).durations).toEqual(['once', 'minutes:15', 'minutes:60', 'minutes:240', 'custom'])
  })

  it('a client that goes away while the panel is up: the panel is killed, nothing unlocked or granted, audited client_gone', async () => {
    const h = await harness(world, { helper: true, mode: 'approve:minutes:60', extraEnv: { FAKE_HELPER_DELAY_MS: '3000' } })
    const ac = new AbortController()
    const pending = h.core.handle(run(), { signal: ac.signal })
    for (let i = 0; i < 200 && (await agrees(h)).length === 0; i++) await new Promise(r => setTimeout(r, 20))
    ac.abort()
    expectError(await pending, 'denied', 'the client went away')
    expect(h.core.grantCount).toBe(0)
    expect(h.audits.map(a => [a.op, a.outcome, a.detail])).toEqual([['run', 'denied', 'client_gone']])
    for (let i = 0; i < 100 && !(await helperCalls(h)).some(c => c.sub === 'se-agree-terminated'); i++) await new Promise(r => setTimeout(r, 20))
    expect((await helperCalls(h)).some(c => c.sub === 'se-agree-terminated')).toBe(true)
  })

  it('migrate apply on a format-1 vault with a Secure Enclave protector goes through the panel ("Migrate the vault")', async () => {
    const f = JSON.parse(await fs.readFile(new URL('./fixtures/v1/edge.json', import.meta.url), 'utf8')) as { passphrase: string; vault: unknown; plaintexts: Record<string, Record<string, string>> }
    sensitive(f.passphrase)
    for (const vals of Object.values(f.plaintexts)) for (const v of Object.values(vals)) sensitive(v)
    const h = await harness(null, { helper: true, mode: 'approve' })
    await fs.writeFile(pathsFor(h.home).vault, JSON.stringify(f.vault))
    const plan = expectType(await h.core.handle(rq('migrate', { dryRun: true }, human())), 'migration').plan
    const done = expectType(await h.core.handle(rq('migrate', { dryRun: false, planDigest: plan.digest }, human())), 'migration')
    expect(done.applied).toBe(true)
    const a = (await agrees(h)).at(-1)!
    expect(a.request!.reason).toBe('migrate the vault')
    expect(a.request!.panel).toMatchObject({ op: 'migrate', title: 'Migrate the vault', project: null, env: null, durations: [], detail: `converts ${plan.counts.values} values into ${plan.counts.projects} projects (vault format 2)` })
  })
})

type AgentCoreHandle = (req: Parameters<Harness['core']['handle']>[0]) => unknown

// ---------------------------------------------------------------------------

describe('token issuing (§9.5 "Issuing")', () => {
  const ask = (fields: Partial<Parameters<typeof rq<'token_request'>>[1]> = {}, kind: Parameters<typeof callerFor>[0] = 'claude', over = {}) =>
    rq('token_request', { env: 'staging', names: ['DB_URL', 'API_KEY'], duration: { type: 'minutes', minutes: 60 }, ...fields }, callerFor(kind, { command: [], ...over }))

  it('claude: the token panel (chain, root, its path, the label as a claim, the five durations preselected), then the token', async () => {
    const h = await harness(world, { helper: true, mode: 'token' })
    const r = expectType(await h.core.handle(ask({ label: 'claude: fix the failing tests' })), 'token')
    sensitive(r.token)
    expect(r.token).toMatch(TOKEN_RE)
    const a = (await agrees(h)).at(-1)!
    expect(a.request!.reason).toBe('allow a token for 2 secrets from api [staging]')
    expect(a.request!.panel).toEqual({
      kind: 'token', project: 'api', env: 'staging', names: ['DB_URL', 'API_KEY'], cwd: '/work/api', chain: CLAUDE_CHAIN,
      root: { name: 'claude', pid: 4242, agent: true, root: true }, rootPath: '/Users/me/.local/share/claude/versions/2.1.319',
      agent: 'claude (4242)', label: 'claude: fix the failing tests',
      durations: ['minutes:15', 'minutes:60', 'minutes:240', 'session', 'custom'], preselect: 'minutes:60', maxMinutes: 43_200,
    })
    expect(r.view).toEqual({
      id: r.view.id, project: { id: world.ids.api, name: 'api' }, env: 'staging', names: ['DB_URL', 'API_KEY'], requested: ['DB_URL', 'API_KEY'],
      label: 'claude: fix the failing tests', root: { pid: 4242, name: 'claude', path: '/Users/me/.local/share/claude/versions/2.1.319' },
      agent: 'claude (4242)', until: 'time', created_at: T0, expires_at: T0 + 3_600_000,
    })
    expect(h.audits.at(-1)).toMatchObject({ op: 'token_request', outcome: 'prompt', token_id: r.view.id, names: ['DB_URL', 'API_KEY'], detail: 'requested DB_URL,API_KEY; 1 hour', agent: 'claude (4242)' })
    const st = expectType(await h.core.handle({ type: 'status', v: V }), 'status')
    expect(st.unlocked).toBe(true)
    expect(st.tokens.map(t => t.id)).toEqual([r.view.id])
    expect(h.exits.active()).toEqual([{ pid: 4242, uniqueid: 4242 * 1000 + 7, start: expect.any(Number) as number }])
    expect(JSON.stringify(await fs.readFile(pathsFor(h.home).agentLog, 'utf8'))).not.toContain(r.token)
  })

  it('review-v2 F3: in a fresh agent, a token for a user-added agent binds to that agent, not to its per-command shell', async () => {
    const h = await harness(world, { helper: true, mode: 'token' })
    await h.core.handle(rq('settings_update', { settings: { agent_executables: [...DEFAULT_SETTINGS.agent_executables, 'iTerm2'] }, auth: { passphrase: PW } }, human()))
    await h.core.close()
    const core = await createAgentCore({
      home: h.home, now: () => T0, scrypt: SCRYPT_TEST, helper: FAKE_HELPER,
      helperOptions: { extraEnv: { FAKE_HELPER_MODE_FILE: h.modeFile, FAKE_HELPER_LOG: h.helperLog } },
      peerIdentity: new FakePeerProvider() as never, exitWatcher: h.exits,
    })
    try {
      const r = expectType(await core.handle(ask({ duration: { type: 'session' } }, 'human')), 'token')
      sensitive(r.token)
      expect(await lastPanel<TokenPanel>(h)).toMatchObject({ agent: 'iTerm2 (5000)', root: { name: 'iTerm2', pid: 5000, agent: true, root: true } })
      expect(r.view).toMatchObject({ agent: 'iTerm2 (5000)', root: { pid: 5000, name: 'iTerm2' }, until: 'session' })
    } finally {
      await core.close()
    }
  })

  it('review-v2 F3: a root that changes once the approval verified the file issues nothing; the retry binds with the verified lists', async () => {
    const h = await harness(world, { helper: true, mode: 'token' })
    // The user took claude off the agent list (every rule naming it).
    const without = DEFAULT_SETTINGS.agent_executables.filter(x => !x.startsWith('claude'))
    await h.core.handle(rq('settings_update', { settings: { agent_executables: without, agent_env_markers: [] }, auth: { passphrase: PW } }, human()))
    await h.core.close()
    const core = await createAgentCore({
      home: h.home, now: () => T0, scrypt: SCRYPT_TEST, helper: FAKE_HELPER,
      helperOptions: { extraEnv: { FAKE_HELPER_MODE_FILE: h.modeFile, FAKE_HELPER_LOG: h.helperLog } },
      peerIdentity: new FakePeerProvider() as never, exitWatcher: h.exits,
    })
    try {
      // Before the approval the defaults still count (a union only detects more): the panel shows claude as the root.
      const first = await core.handle(ask())
      expect(await lastPanel<TokenPanel>(h)).toMatchObject({ root: { name: 'claude', pid: 4242 } })
      expectError(first, 'invalid_request', 'the agent lists in the vault file give this request another session root than the panel showed (claude (4242) → zsh (6101)); no token was issued')
      expect(core.tokenCount).toBe(0)
      // The file is verified now: the retry's panel shows the verified root, and that is the token's.
      const r = expectType(await core.handle(ask()), 'token')
      sensitive(r.token)
      expect(await lastPanel<TokenPanel>(h)).toMatchObject({ agent: null, root: { name: 'zsh', pid: 6101 } })
      expect(r.view.root.pid).toBe(6101)
    } finally {
      await core.close()
    }
  })

  it('the user unticks a name and picks "until this session exits"; a person gets a token bound to their shell', async () => {
    const h = await harness(world, { helper: true, mode: 'token:DB_URL:session' })
    const r = expectType(await h.core.handle(ask({ duration: { type: 'minutes', minutes: 90 } })), 'token')
    sensitive(r.token)
    expect(r.view).toMatchObject({ names: ['DB_URL'], requested: ['DB_URL', 'API_KEY'], until: 'session', expires_at: null })
    expect(await lastPanel<TokenPanel>(h)).toMatchObject({ preselect: 'custom', customMinutes: 90 })
    expect(h.audits.at(-1)).toMatchObject({ names: ['DB_URL'], detail: 'requested DB_URL,API_KEY; until claude (4242) exits' })
    await mode(h, 'token')
    const p = expectType(await h.core.handle(ask({ duration: { type: 'session' } }, 'human')), 'token')
    sensitive(p.token)
    expect(await lastPanel<TokenPanel>(h)).toMatchObject({ agent: null, root: { name: 'zsh', pid: 5100, agent: false, root: true }, rootPath: '/bin/zsh', chain: HUMAN_CHAIN, preselect: 'session' })
    expect(p.view).toMatchObject({ agent: null, root: { pid: 5100, name: 'zsh', path: '/bin/zsh' }, until: 'session' })
    await mode(h, 'token')
    const d30 = expectType(await h.core.handle(ask({ duration: { type: 'minutes', minutes: 43_200 } }, 'claudeNpm')), 'token')
    sensitive(d30.token)
    expect(d30.view).toMatchObject({ until: 'time', expires_at: T0 + 43_200 * 60_000, agent: 'claude (4343)', root: { pid: 4343, name: 'claude' } })
    expect(h.audits.at(-1)!.detail).toBe('requested DB_URL,API_KEY; 30 days')
  })

  it('validation first, with the pinned errors and exit codes', async () => {
    const h = await harness(world, { helper: true, mode: 'token' })
    const e1 = expectError(await h.core.handle(ask({ names: [] })), 'invalid_request', 'name the secrets the command needs: --only A,B')
    expect(exitCodeFor(e1.code)).toBe(2)
    const e2 = expectError(await h.core.handle(ask({ names: ['DB_URL', 'NOPE'] })), 'not_found', 'no entry named NOPE in api [staging]')
    expect(e2.hints).toEqual(['secrets ls --project api'])
    expectError(await h.core.handle(ask({ names: ['STRIPE_KEY'], env: 'prod' })), 'not_found', 'no entry named STRIPE_KEY in api [prod]')
    expectError(await h.core.handle(ask({ env: 'qa' })), 'unknown_env')
    expectError(await h.core.handle(ask({ duration: { type: 'minutes', minutes: 0 } })), 'invalid_request')
    expectError(await h.core.handle(ask({ duration: { type: 'minutes', minutes: 43_201 } })), 'invalid_request')
    expectError(await h.core.handle(ask({ label: 'x'.repeat(65) })), 'invalid_request')
    expectError(await h.core.handle(ask({ label: 'bad\nlabel' })), 'invalid_request')
    expect(await agrees(h)).toEqual([])
  })

  it('the requester must be verified, have a session root, be at this Mac, and the vault must have the Secure Enclave key', async () => {
    const h = await harness(world, { helper: true, mode: 'token' })
    const un = expectError(await h.core.handle(ask({}, 'pid_reused')), 'no_auth_method',
      'agent tokens need the kernel-verified identity of the requesting process: the calling process changed while it was being read')
    expect(un.hints).toEqual(['secrets doctor'])
    expect(exitCodeFor(un.code)).toBe(5)
    const mk = expectError(await h.core.handle(ask({}, 'marker')), 'no_auth_method',
      'this command runs under an AI agent (marker CURSOR_AGENT=1) that has no process of its own in the chain, so a token cannot be bound to its session\n'
      + 'add the agent\'s executable to the agent list, or run without a token: each secrets run then asks for approval')
    expect(mk.hints).toEqual(['secrets doctor  # shows the chain and the agent list'])
    expectError(await h.core.handle(ask({ project: { id: world.ids.api } }, 'window')), 'invalid_request', 'secrets request must run inside a session (its parent is launchd)')
    expectError(await h.core.handle(ask({}, 'claude', { gui: false })), 'no_gui', 'the token panel needs this Mac\'s screen (this request comes over SSH)')
    expect(await agrees(h)).toEqual([])
    const p = await harness(plain, { helper: true, mode: 'token' })
    const se = expectError(await p.core.handle(ask()), 'no_auth_method',
      'agent tokens are approved at this Mac with the Secure Enclave key (Touch ID, or the login password on a Mac without Touch ID): this vault has no Secure Enclave key enrolled')
    expect(se.hints).toEqual(['secrets enroll-touch-id  # works with the login password on a Mac without Touch ID', 'secrets doctor'])
    // No helper: never a passphrase, even when one is offered.
    const n = await harness(world)
    expectError(await n.core.handle(ask({ auth: { passphrase: PW } })), 'no_auth_method',
      'agent tokens are approved at this Mac with the Secure Enclave key (Touch ID, or the login password on a Mac without Touch ID): helper not installed')
    const q = await harness(world, { helper: true, mode: 'token', agent: { queuedPanelLimitMs: -1 } })
    expectError(await q.core.handle(ask()), 'no_auth_method', 'the request waited too long behind another approval; run it again')
  })

  it('panel outcomes: denied (exit 4), a helper error or an untrusted launcher (exit 5, never a passphrase), a malformed decision (nothing issued)', async () => {
    const h = await harness(world, { helper: true, mode: 'deny:user' })
    expectError(await h.core.handle(ask()), 'denied', 'request denied')
    expect(h.audits.at(-1)).toMatchObject({ op: 'token_request', outcome: 'denied', detail: 'user' })
    await mode(h, 'untrusted_launcher')
    expectError(await h.core.handle(ask()), 'no_auth_method', 'the token panel failed (untrusted_launcher)')
    await mode(h, 'error:se_unavailable')
    expectError(await h.core.handle(ask()), 'no_auth_method', 'the token panel failed (se_unavailable)')
    await mode(h, 'token:STRIPE_KEY:60')
    expectError(await h.core.handle(ask()), 'internal', 'malformed panel decision')
    await mode(h, 'token::60')
    expectError(await h.core.handle(ask()), 'internal', 'malformed panel decision')
    expect(h.core.tokenCount).toBe(0)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
  })
})

// ---------------------------------------------------------------------------

describe('token use (§9.5 "Using"): every error with its exact message and exit code; never a prompt', () => {
  const HINTS = ['secrets request --env staging --only DB_URL,API_KEY  # ask for a new token', 'env -u SECRETS_TOKEN secrets run --env staging -- npm test  # approve this run once instead']
  const tok = (token: string, fields: Parameters<typeof rq<'run'>>[1] = {}, kind: Parameters<typeof callerFor>[0] = 'claude') => rq('run', { token, ...fields }, callerFor(kind))

  it('a valid token: the project, environment and names come from it, from any directory; outcome token, audited with its id', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude')
    const r = expectType(await h.core.handle(tok(token, {}, 'claude')), 'run')
    expect(r).toMatchObject({ outcome: 'token', project: { name: 'api' }, env: 'staging', agent: 'claude (4242)', missing: [] })
    expect(r.token?.expires_at).toBe(T0 + 3_600_000)
    expect(Object.fromEntries(r.values.map(v => [v.name, unb64(v.value)]))).toEqual({ API_KEY: VALUES.api.staging.API_KEY, DB_URL: VALUES.api.staging.DB_URL })
    expect(h.audits.at(-1)).toMatchObject({ op: 'run', outcome: 'token', token_id: r.token!.id, agent: 'claude (4242)', names: ['API_KEY', 'DB_URL'] })
    const elsewhere = expectType(await h.core.handle(rq('run', { token, only: ['DB_URL'] }, callerFor('claude', { cwd: '/tmp', repo: null }))), 'run')
    expect(elsewhere.values.map(v => v.name)).toEqual(['DB_URL'])
    // auth on a run with a token is ignored: the token is the only path.
    expect(expectType(await h.core.handle(tok(token, { auth: { passphrase: WRONG_PW } })), 'run').outcome).toBe('token')
  })

  it('1. not a token: "SECRETS_TOKEN is not a load-secrets token" (7)', async () => {
    const h = await harness(world)
    const e = expectError(await h.core.handle(tok('lst_short', { env: 'staging', only: ['DB_URL', 'API_KEY'] })), 'token_invalid', 'SECRETS_TOKEN is not a load-secrets token')
    expect(e.hints).toEqual(HINTS)
    expect(exitCodeFor(e.code)).toBe(7)
  })

  it('2. unknown: "…is not known to this agent (it was never issued here, or the agent restarted since)" (7)', async () => {
    const h = await harness(world)
    const e = expectError(await h.core.handle(tok(`lst_${'A'.repeat(43)}`)), 'token_invalid', 'SECRETS_TOKEN is not known to this agent (it was never issued here, or the agent restarted since)')
    expect(e.hints).toEqual(['secrets request --env ENV --only NAMES  # ask for a new token', 'env -u SECRETS_TOKEN secrets run -- npm test  # approve this run once instead'])
    expect(exitCodeFor(e.code)).toBe(7)
  })

  it('3. expired: "SECRETS_TOKEN expired at HH:MM", or "at MMM D HH:MM" when not today (7)', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude', { minutes: 15 })
    h.clock.now = T0 + 15 * 60_000
    const at = new Date(T0 + 15 * 60_000)
    const hhmm = `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`
    const e = expectError(await h.core.handle(tok(token)), 'token_invalid', `SECRETS_TOKEN expired at ${hhmm}`)
    expect(e.hints).toEqual(HINTS)
    expect(exitCodeFor(e.code)).toBe(7)
    h.clock.now = T0 + 3 * 24 * 3_600_000
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
    expectError(await h.core.handle(tok(token)), 'token_invalid', `SECRETS_TOKEN expired at ${months[at.getMonth()]} ${at.getDate()} ${hhmm}`)
    expect(h.core.tokenCount).toBe(0)
  })

  it('4. revoked (grant_revoke by its id): "SECRETS_TOKEN was revoked" (7)', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude')
    const id = expectType(await h.core.handle(rq('grants_list', {}, human())), 'grants').tokens[0]!.id
    expect(expectType(await h.core.handle(rq('grant_revoke', { id }, human())), 'revoked').count).toBe(1)
    const e = expectError(await h.core.handle(tok(token)), 'token_invalid', 'SECRETS_TOKEN was revoked')
    expect(exitCodeFor(e.code)).toBe(7)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
  })

  it('5. locked (secrets lock): "SECRETS_TOKEN ended when the vault locked" (7)', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude')
    expect(expectType(await h.core.handle(rq('lock', {}, human())), 'revoked').count).toBe(1)
    expect(exitCodeFor(expectError(await h.core.handle(tok(token)), 'token_invalid', 'SECRETS_TOKEN ended when the vault locked').code)).toBe(7)
  })

  it('6. its session root exited: "SECRETS_TOKEN ended when its session (claude 4242) exited" (7), audited token_end', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude', { minutes: 'session' })
    expect(h.exits.exit(4242)).toBe(1)
    for (let i = 0; i < 100 && h.core.tokenCount > 0; i++) await new Promise(r => setTimeout(r, 10))
    const e = expectError(await h.core.handle(tok(token)), 'token_invalid', 'SECRETS_TOKEN ended when its session (claude 4242) exited')
    expect(exitCodeFor(e.code)).toBe(7)
    const end = h.audits.find(a => a.op === 'token_end')
    expect(end).toMatchObject({ op: 'token_end', outcome: 'none', detail: 'session_ended', project: 'api', env: 'staging', names: ['DB_URL', 'API_KEY'] })
    expect(end?.token_id).toBeDefined()
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
  })

  it('7. its environment or project changed: "SECRETS_TOKEN ended when its environment or project changed" (7)', async () => {
    for (const change of [
      rq('env_rename', { from: 'staging', to: 'stage', auth: { passphrase: PW } }, human()),
      rq('env_remove', { name: 'staging', deleteEntries: true, auth: { passphrase: PW } }, human()),
      rq('project_remove', { project: { name: 'api' }, deleteEntries: true, auth: { passphrase: PW } }, human()),
    ]) {
      const h = await harness(world, { helper: true })
      const token = await makeToken(h, 'claude')
      await mode(h, 'error:internal')   // a panel for the change would fail: the passphrase approves it
      expect((await h.core.handle(change)).type).not.toBe('error')
      expectError(await h.core.handle(tok(token)), 'token_invalid', 'SECRETS_TOKEN ended when its environment or project changed')
    }
  })

  it('8. an unverified presenter: "cannot check which process presented SECRETS_TOKEN: WHY" (7), with secrets doctor', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude')
    const e = expectError(await h.core.handle(tok(token, {}, 'helper_failed')), 'token_invalid', 'cannot check which process presented SECRETS_TOKEN: the native helper could not read the calling process')
    expect(e.hints).toEqual([...HINTS, 'secrets doctor'])
    expect(exitCodeFor(e.code)).toBe(7)
  })

  it('9. another session: "SECRETS_TOKEN belongs to another session (claude 4242); this process does not descend from it" (7)', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude')
    for (const kind of ['human', 'claudeNpm', 'marker', 'window', 'worktree'] as const) {
      const fields = kind === 'window' ? { project: { id: world.ids.api } } : {}
      const e = expectError(await h.core.handle(tok(token, fields, kind)), 'token_invalid', 'SECRETS_TOKEN belongs to another session (claude 4242); this process does not descend from it')
      expect(exitCodeFor(e.code)).toBe(7)
    }
    // Without exit notifications (no helper watch, no watcher), the message says the session may have ended.
    const home = await homeWith(world)
    const peer = new FakePeerProvider()
    const core = await createAgentCore({ home, now: () => T0, scrypt: SCRYPT_TEST, helper: FAKE_HELPER, helperOptions: { extraEnv: { FAKE_HELPER_MODE: 'token' } }, peerIdentity: peer as never, exitWatcher: null })
    try {
      const t = expectType(await core.handle(rq('token_request', { env: 'staging', names: ['DB_URL'], duration: { type: 'minutes', minutes: 5 } }, callerFor('claude', { command: [] }))), 'token')
      sensitive(t.token)
      expectError(await core.handle(tok(t.token, {}, 'human')), 'token_invalid', 'SECRETS_TOKEN belongs to another session (claude 4242); this process does not descend from it, or that session has ended')
    } finally {
      await core.close()
    }
  })

  it('10. a valid token that does not cover the run: token_mismatch saying what it covers (8)', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude')
    const names = expectError(await h.core.handle(tok(token, { only: ['STRIPE_KEY'] })), 'token_mismatch',
      'SECRETS_TOKEN covers api [staging]: DB_URL, API_KEY\nthis run needs api [staging]: STRIPE_KEY (not covered: STRIPE_KEY)')
    expect(names.hints).toEqual(['secrets request --env staging --only STRIPE_KEY  # ask for a new token', 'env -u SECRETS_TOKEN secrets run --env staging -- npm test  # approve this run once instead'])
    expect(exitCodeFor(names.code)).toBe(8)
    expectError(await h.core.handle(tok(token, { env: 'prod' })), 'token_mismatch',
      'SECRETS_TOKEN covers api [staging]: DB_URL, API_KEY\nthis run needs api [prod]: API_KEY, DB_URL (not covered: API_KEY, DB_URL)')
    // The environment still defaults to the token's: another project needs --env as well (normal run validation).
    expectError(await h.core.handle(tok(token, { project: { name: 'other' }, only: ['OTHER_TOKEN'] })), 'unknown_env', '"staging" doesn\'t exist in other yet\nenvironments: prod')
    const proj = expectError(await h.core.handle(tok(token, { project: { name: 'other' }, env: 'prod', only: ['OTHER_TOKEN'] })), 'token_mismatch',
      'SECRETS_TOKEN covers api [staging]: DB_URL, API_KEY\nthis run needs other [prod]: OTHER_TOKEN (not covered: OTHER_TOKEN)')
    expect(proj.hints).toEqual(['secrets request --env prod --only OTHER_TOKEN --project other  # ask for a new token', 'env -u SECRETS_TOKEN secrets run --env prod --project other -- npm test  # approve this run once instead'])
  })

  it('tokens match by entry id: a value moved under a token\'s name is not covered; the --strict check comes first', async () => {
    const h = await harness(world, { helper: true })
    const token = await makeToken(h, 'claude', { names: ['DB_URL'] })
    await mode(h, 'error:internal')
    await h.core.handle(rq('remove', { name: 'DB_URL', env: 'staging', auth: { passphrase: PW } }, human()))
    const none = expectType(await h.core.handle(tok(token)), 'run')        // DB_URL is no longer in staging: nothing to inject
    expect(none).toMatchObject({ outcome: 'none', values: [], missing: [{ name: 'DB_URL', has: ['prod', 'dev'] }] })
    expectError(await h.core.handle(tok(token, { strict: true })), 'missing')
    await h.core.handle(rq('rename', { from: 'API_KEY', to: 'DB_URL', env: 'staging', auth: { passphrase: PW } }, human()))
    expectError(await h.core.handle(tok(token)), 'token_mismatch', 'SECRETS_TOKEN covers api [staging]: DB_URL\nthis run needs api [staging]: DB_URL (not covered: DB_URL)')
  })

  it('no silent fallback: a bad token never gets needs_unlock or a panel, not even with a covering grant or a passphrase', async () => {
    const h = await harness(world, { helper: true, mode: 'approve' })
    await makeRunGrant(h.core)
    const n = (await agrees(h)).length
    for (const f of [{}, { auth: { passphrase: PW } }]) {
      expectError(await h.core.handle(rq('run', { token: `lst_${'B'.repeat(43)}`, ...f }, human())), 'token_invalid')
    }
    expect((await agrees(h)).length).toBe(n)
  })

  it('a token covers run only: get, export and writes by its holder still need a fresh approval', async () => {
    const h = await harness(world, { helper: true })
    await makeToken(h, 'claude')
    const c = callerFor('claude', { gui: false })
    for (const r of [rq('get', { name: 'DB_URL', purpose: 'reveal' }, c), rq('export', {}, c), rq('set', { name: 'X', value: b64('v'), env: 'staging' }, c), rq('run', {}, c)]) {
      expect(expectType(await h.core.handle(r), 'needs_unlock')).toMatchObject({ canGrant: false, agent: 'claude (4242)' })
    }
  })
})

// ---------------------------------------------------------------------------

describe('session roots and lock events through the helper\'s watch (§8.2, §9.6)', () => {
  async function waitFor(cond: () => Promise<boolean> | boolean, what: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (await cond()) return
      await new Promise(r => setTimeout(r, 20))
    }
    throw new Error(`timed out waiting for ${what}`)
  }

  it('the token\'s root is watched with watch_pid; its proc_exit ends the token (session_ended) and K is zeroed', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-exit-'))
    const exitFile = path.join(scratch, 'exits')
    await fs.writeFile(exitFile, '')
    try {
      const h = await harness(world, { helper: true, helperExits: true, extraEnv: { FAKE_HELPER_EXIT_FILE: exitFile } })
      const token = await makeToken(h, 'claude', { minutes: 'session' })
      await waitFor(async () => (await helperCalls(h)).some(c => c.sub === 'watch_pid'), 'watch_pid')
      expect(expectType(await h.core.handle(rq('run', { token }, callerFor('claude'))), 'run').outcome).toBe('token')
      await fs.appendFile(exitFile, '4242\n')
      await waitFor(() => h.core.tokenCount === 0, 'proc_exit')
      expectError(await h.core.handle(rq('run', { token }, callerFor('claude'))), 'token_invalid', 'SECRETS_TOKEN ended when its session (claude 4242) exited')
      expect(h.audits.some(a => a.op === 'token_end' && a.detail === 'session_ended')).toBe(true)
      expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status')).toMatchObject({ unlocked: false, tokens: [] })
    } finally {
      await fs.rm(scratch, { recursive: true, force: true })
    }
  })

  it('screen_locked and session_resigned end every grant and token; will_sleep only with lock_on_sleep; unlock events change nothing', async () => {
    const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-ev-'))
    const events = path.join(scratch, 'events')
    await fs.writeFile(events, '')
    try {
      for (const ev of ['screen_locked', 'session_resigned', 'will_sleep']) {
        const h = await harness(world, { helper: true, extraEnv: { FAKE_HELPER_EVENTS: events } })
        const token = await makeToken(h, 'claude', { minutes: 'session' })
        await mode(h, 'approve:minutes:60')
        await h.core.handle(run())
        expect(h.core.grantCount).toBe(1)
        await waitFor(async () => expectType(await h.core.handle({ type: 'status', v: V }), 'status').watch === 'ready', 'the watch')
        await fs.appendFile(events, 'screen_unlocked\ndid_wake\n')
        await new Promise(r => setTimeout(r, 150))
        expect(h.core.tokenCount + h.core.grantCount).toBe(2)
        await fs.appendFile(events, `${ev}\n`)
        await waitFor(() => h.core.tokenCount + h.core.grantCount === 0, ev)
        expectError(await h.core.handle(rq('run', { token }, callerFor('claude'))), 'token_invalid', 'SECRETS_TOKEN ended when the vault locked')
        expect(h.audits.filter(a => a.op === 'lock').map(a => a.detail)).toEqual([ev])
        await cleanup()
        await fs.writeFile(events, '')
      }
      const h = await harness(world, { helper: true, extraEnv: { FAKE_HELPER_EVENTS: events } })
      await h.core.handle(rq('settings_update', { settings: { lock_on_sleep: false }, auth: { passphrase: PW } }, human({ gui: false })))
      await makeToken(h, 'claude')
      await waitFor(async () => expectType(await h.core.handle({ type: 'status', v: V }), 'status').watch === 'ready', 'the watch')
      await fs.appendFile(events, 'will_sleep\n')
      await new Promise(r => setTimeout(r, 200))
      expect(h.core.tokenCount).toBe(1)
      await fs.appendFile(events, 'screen_locked\n')
      await waitFor(() => h.core.tokenCount === 0, 'screen_locked')
    } finally {
      await fs.rm(scratch, { recursive: true, force: true })
    }
  })
})
