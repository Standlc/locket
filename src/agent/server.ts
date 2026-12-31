/**
 * The agent: the only process that ever holds the vault key. Owner: daemon. ARCHITECTURE §8-§11
 * are normative; this header summarises how they are wired here.
 *
 * Lifecycle (v1, unchanged)
 * - startAgent: connection/error handlers attached BEFORE listening; EADDRINUSE → probe (a live agent: resolve a
 *   handle whose `closed` is already settled) or unlink the stale path only if it is still the inode probed; chmod
 *   0600 after listen; pid file after a successful listen. close() is bounded and idempotent, unlinks only the socket
 *   inode it bound, never calls process.exit.
 * - Starts fine without a vault file: every op except setup/status/shutdown answers `error no_vault`.
 *
 * Identity (§8.1)
 * - For IDENTIFIED_REQUESTS and `status` with `whoami`, the identity is read as
 *   soon as the request line is parsed and schema-validated, BEFORE the request waits on the mutex
 *   (`peerIdentity.identify(socket, {markers, callerPid})`, markers = agent_env_markers in force); handle() awaits it
 *   inside the mutex. A `null` identity (the peer left before the capture) skips the request as client_gone. No
 *   provider → every identified request is `{verified: false, reason: 'no_helper'}` (fail closed: no user grant, no
 *   token). Other types never call it (`list` stays free).
 * - Detection (§8.3) runs once per request on a verified identity, with the settings in force. Grant-eligible =
 *   verified and no agent in the chain; it is checked at EVERY grant lookup and creation (the store checks only the
 *   session binding).
 *
 * Authorization (§9): one rule, the table of §9.1, the same in every environment.
 * - Validation and resolution first (the user never approves a request that then fails); a `run --strict` with missing
 *   entries is audited `missing` before any authorization; a run of zero entries needs none. Denied variable names
 *   (denied-names.ts, §3) are part of validation: no write creates an entry under one or sets one as inject_as, and a
 *   run (token or not) that would inject one, or set a denied inject_as, is refused whole with the fix (get and rm,
 *   or mv).
 * - Fresh approval (§9.2): `auth.passphrase` (always verified when present) → a covering grant (eligible requesters
 *   inside the grant's session only) → the approval panel through the helper (se protector, caller.gui, helper
 *   `se && gui`, queued ≤ 45 s) → needs_unlock. Grants are created only after the op succeeded, never for a gone
 *   client, never for a requester that is not grant-eligible or has no session root to bind to (none, one whose
 *   parent is launchd, or one inside an app bundle: it gets Once only), and are bound to that root like a token; a
 *   client's `grant` is validated (minutes, until-lock availability) before the passphrase.
 * - Tokens (§9.5): token_request always goes through the token panel (never a passphrase); `run` with a token is
 *   checked in the order of §9.5 and never falls back to a prompt. Tokens cover `run` only, by entry id.
 * - Native app edits: explicit window_session authenticates once and binds an edit-only authorization to the
 *   helper-attested native app's kernel process/image identity. Every app request is reattested after queueing.
 *   Only WINDOW_EDIT_REQUESTS reuse it; get/export/run/settings/protectors/tokens retain their existing rules.
 *   Missing/expired app sessions deny edits until the app explicitly unlocks; client labels confer no privilege.
 *
 * Vault key lifetime: K is held exactly while a grant, token, or native app edit session is live; helper `watch` runs while K is
 * held; screen_locked / session_resigned (always) and will_sleep (with lock_on_sleep) revoke every grant and token
 * and zero K. App sessions always end on sleep, and at app exit, explicit lock, or daemon restart; if lock/exit
 * watching is unavailable or lost, a bounded fallback expiry applies. Session roots of tokens, grants and app sessions
 * are watched through the exit watcher (one watch per distinct root); a root's exit ends its tokens and grants. The
 * idle timer never closes the agent while any authorization is live.
 *
 * Request handling (§10, §11): strictly serialized (FIFO mutex). Before each request the vault file is stat'ed and
 * re-read when it changed; K re-verified; a lower revision → tampered (the highest revision verified with K is kept
 * in memory only: a rollback before the first unlock or across an agent restart is not detected, README "Limits");
 * any tampered → zero K, revoke everything. A failed save or an op that throws after authorization reverts to the
 * file on disk. A client that goes away aborts its request (queued: skipped, except lock/grant_revoke/shutdown; a
 * panel: killed; checked again before K is adopted, before decrypting or writing, before a grant or token is created).
 *
 * A new passphrase (setup, passphrase_change) needs MIN_PASSPHRASE_CHARS code points of its NFC form; a passphrase
 * that unlocks is never measured.
 *
 * Nothing logs, throws, audits or answers a value, a passphrase or a token string (except the `token` response that
 * issues it, once). The agent log has one line per request (`ts type outcome [code]`).
 */
import { nativePartsDisabled } from '../bundle.js'
import fs from 'node:fs/promises'
import net from 'node:net'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import type {
  AgentOrigin, CreateMissing, GrantView, HelperStatus, NeedsUnlock, NeedsUnlockReason, ProjectLabel, Request,
  RequestType, Response, StatusResponse, TokenView, WatchState, WindowSessionState,
} from '../protocol.js'
import { AGENT_PREFACE, IDENTIFIED_REQUESTS, PROTOCOL_VERSION, SHUTTING_DOWN_MESSAGE } from '../protocol.js'
import type {
  AgentDetection, AgentToken, ApprovalDuration, ApprovalPanel, AuditEntry, AuditOutcome, CallerContext, Entry,
  Environment, Grant, GrantChoice, MissingEntry, PeerIdentity, PeerIdentityProvider,
  ProcessExitWatcher, ProcessRef, Project, ProjectRef, ScopeRule, ScryptParams, SecureEnclaveProtector, Settings,
  TokenPanel, VaultFile,
} from '../types.js'
import {
  DEFAULT_SETTINGS, MAX_GRANT_MINUTES, MAX_TOKEN_MINUTES, MAX_VALUE_BYTES, MIN_PASSPHRASE_CHARS, NAME_RE,
  RESERVED_NAME_PREFIX, SEEDED_ENVIRONMENTS, SecretsError, TOKEN_ENV, passphraseChars,
} from '../types.js'
import { PACKAGED } from '../native/signing.js'
import { requestSchema } from '../schemas.js'
import { ensureHome, pathsFor } from '../paths.js'
import {
  Vault, purgeBackups, readVaultFile,
} from '../vault/index.js'
import {
  SCRYPT_DEFAULTS, constantTimeEqual, decodeBase64, zero,
} from '../crypto/index.js'
import type { ScopeContext } from '../scopes.js'
import { displayPath, formatScopeRule, matchesScope } from '../scopes.js'
import type { EnvironmentHolder } from '../resolve.js'
import { deniedRunError, isValidEnvName, projectFlag, resolveRun, selectEnvironment, shellJoin } from '../resolve.js'
import {
  compareProjectNames, deriveProjectName, findProject, isValidProjectName, projectRuleFor,
  projectSummary, repoRule, resolveProject, resolvedView, ruleOwner, sameProjectName, selectProject,
} from '../projects.js'
import { detectRepo } from '../repo.js'
import { installAgentSkill } from '../skill.js'
import { copyToClipboard } from '../clipboard.js'
import { GrantStore, grantEligible, grantView, validateGrantChoice } from './grants.js'
import {
  TokenStore, checkTokenCoverage, checkTokenDecision, checkTokenSession, liveToken, rootLabel, tokenAuditDetail,
  tokenBinding, tokenFields, tokenNeedsSecureEnclave, tokenNoGui, tokenPanelFailed, tokenRefusal, tokenView,
  tokenWaitedTooLong, validateTokenRequest,
} from './tokens.js'
import type { TokenHintContext } from './tokens.js'
import { agentLabel, chainText, detectAgent, grantRootOf, unverifiedText } from './detect.js'
import { appendAudit } from './audit.js'
import { ProjectDirectories } from './project-directories.js'
import { DENIED_NAME_RULE, deniedEnvName, deniedNameMessage, keepSettingLines } from '../denied-names.js'
import type { DenialReason, HelperAvailability, HelperOptions, HelperWatch, ReasonParts, WatchEvent } from '../native/helper.js'
import {
  HELPER_PROTOCOL, Helper, SE_AGREE_DEFAULT_TIMEOUT_S, TOKEN_DURATION_OPTIONS, buildReason, findHelper, resolveHelper, tokenPreselect, truncateReason,
} from '../native/helper.js'
import { defaultPeerIdentityProvider, helperExitWatcher, unverifiedIdentity } from '../native/peer.js'
import type { HelperExitWatcher } from '../native/peer.js'

export interface AgentOptions {
  home: string                              // all paths via pathsFor(home); paths.* is never called inside the agent
  onAudit?: (entry: AuditEntry) => void     // in addition to the file append (tests)
  idleMs?: number                           // override the idle timeout (tests)
  now?: () => number                        // default Date.now; used for grants, tokens, timers, audit ts, vault deps
  /** Called after the `shutdown` response has been written. startAgent wires it to close(); tests pass a spy. */
  onShutdown?: () => void
  /** Extra (tests): scrypt parameters for `setup` and `passphrase_change`. Default SCRYPT_DEFAULTS. */
  scrypt?: ScryptParams
  /**
   * The native helper binary: an absolute path (tests: test/fixtures/fake-helper), or null to disable the panels,
   * lock notifications and peer identity. Default findHelper() (`LOCKET_HELPER=none` → null). Never taken
   * from a request.
   */
  helper?: string | null
  /** Extra (tests): Helper options, e.g. `extraEnv` with FAKE_HELPER_* for the fake, shorter deadlines. */
  helperOptions?: HelperOptions
  /** Extra (tests): `se-agree` timeout_s, default PANEL_TIMEOUT_S. */
  seAgreeTimeoutS?: number
  /**
   * Which session started this agent (status.startedFrom). Default: LOCKET_AGENT_ORIGIN (`ssh` or `gui`), else
   * `unknown`. An `ssh` agent closes SSH_LINGER_MS after its last request once no grant or token is live.
   */
  startedFrom?: AgentOrigin
  /** Extra (tests): how long an SSH-started agent lingers without a live grant or token, default 2 s. */
  sshLingerMs?: number
  /** Extra (tests): a request that waited longer than this in the queue skips the panel. Default 45 s. */
  queuedPanelLimitMs?: number
  /** Extra (tests): how long to wait for a starting `watch` to report ready, default 3 s. */
  watchReadyMs?: number
  /**
   * §8.1: the kernel identity of each connecting process. Default defaultPeerIdentityProvider({helper}). null → no
   * provider: every identified request is unverified (`no_helper`), status.peerIdentity `none`. A provider passed
   * here belongs to the caller (the agent never closes it); the default one is closed with the agent.
   */
  peerIdentity?: PeerIdentityProvider<net.Socket> | null
  /** Enable release recipient checks in a source test. Packaged daemons always enforce them. */
  requireTrustedRecipients?: true
  /**
   * §8.2: session-root exit notifications. Default helperExitWatcher over the agent's own `watch`. null → none (the
   * lazy check of §9.5 still applies).
   */
  exitWatcher?: ProcessExitWatcher | null
  /**
   * Extra (tests): writes the pasteboard for `get` with deliver 'clipboard'. Default: clipboard.ts copyToClipboard
   * with clipboardHelperPath's helper (concealed, transient, this Mac only; pbcopy as the fallback).
   */
  copyToClipboard?: (value: Buffer, clearAfterSeconds: number) => Promise<unknown>
}

/**
 * The helper that writes the pasteboard for `get` with deliver 'clipboard' (the window's Copy). Packaged: the bundle's
 * signed helper (`bundled`, the same one that attests peers), even when LOCKET_HELPER=none left the agent without a
 * helper (`agent` null). Whoever starts the agent can set that variable; it turns off Touch ID and grants, and must not
 * also turn the concealed, transient, this-Mac-only write into the pbcopy fallback, which carries none of those
 * markers. Development: the agent's own helper.
 */
export function clipboardHelperPath(packaged: boolean, bundled: string | null, agent: string | null): string | null {
  return packaged ? bundled : agent
}

export interface AgentHandle {
  socketPath: string
  pid: number
  /** Resolves once the server has stopped: after close(), a `shutdown` request, or the idle timeout. */
  closed: Promise<void>
  close(): Promise<void>
}

/** Per-request context of handle(). */
export interface HandleContext {
  /** Aborted when the request's client went away (startAgent ties it to the socket). */
  signal?: AbortSignal
  /**
   * The identity captured for this connection. Absent or null = not read: for a type of IDENTIFIED_REQUESTS (or
   * `status` with `whoami`) the core then reads it itself through its provider, at once, before the mutex wait.
   * Ignored for every other type.
   */
  peer?: PeerIdentity | null
  /** The connection handed to the provider's identify() (startAgent: the accepted socket). */
  conn?: unknown
}

/** Request handler used by startAgent; exported for unit tests (no socket). */
export interface AgentCore {
  handle(req: Request, ctx?: HandleContext): Promise<Response>
  /** Same as AgentHandle.close() minus the socket. */
  close(): Promise<void>
  /** Live grant count (tests). */
  readonly grantCount: number
  /** Live token count (tests). */
  readonly tokenCount: number
  /** Extra: resolves once the core has closed (close(), `shutdown`, or the idle timeout). startAgent watches it. */
  readonly closed: Promise<void>
  /**
   * Extra: one wire line in, one wire line out (no trailing newline); JSON parse errors become `error
   * invalid_request`. `conn` is the connection identify() reads (startAgent passes the socket).
   */
  handleLine(line: string, signal?: AbortSignal, conn?: unknown): Promise<string>
}

// ---------------------------------------------------------------------------
// Constants

const MAX_LINE_BYTES = 16 * 1024 * 1024
const SOCKET_READ_TIMEOUT_MS = 30_000
const MAX_TIMER_MS = 2_147_483_647
/** Not audited (§10): list, describe_dir, status, grants_list, shutdown. */
const NOT_AUDITED: ReadonlySet<string> = new Set(['list', 'describe_dir', 'project_directory', 'status', 'grants_list', 'shutdown', 'window_session_status'])
/** Requests carried out even when their client went away while they were queued: they only take privileges away. */
const STILL_DONE_WHEN_GONE: ReadonlySet<string> = new Set(['lock', 'grant_revoke', 'shutdown'])
/** How long the helper's `available` answer is trusted (docs/m2-design.md §4). */
const HELPER_CACHE_MS = 60_000
/** A watch that exits on its own (or never gets ready) is restarted at most once per K-hold. */
const MAX_WATCH_FAILURES = 2
const WATCH_READY_MS = 3_000
/** An SSH-started agent without a live grant or token closes this long after its last request. */
const SSH_LINGER_MS = 2_000
/** Client deadline (120 s) minus the longest a panel can take (60 s + the 10 s backstop) minus a margin. */
const QUEUED_PANEL_LIMIT_MS = 45_000
const AGENT_ORIGIN_VAR = 'LOCKET_AGENT_ORIGIN'
/** Watch events that end every grant and token: screen lock and user switching always, sleep with lock_on_sleep. */
const LOCK_EVENTS: ReadonlySet<WatchEvent> = new Set(['screen_locked', 'session_resigned', 'will_sleep'])
/** §9.1: the approval panel's duration set (without until-lock when it is unavailable, §9.4). */
const APPROVAL_SET: readonly ApprovalDuration[] = ['once', 'minutes:15', 'minutes:60', 'minutes:240', 'until-lock', 'custom']
/** A lost/unavailable native watcher never leaves an app edit session alive indefinitely. */
export const WINDOW_SESSION_FALLBACK_MS = 15 * 60_000
/** Only internal vault edits: no value delivery, command execution, settings, credentials, or agent tokens. */
const WINDOW_EDIT_REQUESTS: ReadonlySet<RequestType> = new Set([
  'set', 'update_entry', 'remove', 'rename', 'copy_value', 'import',
  'project_add', 'project_rename', 'project_remove',
  'env_add', 'env_update', 'env_remove', 'env_rename', 'env_default',
])
/** The CLI words for an op, for the panel's command line when the request carries no command. */
const CLI_WORDS: Readonly<Record<string, string>> = {
  run: 'run', get: 'get', export: 'export', set: 'add', update_entry: 'edit', remove: 'rm', rename: 'mv', copy_value: 'cp',
  import: 'import', project_add: 'project add', project_rename: 'project rename', project_remove: 'project rm',
  env_add: 'env add', env_update: 'env add', env_remove: 'env rm',
  env_rename: 'env rename', env_default: 'env default', token_request: 'request', settings_update: 'settings',
  setup: 'setup', protector_enroll: 'enroll-touch-id',
}

type Req<T extends RequestType> = Extract<Request, { type: T }>
type AuthedRequest = Exclude<Request, { type: 'status' | 'shutdown' | 'setup' | 'window_session_status' | 'window_session_end' | 'install_agent_skill' }>
type SetupResponse = Extract<Response, { type: 'setup' }>
type VerifiedIdentity = Extract<PeerIdentity, { verified: true }>

/** ctimeMs too: utimes can put mtime back after an in-place edit, but nothing can reset ctime. */
interface FileStamp { mtimeMs: number; ctimeMs: number; size: number; ino: number }

/** What an operation needs the user to approve, computed after full validation and resolution. */
interface Need {
  reason: NeedsUnlockReason
  /** The project acted on (`id` null when the request creates it); null for vault-wide ops. */
  project: { id: string | null; name: string } | null
  env: string | null
  names: string[]
  missing: MissingEntry[]
  /** §9.1 "A fresh approval may create": the grant kind, or null. canGrant = this, grant-eligible and a session root. */
  grantKind: 'run' | 'write' | null
  /** A live grant of the requester's session that covers the request (looked up only when grant-eligible), or null. */
  covered: Grant | null
  detail?: string
  /** The panel title (§12.3). */
  title: string
  /** The system sheet's reason (buildReason). */
  reason120: string
}

/** How an operation was authorized; `choice` is the grant to create after a fresh approval (undefined: none). */
interface Authorization { outcome: 'prompt' | 'grant'; via: Grant | null; choice: GrantChoice | undefined }

interface WindowEditSession {
  ref: ProcessRef
  pidversion: number
  uid: number
  createdAt: number
  expiresAt: number | null
}

/** Where the key comes from: the authenticated Vault. */
interface KeySource {
  tryPassphrase(passphrase: Buffer): Promise<Buffer | null>
  seProtector(): SecureEnclaveProtector | null
  tryShared(sharedSecret: Buffer): Buffer | null
  /** Take ownership of a freshly unwrapped K: verify the MAC with it (zero it and throw tampered on mismatch). */
  adopt(k: Buffer): void
}

/** The `se-agree` probe result the agent caches for HELPER_CACHE_MS. */
interface HelperProbe {
  at: number
  version: string | null
  /** null when `version` or `available` failed, or the helper speaks another protocol (`why` says which). */
  avail: HelperAvailability | null
  why: string | null
}

/** Per-request state, for authorization and the audit entry. */
interface ReqState {
  caller: CallerContext | null
  sctx: ScopeContext | null
  /** The resolved identity (identified requests only), else null. */
  identity: PeerIdentity | null
  /** Reattest the same socket after any time spent waiting for consent. */
  recheckRecipient?: () => Promise<void>
  /** Agent detection on a verified identity, else null. */
  det: AgentDetection | null
  /** §8.3 grant-eligible: verified and no agent in the chain. */
  eligible: boolean
  /** agentLabel(det): "claude (4242)", or null. */
  agent: string | null
  project: string | null
  env: string | null
  names: string[]
  tokenId?: string
  audited: boolean
  /** Aborted when the client went away (startAgent: the socket closed). */
  signal: AbortSignal | null
  /** How long the request waited for the mutex, in ms. */
  queuedMs: number
  /** authorize() let it through: from here on the op may change the in-memory vault (reverted if it then fails). */
  authorized?: boolean
  /** This request reused a native-window-only edit authorization (distinct from a user grant). */
  windowEditSession?: boolean
  /** The marker specs the identity was read with (null: given by the caller of handle(), e.g. a test). */
  markersAsked: readonly string[] | null
}

/** Short-circuit with a non-exception response (needs_unlock, bad_passphrase, denied, client gone). */
class Reply {
  constructor(readonly response: Response, readonly outcome: AuditOutcome | null = null, readonly detail?: string) {}
}

/** The client that sent the request is gone: nothing more is done for it; audited `denied` with detail `client_gone`. */
function clientGone(): Reply {
  return new Reply({ type: 'error', code: 'denied', message: 'the client went away' }, 'denied', 'client_gone')
}

/** `error denied` for a panel denial (§9.2 step 3). */
function deniedResponse(why: DenialReason, timeoutS: number): Response {
  const message = why === 'user' ? 'request denied' : why === 'cancelled' ? 'authentication cancelled' : `no answer within ${timeoutS} s`
  return { type: 'error', code: 'denied', message, ...(why === 'cancelled' ? { cancelled: true as const } : {}) }
}

function badPassphrase(): Reply {
  return new Reply({ type: 'error', code: 'bad_passphrase', message: 'wrong passphrase' }, 'denied')
}

function errnoCode(e: unknown): string {
  if (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string') {
    return (e as { code: string }).code
  }
  return 'unknown'
}

function originFromEnv(): AgentOrigin {
  const v = process.env[AGENT_ORIGIN_VAR]
  return v === 'ssh' || v === 'gui' ? v : 'unknown'
}

function noVault(): SecretsError {
  return new SecretsError('no_vault', 'no vault; run `locket setup`', ['locket setup'])
}

function vaultExistsError(): SecretsError {
  return new SecretsError('vault_exists', 'a vault already exists', ['locket agent status', 'locket passphrase  # change the passphrase'])
}

function tamperedError(what: string): SecretsError {
  return new SecretsError('tampered', `vault integrity check failed: ${what}`)
}

function isValidEntryName(name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name) && !name.startsWith(RESERVED_NAME_PREFIX)
}

const NAME_RULES = `names match [A-Za-z_][A-Za-z0-9_]* and may not start with ${RESERVED_NAME_PREFIX}`

function invalidNames(names: string[]): SecretsError {
  const list = names.map(n => JSON.stringify(n)).join(', ')
  return new SecretsError('invalid_name', `invalid secret name${names.length > 1 ? 's' : ''} ${list}\n${NAME_RULES}`)
}

function invalidProjectName(name: string): SecretsError {
  return new SecretsError('invalid_name', `invalid project name ${name}\nnames: letters, digits, _ . - and /`)
}

function invalidEnvName(name: string): SecretsError {
  return new SecretsError(
    'invalid_request',
    `invalid environment name ${JSON.stringify(name)}\nenvironment names are lowercase [a-z0-9][a-z0-9_-]{0,31} and never all`,
  )
}

/**
 * §3 "Denied variable names": a write that would create an entry under one of `names` (set without replace, import,
 * rename, copy to a new target, update_entry renaming or moving). invalid_name, before any authorization.
 */
function refuseDeniedNames(names: string[], what = ''): void {
  const denied = names.flatMap(n => { const why = deniedEnvName(n); return why === null ? [] : [{ n, why }] })
  if (denied.length === 0) return
  if (denied.length === 1 && what === '') throw new SecretsError('invalid_name', deniedNameMessage(denied[0]!.n, denied[0]!.why))
  throw new SecretsError('invalid_name',
    `${denied.map(d => d.n).join(', ')} cannot be ${denied.length > 1 ? 'secret names' : 'a secret name'}${what}\n`
      + `${denied.map(d => `${d.n}: ${d.why}`).join('\n')}\n${DENIED_NAME_RULE}\n${keepSettingLines(denied[0]!.n, ...denied.slice(1).map(d => d.n))}`)
}

/**
 * §3 "Denied variable names" at `run` (with or without a token), before authorization: an environment holding an
 * entry with a denied name among those the run would inject, or whose inject_as is denied, from a vault written before
 * the list existed. Refused whole (nothing injected), naming the entries and how to fix them without losing a value
 * (deniedRunError); get, rm and mv still work.
 */
function refuseDeniedRun(project: Project, env: string, environment: Environment, chosen: { name: string }[], flag: string): void {
  const refused = deniedRunError({ project: project.name, env, flag, names: chosen.map(e => e.name), injectAs: environment.inject_as })
  if (refused !== null) throw refused
}

function checkInjectAs(v: string): void {
  const why = deniedEnvName(v)
  if (why !== null) throw new SecretsError('invalid_request', deniedNameMessage(v, why, 'inject_as variable'))
  if (!isValidEntryName(v) || v === TOKEN_ENV) {
    throw new SecretsError(
      'invalid_request',
      `invalid inject_as variable ${JSON.stringify(v)}\nvariables match [A-Za-z_][A-Za-z0-9_]*, may not start with ${RESERVED_NAME_PREFIX} and may not be ${TOKEN_ENV}`,
    )
  }
}

function ruleText(r: ScopeRule): string {
  return formatScopeRule(r, { tilde: true })
}

function where(project: string, env: string): string {
  return `${project} [${env}]`
}

function plural(n: number): string {
  return `${n} secret${n === 1 ? '' : 's'}`
}

function entriesText(n: number): string {
  return `${n} entr${n === 1 ? 'y' : 'ies'}`
}

function byName<T extends { name: string }>(a: T, b: T): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

function label(p: { id: string; name: string }): ProjectLabel {
  return { id: p.id, name: p.name }
}

/** `NAME has no ENV entry in PROJECT (has: …)` when another environment has it, else `no entry named NAME in PROJECT`. */
function entryNotFound(p: Project, env: string, name: string, flag: string): SecretsError {
  const has = p.environments.map(e => e.name).filter(e => e !== env && p.entries.some(x => x.env === e && x.name === name))
  const hint = `locket ls${flag}`
  if (has.length > 0) return new SecretsError('not_found', `${name} has no ${env} entry in ${p.name} (has: ${has.join(', ')})`, [hint])
  return new SecretsError('not_found', `no entry named ${name} in ${p.name}`, [hint])
}

/** `run --strict` with entries missing in the environment. */
function missingError(p: Project, env: string, missing: MissingEntry[], flag: string): SecretsError {
  const names = missing.map(m => m.name)
  const lines = missing.map(m => `${m.name} has no ${env} entry (has: ${m.has.length > 0 ? m.has.join(', ') : 'none'})`)
  return new SecretsError(
    'missing',
    `${where(p.name, env)} is missing ${names.join(', ')}\n${lines.join('\n')}`,
    names.map(n => `locket add ${n} --env ${env}${flag}`),
  )
}

function errorResponse(e: SecretsError): Response {
  const out: Response = { type: 'error', code: e.code, message: e.message }
  if (e.hints.length > 0) out.hints = e.hints
  return out
}

function zodIssues(issues: { path: (string | number)[]; message: string }[]): string {
  return issues.slice(0, 8).map(i => `${i.path.join('.') || 'request'}: ${i.message}`).join('\n')
}

/** Parse and validate one wire request. Throws SecretsError('invalid_request'). */
function validateRequest(raw: unknown): Request {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new SecretsError('invalid_request', 'invalid request: not a JSON object')
  }
  const v = (raw as { v?: unknown }).v
  if (typeof v === 'number' && v !== PROTOCOL_VERSION) {
    throw new SecretsError('invalid_request', `protocol v${v} != v${PROTOCOL_VERSION}`)
  }
  const parsed = requestSchema.safeParse(raw)
  if (!parsed.success) {
    throw new SecretsError('invalid_request', `invalid request\n${zodIssues(parsed.error.issues)}`)
  }
  return parsed.data
}

/** §8.1: the request types whose identity is read (`status` only with whoami). */
export function isIdentified(req: Request): boolean {
  if (req.type === 'status') return req.whoami === true
  return (IDENTIFIED_REQUESTS as readonly string[]).includes(req.type)
}

async function statStamp(p: string): Promise<FileStamp | null> {
  try {
    const st = await fs.stat(p)
    return { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, ino: st.ino }
  } catch (e) {
    if (errnoCode(e) === 'ENOENT') return null
    throw new SecretsError('io', `cannot stat vault file (${errnoCode(e)})`)
  }
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs && a.size === b.size && a.ino === b.ino
}

function sameRef(a: ProcessRef, b: ProcessRef): boolean {
  return a.pid === b.pid && a.uniqueid === b.uniqueid && a.start === b.start
}

/** These operations deliver vault values or a usable bearer token through IPC or the clipboard. */
function deliversCredentials(req: Request): boolean {
  return req.type === 'run' || req.type === 'export' || req.type === 'token_request' || req.type === 'get'
}

function trustedRecipient(req: Request, id: PeerIdentity | null): id is VerifiedIdentity {
  return id?.verified === true && (id.trustedCLI === true || (req.type === 'get' && id.nativeWindow === true))
}

function recipientDenied(id: PeerIdentity | null): SecretsError {
  if (id?.verified === false) {
    return new SecretsError('denied',
      `Locket could not verify the process receiving credentials because ${unverifiedText(id.reason)}. Retry from a new terminal or reopen the signed app.`,
      ['locket doctor'])
  }
  return new SecretsError('denied', 'Use the signed Locket app or its installed command to receive credentials.')
}

function samePeerImage(original: VerifiedIdentity, current: VerifiedIdentity): boolean {
  const first = original.chain[0]
  const next = current.chain[0]
  return first !== undefined && next !== undefined && sameRef(first, next)
    && original.peer.pidversion === current.peer.pidversion && original.peer.uid === current.peer.uid
}

function refKey(r: ProcessRef): string {
  return `${r.pid}:${r.uniqueid}:${r.start}`
}

function sameList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i])
}

/** `−a −b +c` for a settings list change (U+2212 for removals). */
function listDiff(before: readonly string[], after: readonly string[]): string {
  const removed = before.filter(x => !after.includes(x)).map(x => `−${x}`)
  const added = after.filter(x => !before.includes(x)).map(x => `+${x}`)
  const all = [...removed, ...added]
  return all.length > 0 ? all.join(' ') : 'reordered'
}

/** The panel's command line: the client's command, else `locket <op>` (the window: `Locket window`). */
function commandText(req: { type: string; caller: CallerContext }, replace = false): string {
  if (req.caller.command.length > 0) return shellJoin(req.caller.command)
  if (req.caller.client === 'window') return 'Locket window'
  const words = req.type === 'set' && replace ? 'edit' : (CLI_WORDS[req.type] ?? req.type)
  return `locket ${words}`
}

// ---------------------------------------------------------------------------
// Core

export async function createAgentCore(opts: AgentOptions): Promise<AgentCore> {
  const p = pathsFor(opts.home)
  const now = opts.now ?? (() => Date.now())
  const scryptParams = opts.scrypt ?? SCRYPT_DEFAULTS
  await ensureHome(opts.home)
  const projectDirectories = new ProjectDirectories(p.projectDirectories)
  // Dev and CLI daemons often launch with cwd='/'; the module's checkout remains a bounded local hint.
  await projectDirectories.remember(await detectRepo(path.dirname(fileURLToPath(import.meta.url))).catch(() => null))
  try { await projectDirectories.remember(await detectRepo(process.cwd())) } catch { /* cwd may have been deleted */ }

  // ---- state (touched only under the mutex) ----
  let key: Buffer | null = null
  let vault: Vault | null = null
  let vaultExists = false
  let stamp: FileStamp | null = null
  let highestRevision = -1
  /** The settings come from a file whose MAC was verified with K. */
  let verified = false
  const grants = new GrantStore()
  const tokens = new TokenStore()
  const windowSessions = new Map<string, WindowEditSession>()
  let expiryTimer: NodeJS.Timeout | null = null
  let idleTimer: NodeJS.Timeout | null = null
  /** Identifies the idle timer armed last; a fired timer whose close finds another one armed since does nothing. */
  let idleArm: object | null = null
  let closedFlag = false
  let resolveClosed: () => void = () => undefined
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })

  // ---- native helper: resolved once, here, never from a request ----
  const seAgreeTimeoutS = opts.seAgreeTimeoutS ?? SE_AGREE_DEFAULT_TIMEOUT_S
  // Once staged in the app, only its signed helper can establish peer identity.
  const bundledHelper = PACKAGED ? resolveHelper({}) : null
  const attestorPath = bundledHelper?.source === 'release' ? bundledHelper.path : null
  const helperPath = PACKAGED
    ? (nativePartsDisabled(process.env) ? null : attestorPath)
    : (opts.helper === undefined ? findHelper() : opts.helper)
  let helper: Helper | null = null
  let helperVersion: string | null = null   // set once `version` answered with HELPER_PROTOCOL
  let probe: HelperProbe | null = null
  let watch: HelperWatch | null = null
  let watchIsReady = false                   // the running watch has sent `ready`
  let watchFailures = 0                      // watches that exited on their own since K was last zeroed
  const startedFrom: AgentOrigin = opts.startedFrom ?? originFromEnv()
  const sshLingerMs = opts.sshLingerMs ?? SSH_LINGER_MS
  const queuedPanelLimitMs = opts.queuedPanelLimitMs ?? QUEUED_PANEL_LIMIT_MS
  const watchReadyMs = opts.watchReadyMs ?? WATCH_READY_MS
  /** Why there is no helper object (setup/enrolment `unavailable` detail, status.peerWhy). */
  const noHelperWhy = opts.helper === undefined && nativePartsDisabled(process.env)
    ? 'helper disabled by LOCKET_HELPER=none'
    : 'helper not installed'

  // ---- mutex ----
  let tail: Promise<unknown> = Promise.resolve()
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = tail.then(fn, fn)
    tail = next.then(() => undefined, () => undefined)
    return next
  }

  // ---- logging (never request bodies); writes are ordered, and awaited at the end of each request ----
  let logTail: Promise<void> = Promise.resolve()
  function log(line: string): Promise<void> {
    const ts = new Date(now()).toISOString()
    logTail = logTail
      .then(() => fs.appendFile(p.agentLog, `${ts} ${line}\n`, { mode: 0o600 }))
      .catch(() => undefined)
    return logTail
  }

  if (helperPath !== null) {
    try {
      helper = new Helper(helperPath, opts.helperOptions)
    } catch (e) {
      void log(`helper ${e instanceof SecretsError ? e.code : 'error'}`)
    }
  }

  // ---- peer identity and exit watches (§8) ----
  const requireTrustedRecipients = PACKAGED || opts.requireTrustedRecipients === true
  const ownProvider = opts.peerIdentity === undefined
  const peerProvider: PeerIdentityProvider<net.Socket> | null = ownProvider ? defaultPeerIdentityProvider({ helper }) : (opts.peerIdentity ?? null)
  // Disabling Touch ID and grants keeps their existing behavior. Packaged recipients
  // still need the signed helper to verify the peer of the connected socket.
  const recipientProvider = ownProvider && peerProvider === null && attestorPath !== null
    ? defaultPeerIdentityProvider({ helper: new Helper(attestorPath) }) : peerProvider
  const helperExit: HelperExitWatcher | null = opts.exitWatcher === undefined ? helperExitWatcher(() => watch) : null
  const exitWatcher: ProcessExitWatcher | null = opts.exitWatcher === undefined ? helperExit : opts.exitWatcher
  /** One exit watch per distinct session root of a live token, grant or native app edit session. */
  const rootWatches = new Map<string, { ref: ProcessRef; stop: () => void }>()
  const copyHelperPath = clipboardHelperPath(PACKAGED, attestorPath, helperPath)
  const copier = opts.copyToClipboard
    ?? ((value: Buffer, seconds: number) => copyToClipboard(value, seconds, { gui: true, helper: copyHelperPath, helperOptions: opts.helperOptions ?? {} }))

  function peerWhy(): string {
    if (helper === null) return noHelperWhy === 'helper not installed' ? 'the native helper is not installed' : 'the native helper is disabled (LOCKET_HELPER=none)'
    return 'this build of the agent reads no kernel process identity'
  }

  /** Start reading a connection's identity (never rejects). */
  function startIdentify(req: Request, conn: unknown, markers: readonly string[]): Promise<PeerIdentity | null> {
    const provider = requireTrustedRecipients && deliversCredentials(req) ? recipientProvider : peerProvider
    if (provider === null) return Promise.resolve(unverifiedIdentity('no_helper'))
    const o: { markers: readonly string[]; callerPid?: number } = { markers: [...markers] }
    if ('caller' in req) o.callerPid = req.caller.pid
    try {
      return provider.identify(conn as net.Socket, o).then(
        id => id,
        () => unverifiedIdentity('helper_failed'),
      )
    } catch {
      return Promise.resolve(unverifiedIdentity('helper_failed'))
    }
  }

  /** The exit notifications run (an injected watcher counts as running; the helper's needs a ready `watch`). */
  function exitWatchRunning(): boolean {
    if (opts.exitWatcher !== undefined) return opts.exitWatcher !== null
    return watch !== null && watchIsReady
  }

  function watchRoot(root: ProcessRef): void {
    if (exitWatcher === null) return
    const k = refKey(root)
    if (rootWatches.has(k)) return
    const ref: ProcessRef = { pid: root.pid, uniqueid: root.uniqueid, start: root.start }
    const entry = { ref, stop: () => undefined as void }
    rootWatches.set(k, entry)
    try {
      const h = exitWatcher.watch(ref, () => onRootExit(ref))
      entry.stop = () => h.stop()
    } catch {
      rootWatches.delete(k)
      void log('exit watch error')
    }
  }

  /** Stop the watches of roots that no live token, grant or app edit session has any more. */
  function syncRootWatches(): void {
    const live = [...tokens.roots(), ...grants.roots(now()), ...[...windowSessions.values()].map(s => s.ref)]
    for (const [k, w] of [...rootWatches]) {
      if (live.some(r => sameRef(r, w.ref))) continue
      rootWatches.delete(k)
      try { w.stop() } catch { /* best effort */ }
    }
  }

  /**
   * A session root exited: its tokens end (`session_ended`), each audited as token_end; its grants end, each audited
   * as grant_end (they could not cover anything any more: the root cannot appear in a later chain). Serialized.
   */
  function onRootExit(ref: ProcessRef): void {
    void serialized(async () => {
      rootWatches.delete(refKey(ref))
      if (closedFlag) return
      const t = now()
      const ending = tokens.list(t).filter(x => sameRef(x.root, ref))
      grants.prune(t)
      const grantsEnded = grants.endSession(ref)
      let windowsEnded = 0
      for (const [id, session] of windowSessions) {
        if (sameRef(session.ref, ref)) { windowSessions.delete(id); windowsEnded++ }
      }
      if (ending.length === 0 && grantsEnded.length === 0 && windowsEnded === 0) return
      tokens.endSession(ref, t)
      for (const tok of ending) {
        await recordAgent('token_end', 'none', 'session_ended', {
          token_id: tok.id, project: labelFor(tok.projectId).name, env: tok.env, names: [...tok.names],
        })
      }
      if (ending.length > 0) await log(`token_end session_ended ${ending.length}`)
      for (const g of grantsEnded) {
        await recordAgent('grant_end', 'none', 'session_ended', {
          grant_id: g.id, project: labelFor(g.projectId).name, env: g.env, names: g.names === 'all' ? [] : [...g.names],
        })
      }
      if (grantsEnded.length > 0) await log(`grant_end session_ended ${grantsEnded.length}`)
      if (windowsEnded > 0) await recordAgent('window_session_end', 'none', 'app_exited')
      syncLockState()
      rearmExpiry()
      rearmIdle()
      try { await syncWatch() } catch { void log('watch error') }
    })
  }

  // ---- key / lock state ----
  function dropKey(): void {
    if (key !== null) {
      zero(key)
      key = null
    }
    vault?.lock()
    stopWatch()
    watchFailures = 0
  }

  function liveCount(): number {
    const t = now()
    grants.prune(t)
    tokens.prune(t)
    for (const [id, session] of windowSessions) {
      if (t < session.createdAt || (session.expiresAt !== null && t >= session.expiresAt)) windowSessions.delete(id)
    }
    return grants.size + tokens.size + windowSessions.size
  }

  /** K is held exactly while a grant, token, or verified native app edit session is live. */
  function syncLockState(): void {
    if (liveCount() === 0) {
      dropKey()
    } else if (key === null) {
      // Cannot happen (a grant or token is created only with K held); keep the invariant anyway.
      grants.revoke('all')
      tokens.revoke('all', 'locked', now())
      windowSessions.clear()
    }
    syncRootWatches()
  }

  function revokeEverything(reason: 'locked' | 'revoked'): number {
    const n = grants.revoke('all') + tokens.revoke('all', reason, now())
    windowSessions.clear()
    syncRootWatches()
    return n
  }

  function forget(): void {
    dropKey()
    revokeEverything('locked')
    vault = null
    verified = false
    stamp = null
  }

  function onTampered(): void {
    forget()
    rearmExpiry()
  }

  function requireVault(): Vault {
    if (vault === null) throw noVault()
    return vault
  }

  function currentSettings(): Settings {
    return verified && vault !== null ? vault.settings() : { ...DEFAULT_SETTINGS, agent_executables: [...DEFAULT_SETTINGS.agent_executables], agent_env_markers: [...DEFAULT_SETTINGS.agent_env_markers] }
  }

  /**
   * The agent lists detection uses (§8.1, review-v2 F2/F3). A verified file: its own lists. Before the file is
   * verified (a fresh agent, or a file that changed while K was not held): DEFAULT_SETTINGS' lists plus the lists the
   * file says it has. A union only ever detects more (no grant covers or is created for more requesters, the agent
   * lists stay closed to more requesters), so an unverified file cannot hide an agent; and a user-added agent is
   * known before the approval that verifies the file, so the panel names it and a token binds to it. Whatever is
   * decided before the approval is checked again with the verified lists after it (stillEligible, the token's root).
   */
  function detectionLists(): Pick<Settings, 'agent_executables' | 'agent_env_markers'> {
    const base = currentSettings()
    if (verified || vault === null) return { agent_executables: base.agent_executables, agent_env_markers: base.agent_env_markers }
    const file = vault.settings()
    const union = (a: readonly string[], b: unknown): string[] => [...new Set([...a, ...(Array.isArray(b) ? b.filter((x): x is string => typeof x === 'string') : [])])]
    return { agent_executables: union(base.agent_executables, file.agent_executables), agent_env_markers: union(base.agent_env_markers, file.agent_env_markers) }
  }

  /** Every marker spec of `lists` was asked for when the identity was read (else a marked process may be missed). */
  function markersComplete(st: ReqState, lists: Pick<Settings, 'agent_env_markers'>): boolean {
    return st.markersAsked === null || lists.agent_env_markers.every(m => st.markersAsked!.includes(m))
  }

  /**
   * After an approval verified the file: is the requester still grant-eligible under the verified lists? Detection
   * before the approval used detectionLists(); this is the check that decides (grants created, agent-list changes).
   */
  function stillEligible(st: ReqState): boolean {
    if (!st.eligible || st.identity === null || !st.identity.verified) return false
    const lists = currentSettings()
    return markersComplete(st, lists) && grantEligible(st.identity, detectAgent(st.identity as VerifiedIdentity, lists))
  }

  /** Take ownership of a freshly unwrapped K: verify the MAC with it, then hold it. */
  function adoptKey(k: Buffer): void {
    const v = requireVault()
    try {
      v.unlock(k)
    } catch (e) {
      zero(k)
      throw e
    }
    if (key !== null && key !== k) zero(key)
    key = k
    verified = true
    highestRevision = Math.max(highestRevision, v.file.revision)
  }

  function vaultKeys(): KeySource {
    const v = requireVault()
    return {
      tryPassphrase: pw => v.tryPassphrase(pw),
      seProtector: () => v.seProtector(),
      tryShared: s => v.tryShared(s),
      adopt: k => adoptKey(k),
    }
  }

  /** Fresh authentication with a passphrase. False on a wrong one; a gone client → clientGone (K never adopted). */
  async function freshAuth(passphrase: string, st: ReqState, src: KeySource): Promise<boolean> {
    const pw = Buffer.from(passphrase, 'utf8')
    let k: Buffer | null
    try {
      k = await src.tryPassphrase(pw)
    } finally {
      zero(pw)
    }
    if (k === null) return false
    if (st.signal?.aborted === true) {
      zero(k)
      throw clientGone()
    }
    src.adopt(k)
    return true
  }

  /** The request's client went away: stop here (before adopting K, decrypting, writing, granting or issuing). */
  function checkClient(st: ReqState): void {
    if (st.signal?.aborted === true) throw clientGone()
  }

  // ---- vault file tracking ----
  async function refreshVault(): Promise<void> {
    const st = await statStamp(p.vault)
    if (st === null) {
      vaultExists = false
      if (vault !== null || stamp !== null) forget()
      return
    }
    vaultExists = true
    if (vault !== null && stamp !== null && sameStamp(stamp, st)) return
    let file: VaultFile
    try {
      file = await readVaultFile(p.vault)
    } catch (e) {
      forget()   // whatever we held no longer describes the file on disk
      throw e
    }
    if (file.revision < highestRevision) {
      forget()
      throw tamperedError('the vault file was rolled back to an older revision')
    }
    const next = new Vault(file, { now })
    if (key !== null) {
      try {
        next.unlock(key)
      } catch (e) {
        forget()
        throw e
      }
      highestRevision = Math.max(highestRevision, file.revision)
      verified = true
    } else {
      verified = false
    }
    vault = next
    stamp = st
  }

  /** Save `v`; a failed save reverts to the file on disk before the error is reported (§11). */
  async function persist(v: Vault): Promise<void> {
    try {
      await v.save(p.vault, p.backups)
    } catch (e) {
      await revertToDisk()
      throw e
    }
    highestRevision = Math.max(highestRevision, v.file.revision)
    verified = true
    vaultExists = true
    stamp = await statStamp(p.vault)
  }

  async function revertToDisk(): Promise<void> {
    stamp = null
    try {
      await refreshVault()
    } catch {
      // refreshVault already forgot everything it could not re-establish
    }
  }

  // ---- timers ----
  function nextExpiry(): number | null {
    const t = now()
    const a = grants.nextExpiry(t)
    const b = tokens.nextExpiry(t)
    const expires = [a, b, ...[...windowSessions.values()].map(s => s.expiresAt)].filter((x): x is number => x !== null)
    return expires.length > 0 ? Math.min(...expires) : null
  }

  function rearmExpiry(): void {
    if (expiryTimer !== null) { clearTimeout(expiryTimer); expiryTimer = null }
    if (closedFlag) return
    const next = nextExpiry()
    if (next === null) return
    const delay = Math.min(Math.max(1, next - now() + 1), MAX_TIMER_MS)
    expiryTimer = setTimeout(() => {
      expiryTimer = null
      void serialized(async () => {
        if (closedFlag) return
        syncLockState()
        rearmExpiry()
        rearmIdle()
      })
    }, delay)
    expiryTimer.unref()
  }

  /**
   * Idle close (§9.6): agent_idle_minutes after the last request (opts.idleMs in tests), only while no grant and no
   * token is live (a fired timer that finds one re-arms itself). An SSH-started agent lingers only sshLingerMs once
   * nothing is live.
   */
  function rearmIdle(): void {
    if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null }
    idleArm = null
    if (closedFlag) return
    const live = liveCount() > 0
    const ms = startedFrom === 'ssh' && !live
      ? Math.max(1, sshLingerMs)
      : Math.min(Math.max(1, opts.idleMs ?? currentSettings().agent_idle_minutes * 60_000), MAX_TIMER_MS)
    const arm = {}
    idleArm = arm
    idleTimer = setTimeout(() => {
      idleTimer = null
      void serialized(async () => {
        if (closedFlag || idleArm !== arm) return
        syncLockState()
        if (liveCount() === 0) {
          void log('idle close')
          closeInner()
        } else {
          rearmIdle()
        }
      })
    }, ms)
    idleTimer.unref()
  }

  function closeInner(): void {
    if (closedFlag) return
    closedFlag = true
    revokeEverything('revoked')
    dropKey()
    for (const w of rootWatches.values()) { try { w.stop() } catch { /* best effort */ } }
    rootWatches.clear()
    helperExit?.close()
    if (ownProvider && peerProvider !== null) void peerProvider.close().catch(() => undefined)
    if (recipientProvider !== peerProvider && recipientProvider !== null) void recipientProvider.close().catch(() => undefined)
    if (expiryTimer !== null) { clearTimeout(expiryTimer); expiryTimer = null }
    if (idleTimer !== null) { clearTimeout(idleTimer); idleTimer = null }
    resolveClosed()
  }

  // ---- native helper ----

  async function probeHelper(fresh = false): Promise<HelperProbe | null> {
    if (helper === null) return null
    const t = now()
    if (!fresh && probe !== null && t >= probe.at && t - probe.at < HELPER_CACHE_MS) return probe
    probe = await runProbe(helper, t)
    return probe
  }

  async function runProbe(h: Helper, t: number): Promise<HelperProbe> {
    if (helperVersion === null) {
      const v = await h.version()
      if (v.type === 'error') {
        void log(`helper version ${v.code}`)
        return { at: t, version: null, avail: null, why: `helper failed (${v.code})` }
      }
      if (v.protocol !== HELPER_PROTOCOL) {
        void log(`helper protocol ${v.protocol}`)
        return { at: t, version: v.version, avail: null, why: `helper speaks protocol ${v.protocol}, expected ${HELPER_PROTOCOL}` }
      }
      helperVersion = v.version
    }
    const a = await h.available()
    if (a.type === 'error') {
      void log(`helper available ${a.code}`)
      return { at: t, version: helperVersion, avail: null, why: `helper failed (${a.code})` }
    }
    return { at: t, version: helperVersion, avail: a, why: null }
  }

  async function helperStatus(): Promise<HelperStatus | null> {
    if (helper === null) return null
    const pr = await probeHelper()
    const out: HelperStatus = {
      path: helper.path,
      version: pr?.version ?? null,
      se: pr?.avail?.se ?? false,
      gui: pr?.avail?.gui ?? false,
      biometry: pr?.avail?.biometry ?? 'none',
    }
    if (pr?.why !== null && pr?.why !== undefined) out.why = pr.why
    return out
  }

  /** Why the panel cannot be used for this caller right now, or null when it can (helper `se && gui`, caller.gui). */
  async function panelUnavailable(caller: CallerContext): Promise<string | null> {
    if (helper === null) return noHelperWhy
    if (caller.gui !== true) return 'no GUI session (SSH)'
    const pr = await probeHelper()
    if (pr === null || pr.avail === null) return pr?.why ?? noHelperWhy
    if (!pr.avail.se) return 'no Secure Enclave'
    if (!pr.avail.gui) return 'no GUI session on the console'
    return null
  }

  function stopWatch(): void {
    const w = watch
    watch = null
    watchIsReady = false
    w?.stop()
  }

  function watchState(): WatchState {
    if (helper === null || (probe !== null && probe.avail === null)) return 'unavailable'
    if (watch !== null) return watchIsReady ? 'ready' : 'starting'
    return watchFailures >= MAX_WATCH_FAILURES ? 'failed' : 'stopped'
  }

  function startWatch(h: Helper): HelperWatch {
    const w = h.watch(onWatchEvent)
    watch = w
    watchIsReady = false
    void w.ready.then(ok => {
      if (ok && watch === w) watchIsReady = true
      helperExit?.sync()
    })
    void w.exited.then(exit => {
      if (watch !== w) return   // stopped on purpose (K zeroed or close)
      watch = null
      watchIsReady = false
      watchFailures++
      void log(`watch exited ${exit.signal ?? exit.code ?? 'unknown'}${watchFailures >= MAX_WATCH_FAILURES ? ', not restarted' : ''}`)
      const lostAt = now()
      void serialized(async () => {
        if (closedFlag) return
        // A replacement watcher cannot prove that no lock event occurred in the gap.
        boundWindowSessions(true, lostAt)
        rearmExpiry()
        await syncWatch()
      })
    })
    helperExit?.sync()
    return w
  }

  async function ensureWatch(): Promise<boolean> {
    if (helper === null || closedFlag) return false
    if (watch === null) {
      if (watchFailures >= MAX_WATCH_FAILURES) return false
      const pr = await probeHelper()
      if (pr === null || pr.avail === null || closedFlag) return false
      if (watch === null) startWatch(helper)
    }
    const w = watch
    if (w === null) return false
    if (watchIsReady) return true
    let timer: NodeJS.Timeout | undefined
    const ok = await Promise.race([
      w.ready,
      new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), watchReadyMs) }),
    ])
    if (timer !== undefined) clearTimeout(timer)
    if (ok && watch === w) watchIsReady = true
    return ok && watch === w
  }

  /** needs_unlock.untilLock: the cheap guess (nothing is spawned). */
  function untilLockLikely(): boolean {
    if (startedFrom === 'ssh') return false
    if (probe !== null && probe.avail !== null && !probe.avail.gui) return false
    const state = watchState()
    return state !== 'unavailable' && state !== 'failed'
  }

  /** §9.4: why `until-lock` cannot be offered or accepted now, or null when it can. */
  async function untilLockBlocker(fresh: boolean): Promise<string | null> {
    if (helper === null) return `lock notifications are not running (${noHelperWhy})`
    if (startedFrom === 'ssh') return 'the agent was started over SSH, where lock notifications may never arrive'
    const pr = await probeHelper(fresh)
    if (pr !== null && pr.avail !== null && !pr.avail.gui) {
      return 'the screen is locked (or nobody is logged in at the console), so no lock notification would end it'
    }
    if (await ensureWatch()) return null
    const why = probe?.why ?? (watchState() === 'failed' ? 'the lock watcher stopped' : 'the lock watcher did not start')
    return `lock notifications are not running (${why})`
  }

  function untilLockRefused(why: string): SecretsError {
    return new SecretsError('invalid_request', `until lock is unavailable: ${why}; choose a duration`, ['locket doctor'])
  }

  /** Run `watch` while K is held (called at the end of every request and after timer-driven changes). */
  async function syncWatch(): Promise<void> {
    if (key === null) {
      stopWatch()
      return
    }
    if (watch !== null || helper === null || closedFlag || watchFailures >= MAX_WATCH_FAILURES) return
    const pr = await probeHelper()
    if (pr === null || pr.avail === null || key === null || watch !== null) return
    startWatch(helper)
  }

  /** A lock notification: revoke every grant and token (`locked`), zero K, audit it. Serialized like a request. */
  function onWatchEvent(event: WatchEvent): void {
    if (!LOCK_EVENTS.has(event)) return
    void serialized(async () => {
      if (closedFlag || (key === null && liveCount() === 0)) return
      if (event === 'will_sleep' && !currentSettings().lock_on_sleep) {
        if (windowSessions.size > 0) {
          windowSessions.clear()
          syncLockState()
          rearmExpiry()
          rearmIdle()
          await recordAgent('window_session_end', 'none', 'will_sleep')
        }
        void log(`lock ${event} ignored (lock_on_sleep off)`)
        return
      }
      const count = revokeEverything('locked')
      dropKey()
      rearmExpiry()
      rearmIdle()
      await log(`lock ${event} ${count} revoked`)
      await recordAgent('lock', 'none', event)
    })
  }

  // ---- audit ----
  async function record(st: ReqState, op: string, outcome: AuditOutcome, extra: { grant_id?: string; token_id?: string; detail?: string } = {}): Promise<void> {
    const caller = st.caller
    if (caller === null) return
    const id = st.identity
    const entry: AuditEntry = {
      ts: new Date(now()).toISOString(),
      op,
      pid: id !== null && id.verified ? id.peer.pid : caller.pid,
      client: caller.client,
      project: st.project,
      env: st.env,
      cwd: caller.cwd,
      repo: caller.repo?.identity ?? null,
      command: caller.command,
      names: st.names,
      outcome,
    }
    if (extra.grant_id !== undefined) entry.grant_id = extra.grant_id
    const tokenId = extra.token_id ?? st.tokenId
    if (tokenId !== undefined) entry.token_id = tokenId
    if (st.agent !== null) entry.agent = st.agent
    let detail = extra.detail
    if (st.windowEditSession === true) {
      entry.outcome = 'grant'
      detail = detail ? `${detail}; window_edit_session` : 'window_edit_session'
    }
    if (id !== null) {
      entry.verified = id.verified
      if (id.verified && st.det !== null) entry.chain = chainText(st.det.chain)
      if (!id.verified) detail = detail !== undefined && detail !== '' ? `${detail}; unverified: ${id.reason}` : `unverified: ${id.reason}`
    }
    if (detail !== undefined && detail !== '') entry.detail = detail
    st.audited = true
    await writeAudit(entry)
  }

  /** An entry the agent writes on its own behalf (lock notification, session end): the agent's pid and `/`. */
  async function recordAgent(op: string, outcome: AuditOutcome, detail: string, extra: { token_id?: string; grant_id?: string; project?: string; env?: string; names?: string[] } = {}): Promise<void> {
    const entry: AuditEntry = {
      ts: new Date(now()).toISOString(), op, pid: process.pid, project: extra.project ?? null, env: extra.env ?? null,
      cwd: '/', repo: null, command: [], names: extra.names ?? [], outcome, detail,
    }
    if (extra.token_id !== undefined) entry.token_id = extra.token_id
    if (extra.grant_id !== undefined) entry.grant_id = extra.grant_id
    await writeAudit(entry)
  }

  async function writeAudit(entry: AuditEntry): Promise<void> {
    try {
      await appendAudit(p.audit, entry)
    } catch (e) {
      void log(`audit ${e instanceof SecretsError ? e.code : 'error'}`)
    }
    opts.onAudit?.(entry)
  }

  // ---- views ----
  function labelFor(projectId: string): ProjectLabel {
    const project = vault?.project(projectId)
    return { id: projectId, name: project?.name ?? projectId }
  }

  function grantViews(): GrantView[] {
    return grants.list(now()).map(g => grantView(g, labelFor(g.projectId)))
  }

  function tokenViews(): TokenView[] {
    return tokens.list(now()).map(t => tokenView(t, labelFor(t.projectId)))
  }

  function summaryOf(v: Vault, projectId: string, st: ReqState) {
    const project = v.project(projectId)
    if (project === undefined) throw new SecretsError('internal', 'the project vanished after the write')
    return projectSummary(project, sctxOf(st))
  }

  function sctxOf(st: ReqState): ScopeContext {
    if (st.sctx === null) throw new SecretsError('internal', 'request without a caller')
    return st.sctx
  }

  function whyUnverified(st: ReqState): string {
    const id = st.identity
    return id !== null && !id.verified ? id.detail : unverifiedText('no_helper')
  }

  async function statusResponse(st: ReqState | null, whoami: boolean): Promise<StatusResponse> {
    const file = vault?.file
    const out: StatusResponse = {
      type: 'status',
      version: PROTOCOL_VERSION,
      vaultExists,
      vaultFormat: !vaultExists ? null : vault !== null ? 2 : null,
      unlocked: vault?.isUnlocked ?? false,
      grants: grantViews(),
      tokens: tokenViews(),
      pid: process.pid,
      settings: currentSettings(),
      protectors: vaultExists && file !== undefined ? file.protectors.map(x => x.type) : [],
      helper: await helperStatus(),
      watch: watchState(),
      startedFrom,
      peerIdentity: peerProvider === null ? 'none' : peerProvider.kind,
    }
    if (peerProvider === null) out.peerWhy = peerWhy()
    if (whoami && st !== null) out.requester = requesterView(st)
    return out
  }

  /** `status` with `whoami`: what the agent sees of the requesting process (display only). */
  function requesterView(st: ReqState): NonNullable<StatusResponse['requester']> {
    const id = st.identity
    const refused = tokenRefusal(id, detectionLists())   // the lists st.det was computed with (§8.1)
    if (id === null || !id.verified || st.det === null) {
      return { verified: false, whyUnverified: whyUnverified(st), chain: '', agent: null, tokenRoot: null, tokenRefused: refused ?? unverifiedText('no_helper') }
    }
    const out: NonNullable<StatusResponse['requester']> = {
      verified: true,
      chain: chainText(st.det.chain),
      agent: agentLabel(st.det),
      tokenRoot: refused === null && st.det.root !== null ? rootLabel(st.det.root) : null,
    }
    if (refused !== null) out.tokenRefused = refused
    return out
  }

  function decryptAll(v: Vault, projectId: string, chosen: Entry[]): { name: string; kind: 'value'; value: string }[] {
    const out: { name: string; kind: 'value'; value: string }[] = []
    for (const e of chosen) {
      const buf = v.decrypt(projectId, e)
      try {
        out.push({ name: e.name, kind: 'value', value: buf.toString('base64') })
      } finally {
        zero(buf)
      }
    }
    return out
  }

  // ---- authorization (§9) ----

  /** Trust is supplied only by the helper's dynamic-code attestation of the kernel socket peer. */
  function windowPeer(st: ReqState): VerifiedIdentity['chain'][number] | null {
    const identity = st.identity
    if (identity === null || !identity.verified || identity.nativeWindow !== true || !stillEligible(st)) return null
    const peer = identity.chain[0]
    if (peer === undefined || peer.pid !== identity.peer.pid || peer.pidversion !== identity.peer.pidversion || peer.uid !== identity.peer.uid) return null
    return peer
  }

  function windowSessionKey(peer: ProcessRef & { pidversion: number }): string {
    return `${refKey(peer)}:${peer.pidversion}`
  }

  function boundWindowSessions(watcherLost = false, lostAt = now()): void {
    const notificationsReady = !watcherLost && watch !== null && watchIsReady && exitWatchRunning()
    const deadline = lostAt + WINDOW_SESSION_FALLBACK_MS
    for (const session of windowSessions.values()) {
      if (notificationsReady && rootWatches.has(refKey(session.ref))) continue
      session.expiresAt = session.expiresAt === null ? deadline : Math.min(session.expiresAt, deadline)
    }
  }

  function activeWindowSession(st: ReqState): WindowEditSession | null {
    liveCount()
    boundWindowSessions()
    const peer = windowPeer(st)
    if (peer === null || key === null || !vault?.isUnlocked) return null
    // A reused pid or exec'd app is a new identity, even at the same path.
    for (const [id, session] of windowSessions) {
      if (session.ref.pid === peer.pid && (!sameRef(session.ref, peer) || session.pidversion !== peer.pidversion || session.uid !== peer.uid)) windowSessions.delete(id)
    }
    return windowSessions.get(windowSessionKey(peer)) ?? null
  }

  function windowSessionState(st: ReqState): WindowSessionState {
    const available = windowPeer(st) !== null
    const session = activeWindowSession(st)
    return {
      available, unlocked: session !== null, expiresAt: session?.expiresAt ?? null,
      ...(!available ? { reason: 'The native app identity could not be verified. Install or rebuild the matching Locket app and helper.' } : {}),
    }
  }

  async function opWindowSession(req: Req<'window_session'>, st: ReqState): Promise<Response> {
    requireVault()
    const peer = windowPeer(st)
    if (peer === null) throw new SecretsError('denied', 'Only the verified native Locket app can open an edit session.')
    // Explicit unlock always authenticates: a native lock notification may have raced its revocation request.
    await authorize(req, st, {
      reason: 'admin', project: null, env: null, names: [], missing: [], grantKind: null, covered: null,
      title: 'Unlock Locket', reason120: 'Unlock Locket to edit your vault',
      detail: 'Allow edits until the app has been out of focus for one minute, the app closes, or your Mac locks or sleeps. Revealing or copying a secret requires fresh authentication.',
    })
    checkClient(st)
    if (windowPeer(st) === null) throw new SecretsError('denied', 'The native app identity could not be verified after authentication.')
    const ready = await ensureWatch()
    checkClient(st)
    const session: WindowEditSession = {
      ref: { pid: peer.pid, uniqueid: peer.uniqueid, start: peer.start }, pidversion: peer.pidversion, uid: peer.uid,
      createdAt: now(), expiresAt: ready && exitWatchRunning() ? null : now() + WINDOW_SESSION_FALLBACK_MS,
    }
    windowSessions.set(windowSessionKey(peer), session)
    watchRoot(session.ref)
    await record(st, req.type, 'prompt', { detail: 'native_window_edit_session' })
    return { type: 'window_session', ...windowSessionState(st) }
  }

  async function opWindowSessionEnd(st: ReqState): Promise<Response> {
    const peer = windowPeer(st)
    if (peer === null) throw new SecretsError('denied', 'Only the verified native Locket app can end its edit session.')
    windowSessions.delete(windowSessionKey(peer))
    syncLockState()
    await record(st, 'window_session_end', 'none', { detail: 'native_app_locked' })
    return { type: 'window_session', ...windowSessionState(st) }
  }

  /**
   * §9.3: the session root a grant approved by this request would be bound to, only for a grant-eligible requester:
   * grantRootOf (with no agent, the process that ran `locket`, unless its parent is launchd or it runs from inside an
   * app bundle). null: no grant can be created, and durations are not offered (Once only).
   */
  function grantRoot(st: ReqState): Grant['root'] | null {
    if (!st.eligible || st.det === null || st.identity === null || !st.identity.verified) return null
    return grantRootOf(st.identity as VerifiedIdentity, st.det)
  }

  /**
   * §9.2 for an op that went through validation and resolution: the passphrase in `auth` (always verified when
   * present), a covering grant, the approval panel, else needs_unlock. A client's `grant` is validated before the
   * passphrase, only where a grant may be created for this requester (canGrant: grant-eligible with a session root).
   */
  async function authorize(req: AuthedRequest, st: ReqState, need: Need, src: KeySource = vaultKeys()): Promise<Authorization> {
    const canGrant = need.grantKind !== null && grantRoot(st) !== null
    if (canGrant) validateGrantChoice(req.grant)
    if (WINDOW_EDIT_REQUESTS.has(req.type) && windowPeer(st) !== null && activeWindowSession(st) === null) {
      throw new SecretsError('denied', 'Unlock Locket before making changes in this app.')
    }
    if (req.auth !== undefined) {
      if (canGrant && req.grant?.type === 'until-lock') {
        const why = await untilLockBlocker(true)
        if (why !== null) throw untilLockRefused(why)
      }
      const ok = await freshAuth(req.auth.passphrase, st, src)
      if (!ok) throw badPassphrase()
      st.authorized = true
      return { outcome: 'prompt', via: null, choice: canGrant ? req.grant : undefined }
    }
    if (WINDOW_EDIT_REQUESTS.has(req.type) && activeWindowSession(st) !== null) {
      checkClient(st)
      st.authorized = true
      st.windowEditSession = true
      return { outcome: 'grant', via: null, choice: undefined }
    }
    if (need.covered !== null && st.eligible) {
      checkClient(st)
      st.authorized = true
      return { outcome: 'grant', via: need.covered, choice: undefined }
    }
    const nu = needsUnlock(req, st, need, canGrant)
    // The run approval window authorizes a single invocation.
    const viaPanel = await panelAuth(req, st, need, nu, canGrant && req.type !== 'run', src)
    if (viaPanel !== null) {
      st.authorized = true
      return viaPanel
    }
    throw new Reply(nu)
  }

  function needsUnlock(req: AuthedRequest, st: ReqState, need: Need, canGrant: boolean): NeedsUnlock {
    const verifiedId = st.identity !== null && st.identity.verified
    const nu: NeedsUnlock = {
      type: 'needs_unlock',
      methods: ['passphrase'],
      reason: need.reason,
      op: req.type,
      project: need.project === null ? null : { id: need.project.id, name: need.project.name },
      env: need.env,
      names: [...need.names],
      missing: need.missing.map(m => ({ name: m.name, has: [...m.has] })),
      canGrant,
      agent: st.agent,
      verified: verifiedId,
    }
    if (canGrant) {
      nu.grantKind = need.grantKind ?? 'write'
      nu.untilLock = untilLockLikely()
      nu.maxMinutes = MAX_GRANT_MINUTES
    }
    if (!verifiedId) nu.whyUnverified = whyUnverified(st)
    if (need.detail !== undefined && need.detail !== '') nu.detail = need.detail
    return nu
  }

  function approvalPanel(req: AuthedRequest | Req<'setup'>, st: ReqState, need: Pick<Need, 'title' | 'project' | 'env' | 'names' | 'missing' | 'detail'>, durations: ApprovalDuration[]): ApprovalPanel {
    const verifiedId = st.identity !== null && st.identity.verified && st.det !== null
    const panel: ApprovalPanel = {
      kind: 'approval',
      op: req.type,
      title: need.title,
      project: need.project?.name ?? null,
      env: need.env,
      names: [...need.names],
      missing: need.missing.map(m => m.name),
      command: commandText(req, req.type === 'set' && req.replace === true),
      cwd: displayPath(req.caller.cwd),
      chain: verifiedId && st.det !== null ? st.det.chain.map(c => ({ ...c })) : [],
      verified: verifiedId,
      agent: st.agent,
      durations,
      maxMinutes: MAX_GRANT_MINUTES,
    }
    if (need.detail !== undefined && need.detail !== '') panel.detail = need.detail
    if (!verifiedId) panel.whyUnverified = whyUnverified(st)
    return panel
  }

  /**
   * §9.2 step 3: the approval panel (se protector, caller.gui, helper `se && gui`, not queued > 45 s). `shared` →
   * tryShared → adopt K (MAC); the decision's choice replaces the client's grant (validated; ignored without
   * canGrant; an until-lock the panel did not offer → approved once). `denied` → error denied, except a timeout for a
   * caller with a terminal on operations that allow terminal fallback. A run timeout is always a denial.
   * Any helper error or a shared secret that opens nothing → needs_unlock.
   */
  async function panelAuth(req: AuthedRequest, st: ReqState, need: Need, nu: NeedsUnlock, canGrant: boolean, src: KeySource): Promise<Authorization | null> {
    const protector = src.seProtector()
    if (protector === null || req.caller.gui !== true || helper === null) return null
    if ((await panelUnavailable(req.caller)) !== null) return null
    if (st.queuedMs > queuedPanelLimitMs) {
      void log(`panel skipped: queued ${Math.round(st.queuedMs / 1000)} s`)
      return null
    }
    const peer = decodeBase64(protector.wrapped.ephemeral_pub)
    if (peer === null) throw tamperedError('se protector has a malformed ephemeral key')
    let durations: ApprovalDuration[] = []
    if (canGrant) {
      nu.untilLock = (await untilLockBlocker(false)) === null
      durations = APPROVAL_SET.filter(d => d !== 'until-lock' || nu.untilLock === true)
    }
    const panel = approvalPanel(req, st, need, durations)
    checkClient(st)
    const nativePeer = (req.type === 'window_session' || req.type === 'get') ? windowPeer(st) : null
    const r = await helper.seAgree({
      keyBlob: protector.key_blob, peerPublicKey: peer, reason: need.reason120, panel, timeoutS: seAgreeTimeoutS,
      ...(nativePeer !== null ? { windowAuth: { pid: nativePeer.pid, pidversion: nativePeer.pidversion, uniqueid: nativePeer.uniqueid, start: nativePeer.start } } : {}),
      ...(st.signal !== null ? { signal: st.signal } : {}),
    })
    if (st.signal?.aborted === true) {
      if (r.type === 'shared') zero(r.sharedSecret)
      void log('helper se-agree client_gone')
      throw clientGone()
    }
    if (r.type === 'denied') {
      if (r.why === 'timeout' && req.type !== 'run' && req.caller.tty === true) {
        void log('helper se-agree timeout, passphrase on the terminal')
        return null
      }
      throw new Reply(deniedResponse(r.why, seAgreeTimeoutS), 'denied', r.why)
    }
    if (r.type === 'error') {
      void log(`helper se-agree ${r.code}`)
      if (req.type === 'run' && r.code === 'bad_request') {
        throw new SecretsError('invalid_request', 'The complete run request could not be displayed for approval.', [r.message])
      }
      probe = null   // availability may have changed (no_gui, se_unavailable): ask again next time
      return null
    }
    let k: Buffer | null
    try {
      k = src.tryShared(r.sharedSecret)
    } finally {
      zero(r.sharedSecret)
    }
    if (k === null) {
      void log('helper se-agree wrong_key')
      return null
    }
    src.adopt(k)
    let choice: GrantChoice | undefined
    if (canGrant && r.decision.kind === 'approval') {
      choice = r.decision.choice
      if (choice.type === 'until-lock' && nu.untilLock !== true) {
        void log('helper se-agree until-lock not offered')
        choice = undefined
      } else {
        try {
          validateGrantChoice(choice)
        } catch {
          choice = undefined   // least privilege after Touch ID: approved once, nothing remembered
        }
      }
    }
    return { outcome: 'prompt', via: null, choice }
  }

  /**
   * Create the chosen grant after a fresh, successful op: eligible requesters with a session root only, never for a
   * gone client. The grant is bound to that root (§9.3) and its exit is watched.
   */
  function maybeGrant(st: ReqState, authz: Authorization, kind: 'run' | 'write', projectId: string, env: string, entries: 'all' | { id: string; name: string }[]): Grant | undefined {
    if (authz.outcome !== 'prompt' || authz.choice === undefined || !st.eligible) return undefined
    if (st.signal?.aborted === true) return undefined
    // Detection ran before the approval, with detectionLists() when the file was not verified yet (§8.1). The
    // approval verified it: a requester that the user's own agent list names gets no grant either.
    if (!stillEligible(st)) return undefined
    // With no agent the root does not depend on the lists: the one found before the approval is the one to bind.
    const root = grantRoot(st)
    if (root === null || st.det === null) return undefined
    const g = grants.add(authz.choice, kind, projectId, env, entries, { requester: chainText(st.det.chain), root }, now())
    if (g !== null) watchRoot(g.root)
    rearmExpiry()
    return g ?? undefined
  }

  /** The audit extras of an authorization: the grant that covered it, or the one this approval created. */
  function grantExtra(authz: Authorization, created: Grant | undefined): { grant_id?: string } {
    const id = authz.via?.id ?? created?.id
    return id !== undefined ? { grant_id: id } : {}
  }

  // ---- write targets (§5.3 auto-creation) ----

  interface WriteTarget {
    /** The existing project written, or null when the request creates it. */
    project: Project | null
    create: { name: string; scopes: ScopeRule[] } | null
    holder: EnvironmentHolder
    name: string
    /** ` --project NAME` when the request named its project. */
    flag: string
  }

  function newHolder(name: string): EnvironmentHolder {
    return { name, environments: SEEDED_ENVIRONMENTS.map(e => ({ ...e })), default_env: null }
  }

  /**
   * The project an entry write (or env_add) acts on, with §5.3: a `project` ref → that project; `create.project`
   * {name, scopes} (no ref) → exactly that new project, validated; `create.project: true` (no ref) in a repo whose
   * resolution is none → the repo's project; else cwd's project (§5.2 errors).
   */
  function writeTarget(req: { project?: ProjectRef; create?: CreateMissing | Pick<CreateMissing, 'project'>; auth?: unknown }, st: ReqState, file: VaultFile): WriteTarget {
    const sctx = sctxOf(st)
    if (req.project !== undefined) {
      const project = findProject(file.projects, req.project)
      return { project, create: null, holder: project, name: project.name, flag: projectFlag(project.name) }
    }
    const cp = req.create?.project
    if (cp !== undefined && cp !== true) {
      const name = cp.name
      if (!isValidProjectName(name)) throw invalidProjectName(name)
      const clash = file.projects.find(x => sameProjectName(x.name, name))
      if (clash !== undefined) {
        if (req.auth !== undefined) throw new SecretsError('exists', `project ${clash.name} was created meanwhile; run the command again`)
        throw new SecretsError('exists', `project ${clash.name} already exists`, ['locket project ls'])
      }
      const scopes = checkNewScopes(cp.scopes, file, sctx)
      return { project: null, create: { name, scopes }, holder: newHolder(name), name, flag: projectFlag(name) }
    }
    if (cp === true && sctx.repo !== null) {
      const r = resolveProject(file.projects, sctx)
      if (r.kind === 'none') {
        const rule = repoRule(sctx.repo)
        const name = deriveProjectName(rule, file.projects.map(x => x.name))
        return { project: null, create: { name, scopes: [rule] }, holder: newHolder(name), name, flag: '' }
      }
      if (req.auth !== undefined && r.kind === 'project') {
        // The approval named a creation that no longer applies (§5.3).
        throw new SecretsError('exists', `project ${r.project.name} was created meanwhile; run the command again`)
      }
    }
    const project = selectProject(file.projects, sctx)
    return { project, create: null, holder: project, name: project.name, flag: '' }
  }

  /** New projects have one fixed repository association. */
  function checkNewScopes(scopes: ScopeRule[], file: VaultFile, sctx: ScopeContext): ScopeRule[] {
    if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0]?.kind !== 'repo') {
      throw new SecretsError('invalid_request', 'a project must be associated with exactly one repository')
    }
    const rule = scopes[0]
    // A repository saved before its origin was added may use its local common directory. Both aliases
    // identify the same caller repository, so adding its current remote identity cannot create a duplicate.
    const owner = ruleOwner(file.projects, rule) ?? (matchesScope(rule, sctx)
      ? file.projects.find(p => p.scopes.some(existing => matchesScope(existing, sctx))) ?? null
      : null)
    if (owner !== null) throw new SecretsError('exists', `this repository already belongs to project ${owner.name}`, ['locket project ls'])
    return [rule]
  }

  function creationDetail(t: WriteTarget, createdEnv: string | null): string[] {
    const parts: string[] = []
    if (t.create !== null) parts.push(`creates project ${t.create.name} (${t.create.scopes.map(ruleText).join(', ')})`)
    if (createdEnv !== null) parts.push(`creates environment ${createdEnv}`)
    return parts
  }

  /** The environment of an entry write: an existing one (§6), or a missing explicit one with `create.env`. */
  function writeEnv(t: WriteTarget, explicit: string | undefined, createEnv: boolean | undefined, onceHint: (e: string) => string): { env: string; create: boolean } {
    if (explicit !== undefined && createEnv === true && !t.holder.environments.some(e => e.name === explicit)) {
      if (!isValidEnvName(explicit)) throw invalidEnvName(explicit)
      return { env: explicit, create: true }
    }
    return { env: selectEnvironment(t.holder, explicit, { onceHint, projectFlag: t.flag }), create: false }
  }

  /** Create what the target needs (after authorization), returning the project written. */
  function materialize(v: Vault, t: WriteTarget, env: string, createEnv: boolean): Project {
    let project = t.project
    if (t.create !== null) project = v.addProject(t.create.name, t.create.scopes)
    if (project === null) throw new SecretsError('internal', 'no project to write')
    if (createEnv) v.addEnvironment(project.id, { name: env })
    return project
  }

  // ---- operations ----

  /**
   * A new passphrase protector (setup, passphrase_change), before any key work: at least MIN_PASSPHRASE_CHARS code
   * points of its NFC form, the CLI's own count (the app's grapheme count is stricter). Never applied to a passphrase
   * that unlocks (`auth`, `current`): a vault made before this check keeps opening with a shorter one. What is hashed
   * is unchanged: the string as the client sent it (both clients send NFC).
   */
  function checkNewPassphrase(passphrase: string, what: 'passphrase' | 'new passphrase'): void {
    if (passphrase.length === 0) throw new SecretsError('invalid_request', `${what} must not be empty`)
    if (passphraseChars(passphrase) < MIN_PASSPHRASE_CHARS) {
      throw new SecretsError('invalid_request', `${what} must be at least ${MIN_PASSPHRASE_CHARS} characters`)
    }
  }

  async function opSetup(req: Req<'setup'>, st: ReqState): Promise<Response> {
    if (vaultExists) throw vaultExistsError()
    checkNewPassphrase(req.passphrase, 'passphrase')
    const pw = Buffer.from(req.passphrase, 'utf8')
    let created: { vault: Vault; key: Buffer }
    try {
      created = await Vault.create(pw, { scrypt: scryptParams, now })
    } finally {
      zero(pw)
    }
    let touch: SetupResponse
    try {
      await created.vault.save(p.vault, p.backups)
      vault = created.vault
      vaultExists = true
      verified = true
      highestRevision = vault.file.revision
      stamp = await statStamp(p.vault)
      try {
        touch = await enrolTouchId(created.key, req, st)
      } catch (e) {
        const code = e instanceof SecretsError ? e.code : 'internal'
        void log(`setup touch_id ${code}`)
        touch = { type: 'setup', touch_id: 'failed', detail: code }
      }
    } finally {
      zero(created.key)
      created.vault.lock()
      vault?.lock()   // the K used here is not held: no grant exists yet
    }
    await record(st, 'setup', 'prompt', { detail: `touch_id ${touch.touch_id}` })
    return touch
  }

  /**
   * Touch ID enrolment for `setup` and `protector_enroll` (docs/m2-design.md §4), with `k` the verified vault key and
   * the vault unlocked: se-create → wrap K (in memory) → one se-agree (panel `Confirm Touch ID`, no durations) whose
   * shared secret must unwrap exactly `k` → save. Declined or failed → the in-memory vault is restored.
   */
  async function enrolTouchId(k: Buffer, req: Req<'setup'> | Req<'protector_enroll'>, st: ReqState): Promise<SetupResponse> {
    const why = await panelUnavailable(req.caller)
    if (why !== null || helper === null) return { type: 'setup', touch_id: 'unavailable', detail: why ?? noHelperWhy }
    const created = await helper.seCreate()
    if (created.type === 'error') {
      void log(`helper se-create ${created.code}`)
      return { type: 'setup', touch_id: 'failed', detail: created.code }
    }
    const v = requireVault()
    const saved = structuredClone(v.file)
    let outcome: SetupResponse
    try {
      v.addSecureEnclaveProtector(k, created.keyBlob, created.publicKey)
      const protector = v.seProtector()
      const peer = protector === null ? null : decodeBase64(protector.wrapped.ephemeral_pub)
      if (protector === null || peer === null) throw new SecretsError('internal', 'the new se protector is malformed')
      const panel = approvalPanel(req, st, { title: 'Confirm Touch ID', project: null, env: null, names: [], missing: [] }, [])
      const r = await helper.seAgree({
        keyBlob: protector.key_blob, peerPublicKey: peer, panel, timeoutS: seAgreeTimeoutS,
        reason: buildReason({ op: req.type, project: null, env: null, count: 0 }),
        ...(st.signal !== null ? { signal: st.signal } : {}),
      })
      if (st.signal?.aborted === true) {
        if (r.type === 'shared') zero(r.sharedSecret)
        void log('helper se-agree client_gone')
        outcome = { type: 'setup', touch_id: 'declined', detail: 'client_gone' }
      } else if (r.type === 'shared') {
        let back: Buffer | null = null
        try {
          back = v.tryShared(r.sharedSecret)
        } finally {
          zero(r.sharedSecret)
        }
        const same = back !== null && back.length === k.length && constantTimeEqual(back, k)
        if (back !== null) zero(back)
        if (same) {
          await persist(v)
          return { type: 'setup', touch_id: 'enrolled' }
        }
        void log('helper se-agree wrong_key')
        outcome = { type: 'setup', touch_id: 'failed', detail: 'the new key did not unwrap the vault key' }
      } else if (r.type === 'denied') {
        outcome = { type: 'setup', touch_id: 'declined', detail: r.why }
      } else {
        void log(`helper se-agree ${r.code}`)
        probe = null
        outcome = { type: 'setup', touch_id: 'failed', detail: r.code }
      }
    } catch (e) {
      restoreVault(saved, k)
      throw e
    }
    restoreVault(saved, k)
    return outcome
  }

  /** Put back the vault as saved (dropping unsaved protector changes), unlocked with `k` like the one it replaces. */
  function restoreVault(saved: VaultFile, k: Buffer): void {
    const next = new Vault(saved, { now })
    next.unlock(k)
    vault?.lock()
    vault = next
  }

  /** `current` → K for protector_enroll / protector_remove / passphrase_change: wrong → bad_passphrase. */
  async function currentKey(current: string): Promise<Buffer> {
    const v = requireVault()
    const cur = Buffer.from(current, 'utf8')
    let k: Buffer | null
    try {
      k = await v.tryPassphrase(cur)
    } finally {
      zero(cur)
    }
    if (k === null) throw badPassphrase()
    adoptKey(k)
    if (key === null) throw new SecretsError('internal', 'key not held after unlock')
    return key
  }

  async function opProtectorEnroll(req: Req<'protector_enroll'>, st: ReqState): Promise<Response> {
    const k = await currentKey(req.current)
    const replacing = requireVault().seProtector() !== null
    const out = await enrolTouchId(k, req, st)
    // A replaced Secure Enclave key still unwraps K from every backup written while it was enrolled.
    if (out.touch_id === 'enrolled' && replacing) await purgeBackups(p.backups)
    await record(st, 'protector_enroll', 'prompt', { detail: `touch_id ${out.touch_id}` })
    return out
  }

  async function opProtectorRemove(req: Req<'protector_remove'>, st: ReqState): Promise<Response> {
    await currentKey(req.current)
    const v = requireVault()
    const removed = v.removeSecureEnclaveProtector()
    if (removed) {
      await persist(v)
      await purgeBackups(p.backups)
    }
    await record(st, 'protector_remove', 'prompt', { detail: removed ? 'removed' : 'none' })
    return { type: 'ok' }
  }

  async function opPassphraseChange(req: Req<'passphrase_change'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    checkNewPassphrase(req.next, 'new passphrase')
    const k = await currentKey(req.current)
    const next = Buffer.from(req.next, 'utf8')
    try {
      await v.changePassphrase(k, next, scryptParams)
    } finally {
      zero(next)
    }
    await persist(v)
    await purgeBackups(p.backups)
    await record(st, 'passphrase_change', 'prompt')
    return { type: 'ok' }
  }

  function opList(st: ReqState): Response {
    const file = requireVault().file
    const sctx = sctxOf(st)
    const projects = [...file.projects].sort((a, b) => compareProjectNames(a.name, b.name)).map(x => projectSummary(x, sctx))
    return { type: 'list', projects, resolved: resolvedView(file.projects, sctx) }
  }

  async function opDescribeDir(req: Req<'describe_dir'>, st: ReqState): Promise<Extract<Response, { type: 'dir' }>> {
    const file = requireVault().file
    void st
    if (typeof req.dir !== 'string' || !req.dir.startsWith('/')) {
      throw new SecretsError('invalid_request', `describe_dir needs an absolute directory (got ${JSON.stringify(req.dir)})`)
    }
    const missing = (): SecretsError => new SecretsError('not_found', `no directory ${displayPath(req.dir)}`)
    let dir: string
    try {
      dir = await fs.realpath(req.dir)
      if (!(await fs.stat(dir)).isDirectory()) throw missing()
    } catch (e) {
      if (e instanceof SecretsError) throw e
      throw missing()
    }
    const repo = await detectRepo(dir).catch(() => null)
    await projectDirectories.remember(repo)
    const names = file.projects.map(x => x.name)
    const scope = projectRuleFor({ cwd: dir, repo })
    const suggestion = { name: deriveProjectName(scope, names), scope }
    return { type: 'dir', dir, repo, suggestion, resolved: resolvedView(file.projects, { cwd: dir, repo }) }
  }

  async function opProjectDirectory(req: Req<'project_directory'>, st: ReqState): Promise<Response> {
    const project = selectProject(requireVault().file.projects, sctxOf(st), req.project)
    return { type: 'project_directory', directory: await projectDirectories.directory(project.scopes, st.caller?.repo ?? null) }
  }

  async function opInstallAgentSkill(req: Req<'install_agent_skill'>, st: ReqState): Promise<Response> {
    const requireSession = (): void => {
      checkClient(st)
      if (activeWindowSession(st) === null) throw new SecretsError('denied', 'Unlock Locket to install the agent skill.')
    }
    requireSession()
    const project = selectProject(requireVault().file.projects, sctxOf(st), req.project)
    st.project = project.name
    const selected = await opDescribeDir({ ...req, type: 'describe_dir' }, st)
    const ctx = { cwd: selected.dir, repo: selected.repo }
    if (!project.scopes.some(s => matchesScope(s, ctx) || s.identity === selected.suggestion?.scope.identity)) {
      throw new SecretsError('invalid_scope', `Choose the folder for ${project.name} or one of its worktrees.`)
    }
    requireSession()
    const result = await installAgentSkill(selected.repo?.root ?? selected.dir)
    st.windowEditSession = true
    await record(st, req.type, 'grant')
    return { type: 'skill_installed', ...result }
  }

  function runResponse(project: Project, env: string, environment: Environment, values: { name: string; kind: 'value'; value: string }[], missing: MissingEntry[], outcome: 'prompt' | 'grant' | 'token' | 'none', st: ReqState): Extract<Response, { type: 'run' }> {
    return {
      type: 'run', project: label(project), env, environment: { ...environment }, values, missing, outcome, agent: st.agent,
    }
  }

  function environmentOf(project: Project, env: string): Environment {
    const e = project.environments.find(x => x.name === env)
    if (e === undefined) throw new SecretsError('internal', `environment ${env} vanished`)
    return e
  }

  async function opRun(req: Req<'run'>, st: ReqState): Promise<Response> {
    if (req.token !== undefined) return opRunToken(req, st)
    const v = requireVault()
    const file = v.file
    const sctx = sctxOf(st)
    const project = selectProject(file.projects, sctx, req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.env, { command: req.caller.command, projectFlag: flag })
    st.env = env
    const environment = environmentOf(project, env)
    const res = resolveRun(project, env, req.only !== undefined ? { only: req.only, projectFlag: flag } : { projectFlag: flag })
    st.names = res.chosen.map(e => e.name)
    if (req.strict === true && res.missing.length > 0) {
      await record(st, 'run', 'missing', { detail: `missing: ${res.missing.map(m => m.name).join(', ')}` })
      throw missingError(project, env, res.missing, flag)
    }
    refuseDeniedRun(project, env, environment, res.chosen, flag)
    if (res.chosen.length === 0) {
      await record(st, 'run', 'none')
      return runResponse(project, env, environment, [], res.missing, 'none', st)
    }
    const ids = res.chosen.map(e => e.id)
    const covered = st.eligible ? grants.coveringRun(project.id, env, ids, st.identity, now()) : null
    const command = shellJoin(req.caller.command)
    const program = truncateReason(path.basename(req.caller.command[0] ?? '')) || 'this command'
    const authz = await authorize(req, st, {
      reason: 'run', project: label(project), env, names: st.names, missing: res.missing, grantKind: 'run', covered,
      title: `Allow ${program} to use ${plural(st.names.length)}?`,
      reason120: buildReason({ op: 'run', project: project.name, env, count: st.names.length, command }),
    })
    await st.recheckRecipient?.()
    checkClient(st)
    const values = decryptAll(v, project.id, res.chosen)
    const grant = maybeGrant(st, authz, 'run', project.id, env, req.only !== undefined ? res.chosen.map(e => ({ id: e.id, name: e.name })) : 'all')
    await record(st, 'run', authz.outcome, grantExtra(authz, grant))
    const out = runResponse(project, env, environment, values, res.missing, authz.outcome, st)
    if (grant !== undefined) out.grant = grantView(grant, label(project))
    return out
  }

  /** §9.5 "Using", in order: format, lookup, the run's own validation, identity, session, coverage. Never a prompt. */
  async function opRunToken(req: Req<'run'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const file = v.file
    const sctx = sctxOf(st)
    const t = now()
    const command = shellJoin(req.caller.command)
    const nameOf = (projectId: string): string | null => file.projects.find(x => x.id === projectId)?.name ?? null
    const refName = (ref: ProjectRef): string | null => ('name' in ref ? ref.name : nameOf(ref.id))
    /** ` --project NAME` unless the project is what cwd resolves to and the request did not name it. */
    const flagFor = (projectId: string | null, projectName: string | null): string => {
      if (projectName === null) return ''
      if (req.project !== undefined) return projectFlag(projectName)
      const r = resolveProject(file.projects, sctx)
      return r.kind === 'project' && r.project.id === projectId ? '' : projectFlag(projectName)
    }
    const early = (rec: AgentToken | null): TokenHintContext => {
      const projectName = req.project !== undefined ? refName(req.project) : rec !== null ? nameOf(rec.projectId) : null
      return {
        env: req.env ?? rec?.env ?? null,
        names: req.only ?? rec?.names ?? null,
        projectFlag: req.project !== undefined ? (projectName !== null ? projectFlag(projectName) : '') : flagFor(rec?.projectId ?? null, projectName),
        command,
      }
    }
    const tokenRecord = liveToken(tokens, req.token, t, early)                       // steps 1-2
    st.tokenId = tokenRecord.id
    const project = findProject(file.projects, req.project ?? { id: tokenRecord.projectId })   // step 3
    st.project = project.name
    const flag = flagFor(project.id, project.name)
    const env = selectEnvironment(project, req.env ?? tokenRecord.env, { command: req.caller.command, projectFlag: flag })
    st.env = env
    const environment = environmentOf(project, env)
    const names = req.only ?? tokenRecord.names
    const res = resolveRun(project, env, { only: names, projectFlag: flag })
    st.names = res.chosen.map(e => e.name)
    // The hints name what this run needs: its --only, else the token's names (in their order).
    const ctx: TokenHintContext = { env, names, projectFlag: flag, command }
    if (req.strict === true && res.missing.length > 0) {
      await record(st, 'run', 'missing', { detail: `missing: ${res.missing.map(m => m.name).join(', ')}` })
      throw missingError(project, env, res.missing, flag)
    }
    refuseDeniedRun(project, env, environment, res.chosen, flag)
    checkTokenSession(st.identity, tokenRecord, exitWatchRunning(), ctx)          // steps 4-5
    checkTokenCoverage(tokenRecord, { projectId: project.id, projectName: project.name, env, entries: res.chosen },
      nameOf(tokenRecord.projectId) ?? tokenRecord.projectId, ctx)                   // step 6
    const tokenOut = { id: tokenRecord.id, expires_at: tokenRecord.expires_at }
    if (res.chosen.length === 0) {
      await record(st, 'run', 'none')
      const out = runResponse(project, env, environment, [], res.missing, 'none', st)
      out.token = tokenOut
      return out
    }
    await st.recheckRecipient?.()
    checkClient(st)
    if (!v.isUnlocked) throw new SecretsError('internal', 'a live token without the vault key')
    const values = decryptAll(v, project.id, res.chosen)
    await record(st, 'run', 'token')
    const out = runResponse(project, env, environment, values, res.missing, 'token', st)
    out.token = tokenOut
    return out
  }

  async function opGet(req: Req<'get'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const file = v.file
    const project = selectProject(file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const purposeFlag = req.purpose === 'copy' ? '--copy' : '--reveal'
    const env = selectEnvironment(project, req.env, {
      onceHint: e => `locket get ${shellJoin([req.name])} --env ${e}${flag} ${purposeFlag}`, projectFlag: flag,
    })
    st.env = env
    st.names = [req.name]
    const entry = project.entries.find(e => e.env === env && e.name === req.name)
    if (entry === undefined) throw entryNotFound(project, env, req.name, flag)
    const clipboard = req.deliver === 'clipboard'
    if (clipboard && req.purpose !== 'copy') {
      throw new SecretsError('invalid_request', "deliver 'clipboard' is only for purpose copy")
    }
    if (clipboard && req.caller.gui !== true) {
      throw new SecretsError('no_gui', "the clipboard is this Mac's: get --copy is not available over SSH")
    }
    const authz = await authorize(req, st, {
      reason: 'reveal', project: label(project), env, names: [entry.name], missing: [], grantKind: null, covered: null,
      title: `${req.purpose === 'copy' ? 'Copy' : 'Reveal'} ${entry.name}`,
      reason120: buildReason({ op: 'get', project: project.name, env, count: 1, name: entry.name, purpose: req.purpose }),
    })
    await st.recheckRecipient?.()
    checkClient(st)
    const value = v.decrypt(project.id, entry)
    try {
      if (clipboard) {
        const seconds = currentSettings().clipboard_clear_seconds
        await copier(value, seconds)
        await record(st, 'get', authz.outcome, { detail: 'copy (agent clipboard)' })
        return { type: 'copied', project: label(project), env, name: entry.name, clearsInSeconds: seconds }
      }
      const out: Response = { type: 'value', project: label(project), env, name: entry.name, kind: 'value', value: value.toString('base64') }
      await record(st, 'get', authz.outcome, { detail: req.purpose })
      return out
    } finally {
      zero(value)
    }
  }

  async function opExport(req: Req<'export'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const project = selectProject(v.file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.env, { onceHint: e => `locket export --env ${e}${flag} --i-know`, projectFlag: flag })
    st.env = env
    const chosen = project.entries.filter(e => e.env === env).sort(byName)
    st.names = chosen.map(e => e.name)
    if (chosen.length === 0) {
      await record(st, 'export', 'none')
      return { type: 'export', project: label(project), env, entries: [] }
    }
    await authorize(req, st, {
      reason: 'reveal', project: label(project), env, names: st.names, missing: [], grantKind: null, covered: null,
      title: `Export ${plural(chosen.length)}`,
      reason120: buildReason({ op: 'export', project: project.name, env, count: chosen.length }),
    })
    await st.recheckRecipient?.()
    checkClient(st)
    const entries = decryptAll(v, project.id, chosen)
    await record(st, 'export', 'prompt')
    return { type: 'export', project: label(project), env, entries }
  }

  async function opSet(req: Req<'set'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const file = v.file
    if (!isValidEntryName(req.name)) throw invalidNames([req.name])
    if (req.replace !== true) refuseDeniedNames([req.name])   // add creates it; edit needs it to exist already
    st.names = [req.name]
    const value = Buffer.from(req.value, 'base64')
    try {
      if (value.length > MAX_VALUE_BYTES) {
        throw new SecretsError('invalid_request', `value for ${req.name} is larger than ${MAX_VALUE_BYTES} bytes`)
      }
      const t = writeTarget(req, st, file)
      st.project = t.name
      const verb = req.replace === true ? 'edit' : 'add'
      const { env, create: createEnv } = writeEnv(t, req.env, req.create?.env, e => `locket ${verb} ${shellJoin([req.name])} --env ${e}${t.flag}`)
      st.env = env
      const existing = t.project !== null && !createEnv ? t.project.entries.find(e => e.env === env && e.name === req.name) : undefined
      if (req.replace !== true && existing !== undefined) {
        throw new SecretsError('exists', `${req.name} already has a ${env} entry in ${t.name}`, [`locket edit ${shellJoin([req.name])} --env ${env}${t.flag}`])
      }
      if (req.replace === true && existing === undefined) {
        const base = t.project !== null ? entryNotFound(t.project, env, req.name, t.flag).message : `no entry named ${req.name} in ${t.name}`
        throw new SecretsError('not_found', base, [`locket add ${shellJoin([req.name])} --env ${env}${t.flag}`])
      }
      const creating = t.create !== null || createEnv
      const covered = !creating && st.eligible && t.project !== null ? grants.coveringWrite(t.project.id, env, st.identity, now()) : null
      const detail = creationDetail(t, createEnv ? env : null).join('; ')
      const authz = await authorize(req, st, {
        reason: 'write', project: { id: t.project?.id ?? null, name: t.name }, env, names: [req.name], missing: [],
        grantKind: 'write', covered, title: `${req.replace === true ? 'Edit' : 'Add'} ${req.name}`,
        reason120: buildReason({ op: 'set', project: t.name, env, count: 1 }),
        ...(detail !== '' ? { detail } : {}),
      })
      checkClient(st)
      const project = materialize(v, t, env, createEnv)
      const setOpts: { replace: boolean; kind?: 'value'; notes?: string } = { replace: req.replace === true }
      if (req.kind !== undefined) setOpts.kind = req.kind
      if (req.notes !== undefined) setOpts.notes = req.notes
      v.setEntry(project.id, env, req.name, value, setOpts)
      await persist(v)
      const grant = maybeGrant(st, authz, 'write', project.id, env, 'all')
      await record(st, 'set', authz.outcome, { ...grantExtra(authz, grant), ...(detail !== '' ? { detail } : {}) })
      const out: Extract<Response, { type: 'project' }> = {
        type: 'project', project: summaryOf(v, project.id, st), created: { project: t.create !== null, env: createEnv },
      }
      if (grant !== undefined) out.grant = grantView(grant, label(project))
      return out
    } finally {
      zero(value)
    }
  }

  async function opImport(req: Req<'import'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const file = v.file
    const invalid = [...new Set(req.entries.filter(e => !isValidEntryName(e.name)).map(e => e.name))]
    if (invalid.length > 0) throw invalidNames(invalid)
    if (req.entries.length === 0) throw new SecretsError('invalid_request', 'nothing to import')
    const byNameMap = new Map<string, string>()
    for (const e of req.entries) byNameMap.set(e.name, e.value)   // a repeated name keeps its last value
    const plan: { name: string; value: Buffer }[] = []
    try {
      for (const [name, b64] of byNameMap) {
        const value = Buffer.from(b64, 'base64')
        plan.push({ name, value })
        if (value.length > MAX_VALUE_BYTES) throw new SecretsError('invalid_request', `value for ${name} is larger than ${MAX_VALUE_BYTES} bytes`)
      }
      st.names = plan.map(x => x.name)
      const t = writeTarget(req, st, file)
      st.project = t.name
      const { env, create: createEnv } = writeEnv(t, req.env, req.create?.env, e => `locket import FILE --env ${e}${t.flag}`)
      st.env = env
      const there = new Set(t.project !== null && !createEnv ? t.project.entries.filter(e => e.env === env).map(e => e.name) : [])
      refuseDeniedNames(plan.filter(x => !there.has(x.name)).map(x => x.name), ' (nothing was imported)')
      const creating = t.create !== null || createEnv
      const covered = !creating && st.eligible && t.project !== null ? grants.coveringWrite(t.project.id, env, st.identity, now()) : null
      const detail = creationDetail(t, createEnv ? env : null).join('; ')
      const authz = await authorize(req, st, {
        reason: 'write', project: { id: t.project?.id ?? null, name: t.name }, env, names: st.names, missing: [],
        grantKind: 'write', covered, title: `Import ${plural(plan.length)}`,
        reason120: buildReason({ op: 'import', project: t.name, env, count: plan.length }),
        ...(detail !== '' ? { detail } : {}),
      })
      checkClient(st)
      const project = materialize(v, t, env, createEnv)
      const created: string[] = []
      const updated: string[] = []
      for (const item of plan) {
        const exists = v.entry(project.id, env, item.name) !== undefined
        v.setEntry(project.id, env, item.name, item.value, { replace: exists })
        ;(exists ? updated : created).push(item.name)
      }
      await persist(v)
      const grant = maybeGrant(st, authz, 'write', project.id, env, 'all')
      await record(st, 'import', authz.outcome, { ...grantExtra(authz, grant), ...(detail !== '' ? { detail } : {}) })
      const out: Extract<Response, { type: 'project' }> = {
        type: 'project', project: summaryOf(v, project.id, st), created: { project: t.create !== null, env: createEnv },
        imported: { created, updated },
      }
      if (grant !== undefined) out.grant = grantView(grant, label(project))
      return out
    } finally {
      for (const item of plan) zero(item.value)
    }
  }

  /** The common shape of update_entry / remove / rename: P, env (§6), a write grant may cover and be created. */
  async function entryWrite(
    req: Req<'update_entry'> | Req<'remove'> | Req<'rename'>, st: ReqState, project: Project, env: string, names: string[],
    title: string, detail: string | undefined, mutate: (v: Vault) => void,
  ): Promise<Response> {
    const v = requireVault()
    const covered = st.eligible ? grants.coveringWrite(project.id, env, st.identity, now()) : null
    const authz = await authorize(req, st, {
      reason: 'write', project: label(project), env, names, missing: [], grantKind: 'write', covered, title,
      reason120: buildReason({ op: req.type, project: project.name, env, count: names.length }),
      ...(detail !== undefined ? { detail } : {}),
    })
    checkClient(st)
    mutate(v)
    await persist(v)
    const grant = maybeGrant(st, authz, 'write', project.id, env, 'all')
    await record(st, req.type, authz.outcome, grantExtra(authz, grant))
    const out: Extract<Response, { type: 'project' }> = { type: 'project', project: summaryOf(v, project.id, st) }
    if (grant !== undefined) out.grant = grantView(grant, label(project))
    return out
  }

  async function opUpdateEntry(req: Req<'update_entry'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = selectProject(file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.env, { projectFlag: flag })
    st.env = env
    st.names = [req.name]
    const entry = project.entries.find(e => e.env === env && e.name === req.name)
    if (entry === undefined) throw entryNotFound(project, env, req.name, flag)
    const parts: string[] = []
    const toName = req.toName ?? req.name
    const toEnv = req.toEnv === undefined ? env : selectEnvironment(project, req.toEnv, { projectFlag: flag })
    if (!isValidEntryName(toName)) throw invalidNames([toName])
    if (toName !== req.name || toEnv !== env) refuseDeniedNames([toName])   // an edit in place keeps working
    if (project.entries.some(e => e !== entry && e.env === toEnv && e.name === toName)) {
      throw new SecretsError('exists', `${toName} already has a ${toEnv} entry in ${project.name}`)
    }
    if (toName !== req.name) parts.push(`renames it to ${toName}`)
    if (toEnv !== env) parts.push(`moves it to ${toEnv}`)
    if (req.value !== undefined) parts.push('changes its value')
    if (req.kind !== undefined) parts.push(`makes it a ${req.kind} entry`)
    if (req.notes !== undefined) parts.push(req.notes === null ? 'clears its notes' : 'changes its notes')
    if (parts.length === 0) throw new SecretsError('invalid_request', `nothing to change for ${req.name}: give a name, environment, value, kind or notes`)
    const patch: Parameters<Vault['updateEntry']>[3] = { toName, toEnv }
    if (req.kind !== undefined) patch.kind = req.kind
    if (req.notes !== undefined) patch.notes = req.notes
    if (req.value !== undefined) patch.value = Buffer.from(req.value, 'base64')
    try {
      if (patch.value !== undefined && patch.value.length > MAX_VALUE_BYTES) {
        throw new SecretsError('invalid_request', `value for ${req.name} is larger than ${MAX_VALUE_BYTES} bytes`)
      }
      st.names = toName === req.name ? [req.name] : [req.name, toName]
      const detail = `${req.name}: ${parts.join(', ')}`
      const mutate = (v: Vault): void => { v.updateEntry(project.id, env, req.name, patch) }
      // A source-environment write grant cannot authorize a write into another environment.
      if (toEnv !== env) {
        const v = await adminWrite(req, st, { project: label(project), env, names: st.names, detail, title: `Edit ${req.name}` }, mutate)
        return { type: 'project', project: summaryOf(v, project.id, st) }
      }
      return await entryWrite(req, st, project, env, st.names, `Edit ${req.name}`, detail, mutate)
    } finally {
      if (patch.value !== undefined) zero(patch.value)
    }
  }

  async function opRemove(req: Req<'remove'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = selectProject(file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.env, { onceHint: e => `locket rm ${shellJoin([req.name])} --env ${e}${flag}`, projectFlag: flag })
    st.env = env
    st.names = [req.name]
    if (!project.entries.some(e => e.env === env && e.name === req.name)) throw entryNotFound(project, env, req.name, flag)
    return entryWrite(req, st, project, env, [req.name], `Remove ${req.name}`, undefined,
      v => { v.removeEntry(project.id, env, req.name) })
  }

  async function opRename(req: Req<'rename'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = selectProject(file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.env, {
      onceHint: e => `locket mv ${shellJoin([req.from])} ${shellJoin([req.to])} --env ${e}${flag}`, projectFlag: flag,
    })
    st.env = env
    st.names = req.from === req.to ? [req.from] : [req.from, req.to]
    if (!isValidEntryName(req.to)) throw invalidNames([req.to])
    refuseDeniedNames([req.to])
    if (!project.entries.some(e => e.env === env && e.name === req.from)) throw entryNotFound(project, env, req.from, flag)
    if (project.entries.some(e => e.env === env && e.name === req.to)) {
      throw new SecretsError('exists', `${req.to} already has a ${env} entry in ${project.name}`, [`locket ls${flag}`])
    }
    return entryWrite(req, st, project, env, st.names, `Rename ${req.from} to ${req.to}`, undefined,
      v => { v.renameEntry(project.id, env, req.from, req.to) })
  }

  /** An admin op (§9.1: never covered, no grant): validate, then fresh approval, mutate, save, audit. */
  async function adminWrite(
    req: AuthedRequest, st: ReqState, need: Omit<Need, 'reason' | 'grantKind' | 'covered' | 'missing' | 'reason120'> & { reason120?: string },
    mutate: (v: Vault) => void, audit: { detail?: string } = {},
  ): Promise<Vault> {
    const v = requireVault()
    await authorize(req, st, {
      reason: 'admin', grantKind: null, covered: null, missing: [], ...need,
      reason120: need.reason120 ?? buildReason({ op: req.type, project: need.project?.name ?? null, env: need.env, count: need.names.length }),
    })
    checkClient(st)
    mutate(v)
    await persist(v)
    const detail = audit.detail ?? need.detail
    await record(st, req.type, 'prompt', detail !== undefined ? { detail } : {})
    return v
  }

  async function opCopyValue(req: Req<'copy_value'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const source = selectProject(file.projects, sctxOf(st), req.project)
    st.project = source.name
    const flag = req.project !== undefined ? projectFlag(source.name) : ''
    const target = req.toProject !== undefined ? findProject(file.projects, req.toProject) : source
    const toFlag = req.toProject !== undefined ? ` --to-project ${shellJoin([target.name])}` : ''
    st.names = [req.name]
    const from = selectEnvironment(source, req.from, { projectFlag: flag })
    st.env = from
    if (!source.entries.some(e => e.env === from && e.name === req.name)) throw entryNotFound(source, from, req.name, flag)
    const to = selectEnvironment(target, req.to, { projectFlag: projectFlag(target.name) })
    if (target.id === source.id && from === to) {
      throw new SecretsError('invalid_request', `cannot copy ${req.name} from ${where(source.name, from)} to itself`)
    }
    if (target.entries.some(e => e.env === to && e.name === req.name) && req.replace !== true) {
      throw new SecretsError(
        'exists',
        `${req.name} already has a ${to} entry in ${target.name}`,
        [`locket cp ${shellJoin([req.name])} --from ${from} --to ${to}${flag}${toFlag} --replace`],
      )
    }
    if (!target.entries.some(e => e.env === to && e.name === req.name)) refuseDeniedNames([req.name])
    const detail = `copies ${req.name} from ${where(source.name, from)} to ${where(target.name, to)}`
    const v = await adminWrite(req, st, {
      project: label(source), env: from, names: [req.name], detail, title: `Change ${target.name}`,
      reason120: buildReason({ op: 'copy_value', project: target.name, env: to, count: 1 }),
    }, vv => { vv.copyEntry({ projectId: source.id, env: from, name: req.name }, { projectId: target.id, env: to }, { replace: req.replace === true }) })
    return { type: 'project', project: summaryOf(v, target.id, st) }
  }

  async function opProjectAdd(req: Req<'project_add'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const sctx = sctxOf(st)
    if (!isValidProjectName(req.name)) throw invalidProjectName(req.name)
    st.project = req.name
    const clash = file.projects.find(x => sameProjectName(x.name, req.name))
    if (clash !== undefined) throw new SecretsError('exists', `project ${clash.name} already exists`, ['locket project ls'])
    const scopes = checkNewScopes(req.scopes ?? [projectRuleFor(sctx)], file, sctx)
    const detail = `creates project ${req.name} (${scopes.map(ruleText).join(', ')})`
    let createdId = ''
    const v = await adminWrite(req, st, { project: { id: null, name: req.name }, env: null, names: [], detail, title: `Change ${req.name}` },
      vv => { createdId = vv.addProject(req.name, scopes).id })
    return { type: 'project', project: summaryOf(v, createdId, st) }
  }

  async function opProjectRename(req: Req<'project_rename'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = findProject(file.projects, req.project)
    st.project = project.name
    if (!isValidProjectName(req.to)) throw invalidProjectName(req.to)
    if (req.to === project.name) throw new SecretsError('invalid_request', `${project.name} is already called ${req.to}`)
    const clash = file.projects.find(x => x.id !== project.id && sameProjectName(x.name, req.to))
    if (clash !== undefined) throw new SecretsError('exists', `project ${clash.name} already exists`, ['locket project ls'])
    const v = await adminWrite(req, st, {
      project: label(project), env: null, names: [], detail: `renames ${project.name} to ${req.to}`, title: `Change ${project.name}`,
    }, vv => { vv.renameProject(project.id, req.to) })
    return { type: 'project', project: summaryOf(v, project.id, st) }
  }

  async function opProjectRemove(req: Req<'project_remove'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = findProject(file.projects, req.project)
    st.project = project.name
    const n = project.entries.length
    st.names = [...new Set(project.entries.map(e => e.name))].sort()
    if (n > 0 && req.deleteEntries !== true) {
      throw new SecretsError('invalid_request', `${project.name} still has ${entriesText(n)}`,
        [`locket project rm ${shellJoin([project.name])} --yes  # deletes them too`])
    }
    await adminWrite(req, st, {
      project: label(project), env: null, names: st.names, detail: `removes project ${project.name} and its ${entriesText(n)}`,
      title: `Change ${project.name}`,
    }, vv => { vv.removeProject(project.id, { deleteEntries: req.deleteEntries === true }) })
    revokeFor(x => x.projectId === project.id)
    return { type: 'ok' }
  }

  /** Grants and tokens of a removed or renamed scope end (`scope_removed`). */
  function revokeFor(pred: (x: { projectId: string; env: string }) => boolean): void {
    const n = grants.revokeWhere(g => pred(g)) + tokens.revokeWhere(t => pred(t), 'scope_removed', now())
    if (n > 0) {
      syncRootWatches()
      rearmExpiry()
    }
  }

  async function opEnvAdd(req: Req<'env_add'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const file = v.file
    if (!isValidEnvName(req.name)) throw invalidEnvName(req.name)
    const t = writeTarget(req, st, file)
    st.project = t.name
    st.env = req.name
    if (t.holder.environments.some(e => e.name === req.name)) {
      throw new SecretsError('exists', `environment ${req.name} already exists in ${t.name}`, [`locket env ls${t.flag}`])
    }
    const injectAs = req.inject_as !== undefined && req.inject_as !== '' ? req.inject_as : undefined
    if (injectAs !== undefined) checkInjectAs(injectAs)
    const detail = [...creationDetail(t, null), `adds environment ${req.name} to ${t.name}${injectAs !== undefined ? ` (${injectAs}=${req.name})` : ''}`].join('; ')
    await authorize(req, st, {
      reason: 'admin', project: { id: t.project?.id ?? null, name: t.name }, env: req.name, names: [], missing: [], grantKind: null,
      covered: null, detail, title: `Change ${t.name}`, reason120: buildReason({ op: 'env_add', project: t.name, env: null, count: 0 }),
    })
    checkClient(st)
    let project = t.project
    if (t.create !== null) project = v.addProject(t.create.name, t.create.scopes)
    if (project === null) throw new SecretsError('internal', 'no project to write')
    v.addEnvironment(project.id, injectAs !== undefined ? { name: req.name, inject_as: injectAs } : { name: req.name })
    await persist(v)
    await record(st, 'env_add', 'prompt', { detail })
    return { type: 'project', project: summaryOf(v, project.id, st), created: { project: t.create !== null, env: true } }
  }

  async function opEnvUpdate(req: Req<'env_update'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = selectProject(file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.name, { projectFlag: flag })
    st.env = env
    if (req.inject_as !== null) checkInjectAs(req.inject_as)
    const detail = req.inject_as === null
      ? `removes the inject_as of ${env} in ${project.name}`
      : `sets the inject_as of ${env} in ${project.name} to ${req.inject_as}`
    const v = await adminWrite(req, st, { project: label(project), env, names: [], detail, title: `Change ${project.name}` },
      vv => { vv.updateEnvironment(project.id, env, req.inject_as) })
    return { type: 'project', project: summaryOf(v, project.id, st) }
  }

  async function opEnvRemove(req: Req<'env_remove'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = selectProject(file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.name, { projectFlag: flag })
    st.env = env
    const doomed = project.entries.filter(e => e.env === env)
    st.names = doomed.map(e => e.name).sort()
    if (doomed.length > 0 && req.deleteEntries !== true) {
      throw new SecretsError('invalid_request', `${env} still has ${entriesText(doomed.length)} in ${project.name}`,
        [`locket env rm ${env}${flag} --yes  # deletes them too`])
    }
    const detail = `removes environment ${env} from ${project.name}${doomed.length > 0 ? ` and its ${entriesText(doomed.length)}` : ''}`
    const v = await adminWrite(req, st, { project: label(project), env, names: st.names, detail, title: `Change ${project.name}` },
      vv => { vv.removeEnvironment(project.id, env, { deleteEntries: req.deleteEntries === true }) })
    revokeFor(x => x.projectId === project.id && x.env === env)
    return { type: 'project', project: summaryOf(v, project.id, st) }
  }

  async function opEnvRename(req: Req<'env_rename'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const project = selectProject(v.file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const from = selectEnvironment(project, req.from, { projectFlag: flag })
    st.env = from
    if (!isValidEnvName(req.to)) throw invalidEnvName(req.to)
    if (req.to === from) throw new SecretsError('invalid_request', `environment ${from} is already called ${req.to}`)
    if (project.environments.some(e => e.name === req.to)) {
      throw new SecretsError('exists', `environment ${req.to} already exists in ${project.name}`, [`locket env ls${flag}`])
    }
    st.names = project.entries.filter(e => e.env === from).map(e => e.name).sort()
    await authorize(req, st, {
      reason: 'admin', project: label(project), env: from, names: st.names, missing: [], grantKind: null, covered: null,
      detail: `renames ${from} to ${req.to} in ${project.name}`, title: `Change ${project.name}`,
      reason120: buildReason({ op: 'env_rename', project: project.name, env: from, count: st.names.length }),
    })
    checkClient(st)
    try {
      v.renameEnvironment(project.id, from, req.to)
      await persist(v)
    } finally {
      // Whatever the save did: a grant or token never outlives the name it was made for.
      revokeFor(x => x.projectId === project.id && x.env === from)
    }
    await record(st, 'env_rename', 'prompt', { detail: `${from}→${req.to}` })
    return { type: 'project', project: summaryOf(v, project.id, st) }
  }

  async function opEnvDefault(req: Req<'env_default'>, st: ReqState): Promise<Response> {
    const file = requireVault().file
    const project = selectProject(file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = req.env === null ? null : selectEnvironment(project, req.env, { projectFlag: flag })
    st.env = env
    const detail = env === null ? `clears the default of ${project.name}` : `sets the default of ${project.name} to ${env}`
    const v = await adminWrite(req, st, { project: label(project), env, names: [], detail, title: `Change ${project.name}` },
      vv => { vv.setDefault(project.id, env) })
    return { type: 'project', project: summaryOf(v, project.id, st) }
  }

  async function opSettingsUpdate(req: Req<'settings_update'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const cur = v.settings()
    const patch: Partial<Settings> = {}
    for (const [k, val] of Object.entries(req.settings) as [keyof Settings, unknown][]) {
      if (val !== undefined) (patch as Record<string, unknown>)[k] = val
    }
    const keys = Object.keys(patch) as (keyof Settings)[]
    if (keys.length === 0) throw new SecretsError('invalid_request', 'no settings to change')
    const agentsChange = patch.agent_executables !== undefined && !sameList(patch.agent_executables, cur.agent_executables)
    const markersChange = patch.agent_env_markers !== undefined && !sameList(patch.agent_env_markers, cur.agent_env_markers)
    if ((agentsChange || markersChange) && !st.eligible) {
      throw new SecretsError('invalid_request', 'the agent lists can be changed only by a verified process with no AI agent in its chain')
    }
    const parts: string[] = []
    for (const k of keys) {
      if (k === 'agent_executables' || k === 'agent_env_markers') continue
      parts.push(`${k}=${String(patch[k])}`)
    }
    if (agentsChange) parts.push(`agents: ${listDiff(cur.agent_executables, patch.agent_executables!)}`)
    if (markersChange) parts.push(`agent markers: ${listDiff(cur.agent_env_markers, patch.agent_env_markers!)}`)
    const detail = `settings: ${parts.length > 0 ? parts.join(', ') : 'no change'}`
    await adminWrite(req, st, { project: null, env: null, names: [], detail, title: 'Change locket settings' },
      vv => {
        // review-v2 F2: the approval verified the file; the agent-list rule is decided with the verified lists.
        if ((agentsChange || markersChange) && !stillEligible(st)) {
          throw new SecretsError('invalid_request', 'the agent lists can be changed only by a verified process with no AI agent in its chain')
        }
        vv.updateSettings(patch)
      })
    rearmIdle()
    return await statusResponse(null, false)
  }

  /** §9.5 "Issuing", in order. Never a passphrase: the token panel, or an error. */
  async function opTokenRequest(req: Req<'token_request'>, st: ReqState): Promise<Response> {
    const v = requireVault()
    const project = selectProject(v.file.projects, sctxOf(st), req.project)
    st.project = project.name
    const flag = req.project !== undefined ? projectFlag(project.name) : ''
    const env = selectEnvironment(project, req.env, { projectFlag: flag })        // step 1
    st.env = env
    const parts = validateTokenRequest(req, project, env)
    st.names = [...parts.names]
    const binding = tokenBinding(st.identity, detectionLists())                     // step 2
    if (req.caller.gui !== true) throw tokenNoGui()                                 // step 3
    const protector = v.seProtector()
    if (protector === null) throw tokenNeedsSecureEnclave('this vault has no Secure Enclave key enrolled')
    const why = await panelUnavailable(req.caller)
    if (why !== null || helper === null) throw tokenNeedsSecureEnclave(why ?? noHelperWhy)
    if (st.queuedMs > queuedPanelLimitMs) throw tokenWaitedTooLong()
    const peer = decodeBase64(protector.wrapped.ephemeral_pub)
    if (peer === null) throw tamperedError('se protector has a malformed ephemeral key')
    const det = binding.detection
    const pre = tokenPreselect(parts.duration)
    const rootItem = det.chain.find(c => c.root) ?? { name: binding.root.name, pid: binding.root.pid, agent: det.agent !== null, root: true }
    const panel: TokenPanel = {
      kind: 'token', project: project.name, env, names: [...parts.names], cwd: displayPath(req.caller.cwd),
      chain: det.chain.map(c => ({ ...c })), root: { ...rootItem }, rootPath: binding.root.path, agent: st.agent, label: parts.label,
      durations: [...TOKEN_DURATION_OPTIONS], preselect: pre.preselect, maxMinutes: MAX_TOKEN_MINUTES,
    }
    if (pre.customMinutes !== undefined) panel.customMinutes = pre.customMinutes
    const reasonParts: ReasonParts = { op: 'token_request', project: project.name, env, count: parts.names.length }
    checkClient(st)
    const r = await helper.seAgree({                                                 // step 4
      keyBlob: protector.key_blob, peerPublicKey: peer, reason: buildReason(reasonParts), panel, timeoutS: seAgreeTimeoutS,
      ...(st.signal !== null ? { signal: st.signal } : {}),
    })
    if (st.signal?.aborted === true) {
      if (r.type === 'shared') zero(r.sharedSecret)
      void log('helper se-agree client_gone')
      throw clientGone()
    }
    if (r.type === 'denied') throw new Reply(deniedResponse(r.why, seAgreeTimeoutS), 'denied', r.why)
    if (r.type === 'error') {
      void log(`helper se-agree ${r.code}`)
      // helper.ts refuses a token decision that is not a subset of the panel's names (§12.1): step 5's error.
      if (r.code === 'internal' && r.message.startsWith('malformed panel decision')) throw new SecretsError('internal', 'malformed panel decision')
      probe = null
      throw tokenPanelFailed(r.code)
    }
    let k: Buffer | null                                                             // step 5
    try {
      k = v.tryShared(r.sharedSecret)
    } finally {
      zero(r.sharedSecret)
    }
    if (k === null) {
      void log('helper se-agree wrong_key')
      throw tokenPanelFailed('wrong_key')
    }
    adoptKey(k)
    // review-v2 F3: the approval verified the file. The root must be the one the verified lists give, and the one the
    // panel showed; otherwise nothing is issued (a retry in this agent binds with the verified lists from the start).
    const verifiedLists = currentSettings()
    const again = markersComplete(st, verifiedLists) ? tokenBinding(st.identity, verifiedLists) : null
    if (again === null || !sameRef(again.root, binding.root)) {
      throw new SecretsError(
        'invalid_request',
        `the agent lists in the vault file give this request another session root than the panel showed (${binding.root.name} (${binding.root.pid})${again !== null ? ` → ${again.root.name} (${again.root.pid})` : ''}); no token was issued`,
        [`locket request --env ${shellJoin([env])}${flag} --only ${shellJoin([parts.names.join(',')])}  # again: the panel now shows the verified root`],
      )
    }
    const approved = checkTokenDecision(r.decision, parts.names)
    await st.recheckRecipient?.()
    checkClient(st)                                                                  // step 6
    const t = now()
    const issued = tokens.issue(tokenFields({ projectId: project.id, env, requested: parts, approved, binding, agent: st.agent, now: t }))
    watchRoot(issued.record.root)
    rearmExpiry()
    st.names = [...approved.names]
    st.tokenId = issued.record.id
    await record(st, 'token_request', 'prompt', {
      detail: tokenAuditDetail(parts.names, approved.duration, { agent: st.agent, root: issued.record.root }),
    })
    return { type: 'token', token: issued.token, view: tokenView(issued.record, label(project)) }
  }

  function requireAnyVault(): void {
    if (!vaultExists || vault === null) throw noVault()
  }

  function opGrantsList(): Response {
    requireAnyVault()
    return { type: 'grants', grants: grantViews(), tokens: tokenViews() }
  }

  async function opGrantRevoke(req: Req<'grant_revoke'>, st: ReqState): Promise<Response> {
    requireAnyVault()
    let count: number
    if (req.id === 'all') {
      count = revokeEverything('revoked')
    } else {
      count = grants.revoke(req.id)
      if (count === 0) count = tokens.revoke(req.id, 'revoked', now())
      if (count === 0) throw new SecretsError('not_found', `no grant or token with id ${req.id}`, ['locket grants ls'])
      syncRootWatches()
    }
    syncLockState()
    rearmExpiry()
    await record(st, 'grant_revoke', 'none', { detail: req.id })
    return { type: 'revoked', count }
  }

  async function opLock(st: ReqState): Promise<Response> {
    requireAnyVault()
    const count = revokeEverything('locked')
    dropKey()
    rearmExpiry()
    await record(st, 'lock', 'none', { detail: `${count} revoked` })
    return { type: 'revoked', count }
  }

  async function dispatch(req: Request, st: ReqState): Promise<Response> {
    switch (req.type) {
      case 'window_session': return opWindowSession(req, st)
      case 'window_session_status': return { type: 'window_session', ...windowSessionState(st) }
      case 'window_session_end': return opWindowSessionEnd(st)
      case 'status': return await statusResponse(st, req.whoami === true)
      case 'shutdown': return { type: 'ok' }
      case 'setup': return opSetup(req, st)
      case 'list': return opList(st)
      case 'describe_dir': return opDescribeDir(req, st)
      case 'project_directory': return opProjectDirectory(req, st)
      case 'install_agent_skill': return opInstallAgentSkill(req, st)
      case 'run': return opRun(req, st)
      case 'get': return opGet(req, st)
      case 'export': return opExport(req, st)
      case 'set': return opSet(req, st)
      case 'update_entry': return opUpdateEntry(req, st)
      case 'remove': return opRemove(req, st)
      case 'rename': return opRename(req, st)
      case 'copy_value': return opCopyValue(req, st)
      case 'import': return opImport(req, st)
      case 'project_add': return opProjectAdd(req, st)
      case 'project_rename': return opProjectRename(req, st)
      case 'project_remove': return opProjectRemove(req, st)
      case 'env_add': return opEnvAdd(req, st)
      case 'env_update': return opEnvUpdate(req, st)
      case 'env_remove': return opEnvRemove(req, st)
      case 'env_rename': return opEnvRename(req, st)
      case 'env_default': return opEnvDefault(req, st)
      case 'token_request': return opTokenRequest(req, st)
      case 'grants_list': return opGrantsList()
      case 'grant_revoke': return opGrantRevoke(req, st)
      case 'lock': return opLock(st)
      case 'settings_update': return opSettingsUpdate(req, st)
      case 'passphrase_change': return opPassphraseChange(req, st)
      case 'protector_enroll': return opProtectorEnroll(req, st)
      case 'protector_remove': return opProtectorRemove(req, st)
    }
  }

  // ---- one request, under the mutex ----
  async function handleOne(raw: unknown, parsed: Request | SecretsError, identity: Promise<PeerIdentity | null> | null, markersAsked: readonly string[] | null, signal: AbortSignal | null, queuedMs: number, reidentify: (() => Promise<PeerIdentity | null>) | null): Promise<Response> {
    const rawType = typeof raw === 'object' && raw !== null ? (raw as { type?: unknown }).type : undefined
    const typeName = typeof rawType === 'string' && /^[a-z_]{1,32}$/.test(rawType) ? rawType : 'invalid'
    if (signal?.aborted === true && !(typeof rawType === 'string' && STILL_DONE_WHEN_GONE.has(rawType))) {
      // Its client went away while it waited in the queue: never act on it, never audit it.
      await log(`${typeName} skipped: client gone`)
      return { type: 'error', code: 'agent_unavailable', message: 'the client went away' }
    }
    const st: ReqState = {
      caller: null, sctx: null, identity: null, det: null, eligible: false, agent: null, project: null, env: null,
      names: [], audited: false, signal, queuedMs, markersAsked,
    }
    let type = 'invalid'
    let response: Response
    try {
      if (closedFlag) throw new SecretsError('agent_unavailable', SHUTTING_DOWN_MESSAGE)
      if (parsed instanceof SecretsError) throw parsed
      const req = parsed
      type = req.type
      if ('caller' in req) {
        st.caller = req.caller
        st.sctx = { cwd: req.caller.cwd, repo: req.caller.repo }
      }
      if (identity !== null) {
        const id = await identity
        if (id === null) throw clientGone()   // the peer left before the capture (§8.1)
        st.identity = id
        if (id.verified && id.nativeWindow === true && reidentify !== null) {
          const current = await reidentify()
          if (current === null) throw clientGone()
          const originalPeer = id.chain[0]
          if (!current.verified || current.nativeWindow !== true || !samePeerImage(id, current)) {
            if (originalPeer !== undefined) windowSessions.delete(windowSessionKey(originalPeer))
            if (!current.verified && requireTrustedRecipients && deliversCredentials(req)) throw recipientDenied(current)
            throw new SecretsError('denied', 'The native app process changed while its request was queued.')
          }
          st.identity = current
        }
      }
      if (requireTrustedRecipients && deliversCredentials(req)) {
        const captured = st.identity
        if (!trustedRecipient(req, captured) || reidentify === null) {
          throw recipientDenied(captured)
        }
        st.recheckRecipient = async () => {
          const current = await reidentify()
          if (!trustedRecipient(req, current)) throw recipientDenied(current)
          if (!samePeerImage(captured, current)) {
            throw new SecretsError('denied', 'Locket could not verify the process receiving the credentials.')
          }
          checkClient(st)
        }
        // A window was already reattested after queueing above.
        if (!captured.nativeWindow) await st.recheckRecipient()
        if (recipientProvider !== peerProvider) st.identity = unverifiedIdentity('no_helper')
      }
      syncLockState()
      try {
        await refreshVault()
      } catch (e) {
        // status and shutdown keep working on a tampered or unreadable vault (the key is already dropped).
        if (req.type !== 'status' && req.type !== 'shutdown') throw e
        if (e instanceof SecretsError && e.code === 'tampered') onTampered()
        void log(`${req.type} vault ${e instanceof SecretsError ? e.code : 'error'}`)
      }
      const lists = detectionLists()
      if (st.identity !== null && st.identity.verified) {
        st.det = detectAgent(st.identity as VerifiedIdentity, lists)
        st.agent = agentLabel(st.det)
      }
      // A marker spec in force that the identity was not read with could hide a marked agent: no grant then.
      st.eligible = grantEligible(st.identity, st.det) && markersComplete(st, lists)
      response = await dispatch(req, st)
      if (st.caller !== null) await projectDirectories.remember(st.caller.repo)
    } catch (e) {
      if (st.authorized === true && !(e instanceof SecretsError && e.code === 'tampered')) await revertToDisk()
      if (e instanceof Reply) {
        response = e.response
        if (e.outcome !== null && !st.audited && !NOT_AUDITED.has(type)) {
          await record(st, type, e.outcome, e.detail !== undefined ? { detail: e.detail } : {})
        }
      } else if (e instanceof SecretsError) {
        if (e.code === 'tampered') onTampered()
        response = errorResponse(e)
        if (!st.audited && !NOT_AUDITED.has(type)) {
          await record(st, type, 'error', { detail: e.code })
        }
      } else {
        void log(`internal ${(e as { code?: string; name?: string })?.code ?? (e as { name?: string })?.name ?? 'error'}`)
        response = { type: 'error', code: 'internal', message: 'internal error; see the agent log' }
        if (!st.audited && !NOT_AUDITED.has(type)) await record(st, type, 'error', { detail: 'internal' })
      }
    }
    syncLockState()
    try {
      await syncWatch()
    } catch {
      void log('watch error')   // never fail a request over lock notifications
    }
    rearmExpiry()
    rearmIdle()
    await log(`${type} ${response.type}${response.type === 'error' ? ` ${response.code}` : ''}`)
    if (type === 'shutdown' && response.type === 'ok') {
      setImmediate(() => { opts.onShutdown?.() })
    }
    return response
  }

  /**
   * Validate, start reading the identity (identified types, before the mutex wait), then queue behind the mutex,
   * remembering when it arrived (queuedMs) and its client's signal.
   */
  function submit(raw: unknown, signal: AbortSignal | undefined, conn: unknown, given: PeerIdentity | null | undefined): Promise<Response> {
    const arrived = performance.now()
    let parsed: Request | SecretsError
    try {
      parsed = validateRequest(raw)
    } catch (e) {
      parsed = e instanceof SecretsError ? e : new SecretsError('invalid_request', 'invalid request')
    }
    let identity: Promise<PeerIdentity | null> | null = null
    let markersAsked: readonly string[] | null = null
    let reidentify: (() => Promise<PeerIdentity | null>) | null = null
    if (!(parsed instanceof SecretsError) && isIdentified(parsed) && !closedFlag && signal?.aborted !== true) {
      if (given !== undefined && given !== null) {
        identity = Promise.resolve(structuredClone(given))
        reidentify = async () => structuredClone(given)
      } else {
        markersAsked = [...detectionLists().agent_env_markers]
        identity = startIdentify(parsed, conn, markersAsked)
        const req = parsed
        const markers = markersAsked
        reidentify = () => startIdentify(req, conn, markers)
      }
    }
    return serialized(() => handleOne(raw, parsed, identity, markersAsked, signal ?? null, performance.now() - arrived, reidentify))
  }

  // Read the file once now: the first request's identity is then read with the file's own marker specs too
  // (detectionLists). A file that cannot be read is reported by the first request that needs it.
  await serialized(async () => {
    try { await refreshVault() } catch { /* reported by the request that needs the vault */ }
  })
  rearmIdle()

  return {
    handle(req: Request, ctx: HandleContext = {}): Promise<Response> {
      return submit(req, ctx.signal, ctx.conn, ctx.peer)
    },
    async handleLine(line: string, signal?: AbortSignal, conn?: unknown): Promise<string> {
      let raw: unknown
      try {
        raw = JSON.parse(line)
      } catch {
        await log('invalid error invalid_request')
        const r: Response = { type: 'error', code: 'invalid_request', message: 'invalid request: not valid JSON' }
        return JSON.stringify(r)
      }
      const response = await submit(raw, signal, conn, undefined)
      return JSON.stringify(response)
    },
    close(): Promise<void> {
      return serialized(async () => { closeInner() })
    },
    get grantCount(): number {
      return grants.size
    },
    get tokenCount(): number {
      return tokens.size
    },
    closed,
  }
}

// ---------------------------------------------------------------------------
// Socket server

function listenOn(server: net.Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (e: Error) => { server.removeListener('listening', onListening); reject(e) }
    const onListening = () => { server.removeListener('error', onError); resolve() }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(socketPath)
  })
}

/** True when something answers on the socket (a live agent), false when the path is stale. */
function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise(resolve => {
    const s = net.connect(socketPath)
    let done = false
    const finish = (alive: boolean) => {
      if (done) return
      done = true
      s.destroy()
      resolve(alive)
    }
    s.once('connect', () => finish(true))
    s.once('error', () => finish(false))
    s.setTimeout(2000, () => finish(true))
  })
}

async function readPid(pidFile: string): Promise<number | null> {
  try {
    const n = Number.parseInt((await fs.readFile(pidFile, 'utf8')).trim(), 10)
    return Number.isInteger(n) && n > 0 ? n : null
  } catch {
    return null
  }
}

/** Inode of whatever is at `p`, or null when nothing is. Identifies "our" socket path across unlink/rebind races. */
async function inodeOf(p: string): Promise<number | null> {
  try {
    return (await fs.stat(p)).ino
  } catch {
    return null
  }
}

/** How long close() waits for in-flight responses, then for the server to report closed, before moving on. */
const CLOSE_FLUSH_MS = 2000
const CLOSE_SERVER_MS = 2000

function within(p: Promise<unknown>, ms: number): Promise<void> {
  return Promise.race([
    p.then(() => undefined, () => undefined),
    new Promise<void>(resolve => setTimeout(resolve, ms).unref()),
  ])
}

export async function startAgent(opts: AgentOptions): Promise<AgentHandle> {
  const p = pathsFor(opts.home)
  await ensureHome(opts.home)

  let handle: AgentHandle | null = null
  const core = await createAgentCore({
    ...opts,
    onShutdown: () => {
      opts.onShutdown?.()
      void handle?.close()
    },
  })

  const server = net.createServer()
  const log = (line: string) => {
    void fs.appendFile(p.agentLog, `${new Date((opts.now ?? Date.now)()).toISOString()} ${line}\n`, { mode: 0o600 }).catch(() => undefined)
  }

  // Handlers go on before the first listen: a client may connect the instant the socket path exists.
  const sockets = new Set<net.Socket>()
  const flushing = new Set<Promise<void>>()
  server.on('error', (e: Error) => log(`server ${errnoCode(e)}`))
  server.on('connection', socket => {
    sockets.add(socket)
    socket.setEncoding('utf8')
    socket.setTimeout(SOCKET_READ_TIMEOUT_MS, () => socket.destroy())
    socket.on('error', (e: Error) => log(`socket ${errnoCode(e)}`))
    // Establish the daemon's kernel peer token before a packaged client sends its first request.
    socket.write(Buffer.from([AGENT_PREFACE]))
    // The client waits for its answer with the socket open: an end or a close before that means it is gone.
    const client = new AbortController()
    socket.on('end', () => client.abort())
    socket.on('close', () => {
      sockets.delete(socket)
      client.abort()
    })
    let buffered = ''
    let handled = false
    socket.on('data', (chunk: string | Buffer) => {
      if (handled) return
      buffered += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      if (Buffer.byteLength(buffered, 'utf8') > MAX_LINE_BYTES) {
        log('socket line too long')
        socket.destroy()
        return
      }
      const i = buffered.indexOf('\n')
      if (i < 0) return
      handled = true
      const line = buffered.slice(0, i)
      buffered = ''
      socket.setTimeout(0)
      // handleLine parses and validates the line and, for an identified type, starts reading this socket's peer
      // identity right away (before the request waits on the mutex, §8.1).
      const flushed = core.handleLine(line, client.signal, socket).then(
        out => new Promise<void>(resolve => {
          if (socket.destroyed) { resolve(); return }
          socket.end(out + '\n', () => resolve())
        }),
        () => { socket.destroy() },
      )
      flushing.add(flushed)
      void flushed.finally(() => flushing.delete(flushed))
    })
  })

  const notOurs = async (): Promise<AgentHandle> => {
    await core.close()
    return { socketPath: p.socket, pid: (await readPid(p.pidFile)) ?? process.pid, closed: Promise.resolve(), close: async () => undefined }
  }

  try {
    await listenOn(server, p.socket)
  } catch (e) {
    if (errnoCode(e) !== 'EADDRINUSE') {
      await core.close()
      throw new SecretsError('io', `cannot listen on the agent socket (${errnoCode(e)})`)
    }
    const probed = await inodeOf(p.socket)
    if (await probeSocket(p.socket)) return notOurs()
    // Stale. Unlink only the path we probed: if it changed meanwhile, another agent has just bound it.
    if (probed !== null && (await inodeOf(p.socket)) === probed) await fs.unlink(p.socket).catch(() => undefined)
    try {
      await listenOn(server, p.socket)
    } catch (e2) {
      if (errnoCode(e2) === 'EADDRINUSE') return notOurs()   // someone else won the race
      await core.close()
      throw new SecretsError('io', `cannot listen on the agent socket (${errnoCode(e2)})`)
    }
  }
  // The path is ours from here on; close() removes it only while it still is (same inode).
  const ownInode = await inodeOf(p.socket)
  await fs.chmod(p.socket, 0o600)
  await fs.writeFile(p.pidFile, `${process.pid}\n`, { mode: 0o600 })

  const serverClosed = new Promise<void>(resolve => server.once('close', () => resolve()))
  let closing: Promise<void> | null = null
  let resolveClosed: () => void = () => undefined
  const closed = new Promise<void>(resolve => { resolveClosed = resolve })

  async function doClose(): Promise<void> {
    server.close()   // stops accepting; libuv also unlinks the bound path here
    await core.close()
    await within(Promise.all([...flushing]), CLOSE_FLUSH_MS)
    for (const s of sockets) s.destroy()
    await within(serverClosed, CLOSE_SERVER_MS)
    for (const s of sockets) s.destroy()
    if (ownInode !== null && (await inodeOf(p.socket)) === ownInode) await fs.unlink(p.socket).catch(() => undefined)
    const pid = await readPid(p.pidFile)
    if (pid === process.pid) await fs.unlink(p.pidFile).catch(() => undefined)
    log('closed')
    resolveClosed()
  }

  handle = {
    socketPath: p.socket,
    pid: process.pid,
    closed,
    close(): Promise<void> {
      if (closing === null) closing = doClose()
      return closing
    },
  }
  const h = handle
  void core.closed.then(() => h.close())
  return h
}
