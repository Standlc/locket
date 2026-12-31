/**
 * bridge.ts against Bridge.swift and the SelfTest checks, with fake ipcMain / webContents / frames (cast through
 * unknown), a fake agent link and presenter: who may call (sender, frame, origin, dev origin, documentId), what
 * reaches the agent (rebuilt bodies, session writes, approvals), what reaches the page (the response filter, values
 * only in reveal replies), the edit session (latch, epochs, lock, agent down), events, selection and shutdown.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { IpcMain, WebContents } from 'electron'
import { pathsFor } from '../../src/paths.js'
import { UpdateRestartError } from '../../src/app/contracts.js'
import { Bridge, type BridgeDeps } from '../../src/app/main/bridge.js'
import {
  API, BILLING, FAKE_VALUE, FakeAgent, FakeIpc, FakeLog, FakePresenter, FakeState, FakeUi, NEW_VALUE, PASSPHRASE, SECRETS,
  fail, fakeContents, fakeFrame, from, hello, invoke, ok, session, type FakeContents, type Json,
} from './fixtures/bridge-fakes.js'

const START = 'locket://app/index.html'

let home: string

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-bridge-'))
})

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true })
})

function make(opts: Partial<BridgeDeps> & { url?: string } = {}) {
  const agent = new FakeAgent()
  const presenter = new FakePresenter()
  const log = new FakeLog()
  const state = new FakeState()
  const order: string[] = []
  const copied: string[] = []
  const deps: BridgeDeps = {
    paths: pathsFor(home), build: 'test', devOrigin: null, presenter, approvalUi: new FakeUi(order), agent, state, log,
    writeText: t => { copied.push(t) }, ...opts,
  }
  const bridge = new Bridge(deps)
  const ipc = new FakeIpc()
  const contents = fakeContents(fakeFrame(opts.url ?? START))
  bridge.attach(ipc as unknown as IpcMain, contents as unknown as WebContents)
  const page = from(contents)
  let documentId: string | null = null
  const call = (c: Json): Promise<Json> => invoke(ipc, page, { ...c, documentId })
  const load = async (): Promise<Json> => {
    documentId = hello(ipc, page) as string | null
    return call({ call: 'ready' })
  }
  const events = (): Json[] => contents.mainFrame.sent.filter(s => s[0] === 'locket:event').map(s => s[1] as Json)
  return { bridge, agent, presenter, log, state, ipc, contents, page, call, load, events, order, copied, doc: () => documentId }
}

const errorOf = (r: Json): { code?: string; message?: string } => (r['error'] ?? {}) as { code?: string; message?: string }

describe('who may call', () => {
  it('issues a fresh documentId per page load and answers the main frame at locket://app/index.html', async () => {
    const t = make()
    const first = hello(t.ipc, t.page)
    const second = hello(t.ipc, t.page)
    expect(typeof first).toBe('string')
    expect(first).not.toBe(second)
    expect(await invoke(t.ipc, t.page, { call: 'ready', documentId: first })).toMatchObject({ ok: false, error: { code: 'invalid_request', message: 'the page is no longer current' } })
    expect(await invoke(t.ipc, t.page, { call: 'ready', documentId: second })).toEqual({ ok: true, selection: { kind: 'last' } })
  })

  it('refuses another webContents, a subframe, a detached or destroyed frame, a stale frame id and another origin', async () => {
    const t = make()
    const id = hello(t.ipc, t.page)
    const sub = fakeFrame(START, 7, 2, t.contents.mainFrame)
    const other = fakeContents(fakeFrame(START), 2)
    const senders = [
      from(other),
      { ...from(t.contents), sender: other },
      { ...from(t.contents), sender: { id: t.contents.id } },
      from(t.contents, sub),
      from(t.contents, null),
      { ...from(t.contents), frameId: 9 },
      { ...from(t.contents), processId: 8 },
      from(t.contents, fakeFrame(START, 8, 1)),
    ]
    for (const s of senders) {
      expect(hello(t.ipc, s)).toBeNull()
      expect(await invoke(t.ipc, s, { call: 'request', body: { type: 'status' }, documentId: id })).toEqual({
        ok: false, error: { code: 'invalid_request', message: "only the window's own page may call the host", hints: [] },
      })
    }
    for (const url of ['https://app/index.html', 'locket://evil/index.html', 'locket://app/other.html', 'locket://app/index.html?x=1', 'locket://app/index.html#a',
      'locket://u@app/index.html', 'locket://app:8080/index.html', 'http://127.0.0.1:5173/dev.html', 'file:///index.html', 'about:blank', 'not a url']) {
      t.contents.mainFrame.url = url
      expect(hello(t.ipc, t.page), url).toBeNull()
    }
    t.contents.mainFrame.url = START
    t.contents.mainFrame.originOverride = 'null'
    expect(hello(t.ipc, t.page)).toBeNull()
    t.contents.mainFrame.originOverride = null
    t.contents.mainFrame.detached = true
    expect(hello(t.ipc, t.page)).toBeNull()
    t.contents.mainFrame.detached = false
    t.contents.mainFrame.destroyed = true
    expect(hello(t.ipc, t.page)).toBeNull()
    t.contents.mainFrame.destroyed = false
    t.contents.destroyed = true
    expect(hello(t.ipc, t.page)).toBeNull()
    expect(t.agent.sent).toHaveLength(0)
    const refusals = t.log.lines.filter(l => l.includes('bridge_refused'))
    expect(refusals.length).toBeGreaterThan(0)
    expect(refusals.every(l => /"kind":"sender"/.test(l))).toBe(true)
  })

  it('accepts the dev origin only when configured, only at /dev.html, never in release builds', async () => {
    const dev = make({ devOrigin: 'http://127.0.0.1:5173', url: 'http://127.0.0.1:5173/dev.html' })
    expect(typeof hello(dev.ipc, dev.page)).toBe('string')
    for (const url of [START, 'http://127.0.0.1:5174/dev.html', 'http://127.0.0.1:5173/index.html', 'http://localhost:5173/dev.html']) {
      dev.contents.mainFrame.url = url
      expect(hello(dev.ipc, dev.page), url).toBeNull()
    }
    const release = make({ build: 'release', devOrigin: 'http://127.0.0.1:5173', url: 'http://127.0.0.1:5173/dev.html' })
    expect(hello(release.ipc, release.page)).toBeNull()
    release.contents.mainFrame.url = START
    expect(typeof hello(release.ipc, release.page)).toBe('string')
    const bogus = make({ devOrigin: 'http://evil.example:80', url: 'http://evil.example:80/dev.html' })
    expect(hello(bogus.ipc, bogus.page)).toBeNull()
    expect(bogus.log.types()).toContain('bridge_dev_origin_refused')
  })

  it('an untrusted document in the window voids the current one', async () => {
    const t = make()
    await t.load()
    const id = t.doc()
    t.contents.mainFrame.url = 'https://evil.example/'
    expect(hello(t.ipc, t.page)).toBeNull()
    t.contents.mainFrame.url = START
    expect(errorOf(await invoke(t.ipc, t.page, { call: 'request', body: { type: 'status' }, documentId: id })).message).toBe('the page is no longer current')
    expect(t.agent.sent).toHaveLength(0)
  })

  it('every call carries the current documentId; the value calls also need ready', async () => {
    const t = make()
    const id = hello(t.ipc, t.page) as string
    for (const c of [{ call: 'request', body: { type: 'status' } }, { call: 'window_session', action: 'status' }, { call: 'copy', projectId: API, env: 'prod', name: 'A' }]) {
      expect(errorOf(await invoke(t.ipc, t.page, c)).message).toBe('the page is no longer current')
      expect(errorOf(await invoke(t.ipc, t.page, { ...c, documentId: 'old-page' })).message).toBe('the page is no longer current')
    }
    for (const c of [{ call: 'reveal', projectId: API, env: 'prod', name: 'A' }, { call: 'copy_name', name: 'A' },
      { call: 'set_value', project: { id: API }, env: 'prod', name: 'X', kind: 'value', replace: false, value: NEW_VALUE },
      { call: 'import_values', projectId: API, env: 'prod', entries: [{ name: 'X', value: 'draft' }] }]) {
      expect(errorOf(await invoke(t.ipc, t.page, { ...c, documentId: id })).message).toBe('the page is no longer current')
    }
    expect(t.agent.sent).toHaveLength(0)
    expect(t.copied).toEqual([])
    expect(await invoke(t.ipc, t.page, { call: 'request', body: { type: 'status' }, documentId: id })).toMatchObject({ ok: true })
  })

  it('refuses malformed calls with invalid_request before the agent sees anything (bridge.refuses)', async () => {
    const t = make()
    await t.load()
    const id = t.doc()
    const bad: unknown[] = [
      { call: 'request', documentId: id }, { call: 'nope', documentId: id }, { documentId: id }, 'a string', null, 42, [],
      { call: 'request', body: { type: 'get', project: { id: API }, env: 'prod', name: 'A', purpose: 'reveal' }, documentId: id },
      { call: 'reveal', projectId: '../x', env: 'prod', name: 'A', documentId: id },
      { call: 'copy', projectId: API, env: '', name: 'A', documentId: id },
      { call: 'set_value', project: { id: API }, env: 'prod', name: 'X', kind: 'secret', replace: false, documentId: id },
      { call: 'remember_selection', projectId: 'a b', documentId: id },
      { call: 'window_session', action: 'end', documentId: id },
      { call: 'choose_import_file', projectId: '', documentId: id },
      { call: 'install_agent_skill', projectId: '', documentId: id },
    ]
    for (const b of bad) {
      const r = await invoke(t.ipc, t.page, b)
      expect(r['ok'], JSON.stringify(b)).toBe(false)
      expect(errorOf(r).code).toBe('invalid_request')
    }
    expect(t.agent.sent).toHaveLength(0)
    expect(t.log.lines.join('\n')).not.toContain('../x')
  })
})

describe('staged updates', () => {
  it('replays the offer on ready and manual checks, and installs only the staged version', async () => {
    const t = make()
    const install = vi.fn(async () => {})
    t.bridge.offerUpdate({ version: '0.5.0', install })
    expect(t.events()).toEqual([])
    await t.load()
    const available = { event: 'update', version: '0.5.0' }
    expect(t.events()).toEqual([available])
    t.bridge.offerUpdate({ version: '0.5.0', install })
    expect(t.events()).toEqual([available, available])
    await t.load()
    expect(t.events()).toEqual([available, available, available])
    expect(await t.call({ call: 'install_update', version: '0.4.0' })).toMatchObject({ ok: false })
    expect(install).not.toHaveBeenCalled()
    expect(await t.call({ call: 'install_update', version: '0.5.0', url: 'file:///somewhere' })).toEqual({ ok: true })
    expect(install.mock.calls).toEqual([[]])
    expect(t.events().at(-1)).toEqual({ event: 'update', version: null })
    expect(await t.call({ call: 'install_update', version: '0.5.0' })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(install).toHaveBeenCalledOnce()
    expect(t.agent.sent).toHaveLength(0)
  })

  it('shows the reason a restart was refused and allows another attempt', async () => {
    const t = make()
    await t.load()
    const reason = 'Close the other Locket window and try again.'
    const install = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new UpdateRestartError(reason)).mockResolvedValueOnce()
    t.bridge.offerUpdate({ version: '1.0.0', install })
    const request = { call: 'install_update', version: '1.0.0' }
    expect(await t.call(request)).toMatchObject({ ok: false, error: { message: reason } })
    expect(await t.call(request)).toEqual({ ok: true })
  })

  it('suppresses duplicate installs, allows retry after failure and preserves a newer pending offer', async () => {
    const t = make()
    await t.load()
    const gate = Promise.withResolvers<void>()
    const install = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error('restart failed')).mockReturnValueOnce(gate.promise)
    t.bridge.offerUpdate({ version: '1.0.0', install })
    const request = { call: 'install_update', version: '1.0.0' }
    expect(await t.call(request)).toMatchObject({ ok: false, error: { message: 'Locket could not install the update. Try again.' } })
    const retry = t.call(request)
    expect(await t.call(request)).toEqual({ ok: false, cancelled: true })
    const newer = vi.fn(async () => {})
    t.bridge.offerUpdate({ version: '1.1.0', install: newer })
    gate.resolve()
    expect(await retry).toEqual({ ok: true })
    expect(install).toHaveBeenCalledTimes(2)
    expect(t.events().at(-1)).toEqual({ event: 'update', version: '1.1.0' })
    t.bridge.offerUpdate(null)
    expect(await t.call({ call: 'install_update', version: '1.1.0' })).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
    expect(newer).not.toHaveBeenCalled()
  })
})

describe('requests', () => {
  it('rebuilds the body; the agent link adds v and caller (bridge.caller-is-native)', async () => {
    const t = make()
    await t.load()
    const r = await t.call({ call: 'request', body: { type: 'status', v: 1, caller: { cwd: '/spoofed' }, auth: { passphrase: 'typed-into-the-page' }, grant: { type: 'until-lock' }, value: 'eA==' } })
    expect(r).toMatchObject({ ok: true, response: { type: 'status' } })
    expect(t.agent.sent).toEqual([{ request: { type: 'status' }, timeoutMs: 15_000 }])
  })

  it('drops misbehaving responses and logs them by type only (bridge.response-filter)', async () => {
    const t = make()
    await t.load()
    const leaks: Json[] = [
      { type: 'value', value: Buffer.from(FAKE_VALUE).toString('base64') },
      { type: 'project', project: { entries: [{ name: 'A', value: FAKE_VALUE }] } },
      { type: 'run', values: [{ value: FAKE_VALUE }] },
      { type: 'grants', grants: [], tokens: [{ token: 'locket_x' }] },
      { type: 'needs_unlock', op: 'rename' },
      { type: `<${FAKE_VALUE}>` },
    ]
    for (const res of leaks) {
      t.agent.handler = () => ok(res)
      const r = await t.call({ call: 'request', body: { type: 'rename', project: { id: API }, env: 'prod', from: 'A', to: 'B' } })
      expect(r).toMatchObject({ ok: false, error: { code: 'internal' } })
      expect(JSON.stringify(r)).not.toContain('FAKE-VALUE')
    }
    expect(t.log.lines.filter(l => l.includes('response_dropped')).map(l => (JSON.parse(l) as Json)['responseType'])).toEqual(['value', 'project', 'run', 'grants', 'needs_unlock', '?'])
    expect(t.log.lines.join('\n')).not.toContain('FAKE-VALUE')
    t.agent.handler = () => ok({ type: 'error', code: 'exists', message: 'A exists', hints: ['locket ls'], cancelled: true })
    expect(await t.call({ call: 'request', body: { type: 'remove', project: { id: API }, env: 'prod', name: 'A' } }))
      .toEqual({ ok: false, error: { code: 'exists', message: 'A exists', hints: ['locket ls'] } })
    t.agent.handler = () => fail('agent_unavailable', 'the agent is not running')
    expect(await t.call({ call: 'request', body: { type: 'list' } })).toEqual({ ok: false, error: { code: 'agent_unavailable', message: 'the agent is not running', hints: [] } })
  })

  it('session writes go straight to the agent; a denied write latches the session until Unlock', async () => {
    const t = make()
    await t.load()
    const write = { call: 'request', body: { type: 'remove', project: { id: API }, env: 'prod', name: 'A' } }
    expect(await t.call(write)).toMatchObject({ ok: true, response: { type: 'project' } })
    expect(t.agent.sent[0]?.timeoutMs).toBe(120_000)
    expect(t.order).toEqual([])
    t.agent.handler = () => ok({ type: 'error', code: 'denied', message: 'no session' })
    expect(errorOf(await t.call(write)).code).toBe('denied')
    t.agent.handler = req => ok(req['type'] === 'remove' ? { type: 'project', project: {} } : session(true))
    const before = t.agent.sent.length
    expect(await t.call(write)).toEqual({ ok: false, error: { code: 'denied', message: 'Unlock Locket to edit your vault.', hints: [] } })
    expect(t.agent.sent.length).toBe(before)
    expect(await t.call({ call: 'window_session', action: 'status' })).toEqual({ ok: true, session: { unlocked: false, available: true, expiresAt: null } })
    expect(await t.call({ call: 'window_session', action: 'unlock' })).toEqual({ ok: true, session: { unlocked: true, available: true, expiresAt: null } })
    expect(t.events().filter(e => e['event'] === 'window_session').map(e => (e['session'] as Json)['unlocked'])).toEqual([false, true])
    expect(await t.call(write)).toMatchObject({ ok: true })
  })

  it('lock locks the session; agent down locks it and tells the page', async () => {
    const t = make()
    await t.load()
    expect(await t.call({ call: 'request', body: { type: 'lock' } })).toMatchObject({ ok: true, response: { type: 'revoked' } })
    expect(t.events()).toEqual([{ event: 'window_session', session: { unlocked: false, available: false, expiresAt: null } }])
    t.agent.emit('down')
    t.agent.emit('up')
    expect(t.events().slice(1)).toEqual([
      { event: 'window_session', session: { unlocked: false, available: false, expiresAt: null } },
      { event: 'agent', state: 'down' },
      { event: 'agent', state: 'up' },
    ])
  })
})

describe('the edit session', () => {
  it('status is metadata only, without an event (session.status-metadata-only-no-event)', async () => {
    const t = make()
    await t.load()
    t.agent.handler = () => ok({ type: 'window_session', unlocked: true, available: true, expiresAt: 12, reason: 'r' })
    expect(await t.call({ call: 'window_session', action: 'status', auth: { passphrase: 'typed-into-the-page' } }))
      .toEqual({ ok: true, session: { unlocked: true, available: true, expiresAt: 12, reason: 'r' } })
    expect(t.agent.sent).toEqual([{ request: { type: 'window_session_status' }, timeoutMs: 15_000 }])
    expect(t.events()).toEqual([])
    t.agent.handler = () => ok({ type: 'window_session', unlocked: true, available: true, expiresAt: null, token: 'locket_x' })
    expect(errorOf(await t.call({ call: 'window_session', action: 'status' })).code).toBe('internal')
  })

  it('unlock: an approval, onAuthenticate first, the event, and a cancel', async () => {
    let authenticated = 0
    const t = make({ onAuthenticate: () => { authenticated++ } })
    await t.load()
    t.agent.handler = req => ok(req['type'] === 'window_session' && req['auth'] === undefined
      ? { type: 'needs_unlock', reason: 'admin', op: 'window_session', project: null, env: null, names: [], canGrant: false }
      : session(true))
    expect(await t.call({ call: 'window_session', action: 'unlock' })).toEqual({ ok: true, session: { unlocked: true, available: true, expiresAt: null } })
    expect(authenticated).toBe(1)
    expect(t.order).toEqual(['ui.begin', 'ui.end'])
    expect(t.events()).toEqual([
      { event: 'approval', state: 'waiting' }, { event: 'approval', state: 'done' },
      { event: 'window_session', session: { unlocked: true, available: true, expiresAt: null } },
    ])
    expect(t.agent.last('window_session')?.['auth']).toEqual({ passphrase: PASSPHRASE })
    t.presenter.passphrases = [null]
    expect(await t.call({ call: 'window_session', action: 'unlock' })).toEqual({ ok: false, cancelled: true })
  })

  it('endWindowSession latches, tells the page, and ends the agent session (session.native-lock-revokes-and-blocks-writes)', async () => {
    const t = make()
    await t.load()
    t.bridge.endWindowSession()
    await new Promise(r => setTimeout(r, 0))
    expect(t.agent.types()).toEqual(['window_session_end'])
    expect(await t.call({ call: 'window_session', action: 'status' })).toEqual({ ok: true, session: { unlocked: false, available: true, expiresAt: null } })
    expect(errorOf(await t.call({ call: 'set_value', project: { id: API }, env: 'prod', name: 'THIRD', kind: 'value', replace: false, value: NEW_VALUE })).code).toBe('denied')
    expect(t.agent.types()).not.toContain('set')
  })
})

describe('idle window authentication', () => {
  const unlock = { call: 'window_session', action: 'unlock' }
  const write = { call: 'request', body: { type: 'remove', project: { id: API }, env: 'prod', name: 'A' } }

  it('locks immediately and runs one fresh approval when focus returns', async () => {
    const t = make()
    await t.load()
    await t.call(unlock)
    t.bridge.endWindowSession('idle')
    expect(t.events().at(-1)).toMatchObject({ event: 'window_session', session: { unlocked: false } })
    expect(errorOf(await t.call(write)).code).toBe('denied')
    expect(t.agent.types()).toEqual(['window_session', 'window_session_end'])

    await Promise.all([t.bridge.unlockOnReturn(), t.bridge.unlockOnReturn()])
    expect(t.agent.types()).toEqual(['window_session', 'window_session_end', 'window_session'])
    expect(t.events().at(-1)).toMatchObject({ event: 'window_session', session: { unlocked: true } })
    expect(await t.call(write)).toMatchObject({ ok: true })
  })

  it('keeps the window locked after cancellation until the user explicitly unlocks', async () => {
    const t = make()
    await t.load()
    await t.call(unlock)
    const normalReply = t.agent.handler
    t.agent.handler = req => req['type'] === 'window_session'
      ? ok({ type: 'error', code: 'denied', cancelled: true })
      : normalReply(req)
    t.bridge.endWindowSession('idle')
    await t.bridge.unlockOnReturn()
    t.bridge.endWindowSession('idle')
    await t.bridge.unlockOnReturn()
    expect(t.agent.types().filter(type => type === 'window_session')).toHaveLength(2)
    expect(errorOf(await t.call(write)).code).toBe('denied')
    t.agent.handler = normalReply
    expect(await t.call(unlock)).toMatchObject({ ok: true, session: { unlocked: true } })
  })

  it('still revokes a fresh unlock when a poll from before authentication replies late', async () => {
    const t = make()
    await t.load()
    let finishPoll!: () => void
    const pending = new Promise<void>(resolve => { finishPoll = resolve })
    const normalReply = t.agent.handler
    t.agent.handler = req => req['type'] === 'window_session_status' ? pending.then(() => ok(session(false))) : normalReply(req)
    const poll = t.call({ call: 'window_session', action: 'status' })
    await t.call(unlock)
    finishPoll()
    await poll
    t.bridge.endWindowSession('idle')
    expect(errorOf(await t.call(write)).code).toBe('denied')
    expect(t.agent.types()).toContain('window_session_end')
  })

  it('does not prompt for an already locked session or after a system lock supersedes idle', async () => {
    const t = make()
    await t.load()
    t.bridge.endWindowSession('idle')
    await t.bridge.unlockOnReturn()
    expect(t.agent.types()).not.toContain('window_session')

    await t.call(unlock)
    t.bridge.endWindowSession('idle')
    t.bridge.endWindowSession()
    await t.bridge.unlockOnReturn()
    expect(t.agent.types().filter(type => type === 'window_session')).toHaveLength(1)
    expect(errorOf(await t.call(write)).code).toBe('denied')
  })

  it('defers the prompt if focus moves away again while revocation is pending', async () => {
    let focused = true
    const t = make({ isWindowFocused: () => focused })
    await t.load()
    await t.call(unlock)
    let finishEnd!: () => void
    const ending = new Promise<void>(resolve => { finishEnd = resolve })
    const normalReply = t.agent.handler
    t.agent.handler = async req => {
      if (req['type'] === 'window_session_end') await ending
      return normalReply(req)
    }
    t.bridge.endWindowSession('idle')
    const returning = t.bridge.unlockOnReturn()
    focused = false
    finishEnd()
    await returning
    // A reloaded page also attempts to unlock on startup while the app is still in the background.
    await t.load()
    expect(await t.call(unlock)).toEqual({ ok: false, cancelled: true })
    expect(t.agent.types()).toEqual(['window_session', 'window_session_end'])

    focused = true
    await t.bridge.unlockOnReturn()
    expect(t.agent.types()).toEqual(['window_session', 'window_session_end', 'window_session'])
    expect(await t.call(write)).toMatchObject({ ok: true })
  })
})

describe('values', () => {
  it('set_value: one session write with the exact bytes, no approval (set_value.session-write-without-approval)', async () => {
    const t = make()
    await t.load()
    const draft = '  alpha\nbeta\t  '
    const r = await t.call({ call: 'set_value', project: { create: { name: 'newthing', scopes: [{ kind: 'repo', identity: 'github.com/acme/newthing' }] } },
      env: 'staging', createEnv: true, name: 'FIRST_SECRET', kind: 'value', replace: false, notes: 'n', value: draft })
    expect(r).toMatchObject({ ok: true, response: { type: 'project' } })
    const sent = t.agent.last('set') as Json
    expect(sent).toEqual({ type: 'set', env: 'staging', name: 'FIRST_SECRET', kind: 'value', replace: false, value: Buffer.from(draft).toString('base64'),
      create: { project: { name: 'newthing', scopes: [{ kind: 'repo', identity: 'github.com/acme/newthing' }] }, env: true }, notes: 'n' })
    expect(t.order).toEqual([])
    expect(JSON.stringify(r)).not.toContain(Buffer.from(draft).toString('base64'))
    expect(t.log.lines.join('\n')).not.toContain(Buffer.from(draft).toString('base64'))
  })

  it('edit_entry: one atomic update_entry (edit.saves-one-atomic-request)', async () => {
    const t = make()
    await t.load()
    expect(await t.call({ call: 'edit_entry', projectId: BILLING, env: 'prod', name: 'EDIT_TEST', toName: 'EDITED_TEST', value: NEW_VALUE })).toMatchObject({ ok: true })
    expect(t.agent.sent).toEqual([{ request: { type: 'update_entry', project: { id: BILLING }, env: 'prod', name: 'EDIT_TEST', toName: 'EDITED_TEST', value: Buffer.from(NEW_VALUE).toString('base64') }, timeoutMs: 120_000 }])
  })

  it('reveal: fresh approval, the value in the reply only, hidesInSeconds 5; binary and editing', async () => {
    const t = make()
    await t.load()
    const r = await t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' })
    expect(r).toEqual({ ok: true, revealedValue: FAKE_VALUE, hidesInSeconds: 5 })
    expect(t.agent.last('get')).toEqual({ type: 'get', project: { id: API }, env: 'prod', name: 'PSQL_URL', purpose: 'reveal' })
    expect(t.order).toEqual(['ui.begin', 'ui.end'])
    expect(await t.call({ call: 'reveal_edit_value', projectId: API, env: 'prod', name: 'PSQL_URL' })).toEqual({ ok: true, editValue: FAKE_VALUE })
    t.agent.handler = () => ok({ type: 'value', value: Buffer.from([0xff, 0xfe, 0x00]).toString('base64') })
    expect(await t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'BIN' })).toEqual({ ok: true, revealedValue: 'Binary value · 3 bytes', hidesInSeconds: 5 })
    expect(await t.call({ call: 'reveal_edit_value', projectId: API, env: 'prod', name: 'BIN' }))
      .toEqual({ ok: false, error: { code: 'invalid_request', message: 'This value cannot be edited as text.', hints: [] } })
    t.agent.handler = () => ok({ type: 'value', value: 'not base64!' })
    expect(errorOf(await t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'A' })).message).toBe('Unreadable value from the agent.')
    t.agent.handler = () => ok({ type: 'value', value: Buffer.alloc(1024 * 1024 + 1).toString('base64') })
    expect(errorOf(await t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'A' })).message).toBe('The value is larger than 1 MiB.')
    expect(t.log.lines.join('\n')).not.toContain('FAKE-VALUE')
    expect(JSON.stringify(t.events())).not.toContain('FAKE-VALUE')
  })

  it('a lock or a reload while the approval waits discards the value (reveal.lock-discards-pending-value)', async () => {
    const t = make()
    await t.load()
    let release: () => void = () => undefined
    const gate = new Promise<void>(r => { release = r })
    t.agent.handler = async req => {
      if (req['type'] === 'get') await gate
      return ok({ type: 'value', value: Buffer.from(FAKE_VALUE).toString('base64') })
    }
    const pending = t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' })
    await new Promise(r => setTimeout(r, 0))
    t.bridge.endWindowSession()
    release()
    expect(await pending).toEqual({ ok: false, cancelled: true })

    const u = make()
    await u.load()
    let release2: () => void = () => undefined
    const gate2 = new Promise<void>(r => { release2 = r })
    u.agent.handler = async () => { await gate2; return ok({ type: 'value', value: Buffer.from(FAKE_VALUE).toString('base64') }) }
    const pending2 = u.call({ call: 'reveal_edit_value', projectId: API, env: 'prod', name: 'PSQL_URL' })
    await new Promise(r => setTimeout(r, 0))
    hello(u.ipc, u.page)
    release2()
    expect(await pending2).toEqual({ ok: false, cancelled: true })
  })

  it('one approval at a time; writes wait for it (approval.read-focus-guard-one-at-a-time)', async () => {
    const t = make()
    await t.load()
    let release: () => void = () => undefined
    const gate = new Promise<void>(r => { release = r })
    t.agent.handler = async req => {
      if (req['type'] === 'get') await gate
      return ok({ type: 'value', value: Buffer.from(FAKE_VALUE).toString('base64') })
    }
    const slow = t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' })
    await new Promise(r => setTimeout(r, 0))
    expect(t.events()).toEqual([{ event: 'approval', state: 'waiting' }])
    expect(errorOf(await t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' })).message).toContain('waiting for approval')
    expect(errorOf(await t.call({ call: 'set_value', project: { id: API }, env: 'prod', name: 'BUSY_WRITE', kind: 'value', replace: false, value: NEW_VALUE })).message)
      .toBe('Finish the current request before saving a value.')
    release()
    expect(await slow).toMatchObject({ ok: true })
    expect(t.agent.types()).toEqual(['get'])
    expect(t.events()).toEqual([{ event: 'approval', state: 'waiting' }, { event: 'approval', state: 'done' }])
  })

  it('a page loaded while the approval waits is told so on ready, and gets done when it ends (approval overlay after a reload)', async () => {
    const t = make()
    await t.load()
    let release: () => void = () => undefined
    const gate = new Promise<void>(r => { release = r })
    t.agent.handler = async req => {
      if (req['type'] === 'get') await gate
      return ok({ type: 'value', value: Buffer.from(FAKE_VALUE).toString('base64') })
    }
    const slow = t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' })
    await new Promise(r => setTimeout(r, 0))
    // A reload (or a renderer crash): the new document says hello, then ready, while the reveal still waits.
    hello(t.ipc, t.page)
    expect(t.events()).toEqual([{ event: 'approval', state: 'waiting' }])
    expect(await t.load()).toMatchObject({ ok: true })
    expect(t.events()).toEqual([{ event: 'approval', state: 'waiting' }, { event: 'approval', state: 'waiting' }])
    release()
    expect(await slow).toEqual({ ok: false, cancelled: true })
    expect(t.events().at(-1)).toEqual({ event: 'approval', state: 'done' })
    // Nothing waits any more: a later ready pushes nothing.
    const before = t.events().length
    await t.load()
    expect(t.events()).toHaveLength(before)
  })

  it('copy: get purpose copy deliver clipboard, clearsInSeconds; copy_name writes the name only', async () => {
    const t = make()
    await t.load()
    const r = await t.call({ call: 'copy', projectId: API, env: 'prod', name: 'PSQL_URL' })
    expect(r).toMatchObject({ ok: true, clearsInSeconds: 30, response: { type: 'copied' } })
    expect(t.agent.last('get')).toEqual({ type: 'get', project: { id: API }, env: 'prod', name: 'PSQL_URL', purpose: 'copy', deliver: 'clipboard' })
    t.agent.handler = () => ok({ type: 'value', value: 'eA==' })
    expect(errorOf(await t.call({ call: 'copy', projectId: API, env: 'prod', name: 'PSQL_URL' })).code).toBe('internal')
    const before = t.agent.sent.length
    expect(await t.call({ call: 'copy_name', name: 'PSQL_URL' })).toEqual({ ok: true })
    expect(t.copied).toEqual(['PSQL_URL'])
    expect(t.agent.sent.length).toBe(before)
  })

  it('setup: the new passphrase sheet, then setup through the approval loop; cancel', async () => {
    const t = make()
    await t.load()
    expect(await t.call({ call: 'setup' })).toEqual({ ok: true, response: { type: 'setup', touch_id: 'unavailable' } })
    expect(t.agent.last('setup')).toEqual({ type: 'setup', passphrase: PASSPHRASE })
    expect(t.order).toEqual(['ui.begin', 'ui.end'])
    t.presenter.newPassphrase = null
    expect(await t.call({ call: 'setup' })).toEqual({ ok: false, cancelled: true })
    expect(t.log.lines.join('\n')).not.toContain(PASSPHRASE)
  })
})

describe('folders and import files', () => {
  it('choose_folder then describe_dir; cancel', async () => {
    const t = make()
    await t.load()
    expect(await t.call({ call: 'choose_folder' })).toMatchObject({ ok: true, response: { type: 'dir', dir: '/tmp' } })
    expect(t.agent.sent).toEqual([{ request: { type: 'describe_dir', dir: '/tmp' }, timeoutMs: 15_000 }])
    t.presenter.folder = null
    expect(await t.call({ call: 'choose_folder' })).toEqual({ ok: false, cancelled: true })
  })

  it('uses the checkout picked by the user for the agent skill and handles cancel', async () => {
    const t = make()
    await t.load()
    t.presenter.folder = '/selected/worktree'
    const skill = { type: 'skill_installed', directory: t.presenter.folder, created: 2 }
    t.agent.handler = req => {
      if (req['type'] === 'install_agent_skill') return ok(skill)
      if (req['type'] === 'project_directory') return ok({ type: 'project_directory', directory: '/known/checkout' })
      return ok(session(true))
    }
    const picker = vi.spyOn(t.presenter, 'chooseFolder')
    expect(await t.call({ call: 'install_agent_skill', projectId: BILLING, dir: '/from-page' })).toEqual({ ok: true, response: skill })
    expect(picker).toHaveBeenCalledWith({ directory: '/known/checkout' })
    expect(t.agent.last('install_agent_skill')).toEqual({ type: 'install_agent_skill', project: { id: BILLING }, dir: '/selected/worktree' })
    t.presenter.folder = null
    expect(await t.call({ call: 'install_agent_skill', projectId: BILLING })).toEqual({ ok: false, cancelled: true })
    expect(t.agent.types().filter(type => type === 'install_agent_skill')).toHaveLength(1)
  })

  it('choose_import_file: the repository hint, the draft in the reply only; refusals (import.picker-*)', async () => {
    const t = make()
    await t.load()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-import-'))
    try {
      const source = 'IMPORT_TEST=FAKE-IMPORTED-DRAFT-51c2\nEMPTY=\n'
      fs.writeFileSync(path.join(dir, '.env'), source)
      t.presenter.importFile = path.join(dir, '.env')
      t.agent.handler = req => ok(req['type'] === 'project_directory' ? { type: 'project_directory', directory: dir } : session(true))
      const r = await t.call({ call: 'choose_import_file', projectId: BILLING })
      expect(r).toEqual({ ok: true, importFile: { name: '.env', text: source } })
      expect(t.presenter.importDirectories).toEqual([dir])
      expect(t.agent.types()).toEqual(['window_session_status', 'project_directory', 'window_session_status'])
      expect(t.agent.last('project_directory')).toEqual({ type: 'project_directory', project: { id: BILLING } })
      expect(t.log.lines.join('\n')).not.toContain('FAKE-IMPORTED-DRAFT')

      t.presenter.importFile = null
      expect(await t.call({ call: 'choose_import_file', projectId: BILLING })).toEqual({ ok: false, cancelled: true })

      t.presenter.importFile = path.join(dir, '.env')
      t.agent.handler = req => ok(req['type'] === 'project_directory' ? { type: 'project_directory', directory: '/x', value: FAKE_VALUE } : session(true))
      const leak = await t.call({ call: 'choose_import_file', projectId: BILLING })
      expect(leak).toEqual({ ok: false, error: { code: 'internal', message: 'The repository folder could not be determined.', hints: [] } })

      t.agent.handler = req => ok(req['type'] === 'project_directory' ? { type: 'project_directory', directory: null } : session(false))
      expect(errorOf(await t.call({ call: 'choose_import_file', projectId: BILLING })).code).toBe('denied')

      fs.writeFileSync(path.join(home, 'private-import.env'), source)
      t.presenter.importFile = path.join(home, 'private-import.env')
      t.agent.handler = req => ok(req['type'] === 'project_directory' ? { type: 'project_directory', directory: null } : session(true))
      const priv = await t.call({ call: 'choose_import_file', projectId: BILLING })
      expect(priv).toEqual({ ok: false, error: { code: 'invalid_request', message: 'Choose a .env file outside the app’s private data folder.', hints: [] } })
      expect(JSON.stringify(priv)).not.toContain(home)

      // A denied setting: the whole advice reaches the page (it has no hints to show), never the value.
      fs.writeFileSync(path.join(dir, '.env'), 'NODE_OPTIONS=FAKE-IMPORTED-DRAFT-51c2\n')
      t.presenter.importFile = path.join(dir, '.env')
      t.agent.handler = req => ok(req['type'] === 'project_directory' ? { type: 'project_directory', directory: dir } : session(true))
      const denied = errorOf(await t.call({ call: 'choose_import_file', projectId: BILLING }))
      expect(denied.message!.split('\n').at(0)).toBe('NODE_OPTIONS on line 1 cannot be imported (nothing was imported)')
      expect(denied.message!.split('\n').at(-1)).toBe('the file may hold the only copy of a setting: save it before you remove that line, then import again')
      expect(denied.message).not.toContain('FAKE-IMPORTED')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('a lock or a reload during the picker discards the draft (import.lock-during-picker-discards-draft)', async () => {
    const t = make()
    await t.load()
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-import-'))
    try {
      fs.writeFileSync(path.join(dir, '.env'), 'A=FAKE-IMPORTED-DRAFT\n')
      t.presenter.importFile = path.join(dir, '.env')
      t.presenter.beforeImportChoice = () => t.bridge.endWindowSession()
      expect(await t.call({ call: 'choose_import_file', projectId: BILLING })).toEqual({ ok: false, cancelled: true })
      expect(errorOf(await t.call({ call: 'import_values', projectId: BILLING, env: 'prod', entries: [{ name: 'X', value: 'draft' }] })).code).toBe('denied')
      expect(t.agent.types()).not.toContain('import')
      await t.call({ call: 'window_session', action: 'unlock' })
      t.presenter.beforeImportChoice = () => { hello(t.ipc, t.page) }
      expect(await t.call({ call: 'choose_import_file', projectId: BILLING })).toEqual({ ok: false, cancelled: true })
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('import_values: one atomic session write with exact UTF-8 (import.one-atomic-session-write)', async () => {
    const t = make()
    await t.load()
    const r = await t.call({ call: 'import_values', projectId: BILLING, env: 'prod', entries: [
      { name: 'INVOICE_API_KEY', value: '  imported\nsecret  ' }, { name: 'IMPORT_EMPTY', value: '' }, { name: 'IMPORT_NEW', value: 'fresh' }] })
    expect(r).toMatchObject({ ok: true, response: { type: 'project' } })
    expect(t.agent.sent).toEqual([{ request: { type: 'import', project: { id: BILLING }, env: 'prod', entries: [
      { name: 'INVOICE_API_KEY', value: Buffer.from('  imported\nsecret  ').toString('base64') }, { name: 'IMPORT_EMPTY', value: '' },
      { name: 'IMPORT_NEW', value: Buffer.from('fresh').toString('base64') }] }, timeoutMs: 120_000 }])
    expect(t.order).toEqual([])
  })
})

describe('selection, events and shutdown', () => {
  it('ready returns the pending selection or the last project; select pushes once the page is ready', async () => {
    const t = make()
    t.state.state = { lastProjectId: BILLING }
    t.bridge.select({ kind: 'last' })
    expect(t.events()).toEqual([])
    expect(await t.load()).toEqual({ ok: true, selection: { kind: 'project', projectId: BILLING } })
    t.bridge.select({ kind: 'project', projectId: API })
    t.bridge.select({ kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } })
    t.bridge.select({ kind: 'project', projectId: '../x' } as never)
    expect(t.events()).toEqual([
      { event: 'select', selection: { kind: 'project', projectId: API } },
      { event: 'select', selection: { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } } },
    ])
    expect(await t.load()).toEqual({ ok: true, selection: { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } } })
    expect(await t.call({ call: 'remember_selection', projectId: API })).toEqual({ ok: true })
    expect(await t.call({ call: 'remember_selection', projectId: null })).toEqual({ ok: true })
    expect(t.state.remembered).toEqual([API, null])
  })

  it('ready names a vault other than the default one, for the page to show; the default vault is not named', async () => {
    expect(await make({ vault: '/private/tmp/v' }).load()).toEqual({ ok: true, selection: { kind: 'last' }, vault: '/private/tmp/v' })
    expect(await make({ vault: null }).load()).toEqual({ ok: true, selection: { kind: 'last' } })
  })

  it('sends events only to a trusted main frame after ready', async () => {
    const t = make()
    t.agent.emit('up')
    expect(t.events()).toEqual([])
    await t.load()
    t.contents.mainFrame.url = 'https://evil.example/'
    t.agent.emit('down')
    t.contents.mainFrame.url = START
    hello(t.ipc, t.page)
    t.agent.emit('up')
    expect(t.events()).toEqual([])
    await t.load()
    t.agent.emit('down')
    expect(t.events().map(e => e['event'])).toEqual(['window_session', 'agent'])
  })

  it('shutdown ends the edit session, stops events and refuses calls', async () => {
    const t = make()
    await t.load()
    t.agent.emit('up')
    await t.bridge.shutdown()
    expect(t.agent.last('window_session_end')).toEqual({ type: 'window_session_end' })
    expect(t.ipc.handlers.size).toBe(0)
    expect(t.ipc.listeners.size).toBe(0)
    const n = t.events().length
    t.agent.emit('down')
    expect(t.events().length).toBe(n)
    await t.bridge.shutdown()
    expect(t.agent.types().filter(x => x === 'window_session_end')).toHaveLength(1)

    const quiet = make()
    await quiet.load()
    await quiet.bridge.shutdown()
    expect(quiet.agent.types()).not.toContain('window_session_end')
  })

  it('never logs or pushes a value, a passphrase or a token over a full session', async () => {
    const t = make()
    await t.load()
    await t.call({ call: 'set_value', project: { id: API }, env: 'prod', name: 'X', kind: 'value', replace: false, value: NEW_VALUE })
    await t.call({ call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' })
    await t.call({ call: 'setup' })
    await t.call({ call: 'request', body: { type: 'status', auth: { passphrase: 'typed-into-the-page' } } })
    const out = t.log.lines.join('\n') + JSON.stringify(t.events())
    for (const s of SECRETS) expect(out).not.toContain(s)
  })
})

// Keep the fake's shape honest against the real one: these are the members bridge.ts reads.
const _shape: (keyof FakeContents)[] = ['id', 'isDestroyed', 'mainFrame']
void _shape
