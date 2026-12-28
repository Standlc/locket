/**
 * In-memory user grants (ARCHITECTURE §9.3, §9.4). Owner: agent module. Pure; `now` is always a parameter.
 *
 * A grant is scoped to (kind, project id, environment, entries) and bound to the session that approved it. Run grants
 * match by entry id: 'all' covers every entry of (project, env) at the time of use; a list covers exactly the entries
 * approved, so a renamed entry stays covered (it keeps its id) and a new entry under a granted name does not (it has a
 * new id). Write grants always cover 'all'.
 *
 * Session binding, the way agent tokens are bound (§9.5): every grant records `root`, the approving request's session
 * root (detect.ts grantRootOf: with no agent, the process that ran `locket`, such as the terminal shell; none when
 * that process's own parent is launchd, as for a tmux server that ran `locket` itself, or when it runs from inside an
 * app bundle, as for the Code Helper that runs a VS Code task), and covers a
 * request only when that process (pid, uniqueid, start) is in the requester's verified chain (insideSession). So a
 * grant covers later commands from the same shell and the programs it starts, and never another terminal tab or a
 * process that left that session (a double fork, `launchctl submit`, `open -a Terminal`, a new tmux window): those are
 * asked again. A root that exited cannot appear in a later chain (launchd adopts its children), and the agent ends its
 * grants when the exit watch reports it. add() refuses to store a grant without a valid root (`internal`).
 *
 * The store checks the binding itself (coveringRun/coveringWrite take the requester's identity). Eligibility is the
 * agent's: a grant may cover a request or be created only for a grant-eligible requester (`grantEligible`: a verified
 * identity with no AI agent in its chain, read with every marker spec in force), which the agent checks at every call
 * site before it consults or extends the store.
 */
import { randomUUID } from 'node:crypto'
import type { AgentDetection, Grant, GrantChoice, PeerIdentity, ProcessRef } from '../types.js'
import { MAX_GRANT_MINUTES, SecretsError, UNTIL_LOCK_MAX_MS } from '../types.js'
import type { GrantView, ProjectLabel } from '../protocol.js'
import { insideSession } from './detect.js'

/** Who approved a grant: the chain shown for it, and the session root it is bound to. */
export interface GrantApprover {
  requester: string
  root: Grant['root']
}

/**
 * §8.3: grant-eligible = the identity is kernel-verified and no agent is in its chain. Anything else (no identity,
 * an unverified one, a missing detection, an agent found by executable or by marker) is treated as possibly an agent.
 */
export function grantEligible(identity: PeerIdentity | null | undefined, detection: AgentDetection | null | undefined): boolean {
  return identity !== null && identity !== undefined && identity.verified === true
    && detection !== null && detection !== undefined && detection.agent === null
}

/**
 * The checks every client-sent or panel-sent choice gets wherever a grant could be created (before the passphrase is
 * checked): `minutes` an integer in 1..MAX_GRANT_MINUTES, else `invalid_request`. `until-lock` availability (§9.4) is
 * the agent's to check, since only it knows whether the lock watch runs.
 */
export function validateGrantChoice(choice: GrantChoice | undefined): void {
  if (choice === undefined || choice.type === 'once' || choice.type === 'until-lock') return
  if (choice.type !== 'minutes' || !Number.isInteger(choice.minutes) || choice.minutes < 1 || choice.minutes > MAX_GRANT_MINUTES) {
    throw new SecretsError('invalid_request', `grant minutes must be an integer between 1 and ${MAX_GRANT_MINUTES}`)
  }
}

/** The wire view of a grant (grants_list, status, the `grant` of a response). */
export function grantView(g: Grant, project: ProjectLabel): GrantView {
  return {
    id: g.id,
    kind: g.kind,
    project: { id: project.id, name: project.name },
    env: g.env,
    names: g.names === 'all' ? 'all' : [...g.names],
    until: g.until,
    created_at: g.created_at,
    expires_at: g.expires_at,
    requester: g.requester,
    root: { pid: g.root.pid, name: g.root.name, path: g.root.path },
  }
}

function sameRoot(a: ProcessRef, b: ProcessRef): boolean {
  return a.pid === b.pid && a.uniqueid === b.uniqueid && a.start === b.start
}

function isInt(n: unknown, min: number): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min
}

/** A root a grant can be bound to: a real process (never launchd, pid 1) with its identity and a display name. */
function validRoot(r: unknown): r is Grant['root'] {
  if (typeof r !== 'object' || r === null) return false
  const o = r as Record<string, unknown>
  return isInt(o['pid'], 2) && isInt(o['uniqueid'], 0) && isInt(o['start'], 0)
    && typeof o['name'] === 'string' && (o['path'] === null || typeof o['path'] === 'string')
}

/** Equal entry sets: both 'all', or the same ids regardless of order. */
function sameEntries(a: 'all' | string[], b: 'all' | string[]): boolean {
  if (a === 'all' || b === 'all') return a === b
  if (a.length !== b.length) return false
  const sb = new Set(b)
  return a.every(id => sb.has(id))
}

function copy(g: Grant): Grant {
  return { ...g, names: g.names === 'all' ? 'all' : [...g.names], entryIds: g.entryIds === 'all' ? 'all' : [...g.entryIds], root: { ...g.root } }
}

export class GrantStore {
  private grants: Grant[] = []

  /** Live grants, oldest first (prunes first). */
  list(now: number): Grant[] {
    this.prune(now)
    return this.grants.map(copy)
  }

  /**
   * 'once' → null, stores nothing. `minutes` → expires_at = now + minutes·60 000, until 'time'; `until-lock` →
   * now + UNTIL_LOCK_MAX_MS, until 'lock'. Write grants always carry names and entryIds 'all' (`entries` is ignored).
   * A run grant's `entries` is 'all' (a run without --only) or the injected entries (`run --only`), in that order.
   * `by.root` is the approving request's session root, which the grant is bound to. Replaces a live grant with equal
   * (kind, projectId, env, entryIds, root): another session's grant for the same scope stays. The choice must have
   * passed validateGrantChoice and the root must be a real process; anything else is a bug (`internal`): there is
   * never an unbound grant.
   */
  add(choice: GrantChoice, kind: 'run' | 'write', projectId: string, env: string,
      entries: 'all' | { id: string; name: string }[], by: GrantApprover, now: number): Grant | null {
    if (choice.type === 'once') return null
    if (by === null || typeof by !== 'object' || !validRoot(by.root)) {
      throw new SecretsError('internal', 'a grant needs the session root of the request that approved it')
    }
    let expires_at: number
    let until: Grant['until']
    if (choice.type === 'minutes') {
      if (!Number.isInteger(choice.minutes) || choice.minutes < 1 || choice.minutes > MAX_GRANT_MINUTES) {
        throw new SecretsError('internal', 'an unvalidated grant duration reached the grant store')
      }
      expires_at = now + choice.minutes * 60_000
      until = 'time'
    } else if (choice.type === 'until-lock') {
      expires_at = now + UNTIL_LOCK_MAX_MS
      until = 'lock'
    } else {
      throw new SecretsError('internal', 'unknown grant choice')
    }
    if (kind !== 'run' && kind !== 'write') throw new SecretsError('internal', 'unknown grant kind')
    let names: Grant['names'] = 'all'
    let entryIds: Grant['entryIds'] = 'all'
    if (kind === 'run' && entries !== 'all') {
      if (entries.length === 0) throw new SecretsError('internal', 'a run grant needs at least one entry')
      names = entries.map(e => e.name)
      entryIds = entries.map(e => e.id)
    }
    const r = by.root
    const root: Grant['root'] = { pid: r.pid, uniqueid: r.uniqueid, start: r.start, name: r.name, path: r.path }
    const grant: Grant = { id: randomUUID(), kind, projectId, env, names, entryIds, until, created_at: now, expires_at, requester: by.requester, root }
    this.prune(now)
    this.grants = this.grants.filter(g => !(g.kind === kind && g.projectId === projectId && g.env === env
      && sameEntries(g.entryIds, entryIds) && sameRoot(g.root, root)))
    this.grants.push(grant)
    return copy(grant)
  }

  /**
   * A live run grant for (projectId, env) covering every one of `entryIds` (the injected entries): 'all', or each id
   * listed, whose root is in `identity`'s verified chain (insideSession). Prunes first. The agent asks only for a
   * grant-eligible requester and only when at least one entry is injected (a run of zero entries needs no
   * authorization).
   */
  coveringRun(projectId: string, env: string, entryIds: string[], identity: PeerIdentity | null | undefined, now: number): Grant | null {
    this.prune(now)
    for (const g of this.grants) {
      if (g.kind !== 'run' || g.projectId !== projectId || g.env !== env || !insideSession(identity, g.root)) continue
      if (g.entryIds === 'all') return copy(g)
      const ids = new Set(g.entryIds)
      if (entryIds.every(id => ids.has(id))) return copy(g)
    }
    return null
  }

  /**
   * A live write grant for (projectId, env) whose root is in `identity`'s verified chain. Prunes first. Only for a
   * grant-eligible requester (see the header).
   */
  coveringWrite(projectId: string, env: string, identity: PeerIdentity | null | undefined, now: number): Grant | null {
    this.prune(now)
    const g = this.grants.find(x => x.kind === 'write' && x.projectId === projectId && x.env === env && insideSession(identity, x.root))
    return g === undefined ? null : copy(g)
  }

  /** The session root exited (the exit watch fired): its grants end. Returns the grants that ended. */
  endSession(root: ProcessRef): Grant[] {
    const ending = this.grants.filter(g => sameRoot(g.root, root))
    if (ending.length > 0) this.grants = this.grants.filter(g => !sameRoot(g.root, root))
    return ending.map(copy)
  }

  /** Distinct session roots of live grants (for the exit watches). Prunes first. */
  roots(now: number): ProcessRef[] {
    this.prune(now)
    const out: ProcessRef[] = []
    for (const g of this.grants) {
      if (!out.some(r => sameRoot(r, g.root))) out.push({ pid: g.root.pid, uniqueid: g.root.uniqueid, start: g.root.start })
    }
    return out
  }

  /** `grant_revoke` and `lock`: one grant by exact id, or every grant. Returns how many ended. */
  revoke(id: string | 'all'): number {
    const before = this.grants.length
    this.grants = id === 'all' ? [] : this.grants.filter(g => g.id !== id)
    return before - this.grants.length
  }

  /** Ends every grant `pred` selects (an environment or project removed, an environment renamed). */
  revokeWhere(pred: (g: Grant) => boolean): number {
    const before = this.grants.length
    this.grants = this.grants.filter(g => !pred(copy(g)))
    return before - this.grants.length
  }

  /** Drops every grant whose expires_at is at or before `now`. */
  prune(now: number): void {
    this.grants = this.grants.filter(g => g.expires_at > now)
  }

  /** Earliest expires_at among live grants, or null. */
  nextExpiry(now: number): number | null {
    this.prune(now)
    let min: number | null = null
    for (const g of this.grants) if (min === null || g.expires_at < min) min = g.expires_at
    return min
  }

  /** Grants held, expired ones included until the next prune (the agent prunes before relying on it). */
  get size(): number {
    return this.grants.length
  }
}
