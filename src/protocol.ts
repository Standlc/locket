/**
 * Wire protocol 2 between the clients (CLI, window host) and the agent (daemon). CONTRACT FILE, FROZEN.
 * Normative prose: ARCHITECTURE.md "Authorization", "Request handling", "Client" and "The window".
 *
 * Transport (unchanged from v1): Unix socket (0600). One request per connection. The client writes exactly one JSON
 * line and keeps the socket open; the server acts on the first '\n', writes exactly one JSON line and ends the
 * connection. Binary values travel as base64. Every request carries `v: PROTOCOL_VERSION`; a mismatch is answered
 * `error invalid_request` ("protocol v<theirs> != v<ours>"). The client reads the agent's protocol from that message:
 * only an OLDER agent is stopped, with a `shutdown` of the agent's own protocol (an agent refuses a shutdown of
 * another version); the client then waits for the socket to vanish, auto-starts a fresh agent and replays once (never
 * a request carrying `auth`). A newer agent, or one whose version cannot be read, is left running: `agent_unavailable`
 * naming both versions. For the request types in IDENTIFIED_REQUESTS (and
 * `status` with `whoami`) the agent starts reading the kernel identity of the connecting process
 * (PeerIdentityProvider) as soon as the request line is parsed, before the request waits on the mutex; other types
 * never pay for it.
 *
 * Response per request (any request may instead get `error`; those marked * may get `needs_unlock`):
 *   status→status   shutdown→ok   setup→setup   list→list   describe_dir→dir   migrate→migration (apply*)
 *   run*→run   get*→value (purpose copy with deliver 'clipboard': copied)   export*→export
 *   set* update_entry* remove* rename* import* copy_value*→project
 *   project_add*→project   project_rename*→project   project_remove*→ok
 *   env_add* env_update* env_remove* env_rename* env_default*→project
 *   token_request→token (never needs_unlock: the token panel or an error)
 *   grants_list→grants   grant_revoke→revoked   lock→revoked
 *   settings_update*→status   passphrase_change→ok   protector_enroll→setup   protector_remove→ok
 *   window_session* window_session_status window_session_end→window_session (verified native app only)
 *
 * `project` absent from a request = resolve it from caller.cwd (ARCHITECTURE "Project resolution"). `env` absent =
 * the project's default environment, except where a request says otherwise.
 */
import type {
  CallerContext, EntryKind, Environment, ErrorCode, GrantChoice, MigrationPlan, MissingEntry, ProjectRef,
  RepoIdentity, ScopeRule, Settings, TokenDuration, WindowSelection,
} from './types.js'

export const PROTOCOL_VERSION = 2 as const

/**
 * Request types for which the agent reads the requester's kernel identity: everything that can reach authorization
 * (fresh approval, a grant or a token) or that changes agent detection; `migrate` only when `dryRun` is false. Never
 * status (unless `whoami`), shutdown, setup, list, describe_dir, grants_list, grant_revoke, lock, or the
 * passphrase/protector ops.
 */
export const IDENTIFIED_REQUESTS = [
  'window_session', 'window_session_status', 'window_session_end',
  'setup', 'protector_enroll',
  'run', 'get', 'export', 'set', 'update_entry', 'remove', 'rename', 'copy_value', 'import',
  'project_add', 'project_rename', 'project_remove', 'scope_add', 'scope_remove',
  'env_add', 'env_update', 'env_remove', 'env_rename', 'env_default', 'token_request', 'settings_update', 'migrate',
] as const satisfies readonly RequestType[]

/**
 * The `agent_unavailable` message of an agent that was closing when the request reached it: it did nothing for the
 * request, so the client may start a new agent and send it again (once).
 */
export const SHUTTING_DOWN_MESSAGE = 'the agent is shutting down'

/** Fresh user authentication supplied by the client after `needs_unlock`. */
export interface ClientAuth {
  /** NFC-normalized, trailing newline stripped. The agent copies it into a Buffer and zeroes that after use. */
  passphrase: string
}

interface Base {
  v: typeof PROTOCOL_VERSION
  caller: CallerContext
  /**
   * Supplied on the retry after `needs_unlock`. Verified on every op that goes through authorization, even when a
   * grant would cover it; ignored by ops that never authorize and by a `run` that presents a token.
   */
  auth?: ClientAuth
  /**
   * The grant to create once this request has been freshly approved: honoured only where needs_unlock said
   * `canGrant` (validated: minutes 1..MAX_GRANT_MINUTES, `until-lock` only while lock notifications run, else
   * `error invalid_request` before the passphrase is checked); ignored without validation elsewhere. On the Touch ID
   * path the panel's choice replaces it.
   */
  grant?: GrantChoice
}

/** Entry writes may create what is missing, under the same approval (ARCHITECTURE "Auto-creation"). */
export interface CreateMissing {
  /**
   * `true` (CLI): the caller is in a Git repository without an associated project: create its project.
   * An object (the window's draft project): create exactly this project with one fixed repository association;
   * the request then carries no `project` ref.
   */
  project?: true | { name: string; scopes: ScopeRule[] }
  /** The environment does not exist in the project: create it (the CLI asked the user on a TTY; the window's draft tab). */
  env?: boolean
}

/** What a write in this directory would create: the repo's project (name and scope from the repo). */
export interface CreateSuggestion { name: string; scope: ScopeRule }

export type Request =
  /** `whoami` (sent by `secrets doctor`): also read this connection's identity and answer `requester`. */
  | { type: 'status'; v: typeof PROTOCOL_VERSION; whoami?: boolean }
  | { type: 'shutdown'; v: typeof PROTOCOL_VERSION }
  /** Freshly authenticate a native app edit session. Requires helper attestation; never authorized by caller flags. */
  | ({ type: 'window_session' } & Base)
  /** Metadata for the connecting native app's own edit session. */
  | { type: 'window_session_status'; v: typeof PROTOCOL_VERSION; caller: CallerContext }
  /** Native lock/sleep notification: revoke only this verified app process's edit session. */
  | { type: 'window_session_end'; v: typeof PROTOCOL_VERSION; caller: CallerContext }
  /** Creates the vault (format 2, no projects); then, with a usable helper and caller.gui, enrols Touch ID. */
  | { type: 'setup'; v: typeof PROTOCOL_VERSION; caller: CallerContext; passphrase: string }
  /**
   * Format 1 → 2. `dryRun: true`: no authorization, responds the plan (metadata only). `dryRun: false`: fresh
   * approval, `planDigest` must equal the digest of the plan recomputed now (else invalid_request), then backup,
   * convert, save; every grant and token is revoked. `copyCatchAll` (default true: what 0.3 runs saw) copies the
   * catch-all's names into every other project that lacks them. On a format-2 vault: `error invalid_request`
   * "already format 2".
   */
  | ({ type: 'migrate'; dryRun: boolean; planDigest?: string; copyCatchAll?: boolean } & Base)
  /** Every project with its environments and entry metadata, plus how caller.cwd resolves. No authorization. */
  | ({ type: 'list' } & Base)
  /**
   * The window's "+ New project" form: the realpath of `dir` (absolute), its repo, the suggested project, and how it
   * resolves. No authorization, not audited.
   */
  | ({ type: 'describe_dir'; dir: string } & Base)
  /** Local checkout hint for the native import picker; metadata only, never a scope change. */
  | ({ type: 'project_directory'; project: { id: string } } & Base)
  /**
   * Inject entries of (project, env). `token` = the client's SECRETS_TOKEN, sent only by `run`: then the token is the
   * only authorization path (covered, or `error token_invalid` / `token_mismatch`; never needs_unlock), and absent
   * `project`/`env`/`only` default to the token's project, env and names. A named project (or the token's) loads from
   * any directory; without one, cwd resolves it.
   */
  | ({ type: 'run'; project?: ProjectRef; env?: string; only?: string[]; strict?: boolean; token?: string } & Base)
  /**
   * One value leaves the vault: always fresh approval, never covered by a grant or token. `deliver: 'clipboard'`
   * (purpose copy only; what the window sends): the agent writes the pasteboard itself and answers `copied`, so the
   * value never reaches the client.
   */
  | ({ type: 'get'; project?: ProjectRef; env?: string; name: string; purpose: 'reveal' | 'copy'; deliver?: 'client' | 'clipboard' } & Base)
  /** Every entry of (project, env): always fresh approval, never covered. */
  | ({ type: 'export'; project?: ProjectRef; env?: string } & Base)
  /**
   * Add (`replace` false/absent: the entry must not exist → else `exists`) or edit (`replace` true: it must exist →
   * else `not_found`). `kind` defaults to 'value' on creation; on edit, given → changed. `notes` given → set.
   */
  | ({ type: 'set'; project?: ProjectRef; env?: string; name: string; value: string /* base64 */; kind?: EntryKind; notes?: string; replace?: boolean; create?: CreateMissing } & Base)
  /** Atomic entry edit. Omitted fields are preserved; `notes: null` clears. A move never overwrites a destination. */
  | ({ type: 'update_entry'; project?: ProjectRef; env?: string; name: string; toName?: string; toEnv?: string; value?: string /* base64 */; kind?: EntryKind; notes?: string | null } & Base)
  /** One entry of (project, env). The CLI confirms on a TTY when env came from the default. */
  | ({ type: 'remove'; project?: ProjectRef; name: string; env?: string } & Base)
  /** Rename one entry within (project, env); its id and ciphertext stay. */
  | ({ type: 'rename'; project?: ProjectRef; from: string; to: string; env?: string } & Base)
  /**
   * Copy one value inside the agent from (project, from) to (toProject ?? project, to); it never reaches the client.
   * The target environment must exist. An existing target needs `replace`. Fresh approval outside an app edit session.
   */
  | ({ type: 'copy_value'; project?: ProjectRef; name: string; from: string; to: string; toProject?: ProjectRef; replace?: boolean } & Base)
  /** dotenv entries into (project, env). Existing entries are replaced. Names validated first (all or nothing). */
  | ({ type: 'import'; project?: ProjectRef; env?: string; entries: { name: string; value: string /* base64 */ }[]; create?: CreateMissing } & Base)
  /**
   * Exactly one repository association, fixed at creation. Defaults to the caller's repo, or its future
   * .git directory outside Git; the window sends the chosen folder's repository. Seeds SEEDED_ENVIRONMENTS.
   */
  | ({ type: 'project_add'; name: string; scopes?: ScopeRule[] } & Base)
  | ({ type: 'project_rename'; project: ProjectRef; to: string } & Base)
  /** Refused while it has entries unless `deleteEntries`. Revokes its grants and tokens. */
  | ({ type: 'project_remove'; project: ProjectRef; deleteEntries?: boolean } & Base)
  /** Obsolete clients receive invalid_request; repository associations cannot be edited. */
  | ({ type: 'scope_add'; project?: ProjectRef; rule: ScopeRule } & Base)
  /** Obsolete clients receive invalid_request; repository associations cannot be edited. */
  | ({ type: 'scope_remove'; project?: ProjectRef; rule: ScopeRule } & Base)
  /** `create.project` as for set (so `secrets env add staging` works in a fresh repo). */
  | ({ type: 'env_add'; project?: ProjectRef; name: string; inject_as?: string; create?: Pick<CreateMissing, 'project'> } & Base)
  /** `inject_as: null` removes it. */
  | ({ type: 'env_update'; project?: ProjectRef; name: string; inject_as: string | null } & Base)
  /** Refused while it has entries unless `deleteEntries`. Clears the default when it was it. Revokes its grants and tokens. */
  | ({ type: 'env_remove'; project?: ProjectRef; name: string; deleteEntries?: boolean } & Base)
  /** Re-encrypts every entry of `from` under the AAD of `to`; the default follows. Revokes grants and tokens for `from`. */
  | ({ type: 'env_rename'; project?: ProjectRef; from: string; to: string } & Base)
  /** `env: null` clears the default. */
  | ({ type: 'env_default'; project?: ProjectRef; env: string | null } & Base)
  /**
   * `secrets request`: blocks on the token panel (the Secure Enclave protector: Touch ID or the login password; 60 s).
   * `env` is required. Every name must have an entry in (project, env). `duration` is the agent's wish; the user may
   * change it to anything up to MAX_TOKEN_MINUTES or "until this session exits", and untick names. Needs a verified
   * identity whose session root is an agent process found by executable, or (no agent) the requester's parent.
   */
  | ({ type: 'token_request'; project?: ProjectRef; env: string; names: string[]; duration: TokenDuration; label?: string } & Base)
  | ({ type: 'grants_list' } & Base)
  /** A grant id, a token id (unique prefix resolution is the CLI's job), or 'all' (every grant and token). */
  | ({ type: 'grant_revoke'; id: string | 'all' } & Base)
  /** Revoke every grant and token, zero the vault key. */
  | ({ type: 'lock' } & Base)
  /** Changing agent_executables or agent_env_markers needs a verified requester with no agent in its chain. */
  | ({ type: 'settings_update'; settings: Partial<Settings> } & Base)
  /** `current` is the fresh auth; `auth` and `grant` are ignored; always verified. */
  | ({ type: 'passphrase_change'; current: string; next: string } & Base)
  | ({ type: 'protector_enroll'; current: string } & Base)
  | ({ type: 'protector_remove'; kind: 'se'; current: string } & Base)

export type RequestType = Request['type']

/** Outcome of the Touch ID enrolment attempted by `setup` / `protector_enroll`. */
export type TouchIdOutcome = 'enrolled' | 'unavailable' | 'declined' | 'failed'

/** The helper's lock notifications (`watch`), unchanged from v1. `until-lock` is offered only while `ready`. */
export type WatchState = 'unavailable' | 'stopped' | 'starting' | 'ready' | 'failed'

/** Which session started the agent (unchanged from v1). */
export type AgentOrigin = 'gui' | 'ssh' | 'unknown'

/** What the agent knows about the native helper. */
export interface HelperStatus {
  path: string
  version: string | null
  se: boolean
  gui: boolean
  biometry: string
  /** Why the helper cannot be used; absent when its probe passed. */
  why?: string
}

export interface EntrySummary {
  id: string
  env: string
  name: string
  kind: EntryKind
  notes?: string
  created_at: string
  updated_at: string
  /**
   * What `secrets run` does with it (computed from the ciphertext length, never by decrypting): 'masked'; 'too_short'
   * (a value under MIN_MASK_BYTES: never masked).
   */
  masking: 'masked' | 'too_short'
}

export interface ProjectSummary {
  id: string
  name: string
  scopes: ScopeRule[]
  environments: Environment[]
  /** Effective default: the saved choice, or the sole environment; null when a choice is still needed. */
  default_env: string | null
  entries: EntrySummary[]           // sorted by env (project order), then name
  created_at: string
  /** Its repository matches the caller's repository (display: `*` in `project ls`). */
  matchesCaller: boolean
}

/**
 * How caller.cwd resolves, computed with resolveProject. `create` is what `add`, `import`, `env add` and the window
 * would create here: the repo's project, when the caller is in a Git repo without an associated project; else null.
 * `run` and every read still use the resolved project. Legacy non-repository scopes do not resolve automatically.
 */
export type Resolved =
  | { kind: 'project'; projectId: string; rule: ScopeRule; create: CreateSuggestion | null }
  | { kind: 'none'; create: CreateSuggestion | null }
  | { kind: 'ambiguous'; projectIds: string[] }

export interface ProjectLabel { id: string; name: string }

export interface GrantView {
  id: string
  kind: 'run' | 'write'
  project: ProjectLabel
  env: string
  names: 'all' | string[]
  until: 'time' | 'lock'
  created_at: number
  expires_at: number
  requester: string
}

export interface TokenView {
  id: string
  project: ProjectLabel
  env: string
  names: string[]
  requested: string[]
  label: string | null
  root: { pid: number; name: string; path: string | null }
  agent: string | null
  until: 'time' | 'session'
  created_at: number
  /** null for `session` tokens. */
  expires_at: number | null
}

/** Header wording of the terminal prompt and the panel title: run, reveal (get/export), write (entry writes), admin (the rest). */
export type NeedsUnlockReason = 'run' | 'reveal' | 'write' | 'admin'

export type NeedsUnlock = {
  type: 'needs_unlock'
  methods: ['passphrase']
  reason: NeedsUnlockReason
  op: RequestType
  /** The project acted on; `id` null when this request creates it; null for vault-wide ops (settings, migrate). */
  project: { id: string | null; name: string } | null
  env: string | null
  names: string[]
  missing: MissingEntry[]
  /** A duration other than once may be chosen (never for agents, unverified requesters, reveals, admin ops). */
  canGrant: boolean
  /** Present when canGrant: what kind of grant the choice creates. */
  grantKind?: 'run' | 'write'
  /** Present when canGrant: false = do not offer until-lock (the agent would refuse it). */
  untilLock?: boolean
  /** Present when canGrant: MAX_GRANT_MINUTES. */
  maxMinutes?: number
  /** "claude (4242)" when an agent is in the chain (then canGrant is false). */
  agent: string | null
  /** false when the requester's process could not be verified (then canGrant is false). */
  verified: boolean
  /** When !verified: one line saying why, for the terminal header. */
  whyUnverified?: string
  /** One line: what the approval covers beyond project, env and names (the panel shows the same line). */
  detail?: string
}

export type StatusResponse = {
  type: 'status'
  version: typeof PROTOCOL_VERSION
  vaultExists: boolean
  /**
   * 1 → every op except status, shutdown, migrate, grants_list, grant_revoke and lock answers `error needs_migration`.
   * null without a vault.
   */
  vaultFormat: 1 | 2 | null
  unlocked: boolean
  grants: GrantView[]
  tokens: TokenView[]
  pid: number
  settings: Settings
  protectors: Array<'passphrase' | 'se'>
  helper: HelperStatus | null
  watch: WatchState
  startedFrom: AgentOrigin
  /**
   * The PeerIdentityProvider in use. 'none': every identity is unverified, so no user grant covers anything and
   * tokens are refused; `peerWhy` says why (e.g. "the native helper is not installed").
   */
  peerIdentity: 'kernel' | 'fake' | 'none'
  peerWhy?: string
  /** Only for `status` with `whoami`: what the agent sees of the requesting process (display only). */
  requester?: {
    verified: boolean
    whyUnverified?: string
    chain: string                   // chainText
    agent: string | null            // agentLabel
    /** Where a token would be bound ("claude (4242)"), or null with the reason tokens are refused. */
    tokenRoot: string | null
    tokenRefused?: string
  }
}

/** Metadata only: the daemon keeps the process-bound authorization, never a bearer credential in the page. */
export interface WindowSessionState {
  unlocked: boolean
  available: boolean
  /** A bounded fallback when native lock/exit notification is unavailable; otherwise null. */
  expiresAt: number | null
  reason?: string
}

export type Response =
  | ({ type: 'window_session' } & WindowSessionState)
  | { type: 'ok' }
  /** `cancelled` marks an authentication cancellation (`denied`); native UI handles it quietly. */
  | { type: 'error'; code: ErrorCode; message: string; hints?: string[]; cancelled?: true }
  /**
   * The agent cannot approve the request itself (no `se` protector, caller not at the Mac, no usable helper, the
   * helper failed, or the request waited > 45 s in the queue). Never for a request with a token, never a denial. The
   * request was fully validated and resolved first. The client retries the same request with `auth`, MUST pin
   * `project` to `{id}` when needs_unlock.project.id is not null and `env` to needs_unlock.env when the op has those
   * fields, and MUST NOT send `grant` unless canGrant.
   */
  | NeedsUnlock
  | StatusResponse
  | { type: 'setup'; touch_id: TouchIdOutcome; detail?: string }
  /** `backup`: when applied, the absolute path of the format-1 backup written before the swap (the undo source). */
  | { type: 'migration'; plan: MigrationPlan; applied: boolean; backup?: string }
  | { type: 'list'; projects: ProjectSummary[]; resolved: Resolved }
  | { type: 'dir'; dir: string; repo: RepoIdentity | null; suggestion: CreateSuggestion | null; resolved: Resolved }
  | { type: 'project_directory'; directory: string | null }
  | {
      type: 'run'
      project: ProjectLabel
      env: string
      environment: Environment
      values: { name: string; kind: EntryKind; value: string /* base64 */ }[]
      missing: MissingEntry[]
      outcome: 'prompt' | 'grant' | 'token' | 'none'
      grant?: GrantView                 // created by this approval
      token?: { id: string; expires_at: number | null }   // the token that covered it
      /** "claude (4242)" when an agent is in the chain: the CLI then masks stdout and stderr even on a terminal. */
      agent: string | null
    }
  | { type: 'value'; project: ProjectLabel; env: string; name: string; kind: EntryKind; value: string /* base64 */ }
  /** `get` purpose copy with deliver 'clipboard': the agent wrote the pasteboard; the value was not sent. */
  | { type: 'copied'; project: ProjectLabel; env: string; name: string; clearsInSeconds: number }
  | { type: 'export'; project: ProjectLabel; env: string; entries: { name: string; kind: EntryKind; value: string /* base64 */ }[] }
  | {
      type: 'project'
      project: ProjectSummary
      grant?: GrantView                 // created by this approval
      created?: { project: boolean; env: boolean }
      imported?: { created: string[]; updated: string[] }
      /** Consequences the user should read (printed by the CLI); retained for older responses. */
      warnings?: string[]
    }
  /** `token` is shown once and never again; the agent keeps only its hash. */
  | { type: 'token'; token: string; view: TokenView }
  | { type: 'grants'; grants: GrantView[]; tokens: TokenView[] }
  | { type: 'revoked'; count: number }

export function isResponse(x: unknown): x is Response {
  return typeof x === 'object' && x !== null && typeof (x as { type?: unknown }).type === 'string'
}

// ---------------------------------------------------------------------------
// Window bridge (React UI ⇄ native window host). ARCHITECTURE "The window" is normative.
// The UI holds typed/imported drafts and values explicitly revealed for editing after fresh native approval.
// Ordinary reveal, clipboard copy and passphrase entry stay native.

/** Omit over each member of a union. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

/** Request types the UI may hand to the native side; anything else is refused there with `invalid_request`. */
export type WindowRequestType =
  | 'status' | 'list' | 'describe_dir' | 'grants_list' | 'grant_revoke' | 'lock'
  | 'project_add' | 'project_rename' | 'project_remove'
  | 'env_add' | 'env_update' | 'env_rename' | 'env_remove' | 'env_default'
  | 'update_entry' | 'remove' | 'rename' | 'copy_value'

/** The native side adds `v` and `caller`; app edits use its session, while protected reads authenticate afresh. */
export type WindowRequestBody = DistributiveOmit<Extract<Request, { type: WindowRequestType }>, 'v' | 'caller' | 'auth' | 'grant' | 'value'>

/**
 * The only daemon responses the native side hands to the page. The host drops (and logs by type only) any other
 * response, and any response carrying a `value`, `values`, `entries`, `token` or `passphrase` key, answering the page
 * `{ok: false, error: {code: 'internal', …}}` instead.
 */
export type WindowResponse = Extract<Response, { type: 'ok' | 'project' | 'list' | 'dir' | 'status' | 'grants' | 'revoked' | 'setup' | 'copied' }>

/** A rectangle in the web view's CSS pixels (getBoundingClientRect), for anchoring native popovers. */
export interface BridgeRect { x: number; y: number; width: number; height: number }

/** Drafts from one file explicitly selected in the native picker; never read from the saved vault. */
export interface ImportFile { name: string; text: string }
export interface ImportEntry { name: string; value: string }

/** UI → native, through the script message handler with reply named `secrets` (WKScriptMessageHandlerWithReply). */
export type BridgeCall =
  | { call: 'ready' }                                                   // reply: selection
  /** Native app authentication/status. No passphrase or reusable credential crosses this bridge. */
  | { call: 'window_session'; action: 'status' | 'unlock' }
  | { call: 'request'; body: WindowRequestBody }                        // reply: response (never needs_unlock)
  /** Native: `get` purpose reveal, then a native popover anchored at `anchor`; the value never enters the web view. */
  | { call: 'reveal'; projectId: string; env: string; name: string; anchor: BridgeRect }
  /** Native: `get` purpose copy with deliver 'clipboard': the agent writes the pasteboard; reply: clearsInSeconds. */
  | { call: 'copy'; projectId: string; env: string; name: string }
  /** Copy a displayed secret name, without reading its value or requesting authentication. */
  | { call: 'copy_name'; name: string }
  /** Fresh native approval to reveal a stored UTF-8 value inside the edit form. */
  | { call: 'reveal_edit_value'; projectId: string; env: string; name: string }
  /** Edit an existing secret atomically; only changed fields cross the bridge. */
  | { call: 'edit_entry'; projectId: string; env: string; name: string; toName?: string; toEnv?: string; value?: string }
  /**
   * Save a user-entered UTF-8 value through the native host; reply: metadata response (`project`).
   * `project: {create}` saves the first secret of a draft project (the "Create project" entry), `createEnv` the first
   * of a draft environment tab: one approval creates them together, as `secrets add` does.
   */
  | {
      call: 'set_value'
      project: { id: string } | { create: { name: string; scopes: ScopeRule[] } }
      env: string
      createEnv?: boolean
      name: string
      kind: EntryKind
      replace: boolean
      notes?: string
      /** New user-entered text, sent only on Save. Never returned in replies or events. */
      value: string
    }
  /** Native folder chooser (NSOpenPanel), then `describe_dir`; reply: response (`dir`), or cancelled. */
  | { call: 'choose_folder' }
  /** Native file picker starting in the project's local repository; cancelled or importFile draft reply. */
  | { call: 'choose_import_file'; projectId: string }
  /** Atomic .env import using the app edit session; values cross only on Import, reply is project metadata. */
  | { call: 'import_values'; projectId: string; env: string; entries: ImportEntry[] }
  /** Native passphrase sheet (twice), then `setup`; reply: response (`setup`). */
  | { call: 'setup' }
  /** Remember the last viewed project (window state file, not the vault). */
  | { call: 'remember_selection'; projectId: string | null }

export type BridgeReply =
  | { ok: true; response?: WindowResponse; selection?: WindowSelection; clearsInSeconds?: number; session?: WindowSessionState; importFile?: ImportFile; editValue?: string }
  | { ok: false; error: { code: ErrorCode; message: string; hints: string[] } }
  | { ok: false; cancelled: true }

/** native → UI, delivered with callAsyncJavaScript as `window.__secretsBridge.receive(event)` (queued until the UI subscribes). */
export type BridgeEvent =
  | { event: 'window_session'; session: WindowSessionState }
  /** A copy initiated from the native reveal popover completed. No secret value crosses into the page. */
  | { event: 'copy_result'; name: string; reply: BridgeReply }
  /** A second `secrets` invocation brought the window forward. */
  | { event: 'select'; selection: WindowSelection }
  /** A request of this window waits for the user in a panel or a native sheet. */
  | { event: 'approval'; state: 'waiting' | 'done' }
  /** The agent's socket stopped (or started) answering. */
  | { event: 'agent'; state: 'up' | 'down' }

// ---------------------------------------------------------------------------
// CLI → window host, over pathsFor(home).windowSocket (0600, owned by the host; the host checks the peer's uid).
// One JSON line each way, then the connection ends.

export interface WindowShow {
  v: 1
  type: 'show'
  selection: WindowSelection
  /** WindowLaunch.agentCommand; the host saves it for launches from the Dock. */
  agentCommand: string[]
}

export type WindowShowReply =
  | { type: 'ok'; pid: number }
  | { type: 'error'; message: string }
