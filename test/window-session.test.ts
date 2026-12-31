/** Native app editing authorization is process-bound and never authorizes secret delivery or CLI requests. */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { WINDOW_SESSION_FALLBACK_MS } from '../src/agent/server.js'
import type { Request } from '../src/protocol.js'
import type { PeerIdentity, PeerIdentityProvider } from '../src/types.js'
import { requestSchema } from '../src/schemas.js'
import { CLAUDE_NATIVE, WINDOW, refOf, verified } from './fixtures/fake-peer.js'
import {
  PW, WRONG_PW, V, WRITTEN, b64, buildWorld, callerFor, cleanup, expectError, expectType, harness,
  human, makeRunGrant, rq,
} from './helpers/authz.js'
import type { Harness, World } from './helpers/authz.js'

let world: World
let worldDir: string
beforeAll(async () => {
  worldDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-window-world-'))
  world = await buildWorld(worldDir)
})
afterAll(async () => { await fs.rm(worldDir, { recursive: true, force: true }) })
afterEach(async () => { await cleanup() })

const caller = callerFor('window')
const project = { name: 'api' }
const trusted = () => ({ ...structuredClone(WINDOW), nativeWindow: true as const })
const status = (h: Harness) => h.core.handle(rq('window_session_status', {}, caller)).then(r => expectType(r, 'window_session'))
const write = () => rq('update_entry', { project, env: 'staging', name: 'DB_URL', notes: 'changed in the app' }, caller)
function trust(h: Harness): void { h.peer.set(caller.pid, trusted()) }
async function unlock(h: Harness, passphrase = true): Promise<void> {
  expectType(await h.core.handle(rq('window_session', passphrase ? { auth: { passphrase: PW } } : {}, caller)), 'window_session')
}
async function calls(h: Harness): Promise<Array<{ sub: string; request: Record<string, unknown> }>> {
  const text = await fs.readFile(h.helperLog, 'utf8').catch(() => '')
  return text.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
}
async function approvals(h: Harness): Promise<Array<Record<string, unknown>>> {
  return (await calls(h)).filter(c => c.sub === 'se-agree').map(c => c.request)
}
async function waitFor(test: () => boolean | Promise<boolean>): Promise<void> {
  for (let i = 0; i < 150; i++) {
    if (await test()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for fixture event')
}

describe('native app edit session authorization', () => {
  it('installs the skill only in the selected project’s checkout from an unlocked app', async () => {
    const h = await harness(world)
    const checkout = await fs.mkdtemp(path.join(worldDir, 'checkout-'))
    const req = rq('install_agent_skill', { project: { id: world.ids.api }, dir: checkout }, caller)
    await fs.mkdir(path.join(checkout, '.git'))
    await fs.writeFile(path.join(checkout, '.git/config'), '[remote "origin"]\n url = git@github.com:acme/api.git\n')
    trust(h)
    expectError(await h.core.handle(req), 'denied')
    await unlock(h)
    expectError(await h.core.handle({ ...req, caller: human() }), 'denied')
    expectError(await h.core.handle({ ...req, project: { id: world.ids.other } }), 'invalid_scope')
    expect(await fs.readdir(checkout)).toEqual(['.git'])
    expect(await h.core.handle(req)).toMatchObject({ type: 'skill_installed', directory: await fs.realpath(checkout), created: 2 })
    expect(await fs.readFile(path.join(checkout, '.agents/skills/locket/SKILL.md'), 'utf8')).toContain('locket skill show')
    expect(await h.core.handle(req)).toMatchObject({ type: 'skill_installed', created: 0 })
  })

  it('one authentication covers every app edit, across projects and environments, without granting reads', async () => {
    const h = await harness(world, { helper: true })
    trust(h)
    expect(await status(h)).toEqual({ type: 'window_session', available: true, unlocked: false, expiresAt: null })
    await unlock(h, false)
    expect(await status(h)).toEqual({ type: 'window_session', available: true, unlocked: true, expiresAt: null })
    const edits: Request[] = [
      rq('set', { project, env: 'staging', name: 'NEW_KEY', value: b64(WRITTEN.NEW_VALUE) }, caller),
      write(),
      rq('rename', { project, env: 'staging', from: 'NEW_KEY', to: 'RENAMED_KEY' }, caller),
      rq('copy_value', { project, name: 'RENAMED_KEY', from: 'staging', to: 'prod', toProject: { name: 'other' } }, caller),
      rq('import', { project, env: 'dev', entries: [{ name: 'IMPORTED_KEY', value: b64(WRITTEN.NEW_VALUE) }] }, caller),
      rq('update_entry', { project, env: 'dev', name: 'IMPORTED_KEY', toName: 'EDITED_KEY', toEnv: 'staging', value: b64(WRITTEN.NEW_VALUE) }, caller),
      rq('remove', { project, env: 'staging', name: 'RENAMED_KEY' }, caller),
      rq('env_add', { project, name: 'qa' }, caller),
      rq('env_update', { project, name: 'qa', inject_as: 'APP_ENV' }, caller),
      rq('env_rename', { project, from: 'qa', to: 'test' }, caller),
      rq('env_default', { project, env: 'test' }, caller),
      rq('env_remove', { project, name: 'test' }, caller),
      rq('project_add', { name: 'new-project', scopes: [{ kind: 'repo', identity: 'dir:/work/new-project/.git' }] }, caller),
      rq('project_rename', { project: { name: 'new-project' }, to: 'renamed-project' }, caller),
      rq('project_remove', { project: { name: 'renamed-project' } }, caller),
    ]
    for (const req of edits) {
      const response = await h.core.handle(req)
      expectType(response, req.type === 'project_remove' ? 'ok' : 'project')
      expect(JSON.stringify(response)).not.toContain(b64(WRITTEN.NEW_VALUE))
    }
    expect(await approvals(h)).toHaveLength(1)
    expect(h.core.grantCount).toBe(0)
    expect(h.core.tokenCount).toBe(0)
    expect(h.audits.filter(a => a.detail?.includes('window_edit_session') && a.op !== 'window_session')).toHaveLength(edits.length)
    expect((await approvals(h))[0]).toMatchObject({ window_auth: {
      pid: WINDOW.peer.pid, pidversion: WINDOW.peer.pidversion, uniqueid: WINDOW.chain[0]!.uniqueid, start: WINDOW.chain[0]!.start,
    } })
    await unlock(h, false) // explicit unlock authenticates even if a native lock revocation was delayed
    expect(await approvals(h)).toHaveLength(2)
  })

  it('an unlocked app session cannot add or remove legacy scopes', async () => {
    const h = await harness(world, { helper: true })
    trust(h)
    await unlock(h, false)
    const before = await fs.readFile(path.join(h.home, 'vault.json'), 'utf8')
    for (const type of ['scope_add', 'scope_remove'] as const) {
      expectError(await h.core.handle(rq(type, { project, rule: { kind: 'path', dir: '/work/api-legacy' } }, caller)), 'invalid_request')
    }
    expect(await fs.readFile(path.join(h.home, 'vault.json'), 'utf8')).toBe(before)
    expect(await approvals(h)).toHaveLength(1)
  })

  it('every reveal and clipboard copy authenticates independently, and only those reads use native direct authentication', async () => {
    const h = await harness(world, { helper: true })
    trust(h)
    await unlock(h, false)
    for (let i = 0; i < 2; i++) {
      expectType(await h.core.handle(rq('get', { project, env: 'staging', name: 'DB_URL', purpose: 'reveal' }, caller)), 'value')
      expectType(await h.core.handle(rq('get', { project, env: 'staging', name: 'DB_URL', purpose: 'copy', deliver: 'clipboard' }, caller)), 'copied')
    }
    expect(await approvals(h)).toHaveLength(5)
    expect((await approvals(h)).every(a => a['window_auth'] !== undefined)).toBe(true)
    expect(h.copies).toHaveLength(2)
    expectType(await h.core.handle(rq('export', { project, env: 'staging' }, caller)), 'export')
    expect((await approvals(h)).at(-1)).not.toHaveProperty('window_auth')
    expect(await approvals(h)).toHaveLength(6)
  })

  it('an edit session cannot cover read, run, settings, or protector approval, and wrong supplied auth is still rejected', async () => {
    const h = await harness(world)
    trust(h)
    await unlock(h)
    const fresh: Request[] = [
      rq('get', { project, env: 'staging', name: 'DB_URL', purpose: 'reveal' }, caller),
      rq('export', { project, env: 'staging' }, caller),
      rq('run', { project, env: 'staging' }, caller),
      rq('settings_update', { settings: { agent_idle_minutes: 40 } }, caller),
    ]
    for (const req of fresh) expectType(await h.core.handle(req), 'needs_unlock')
    expectError(await h.core.handle({ ...write(), auth: { passphrase: WRONG_PW } }), 'bad_passphrase')
    expectError(await h.core.handle(rq('protector_remove', { kind: 'se', current: WRONG_PW }, caller)), 'bad_passphrase')
    expectError(await h.core.handle(rq('token_request', { project, env: 'staging', names: ['DB_URL'], duration: { type: 'minutes', minutes: 5 } }, caller)), 'invalid_request')
    expect((await status(h)).unlocked).toBe(true)
    expectType(await h.core.handle(write()), 'project')
  })

  it('caller claims and a globally unlocked key cannot open or reuse a native app session', async () => {
    const h = await harness(world)
    trust(h)
    await unlock(h)
    // The fake provider uses pid as a fixture selector; select the actual terminal identity while spoofing all labels.
    const impostor = human({ client: 'window', gui: true, cwd: caller.cwd, command: [] })
    const forged = { ...rq('window_session', { auth: { passphrase: PW } }, impostor), nativeWindow: true, windowAuth: WINDOW.peer }
    expect(requestSchema.parse(forged)).not.toHaveProperty('nativeWindow')
    expectError(await h.core.handle(forged), 'denied', /Only the verified native/)
    expect((await h.core.handle(rq('window_session_status', {}, impostor)))).toMatchObject({ available: false, unlocked: false })
    expectType(await h.core.handle({ ...write(), caller: impostor }), 'needs_unlock')
    h.peer.set(caller.pid, structuredClone(WINDOW))
    expectError(await h.core.handle(rq('window_session', { auth: { passphrase: PW } }, caller)), 'denied')
    expectType(await h.core.handle(write()), 'needs_unlock')
  })

  it('even an attested app cannot open a session when detected under an agent', async () => {
    const h = await harness(world)
    const agent = { ...structuredClone(CLAUDE_NATIVE), nativeWindow: true }
    h.peer.set(caller.pid, agent)
    expectError(await h.core.handle(rq('window_session', { auth: { passphrase: PW } }, caller)), 'denied')
    expect((await status(h)).available).toBe(false)
  })

  it.each(['uniqueid', 'start', 'pidversion'] as const)('a changed native process %s cannot inherit authorization', async field => {
    const h = await harness(world)
    trust(h)
    await unlock(h)
    const changed = trusted()
    changed.chain[0]![field]++
    if (field === 'pidversion') changed.peer.pidversion++
    h.peer.set(caller.pid, changed)
    expect((await status(h)).unlocked).toBe(false)
    expectError(await h.core.handle(write()), 'denied', /Unlock Locket before/)
    h.peer.set(caller.pid, trusted())
    expect((await status(h)).unlocked).toBe(false)
  })

  it('another trusted app process gets its own locked session', async () => {
    const h = await harness(world)
    trust(h)
    await unlock(h)
    const other = { ...verified([{ pid: 7002, name: 'Locket', path: WINDOW.chain[0]!.path }]), nativeWindow: true }
    h.peer.set(caller.pid, other)
    expect((await status(h)).unlocked).toBe(false)
    expectError(await h.core.handle(write()), 'denied', /Unlock Locket before/)
    trust(h)
    expect((await status(h)).unlocked).toBe(true)
    const restarted = await harness(world)
    trust(restarted)
    expect((await status(restarted)).unlocked).toBe(false)
  })

  it('an expired or unopened session refuses edits without opening a per-edit approval panel', async () => {
    const h = await harness(world, { helper: true, agent: { exitWatcher: null } })
    trust(h)
    expectError(await h.core.handle(write()), 'denied', /Unlock Locket before/)
    expect(await approvals(h)).toHaveLength(0)
    await unlock(h, false)
    expect((await status(h)).expiresAt).toBe(h.clock.now + WINDOW_SESSION_FALLBACK_MS)
    h.clock.now += WINDOW_SESSION_FALLBACK_MS
    expectError(await h.core.handle(write()), 'denied', /Unlock Locket before/)
    expect(await approvals(h)).toHaveLength(1)
    expect((await status(h)).unlocked).toBe(false)
  })

  it('freshly reattests the native peer after the request waits in the daemon queue', async () => {
    let current: PeerIdentity = trusted()
    let capture = false
    let captured!: () => void
    let release!: () => void
    const started = new Promise<void>(resolve => { captured = resolve })
    const gate = new Promise<void>(resolve => { release = resolve })
    const provider: PeerIdentityProvider = {
      kind: 'kernel',
      identify: async () => {
        const answer = structuredClone(current)
        if (capture) { capture = false; captured(); await gate }
        return answer
      },
      close: async () => {},
    }
    const h = await harness(world, { agent: { peerIdentity: provider } })
    await unlock(h)
    capture = true
    const pending = h.core.handle(write())
    await started
    const changed = trusted()
    changed.peer.pidversion++
    changed.chain[0]!.pidversion++
    current = changed
    release()
    expectError(await pending, 'denied', /process changed while its request was queued/)
    current = trusted()
    expect((await status(h)).unlocked).toBe(false)
  })
})

describe('native app edit session lifetime', () => {
  it('a native lock notification ends only its own session, including while the helper watcher is unavailable', async () => {
    const h = await harness(world)
    trust(h)
    await makeRunGrant(h.core)
    await unlock(h)
    expectError(await h.core.handle(rq('window_session_end', {}, human({ client: 'window' }))), 'denied')
    expect((await status(h)).unlocked).toBe(true)
    expectType(await h.core.handle(rq('window_session_end', {}, caller)), 'window_session')
    expect((await status(h)).unlocked).toBe(false)
    expect(h.core.grantCount).toBe(1)
    expectError(await h.core.handle(write()), 'denied', /Unlock Locket before/)
    expectType(await h.core.handle(rq('window_session', {}, caller)), 'needs_unlock')
  })

  it('ends at explicit lock and app exit, zeroing an otherwise unneeded vault key', async () => {
    const h = await harness(world)
    trust(h)
    await unlock(h)
    expect(h.exits.active()).toContainEqual(refOf(WINDOW.chain[0]!))
    expect(h.exits.exit(WINDOW.peer.pid)).toBe(1)
    await waitFor(async () => !(await status(h)).unlocked)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
    const next = await harness(world)
    trust(next)
    await unlock(next)
    expectType(await next.core.handle(rq('lock', {}, caller)), 'revoked')
    expect((await status(next)).unlocked).toBe(false)
  })

  it.each(['screen_locked', 'session_resigned', 'will_sleep'])('ends on %s', async event => {
    const events = path.join(worldDir, `events-${event}`)
    await fs.writeFile(events, '')
    const h = await harness(world, { helper: true, extraEnv: { FAKE_HELPER_EVENTS: events } })
    trust(h)
    await unlock(h, false)
    await fs.appendFile(events, `${event}\n`)
    await waitFor(async () => !(await status(h)).unlocked)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').unlocked).toBe(false)
  })

  it('sleep always ends app authorization while preserving CLI grants when lock_on_sleep is off', async () => {
    const events = path.join(worldDir, 'events-sleep-off')
    await fs.writeFile(events, '')
    const h = await harness(world, { helper: true, extraEnv: { FAKE_HELPER_EVENTS: events } })
    trust(h)
    expectType(await h.core.handle(rq('settings_update', { settings: { lock_on_sleep: false }, auth: { passphrase: PW } }, human())), 'status')
    await makeRunGrant(h.core)
    await unlock(h, false)
    await fs.appendFile(events, 'will_sleep\n')
    await waitFor(async () => !(await status(h)).unlocked)
    expect(h.core.grantCount).toBe(1)
    expect(expectType(await h.core.handle(rq('run', {}, human())), 'run').outcome).toBe('grant')
  })

  it('a fast watcher restart permanently bounds the old session; subsequent status cannot extend it', async () => {
    const events = path.join(worldDir, 'events-restart')
    await fs.writeFile(events, '')
    const h = await harness(world, { helper: true, extraEnv: { FAKE_HELPER_EVENTS: events } })
    trust(h)
    await unlock(h, false)
    expect((await status(h)).expiresAt).toBeNull()
    const deadline = h.clock.now + WINDOW_SESSION_FALLBACK_MS
    await fs.appendFile(events, '!exit 0\n')
    await waitFor(async () => (await calls(h)).filter(c => c.sub === 'watch').length >= 2)
    await waitFor(async () => expectType(await h.core.handle({ type: 'status', v: V }), 'status').watch === 'ready')
    expect((await status(h)).expiresAt).toBe(deadline)
    h.clock.now += WINDOW_SESSION_FALLBACK_MS - 1
    expect((await status(h)).expiresAt).toBe(deadline)
    expectType(await h.core.handle(write()), 'project')
    h.clock.now++
    expectError(await h.core.handle(write()), 'denied', /Unlock Locket before/)
    expect(await approvals(h)).toHaveLength(1)
  })

  it('bounds the session if watching this app process fails even though screen notifications are ready', async () => {
    const h = await harness(world, { helper: true, agent: { exitWatcher: { watch: () => { throw new Error('watch unavailable') } } } })
    trust(h)
    await unlock(h, false)
    expect(expectType(await h.core.handle({ type: 'status', v: V }), 'status').watch).toBe('ready')
    expect((await status(h)).expiresAt).toBe(h.clock.now + WINDOW_SESSION_FALLBACK_MS)
  })

  it('a cancelled authentication cannot establish authorization', async () => {
    const h = await harness(world, { helper: true, extraEnv: { FAKE_HELPER_DELAY_MS: '500' } })
    trust(h)
    const abort = new AbortController()
    const pending = h.core.handle(rq('window_session', {}, caller), { signal: abort.signal })
    await waitFor(async () => (await approvals(h)).length > 0)
    abort.abort()
    expectError(await pending, 'denied')
    expect((await status(h)).unlocked).toBe(false)
  })
})
