/**
 * src/agent/tokens.ts: the token store (hash only, entry ids, 30-day and session tokens, tombstones, revoke, lock,
 * session end) and every §9.5 error with its exact message, code, exit code and hints.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { createHash } from 'node:crypto'
import {
  MAX_TOKEN_TOMBSTONES, TokenStore, checkTokenCoverage, checkTokenDecision, checkTokenSession, durationText, endTime,
  hashToken, isTokenDuration, liveToken, rootLabel, tokenAuditDetail, tokenBinding, tokenEndedText, tokenFields,
  tokenHints, tokenLifetime, tokenNeedsSecureEnclave, tokenNoGui, tokenPanelFailed, tokenRefusal, tokenView,
  tokenWaitedTooLong, validateTokenRequest,
} from '../src/agent/tokens.js'
import type { TokenHintContext } from '../src/agent/tokens.js'
import { agentLabel, detectAgent } from '../src/agent/detect.js'
import { DEFAULT_SETTINGS, MAX_TOKEN_MINUTES, SecretsError, TOKEN_RE, exitCodeFor } from '../src/types.js'
import type { AgentToken, ErrorCode, TokenEndReason, UnverifiedReason } from '../src/types.js'
import {
  CLAUDE_MARKERS, CLAUDE_NATIVE, HUMAN_API, LAUNCHD_CHILD, MARKER_ONLY, WINDOW, cli, refOf, unverified, verified,
} from './fixtures/fake-peer.js'

const S = DEFAULT_SETTINGS
const T0 = new Date(2026, 10, 8, 14, 41, 0).getTime()   // local time: Nov 8 14:41
const MIN = 60_000

const CLAUDE_ROOT = { ...refOf(CLAUDE_NATIVE.chain[2]!), name: 'claude', path: CLAUDE_NATIVE.chain[2]!.path }

function fields(over: Partial<Omit<AgentToken, 'id' | 'hash'>> = {}): Omit<AgentToken, 'id' | 'hash'> {
  return {
    projectId: 'p-api', env: 'staging', names: ['PSQL_URL', 'STRIPE_KEY'], entryIds: ['e-psql', 'e-stripe'],
    requested: ['PSQL_URL', 'STRIPE_KEY'], label: 'claude: fix the failing payment tests', root: { ...CLAUDE_ROOT },
    agent: 'claude (4242)', until: 'time', created_at: T0, expires_at: T0 + 60 * MIN, ...over,
  }
}

function caught(f: () => unknown): SecretsError {
  try {
    f()
  } catch (e) {
    if (e instanceof SecretsError) return e
    throw e
  }
  throw new Error('expected a SecretsError')
}

function expectError(f: () => unknown, code: ErrorCode, message: string, hints?: string[]): SecretsError {
  const e = caught(f)
  expect(e.code).toBe(code)
  expect(e.message).toBe(message)
  if (hints !== undefined) expect(e.hints).toEqual(hints)
  return e
}

const CTX: TokenHintContext = { env: 'staging', names: ['PSQL_URL', 'STRIPE_KEY'], projectFlag: '', command: 'npm test' }
const HINTS = [
  'secrets request --env staging --only PSQL_URL,STRIPE_KEY  # ask for a new token',
  'env -u SECRETS_TOKEN secrets run --env staging -- npm test  # approve this run once instead',
]

afterEach(() => {
  vi.useRealTimers()
})

describe('TokenStore: issue and lookup', () => {
  it('lst_ + 43 base64url characters; only its SHA-256 is kept; the string is returned once', () => {
    const store = new TokenStore()
    const { token, record } = store.issue(fields())
    expect(token).toMatch(TOKEN_RE)
    expect(record.hash).toBe(createHash('sha256').update(token, 'utf8').digest('hex'))
    expect(record.hash).toBe(hashToken(token))
    expect(record.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(JSON.stringify(record)).not.toContain(token)
    expect(JSON.stringify(store.list(T0))).not.toContain(token)
    expect(JSON.stringify(store)).not.toContain(token.slice(4))
    expect(store.lookup(token, T0)).toEqual({ record })
    const second = store.issue(fields())
    expect(second.token).not.toBe(token)
    expect(store.size).toBe(2)
  })

  it('unknown tokens: never issued here, a different agent, a typo', () => {
    const store = new TokenStore()
    const { token } = store.issue(fields())
    expect(store.lookup(`lst_${'A'.repeat(43)}`, T0)).toEqual({ unknown: true })
    expect(store.lookup(token.slice(0, -1) + (token.endsWith('A') ? 'B' : 'A'), T0)).toEqual({ unknown: true })
    expect(new TokenStore().lookup(token, T0)).toEqual({ unknown: true })
  })

  it('lookup returns copies: changing them changes nothing', () => {
    const store = new TokenStore()
    const { token } = store.issue(fields())
    const r = store.lookup(token, T0) as { record: AgentToken }
    r.record.entryIds.push('e-other')
    r.record.root.pid = 1
    expect((store.lookup(token, T0) as { record: AgentToken }).record.entryIds).toEqual(['e-psql', 'e-stripe'])
  })

  it('refuses inconsistent records (internal): nothing is issued', () => {
    const store = new TokenStore()
    const bad: Array<Partial<Omit<AgentToken, 'id' | 'hash'>>> = [
      { names: [] }, { entryIds: ['e-psql'] }, { names: ['A', 'A'], entryIds: ['x', 'y'], requested: ['A'] },
      { names: ['PSQL_URL', 'OTHER'], requested: ['PSQL_URL'] }, { entryIds: ['e', 'e'] },
      { until: 'session' }, { until: 'time', expires_at: null }, { expires_at: T0 },
      { expires_at: T0 + (MAX_TOKEN_MINUTES + 1) * MIN }, { root: { ...CLAUDE_ROOT, pid: 1 } }, { label: 'x\ny' },
      { label: 'x'.repeat(65) }, { projectId: '' },
    ]
    for (const over of bad) expect(() => store.issue(fields(over)), JSON.stringify(over)).toThrowError(SecretsError)
    expect(store.size).toBe(0)
    // The edges are fine: a 30-day token, a session token.
    expect(store.issue(fields({ expires_at: T0 + MAX_TOKEN_MINUTES * MIN })).record.until).toBe('time')
    expect(store.issue(fields({ until: 'session', expires_at: null })).record.expires_at).toBeNull()
  })
})

describe('TokenStore: lifetimes', () => {
  it('a timed token expires at its expires_at (tombstone time = expiry), and nextExpiry/prune/list follow', () => {
    const store = new TokenStore()
    const { token, record } = store.issue(fields({ expires_at: T0 + 15 * MIN }))
    const session = store.issue(fields({ until: 'session', expires_at: null }))
    expect(store.nextExpiry(T0)).toBe(T0 + 15 * MIN)
    expect(store.lookup(token, T0 + 15 * MIN - 1)).toEqual({ record })
    expect(store.lookup(token, T0 + 15 * MIN)).toEqual({ ended: 'expired', at: T0 + 15 * MIN, record })
    expect(store.lookup(token, T0 + 99 * MIN)).toEqual({ ended: 'expired', at: T0 + 15 * MIN, record })
    expect(store.list(T0 + 16 * MIN).map(t => t.id)).toEqual([session.record.id])
    expect(store.nextExpiry(T0 + 16 * MIN)).toBeNull()                           // session tokens have none
    expect(store.size).toBe(1)
  })

  it('a session token and a 30-day token outlive agent_idle_minutes (fake timers) and end on a lock event', () => {
    vi.useFakeTimers()
    vi.setSystemTime(T0)
    const store = new TokenStore()
    const session = store.issue(fields({ until: 'session', expires_at: null, created_at: Date.now() }))
    const month = store.issue(fields({ created_at: Date.now(), expires_at: Date.now() + MAX_TOKEN_MINUTES * MIN }))
    const idle = S.agent_idle_minutes * MIN
    vi.advanceTimersByTime(idle + MIN)
    store.prune(Date.now())
    expect(store.size).toBe(2)
    vi.advanceTimersByTime(7 * 24 * 60 * MIN)                                     // a week later
    expect(store.lookup(session.token, Date.now())).toEqual({ record: session.record })
    expect(store.lookup(month.token, Date.now())).toEqual({ record: month.record })
    expect(store.nextExpiry(Date.now())).toBe(T0 + MAX_TOKEN_MINUTES * MIN)
    // The screen locks: every token ends ('locked'), whatever its duration.
    expect(store.revoke('all', 'locked', Date.now())).toBe(2)
    expect(store.lookup(session.token, Date.now())).toMatchObject({ ended: 'locked' })
    expect(store.lookup(month.token, Date.now())).toMatchObject({ ended: 'locked' })
    expect(store.size).toBe(0)
    expect(store.nextExpiry(Date.now())).toBeNull()
  })

  it('a 30-day token ends at 30 days, a session token never by time', () => {
    const store = new TokenStore()
    const month = store.issue(fields({ expires_at: T0 + MAX_TOKEN_MINUTES * MIN }))
    const session = store.issue(fields({ until: 'session', expires_at: null }))
    const later = T0 + MAX_TOKEN_MINUTES * MIN
    expect(store.lookup(month.token, later)).toMatchObject({ ended: 'expired', at: later })
    expect(store.lookup(session.token, later + 365 * 24 * 60 * MIN)).toEqual({ record: session.record })
  })

  it('revoke by id, revokeWhere (scope_removed), endSession, roots', () => {
    const store = new TokenStore()
    const a = store.issue(fields())
    const b = store.issue(fields({ env: 'prod' }))
    const human = { ...refOf(HUMAN_API.chain[1]!), name: 'zsh', path: '/bin/zsh' }
    const c = store.issue(fields({ root: human, agent: null }))
    expect(store.roots()).toEqual([refOf(CLAUDE_NATIVE.chain[2]!), refOf(HUMAN_API.chain[1]!)])
    expect(store.revoke('no-such-id', 'revoked')).toBe(0)
    expect(store.revoke(a.record.id, 'revoked', T0 + 1)).toBe(1)
    expect(store.lookup(a.token, T0 + 2)).toEqual({ ended: 'revoked', at: T0 + 1, record: a.record })
    expect(store.revokeWhere(t => t.projectId === 'p-api' && t.env === 'prod', 'scope_removed')).toBe(1)
    expect(store.lookup(b.token, T0)).toMatchObject({ ended: 'scope_removed' })
    expect(store.endSession(refOf(CLAUDE_NATIVE.chain[2]!))).toBe(0)                 // a and b already ended
    expect(store.endSession({ ...refOf(HUMAN_API.chain[1]!), uniqueid: 1 })).toBe(0)  // a reused pid is another process
    expect(store.endSession(refOf(HUMAN_API.chain[1]!))).toBe(1)
    expect(store.lookup(c.token, T0)).toMatchObject({ ended: 'session_ended', record: { root: { name: 'zsh' } } })
    expect(store.roots()).toEqual([])
    expect(store.revoke(a.record.id, 'revoked')).toBe(0)                           // tombstones are not live
  })

  it('tombstones: at most 1024, oldest dropped (then the token is unknown)', () => {
    expect(MAX_TOKEN_TOMBSTONES).toBe(1024)
    const store = new TokenStore({ maxTombstones: 3 })
    const issued = Array.from({ length: 4 }, () => store.issue(fields()))
    expect(store.revoke('all', 'revoked')).toBe(4)
    expect(store.tombstones).toBe(3)
    expect(store.lookup(issued[0]!.token, T0)).toEqual({ unknown: true })
    expect(store.lookup(issued[3]!.token, T0)).toMatchObject({ ended: 'revoked' })
    const big = new TokenStore()
    for (let i = 0; i < 1030; i++) big.issue(fields())
    big.revoke('all', 'locked')
    expect(big.tombstones).toBe(1024)
  })
})

describe('issuing: §9.5 step 1', () => {
  const api = {
    name: 'api',
    entries: [
      { id: 'e-psql', env: 'staging', name: 'PSQL_URL' }, { id: 'e-stripe', env: 'staging', name: 'STRIPE_KEY' },
      { id: 'e-prod', env: 'prod', name: 'ONLY_PROD' },
    ],
  }

  it('names deduplicated, mapped to their entry ids; duration and label kept', () => {
    const r = validateTokenRequest({ names: ['STRIPE_KEY', 'PSQL_URL', 'STRIPE_KEY'], duration: { type: 'minutes', minutes: 60 }, label: 'fix tests' }, api, 'staging')
    expect(r).toEqual({
      names: ['STRIPE_KEY', 'PSQL_URL'], entries: [{ id: 'e-stripe', name: 'STRIPE_KEY' }, { id: 'e-psql', name: 'PSQL_URL' }],
      duration: { type: 'minutes', minutes: 60 }, label: 'fix tests',
    })
    expect(validateTokenRequest({ names: ['PSQL_URL'], duration: { type: 'session' }, label: '' }, api, 'staging').label).toBeNull()
    expect(validateTokenRequest({ names: ['PSQL_URL'], duration: { type: 'minutes', minutes: MAX_TOKEN_MINUTES } }, api, 'staging').duration.type).toBe('minutes')
  })

  it('every error, with its message and exit code', () => {
    const d = { type: 'minutes', minutes: 60 }
    const e1 = expectError(() => validateTokenRequest({ names: [], duration: d }, api, 'staging'), 'invalid_request', 'name the secrets the command needs: --only A,B')
    expect(exitCodeFor(e1.code)).toBe(2)
    expectError(() => validateTokenRequest({ names: undefined, duration: d }, api, 'staging'), 'invalid_request', 'name the secrets the command needs: --only A,B')
    const e2 = expectError(() => validateTokenRequest({ names: ['DB-URL'], duration: d }, api, 'staging'), 'invalid_name',
      'invalid secret name "DB-URL"\nnames match [A-Za-z_][A-Za-z0-9_]* and may not start with __LOAD_SECRETS')
    expect(exitCodeFor(e2.code)).toBe(2)
    const e3 = expectError(() => validateTokenRequest({ names: ['PSQL_URL', 'ONLY_PROD'], duration: d }, api, 'staging'), 'not_found',
      'no entry named ONLY_PROD in api [staging]', ['secrets ls --project api'])
    expect(exitCodeFor(e3.code)).toBe(1)
    for (const bad of [{ type: 'minutes', minutes: 0 }, { type: 'minutes', minutes: MAX_TOKEN_MINUTES + 1 }, { type: 'minutes', minutes: 1.5 }, { type: 'forever' }, null]) {
      expectError(() => validateTokenRequest({ names: ['PSQL_URL'], duration: bad }, api, 'staging'), 'invalid_request',
        'the token duration must be a whole number of minutes from 1 to 43200 (30 days), or session')
    }
    for (const label of ['x'.repeat(65), 'a\tb', 'a\u0085b', 7]) {
      expectError(() => validateTokenRequest({ names: ['PSQL_URL'], duration: d, label }, api, 'staging'), 'invalid_request',
        'the --as label must be at most 64 characters, without control characters')
    }
    expect(isTokenDuration({ type: 'session' })).toBe(true)
  })
})

describe('issuing: §9.5 step 2 (identity and binding)', () => {
  it('a verified agent by executable binds to it; no agent binds to the requester\'s parent', () => {
    const b = tokenBinding(CLAUDE_NATIVE, S)
    expect(b.root).toEqual(CLAUDE_ROOT)
    expect(agentLabel(b.detection)).toBe('claude (4242)')
    expect(tokenBinding(HUMAN_API, S).root).toMatchObject({ pid: 5100, name: 'zsh' })
    expect(tokenRefusal(CLAUDE_NATIVE, S)).toBeNull()
    expect(rootLabel(b.root)).toBe('claude (4242)')
  })

  it('unverified (each reason, and no identity at all): no_auth_method, exit 5, hint secrets doctor', () => {
    const texts: Record<UnverifiedReason, string> = {
      no_helper: 'the native helper is not available, so the calling process cannot be verified',
      helper_failed: 'the native helper could not read the calling process',
      pid_reused: 'the calling process changed while it was being read',
      link_broken: 'the calling process changed while it was being read',
      too_deep: 'the calling process is nested too deeply to verify',
    }
    for (const [reason, why] of Object.entries(texts) as [UnverifiedReason, string][]) {
      const e = expectError(() => tokenBinding(unverified(reason), S), 'no_auth_method',
        `agent tokens need the kernel-verified identity of the requesting process: ${why}`, ['secrets doctor'])
      expect(exitCodeFor(e.code)).toBe(5)
    }
    expectError(() => tokenBinding(null, S), 'no_auth_method',
      'agent tokens need the kernel-verified identity of the requesting process: the native helper could not read the calling process')
  })

  it('a marker-only agent under a per-command shell is refused (exit 5)', () => {
    const e = expectError(() => tokenBinding(MARKER_ONLY, S), 'no_auth_method',
      'this command runs under an AI agent (marker CURSOR_AGENT=1) that has no process of its own in the chain, so a token cannot be bound to its session\n'
      + 'add the agent\'s executable to the agent list, or run without a token: each secrets run then asks for approval',
      ['secrets doctor  # shows the chain and the agent list'])
    expect(exitCodeFor(e.code)).toBe(5)
    expect(tokenRefusal(MARKER_ONLY, S)).toBe('this command runs under an AI agent (marker CURSOR_AGENT=1) that has no process of its own in the chain, so a token cannot be bound to its session')
  })

  it('no root (no agent, parent launchd, or the window host): invalid_request, exit 2', () => {
    for (const id of [LAUNCHD_CHILD, WINDOW]) {
      const e = expectError(() => tokenBinding(id, S), 'invalid_request', 'secrets request must run inside a session (its parent is launchd)', [])
      expect(exitCodeFor(e.code)).toBe(2)
    }
  })
})

describe('issuing: steps 3-6', () => {
  it('no_gui, no Secure Enclave, panel failure, waited too long: messages, hints, exit 5', () => {
    const cases: Array<[SecretsError, ErrorCode, string, string[]]> = [
      [tokenNoGui(), 'no_gui', 'the token panel needs this Mac\'s screen (this request comes over SSH)', []],
      [tokenNeedsSecureEnclave('this vault has no Secure Enclave key'), 'no_auth_method',
        'agent tokens are approved at this Mac with the Secure Enclave key (Touch ID, or the login password on a Mac without Touch ID): this vault has no Secure Enclave key',
        ['secrets enroll-touch-id  # works with the login password on a Mac without Touch ID', 'secrets doctor']],
      [tokenPanelFailed('untrusted_launcher'), 'no_auth_method', 'the token panel failed (untrusted_launcher)', []],
      [tokenWaitedTooLong(), 'no_auth_method', 'the request waited too long behind another approval; run it again', []],
    ]
    for (const [e, code, message, hints] of cases) {
      expect(e).toBeInstanceOf(SecretsError)
      expect([e.code, e.message, e.hints]).toEqual([code, message, hints])
      expect(exitCodeFor(e.code)).toBe(5)
    }
  })

  it('step 5: the decision must be a non-empty subset with a valid duration, else internal "malformed panel decision"', () => {
    const req = ['PSQL_URL', 'STRIPE_KEY']
    expect(checkTokenDecision({ kind: 'token', names: ['STRIPE_KEY'], duration: { type: 'session' } }, req)).toEqual({ names: ['STRIPE_KEY'], duration: { type: 'session' } })
    expect(checkTokenDecision({ kind: 'token', names: ['STRIPE_KEY', 'PSQL_URL'], duration: { type: 'minutes', minutes: 4320 } }, req))
      .toEqual({ names: ['PSQL_URL', 'STRIPE_KEY'], duration: { type: 'minutes', minutes: 4320 } })
    const bad: unknown[] = [
      null, { kind: 'approval', choice: { type: 'once' } }, { kind: 'token', names: [], duration: { type: 'session' } },
      { kind: 'token', names: ['OTHER'], duration: { type: 'session' } }, { kind: 'token', names: ['PSQL_URL', 'PSQL_URL'], duration: { type: 'session' } },
      { kind: 'token', names: ['PSQL_URL'], duration: { type: 'minutes', minutes: MAX_TOKEN_MINUTES + 1 } },
      { kind: 'token', names: ['PSQL_URL'], duration: { type: 'minutes', minutes: 0 } }, { kind: 'token', names: ['PSQL_URL'] },
    ]
    for (const d of bad) {
      const e = expectError(() => checkTokenDecision(d, req), 'internal', 'malformed panel decision')
      expect(exitCodeFor(e.code)).toBe(1)
    }
  })

  it('step 6: lifetimes, the duration text and the audit detail; tokenFields covers the approved entries only', () => {
    expect(tokenLifetime({ type: 'minutes', minutes: 15 }, T0)).toEqual({ until: 'time', expires_at: T0 + 15 * MIN })
    expect(tokenLifetime({ type: 'session' }, T0)).toEqual({ until: 'session', expires_at: null })
    const who = { agent: 'claude (4242)', root: CLAUDE_ROOT }
    expect(durationText({ type: 'minutes', minutes: 15 }, who)).toBe('15 minutes')
    expect(durationText({ type: 'minutes', minutes: 1 }, who)).toBe('1 minute')
    expect(durationText({ type: 'minutes', minutes: 60 }, who)).toBe('1 hour')
    expect(durationText({ type: 'minutes', minutes: 240 }, who)).toBe('4 hours')
    expect(durationText({ type: 'minutes', minutes: 90 }, who)).toBe('90 minutes')
    expect(durationText({ type: 'minutes', minutes: 4320 }, who)).toBe('3 days')
    expect(durationText({ type: 'minutes', minutes: MAX_TOKEN_MINUTES }, who)).toBe('30 days')
    expect(durationText({ type: 'session' }, who)).toBe('until claude (4242) exits')
    expect(durationText({ type: 'session' }, { agent: null, root: { name: 'zsh', pid: 5100 } })).toBe('until zsh (5100) exits')
    expect(tokenAuditDetail(['A', 'B', 'C'], { type: 'minutes', minutes: 15 }, who)).toBe('requested A,B,C; 15 minutes')

    const binding = tokenBinding(CLAUDE_NATIVE, S)
    const requested = { names: ['PSQL_URL', 'STRIPE_KEY'], entries: [{ id: 'e-psql', name: 'PSQL_URL' }, { id: 'e-stripe', name: 'STRIPE_KEY' }], duration: { type: 'minutes' as const, minutes: 60 }, label: null }
    const f = tokenFields({ projectId: 'p-api', env: 'staging', requested, approved: { names: ['STRIPE_KEY'], duration: { type: 'session' } }, binding, agent: agentLabel(binding.detection), now: T0 })
    expect(f).toEqual({
      projectId: 'p-api', env: 'staging', names: ['STRIPE_KEY'], entryIds: ['e-stripe'], requested: ['PSQL_URL', 'STRIPE_KEY'],
      label: null, root: CLAUDE_ROOT, agent: 'claude (4242)', until: 'session', created_at: T0, expires_at: null,
    })
    expect(new TokenStore().issue(f).record.entryIds).toEqual(['e-stripe'])
  })

  it('the wire view never carries the hash', () => {
    const { record } = new TokenStore().issue(fields())
    const v = tokenView(record, { id: 'p-api', name: 'api' })
    expect(v).toEqual({
      id: record.id, project: { id: 'p-api', name: 'api' }, env: 'staging', names: ['PSQL_URL', 'STRIPE_KEY'],
      requested: ['PSQL_URL', 'STRIPE_KEY'], label: 'claude: fix the failing payment tests', root: { pid: 4242, name: 'claude', path: CLAUDE_ROOT.path },
      agent: 'claude (4242)', until: 'time', created_at: T0, expires_at: T0 + 60 * MIN,
    })
    expect(JSON.stringify(v)).not.toContain(record.hash)
  })
})

describe('using: §9.5 steps 1-2 (liveToken)', () => {
  const ctx = (): TokenHintContext => CTX

  it('the hints: ask for a new token, or approve this run once', () => {
    expect(tokenHints(CTX)).toEqual(HINTS)
    expect(tokenHints({ ...CTX, projectFlag: ' --project api' })).toEqual([
      'secrets request --env staging --only PSQL_URL,STRIPE_KEY --project api  # ask for a new token',
      'env -u SECRETS_TOKEN secrets run --env staging --project api -- npm test  # approve this run once instead',
    ])
    expect(tokenHints({ env: null, names: null, projectFlag: '', command: "sh -c 'echo $X'" })).toEqual([
      'secrets request --env ENV --only NAMES  # ask for a new token',
      "env -u SECRETS_TOKEN secrets run -- sh -c 'echo $X'  # approve this run once instead",
    ])
  })

  it('not a load-secrets token → token_invalid, exit 7', () => {
    const store = new TokenStore()
    for (const t of ['', 'lst_short', `lst_${'A'.repeat(42)}!`, `LST_${'A'.repeat(43)}`, 42, undefined]) {
      const e = expectError(() => liveToken(store, t, T0, ctx), 'token_invalid', 'SECRETS_TOKEN is not a load-secrets token', HINTS)
      expect(exitCodeFor(e.code)).toBe(7)
    }
  })

  it('unknown → token_invalid, exit 7', () => {
    const e = expectError(() => liveToken(new TokenStore(), `lst_${'A'.repeat(43)}`, T0, ctx), 'token_invalid',
      'SECRETS_TOKEN is not known to this agent (it was never issued here, or the agent restarted since)', HINTS)
    expect(exitCodeFor(e.code)).toBe(7)
  })

  it('ended: expired today / another day, revoked, locked, session ended, scope removed; hints from the token', () => {
    const cases: Array<[TokenEndReason, string]> = [
      ['revoked', 'SECRETS_TOKEN was revoked'],
      ['locked', 'SECRETS_TOKEN ended when the vault locked'],
      ['session_ended', 'SECRETS_TOKEN ended when its session (claude 4242) exited'],
      ['scope_removed', 'SECRETS_TOKEN ended when its environment or project changed'],
    ]
    for (const [reason, message] of cases) {
      const store = new TokenStore()
      const { token } = store.issue(fields())
      store.revoke('all', reason, T0)
      let seen: AgentToken | null = null
      const e = expectError(() => liveToken(store, token, T0 + MIN, r => { seen = r; return { ...CTX, env: r?.env ?? null, names: r?.names ?? null } }), 'token_invalid', message, HINTS)
      expect(exitCodeFor(e.code)).toBe(7)
      expect(seen).not.toBeNull()
    }
    const store = new TokenStore()
    const { token } = store.issue(fields({ expires_at: T0 + 60 * MIN }))
    expectError(() => liveToken(store, token, T0 + 61 * MIN, ctx), 'token_invalid', 'SECRETS_TOKEN expired at 15:41', HINTS)
    expectError(() => liveToken(store, token, T0 + 24 * 60 * MIN, ctx), 'token_invalid', 'SECRETS_TOKEN expired at Nov 8 15:41', HINTS)
    expect(endTime(new Date(2026, 0, 3, 9, 5).getTime(), new Date(2026, 0, 4, 9, 5).getTime())).toBe('Jan 3 09:05')
    const { record } = new TokenStore().issue(fields())
    expect(tokenEndedText('expired', T0, record, T0)).toBe('SECRETS_TOKEN expired at 14:41')
  })

  it('a live token comes back', () => {
    const store = new TokenStore()
    const { token, record } = store.issue(fields())
    expect(liveToken(store, token, T0, ctx)).toEqual(record)
  })
})

describe('using: §9.5 steps 4-5 (checkTokenSession)', () => {
  const { record } = new TokenStore().issue(fields())

  it('a process of the session (a later command under the same claude) passes', () => {
    const later = verified([cli(6600, CLAUDE_MARKERS), { pid: 6601, comm: 'zsh', path: '/bin/zsh', env: 'hidden' }, { ...CLAUDE_NATIVE.chain[2]! }])
    expect(() => checkTokenSession(later, record, true, CTX)).not.toThrow()
    expect(() => checkTokenSession(CLAUDE_NATIVE, record, true, CTX)).not.toThrow()
  })

  it('unverified: token_invalid "cannot check which process presented SECRETS_TOKEN: WHY", exit 7, hints plus doctor', () => {
    const e = expectError(() => checkTokenSession(unverified('no_helper'), record, true, CTX), 'token_invalid',
      'cannot check which process presented SECRETS_TOKEN: the native helper is not available, so the calling process cannot be verified',
      [...HINTS, 'secrets doctor'])
    expect(exitCodeFor(e.code)).toBe(7)
    expectError(() => checkTokenSession(null, record, true, CTX), 'token_invalid',
      'cannot check which process presented SECRETS_TOKEN: the native helper could not read the calling process')
  })

  it('another session (a copied token, another terminal, a reused pid): token_invalid, exit 7', () => {
    const e = expectError(() => checkTokenSession(HUMAN_API, record, true, CTX), 'token_invalid',
      'SECRETS_TOKEN belongs to another session (claude 4242); this process does not descend from it', HINTS)
    expect(exitCodeFor(e.code)).toBe(7)
    expectError(() => checkTokenSession(HUMAN_API, record, false, CTX), 'token_invalid',
      'SECRETS_TOKEN belongs to another session (claude 4242); this process does not descend from it, or that session has ended', HINTS)
    // A new claude that got the dead one's pid: same pid, another uniqueid and start.
    const reused = verified([cli(6700, CLAUDE_MARKERS), { pid: 6701, comm: 'zsh', path: '/bin/zsh', env: 'hidden' },
      { pid: 4242, comm: '2.1.319', argv0: 'claude', path: CLAUDE_ROOT.path, uniqueid: CLAUDE_ROOT.uniqueid + 99, start: CLAUDE_ROOT.start + 5 }])
    expect(detectAgent(reused, S).agent?.pid).toBe(4242)
    expectError(() => checkTokenSession(reused, record, true, CTX), 'token_invalid',
      'SECRETS_TOKEN belongs to another session (claude 4242); this process does not descend from it')
    // The peer itself with the root's identity is not "inside": only chain[1..] counts.
    const asPeer = verified([{ pid: 4242, comm: '2.1.319', path: CLAUDE_ROOT.path, uniqueid: CLAUDE_ROOT.uniqueid, start: CLAUDE_ROOT.start }])
    expect(() => checkTokenSession(asPeer, record, true, CTX)).toThrowError(SecretsError)
  })
})

describe('using: §9.5 step 6 (checkTokenCoverage, entry ids)', () => {
  const { record } = new TokenStore().issue(fields())
  const run = (over: Partial<{ projectId: string; projectName: string; env: string; entries: { id: string; name: string }[] }> = {}) => ({
    projectId: 'p-api', projectName: 'api', env: 'staging', entries: [{ id: 'e-psql', name: 'PSQL_URL' }, { id: 'e-stripe', name: 'STRIPE_KEY' }], ...over,
  })

  it('covered: the same project id, env and entry ids (a subset, a renamed entry, or nothing to inject)', () => {
    expect(() => checkTokenCoverage(record, run(), 'api', CTX)).not.toThrow()
    expect(() => checkTokenCoverage(record, run({ entries: [{ id: 'e-psql', name: 'PSQL_URL' }] }), 'api', CTX)).not.toThrow()
    // Renamed: the entry keeps its id, so the token still covers it under the new name.
    expect(() => checkTokenCoverage(record, run({ entries: [{ id: 'e-psql', name: 'DATABASE_URL' }] }), 'api', CTX)).not.toThrow()
    expect(() => checkTokenCoverage(record, run({ entries: [] }), 'api', CTX)).not.toThrow()
  })

  it('a value renamed into a granted name is another entry id: token_mismatch, exit 8', () => {
    const e = expectError(() => checkTokenCoverage(record, run({ entries: [{ id: 'e-other', name: 'PSQL_URL' }, { id: 'e-stripe', name: 'STRIPE_KEY' }] }), 'api', CTX),
      'token_mismatch', 'SECRETS_TOKEN covers api [staging]: PSQL_URL, STRIPE_KEY\nthis run needs api [staging]: PSQL_URL, STRIPE_KEY (not covered: PSQL_URL)', HINTS)
    expect(exitCodeFor(e.code)).toBe(8)
  })

  it('names, environment and project mismatches say what the token covers', () => {
    const ctx = { ...CTX, names: ['PSQL_URL', 'SENTRY_DSN'] }
    expectError(() => checkTokenCoverage(record, run({ entries: [{ id: 'e-psql', name: 'PSQL_URL' }, { id: 'e-sentry', name: 'SENTRY_DSN' }] }), 'api', ctx),
      'token_mismatch', 'SECRETS_TOKEN covers api [staging]: PSQL_URL, STRIPE_KEY\nthis run needs api [staging]: PSQL_URL, SENTRY_DSN (not covered: SENTRY_DSN)', [
        'secrets request --env staging --only PSQL_URL,SENTRY_DSN  # ask for a new token',
        'env -u SECRETS_TOKEN secrets run --env staging -- npm test  # approve this run once instead',
      ])
    expectError(() => checkTokenCoverage(record, run({ env: 'prod', entries: [{ id: 'e-prod-psql', name: 'PSQL_URL' }] }), 'api', { ...CTX, env: 'prod', names: ['PSQL_URL'] }),
      'token_mismatch', 'SECRETS_TOKEN covers api [staging]: PSQL_URL, STRIPE_KEY\nthis run needs api [prod]: PSQL_URL (not covered: PSQL_URL)')
    // The same entry ids presented for another project id are not covered (ids are compared with the project).
    expectError(() => checkTokenCoverage(record, run({ projectId: 'p-other', projectName: 'other' }), 'api', CTX),
      'token_mismatch', 'SECRETS_TOKEN covers api [staging]: PSQL_URL, STRIPE_KEY\nthis run needs other [staging]: PSQL_URL, STRIPE_KEY (not covered: PSQL_URL, STRIPE_KEY)')
    const e = expectError(() => checkTokenCoverage(record, run({ env: 'dev', entries: [] }), 'api', CTX),
      'token_mismatch', 'SECRETS_TOKEN covers api [staging]: PSQL_URL, STRIPE_KEY\nthis run needs api [dev]: (none)')
    expect(exitCodeFor(e.code)).toBe(8)
  })
})
