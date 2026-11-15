/**
 * In-memory user grants (ARCHITECTURE §9.3, §9.4). Owner: agent module. Pure; `now` is always a parameter.
 *
 * A grant is scoped to (kind, project id, environment, entries). Run grants match by entry id: 'all' covers every
 * entry of (project, env) at the time of use; a list covers exactly the entries approved, so a renamed entry stays
 * covered (it keeps its id) and a new entry under a granted name does not (it has a new id). Write grants always
 * cover 'all'. The store does not know who asks: a grant may cover a request or be created only for a grant-eligible
 * requester (`grantEligible`: a verified identity with no AI agent in its chain), which the agent checks at every call
 * site before it consults or extends the store.
 */
import { randomUUID } from 'node:crypto'
import type { AgentDetection, Grant, GrantChoice, PeerIdentity } from '../types.js'
import { MAX_GRANT_MINUTES, SecretsError, UNTIL_LOCK_MAX_MS } from '../types.js'
import type { GrantView, ProjectLabel } from '../protocol.js'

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
  }
}

/** Equal entry sets: both 'all', or the same ids regardless of order. */
function sameEntries(a: 'all' | string[], b: 'all' | string[]): boolean {
  if (a === 'all' || b === 'all') return a === b
  if (a.length !== b.length) return false
  const sb = new Set(b)
  return a.every(id => sb.has(id))
}

function copy(g: Grant): Grant {
  return { ...g, names: g.names === 'all' ? 'all' : [...g.names], entryIds: g.entryIds === 'all' ? 'all' : [...g.entryIds] }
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
   * Replaces a live grant with equal (kind, projectId, env, entryIds). The choice must have passed
   * validateGrantChoice; anything else is a bug (`internal`).
   */
  add(choice: GrantChoice, kind: 'run' | 'write', projectId: string, env: string,
      entries: 'all' | { id: string; name: string }[], requester: string, now: number): Grant | null {
    if (choice.type === 'once') return null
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
    const grant: Grant = { id: randomUUID(), kind, projectId, env, names, entryIds, until, created_at: now, expires_at, requester }
    this.prune(now)
    this.grants = this.grants.filter(g => !(g.kind === kind && g.projectId === projectId && g.env === env && sameEntries(g.entryIds, entryIds)))
    this.grants.push(grant)
    return copy(grant)
  }

  /**
   * A live run grant for (projectId, env) covering every one of `entryIds` (the injected entries): 'all', or each id
   * listed. Prunes first. The agent asks only for a grant-eligible requester and only when at least one entry is
   * injected (a run of zero entries needs no authorization).
   */
  coveringRun(projectId: string, env: string, entryIds: string[], now: number): Grant | null {
    this.prune(now)
    for (const g of this.grants) {
      if (g.kind !== 'run' || g.projectId !== projectId || g.env !== env) continue
      if (g.entryIds === 'all') return copy(g)
      const ids = new Set(g.entryIds)
      if (entryIds.every(id => ids.has(id))) return copy(g)
    }
    return null
  }

  /** A live write grant for (projectId, env). Prunes first. Only for a grant-eligible requester (see the header). */
  coveringWrite(projectId: string, env: string, now: number): Grant | null {
    this.prune(now)
    const g = this.grants.find(x => x.kind === 'write' && x.projectId === projectId && x.env === env)
    return g === undefined ? null : copy(g)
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
