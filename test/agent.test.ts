/**
 * The agent core and socket server (ARCHITECTURE §4, §8-§11) without the native helper unless stated: identity capture
 * (exactly for IDENTIFIED_REQUESTS and `status` with `whoami`, before the mutex wait, never for `list`), the request
 * handling of §10 with its pinned messages, auto-creation (§5.3), grants by entry id, vault key lifetime and idle exit
 * (§9.6, with fake timers), describe_dir, get with deliver 'clipboard', settings_update and the agent lists,
 * tampering and rollback, the socket server's lifecycle. Every home is checked after each test: no
 * value, passphrase or token string in the agent log, the audit or the fake helper's log.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest'
import fs from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentClient } from '../src/agent/client.js'
import { createAgentCore, startAgent } from '../src/agent/server.js'
import type { AgentHandle } from '../src/agent/server.js'
import { readAudit } from '../src/agent/audit.js'
import { pageError } from '../src/app/main/validate.js'
import { pathsFor } from '../src/paths.js'
import { detectRepo } from '../src/repo.js'
import { SCRYPT_TEST, computeMac, deriveSubkeys, zero } from '../src/crypto/index.js'
import type { Request, Response } from '../src/protocol.js'
import { IDENTIFIED_REQUESTS } from '../src/protocol.js'
import type { VaultFile } from '../src/types.js'
import { DEFAULT_SETTINGS, exitCodeFor } from '../src/types.js'
import { Vault } from '../src/vault/index.js'
import {
  IDENTITY, PW, REPO_API, REPO_NEW, RULE_GLOBAL, RULE_API, SENSITIVE, T0, V, VALUES, WRITTEN,
  WRONG_PW, assertNoLeaks, b64, buildWorld, callerFor, cleanup, expectError, expectType, harness, homeWith, human,
  inNewRepo, makeRunGrant, makeToken, makeWriteGrant, rq, sensitive, unb64,
} from './helpers/authz.js'
import type { World } from './helpers/authz.js'
import { FakePeerProvider, unverified } from './fixtures/fake-peer.js'

let world: World
let worldDir: string

beforeAll(async () => {
  worldDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-world-'))
  world = await buildWorld(worldDir)
})
afterAll(async () => {
  await fs.rm(worldDir, { recursive: true, force: true })
})
afterEach(async () => {
  vi.useRealTimers()
  await cleanup()
})

const run = (fields: Parameters<typeof rq<'run'>>[1] = {}, c = human()) => rq('run', fields, c)

async function diskFile(home: string): Promise<VaultFile> {
  return JSON.parse(await fs.readFile(pathsFor(home).vault, 'utf8')) as VaultFile
}

// ---------------------------------------------------------------------------

describe('identity capture (§8.1)', () => {
  it('identify runs exactly for IDENTIFIED_REQUESTS and status with whoami; never for list', async () => {
    const h = await harness(world)
    const c = human({ command: [] })
    const reqs: Request[] = [
      { type: 'status', v: V },
      { type: 'status', v: V, whoami: true },
      rq('list', {}, c),
      rq('describe_dir', { dir: h.home }, c),
      rq('grants_list', {}, c),
      rq('window_session', {}, c),
      rq('window_session_status', {}, c),
      rq('window_session_end', {}, c),
      rq('install_agent_skill', { project: { id: world.ids.api }, dir: h.home }, c),
      rq({ dryRun: true }, c),
      rq({ dryRun: false, planDigest: 'x' }, c),
      rq('run', {}, c),
      rq('get', { name: 'DB_URL', purpose: 'reveal' }, c),
      rq('export', {}, c),
      rq('set', { name: 'X1', value: b64('x') }, c),
      rq('update_entry', { name: 'DB_URL', notes: 'n' }, c),
      rq('remove', { name: 'DB_URL' }, c),
      rq('rename', { from: 'DB_URL', to: 'DB2' }, c),
      rq('copy_value', { name: 'DB_URL', from: 'staging', to: 'dev', replace: true }, c),
      rq('import', { entries: [{ name: 'X2', value: b64('y') }] }, c),
      rq('project_add', { name: 'p1', scopes: [{ kind: 'repo', identity: 'dir:/work/p1/.git' }] }, c),
      rq('project_rename', { project: { name: 'other' }, to: 'other2' }, c),
      rq('project_remove', { project: { name: 'scratch' }, deleteEntries: true }, c),
      rq('scope_add', { rule: { kind: 'path', dir: '/work/x' } }, c),
      rq('scope_remove', { rule: { kind: 'path', dir: '/work/api-legacy' } }, c),
      rq('env_add', { name: 'qa' }, c),
      rq('env_update', { name: 'staging', inject_as: 'APP_ENV' }, c),
      rq('env_remove', { name: 'dev', deleteEntries: true }, c),
      rq('env_rename', { from: 'dev', to: 'development' }, c),
      rq('env_default', { env: 'prod' }, c),
      rq('token_request', { env: 'staging', names: ['DB_URL'], duration: { type: 'minutes', minutes: 5 } }, c),
      rq('settings_update', { settings: { agent_idle_minutes: 40 } }, c),
      rq('grant_revoke', { id: 'all' }, c),
      rq('lock', {}, c),
      rq('passphrase_change', { current: WRONG_PW, next: 'x' }, c),
      rq('protector_enroll', { current: WRONG_PW }, c),
      rq('protector_remove', { kind: 'se', current: WRONG_PW }, c),
      { type: 'setup', v: V, caller: c, passphrase: PW },
      { type: 'shutdown', v: V },
    ]
    const identified: string[] = []
    for (const r of reqs) {
      const before = h.peer.calls.length
      await h.core.handle(r)
      if (h.peer.calls.length > before) identified.push(r.type === 'status' && (r as { whoami?: boolean }).whoami ? 'status:whoami' : r.type)
    }
    const want = [...IDENTIFIED_REQUESTS, 'status:whoami'].sort()
    expect([...identified].sort()).toEqual(want)
    expect(identified).not.toContain('list')
    // The fake gets the markers in force and the client-reported pid (a fake-only convenience).
    expect(h.peer.calls[0]!.markers).toEqual(DEFAULT_SETTINGS.agent_env_markers)
    expect(h.peer.calls.every(call => call.callerPid === null || call.callerPid === c.pid)).toBe(true)
  })

  it('identify starts before the request waits on the mutex: a queued request is identified while the first one still runs', async () => {
    const h = await harness(world)
    const release = h.peer.hold()
    const first = h.core.handle(run())          // waits inside the mutex for its (held) identity
    const second = h.core.handle(run({ env: 'prod' }))
    const list = h.core.handle(rq('list', {}, human()))
    await new Promise(r => setTimeout(r, 30))
    expect(h.peer.calls.length).toBe(2)           // both runs; list never
    expect(h.peer.calls.every(c => !c.resolved)).toBe(true)
    release()
    expectType(await first, 'needs_unlock')
    expectType(await second, 'needs_unlock')
    expectType(await list, 'list')
    expect(h.peer.calls.length).toBe(2)
  })

  it('a null identity (the peer left before the capture) skips the request as client_gone: nothing done, audited denied', async () => {
    const h = await harness(world)
    h.peer.set(callerFor('human').pid, null)
    const r = await h.core.handle(run({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 30 } }))
    expectError(r, 'denied', 'the client went away')
    expect(h.core.grantCount).toBe(0)
    expect(h.audits.map(a => [a.op, a.outcome, a.detail])).toEqual([['run', 'denied', 'client_gone']])
  })

  it('no provider (peerIdentity null): every identified request is unverified no_helper, status says none', async () => {
    const home = await homeWith(world)
    const core = await createAgentCore({ home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, peerIdentity: null, exitWatcher: null })
    try {
      const nu = expectType(await core.handle(run()), 'needs_unlock')
      expect(nu).toMatchObject({ verified: false, canGrant: false, agent: null, whyUnverified: 'the native helper is not available, so the calling process cannot be verified' })
      const st = expectType(await core.handle({ type: 'status', v: V, whoami: true }), 'status')
      expect(st.peerIdentity).toBe('none')
      expect(st.peerWhy).toBe('the native helper is not installed')
      expect(st.requester).toMatchObject({ verified: false, chain: '', agent: null, tokenRoot: null })
      // Fail closed: a passphrase approval works for that request, but no grant is ever created.
      const ok = expectType(await core.handle(run({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 } })), 'run')
      expect(ok.outcome).toBe('prompt')
      expect(ok.grant).toBeUndefined()
      expect(core.grantCount).toBe(0)
    } finally {
      await core.close()
    }
  })

  it('ctx.peer, when given, is used as the identity (and ignored for a type that is not identified)', async () => {
    const h = await harness(world)
    const nu = expectType(await h.core.handle(run(), { peer: IDENTITY.claude }), 'needs_unlock')
    expect(nu.agent).toBe('claude (4242)')
    expect(h.peer.calls.length).toBe(0)
    expectType(await h.core.handle(rq('list', {}, human()), { peer: IDENTITY.claude }), 'list')
  })

  it('status with whoami describes the requester: chain, agent, token root or why tokens are refused', async () => {
    const h = await harness(world)
    const ask = async (pid: number) => {
      h.peer.queue.push(h.peer.identities.get(pid) ?? null)
      return expectType(await h.core.handle({ type: 'status', v: V, whoami: true }), 'status').requester
    }
    expect(await ask(callerFor('human').pid)).toEqual({ verified: true, chain: 'locket ← zsh (5100) ← login ← iTerm2', agent: null, tokenRoot: 'zsh (5100)' })
    expect(await ask(callerFor('claude').pid)).toEqual({ verified: true, chain: 'locket ← zsh ← claude (4242) ← zsh ← login ← iTerm2', agent: 'claude (4242)', tokenRoot: 'claude (4242)' })
    const marker = await ask(callerFor('marker').pid)
    expect(marker).toMatchObject({ verified: true, agent: 'an AI agent (CURSOR_AGENT=1)', tokenRoot: null })
    expect(marker?.tokenRefused).toMatch(/^this command runs under an AI agent \(marker CURSOR_AGENT=1\) that has no process of its own/)
    const win = await ask(callerFor('window').pid)
    expect(win).toMatchObject({ verified: true, chain: 'Locket', agent: null, tokenRoot: null, tokenRefused: 'locket request must run inside a session (its parent is launchd)' })
    h.peer.queue.push(unverified('pid_reused'))
    const un = expectType(await h.core.handle({ type: 'status', v: V, whoami: true }), 'status').requester
    expect(un).toMatchObject({ verified: false, whyUnverified: 'the calling process changed while it was being read', chain: '', agent: null, tokenRoot: null })
    expect(un?.tokenRefused).toBe('agent tokens need the kernel-verified identity of the requesting process: the calling process changed while it was being read')
  })
})

// ---------------------------------------------------------------------------

describe('run (§9.1, §10)', () => {
  it('without auth: needs_unlock with the resolved fields of the default environment; nothing audited', async () => {
    const h = await harness(world)
    const nu = expectType(await h.core.handle(run()), 'needs_unlock')
    expect(nu).toEqual({
      type: 'needs_unlock', methods: ['passphrase'], reason: 'run', op: 'run', project: { id: world.ids.api, name: 'api' },
      env: 'staging', names: ['API_KEY', 'DB_URL', 'STRIPE_KEY'], missing: [], canGrant: true, grantKind: 'run',
      untilLock: false, maxMinutes: 720, agent: null, verified: true,
    })
    expect(h.audits).toEqual([])
  })

  it('names missing in the environment are listed; --strict refuses before any authorization (audited missing, exit 6)', async () => {
    const h = await harness(world)
    const nu = expectType(await h.core.handle(run({ env: 'prod' })), 'needs_unlock')
    expect(nu.names).toEqual(['API_KEY', 'DB_URL'])
    expect(nu.missing).toEqual([{ name: 'STRIPE_KEY', has: ['staging'] }])
    const e = expectError(await h.core.handle(run({ env: 'prod', strict: true, auth: { passphrase: PW } })), 'missing',
      'api [prod] is missing STRIPE_KEY\nSTRIPE_KEY has no prod entry (has: staging)')
    expect(e.hints).toEqual(['locket add STRIPE_KEY --env prod'])
    expect(exitCodeFor('missing')).toBe(6)
    expect(h.audits.map(a => [a.op, a.outcome, a.detail])).toEqual([['run', 'missing', 'missing: STRIPE_KEY']])
    expect(h.core.grantCount).toBe(0)
  })

  it('a project without a default answers no_env with the pinned hints (the suggested environment is not prod)', async () => {
    const h = await harness(world)
    const e = expectError(await h.core.handle(run({}, human({ cwd: '/work/scratch', repo: { identity: 'dir:/work/scratch/.git', commonDir: '/work/scratch/.git', root: '/work/scratch' } }))), 'no_env',
      'no environment selected for scratch\nenvironments: prod, dev')
    expect(e.hints).toEqual(['locket run --env dev -- npm test  # once', 'locket env default dev  # remember for scratch'])
    expect(exitCodeFor('no_env')).toBe(3)
  })

  it('a sole renamed environment is the effective default, while reads and runs still require approval', async () => {
    const h = await harness(world)
    const project = { name: 'other' }
    const renamed = expectType(await h.core.handle(rq('env_rename', { project, from: 'prod', to: 'sandbox', auth: { passphrase: PW } }, human())), 'project')
    expect(renamed.project.default_env).toBe('sandbox')
    expect((await diskFile(h.home)).projects.find(p => p.name === 'other')?.default_env).toBeUndefined()
    const runApproval = expectType(await h.core.handle(run({ project })), 'needs_unlock')
    expect(runApproval).toMatchObject({ reason: 'run', env: 'sandbox', names: ['OTHER_TOKEN'] })
    const readApproval = expectType(await h.core.handle(rq('get', { project, name: 'OTHER_TOKEN', purpose: 'reveal' }, human())), 'needs_unlock')
    expect(readApproval).toMatchObject({ reason: 'reveal', env: 'sandbox', names: ['OTHER_TOKEN'] })
    expect(h.core.grantCount).toBe(0)
    const loaded = expectType(await h.core.handle(run({ project, auth: { passphrase: PW } })), 'run')
    expect(loaded.env).toBe('sandbox')
    expect(loaded.values.map(value => value.name)).toEqual(['OTHER_TOKEN'])
  })

  it('a named project loads from any directory (scopes are not a boundary); its hints carry --project', async () => {
    const h = await harness(world)
    const elsewhere = human({ cwd: '/tmp', repo: null })
    const nu = expectType(await h.core.handle(run({ project: { name: 'api' } }, elsewhere)), 'needs_unlock')
    expect(nu.project).toEqual({ id: world.ids.api, name: 'api' })
    const e = expectError(await h.core.handle(run({ project: { name: 'scratch' } }, elsewhere)), 'no_env')
    expect(e.hints).toEqual(['locket run --env dev --project scratch -- npm test  # once', 'locket env default dev --project scratch  # remember for scratch'])
    expectError(await h.core.handle(run({ project: { name: 'nope' } }, elsewhere)), 'not_found', 'no project named nope\nprojects: api, global, other, scratch')
  })

  it('projects outside their repositories never select automatically, while explicit access still works', async () => {
    const h = await harness(world)
    for (const cwd of ['/work/api-legacy', '/outside']) {
      const caller = human({ cwd, repo: null })
      expectError(await h.core.handle(run({}, caller)), 'no_project')
      const list = expectType(await h.core.handle(rq('list', {}, caller)), 'list')
      expect(list.resolved).toEqual({ kind: 'none', create: null })
      expect(list.projects.every(project => !project.matchesCaller)).toBe(true)
    }
    const legacy = expectType(await h.core.handle(run({ project: { name: 'global' } }, human({ cwd: '/outside', repo: null }))), 'needs_unlock')
    expect(legacy.project).toEqual({ id: world.ids.global, name: 'global' })
    expect(legacy.names).toEqual(['OPENAI_API_KEY'])
  })

  it('zero entries: outcome none, no authorization (auth not even checked), audited none', async () => {
    const h = await harness(world)
    const r = expectType(await h.core.handle(run({ project: { name: 'scratch' }, env: 'prod', auth: { passphrase: WRONG_PW } })), 'run')
    expect(r).toMatchObject({ outcome: 'none', values: [], env: 'prod', project: { name: 'scratch' }, agent: null })
    expect(h.audits.map(a => [a.op, a.outcome])).toEqual([['run', 'none']])
  })

  it('auth + 60 minutes: values, a run grant covering every entry; the next run is covered (outcome grant, audited with its id)', async () => {
    const h = await harness(world)
    const r = expectType(await h.core.handle(run({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 } })), 'run')
    expect(r.outcome).toBe('prompt')
    expect(Object.fromEntries(r.values.map(x => [x.name, unb64(x.value)]))).toEqual(VALUES.api.staging)
    expect(r.grant).toMatchObject({ kind: 'run', project: { id: world.ids.api, name: 'api' }, env: 'staging', names: 'all', until: 'time', expires_at: T0 + 3_600_000, requester: 'locket ← zsh (5100) ← login ← iTerm2' })
    const again = expectType(await h.core.handle(run()), 'run')
    expect(again.outcome).toBe('grant')
    expect(again.grant).toBeUndefined()
    expect(h.audits.map(a => [a.op, a.outcome, a.grant_id])).toEqual([['run', 'prompt', r.grant!.id], ['run', 'grant', r.grant!.id]])
    expect(h.audits[1]).toMatchObject({ project: 'api', env: 'staging', names: ['API_KEY', 'DB_URL', 'STRIPE_KEY'], verified: true, chain: 'locket ← zsh (5100) ← login ← iTerm2', pid: 5101 })
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(true)
  })

  it('once creates no grant and drops the key; auth is always verified, even when a grant covers', async () => {
    const h = await harness(world)
    expect(expectType(await h.core.handle(run({ auth: { passphrase: PW }, grant: { type: 'once' } })), 'run').grant).toBeUndefined()
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
    await makeRunGrant(h.core)
    expectError(await h.core.handle(run({ auth: { passphrase: WRONG_PW } })), 'bad_passphrase', 'wrong passphrase')
    expect(exitCodeFor('bad_passphrase')).toBe(4)
    expect(h.audits.at(-1)).toMatchObject({ op: 'run', outcome: 'denied' })
  })

  it('a grant choice is validated before the passphrase: minutes out of range, until-lock without lock notifications', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(run({ auth: { passphrase: WRONG_PW }, grant: { type: 'minutes', minutes: 0 } })), 'invalid_request', 'grant minutes must be an integer between 1 and 720')
    expectError(await h.core.handle(run({ auth: { passphrase: WRONG_PW }, grant: { type: 'minutes', minutes: 721 } })), 'invalid_request')
    const e = expectError(await h.core.handle(run({ auth: { passphrase: WRONG_PW }, grant: { type: 'until-lock' } })), 'invalid_request',
      'until lock is unavailable: lock notifications are not running (helper not installed); choose a duration')
    expect(e.hints).toEqual(['locket doctor'])
    // Where no grant can be created (get), the choice is ignored without validation.
    expectError(await h.core.handle(rq('get', { name: 'DB_URL', purpose: 'reveal', auth: { passphrase: WRONG_PW }, grant: { type: 'minutes', minutes: 0 } }, human())), 'bad_passphrase')
  })

  it('grants expire with the clock: the next request drops the key', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    h.clock.now += 3_600_000
    expectType(await h.core.handle(run()), 'needs_unlock')
    expect(h.core.grantCount).toBe(0)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
  })

  it('run grants match by entry id: "all" covers an entry added later; --only covers exactly the approved entries', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), auth: { passphrase: PW } }, human()))
    const all = expectType(await h.core.handle(run()), 'run')
    expect(all.outcome).toBe('grant')
    expect(all.values.map(v => v.name)).toEqual(['API_KEY', 'DB_URL', 'NEW_KEY', 'STRIPE_KEY'])

    const h2 = await harness(world)
    await makeRunGrant(h2.core, ['DB_URL'])
    expect(expectType(await h2.core.handle(run({ only: ['DB_URL'] })), 'run').outcome).toBe('grant')
    expectType(await h2.core.handle(run({ only: ['DB_URL', 'API_KEY'] })), 'needs_unlock')
    expectType(await h2.core.handle(run()), 'needs_unlock')
    expectType(await h2.core.handle(run({ env: 'prod', only: ['DB_URL'] })), 'needs_unlock')
  })

  it('a name-scoped run grant does not cover a value renamed into a granted name (a write grant made the rename)', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core, ['DB_URL'])
    await makeWriteGrant(h.core)
    // Both writes are covered by the write grant: no prompt.
    expect(h.audits.length).toBe(2)
    await h.core.handle(rq('remove', { name: 'DB_URL', env: 'staging' }, human()))
    const mv = expectType(await h.core.handle(rq('rename', { from: 'API_KEY', to: 'DB_URL', env: 'staging' }, human())), 'project')
    expect(mv.project.entries.find(e => e.env === 'staging' && e.name === 'DB_URL')?.id).toBe(world.entryIds['api/staging/API_KEY'])
    expect(h.audits.slice(2).map(a => [a.op, a.outcome])).toEqual([['remove', 'grant'], ['rename', 'grant']])
    // DB_URL is now another entry (API_KEY's id): the [DB_URL] run grant does not cover it.
    const nu = expectType(await h.core.handle(run({ only: ['DB_URL'] })), 'needs_unlock')
    expect(nu.names).toEqual(['DB_URL'])
  })

  it('a renamed entry keeps its id and stays covered by a name-scoped run grant', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core, ['STRIPE_KEY'])
    await h.core.handle(rq('rename', { from: 'STRIPE_KEY', to: 'STRIPE_SECRET', env: 'staging', auth: { passphrase: PW } }, human()))
    const r = expectType(await h.core.handle(run({ only: ['STRIPE_SECRET'] })), 'run')
    expect(r.outcome).toBe('grant')
    expect(unb64(r.values[0]!.value)).toBe(VALUES.api.staging.STRIPE_KEY)
  })

  it("a person's grant never covers an AI agent or an unverified caller; their approvals create no grant (fail closed)", async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    for (const kind of ['claude', 'claudeNpm', 'marker', 'helper_failed'] as const) {
      const nu = expectType(await h.core.handle(run({}, callerFor(kind))), 'needs_unlock')
      expect(nu.canGrant).toBe(false)
      expect(nu.grantKind).toBeUndefined()
      const ok = expectType(await h.core.handle(run({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 } }, callerFor(kind))), 'run')
      expect(ok.outcome).toBe('prompt')
      expect(ok.grant).toBeUndefined()
    }
    expect(h.core.grantCount).toBe(1)
    const claude = expectType(await h.core.handle(run({}, callerFor('claude'))), 'needs_unlock')
    expect(claude).toMatchObject({ agent: 'claude (4242)', verified: true })
    const un = expectType(await h.core.handle(run({}, callerFor('too_deep'))), 'needs_unlock')
    expect(un).toMatchObject({ agent: null, verified: false, whyUnverified: 'the calling process is nested too deeply to verify' })
    // The run response tells the CLI to mask even a terminal when an agent is in the chain.
    expect(expectType(await h.core.handle(run({ auth: { passphrase: PW } }, callerFor('claude'))), 'run').agent).toBe('claude (4242)')
    // The audit says who: the verified pid, the chain, the agent; an unverified caller's reason.
    expect(h.audits.find(a => a.agent === 'claude (4242)')).toMatchObject({ pid: 6102, verified: true, chain: 'locket ← zsh ← claude (4242) ← zsh ← login ← iTerm2' })
    expect(h.audits.find(a => a.verified === false)).toMatchObject({ pid: callerFor('helper_failed').pid, detail: 'unverified: helper_failed' })
  })
})

describe('get and export (§10): a fresh approval every time', () => {
  const get = (fields: Partial<Parameters<typeof rq<'get'>>[1]> = {}, c = human()) => rq('get', { name: 'DB_URL', purpose: 'reveal', ...fields }, c)

  it('get: needs_unlock reveal (never grantable); with auth the value; a run grant never covers it', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    const nu = expectType(await h.core.handle(get()), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'reveal', op: 'get', env: 'staging', names: ['DB_URL'], canGrant: false })
    expect(nu.grantKind).toBeUndefined()
    const v = expectType(await h.core.handle(get({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 } })), 'value')
    expect(v).toEqual({ type: 'value', project: { id: world.ids.api, name: 'api' }, env: 'staging', name: 'DB_URL', kind: 'value', value: b64(VALUES.api.staging.DB_URL) })
    expect(h.core.grantCount).toBe(1)
    expect(h.audits.at(-1)).toMatchObject({ op: 'get', outcome: 'prompt', detail: 'reveal', names: ['DB_URL'] })
  })

  it('pinned not_found and no_env texts, before any authorization', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(get({ name: 'STRIPE_KEY', env: 'prod' })), 'not_found', 'STRIPE_KEY has no prod entry in api (has: staging)')
    expectError(await h.core.handle(get({ name: 'NOPE' })), 'not_found', 'no entry named NOPE in api')
    const e = expectError(await h.core.handle(get({ name: 'SCRATCH_KEY', purpose: 'copy' }, human({ cwd: '/work/scratch', repo: { identity: 'dir:/work/scratch/.git', commonDir: '/work/scratch/.git', root: '/work/scratch' } }))), 'no_env')
    expect(e.hints).toEqual(['locket get SCRATCH_KEY --env dev --copy  # once', 'locket env default dev  # remember for scratch'])
  })

  it("deliver 'clipboard': the agent writes the pasteboard (injected copier) and answers copied; the value never comes back", async () => {
    const h = await harness(world)
    const w = callerFor('window')
    const r = await h.core.handle(get({ project: { id: world.ids.api }, purpose: 'copy', deliver: 'clipboard', auth: { passphrase: PW } }, w))
    expect(r).toEqual({ type: 'copied', project: { id: world.ids.api, name: 'api' }, env: 'staging', name: 'DB_URL', clearsInSeconds: 30 })
    expect(JSON.stringify(r)).not.toContain(b64(VALUES.api.staging.DB_URL))
    expect(h.copies).toEqual([{ value: VALUES.api.staging.DB_URL, seconds: 30 }])
    expect(h.audits.at(-1)).toMatchObject({ op: 'get', outcome: 'prompt', detail: 'copy (agent clipboard)', client: 'window' })
    // The clearing delay follows the settings.
    await h.core.handle(rq('settings_update', { settings: { clipboard_clear_seconds: 9 }, auth: { passphrase: PW } }, human()))
    expectType(await h.core.handle(get({ project: { id: world.ids.api }, purpose: 'copy', deliver: 'clipboard', auth: { passphrase: PW } }, w)), 'copied')
    expect(h.copies.at(-1)?.seconds).toBe(9)
  })

  it("deliver 'clipboard' is refused for reveal, and over SSH (no_gui, exit 5), before any authorization", async () => {
    const h = await harness(world)
    expectError(await h.core.handle(get({ deliver: 'clipboard', auth: { passphrase: PW } })), 'invalid_request', "deliver 'clipboard' is only for purpose copy")
    expectError(await h.core.handle(get({ purpose: 'copy', deliver: 'clipboard', auth: { passphrase: PW } }, human({ gui: false }))), 'no_gui',
      "the clipboard is this Mac's: get --copy is not available over SSH")
    expect(exitCodeFor('no_gui')).toBe(5)
    expect(h.copies).toEqual([])
  })

  it('a failing copier is an error and nothing is answered but the error', async () => {
    const h = await harness(world, { agent: { copyToClipboard: async () => { throw new Error('pasteboard busy') } } })
    const r = await h.core.handle(get({ purpose: 'copy', deliver: 'clipboard', auth: { passphrase: PW } }))
    expectError(r, 'internal')
    expect(JSON.stringify(r)).not.toContain(b64(VALUES.api.staging.DB_URL))
  })

  it('export: always a fresh approval, never a grant; an empty environment needs none', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    expect(expectType(await h.core.handle(rq('export', {}, human())), 'needs_unlock')).toMatchObject({ reason: 'reveal', canGrant: false, names: ['API_KEY', 'DB_URL', 'STRIPE_KEY'] })
    const ex = expectType(await h.core.handle(rq('export', { env: 'prod', auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 5 } }, human())), 'export')
    expect(ex.entries.map(e => [e.name, unb64(e.value)])).toEqual([['API_KEY', VALUES.api.prod.API_KEY], ['DB_URL', VALUES.api.prod.DB_URL]])
    expect(h.core.grantCount).toBe(1)
    const empty = expectType(await h.core.handle(rq('export', { project: { name: 'scratch' }, env: 'prod' }, human())), 'export')
    expect(empty.entries).toEqual([])
    const e = expectError(await h.core.handle(rq('export', {}, human({ cwd: '/work/scratch', repo: { identity: 'dir:/work/scratch/.git', commonDir: '/work/scratch/.git', root: '/work/scratch' } }))), 'no_env')
    expect(e.hints?.[0]).toBe('locket export --env dev --i-know  # once')
  })
})

// ---------------------------------------------------------------------------

describe('entry writes (§9.1: a write grant covers them in its project and environment)', () => {
  const set = (fields: Partial<Parameters<typeof rq<'set'>>[1]> = {}, c = human()) => rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), ...fields }, c)

  it('set: needs_unlock write (grantable); with auth the entry is created; the response is the saved project', async () => {
    const h = await harness(world)
    const nu = expectType(await h.core.handle(set()), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'write', op: 'set', project: { id: world.ids.api, name: 'api' }, env: 'staging', names: ['NEW_KEY'], canGrant: true, grantKind: 'write' })
    expect(nu.detail).toBeUndefined()
    const out = expectType(await h.core.handle(set({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 15 } })), 'project')
    expect(out.created).toEqual({ project: false, env: false })
    expect(out.grant).toMatchObject({ kind: 'write', env: 'staging', names: 'all', expires_at: T0 + 15 * 60_000 })
    expect(out.project.entries.some(e => e.env === 'staging' && e.name === 'NEW_KEY' && e.masking === 'masked')).toBe(true)
    // The write grant covers the next entry write in (api, staging), not prod, and never a run.
    const covered = expectType(await h.core.handle(set({ name: 'NEW_2', value: b64(WRITTEN.EDIT_VALUE) })), 'project')
    expect(covered.grant).toBeUndefined()
    expect(h.audits.at(-1)).toMatchObject({ op: 'set', outcome: 'grant', grant_id: out.grant!.id })
    expectType(await h.core.handle(set({ name: 'NEW_3', env: 'prod' })), 'needs_unlock')
    expectType(await h.core.handle(run()), 'needs_unlock')
  })

  it('set validation comes first, with the pinned texts: name, size, exists, not_found', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(set({ name: '1BAD', auth: { passphrase: WRONG_PW } })), 'invalid_name',
      'invalid secret name "1BAD"\nnames match [A-Za-z_][A-Za-z0-9_]* and may not start with __LOCKET')
    expectError(await h.core.handle(set({ name: '__LOCKET_X' })), 'invalid_name')
    expectError(await h.core.handle(set({ value: Buffer.alloc(1024 * 1024 + 1).toString('base64') })), 'invalid_request', 'value for NEW_KEY is larger than 1048576 bytes')
    const ex = expectError(await h.core.handle(set({ name: 'DB_URL' })), 'exists', 'DB_URL already has a staging entry in api')
    expect(ex.hints).toEqual(['locket edit DB_URL --env staging'])
    const nf = expectError(await h.core.handle(set({ name: 'STRIPE_KEY', env: 'prod', replace: true })), 'not_found', 'STRIPE_KEY has no prod entry in api (has: staging)')
    expect(nf.hints).toEqual(['locket add STRIPE_KEY --env prod'])
    const named = expectError(await h.core.handle(set({ name: 'DB_URL', project: { name: 'api' } })), 'exists')
    expect(named.hints).toEqual(['locket edit DB_URL --env staging --project api'])
    expect(h.audits.every(a => a.outcome === 'error')).toBe(true)
  })

  it('edit keeps the entry id; kind and notes change only when given', async () => {
    const h = await harness(world)
    const out = expectType(await h.core.handle(set({ name: 'DB_URL', value: b64(WRITTEN.EDIT_VALUE), replace: true, notes: 'rotated', auth: { passphrase: PW } })), 'project')
    const e = out.project.entries.find(x => x.env === 'staging' && x.name === 'DB_URL')!
    expect(e).toMatchObject({ id: world.entryIds['api/staging/DB_URL'], notes: 'rotated', kind: 'value' })
    const r = expectType(await h.core.handle(run({ only: ['DB_URL'], auth: { passphrase: PW } })), 'run')
    expect(unb64(r.values[0]!.value)).toBe(WRITTEN.EDIT_VALUE)
  })

  it('import: every name validated first, a repeated name keeps its last value, one save, created and updated', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(rq('import', { entries: [{ name: 'OK', value: b64('x') }, { name: 'bad-1', value: b64('y') }, { name: '2X', value: b64('z') }] }, human())), 'invalid_name',
      'invalid secret names "bad-1", "2X"\nnames match [A-Za-z_][A-Za-z0-9_]* and may not start with __LOCKET')
    expectError(await h.core.handle(rq('import', { entries: [] }, human())), 'invalid_request', 'nothing to import')
    const nu = expectType(await h.core.handle(rq('import', { entries: [{ name: 'DB_URL', value: b64('a') }] }, human())), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'write', canGrant: true, grantKind: 'write' })
    const before = (await diskFile(h.home)).revision
    const out = expectType(await h.core.handle(rq('import', {
      entries: [{ name: 'NEW_KEY', value: b64('first') }, { name: 'DB_URL', value: b64(WRITTEN.IMPORT_VALUE) }, { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE) }],
      auth: { passphrase: PW },
    }, human())), 'project')
    expect(out.imported).toEqual({ created: ['NEW_KEY'], updated: ['DB_URL'] })
    expect((await diskFile(h.home)).revision).toBe(before + 1)
    expect(out.project.entries.find(e => e.env === 'staging' && e.name === 'DB_URL')?.id).toBe(world.entryIds['api/staging/DB_URL'])
    const r = expectType(await h.core.handle(run({ only: ['NEW_KEY'], auth: { passphrase: PW } })), 'run')
    expect(unb64(r.values[0]!.value)).toBe(WRITTEN.NEW_VALUE)
    expect(h.audits.filter(a => a.op === 'import' && a.outcome === 'prompt')).toHaveLength(1)
  })

  it('import: saves a new empty value and clears an existing value in the same batch', async () => {
    const h = await harness(world)
    const result = expectType(await h.core.handle(rq('import', {
      entries: [{ name: 'EMPTY', value: '' }, { name: 'DB_URL', value: '' }], auth: { passphrase: PW },
    }, human())), 'project')
    expect(result.imported).toEqual({ created: ['EMPTY'], updated: ['DB_URL'] })
    expect(result.project.entries.filter(e => e.empty).map(e => e.name).sort()).toEqual(['DB_URL', 'EMPTY'])
    const read = expectType(await h.core.handle(run({ only: ['EMPTY', 'DB_URL'], auth: { passphrase: PW } })), 'run')
    expect(read.values.map(({ name, value }) => [name, unb64(value)]).sort())
      .toEqual([['DB_URL', ''], ['EMPTY', '']])
  })

  it('update_entry, remove and rename: pinned errors first, then needs_unlock write; covered by a write grant', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(rq('update_entry', { name: 'NOPE', notes: 'x' }, human())), 'not_found', 'no entry named NOPE in api')
    expectError(await h.core.handle(rq('update_entry', { name: 'DB_URL' }, human())), 'invalid_request', 'nothing to change for DB_URL: give a name, environment, value, kind or notes')
    expectError(await h.core.handle(rq('remove', { name: 'STRIPE_KEY', env: 'prod' }, human())), 'not_found', 'STRIPE_KEY has no prod entry in api (has: staging)')
    expectError(await h.core.handle(rq('rename', { from: 'DB_URL', to: 'bad name' }, human())), 'invalid_name')
    expectError(await h.core.handle(rq('rename', { from: 'NOPE', to: 'X' }, human())), 'not_found', 'no entry named NOPE in api')
    expectError(await h.core.handle(rq('rename', { from: 'DB_URL', to: 'API_KEY' }, human())), 'exists', 'API_KEY already has a staging entry in api')
    const e = expectError(await h.core.handle(rq('remove', { name: 'SCRATCH_KEY' }, human({ cwd: '/work/scratch', repo: { identity: 'dir:/work/scratch/.git', commonDir: '/work/scratch/.git', root: '/work/scratch' } }))), 'no_env')
    expect(e.hints?.[0]).toBe('locket rm SCRATCH_KEY --env dev  # once')
    for (const r of [rq('update_entry', { name: 'DB_URL', notes: 'n' }, human()), rq('remove', { name: 'DB_URL' }, human()), rq('rename', { from: 'DB_URL', to: 'DB2' }, human())]) {
      expect(expectType(await h.core.handle(r), 'needs_unlock')).toMatchObject({ reason: 'write', canGrant: true, grantKind: 'write', env: 'staging' })
    }
    await makeWriteGrant(h.core)
    expectType(await h.core.handle(rq('update_entry', { name: 'DB_URL', notes: 'Updated notes' }, human())), 'project')
    expectType(await h.core.handle(rq('rename', { from: 'DB_URL', to: 'DB2' }, human())), 'project')
    const rm = expectType(await h.core.handle(rq('remove', { name: 'DB2' }, human())), 'project')
    expect(rm.project.entries.some(x => x.env === 'staging' && (x.name === 'DB2' || x.name === 'DB_URL'))).toBe(false)
    expect(h.audits.slice(-3).map(a => [a.op, a.outcome])).toEqual([['update_entry', 'grant'], ['rename', 'grant'], ['remove', 'grant']])
  })
})

describe('combined entry edits', () => {
  it('refuses collisions before authorization and does not let a source write grant authorize a move', async () => {
    const h = await harness(world)
    const before = await fs.readFile(pathsFor(h.home).vault, 'utf8')
    expectError(await h.core.handle(rq('update_entry', { name: 'DB_URL', toEnv: 'prod', value: b64(WRITTEN.NEW_VALUE) }, human())), 'exists')
    expectError(await h.core.handle(rq('update_entry', { name: 'DB_URL', toName: 'bad-name' }, human())), 'invalid_name')
    expectError(await h.core.handle(rq('update_entry', { name: 'DB_URL', toEnv: 'missing' }, human())), 'unknown_env')
    expect(await fs.readFile(pathsFor(h.home).vault, 'utf8')).toBe(before)
    await makeWriteGrant(h.core)
    const move = rq('update_entry', { name: 'DB_URL', toName: 'MOVED_DB', toEnv: 'prod', value: b64(WRITTEN.NEW_VALUE) }, human())
    expect(expectType(await h.core.handle(move), 'needs_unlock')).toMatchObject({ reason: 'admin', canGrant: false })
    const response = expectType(await h.core.handle({ ...move, auth: { passphrase: PW } }), 'project')
    expect(response.project.entries.find(e => e.env === 'prod' && e.name === 'MOVED_DB')?.id).toBe(world.entryIds['api/staging/DB_URL'])
    expect(response.project.entries.some(e => e.env === 'staging' && e.name === 'DB_URL')).toBe(false)
    expect(JSON.stringify(response)).not.toContain(b64(WRITTEN.NEW_VALUE))
    const read = expectType(await h.core.handle({ ...rq('get', { name: 'MOVED_DB', env: 'prod', purpose: 'reveal' }, human()), auth: { passphrase: PW } }), 'value')
    expect(unb64(read.value)).toBe(WRITTEN.NEW_VALUE)
  })
})

describe('denied variable names (§3): the agent refuses to create them and never hands them to a run', () => {
  const RULE = 'locket does not set variables that change how programs start: the code they load, the programs they run, the certificates they trust'
  const SECRET = 'other processes can see command lines: give a secret another name instead'
  const KEEP = (n: string) => `keep a setting outside locket: set it in your shell or on the command, for example: locket run -- env ${n}='VALUE' CMD\n${SECRET}`
  let legacy: World
  let legacyDir: string

  /** The world as a vault written before the list existed: api [prod] API_KEY is now PATH, api [dev] injects BASH_ENV. */
  beforeAll(async () => {
    legacyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-legacy-'))
    legacy = await buildWorld(legacyDir)
    const f = JSON.parse(await fs.readFile(legacy.file, 'utf8')) as VaultFile
    const key = (await new Vault(f, { now: () => T0 }).tryPassphrase(Buffer.from(PW)))!
    const p = f.projects.find(x => x.name === 'api')!
    p.entries.find(e => e.env === 'prod' && e.name === 'API_KEY')!.name = 'PATH'
    p.environments.find(e => e.name === 'dev')!.inject_as = 'BASH_ENV'
    const { mac: _m, ...body } = f
    f.mac = computeMac(deriveSubkeys(key, f.id).mac, body)
    zero(key)
    await fs.writeFile(legacy.file, JSON.stringify(f, null, 2) + '\n')
  })
  afterAll(async () => {
    await fs.rm(legacyDir, { recursive: true, force: true })
  })

  it('creating one: set (add), import, rename, update_entry and env inject_as are refused before the passphrase is checked', async () => {
    const h = await harness(world)
    const before = await fs.readFile(pathsFor(h.home).vault, 'utf8')
    const wrong = { auth: { passphrase: WRONG_PW } }
    expectError(await h.core.handle(rq('set', { name: 'NODE_OPTIONS', value: b64('--require ./x.js'), ...wrong }, human())), 'invalid_name',
      `NODE_OPTIONS cannot be a secret name: Node loads code from its --require and --import options\n${RULE}\n${KEEP('NODE_OPTIONS')}`)
    expectError(await h.core.handle(rq('set', { name: 'DYLD_INSERT_LIBRARIES', value: b64('x'), env: 'prod', create: { env: true } }, inNewRepo('human'))), 'invalid_name')
    expectError(await h.core.handle(rq('import', {
      entries: [{ name: 'OK_KEY', value: b64('x') }, { name: 'PATH', value: b64('/tmp/evil') }, { name: 'GIT_CONFIG_COUNT', value: b64('1') }], ...wrong,
    }, human())), 'invalid_name',
      `PATH, GIT_CONFIG_COUNT cannot be secret names (nothing was imported)\nPATH: it chooses which programs run\n`
      + `GIT_CONFIG_COUNT: git reads configuration from it, and configuration can make git run programs\n${RULE}\n${KEEP('PATH')}`)
    expectError(await h.core.handle(rq('import', { entries: [{ name: 'OK_KEY', value: b64('x') }, { name: 'MAKEFLAGS', value: b64('-j8') }], ...wrong }, human())), 'invalid_name',
      `MAKEFLAGS cannot be a secret name (nothing was imported)\nMAKEFLAGS: make takes options from it, such as --eval to run commands\n${RULE}\n${KEEP('MAKEFLAGS')}`)
    expectError(await h.core.handle(rq('rename', { from: 'DB_URL', to: 'LD_PRELOAD', ...wrong }, human())), 'invalid_name',
      `LD_PRELOAD cannot be a secret name: the Linux loader loads the libraries it names into every program\n${RULE}\n${KEEP('LD_PRELOAD')}`)
    expectError(await h.core.handle(rq('update_entry', { name: 'DB_URL', toName: 'GIT_SSH_COMMAND', ...wrong }, human())), 'invalid_name')
    expectError(await h.core.handle(rq('env_add', { name: 'qa', inject_as: 'PATH', ...wrong }, human())), 'invalid_request',
      `PATH cannot be an inject_as variable: it chooses which programs run\n${RULE}`)
    expectError(await h.core.handle(rq('env_update', { name: 'staging', inject_as: 'NODE_OPTIONS', ...wrong }, human())), 'invalid_request')
    // The names added after review: home and configuration directories, pagers, git's external diff, and npm's
    // script_shell / node_options settings in any letter case (as npm reads them).
    expectError(await h.core.handle(rq('set', { name: 'npm_config_script_shell', value: b64('/tmp/x.sh'), ...wrong }, human())), 'invalid_name',
      `npm_config_script_shell cannot be a secret name: npm reads it in any letter case and runs package scripts with the program it names\n${RULE}\n${KEEP('npm_config_script_shell')}`)
    expectError(await h.core.handle(rq('rename', { from: 'DB_URL', to: 'Npm_Config_Node_Options', ...wrong }, human())), 'invalid_name')
    // npm's git and node_gyp programs and its TLS trust settings, also in any letter case.
    expectError(await h.core.handle(rq('set', { name: 'NPM_CONFIG_GIT', value: b64('/tmp/x.sh'), ...wrong }, human())), 'invalid_name',
      `NPM_CONFIG_GIT cannot be a secret name: npm reads it in any letter case and runs the program it names for git commands\n${RULE}\n${KEEP('NPM_CONFIG_GIT')}`)
    expectError(await h.core.handle(rq('import', { entries: [{ name: 'npm_config_node_gyp', value: b64('x') }, { name: 'npm_config_cafile', value: b64('x') }], ...wrong }, human())), 'invalid_name',
      /^npm_config_node_gyp, npm_config_cafile cannot be secret names/)
    expectError(await h.core.handle(rq('env_add', { name: 'qa', inject_as: 'npm_config_strict_ssl', ...wrong }, human())), 'invalid_request',
      `npm_config_strict_ssl cannot be an inject_as variable: npm reads it in any letter case and stops checking TLS certificates when it is false\n${RULE}`)
    expectError(await h.core.handle(rq('update_entry', { name: 'DB_URL', toName: 'NPM_CONFIG_CA', ...wrong }, human())), 'invalid_name')
    expectError(await h.core.handle(rq('import', { entries: [{ name: 'PAGER', value: b64('x') }, { name: 'GIT_EXTERNAL_DIFF', value: b64('x') }], ...wrong }, human())), 'invalid_name',
      /^PAGER, GIT_EXTERNAL_DIFF cannot be secret names/)
    expectError(await h.core.handle(rq('env_add', { name: 'qa', inject_as: 'HOME', ...wrong }, human())), 'invalid_request',
      `HOME cannot be an inject_as variable: zsh runs the .zshenv file there, and git reads the .gitconfig file there, which can make git run programs\n${RULE}`)
    expectError(await h.core.handle(rq('env_update', { name: 'staging', inject_as: 'XDG_CONFIG_HOME', ...wrong }, human())), 'invalid_request')
    // Make, OpenSSL, git's directories, the shell, and where npm reads more configuration.
    for (const name of ['MAKEFLAGS', 'OPENSSL_CONF', 'DEVELOPER_DIR', 'GIT_DIR', 'SHELL', 'PYTHONUSERBASE', 'LESSOPEN', 'NPM_CONFIG_USERCONFIG', 'npm_config_prefix']) {
      expectError(await h.core.handle(rq('set', { name, value: b64('x'), ...wrong }, human())), 'invalid_name', new RegExp(`^${name} cannot be a secret name: `))
      expectError(await h.core.handle(rq('env_add', { name: 'qa', inject_as: name, ...wrong }, human())), 'invalid_request', new RegExp(`^${name} cannot be an inject_as variable: `))
    }
    expect(await fs.readFile(pathsFor(h.home).vault, 'utf8')).toBe(before)
    expect(h.audits.every(a => a.outcome === 'error')).toBe(true)
    // NODE_ENV is ordinary: asked for like any other name.
    expectType(await h.core.handle(rq('set', { name: 'NODE_ENV', value: b64('production') }, human())), 'needs_unlock')
    expectType(await h.core.handle(rq('set', { name: 'BUNDLE_GEMFILE', value: b64('Gemfile.next') }, human())), 'needs_unlock')
    expectType(await h.core.handle(rq('env_update', { name: 'staging', inject_as: 'NODE_ENV' }, human())), 'needs_unlock')
  })

  it('an older vault opens; a run that would inject a denied entry is refused whole, before any approval, with the fix', async () => {
    const h = await harness(legacy, { helper: true, mode: 'approve' })
    const l = expectType(await h.core.handle(rq('list', {}, human())), 'list')
    expect(l.projects.find(p => p.name === 'api')!.entries.some(e => e.env === 'prod' && e.name === 'PATH')).toBe(true)
    // No auth: had validation let it through, the fake helper would show (and approve) a panel.
    const e = expectError(await h.core.handle(run({ env: 'prod' })), 'invalid_name',
      `PATH in api [prod] cannot be injected by locket run (nothing was run)\nPATH: it chooses which programs run\n${RULE}\n`
      + `keep a setting outside locket: save its value, remove the entry, then set it in your shell or on the command\n${SECRET}`)
    expect(e.hints).toEqual([
      'locket get PATH --env prod --reveal  # for a setting: save the value it prints',
      'locket rm PATH --env prod  # then remove the entry',
      "locket run --env prod -- env PATH='VALUE' CMD  # and set it in your shell or on the command",
      'locket mv PATH NEW_NAME --env prod  # for a secret: rename it instead',
    ])
    // Named with --project: every hint names it too.
    const named = expectError(await h.core.handle(run({ env: 'prod', project: { name: 'api' } })), 'invalid_name')
    expect(named.hints).toHaveLength(4)
    expect(named.hints!.every(x => x.includes(' --env prod --project api'))).toBe(true)
    expect(exitCodeFor('invalid_name')).toBe(2)
    expect(await fs.readFile(h.helperLog, 'utf8').catch(() => '')).not.toContain('se-agree')   // no panel was shown
    expect(h.core.grantCount).toBe(0)
    // --only without it runs; so does --only naming another entry of an environment without a denied inject_as.
    const ok = expectType(await h.core.handle(run({ env: 'prod', only: ['DB_URL'], auth: { passphrase: PW } })), 'run')
    expect(ok.values.map(v => v.name)).toEqual(['DB_URL'])
    // An environment that injects a denied variable: refused even for one ordinary entry.
    const ia = expectError(await h.core.handle(run({ env: 'dev', auth: { passphrase: PW } })), 'invalid_request',
      `environment dev of api sets BASH_ENV (inject_as), which locket run does not set (nothing was run)\nBASH_ENV: bash runs the file it names before every script\n${RULE}`)
    expect(ia.hints).toEqual(['locket env add dev --inject-as APP_ENV  # another variable', 'locket env add dev --no-inject-as'])
    expect(h.audits.filter(a => a.op === 'run').map(a => a.outcome)).toEqual(['error', 'error', 'prompt', 'error'])
  })

  it('a token run is refused the same way, without a prompt', async () => {
    const h = await harness(legacy, { helper: true })
    const token = await makeToken(h, 'claude', { env: 'dev', names: ['DB_URL'] })
    expectError(await h.core.handle(rq('run', { env: 'dev', token }, callerFor('claude'))), 'invalid_request', /sets BASH_ENV \(inject_as\)/)
  })

  it('the hints keep the value: get reveals such an entry, rm removes it, then the environment runs', async () => {
    const h = await harness(legacy)
    const auth = { auth: { passphrase: PW } }
    const v = expectType(await h.core.handle(rq('get', { name: 'PATH', env: 'prod', purpose: 'reveal', ...auth }, human())), 'value')
    expect(Buffer.from(v.value, 'base64').length).toBeGreaterThan(0)
    expectType(await h.core.handle(rq('remove', { name: 'PATH', env: 'prod', ...auth }, human())), 'project')
    const r = expectType(await h.core.handle(run({ env: 'prod', ...auth })), 'run')
    expect(r.values.map(x => x.name)).not.toContain('PATH')
  })

  it('the app shows a refused import whole: ten denied names with their reasons and the advice fit its message limit', async () => {
    const h = await harness(world)
    const names = ['NPM_CONFIG_GLOBALCONFIG', 'NPM_CONFIG_USERCONFIG', 'NPM_CONFIG_PREFIX', 'NPM_CONFIG_NODE_OPTIONS', 'NPM_CONFIG_NODE_GYP',
      'HOME', 'OPENSSL_CONF', 'GIT_DIR', 'NPM_CONFIG_STRICT_SSL', 'NODE_OPTIONS']
    const res = expectError(await h.core.handle(rq('import', { entries: names.map(name => ({ name, value: b64('x') })) }, human())), 'invalid_name')
    const shown = pageError(JSON.parse(JSON.stringify(res)) as Record<string, unknown>)
    expect(shown.message).toBe(res.message)
    expect(shown.message.endsWith(`\n${KEEP(names[0]!)}`)).toBe(true)
  })

  it('such an entry can still be fixed: edited in place, renamed away, removed; it cannot be moved or copied as is', async () => {
    const h = await harness(legacy)
    const auth = { auth: { passphrase: PW } }
    expectType(await h.core.handle(rq('update_entry', { name: 'PATH', env: 'prod', notes: 'rename me', ...auth }, human())), 'project')
    expectType(await h.core.handle(rq('set', { name: 'PATH', env: 'prod', value: b64(WRITTEN.EDIT_VALUE), replace: true, ...auth }, human())), 'project')
    expectError(await h.core.handle(rq('update_entry', { name: 'PATH', env: 'prod', toEnv: 'staging', ...auth }, human())), 'invalid_name')
    expectError(await h.core.handle(rq('copy_value', { name: 'PATH', from: 'prod', to: 'staging', ...auth }, human())), 'invalid_name')
    const mv = expectType(await h.core.handle(rq('rename', { from: 'PATH', to: 'OLD_PATH', env: 'prod', ...auth }, human())), 'project')
    expect(mv.project.entries.find(x => x.env === 'prod' && x.name === 'OLD_PATH')?.id).toBe(legacy.entryIds['api/prod/API_KEY'])
    expectType(await h.core.handle(rq('remove', { name: 'OLD_PATH', env: 'prod', ...auth }, human())), 'project')
    expectType(await h.core.handle(rq('env_update', { name: 'dev', inject_as: null, ...auth }, human())), 'project')
    const r = expectType(await h.core.handle(run({ env: 'dev', ...auth })), 'run')
    expect(r.environment.inject_as).toBeUndefined()
    expectType(await h.core.handle(run({ env: 'prod', ...auth })), 'run')
  })
})

describe('auto-creation (§5.3)', () => {
  const add = (fields: Partial<Parameters<typeof rq<'set'>>[1]>, c = inNewRepo('human')) => rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), env: 'prod', ...fields }, c)

  it("create.project true in an unassociated repo creates its project under one approval", async () => {
    const h = await harness(world)
    const nu = expectType(await h.core.handle(add({ create: { project: true } })), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'write', project: { id: null, name: 'newrepo' }, env: 'prod', canGrant: true, grantKind: 'write' })
    expect(nu.detail).toBe(`creates project newrepo (repo:${REPO_NEW})`)
    // A write grant on another project never covers a creation.
    await makeWriteGrant(h.core)
    expectType(await h.core.handle(add({ create: { project: true } })), 'needs_unlock')
    const out = expectType(await h.core.handle(add({ create: { project: true }, auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 15 } })), 'project')
    expect(out.created).toEqual({ project: true, env: false })
    expect(out.warnings).toBeUndefined()
    expect(out.project).toMatchObject({ name: 'newrepo', scopes: [{ kind: 'repo', identity: REPO_NEW }], environments: [{ name: 'prod' }], default_env: 'prod' })
    expect(out.grant).toMatchObject({ kind: 'write', project: { name: 'newrepo' }, env: 'prod' })
    // The repo now resolves to its own project.
    const list = expectType(await h.core.handle(rq('list', {}, inNewRepo('human'))), 'list')
    expect(list.resolved).toMatchObject({ kind: 'project', projectId: out.project.id, create: null })
  })

  it('without the flag an unassociated repo is refused; an existing project suppresses creation', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(add({})), 'no_project')
    const own = expectType(await h.core.handle(add({ create: { project: true }, env: 'staging' }, human())), 'needs_unlock')
    expect(own.project).toEqual({ id: world.ids.api, name: 'api' })
    expect(own.detail).toBeUndefined()
  })

  it('the retry with auth finds a project of its own created meanwhile: exists, nothing written', async () => {
    const h = await harness(world)
    expectType(await h.core.handle(add({ create: { project: true } })), 'needs_unlock')
    await h.core.handle(rq('project_add', { name: 'newrepo-own', scopes: [{ kind: 'repo', identity: REPO_NEW }], auth: { passphrase: PW } }, human()))
    expectError(await h.core.handle(add({ create: { project: true }, auth: { passphrase: PW } })), 'exists', 'project newrepo-own was created meanwhile; run the command again')
  })

  it('create.env: a missing environment is unknown_env without it (pinned hints), created with it under the same approval', async () => {
    const h = await harness(world)
    const e = expectError(await h.core.handle(add({ env: 'qa' }, human())), 'unknown_env', '"qa" doesn\'t exist in api yet\nenvironments: prod, staging, dev')
    expect(e.hints).toEqual(['locket env add qa', 'locket env ls'])
    expectError(await h.core.handle(add({ env: 'Bad Env', create: { env: true } }, human())), 'invalid_request',
      'invalid environment name "Bad Env"\nenvironment names are lowercase [a-z0-9][a-z0-9_-]{0,31} and never all')
    await makeWriteGrant(h.core)
    const nu = expectType(await h.core.handle(add({ env: 'qa', create: { env: true } }, human())), 'needs_unlock')
    expect(nu).toMatchObject({ project: { id: world.ids.api }, env: 'qa', canGrant: true, detail: 'creates environment qa' })
    const out = expectType(await h.core.handle(add({ env: 'qa', create: { env: true }, auth: { passphrase: PW } }, human())), 'project')
    expect(out.created).toEqual({ project: false, env: true })
    expect(out.project.environments.map(x => x.name)).toEqual(['prod', 'staging', 'dev', 'qa'])
  })

  it("the window's draft project: create.project {name, scopes} validated like project_add, then created with its first secret", async () => {
    const h = await harness(world)
    const w = callerFor('window')
    const draft = (name: string, scopes: Parameters<typeof rq<'set'>>[1]['create'] extends infer C ? C extends { project?: infer P } ? P extends { scopes: infer S } ? S : never : never : never) =>
      add({ create: { project: { name, scopes } } }, w)
    expectError(await h.core.handle(draft('bad name', [{ kind: 'repo', identity: 'dir:/work/x/.git' }])), 'invalid_name', 'invalid project name bad name\nnames: letters, digits, _ . - and /')
    expectError(await h.core.handle(draft('API', [{ kind: 'repo', identity: 'dir:/work/x/.git' }])), 'exists', 'project api already exists')
    expectError(await h.core.handle(draft('x', [])), 'invalid_request', 'a project must be associated with exactly one repository')
    expectError(await h.core.handle(draft('x', [RULE_API])), 'exists', 'this repository already belongs to project api')
    for (const scope of [{ kind: 'path', dir: '/work/x' }, { kind: 'glob', pattern: '/work/**' }, { kind: 'any' }] as const) {
      expectError(await h.core.handle(draft('x', [scope])), 'invalid_request')
    }
    const nu = expectType(await h.core.handle(draft('drafted', [{ kind: 'repo', identity: 'dir:/work/drafted/.git' }])), 'needs_unlock')
    expect(nu.project).toEqual({ id: null, name: 'drafted' })
    expect(nu.detail).toBe('creates project drafted (repo:dir:/work/drafted/.git)')
    const out = expectType(await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), env: 'staging', create: { project: { name: 'drafted', scopes: [{ kind: 'repo', identity: 'dir:/work/drafted/.git' }] }, env: true }, auth: { passphrase: PW } }, w)), 'project')
    expect(out.created).toEqual({ project: true, env: true })
    expect(out.project.environments.map(e => e.name)).toEqual(['prod', 'staging'])
    expect(out.grant).toBeUndefined()   // no grant was asked for
    // A name taken by the time of the retry: created meanwhile.
    expectError(await h.core.handle(rq('set', { name: 'K2', value: b64('v'), env: 'prod', create: { project: { name: 'drafted', scopes: [{ kind: 'repo', identity: 'dir:/work/d2/.git' }] } }, auth: { passphrase: PW } }, w)), 'exists',
      'project drafted was created meanwhile; run the command again')
  })

  it('env_add with create.project in a fresh repo creates both under one approval', async () => {
    const h = await harness(world)
    const nu = expectType(await h.core.handle(rq('env_add', { name: 'staging', create: { project: true } }, inNewRepo('human'))), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'admin', project: { id: null, name: 'newrepo' }, canGrant: false })
    expect(nu.detail).toBe(`creates project newrepo (repo:${REPO_NEW}); adds environment staging to newrepo`)
    const out = expectType(await h.core.handle(rq('env_add', { name: 'staging', inject_as: 'APP_ENV', create: { project: true }, auth: { passphrase: PW } }, inNewRepo('human'))), 'project')
    expect(out.project.environments).toEqual([{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }])
    expect(out.created).toEqual({ project: true, env: true })
  })
})

describe('projects, scopes, environments, settings (§10): a fresh approval, never a grant', () => {
  it('project_add: pinned validation, one repository association, pending Git and admin approval', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(rq('project_add', { name: '-x' }, human())), 'invalid_name', 'invalid project name -x\nnames: letters, digits, _ . - and /')
    expectError(await h.core.handle(rq('project_add', { name: 'Other' }, human())), 'exists', 'project other already exists')
    expectError(await h.core.handle(rq('project_add', { name: 'dup' }, human())), 'exists', 'this repository already belongs to project api')
    expectType(await h.core.handle(rq('project_add', { name: 'home' }, human({ cwd: os.homedir(), repo: null }))), 'needs_unlock')
    for (const scope of [{ kind: 'path', dir: '/work/tools' }, { kind: 'glob', pattern: '/**' }, { kind: 'any' }] as const) {
      expectError(await h.core.handle(rq('project_add', { name: 'g', scopes: [scope] }, human())), 'invalid_request')
    }
    expectError(await h.core.handle(rq('project_add', { name: 'many', scopes: Array.from({ length: 17 }, (_, i) => ({ kind: 'repo' as const, identity: `dir:/work/m${i}/.git` })) }, human())), 'invalid_request', 'a project must be associated with exactly one repository')
    await makeWriteGrant(h.core)
    const nu = expectType(await h.core.handle(rq('project_add', { name: 'tools' }, human({ cwd: '/work/tools', repo: null }))), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'admin', op: 'project_add', project: { id: null, name: 'tools' }, env: null, canGrant: false })
    expect(nu.detail).toBe('creates project tools (repo:dir:/work/tools/.git)')
    const out = expectType(await h.core.handle(rq('project_add', { name: 'tools', auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 5 } }, human({ cwd: '/work/tools', repo: null }))), 'project')
    expect(out.project).toMatchObject({ name: 'tools', scopes: [{ kind: 'repo', identity: 'dir:/work/tools/.git' }], environments: [{ name: 'prod' }], matchesCaller: false })
    expect(out.warnings).toBeUndefined()
    expect(h.core.grantCount).toBe(1)
  })

  it('a project bound before origin exists prevents duplicate projects through its new remote identity', async () => {
    const h = await harness(world)
    const cwd = '/work/linked'
    const pending = expectType(await h.core.handle(rq('project_add', {
      name: 'linked', auth: { passphrase: PW },
    }, human({ cwd, repo: null }))), 'project')
    expect(pending.project.scopes).toEqual([{ kind: 'repo', identity: `dir:${cwd}/.git` }])
    const caller = human({ cwd: '/work/linked-worktree', repo: { identity: REPO_NEW, commonDir: `${cwd}/.git`, root: '/work/linked-worktree' } })
    const before = await fs.readFile(pathsFor(h.home).vault, 'utf8')
    expectError(await h.core.handle(rq('project_add', {
      name: 'duplicate', auth: { passphrase: PW },
    }, caller)), 'exists', 'this repository already belongs to project linked')
    expectError(await h.core.handle(rq('set', {
      name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), env: 'prod', auth: { passphrase: PW },
      create: { project: { name: 'duplicate-inline', scopes: [{ kind: 'repo', identity: REPO_NEW }] } },
    }, caller)), 'exists', 'this repository already belongs to project linked')
    expect(await fs.readFile(pathsFor(h.home).vault, 'utf8')).toBe(before)
    const list = expectType(await h.core.handle(rq('list', {}, caller)), 'list')
    expect(list.resolved).toMatchObject({ kind: 'project', projectId: pending.project.id, create: null })
  })

  it('project_rename and project_remove; removal revokes the grants and tokens of the project', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(rq('project_rename', { project: { name: 'other' }, to: 'API' }, human())), 'exists', 'project api already exists')
    expectError(await h.core.handle(rq('project_rename', { project: { name: 'other' }, to: 'other' }, human())), 'invalid_request')
    expect(expectType(await h.core.handle(rq('project_rename', { project: { name: 'other' }, to: 'other2' }, human())), 'needs_unlock').detail).toBe('renames other to other2')
    expect(expectType(await h.core.handle(rq('project_rename', { project: { name: 'other' }, to: 'Other2', auth: { passphrase: PW } }, human())), 'project').project.name).toBe('Other2')
    const rmE = expectError(await h.core.handle(rq('project_remove', { project: { name: 'api' } }, human())), 'invalid_request', 'api still has 6 entries')
    expect(rmE.hints).toEqual(['locket project rm api --yes  # deletes them too'])
    await makeRunGrant(h.core)
    expect(h.core.grantCount).toBe(1)
    expect(expectType(await h.core.handle(rq('project_remove', { project: { name: 'api' }, deleteEntries: true }, human())), 'needs_unlock').detail).toBe('removes project api and its 6 entries')
    expectType(await h.core.handle(rq('project_remove', { project: { name: 'api' }, deleteEntries: true, auth: { passphrase: PW } }, human())), 'ok')
    expect(h.core.grantCount).toBe(0)
  })

  it('scope_add / scope_remove are refused as unsupported requests without changing projects', async () => {
    const h = await harness(world)
    const before = await fs.readFile(pathsFor(h.home).vault, 'utf8')
    for (const type of ['scope_add', 'scope_remove'] as const) {
      for (const rule of [RULE_API, RULE_GLOBAL, { kind: 'path', dir: '/work/api-legacy' }] as const) {
        expectError(await h.core.handle(rq(type, { rule, auth: { passphrase: PW } }, human())), 'invalid_request')
      }
    }
    expect(await fs.readFile(pathsFor(h.home).vault, 'utf8')).toBe(before)
    expect(h.core.grantCount).toBe(0)
  })

  it('env_add / env_update / env_default: validation, details, admin approval', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(rq('env_add', { name: 'all' }, human())), 'invalid_request')
    expectError(await h.core.handle(rq('env_add', { name: 'dev' }, human())), 'exists', 'environment dev already exists in api')
    expectError(await h.core.handle(rq('env_add', { name: 'qa', inject_as: 'LOCKET_TOKEN' }, human())), 'invalid_request')
    expectError(await h.core.handle(rq('env_add', { name: 'qa', inject_as: '__LOCKET_RUN_ENV' }, human())), 'invalid_request')
    expect(expectType(await h.core.handle(rq('env_add', { name: 'qa', inject_as: 'APP_ENV' }, human())), 'needs_unlock')).toMatchObject({ reason: 'admin', canGrant: false, env: 'qa', detail: 'adds environment qa to api (APP_ENV=qa)' })
    expectError(await h.core.handle(rq('env_update', { name: 'qa', inject_as: 'X' }, human())), 'unknown_env')
    expect(expectType(await h.core.handle(rq('env_update', { name: 'staging', inject_as: null }, human())), 'needs_unlock').detail).toBe('removes the inject_as of staging in api')
    expectError(await h.core.handle(rq('env_default', { env: 'qa' }, human())), 'unknown_env')
    expect(expectType(await h.core.handle(rq('env_default', { env: 'prod' }, human())), 'needs_unlock')).toMatchObject({ env: 'prod', detail: 'sets the default of api to prod' })
    expect(expectType(await h.core.handle(rq('env_default', { env: null }, human())), 'needs_unlock')).toMatchObject({ env: null, detail: 'clears the default of api' })
    const out = expectType(await h.core.handle(rq('env_default', { env: 'dev', auth: { passphrase: PW } }, human())), 'project')
    expect(out.project.default_env).toBe('dev')
    expect(expectType(await h.core.handle(run()), 'needs_unlock').env).toBe('dev')
  })

  it('env_remove: refused with entries unless deleteEntries; clears the default; revokes that environment\'s grants and tokens', async () => {
    const h = await harness(world)
    const e = expectError(await h.core.handle(rq('env_remove', { name: 'staging' }, human())), 'invalid_request', 'staging still has 3 entries in api')
    expect(e.hints).toEqual(['locket env rm staging --yes  # deletes them too'])
    await makeRunGrant(h.core)
    expect(expectType(await h.core.handle(rq('env_remove', { name: 'staging', deleteEntries: true }, human())), 'needs_unlock').detail).toBe('removes environment staging from api and its 3 entries')
    const out = expectType(await h.core.handle(rq('env_remove', { name: 'staging', deleteEntries: true, auth: { passphrase: PW } }, human())), 'project')
    expect(out.project.default_env).toBeNull()
    expect(out.project.environments.map(x => x.name)).toEqual(['prod', 'dev'])
    expect(h.core.grantCount).toBe(0)
  })

  it('env_rename re-encrypts, the default follows, grants for the old name end whatever the save did; audited FROM→TO', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(rq('env_rename', { from: 'qa', to: 'x' }, human())), 'unknown_env')
    expectError(await h.core.handle(rq('env_rename', { from: 'staging', to: 'staging' }, human())), 'invalid_request', 'environment staging is already called staging')
    expectError(await h.core.handle(rq('env_rename', { from: 'staging', to: 'dev' }, human())), 'exists', 'environment dev already exists in api')
    await makeRunGrant(h.core)
    const nu = expectType(await h.core.handle(rq('env_rename', { from: 'staging', to: 'stage' }, human())), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'admin', env: 'staging', names: ['API_KEY', 'DB_URL', 'STRIPE_KEY'], detail: 'renames staging to stage in api' })
    const out = expectType(await h.core.handle(rq('env_rename', { from: 'staging', to: 'stage', auth: { passphrase: PW } }, human())), 'project')
    expect(out.project.default_env).toBe('stage')
    expect(h.core.grantCount).toBe(0)
    expect(h.audits.at(-1)).toMatchObject({ op: 'env_rename', outcome: 'prompt', detail: 'staging→stage' })
    const r = expectType(await h.core.handle(run({ auth: { passphrase: PW } })), 'run')
    expect(r.env).toBe('stage')
    expect(Object.fromEntries(r.values.map(x => [x.name, unb64(x.value)]))).toEqual(VALUES.api.staging)
  })

  it('copy_value: validation, detail, never covered; an existing target keeps its id', async () => {
    const h = await harness(world)
    const cp = (f: Partial<Parameters<typeof rq<'copy_value'>>[1]>) => rq('copy_value', { name: 'API_KEY', from: 'staging', to: 'dev', ...f }, human())
    expectError(await h.core.handle(cp({ from: 'qa' })), 'unknown_env')
    expectError(await h.core.handle(cp({ name: 'NOPE' })), 'not_found', 'no entry named NOPE in api')
    expectError(await h.core.handle(cp({ to: 'staging' })), 'invalid_request', 'cannot copy API_KEY from api [staging] to itself')
    const ex = expectError(await h.core.handle(cp({ name: 'DB_URL' })), 'exists', 'DB_URL already has a dev entry in api')
    expect(ex.hints).toEqual(['locket cp DB_URL --from staging --to dev --replace'])
    await makeWriteGrant(h.core)
    const nu = expectType(await h.core.handle(cp({})), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'admin', canGrant: false, project: { id: world.ids.api }, env: 'staging', detail: 'copies API_KEY from api [staging] to api [dev]' })
    const out = expectType(await h.core.handle(cp({ name: 'DB_URL', replace: true, auth: { passphrase: PW } })), 'project')
    expect(out.project.entries.find(e => e.env === 'dev' && e.name === 'DB_URL')?.id).toBe(world.entryIds['api/dev/DB_URL'])
    expect(JSON.stringify(out)).not.toContain(b64(VALUES.api.staging.DB_URL))
    const other = expectType(await h.core.handle(rq('copy_value', { name: 'OPENAI_API_KEY', from: 'prod', to: 'staging', project: { name: 'global' }, toProject: { name: 'api' }, auth: { passphrase: PW } }, human())), 'project')
    expect(other.project.name).toBe('api')
    const r = expectType(await h.core.handle(run({ only: ['OPENAI_API_KEY'], auth: { passphrase: PW } })), 'run')
    expect(unb64(r.values[0]!.value)).toBe(VALUES.global.prod.OPENAI_API_KEY)
  })

  it('settings_update: scalars and lists; the agent lists only from a grant-eligible requester, detail with − and +', async () => {
    const h = await harness(world)
    expectError(await h.core.handle(rq('settings_update', { settings: {} }, human())), 'invalid_request', 'no settings to change')
    expectError(await h.core.handle(rq('settings_update', { settings: { agent_idle_minutes: 0 } }, human())), 'invalid_request')
    const lists = { agent_executables: [...DEFAULT_SETTINGS.agent_executables.filter(x => x !== 'claude'), 'myagent'] }
    for (const kind of ['claude', 'claudeNpm', 'marker', 'no_helper', 'link_broken'] as const) {
      expectError(await h.core.handle(rq('settings_update', { settings: lists, auth: { passphrase: PW } }, callerFor(kind))), 'invalid_request',
        'the agent lists can be changed only by a verified process with no AI agent in its chain')
      expectError(await h.core.handle(rq('settings_update', { settings: { agent_env_markers: [] }, auth: { passphrase: PW } }, callerFor(kind))), 'invalid_request')
      // Scalars and an unchanged list are fine for anyone (a fresh approval still).
      expect(expectType(await h.core.handle(rq('settings_update', { settings: { agent_idle_minutes: 45, agent_executables: [...DEFAULT_SETTINGS.agent_executables] } }, callerFor(kind))), 'needs_unlock').detail).toBe('settings: agent_idle_minutes=45')
    }
    const nu = expectType(await h.core.handle(rq('settings_update', { settings: { ...lists, agent_env_markers: DEFAULT_SETTINGS.agent_env_markers.filter(m => m !== 'CLAUDECODE=1'), lock_on_sleep: false } }, human())), 'needs_unlock')
    expect(nu).toMatchObject({ reason: 'admin', op: 'settings_update', project: null, env: null, canGrant: false })
    expect(nu.detail).toBe('settings: lock_on_sleep=false, agents: −claude +myagent, agent markers: −CLAUDECODE=1')
    const st = expectType(await h.core.handle(rq('settings_update', { settings: lists, auth: { passphrase: PW } }, callerFor('window'))), 'status')
    expect(st.settings.agent_executables).toContain('myagent')
    expect(st.settings.agent_executables).not.toContain('claude')
    // The new list is in force: the native claude (comm 2.1.319, argv0 claude) is still found by its path fragment.
    expect(expectType(await h.core.handle(run({}, callerFor('claude'))), 'needs_unlock').agent).toBe('claude (4242)')
  })
})

describe('the agent lists in force', () => {
  it("a user-added agent rule applies once the file is verified: in a fresh agent, the approval that verifies it creates no grant for that agent", async () => {
    const h = await harness(world)
    // iTerm2 is in every person's chain here; naming it an agent makes the person in api an "agent".
    await h.core.handle(rq('settings_update', { settings: { agent_executables: [...DEFAULT_SETTINGS.agent_executables, 'iTerm2'] }, auth: { passphrase: PW } }, human()))
    // This agent verified and wrote the file: its lists are in force at once.
    expect(expectType(await h.core.handle(run()), 'needs_unlock')).toMatchObject({ canGrant: false, agent: 'iTerm2 (5000)' })
    await h.core.close()
    // A fresh agent has not verified the file yet: detection uses DEFAULT_SETTINGS' lists plus the file's own
    // (review-v2 F2/F3), so the user-added agent is known before the approval: no grant is offered...
    const core = await createAgentCore({ home: h.home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, peerIdentity: new FakePeerProvider() as never, exitWatcher: null })
    try {
      expect(expectType(await core.handle(run()), 'needs_unlock')).toMatchObject({ canGrant: false, agent: 'iTerm2 (5000)' })
      // ...and none is created by the approval that verifies the file.
      const r = expectType(await core.handle(run({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 } })), 'run')
      expect(r.grant).toBeUndefined()
      expect(core.grantCount).toBe(0)
      expect(expectType(await core.handle(run()), 'needs_unlock')).toMatchObject({ canGrant: false, agent: 'iTerm2 (5000)' })
    } finally {
      await core.close()
    }
  })

  it('review-v2 F2: in a fresh agent, a user-added agent cannot take itself (or another agent) off the agent lists', async () => {
    const h = await harness(world)
    const withIterm = [...DEFAULT_SETTINGS.agent_executables, 'iTerm2']
    await h.core.handle(rq('settings_update', { settings: { agent_executables: withIterm, agent_env_markers: [...DEFAULT_SETTINGS.agent_env_markers, 'MY_AGENT=1'] }, auth: { passphrase: PW } }, human()))
    await h.core.close()
    // A fresh agent: nothing live, the file not verified yet. Every person's chain here has iTerm2, now an agent.
    const core = await createAgentCore({ home: h.home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, peerIdentity: new FakePeerProvider() as never, exitWatcher: null })
    try {
      const msg = 'the agent lists can be changed only by a verified process with no AI agent in its chain'
      expectError(await core.handle(rq('settings_update', { settings: { agent_executables: [...DEFAULT_SETTINGS.agent_executables] }, auth: { passphrase: PW } }, human())), 'invalid_request', msg)
      expectError(await core.handle(rq('settings_update', { settings: { agent_executables: [...DEFAULT_SETTINGS.agent_executables] } }, human())), 'invalid_request', msg)
      expectError(await core.handle(rq('settings_update', { settings: { agent_env_markers: [...DEFAULT_SETTINGS.agent_env_markers] }, auth: { passphrase: PW } }, human())), 'invalid_request', msg)
    } finally {
      await core.close()
    }
    const file = await diskFile(h.home)
    expect(file.settings.agent_executables).toContain('iTerm2')
    expect(file.settings.agent_env_markers).toContain('MY_AGENT=1')
  })

  it('review-v2 F2: a fresh agent reads identities with the marker specs of the file too, from its first request', async () => {
    const h = await harness(world)
    await h.core.handle(rq('settings_update', { settings: { agent_env_markers: [...DEFAULT_SETTINGS.agent_env_markers, 'MY_AGENT=1'] }, auth: { passphrase: PW } }, human()))
    await h.core.close()
    const peer = new FakePeerProvider()
    const core = await createAgentCore({ home: h.home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, peerIdentity: peer as never, exitWatcher: null })
    try {
      await core.handle(run())
      expect(peer.calls[0]!.markers).toEqual([...DEFAULT_SETTINGS.agent_env_markers, 'MY_AGENT=1'])
    } finally {
      await core.close()
    }
  })
})

describe('describe_dir (§10)', () => {
  it('remembers the source checkout even when the daemon starts outside a repository', async () => {
    const sourceRepo = await detectRepo(path.dirname(fileURLToPath(import.meta.url)))
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue('/')
    try {
      const h = await harness(world)
      const hints = await fs.readFile(pathsFor(h.home).projectDirectories, 'utf8').catch(() => null)
      if (sourceRepo === null) expect(hints).toBeNull()
      else expect(JSON.parse(hints!).repositories).toContainEqual(sourceRepo)
    } finally { cwd.mockRestore() }
  })

  it('remembers a selected repository for project_directory, persists it across restart, and does not audit or authenticate', async () => {
    const h = await harness(world)
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-picker-repo-'))
    try {
      await fs.mkdir(path.join(repoDir, '.git'))
      await fs.writeFile(path.join(repoDir, '.git', 'config'), '[remote "origin"]\nurl = git@github.com:acme/api.git\n')
      await fs.mkdir(path.join(repoDir, 'nested'))
      const real = await fs.realpath(repoDir)
      const list = expectType(await h.core.handle(rq('list', {}, callerFor('window'))), 'list')
      const projectId = list.projects.find(p => p.name === 'api')!.id
      const request = rq('project_directory', { project: { id: projectId } }, callerFor('window'))
      expectType(await h.core.handle(rq('describe_dir', { dir: path.join(repoDir, 'nested') }, callerFor('window'))), 'dir')
      expect(await h.core.handle(request)).toEqual({ type: 'project_directory', directory: real })
      expect(h.audits).toEqual([])
      expect(h.peer.calls).toEqual([])
      await h.core.close()
      const restarted = await createAgentCore({ home: h.home, helper: null, peerIdentity: null, exitWatcher: null })
      try {
        expect(await restarted.handle(request)).toEqual({ type: 'project_directory', directory: real })
        await fs.writeFile(path.join(repoDir, '.git', 'config'), '[remote "origin"]\nurl = git@github.com:acme/changed.git\n')
        expect(await restarted.handle(request)).toEqual({ type: 'project_directory', directory: null })
        expectError(await restarted.handle(rq('project_directory', { project: { id: 'missing' } }, callerFor('window'))), 'not_found')
      } finally { await restarted.close() }
    } finally { await fs.rm(repoDir, { recursive: true, force: true }) }
  })

  it('learns a CLI caller checkout for an existing remote project and returns its worktree root', async () => {
    const h = await harness(world)
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-picker-cli-'))
    try {
      const real = await fs.realpath(repoDir)
      await fs.mkdir(path.join(real, '.git'))
      await fs.writeFile(path.join(real, '.git', 'config'), '[remote "origin"]\nurl = git@github.com:acme/api.git\n')
      const caller = human({ cwd: real, repo: { root: real, commonDir: path.join(real, '.git'), identity: REPO_API } })
      const list = expectType(await h.core.handle(rq('list', {}, caller)), 'list')
      const projectId = list.projects.find(p => p.name === 'api')!.id
      expect(await h.core.handle(rq('project_directory', { project: { id: projectId } }, callerFor('window'))))
        .toEqual({ type: 'project_directory', directory: real })
      expect(h.audits).toEqual([])
      expect(h.peer.calls).toEqual([])
    } finally { await fs.rm(repoDir, { recursive: true, force: true }) }
  })

  it('the realpath, its repo, the suggested project and how it resolves; not audited, no identity', async () => {
    const h = await harness(world)
    const repoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-repo-'))
    try {
      await fs.mkdir(path.join(repoDir, '.git'))
      await fs.writeFile(path.join(repoDir, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:acme/fresh.git\n')
      await fs.mkdir(path.join(repoDir, 'sub'))
      const real = await fs.realpath(repoDir)
      const d = expectType(await h.core.handle(rq('describe_dir', { dir: path.join(repoDir, 'sub') }, callerFor('window'))), 'dir')
      expect(d).toEqual({
        type: 'dir', dir: path.join(real, 'sub'), repo: { identity: 'github.com/acme/fresh', commonDir: path.join(real, '.git'), root: real },
        suggestion: { name: 'fresh', scope: { kind: 'repo', identity: 'github.com/acme/fresh' } },
        resolved: { kind: 'none', create: { name: 'fresh', scope: { kind: 'repo', identity: 'github.com/acme/fresh' } } },
      })
      const plain = expectType(await h.core.handle(rq('describe_dir', { dir: os.tmpdir() }, callerFor('window'))), 'dir')
      const tmpReal = await fs.realpath(os.tmpdir())
      expect(plain.repo).toBeNull()
      expect(plain.suggestion).toEqual({ name: path.basename(tmpReal), scope: { kind: 'repo', identity: `dir:${path.join(tmpReal, '.git')}` } })
      expect(plain.resolved).toEqual({ kind: 'none', create: null })
      expect(expectType(await h.core.handle(rq('describe_dir', { dir: '/' }, callerFor('window'))), 'dir').suggestion?.scope).toEqual({ kind: 'repo', identity: 'dir:/.git' })
      expectError(await h.core.handle(rq('describe_dir', { dir: 'relative/dir' }, callerFor('window'))), 'invalid_request')
      expectError(await h.core.handle(rq('describe_dir', { dir: path.join(repoDir, 'missing') }, callerFor('window'))), 'not_found')
      expectError(await h.core.handle(rq('describe_dir', { dir: path.join(repoDir, '.git', 'config') }, callerFor('window'))), 'not_found')
      expect(h.audits).toEqual([])
      expect(h.peer.calls).toEqual([])
    } finally {
      await fs.rm(repoDir, { recursive: true, force: true })
    }
  })
})

// ---------------------------------------------------------------------------

const realSetTimeout = globalThis.setTimeout
const realSleep = (ms: number) => new Promise<void>(resolve => { realSetTimeout(resolve, ms) })
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await realSleep(20)
  }
}

describe('vault key lifetime and idle exit (§9.6)', () => {
  for (const [label, minutes] of [['an "until this session exits"', 'session'], ['a 30-day', 43_200]] as const) {
    it(`${label} token outlives agent_idle_minutes (fake timers) and ends on a lock event; then the agent idles out`, async () => {
      const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-ev-'))
      const events = path.join(scratch, 'events')
      await fs.writeFile(events, '')
      try {
        const h = await harness(world, { helper: true, mode: 'token', extraEnv: { FAKE_HELPER_EVENTS: events }, agent: { idleMs: undefined } })
        let closed = false
        void h.core.closed.then(() => { closed = true })
        const token = await makeToken(h, 'claude', { minutes })
        const withToken = rq('run', { token }, callerFor('claude'))
        await until(async () => expectType(await h.core.handle({ type: 'status', v: V }), 'status').watch === 'ready', 'the lock watch')

        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        expectType(await h.core.handle(rq('grants_list', {}, human())), 'grants')   // re-arms the idle timer on the fake clock
        for (let i = 0; i < 5; i++) {
          h.clock.now += 31 * 60_000
          await vi.advanceTimersByTimeAsync(31 * 60_000)          // agent_idle_minutes is 30
        }
        expect(closed).toBe(false)
        expect(h.core.tokenCount).toBe(1)
        expect(expectType(await h.core.handle(withToken), 'run').outcome).toBe('token')

        await fs.appendFile(events, 'screen_locked\n')
        await until(() => h.core.tokenCount === 0, 'the lock event')
        const e = expectError(await h.core.handle(withToken), 'token_invalid', 'LOCKET_TOKEN ended when the vault locked')
        expect(exitCodeFor(e.code)).toBe(7)
        expect(h.audits.some(a => a.op === 'lock' && a.outcome === 'none' && a.detail === 'screen_locked')).toBe(true)

        await vi.advanceTimersByTimeAsync(31 * 60_000)
        await until(() => closed, 'the idle exit')
      } finally {
        vi.useRealTimers()
        await fs.rm(scratch, { recursive: true, force: true })
      }
    })
  }

  it('a grant keeps the agent and K alive past the idle time; once it expires the agent idles out (fake timers)', async () => {
    const h = await harness(world, { agent: { idleMs: undefined } })
    let closed = false
    void h.core.closed.then(() => { closed = true })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await h.core.handle(run({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 240 } }))
    h.clock.now += 31 * 60_000
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(closed).toBe(false)
    expect(expectType(await h.core.handle(run()), 'run').outcome).toBe('grant')
    h.clock.now += 240 * 60_000
    await vi.advanceTimersByTimeAsync(240 * 60_000)
    expect(h.core.grantCount).toBe(0)
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    await until(() => closed, 'the idle exit')
  })

  it('lock revokes every grant and token and zeroes K; grant_revoke by id, or a not_found', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    await makeWriteGrant(h.core)
    const grants = expectType(await h.core.handle(rq('grants_list', {}, human())), 'grants')
    expect(grants.grants.map(g => g.kind).sort()).toEqual(['run', 'write'])
    expectError(await h.core.handle(rq('grant_revoke', { id: 'nope' }, human())), 'not_found', 'no grant or token with id nope')
    expect(expectType(await h.core.handle(rq('grant_revoke', { id: grants.grants[0]!.id }, human())), 'revoked').count).toBe(1)
    expect(expectType(await h.core.handle(rq('lock', {}, human())), 'revoked').count).toBe(1)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status')).toMatchObject({ unlocked: false, grants: [], tokens: [] })
    expect(h.audits.slice(-2).map(a => [a.op, a.outcome, a.detail])).toEqual([['grant_revoke', 'none', grants.grants[0]!.id], ['lock', 'none', '1 revoked']])
  })
})

// ---------------------------------------------------------------------------

describe('tampering, rollback and failed saves (§10, §11)', () => {
  it('a vault file edited on disk under a live grant → tampered, key zeroed, grants gone, nothing written', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    const file = await diskFile(h.home)
    file.projects[0]!.scopes[0] = { kind: 'repo', identity: 'dir:/evil/.git' }
    await fs.writeFile(pathsFor(h.home).vault, JSON.stringify(file, null, 2))
    expectError(await h.core.handle(run()), 'tampered')
    expect(h.core.grantCount).toBe(0)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
  })

  it('an in-place edit that restores mtime, size and inode is still noticed (ctime) and refused as tampered', async () => {
    const h = await harness(world)
    const vp = pathsFor(h.home).vault
    const t = Math.floor(Date.now() / 1000) - 60
    await fs.utimes(vp, t, t)
    await makeRunGrant(h.core)
    const before = await fs.stat(vp)
    const text = await fs.readFile(vp, 'utf8')
    const edited = text.replace('"identity": "github.com/acme/other"', '"identity": "github.com/acme/othe_"')   // same length
    expect(edited).not.toBe(text)
    expect(edited.length).toBe(text.length)
    await fs.writeFile(vp, edited)
    await fs.utimes(vp, t, t)
    const after = await fs.stat(vp)
    expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs])
    expectError(await h.core.handle(run()), 'tampered')
    expect(h.core.grantCount).toBe(0)
  })

  it('rolling back to an older authentic copy → tampered (revision check)', async () => {
    const h = await harness(world)
    const old = await fs.readFile(pathsFor(h.home).vault)
    await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), auth: { passphrase: PW } }, human()))
    await fs.writeFile(pathsFor(h.home).vault, old)
    expectError(await h.core.handle(rq('list', {}, human())), 'tampered', 'vault integrity check failed: the vault file was rolled back to an older revision')
  })

  it('README Limits: the newest revision is kept in memory only, so an agent started after an exit accepts an older copy', async () => {
    const h = await harness(world)
    const vp = pathsFor(h.home).vault
    const old = await fs.readFile(vp)
    expectType(await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), auth: { passphrase: PW } }, human())), 'project')
    expectType(await h.core.handle({ type: 'shutdown', v: V }), 'ok')   // `locket agent stop`
    await h.core.close()   // what startAgent's onShutdown does
    await fs.writeFile(vp, old)
    const next = await createAgentCore({ home: h.home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, peerIdentity: new FakePeerProvider() as never, exitWatcher: null })
    try {
      const list = expectType(await next.handle(rq('list', {}, human())), 'list')
      expect(list.projects.find(p => p.name === 'api')!.entries.some(e => e.name === 'NEW_KEY')).toBe(false)
      expectType(await next.handle(run({ auth: { passphrase: PW } })), 'run')   // unlocks it: no tampered error
    } finally {
      await next.close()
    }
  })

  it('README Limits: a running daemon that has not unlocked the vault accepts an older copy; stopping it needs no approval', async () => {
    const h = await harness(world)
    const vp = pathsFor(h.home).vault
    const old = await fs.readFile(vp)
    expectType(await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE), auth: { passphrase: PW } }, human())), 'project')
    const newer = await fs.readFile(vp)
    await h.core.close()
    const audits: string[] = []
    const next = await createAgentCore({
      home: h.home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, peerIdentity: new FakePeerProvider() as never, exitWatcher: null,
      onAudit: e => audits.push(e.op),
    })
    const hasNewKey = async () => {
      const list = expectType(await next.handle(rq('list', {}, human())), 'list')
      return list.projects.find(p => p.name === 'api')!.entries.some(e => e.name === 'NEW_KEY')
    }
    try {
      expect(await hasNewKey()).toBe(true)   // read without unlocking: the revision is not remembered
      await fs.writeFile(vp, old)
      expect(await hasNewKey()).toBe(false)   // older copy accepted while the daemon runs
      await fs.writeFile(vp, newer)
      expectType(await next.handle(run({ auth: { passphrase: PW } })), 'run')   // unlocks the newer copy
      expectType(await next.handle(rq('lock', {}, human())), 'revoked')
      await fs.writeFile(vp, old)
      expectError(await next.handle(rq('list', {}, human())), 'tampered', 'vault integrity check failed: the vault file was rolled back to an older revision')
      // `locket agent stop` sends no caller and no passphrase; the daemon answers ok and audits nothing.
      const before = audits.length
      expectType(await next.handle({ type: 'shutdown', v: V }), 'ok')
      expect(audits.length).toBe(before)
    } finally {
      await next.close()
    }
  })

  it('a corrupted file is io and a vanished one no_vault; status keeps answering', async () => {
    const h = await harness(world)
    await fs.writeFile(pathsFor(h.home).vault, '{"format": 2, "nope": true}')
    expectError(await h.core.handle(rq('list', {}, human())), 'io', 'not a vault file')
    expectType(await h.core.handle({ type: 'status', v: V }), 'status')
    await fs.rm(pathsFor(h.home).vault)
    expectError(await h.core.handle(rq('list', {}, human())), 'no_vault', 'no vault; run `locket setup`')
  })

  it('a write whose save fails changes nothing: io, and the agent serves the file on disk again', async () => {
    const h = await harness(world)
    await makeWriteGrant(h.core)
    await fs.chmod(h.home, 0o500)
    try {
      expectError(await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE) }, human())), 'io')
    } finally {
      await fs.chmod(h.home, 0o700)
    }
    const list = expectType(await h.core.handle(rq('list', {}, human())), 'list')
    expect(list.projects.find(p => p.name === 'api')!.entries.some(e => e.name === 'NEW_KEY')).toBe(false)
    expect(h.core.grantCount).toBe(1)
    expectType(await h.core.handle(rq('set', { name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE) }, human())), 'project')
  })
})

describe('protocol, serialization, setup, passphrase', () => {
  it('protocol mismatch and malformed requests → invalid_request, never a throw; one log line each, never a body', async () => {
    const h = await harness(world)
    expectError(await h.core.handle({ type: 'status', v: 1 } as unknown as Request), 'invalid_request', 'protocol v1 != v2')
    expect(JSON.parse(await h.core.handleLine('{nope'))).toMatchObject({ type: 'error', code: 'invalid_request', message: 'invalid request: not valid JSON' })
    expectError(await h.core.handle({ type: 'run', v: V } as unknown as Request), 'invalid_request')
    expectError(await h.core.handle({ type: 'frobnicate', v: V } as unknown as Request), 'invalid_request')
    await h.core.handle(run({ auth: { passphrase: PW } }))
    const log = await fs.readFile(pathsFor(h.home).agentLog, 'utf8')
    expect(log.trim().split('\n').map(l => l.split(' ').slice(1).join(' '))).toEqual([
      'invalid error invalid_request', 'invalid error invalid_request', 'invalid error invalid_request', 'invalid error invalid_request', 'run run',
    ])
  })

  it('concurrent requests are serialized and all answered', async () => {
    const h = await harness(world)
    const out = await Promise.all([
      h.core.handle(rq('set', { name: 'A1', value: b64('one-value-01'), auth: { passphrase: PW } }, human())),
      h.core.handle(rq('set', { name: 'A2', value: b64('two-value-02'), auth: { passphrase: PW } }, human())),
      h.core.handle(rq('list', {}, human())),
    ])
    expect(out.map(r => r.type)).toEqual(['project', 'project', 'list'])
    const list = expectType(await h.core.handle(rq('list', {}, human())), 'list')
    expect(list.projects.find(p => p.name === 'api')!.entries.filter(e => /^A\d$/.test(e.name)).map(e => e.name)).toEqual(['A1', 'A2'])
  })

  it('setup: refuses an empty passphrase, creates a format-2 vault with no projects, then vault_exists', async () => {
    const h = await harness(null)
    expectError(await h.core.handle(run()), 'no_vault')
    expectError(await h.core.handle({ type: 'setup', v: V, caller: human(), passphrase: '' }), 'invalid_request')
    expect(await h.core.handle({ type: 'setup', v: V, caller: human(), passphrase: PW })).toEqual({ type: 'setup', touch_id: 'unavailable', detail: 'helper not installed' })
    const file = await diskFile(h.home)
    expect(file).toMatchObject({ format: 2, projects: [], settings: DEFAULT_SETTINGS })
    expectError(await h.core.handle({ type: 'setup', v: V, caller: human(), passphrase: PW }), 'vault_exists', 'a vault already exists')
    expect(h.audits.map(a => [a.op, a.outcome, a.detail])).toEqual([
      ['run', 'error', 'no_vault'], ['setup', 'error', 'invalid_request'], ['setup', 'prompt', 'touch_id unavailable'], ['setup', 'error', 'vault_exists'],
    ])
  })

  it('passphrase_change: wrong current → bad_passphrase; right → ok, the old one fails, backups purged; a live grant survives', async () => {
    const h = await harness(world)
    await makeRunGrant(h.core)
    expectError(await h.core.handle(rq('passphrase_change', { current: WRONG_PW, next: 'new passphrase 1' }, human())), 'bad_passphrase')
    sensitive('new passphrase 1')
    await h.core.handle(rq('set', { name: 'X1', value: b64('backup-maker-01'), auth: { passphrase: PW } }, human()))
    expect((await fs.readdir(pathsFor(h.home).backups)).length).toBeGreaterThan(0)
    expectType(await h.core.handle(rq('passphrase_change', { current: PW, next: 'new passphrase 1' }, human())), 'ok')
    expect(await fs.readdir(pathsFor(h.home).backups)).toEqual([])
    expectError(await h.core.handle(run({ env: 'prod', auth: { passphrase: PW } })), 'bad_passphrase')
    expect(expectType(await h.core.handle(run({ env: 'prod', auth: { passphrase: 'new passphrase 1' } })), 'run').outcome).toBe('prompt')
    expect(h.core.grantCount).toBe(1)
  })

  it('a new passphrase needs 8 characters (code points of its NFC form), checked by the agent before any key work', async () => {
    const h = await harness(null)
    const setup = (passphrase: string) => h.core.handle({ type: 'setup', v: V, caller: human(), passphrase })
    expectError(await setup('short'), 'invalid_request', 'passphrase must be at least 8 characters')
    expectError(await setup('1234567'), 'invalid_request', 'passphrase must be at least 8 characters')
    // Seven characters, more than eight UTF-16 units or bytes: still too short.
    expectError(await setup('🔑🔑🔑🔑🔑🔑🔑'), 'invalid_request', 'passphrase must be at least 8 characters')
    // e + COMBINING ACUTE is one character once NFC-normalized (é): 7 here.
    expectError(await setup('cafe\u0301abc'), 'invalid_request', 'passphrase must be at least 8 characters')
    await expect(fs.access(pathsFor(h.home).vault)).rejects.toThrow()
    expect(exitCodeFor('invalid_request')).toBe(2)
    // Eight code points pass (the CLI's count); the app's grapheme count is never higher, so it asks for no less.
    expect(await setup('cafe\u0301abcd')).toMatchObject({ type: 'setup' })
    expect(h.audits.map(a => [a.op, a.outcome, a.detail])).toEqual([
      ['setup', 'error', 'invalid_request'], ['setup', 'error', 'invalid_request'], ['setup', 'error', 'invalid_request'],
      ['setup', 'error', 'invalid_request'], ['setup', 'prompt', 'touch_id unavailable'],
    ])
  })

  it('passphrase_change: a short new passphrase is refused before the current one is checked; unlocking never measures length', async () => {
    const h = await harness(world)
    const before = await fs.readFile(pathsFor(h.home).vault, 'utf8')
    expectError(await h.core.handle(rq('passphrase_change', { current: PW, next: 'short' }, human())), 'invalid_request',
      'new passphrase must be at least 8 characters')
    expectError(await h.core.handle(rq('passphrase_change', { current: WRONG_PW, next: 'x' }, human())), 'invalid_request',
      'new passphrase must be at least 8 characters')
    expectError(await h.core.handle(rq('passphrase_change', { current: PW, next: '' }, human())), 'invalid_request', 'new passphrase must not be empty')
    expect(await fs.readFile(pathsFor(h.home).vault, 'utf8')).toBe(before)
    expect(expectType(await h.core.handle(run({ env: 'prod', auth: { passphrase: PW } })), 'run').outcome).toBe('prompt')
  })

  it('a vault whose passphrase is shorter than 8 characters (made before the check) still unlocks and can change it', async () => {
    const h = await harness(null)
    const short = 'pw-1234'
    const { vault, key } = await Vault.create(Buffer.from(short), { scrypt: SCRYPT_TEST, now: () => T0 })
    await vault.save(pathsFor(h.home).vault, pathsFor(h.home).backups)
    zero(key)
    vault.lock()
    const scopes = [{ kind: 'repo' as const, identity: 'dir:/work/p1/.git' }]
    expectType(await h.core.handle(rq('project_add', { name: 'p1', scopes, auth: { passphrase: short } }, human())), 'project')
    sensitive('a longer passphrase')
    expectType(await h.core.handle(rq('passphrase_change', { current: short, next: 'a longer passphrase' }, human())), 'ok')
    expectError(await h.core.handle(rq('env_add', { name: 'qa', project: { name: 'p1' }, auth: { passphrase: short } }, human())), 'bad_passphrase')
    expectType(await h.core.handle(rq('env_add', { name: 'qa', project: { name: 'p1' }, auth: { passphrase: 'a longer passphrase' } }, human())), 'project')
  })

  it('shutdown answers ok then calls onShutdown; close() is idempotent and ends every grant', async () => {
    let shut = 0
    const h = await harness(world, { agent: { onShutdown: () => { shut++ } } })
    await makeRunGrant(h.core)
    expectType(await h.core.handle({ type: 'shutdown', v: V }), 'ok')
    await new Promise(r => setImmediate(r))
    expect(shut).toBe(1)
    await h.core.close()
    await h.core.close()
    expect(h.core.grantCount).toBe(0)
    expectError(await h.core.handle(rq('list', {}, human())), 'agent_unavailable', 'the agent is shutting down')
  })
})

// ---------------------------------------------------------------------------

function send(socketPath: string, line: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect(socketPath)
    let buf = ''
    s.setEncoding('utf8')
    s.on('data', (d: string) => { buf += d })
    s.on('end', () => resolve(buf))
    s.on('error', reject)
    s.write(line + '\n')
  })
}

describe('startAgent (the socket)', () => {
  const handles: AgentHandle[] = []
  afterEach(async () => {
    for (const hd of handles.splice(0)) await hd.close()
  })
  async function start(home: string, peer?: FakePeerProvider) {
    const hd = await startAgent({ home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, idleMs: 60_000, peerIdentity: (peer ?? new FakePeerProvider()) as never, exitWatcher: null })
    handles.push(hd)
    return hd
  }

  it('listens on a 0600 socket, writes the pid file, answers one line and ends the connection', async () => {
    const home = await homeWith(world)
    const hd = await start(home)
    expect((await fs.stat(hd.socketPath)).mode & 0o777).toBe(0o600)
    expect((await fs.readFile(pathsFor(home).pidFile, 'utf8')).trim()).toBe(String(process.pid))
    const out = JSON.parse(await send(hd.socketPath, JSON.stringify({ type: 'status', v: V }))) as Response
    expect(out.type).toBe('status')
  })

  it('identify gets the accepted socket itself, before the request is queued', async () => {
    const home = await homeWith(world)
    const peer = new FakePeerProvider()
    const hd = await start(home, peer)
    const out = JSON.parse(await send(hd.socketPath, JSON.stringify(run()))) as Response
    expect(out).toMatchObject({ type: 'needs_unlock', verified: true, canGrant: true })
    expect(peer.calls).toHaveLength(1)
    expect(peer.calls[0]!.conn).toBeInstanceOf(net.Socket)
    expect(peer.calls[0]!.callerPid).toBe(callerFor('human').pid)
    await send(hd.socketPath, JSON.stringify(rq('list', {}, human())))
    expect(peer.calls).toHaveLength(1)
  })

  it('a second startAgent on the same home sees the live agent; a stale socket file is replaced', async () => {
    const home = await homeWith(world)
    const a = await start(home)
    const b = await start(home)
    await b.closed
    expect(JSON.parse(await send(a.socketPath, JSON.stringify({ type: 'status', v: V }))).type).toBe('status')
    await a.close()
    await fs.writeFile(pathsFor(home).socket, 'stale')
    const c = await start(home)
    expect(JSON.parse(await send(c.socketPath, JSON.stringify({ type: 'status', v: V }))).type).toBe('status')
  })

  it('a shutdown over the wire stops the server after answering; close() removes the socket and the pid file', async () => {
    const home = await homeWith(world)
    const hd = await start(home)
    expect(JSON.parse(await send(hd.socketPath, JSON.stringify({ type: 'shutdown', v: V })))).toEqual({ type: 'ok' })
    await hd.closed
    await expect(fs.stat(hd.socketPath)).rejects.toThrow()
    await expect(fs.stat(pathsFor(home).pidFile)).rejects.toThrow()
  })

  it("close() never unlinks a successor's socket; it leaves a pid file that belongs to someone else alone", async () => {
    const home = await homeWith(world)
    const p = pathsFor(home)
    const a = await start(home)
    await a.close()
    const b = await start(home)                       // a successor bound the same path
    await a.close()                                   // idempotent, and B's socket stays
    expect((await fs.stat(p.socket)).isSocket()).toBe(true)
    expect(JSON.parse(await send(b.socketPath, JSON.stringify({ type: 'status', v: V }))).type).toBe('status')
    await fs.writeFile(p.pidFile, '999999\n')
    await b.close()
    expect((await fs.readFile(p.pidFile, 'utf8')).trim()).toBe('999999')
  })

  it('the idle timeout stops the server when no grant or token is live', async () => {
    const home = await homeWith(world)
    const hd = await startAgent({ home, now: () => T0, scrypt: SCRYPT_TEST, helper: null, idleMs: 40, peerIdentity: new FakePeerProvider() as never, exitWatcher: null })
    handles.push(hd)
    await expect(Promise.race([hd.closed, new Promise((_, reject) => setTimeout(() => reject(new Error('did not close')), 3000))])).resolves.toBeUndefined()
    await expect(fs.stat(pathsFor(home).socket)).rejects.toThrow()
  })

  it('a client that disconnects while its request waits is skipped (never audited); a queued lock still happens', async () => {
    const home = await homeWith(world)
    const peer = new FakePeerProvider()
    const hd = await start(home, peer)
    const release = peer.hold()
    const first = send(hd.socketPath, JSON.stringify(run()))           // holds the mutex while its identity is read
    const gone = net.connect(hd.socketPath)
    gone.on('error', () => undefined)
    gone.write(JSON.stringify(run({ auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 } })) + '\n')
    const goneLock = net.connect(hd.socketPath)
    goneLock.on('error', () => undefined)
    goneLock.write(JSON.stringify(rq('lock', {}, human())) + '\n')
    await new Promise(r => setTimeout(r, 50))
    gone.destroy()
    goneLock.destroy()
    await new Promise(r => setTimeout(r, 50))
    release()
    expect(JSON.parse(await first).type).toBe('needs_unlock')
    await new Promise(r => setTimeout(r, 100))
    const audit = await readAudit(pathsFor(home).audit)
    expect(audit.map(a => a.op)).toEqual(['lock'])
    const log = await fs.readFile(pathsFor(home).agentLog, 'utf8')
    expect(log).toContain('run skipped: client gone')
  })

  it('an agent held by an open request is busy, not absent, and a stop its client gave up on still ends it afterwards', async () => {
    const home = await homeWith(world)
    const peer = new FakePeerProvider()
    const hd = await start(home, peer)
    const release = peer.hold()
    const first = send(hd.socketPath, JSON.stringify(run()))
    await new Promise(r => setTimeout(r, 50))
    expect(await AgentClient.presence({ home, timeoutMs: 150 })).toBe('busy')
    const client = await AgentClient.connect({ home, autoStart: false, timeoutMs: 150 })
    await expect(client.request({ type: 'shutdown', v: V })).rejects.toThrow('did not answer')
    release()
    expect(JSON.parse(await first).type).toBe('needs_unlock')
    await expect(Promise.race([hd.closed, new Promise((_, reject) => setTimeout(() => reject(new Error('did not close')), 3000))])).resolves.toBeUndefined()
    expect(await AgentClient.presence({ home, timeoutMs: 150 })).toBe('none')
  })

  it('a connection that never sends a newline does not block other clients or close()', async () => {
    const home = await homeWith(world)
    const hd = await start(home)
    const idle = net.connect(hd.socketPath)
    idle.on('error', () => undefined)
    idle.write('{"type": "status"')
    expect(JSON.parse(await send(hd.socketPath, JSON.stringify({ type: 'status', v: V }))).type).toBe('status')
    await hd.close()
    idle.destroy()
  })
})

describe('the leak check itself', () => {
  it('catches a value, a passphrase or a token (or its base64) written to the agent log or the audit', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-leak-'))
    try {
      const token = sensitive(`locket_${'Z'.repeat(43)}`)
      for (const [file, text] of [
        ['agent.log', `2026-11-08 run run ${VALUES.api.prod.DB_URL}\n`],
        ['audit.jsonl', JSON.stringify({ detail: b64(PW) }) + '\n'],
        ['agent.log', `token ${token}\n`],
      ] as const) {
        await fs.writeFile(path.join(dir, file), text)
        await expect(assertNoLeaks(dir)).rejects.toThrow(/contains a secret string/)
        await fs.rm(path.join(dir, file))
      }
      await fs.writeFile(path.join(dir, 'agent.log'), '2026-11-08 run run\n')
      await expect(assertNoLeaks(dir)).resolves.toBeUndefined()
      expect(SENSITIVE.has(PW) && SENSITIVE.has(WRITTEN.NEW_VALUE) && SENSITIVE.has(token)).toBe(true)
    } finally {
      await fs.rm(dir, { recursive: true, force: true })
    }
  })
})
