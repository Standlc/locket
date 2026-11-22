/**
 * approval.ts against Approval.swift: the loop (needs_unlock → passphrase sheet → retry with auth, grant and pins;
 * three attempts; cancellation; one at a time; begin/end and the page events in order) and the pure ask()/retry().
 */
import { describe, expect, it } from 'vitest'
import type { PassphraseAsk } from '../../src/app/contracts.js'
import { Approval, ask, cleanGrant, retry } from '../../src/app/main/approval.js'
import { API, FakeAgent, FakeLog, FakePresenter, FakeUi, PASSPHRASE, SECRETS, fail, ok } from './fixtures/bridge-fakes.js'

const need = (fields: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'needs_unlock', methods: ['passphrase'], reason: 'reveal', op: 'get', project: { id: API, name: 'api' }, env: 'prod',
  names: ['PSQL_URL'], missing: [], canGrant: false, agent: null, verified: true, ...fields,
})

function setup() {
  const order: string[] = []
  const agent = new FakeAgent()
  const presenter = new FakePresenter()
  const log = new FakeLog()
  const approval = new Approval({ agent, presenter, ui: new FakeUi(order), log, push: e => order.push(`event.${(e as { state?: string }).state}`) })
  return { order, agent, presenter, log, approval }
}

describe('the approval loop', () => {
  it('needs_unlock → passphrase sheet → the same request again with auth and the pins', async () => {
    const { agent, presenter, approval, order, log } = setup()
    agent.handler = req => ok(req['auth'] === undefined ? need({ project: { id: '33333333-3333-4333-8333-333333333333', name: 'api' }, env: 'staging' }) : { type: 'value', value: 'eA==' })
    const request = { type: 'get', project: { id: API }, env: 'prod', name: 'PSQL_URL', purpose: 'reveal', grant: { type: 'until-lock' } }
    const o = await approval.run(request)
    expect(o).toEqual({ kind: 'response', response: { type: 'value', value: 'eA==' } })
    expect(agent.sent.map(s => s.timeoutMs)).toEqual([120_000, 120_000])
    expect(agent.sent[0]?.request).toEqual(request)
    expect(agent.sent[1]?.request).toEqual({
      type: 'get', project: { id: '33333333-3333-4333-8333-333333333333' }, env: 'staging', name: 'PSQL_URL', purpose: 'reveal', auth: { passphrase: PASSPHRASE },
    })
    expect(presenter.asks).toHaveLength(1)
    expect(presenter.asks[0]).toMatchObject({ title: 'Reveal PSQL_URL from api [staging]', canGrant: false, attemptsLeft: 3, wrong: false })
    expect(order).toEqual(['ui.begin', 'event.waiting', 'ui.end', 'event.done'])
    expect(approval.busy).toBe(false)
    expect(log.lines.join('\n')).not.toContain(PASSPHRASE)
  })

  it('three attempts on bad_passphrase, then the error; the sheet says wrong and counts down', async () => {
    const { agent, presenter, approval } = setup()
    agent.handler = req => ok(req['auth'] === undefined ? need() : { type: 'error', code: 'bad_passphrase', message: 'wrong passphrase' })
    const o = await approval.run({ type: 'get', project: { id: API }, env: 'prod', name: 'A', purpose: 'reveal' })
    expect(o).toEqual({ kind: 'response', response: { type: 'error', code: 'bad_passphrase', message: 'wrong passphrase' } })
    expect(agent.sent).toHaveLength(4)
    expect(presenter.asks.map(a => [a.attemptsLeft, a.wrong])).toEqual([[3, false], [2, true], [1, true]])
  })

  it('a wrong then a right passphrase (session.native-passphrase-retry-no-grants)', async () => {
    const { agent, presenter, approval } = setup()
    presenter.passphrases = [{ passphrase: 'wrong passphrase', grant: null }, { passphrase: PASSPHRASE, grant: { type: 'minutes', minutes: 15 } }]
    agent.handler = req => {
      const auth = req['auth'] as { passphrase: string } | undefined
      if (auth === undefined) return ok(need({ reason: 'admin', op: 'window_session', project: null, env: null, names: [] }))
      return ok(auth.passphrase === PASSPHRASE ? { type: 'window_session', unlocked: true, available: true, expiresAt: null } : { type: 'error', code: 'bad_passphrase', message: 'no' })
    }
    const o = await approval.run({ type: 'window_session' })
    expect(o.kind).toBe('response')
    expect(presenter.asks.map(a => [a.title, a.canGrant, a.attemptsLeft, a.wrong])).toEqual([['Unlock Load Secrets', false, 3, false], ['Unlock Load Secrets', false, 2, true]])
    expect(agent.sent.every(s => s.request['grant'] === undefined)).toBe(true)
  })

  it('cancel at the sheet, or a cancelled denial, is the quiet cancelled outcome', async () => {
    const a = setup()
    a.presenter.passphrases = [null]
    a.agent.handler = () => ok(need())
    expect(await a.approval.run({ type: 'get' })).toEqual({ kind: 'cancelled' })
    expect(a.agent.sent).toHaveLength(1)
    expect(a.order).toEqual(['ui.begin', 'event.waiting', 'ui.end', 'event.done'])

    const b = setup()
    b.agent.handler = () => ok({ type: 'error', code: 'denied', message: 'cancelled', cancelled: true })
    expect(await b.approval.run({ type: 'get' })).toEqual({ kind: 'cancelled' })
    b.agent.handler = req => ok(req['auth'] === undefined ? need() : { type: 'error', code: 'denied', message: 'cancelled', cancelled: true })
    expect(await b.approval.run({ type: 'get' })).toEqual({ kind: 'cancelled' })
    b.agent.handler = () => ok({ type: 'error', code: 'denied', message: 'no' })
    expect(await b.approval.run({ type: 'get' })).toEqual({ kind: 'response', response: { type: 'error', code: 'denied', message: 'no' } })
  })

  it('an empty passphrase is a cancel; a second needs_unlock and link failures are errors', async () => {
    const a = setup()
    a.presenter.passphrases = [{ passphrase: '', grant: null }]
    a.agent.handler = () => ok(need())
    expect(await a.approval.run({ type: 'get' })).toEqual({ kind: 'cancelled' })
    expect(a.agent.sent).toHaveLength(1)

    const b = setup()
    b.agent.handler = () => ok(need())
    expect(await b.approval.run({ type: 'get' })).toEqual({ kind: 'failure', failure: { code: 'internal', message: 'the agent asked for approval again', hints: [] } })
    b.agent.handler = () => fail('agent_unavailable', 'the agent stopped while handling the request')
    expect(await b.approval.run({ type: 'get' })).toMatchObject({ kind: 'failure', failure: { code: 'agent_unavailable' } })
    expect(b.approval.busy).toBe(false)
  })

  it('one approval-needing request at a time; begin/end and events around the waiting one only', async () => {
    const { agent, presenter, approval, order } = setup()
    let release: () => void = () => undefined
    presenter.gate = new Promise(r => { release = r })
    agent.handler = req => ok(req['auth'] === undefined ? need() : { type: 'value', value: 'eA==' })
    const first = approval.run({ type: 'get', name: 'A' })
    await new Promise(r => setTimeout(r, 0))
    expect(approval.busy).toBe(true)
    expect(await approval.run({ type: 'get', name: 'B' })).toEqual({
      kind: 'failure', failure: { code: 'invalid_request', message: 'another request is waiting for approval; finish it first', hints: [] },
    })
    release()
    expect((await first).kind).toBe('response')
    expect(order).toEqual(['ui.begin', 'event.waiting', 'ui.end', 'event.done'])
    expect(agent.sent.map(s => s.request['name'])).toEqual(['A', 'A'])
  })

  it('ends the approval UI even when the agent link throws', async () => {
    const { agent, approval, order } = setup()
    agent.handler = () => { throw new Error('boom') }
    await expect(approval.run({ type: 'get' })).rejects.toThrow('boom')
    expect(order).toEqual(['ui.begin', 'event.waiting', 'ui.end', 'event.done'])
    expect(approval.busy).toBe(false)
  })

  it('sends a grant only when the sheet could offer it, rebuilt and bounded', async () => {
    const { agent, presenter, approval } = setup()
    presenter.passphrases = [{ passphrase: PASSPHRASE, grant: { type: 'minutes', minutes: 60 } }]
    agent.handler = req => ok(req['auth'] === undefined
      ? need({ reason: 'write', op: 'update_entry', names: ['A'], canGrant: true, grantKind: 'write', untilLock: false, maxMinutes: 720 })
      : { type: 'project' })
    await approval.run({ type: 'update_entry', project: { id: API }, env: 'prod', name: 'A' })
    expect(agent.sent[1]?.request['grant']).toEqual({ type: 'minutes', minutes: 60 })
    expect(presenter.asks[0]).toMatchObject({ canGrant: true, grantLabel: 'Remember for api [prod] (writes):', untilLock: false, maxMinutes: 720 })
  })
})

describe('retry()', () => {
  it('pins project and env for the ops that have them, drops a page grant, keeps create.env', () => {
    const n = need({ project: { id: API, name: 'api' }, env: 'prod', canGrant: true })
    expect(retry({ type: 'set', name: 'A', create: { project: { name: 'x', scopes: [] }, env: true }, grant: { type: 'until-lock' } }, n, 'p', { type: 'minutes', minutes: 15 }))
      .toEqual({ type: 'set', name: 'A', project: { id: API }, env: 'prod', create: { env: true }, auth: { passphrase: 'p' }, grant: { type: 'minutes', minutes: 15 } })
    expect(retry({ type: 'env_add', name: 'dev', create: { project: { name: 'x', scopes: [] } } }, n, 'p', null))
      .toEqual({ type: 'env_add', name: 'dev', project: { id: API }, auth: { passphrase: 'p' } })
    expect(retry({ type: 'window_session', grant: { type: 'once' } }, need({ project: null, env: null, canGrant: false }), 'p', { type: 'minutes', minutes: 5 }))
      .toEqual({ type: 'window_session', auth: { passphrase: 'p' } })
    expect(retry({ type: 'project_add', name: 'x' }, need({ project: { id: null, name: 'x' }, env: null }), 'p', null))
      .toEqual({ type: 'project_add', name: 'x', auth: { passphrase: 'p' } })
    expect(retry({ type: 'env_rename', project: { id: 'old' }, from: 'a', to: 'b' }, n, 'p', null))
      .toEqual({ type: 'env_rename', project: { id: API }, from: 'a', to: 'b', auth: { passphrase: 'p' } })
  })

  it('cleanGrant never grants more than the sheet offered', () => {
    const sheet: PassphraseAsk = { title: '', lines: [], canGrant: true, grantLabel: '', untilLock: false, maxMinutes: 60, attemptsLeft: 3, wrong: false }
    expect(cleanGrant({ type: 'minutes', minutes: 60 }, sheet)).toEqual({ type: 'minutes', minutes: 60 })
    expect(cleanGrant({ type: 'minutes', minutes: 61 }, sheet)).toBeNull()
    expect(cleanGrant({ type: 'minutes', minutes: 0 }, sheet)).toBeNull()
    expect(cleanGrant({ type: 'minutes', minutes: 1.5 }, sheet)).toBeNull()
    expect(cleanGrant({ type: 'until-lock' }, sheet)).toBeNull()
    expect(cleanGrant({ type: 'until-lock' }, { ...sheet, untilLock: true })).toEqual({ type: 'until-lock' })
    expect(cleanGrant({ type: 'minutes', minutes: 15 }, { ...sheet, canGrant: false })).toBeNull()
    expect(cleanGrant(null, sheet)).toBeNull()
  })
})

describe('ask()', () => {
  it('titles as the terminal header does', () => {
    const title = (fields: Record<string, unknown>, request: Record<string, unknown> = {}): string => ask(need(fields), request, 3, false).title
    expect(title({})).toBe('Reveal PSQL_URL from api [prod]')
    expect(title({}, { purpose: 'copy' })).toBe('Copy PSQL_URL from api [prod]')
    expect(title({ names: [] })).toBe('Reveal a secret from api [prod]')
    expect(title({ op: 'export', names: ['A', 'B'] })).toBe('Export 2 secrets from api [prod]')
    expect(title({ op: 'export', names: ['A'] })).toBe('Export 1 secret from api [prod]')
    expect(title({ reason: 'write', names: ['A', 'B', 'C', 'D', 'E', 'F'] })).toBe('Change A, B, C, D and 2 more in api [prod]')
    expect(title({ reason: 'write', names: [] })).toBe('Change secrets in api [prod]')
    expect(title({ reason: 'run', names: ['A'], env: null })).toBe('Use 1 secret from api')
    expect(title({ reason: 'admin', op: 'project_remove' })).toBe('Remove project api')
    expect(title({ reason: 'admin', op: 'window_session', project: null })).toBe('Unlock Load Secrets')
    expect(title({ reason: 'admin', op: 'some_new_op', project: null })).toBe('some new op')
    expect(title({ reason: 'admin', op: 'constructor', project: null })).toBe('constructor')
    expect(title({ reason: undefined, op: undefined, project: null }, { type: 'env_default' })).toBe('Set the default environment of')
  })

  it('lines, grant fields and bounds', () => {
    expect(ask(need({ detail: 'one line', agent: 'claude (4242)' }), {}, 3, false).lines)
      .toEqual(['one line', 'Requested by an AI agent: claude (4242). This approval covers this request only.'])
    expect(ask(need({ verified: false, whyUnverified: 'no helper' }), {}, 3, false).lines).toEqual(['This approval covers this request only: no helper.'])
    expect(ask(need({ verified: false }), {}, 3, false).lines).toEqual(['This approval covers this request only: the requesting process could not be verified.'])
    const g = ask(need({ canGrant: true, grantKind: 'run', untilLock: true, maxMinutes: 5000 }), {}, 2, true)
    expect(g).toMatchObject({ canGrant: true, grantLabel: 'Remember for api [prod] (runs):', untilLock: true, maxMinutes: 720, attemptsLeft: 2, wrong: true })
    expect(ask(need({ canGrant: false, untilLock: true, maxMinutes: 0 }), {}, 1, false)).toMatchObject({ untilLock: false, maxMinutes: 1 })
    expect(ask(need({ canGrant: 'yes' }), {}, 1, false).canGrant).toBe(false)
    expect(JSON.stringify(ask(need(), { auth: { passphrase: PASSPHRASE } }, 1, false))).not.toContain(SECRETS[2])
  })
})
