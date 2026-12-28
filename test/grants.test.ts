/**
 * src/agent/grants.ts: user grants v2 (ARCHITECTURE §9.3, §9.4): scoped to (kind, project id, environment, entry ids
 * or all), bound to the session root of the approving request, Once, minutes, until-lock, replacement, revoke, session
 * end, and the eligibility rule (never an unverified or agent requester).
 */
import { describe, it, expect } from 'vitest'
import { GrantStore, grantEligible, grantView, validateGrantChoice } from '../src/agent/grants.js'
import type { GrantApprover } from '../src/agent/grants.js'
import { detectAgent } from '../src/agent/detect.js'
import { DEFAULT_SETTINGS, MAX_GRANT_MINUTES, SecretsError, UNTIL_LOCK_MAX_MS } from '../src/types.js'
import type { Grant, GrantChoice, PeerIdentity, UnverifiedReason } from '../src/types.js'
import {
  CLAUDE_NATIVE, CLAUDE_NPM, CLAUDE_MARKERS, HUMAN_API, HUMAN_TMUX, HUMAN_WORKTREE, LAUNCHD_CHILD, MARKER_ONLY, WINDOW, cli,
  unverified, verified,
} from './fixtures/fake-peer.js'

const T0 = 1_800_000_000_000
const MIN = 60_000
const H = 'locket ← zsh (5100) ← login ← iTerm2'
const m = (minutes: number): GrantChoice => ({ type: 'minutes', minutes })
const DB = { id: 'e-db', name: 'DB_URL' }
const KEY = { id: 'e-key', name: 'API_KEY' }

/** The root detectAgent finds for HUMAN_API: its terminal's zsh (5100). */
function rootOf(id: PeerIdentity): Grant['root'] {
  if (!id.verified) throw new Error('a verified identity is needed')
  const root = detectAgent(id, DEFAULT_SETTINGS).root
  if (root === null) throw new Error('no root')
  return root
}
const ROOT = rootOf(HUMAN_API)
const BY: GrantApprover = { requester: H, root: ROOT }
/** The requester every covering lookup below presents unless a test says otherwise: the person in that same shell. */
const ME = HUMAN_API

describe('add', () => {
  it('Once creates nothing', () => {
    const s = new GrantStore()
    expect(s.add({ type: 'once' }, 'run', 'p-api', 'staging', 'all', BY, T0)).toBeNull()
    expect(s.size).toBe(0)
  })

  it('minutes: expires_at = now + minutes, until time; until-lock: 12 hours, until lock', () => {
    const s = new GrantStore()
    const g = s.add(m(15), 'run', 'p-api', 'staging', [DB, KEY], BY, T0)!
    expect(g).toMatchObject({ kind: 'run', projectId: 'p-api', env: 'staging', names: ['DB_URL', 'API_KEY'], entryIds: ['e-db', 'e-key'], until: 'time', created_at: T0, expires_at: T0 + 15 * MIN, requester: H })
    expect(g.id).toMatch(/^[0-9a-f-]{36}$/)
    const l = s.add({ type: 'until-lock' }, 'run', 'p-api', 'prod', 'all', BY, T0)!
    expect(l).toMatchObject({ until: 'lock', expires_at: T0 + UNTIL_LOCK_MAX_MS, names: 'all', entryIds: 'all' })
    expect(s.add(m(MAX_GRANT_MINUTES), 'run', 'p-api', 'dev', 'all', BY, T0)!.expires_at).toBe(T0 + 12 * 60 * MIN)
  })

  it('write grants always cover all entries, whatever is passed', () => {
    const s = new GrantStore()
    expect(s.add(m(60), 'write', 'p-api', 'staging', [DB], BY, T0)).toMatchObject({ kind: 'write', names: 'all', entryIds: 'all' })
  })

  it('replaces a live grant with equal (kind, project, env, entry ids, session); everything else coexists', () => {
    const s = new GrantStore()
    const a = s.add(m(15), 'run', 'p-api', 'staging', [DB, KEY], BY, T0)!
    const b = s.add(m(60), 'run', 'p-api', 'staging', [KEY, DB], BY, T0 + 1)!     // same ids, other order
    expect(s.list(T0 + 2).map(g => g.id)).toEqual([b.id])
    expect(a.id).not.toBe(b.id)
    s.add(m(60), 'run', 'p-api', 'staging', [DB], BY, T0)
    s.add(m(60), 'run', 'p-api', 'staging', 'all', BY, T0)
    s.add(m(60), 'write', 'p-api', 'staging', 'all', BY, T0)
    s.add(m(60), 'run', 'p-api', 'prod', [DB, KEY], BY, T0)
    s.add(m(60), 'run', 'p-other', 'staging', [DB, KEY], BY, T0)
    expect(s.size).toBe(6)
    s.add(m(5), 'write', 'p-api', 'staging', 'all', BY, T0)
    expect(s.list(T0).filter(g => g.kind === 'write')).toHaveLength(1)
    // The same scope approved from another terminal tab is that tab's own grant: both stay.
    s.add(m(5), 'write', 'p-api', 'staging', 'all', { requester: 'locket ← zsh (5200) ← login ← iTerm2', root: rootOf(HUMAN_WORKTREE) }, T0)
    expect(s.list(T0).filter(g => g.kind === 'write').map(g => g.root.pid)).toEqual([5100, 5200])
  })

  it('an unvalidated duration never reaches the store (internal)', () => {
    const s = new GrantStore()
    for (const c of [m(0), m(MAX_GRANT_MINUTES + 1), m(1.5), { type: 'forever' } as unknown as GrantChoice]) {
      expect(() => s.add(c, 'run', 'p', 'e', 'all', BY, T0)).toThrowError(SecretsError)
    }
    expect(() => s.add(m(5), 'run', 'p', 'e', [], BY, T0)).toThrowError(SecretsError)
  })

  it('never an unbound grant: no session root, launchd or a malformed root is a bug (internal), nothing stored', () => {
    const s = new GrantStore()
    const bad: unknown[] = [
      null, undefined, {}, { ...ROOT, pid: 1 }, { ...ROOT, pid: 0 }, { ...ROOT, uniqueid: -1 }, { ...ROOT, start: 1.5 },
      { ...ROOT, name: 42 }, { ...ROOT, path: 7 },
    ]
    for (const root of bad) {
      for (const kind of ['run', 'write'] as const) {
        try {
          s.add(m(60), kind, 'p-api', 'staging', 'all', { requester: H, root } as unknown as GrantApprover, T0)
          throw new Error('expected an error')
        } catch (e) {
          expect((e as SecretsError).code).toBe('internal')
        }
      }
    }
    expect(() => s.add(m(60), 'write', 'p-api', 'staging', 'all', null as unknown as GrantApprover, T0)).toThrowError(SecretsError)
    expect(s.size).toBe(0)
    // Once stores nothing, so it needs no root.
    expect(s.add({ type: 'once' }, 'write', 'p-api', 'staging', 'all', { requester: H, root: null } as unknown as GrantApprover, T0)).toBeNull()
  })
})

describe('validateGrantChoice', () => {
  it('minutes must be an integer 1..720 (invalid_request); once and until-lock pass (availability is the agent\'s)', () => {
    for (const ok of [undefined, { type: 'once' }, { type: 'until-lock' }, m(1), m(720)] as (GrantChoice | undefined)[]) {
      expect(() => validateGrantChoice(ok)).not.toThrow()
    }
    for (const bad of [m(0), m(721), m(2.5), m(-1), { type: 'minutes' } as unknown as GrantChoice]) {
      try {
        validateGrantChoice(bad)
        throw new Error('expected an error')
      } catch (e) {
        expect((e as SecretsError).code).toBe('invalid_request')
        expect((e as SecretsError).message).toBe('grant minutes must be an integer between 1 and 720')
      }
    }
  })
})

describe('coveringRun: entry ids', () => {
  it('all covers every entry of (project, env) at the time of use, new ones included', () => {
    const s = new GrantStore()
    const g = s.add(m(60), 'run', 'p-api', 'staging', 'all', BY, T0)!
    expect(s.coveringRun('p-api', 'staging', ['e-db', 'e-new'], ME, T0)?.id).toBe(g.id)
    expect(s.coveringRun('p-api', 'prod', ['e-db'], ME, T0)).toBeNull()
    expect(s.coveringRun('p-other', 'staging', ['e-db'], ME, T0)).toBeNull()
  })

  it('an --only grant covers exactly the entries approved (any subset of them), by id', () => {
    const s = new GrantStore()
    const g = s.add(m(60), 'run', 'p-api', 'staging', [DB, KEY], BY, T0)!
    expect(s.coveringRun('p-api', 'staging', ['e-db'], ME, T0)?.id).toBe(g.id)
    expect(s.coveringRun('p-api', 'staging', ['e-key', 'e-db'], ME, T0)?.id).toBe(g.id)
    expect(s.coveringRun('p-api', 'staging', ['e-db', 'e-other'], ME, T0)).toBeNull()
  })

  it('a renamed entry keeps its id and stays covered; a value renamed into a granted name is another id and is not', () => {
    const s = new GrantStore()
    s.add(m(60), 'run', 'p-api', 'staging', [DB], BY, T0)
    // DB_URL (e-db) renamed to OLD_DB_URL: the run of OLD_DB_URL still injects e-db.
    expect(s.coveringRun('p-api', 'staging', ['e-db'], ME, T0)).not.toBeNull()
    // A write grant then renames another entry (e-attacker, e.g. EXFIL_URL) to DB_URL: `run --only DB_URL` now
    // injects e-attacker, which the run grant never approved.
    s.add(m(60), 'write', 'p-api', 'staging', 'all', BY, T0)
    expect(s.coveringRun('p-api', 'staging', ['e-attacker'], ME, T0)).toBeNull()
    // Re-adding a deleted DB_URL makes a new entry id too.
    expect(s.coveringRun('p-api', 'staging', ['e-db-readded'], ME, T0)).toBeNull()
  })

  it('write grants never cover runs; run grants never cover writes', () => {
    const s = new GrantStore()
    s.add(m(60), 'write', 'p-api', 'staging', 'all', BY, T0)
    expect(s.coveringRun('p-api', 'staging', ['e-db'], ME, T0)).toBeNull()
    const t = new GrantStore()
    t.add(m(60), 'run', 'p-api', 'staging', 'all', BY, T0)
    expect(t.coveringWrite('p-api', 'staging', ME, T0)).toBeNull()
  })

  it('expiry: covered until expires_at, not at it; prune and nextExpiry follow', () => {
    const s = new GrantStore()
    s.add(m(15), 'run', 'p-api', 'staging', 'all', BY, T0)
    s.add(m(60), 'run', 'p-api', 'prod', 'all', BY, T0)
    expect(s.nextExpiry(T0)).toBe(T0 + 15 * MIN)
    expect(s.coveringRun('p-api', 'staging', ['e-db'], ME, T0 + 15 * MIN - 1)).not.toBeNull()
    expect(s.coveringRun('p-api', 'staging', ['e-db'], ME, T0 + 15 * MIN)).toBeNull()
    expect(s.size).toBe(1)
    expect(s.nextExpiry(T0 + 61 * MIN)).toBeNull()
    expect(s.list(T0 + 61 * MIN)).toEqual([])
  })
})

describe('coveringWrite', () => {
  it('a live write grant for exactly (project, env)', () => {
    const s = new GrantStore()
    const g = s.add(m(60), 'write', 'p-api', 'staging', 'all', BY, T0)!
    expect(s.coveringWrite('p-api', 'staging', ME, T0)?.id).toBe(g.id)
    expect(s.coveringWrite('p-api', 'prod', ME, T0)).toBeNull()
    expect(s.coveringWrite('p-other', 'staging', ME, T0)).toBeNull()
    expect(s.coveringWrite('p-api', 'staging', ME, T0 + 60 * MIN)).toBeNull()
  })
})

describe('revoke, revokeWhere, list copies', () => {
  it('revoke by id or all; revokeWhere for an environment or a project', () => {
    const s = new GrantStore()
    const a = s.add(m(60), 'run', 'p-api', 'staging', 'all', BY, T0)!
    s.add(m(60), 'write', 'p-api', 'staging', 'all', BY, T0)
    s.add(m(60), 'run', 'p-api', 'prod', 'all', BY, T0)
    s.add(m(60), 'run', 'p-other', 'staging', 'all', BY, T0)
    expect(s.revoke('nope')).toBe(0)
    expect(s.revoke(a.id)).toBe(1)
    expect(s.revokeWhere(g => g.projectId === 'p-api' && g.env === 'staging')).toBe(1)
    expect(s.revokeWhere(g => g.projectId === 'p-api')).toBe(1)
    expect(s.revoke('all')).toBe(1)
    expect(s.size).toBe(0)
  })

  it('list and covering return copies', () => {
    const s = new GrantStore()
    s.add(m(60), 'run', 'p-api', 'staging', [DB], BY, T0)
    const [g] = s.list(T0)
    ;(g!.entryIds as string[]).push('e-other')
    g!.root.pid = 5200
    g!.root.uniqueid = rootOf(HUMAN_WORKTREE).uniqueid
    g!.root.start = rootOf(HUMAN_WORKTREE).start
    expect(s.coveringRun('p-api', 'staging', ['e-other'], ME, T0)).toBeNull()
    expect(s.coveringRun('p-api', 'staging', ['e-db'], HUMAN_WORKTREE, T0)).toBeNull()
    expect(s.list(T0)[0]!.root).toEqual(ROOT)
  })

  it('the wire view: the session it is bound to, without its uniqueid and start', () => {
    const s = new GrantStore()
    const g = s.add({ type: 'until-lock' }, 'run', 'p-api', 'staging', [DB], BY, T0)!
    expect(grantView(g, { id: 'p-api', name: 'api' })).toEqual({
      id: g.id, kind: 'run', project: { id: 'p-api', name: 'api' }, env: 'staging', names: ['DB_URL'], until: 'lock',
      created_at: T0, expires_at: T0 + UNTIL_LOCK_MAX_MS, requester: H, root: { pid: 5100, name: 'zsh', path: '/bin/zsh' },
    })
  })
})

describe('session binding: a grant covers only requests from inside the session that approved it', () => {
  const ZSH_5100 = { pid: 5100, name: 'zsh', comm: 'zsh', path: '/bin/zsh', argv0: '-zsh', env: 'hidden' as const }
  const LOGIN_5099 = { pid: 5099, name: 'login', comm: 'login', path: '/usr/bin/login', env: 'unreadable' as const, uid: 0 }
  const ITERM_5000 = { pid: 5000, name: 'iTerm2', comm: 'iTerm2', path: '/Applications/iTerm.app/Contents/MacOS/iTerm2' }
  /** A store with a run grant (all) and a write grant for api [staging], both approved from zsh (5100). */
  function store(): GrantStore {
    const s = new GrantStore()
    s.add(m(60), 'run', 'p-api', 'staging', 'all', BY, T0)
    s.add(m(60), 'write', 'p-api', 'staging', 'all', BY, T0)
    return s
  }
  const covers = (s: GrantStore, id: PeerIdentity | null): [boolean, boolean] =>
    [s.coveringRun('p-api', 'staging', ['e-db'], id, T0) !== null, s.coveringWrite('p-api', 'staging', id, T0) !== null]

  it('the same shell, a script it runs, and the packaged CLI from it are covered', () => {
    const s = store()
    expect(covers(s, HUMAN_API)).toEqual([true, true])
    const script = verified([cli(5401), { pid: 5400, name: 'bash', comm: 'bash', path: '/bin/bash', argv0: 'bash', env: 'hidden' }, ZSH_5100, LOGIN_5099, ITERM_5000])
    expect(covers(s, script)).toEqual([true, true])
    const packaged = { ...verified([cli(5501), { pid: 5500, name: 'locket-helper', path: '/Applications/Locket.app/Contents/MacOS/locket-helper' }, ZSH_5100, LOGIN_5099, ITERM_5000]), trustedCLI: true }
    expect(covers(s, packaged)).toEqual([true, true])
  })

  it('another terminal tab (a sibling shell) or a tmux pane is not covered: it is asked again', () => {
    const s = store()
    expect(covers(s, HUMAN_WORKTREE)).toEqual([false, false])
    expect(covers(s, HUMAN_TMUX)).toEqual([false, false])
  })

  it('a chain that detached from the session (double fork: launchd adopted it) is not covered, though it is agent-free', () => {
    const s = store()
    // `( env -u CLAUDECODE -u CLAUDE_CODE_ENTRYPOINT -u AI_AGENT locket add … & )` from an agent: the subshell exits,
    // launchd adopts the packaged CLI's launcher, and no marker or agent executable is left in the chain.
    const detachedPackaged = { ...verified([cli(5601), { pid: 5600, name: 'locket-helper', path: '/Applications/Locket.app/Contents/MacOS/locket-helper', adopted: true }]), trustedCLI: true }
    const detachedDev = verified([{ ...cli(5701), adopted: true }])
    for (const id of [detachedPackaged, detachedDev, LAUNCHD_CHILD]) {
      expect(id.chain.at(-1)!.pid).toBe(1)
      const d = detectAgent(id, DEFAULT_SETTINGS)
      expect(d.agent).toBeNull()               // detection sees no agent: eligible, the finding's premise
      expect(grantEligible(id, d)).toBe(true)
      expect(d.root).toBeNull()                // but there is no session left to bind to
      expect(covers(s, id)).toEqual([false, false])
    }
    expect(detachedPackaged.chain.at(-1)!.link).toBe('adopted')
  })

  it('an AI agent started from that shell has the root in its chain: only the eligibility check (the agent\'s) refuses it', () => {
    const s = store()
    const claudeHere = verified([
      cli(6501, CLAUDE_MARKERS), { pid: 6500, name: 'zsh', comm: 'zsh', path: '/bin/zsh', argv0: '/bin/zsh', env: 'hidden' },
      { pid: 4244, name: '2.1.319', comm: '2.1.319', path: '/Users/me/.local/share/claude/versions/2.1.319', argv0: 'claude' },
      ZSH_5100, LOGIN_5099, ITERM_5000,
    ])
    expect(covers(s, claudeHere)).toEqual([true, true])
    expect(grantEligible(claudeHere, detectAgent(claudeHere, DEFAULT_SETTINGS))).toBe(false)
    expect(covers(s, CLAUDE_NATIVE)).toEqual([false, false])
  })

  it('a reused pid, an unverified or missing identity is not covered', () => {
    const s = store()
    const reused = verified([cli(5801), { ...ZSH_5100, uniqueid: 9_999_999, start: ROOT.start + 1 }, LOGIN_5099, ITERM_5000])
    expect(covers(s, reused)).toEqual([false, false])
    expect(covers(s, unverified('helper_failed'))).toEqual([false, false])
    expect(covers(s, null)).toEqual([false, false])
    expect(s.coveringWrite('p-api', 'staging', undefined, T0)).toBeNull()
  })

  it('endSession ends exactly the grants of a root that exited; roots lists the distinct live roots', () => {
    const s = store()
    const other = rootOf(HUMAN_WORKTREE)
    const theirs = s.add(m(60), 'write', 'p-api', 'staging', 'all', { requester: 'x', root: other }, T0)!
    expect(s.roots(T0)).toEqual([{ pid: 5100, uniqueid: ROOT.uniqueid, start: ROOT.start }, { pid: 5200, uniqueid: other.uniqueid, start: other.start }])
    expect(s.endSession({ pid: 5100, uniqueid: 1, start: ROOT.start })).toEqual([])   // the same pid, another process
    const ended = s.endSession(ROOT)
    expect(ended.map(g => g.kind).sort()).toEqual(['run', 'write'])
    expect(s.list(T0).map(g => g.id)).toEqual([theirs.id])
    expect(covers(s, HUMAN_API)).toEqual([false, false])
    expect(s.roots(T0 + 61 * MIN)).toEqual([])   // pruned
  })
})

describe('grantEligible: never an unverified or agent requester', () => {
  const S = DEFAULT_SETTINGS
  it('verified without an agent: a person in a terminal, in tmux, the window host (which has no root: Once only)', () => {
    for (const id of [HUMAN_API, HUMAN_TMUX, WINDOW]) expect(grantEligible(id, detectAgent(id, S))).toBe(true)
    expect(detectAgent(WINDOW, S).root).toBeNull()
  })

  it('an agent by executable or by marker', () => {
    for (const id of [CLAUDE_NATIVE, CLAUDE_NPM, MARKER_ONLY]) expect(grantEligible(id, detectAgent(id, S))).toBe(false)
  })

  it('every unverified reason, no identity, no detection', () => {
    for (const r of ['no_helper', 'helper_failed', 'pid_reused', 'link_broken', 'too_deep'] as UnverifiedReason[]) {
      expect(grantEligible(unverified(r), null)).toBe(false)
    }
    expect(grantEligible(null, null)).toBe(false)
    expect(grantEligible(undefined, undefined)).toBe(false)
    expect(grantEligible(HUMAN_API, null)).toBe(false)
  })
})
