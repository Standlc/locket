/**
 * Agent tokens (ARCHITECTURE §9.5). Owner: agent module. Pure: `now` is always a parameter, nothing here reads a
 * clock, a file or a process.
 *
 * - A token is `lst_` + base64url(32 random bytes). The store keeps only its SHA-256 (hex), in memory; the string is
 *   returned once by issue() and never kept, logged or audited.
 * - It covers `run` only, for one project id, one environment and the approved entries by **id** (a renamed entry
 *   stays covered; a value renamed or added under an approved name is a new id and is not), presented by a process
 *   whose verified chain contains the session root recorded at issue time (insideSession: pid, uniqueid, start).
 * - It ends at expiry (timed tokens, 1..MAX_TOKEN_MINUTES), never by time for `session` tokens, and for every token on
 *   revoke, vault lock, session-root exit, removal or rename of its environment or project, and daemon exit (memory).
 *   An ended token leaves a tombstone (hash → reason, time, the record's display fields), at most 1024, oldest
 *   dropped, so the error can say why.
 * - The functions below build every §9.5 error with its exact message, code (exit 7 token_invalid, 8 token_mismatch,
 *   5 no_auth_method/no_gui, 2 invalid_request/invalid_name, 1 not_found/internal) and hints, in the order the agent
 *   applies them.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { AgentDetection, AgentToken, Entry, PeerIdentity, ProcessRef, Settings, TokenDuration, TokenEndReason } from '../types.js'
import { MAX_LABEL_CHARS, MAX_TOKEN_MINUTES, NAME_RE, RESERVED_NAME_PREFIX, SecretsError, TOKEN_ENV, TOKEN_PREFIX, TOKEN_RE } from '../types.js'
import type { ProjectLabel, TokenView } from '../protocol.js'
import { detectAgent, insideSession, unverifiedText } from './detect.js'

/** Tombstones kept for ended tokens (oldest dropped). */
export const MAX_TOKEN_TOMBSTONES = 1024

export type TokenLookup =
  | { record: AgentToken }
  | { ended: TokenEndReason; at: number; record: AgentToken }
  | { unknown: true }

type TokenRoot = AgentToken['root']

/** Hex SHA-256 of the UTF-8 token string: what the store keeps. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

function sameRoot(a: ProcessRef, b: ProcessRef): boolean {
  return a.pid === b.pid && a.uniqueid === b.uniqueid && a.start === b.start
}

function copyRecord(t: AgentToken): AgentToken {
  return { ...t, names: [...t.names], entryIds: [...t.entryIds], requested: [...t.requested], root: { ...t.root } }
}

function isInt(n: unknown, min: number): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min
}

/** Defence in depth: the agent built `t` from validated parts; anything inconsistent is a bug, never issued. */
function checkFields(t: Omit<AgentToken, 'id' | 'hash'>): void {
  const bad = (what: string): never => { throw new SecretsError('internal', `refusing to issue a token: ${what}`) }
  if (typeof t.projectId !== 'string' || t.projectId === '' || typeof t.env !== 'string' || t.env === '') bad('no project or environment')
  if (!Array.isArray(t.names) || t.names.length === 0 || !t.names.every(n => typeof n === 'string' && NAME_RE.test(n))) bad('names')
  if (new Set(t.names).size !== t.names.length) bad('repeated names')
  if (!Array.isArray(t.entryIds) || t.entryIds.length !== t.names.length || !t.entryIds.every(id => typeof id === 'string' && id !== '')) bad('entry ids')
  if (new Set(t.entryIds).size !== t.entryIds.length) bad('repeated entry ids')
  if (!Array.isArray(t.requested) || !t.names.every(n => t.requested.includes(n))) bad('names that were not requested')
  if (t.label !== null && (typeof t.label !== 'string' || labelProblem(t.label) !== null)) bad('label')
  const r = t.root
  if (r === null || typeof r !== 'object' || !isInt(r.pid, 2) || !isInt(r.uniqueid, 0) || !isInt(r.start, 0)
    || typeof r.name !== 'string' || (r.path !== null && typeof r.path !== 'string')) bad('session root')
  if (t.agent !== null && typeof t.agent !== 'string') bad('agent')
  if (typeof t.created_at !== 'number' || !Number.isFinite(t.created_at)) bad('created_at')
  if (t.until === 'time') {
    if (typeof t.expires_at !== 'number' || !Number.isFinite(t.expires_at) || t.expires_at <= t.created_at
      || t.expires_at - t.created_at > MAX_TOKEN_MINUTES * 60_000) bad('expiry')
  } else if (t.until === 'session') {
    if (t.expires_at !== null) bad('a session token with an expiry')
  } else {
    bad('until')
  }
}

export class TokenStore {
  private live = new Map<string, AgentToken>()                   // hash → record
  private ended = new Map<string, { reason: TokenEndReason; at: number; record: AgentToken }>()
  private lastNow = 0
  private readonly maxTombstones: number

  constructor(opts: { maxTombstones?: number } = {}) {
    this.maxTombstones = opts.maxTombstones ?? MAX_TOKEN_TOMBSTONES
  }

  private seen(now: number | undefined): number {
    if (typeof now === 'number' && Number.isFinite(now) && now > this.lastNow) this.lastNow = now
    return typeof now === 'number' && Number.isFinite(now) ? now : this.lastNow
  }

  private end(hash: string, reason: TokenEndReason, at: number): void {
    const record = this.live.get(hash)
    if (record === undefined) return
    this.live.delete(hash)
    this.ended.delete(hash)
    this.ended.set(hash, { reason, at, record })
    while (this.ended.size > this.maxTombstones) {
      const oldest = this.ended.keys().next().value as string
      this.ended.delete(oldest)
    }
  }

  /** Generates `lst_` + base64url(randomBytes(32)) and stores only its SHA-256. The token string is returned once. */
  issue(t: Omit<AgentToken, 'id' | 'hash'>): { token: string; record: AgentToken } {
    checkFields(t)
    this.seen(t.created_at)
    const token = TOKEN_PREFIX + randomBytes(32).toString('base64url')
    if (!TOKEN_RE.test(token)) throw new SecretsError('internal', 'generated a malformed token')
    const record: AgentToken = copyRecord({ ...t, id: randomUUID(), hash: hashToken(token) })
    this.live.set(record.hash, record)
    return { token, record: copyRecord(record) }
  }

  /**
   * The live record, or why it ended (a timed token past its expiry ends here as `expired` at its expires_at), or
   * unknown (never issued by this agent, or forgotten: the agent restarted, or its tombstone was dropped).
   */
  lookup(token: string, now: number): TokenLookup {
    this.prune(now)
    if (typeof token !== 'string') return { unknown: true }
    const hash = hashToken(token)
    const record = this.live.get(hash)
    if (record !== undefined) return { record: copyRecord(record) }
    const e = this.ended.get(hash)
    if (e !== undefined) return { ended: e.reason, at: e.at, record: copyRecord(e.record) }
    return { unknown: true }
  }

  /** Live tokens, oldest first (prunes first). */
  list(now: number): AgentToken[] {
    this.prune(now)
    return [...this.live.values()].map(copyRecord)
  }

  /**
   * One token by exact id, or every token, ends with `reason` (grant_revoke: 'revoked'; lock: 'locked'). `now` (the
   * time the tombstone records) defaults to the latest time this store was given.
   */
  revoke(id: string | 'all', reason: TokenEndReason, now?: number): number {
    return this.revokeWhere(t => id === 'all' || t.id === id, reason, now)
  }

  /** Ends every live token `pred` selects (an environment or project removed or renamed: 'scope_removed'). */
  revokeWhere(pred: (t: AgentToken) => boolean, reason: TokenEndReason, now?: number): number {
    const at = this.seen(now)
    let n = 0
    for (const [hash, t] of [...this.live]) {
      if (!pred(copyRecord(t))) continue
      this.end(hash, reason, at)
      n++
    }
    return n
  }

  /** The session root exited (the exit watch fired): its tokens end with 'session_ended'. */
  endSession(root: ProcessRef, now?: number): number {
    return this.revokeWhere(t => sameRoot(t.root, root), 'session_ended', now)
  }

  /** Distinct session roots of live tokens (for the exit watches). */
  roots(): ProcessRef[] {
    const out: ProcessRef[] = []
    for (const t of this.live.values()) {
      if (!out.some(r => sameRoot(r, t.root))) out.push({ pid: t.root.pid, uniqueid: t.root.uniqueid, start: t.root.start })
    }
    return out
  }

  /** Timed tokens at or past their expiry end as 'expired' (tombstone time = their expires_at). */
  prune(now: number): void {
    this.seen(now)
    for (const [hash, t] of [...this.live]) {
      if (t.until === 'time' && t.expires_at !== null && t.expires_at <= now) this.end(hash, 'expired', t.expires_at)
    }
  }

  /** Earliest expires_at among live timed tokens, or null (session tokens have none). */
  nextExpiry(now: number): number | null {
    this.prune(now)
    let min: number | null = null
    for (const t of this.live.values()) {
      if (t.expires_at !== null && (min === null || t.expires_at < min)) min = t.expires_at
    }
    return min
  }

  /** Live tokens, expired ones included until the next prune (the agent prunes before relying on it). */
  get size(): number {
    return this.live.size
  }

  /** Tombstones held (tests, diagnostics). */
  get tombstones(): number {
    return this.ended.size
  }
}

/** The wire view (grants_list, status). */
export function tokenView(t: AgentToken, project: ProjectLabel): TokenView {
  return {
    id: t.id,
    project: { id: project.id, name: project.name },
    env: t.env,
    names: [...t.names],
    requested: [...t.requested],
    label: t.label,
    root: { pid: t.root.pid, name: t.root.name, path: t.root.path },
    agent: t.agent,
    until: t.until,
    created_at: t.created_at,
    expires_at: t.expires_at,
  }
}

// ---------------------------------------------------------------------------
// Issuing (`token_request`), in the order of §9.5

function where(project: string, env: string): string {
  return `${project} [${env}]`
}

function labelProblem(label: string): string | null {
  // eslint-disable-next-line no-control-regex
  if (Array.from(label).length > MAX_LABEL_CHARS || /[\u0000-\u001f\u007f-\u009f]/.test(label)) {
    return `the --as label must be at most ${MAX_LABEL_CHARS} characters, without control characters`
  }
  return null
}

/** A token duration as `secrets request --for` sends it: minutes 1..MAX_TOKEN_MINUTES, or session. */
export function isTokenDuration(d: unknown): d is TokenDuration {
  if (typeof d !== 'object' || d === null) return false
  const o = d as { type?: unknown; minutes?: unknown }
  if (o.type === 'session') return true
  return o.type === 'minutes' && typeof o.minutes === 'number' && Number.isInteger(o.minutes) && o.minutes >= 1 && o.minutes <= MAX_TOKEN_MINUTES
}

export interface TokenRequestParts {
  /** The approved-or-requested names, deduplicated, in request order. */
  names: string[]
  /** The entries of (project, env) with those names, same order. */
  entries: { id: string; name: string }[]
  duration: TokenDuration
  label: string | null
}

/**
 * Step 1, after selectProject and the environment check (`unknown_env`, §6): `names` non-empty (`invalid_request`
 * "name the secrets the command needs: --only A,B"), each a valid name (`invalid_name`), deduplicated, each with an
 * entry in (project, env) (`not_found` "no entry named X in PROJECT [ENV]", hint `secrets ls --project PROJECT`);
 * `duration` minutes 1..MAX_TOKEN_MINUTES or session (`invalid_request`); `label` at most MAX_LABEL_CHARS without
 * control characters (`invalid_request`; empty means none).
 */
export function validateTokenRequest(
  req: { names: unknown; duration: unknown; label?: unknown },
  project: { name: string; entries: readonly Pick<Entry, 'id' | 'env' | 'name'>[] },
  env: string,
): TokenRequestParts {
  if (!Array.isArray(req.names) || req.names.length === 0) {
    throw new SecretsError('invalid_request', 'name the secrets the command needs: --only A,B')
  }
  const names: string[] = []
  for (const n of req.names) {
    if (typeof n !== 'string' || !NAME_RE.test(n) || n.startsWith(RESERVED_NAME_PREFIX)) {
      throw new SecretsError(
        'invalid_name',
        `invalid secret name ${JSON.stringify(String(n))}\nnames match [A-Za-z_][A-Za-z0-9_]* and may not start with ${RESERVED_NAME_PREFIX}`,
      )
    }
    if (!names.includes(n)) names.push(n)
  }
  const entries: { id: string; name: string }[] = []
  for (const n of names) {
    const e = project.entries.find(x => x.env === env && x.name === n)
    if (e === undefined) {
      throw new SecretsError('not_found', `no entry named ${n} in ${where(project.name, env)}`, [`secrets ls --project ${project.name}`])
    }
    entries.push({ id: e.id, name: e.name })
  }
  if (!isTokenDuration(req.duration)) {
    throw new SecretsError('invalid_request', `the token duration must be a whole number of minutes from 1 to ${MAX_TOKEN_MINUTES} (30 days), or session`)
  }
  let label: string | null = null
  if (req.label !== undefined && req.label !== null) {
    if (typeof req.label !== 'string') throw new SecretsError('invalid_request', `the --as label must be at most ${MAX_LABEL_CHARS} characters, without control characters`)
    const problem = labelProblem(req.label)
    if (problem !== null) throw new SecretsError('invalid_request', problem)
    label = req.label === '' ? null : req.label
  }
  const duration: TokenDuration = req.duration.type === 'session' ? { type: 'session' } : { type: 'minutes', minutes: req.duration.minutes }
  return { names, entries, duration, label }
}

/** `claude (4242)`: how a session root is named in panels, `doctor` and the duration text. */
export function rootLabel(root: Pick<TokenRoot, 'name' | 'pid'>): string {
  return `${root.name} (${root.pid})`
}

/**
 * Step 2: the identity must be verified (`no_auth_method` "agent tokens need the kernel-verified identity of the
 * requesting process: WHY", hint `secrets doctor`); then the detection: an agent found only by a marker has no
 * process of its own to bind to (`no_auth_method`, hint `secrets doctor  # shows the chain and the agent list`); no
 * root (no agent and the parent is launchd) is `invalid_request`. Returns the detection and the session root.
 */
export function tokenBinding(identity: PeerIdentity | null, settings: Pick<Settings, 'agent_executables' | 'agent_env_markers'>): { detection: AgentDetection; root: TokenRoot } {
  if (identity === null || identity.verified !== true) {
    const why = identity === null ? unverifiedText('helper_failed') : unverifiedText(identity.reason)
    throw new SecretsError('no_auth_method', `agent tokens need the kernel-verified identity of the requesting process: ${why}`, ['secrets doctor'])
  }
  const detection = detectAgent(identity, settings)
  if (detection.agent !== null && detection.agent.via === 'marker') {
    throw new SecretsError(
      'no_auth_method',
      `this command runs under an AI agent (marker ${detection.agent.marker ?? '?'}) that has no process of its own in the chain, so a token cannot be bound to its session\n`
        + 'add the agent\'s executable to the agent list, or run without a token: each secrets run then asks for approval',
      ['secrets doctor  # shows the chain and the agent list'],
    )
  }
  if (detection.root === null) {
    throw new SecretsError('invalid_request', 'secrets request must run inside a session (its parent is launchd)')
  }
  return { detection, root: { ...detection.root } }
}

/** `status` with `whoami`: why token_request would be refused for this identity (step 2), or null. */
export function tokenRefusal(identity: PeerIdentity | null, settings: Pick<Settings, 'agent_executables' | 'agent_env_markers'>): string | null {
  try {
    tokenBinding(identity, settings)
    return null
  } catch (e) {
    if (e instanceof SecretsError) return e.message.split('\n')[0]!
    throw e
  }
}

/** Step 3, over SSH: `no_gui`. */
export function tokenNoGui(): SecretsError {
  return new SecretsError('no_gui', 'the token panel needs this Mac\'s screen (this request comes over SSH)')
}

/** Step 3, no `se` protector or no helper with `se && gui`: `no_auth_method` saying WHY. Never a passphrase. */
export function tokenNeedsSecureEnclave(why: string): SecretsError {
  return new SecretsError(
    'no_auth_method',
    `agent tokens are approved at this Mac with the Secure Enclave key (Touch ID, or the login password on a Mac without Touch ID): ${why}`,
    ['secrets enroll-touch-id  # works with the login password on a Mac without Touch ID', 'secrets doctor'],
  )
}

/** Step 4, a helper error (untrusted_launcher included): `no_auth_method`; never a passphrase fallback. */
export function tokenPanelFailed(code: string): SecretsError {
  return new SecretsError('no_auth_method', `the token panel failed (${code})`)
}

/** §11: a token_request that waited more than 45 s behind another approval. */
export function tokenWaitedTooLong(): SecretsError {
  return new SecretsError('no_auth_method', 'the request waited too long behind another approval; run it again')
}

/**
 * Step 5: the panel's decision must be `{kind:'token'}` with names a non-empty, duplicate-free subset of the requested
 * names and a valid duration (minutes 1..MAX_TOKEN_MINUTES or session); else `internal` "malformed panel decision"
 * and nothing is issued. Returns the approved names in request order.
 */
export function checkTokenDecision(decision: unknown, requested: readonly string[]): { names: string[]; duration: TokenDuration } {
  const bad = (): never => { throw new SecretsError('internal', 'malformed panel decision') }
  if (typeof decision !== 'object' || decision === null) return bad()
  const d = decision as { kind?: unknown; names?: unknown; duration?: unknown }
  if (d.kind !== 'token' || !Array.isArray(d.names) || d.names.length === 0) return bad()
  const picked = new Set<string>()
  for (const n of d.names) {
    if (typeof n !== 'string' || !requested.includes(n) || picked.has(n)) return bad()
    picked.add(n)
  }
  if (!isTokenDuration(d.duration)) return bad()
  const duration: TokenDuration = d.duration.type === 'session' ? { type: 'session' } : { type: 'minutes', minutes: d.duration.minutes }
  return { names: requested.filter(n => picked.has(n)), duration }
}

/** Step 6: `expires_at` = now + minutes·60 000 (`until: 'time'`), or null (`until: 'session'`: no time bound). */
export function tokenLifetime(duration: TokenDuration, now: number): { until: 'time' | 'session'; expires_at: number | null } {
  return duration.type === 'session' ? { until: 'session', expires_at: null } : { until: 'time', expires_at: now + duration.minutes * 60_000 }
}

function count(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'}`
}

/** `15 minutes`, `1 hour`, `3 days`, `90 minutes`, or `until claude (4242) exits` (the agent label, else the root). */
export function durationText(duration: TokenDuration, who: { agent: string | null; root: Pick<TokenRoot, 'name' | 'pid'> }): string {
  if (duration.type === 'session') return `until ${who.agent ?? rootLabel(who.root)} exits`
  const m = duration.minutes
  if (m % 1440 === 0) return count(m / 1440, 'day')
  if (m % 60 === 0) return count(m / 60, 'hour')
  return count(m, 'minute')
}

/** The token_request audit detail: `requested A,B,C; DURATION` (the approved duration). */
export function tokenAuditDetail(requested: readonly string[], duration: TokenDuration, who: { agent: string | null; root: Pick<TokenRoot, 'name' | 'pid'> }): string {
  return `requested ${requested.join(',')}; ${durationText(duration, who)}`
}

/**
 * Step 6: the record to issue for an approved decision. `entries` are step 1's (the requested names' entries); only
 * the approved names' entries are covered, by id.
 */
export function tokenFields(p: {
  projectId: string
  env: string
  requested: TokenRequestParts
  approved: { names: string[]; duration: TokenDuration }
  binding: { detection: AgentDetection; root: TokenRoot }
  agent: string | null
  now: number
}): Omit<AgentToken, 'id' | 'hash'> {
  const entries = p.approved.names.map(n => {
    const e = p.requested.entries.find(x => x.name === n)
    if (e === undefined) throw new SecretsError('internal', 'malformed panel decision')
    return e
  })
  const life = tokenLifetime(p.approved.duration, p.now)
  return {
    projectId: p.projectId,
    env: p.env,
    names: entries.map(e => e.name),
    entryIds: entries.map(e => e.id),
    requested: [...p.requested.names],
    label: p.requested.label,
    root: { ...p.binding.root },
    agent: p.agent,
    until: life.until,
    created_at: p.now,
    expires_at: life.expires_at,
  }
}

// ---------------------------------------------------------------------------
// Using (`run` with `token`), in the order of §9.5

/** What the two token hints name. */
export interface TokenHintContext {
  /** The environment of the run (req.env), else the token's; null when neither is known. */
  env: string | null
  /** The names for `secrets request --only`: what the run needs (req.only, the injected names), else the token's. */
  names: readonly string[] | null
  /** `''`, or ` --project NAME` when the project did not come from the directory (named, or the token's). */
  projectFlag: string
  /** shellJoin(caller.command). */
  command: string
}

/**
 * `secrets request --env ENV --only NAMES<flag>  # ask for a new token` and `env -u SECRETS_TOKEN secrets run --env
 * ENV<flag> -- CMD  # approve this run once instead`. An unknown environment or names (a token that was never ours,
 * with a run naming neither) shows ENV / NAMES in the first and leaves `--env` out of the second.
 */
export function tokenHints(ctx: TokenHintContext): string[] {
  const env = ctx.env !== null && ctx.env !== '' ? ctx.env : null
  const names = ctx.names !== null && ctx.names.length > 0 ? ctx.names.join(',') : 'NAMES'
  const run = `env -u ${TOKEN_ENV} secrets run${env !== null ? ` --env ${env}` : ''}${ctx.projectFlag}${ctx.command !== '' ? ` -- ${ctx.command}` : ''}`
  return [
    `secrets request --env ${env ?? 'ENV'} --only ${names}${ctx.projectFlag}  # ask for a new token`,
    `${run}  # approve this run once instead`,
  ]
}

/** Step 1: not TOKEN_RE. */
export function tokenFormatError(ctx: TokenHintContext): SecretsError {
  return new SecretsError('token_invalid', `${TOKEN_ENV} is not a load-secrets token`, tokenHints(ctx))
}

/** Step 2, unknown. */
export function tokenUnknownError(ctx: TokenHintContext): SecretsError {
  return new SecretsError('token_invalid', `${TOKEN_ENV} is not known to this agent (it was never issued here, or the agent restarted since)`, tokenHints(ctx))
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** `HH:MM` local time when `at` is on today's date (relative to `now`), else `MMM D HH:MM`. */
export function endTime(at: number, now: number): string {
  const d = new Date(at)
  const n = new Date(now)
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  const today = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()
  return today ? hhmm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hhmm}`
}

/** Step 2, ended: the reason, as a sentence about SECRETS_TOKEN. */
export function tokenEndedText(reason: TokenEndReason, at: number, record: AgentToken, now: number): string {
  switch (reason) {
    case 'expired': return `${TOKEN_ENV} expired at ${endTime(at, now)}`
    case 'revoked': return `${TOKEN_ENV} was revoked`
    case 'locked': return `${TOKEN_ENV} ended when the vault locked`
    case 'session_ended': return `${TOKEN_ENV} ended when its session (${record.root.name} ${record.root.pid}) exited`
    case 'scope_removed': return `${TOKEN_ENV} ended when its environment or project changed`
    default: return `${TOKEN_ENV} has ended`
  }
}

export function tokenEndedError(ended: { ended: TokenEndReason; at: number; record: AgentToken }, now: number, ctx: TokenHintContext): SecretsError {
  return new SecretsError('token_invalid', tokenEndedText(ended.ended, ended.at, ended.record, now), tokenHints(ctx))
}

/**
 * Steps 1-2: the live record for `token`, else `token_invalid` (malformed, unknown, or ended with its reason). `ctx`
 * gets the record when one is known (an ended token), so its hints can name the token's environment and names.
 */
export function liveToken(store: TokenStore, token: unknown, now: number, ctx: (record: AgentToken | null) => TokenHintContext): AgentToken {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) throw tokenFormatError(ctx(null))
  const r = store.lookup(token, now)
  if ('record' in r && !('ended' in r)) return r.record
  if ('ended' in r) throw tokenEndedError(r, now, ctx(r.record))
  throw tokenUnknownError(ctx(null))
}

/**
 * Steps 4-5, after the run's own validation (step 3): the presenting process must be verified (`token_invalid`
 * "cannot check which process presented SECRETS_TOKEN: WHY", hints plus `secrets doctor`) and descend from the
 * token's session root (`token_invalid` "SECRETS_TOKEN belongs to another session (NAME PID); this process does not
 * descend from it", ending ", or that session has ended" when the exit watch is not running).
 */
export function checkTokenSession(identity: PeerIdentity | null, record: AgentToken, watchRunning: boolean, ctx: TokenHintContext): void {
  if (identity === null || identity.verified !== true) {
    const why = identity === null ? unverifiedText('helper_failed') : unverifiedText(identity.reason)
    throw new SecretsError('token_invalid', `cannot check which process presented ${TOKEN_ENV}: ${why}`, [...tokenHints(ctx), 'secrets doctor'])
  }
  const root = record.root
  if (!insideSession(identity, root)) {
    throw new SecretsError(
      'token_invalid',
      `${TOKEN_ENV} belongs to another session (${root.name} ${root.pid}); this process does not descend from it${watchRunning ? '' : ', or that session has ended'}`,
      tokenHints(ctx),
    )
  }
}

/** The injected side of a run: what step 6 compares with the token. */
export interface TokenRunTarget {
  projectId: string
  projectName: string
  env: string
  /** The entries the run injects (after resolveRun). */
  entries: readonly { id: string; name: string }[]
}

/**
 * Step 6: same project id, same environment, every injected entry's id among the token's entryIds; else
 * `token_mismatch` "SECRETS_TOKEN covers PROJECT [ENV]: A, B\nthis run needs PROJECT2 [ENV2]: A, C (not covered: C)".
 * `tokenProject` is the token's project name (by its id). A run that injects nothing still needs the same project
 * and environment.
 */
export function checkTokenCoverage(record: AgentToken, run: TokenRunTarget, tokenProject: string, ctx: TokenHintContext): void {
  const sameScope = record.projectId === run.projectId && record.env === run.env
  const ids = new Set(record.entryIds)
  const notCovered = run.entries.filter(e => !sameScope || !ids.has(e.id)).map(e => e.name)
  if (sameScope && notCovered.length === 0) return
  const covers = record.names.length > 0 ? record.names.join(', ') : '(none)'
  const needs = run.entries.length > 0 ? run.entries.map(e => e.name).join(', ') : '(none)'
  const tail = notCovered.length > 0 ? ` (not covered: ${notCovered.join(', ')})` : ''
  throw new SecretsError(
    'token_mismatch',
    `${TOKEN_ENV} covers ${where(tokenProject, record.env)}: ${covers}\nthis run needs ${where(run.projectName, run.env)}: ${needs}${tail}`,
    tokenHints(ctx),
  )
}
