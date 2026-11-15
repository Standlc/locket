/**
 * Domain types and constants for load-secrets v2 (vault format 2, protocol 2). CONTRACT FILE, FROZEN.
 *
 * ARCHITECTURE.md is the normative prose for everything declared here; SPEC.md is the product spec. Where this file
 * and ARCHITECTURE.md disagree, stop and report it; do not pick one silently.
 *
 * Rules: no runtime imports (type-only imports are allowed); secret material in memory is always a Buffer, never a
 * string, except at the process boundary (base64 on the wire, UTF-8 into a child's environment). Field naming:
 * persisted and wire timestamps keep v1's snake_case (`created_at`, `expires_at`, `updated_at`); vault file fields are
 * snake_case (`default_env`, `inject_as`); runtime ids are camelCase (`projectId`).
 */

// ---------------------------------------------------------------------------
// Constants

/** Vault file format written by v2. Format 1 is read only by the migration (ARCHITECTURE "Migration"). */
export const VAULT_FORMAT = 2 as const

/** Environment variable that marks a process as already running inside `secrets run` (value: the env name). */
export const NESTED_MARKER = '__LOAD_SECRETS_RUN_ENV'

/** The only way a token reaches `secrets run`. Never a flag. `secrets run` removes it from the child's environment. */
export const TOKEN_ENV = 'SECRETS_TOKEN'
/** Agent tokens are `lst_` + base64url (no padding) of 32 random bytes. */
export const TOKEN_PREFIX = 'lst_'
export const TOKEN_RE = /^lst_[A-Za-z0-9_-]{43}$/

/** Entry names (the variable the child sees) and inject_as variables. Never starting with RESERVED_NAME_PREFIX. */
export const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/
export const RESERVED_NAME_PREFIX = '__LOAD_SECRETS'
/** Environment names: lowercase, 1-32 characters, never a RESERVED_ENV_NAMES member. Unique within a project. */
export const ENV_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
export const RESERVED_ENV_NAMES: readonly string[] = ['all']
/**
 * Project names: 1-100 characters, one or more `/`-separated segments of [A-Za-z0-9_.-] that do not start with `.`
 * or `-` (`api`, `acme/api`, `my.app`). Unique in the vault, compared case-insensitively; case is preserved.
 */
export const PROJECT_NAME_RE = /^(?=.{1,100}$)[A-Za-z0-9_][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/

export const MAX_VALUE_BYTES = 1024 * 1024
/** Upper bound for a user grant, in minutes (12 hours). The approval panel's Custom… is 1..this. */
export const MAX_GRANT_MINUTES = 720
/** `until-lock` grants also end after this long (a missed lock notification must not leave them forever). */
export const UNTIL_LOCK_MAX_MS = 12 * 60 * 60 * 1000
/**
 * Upper bound for a timed agent token, in minutes (30 days). The token panel's Custom… (minutes, hours or days) and
 * `secrets request --for` are 1..this. `session` tokens have no time bound. Every token still ends on vault lock,
 * daemon exit, revoke and when its session root exits.
 */
export const MAX_TOKEN_MINUTES = 30 * 24 * 60
/** The fixed minute presets of both panels' duration dropdowns (15 minutes, 1 hour, 4 hours). */
export const DURATION_PRESETS: readonly number[] = [15, 60, 240]
/** `secrets request` without `--for`. */
export const DEFAULT_TOKEN_MINUTES = 60
/** `--as` labels: at most this many characters, no control characters. */
export const MAX_LABEL_CHARS = 64
/** How long a token panel or approval panel waits for the user, in seconds (the helper's `timeout_s`). */
export const PANEL_TIMEOUT_S = 60

/** Masking (ARCHITECTURE "Masking"): `value` entries shorter than this many bytes are never masked. */
export const MIN_MASK_BYTES = 8
/** Multi-line values: each line at least this long (bytes, after trimming) is masked on its own. */
export const MASK_LINE_MIN_BYTES = 32
/** A held-back prefix this short or shorter is written out after MASK_IDLE_FLUSH_MS without new output. */
export const MASK_IDLE_FLUSH_MAX_BYTES = 3
export const MASK_IDLE_FLUSH_MS = 100
/** After this long without new output every held-back byte is written out, so a paused program never stalls. */
export const MASK_IDLE_RELEASE_MS = 1000

/**
 * Agent executables recognised by default (Settings.agent_executables). Each entry is `NAME` (matched
 * case-insensitively against the basename of the executable path, comm, name, argv[0] and an interpreter's script) or
 * `NAME:FRAGMENT` (FRAGMENT starts with `/` and is matched, case-sensitively, as a substring of the executable path or
 * of an interpreter's script path). NAME is what panels, Sessions and the audit show. ARCHITECTURE "Agent detection".
 */
export const DEFAULT_AGENT_EXECUTABLES: readonly string[] = [
  'claude', 'claude:/.local/share/claude/versions/', 'claude:/@anthropic-ai/claude-code/',
  'codex', 'cursor-agent', 'gemini', 'gemini:/@google/gemini-cli/', 'aider', 'opencode', 'opencode:/opencode-ai/',
]
/**
 * Environment markers recognised by default (Settings.agent_env_markers): `NAME=VALUE` exact, or `NAME` (present).
 * Agents set them for the commands they run, so they mark the agent's descendants (never the agent itself), and they
 * are readable only in processes that are not Apple platform binaries (the `secrets` CLI, node, …; not /bin/zsh).
 */
export const DEFAULT_AGENT_ENV_MARKERS: readonly string[] = [
  'CLAUDECODE=1', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'CURSOR_AGENT=1',
  'GEMINI_CLI=1', 'OPENCODE=1',
]
/** Settings limits: the helper's `peer` accepts at most 32 marker specs. */
export const MAX_AGENT_EXECUTABLES = 64
export const MAX_AGENT_MARKERS = 32
/**
 * Interpreters whose script argument names the real program (`node …/cli.js`, `python3 …/aider`). A name matches
 * when it equals one of these or is `python` followed by digits and dots (`python3.12`), compared case-insensitively.
 */
export const AGENT_INTERPRETERS: readonly string[] = ['node', 'nodejs', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl']
/** How long the daemon waits for the helper's `peer` answer before it treats the request as unverified. */
export const PEER_IDENTITY_DEADLINE_MS = 5000

/** The only environment a new project starts with. */
export const SEEDED_ENVIRONMENTS: readonly Environment[] = [{ name: 'prod' }]

export const DEFAULT_SETTINGS: Settings = {
  lock_on_sleep: true,
  agent_idle_minutes: 30,
  clipboard_clear_seconds: 30,
  agent_executables: [...DEFAULT_AGENT_EXECUTABLES],
  agent_env_markers: [...DEFAULT_AGENT_ENV_MARKERS],
}

// ---------------------------------------------------------------------------
// Vault file, format 2

/**
 * Where a project's entries may be loaded from (and how cwd resolves to a project). String forms:
 *   "path:/abs/dir"    "glob:/Users/me/**\/scratch"    "repo:github.com/org/repo"    "repo:dir:/abs/.git"    "any"
 * Unchanged from v1. A rule belongs to at most one project (scopeRuleEquals).
 */
export type ScopeRule =
  | { kind: 'path'; dir: string }          // absolute, normalized, no trailing slash (except "/")
  | { kind: 'glob'; pattern: string }      // picomatch against the realpath of cwd and each of its ancestors
  | { kind: 'repo'; identity: string }     // normalized remote URL, or "dir:<realpath of the common git dir>"
  | { kind: 'any' }

/** Base64 fields. AES-256-GCM with the 16-byte tag appended to ct. */
export interface EncryptedValue {
  nonce: string
  ct: string
  updated_at: string   // ISO 8601
}

export type EntryKind = 'value'
/** Read compatibility only. Authenticated legacy entries become ordinary values on unlock or migration. */
export type LegacyEntryKind = EntryKind | 'file'

/** An environment of one project. No `protected` flag in v2. */
export interface Environment {
  name: string              // ENV_NAME_RE, not reserved, unique within its project
  /** If set (NAME_RE, not NESTED_MARKER, not TOKEN_ENV), the child of `secrets run` receives `<inject_as>=<env name>`. */
  inject_as?: string
}

/**
 * One secret: unique per (project, env, name). Its value is encrypted with AAD
 * `load-secrets/entry/v2\0<project.id>\0<env>\0<entry.id>` (ARCHITECTURE "Vault format 2").
 */
export interface Entry {
  id: string                // uuid v4; stable across renames of the entry; new for a copy
  env: string               // one of the project's environments
  name: string              // NAME_RE, not reserved
  kind: LegacyEntryKind
  value: EncryptedValue
  notes?: string            // plaintext; absent (never undefined) when unset
  created_at: string        // ISO 8601
}

export interface Project {
  id: string                // uuid v4, stable across renames
  name: string              // PROJECT_NAME_RE, unique case-insensitively
  scopes: ScopeRule[]       // at least one; none shared with another project
  environments: Environment[]          // file order is display order
  /** Explicit saved default. A sole environment is inferred at read time without storing this field. */
  default_env?: string
  entries: Entry[]
  created_at: string
}

export interface Settings {
  lock_on_sleep: boolean
  agent_idle_minutes: number           // 1..100000
  clipboard_clear_seconds: number      // 1..3600
  /**
   * Agent detection (ARCHITECTURE "Agent detection"): ≤ MAX_AGENT_EXECUTABLES entries, each `NAME` (1-64 printable
   * characters, no `/` or `:`) or `NAME:FRAGMENT` (FRAGMENT: 2-200 printable characters starting with `/`).
   */
  agent_executables: string[]
  /** `NAME=VALUE` or `NAME` (NAME_RE; VALUE 0-256 printable characters), ≤ MAX_AGENT_MARKERS entries. */
  agent_env_markers: string[]
}

export interface ScryptParams { N: number; r: number; p: number }

export interface PassphraseProtector {
  type: 'passphrase'
  kdf: 'scrypt'
  N: number
  r: number
  p: number
  salt: string                    // base64, 16 bytes
  wrapped: { nonce: string; ct: string }   // AES-256-GCM of the vault key under the KDF output, AAD "protector:passphrase"
}

/** Unchanged from v1 (docs/m2-design.md §2): Secure Enclave key blob plus the vault key wrapped to its public key. */
export interface SecureEnclaveProtector {
  type: 'se'
  key_blob: string
  public_key: string
  wrapped: { ephemeral_pub: string; nonce: string; ct: string }
  created_at: string
}

export type Protector = PassphraseProtector | SecureEnclaveProtector

/** X25519 identity for later team sharing. v2: private key encrypted under K_enc with AAD IDENTITY_AAD_V2. */
export interface Identity {
  public_key: string
  private_key: EncryptedValue
}

export interface VaultFile {
  format: 2
  id: string                               // uuid; HKDF salt; unchanged by the migration
  created_at: string
  /** Incremented on every save; inside the MAC; the agent refuses a lower revision than it has seen. */
  revision: number
  protectors: Protector[]                  // exactly one 'passphrase', at most one 'se'
  identity: Identity
  projects: Project[]
  settings: Settings
  /** HMAC-SHA256 under K_mac over canonicalJson(file without `mac`). */
  mac: string
}

// ---------------------------------------------------------------------------
// Vault file, format 1 (read only, by the migration). Exactly the 0.3.0 shapes.

export interface EnvironmentV1 { name: string; protected: boolean; inject_as?: string }
export interface SecretRecordV1 {
  id: string
  name: string
  kind: LegacyEntryKind
  scopes: ScopeRule[]
  /** Key = environment name or 'all'. */
  values: Record<string, EncryptedValue>
  notes?: string
  created_at: string
}
export interface DefaultRuleV1 { scope: ScopeRule; env: string }
export interface SettingsV1 { lock_on_sleep: boolean; agent_idle_minutes: number; clipboard_clear_seconds: number }
export interface VaultFileV1 {
  format: 1
  id: string
  created_at: string
  revision: number
  protectors: Protector[]
  identity: Identity
  environments: EnvironmentV1[]
  secrets: SecretRecordV1[]
  defaults: DefaultRuleV1[]
  settings: SettingsV1
  mac: string
}
/** v1's "same value in every environment" key. Only the migration reads it. */
export const V1_ALL_ENV = 'all'

// ---------------------------------------------------------------------------
// Migration plan (computed from format-1 metadata only; never contains a value)

export type MigrationVia =
  | 'own'               // the record's value for that environment
  | 'all'               // the record's v1 `all` value, copied into an environment that had no own value
  | 'shadowed_all'      // an `all` value no environment used; kept in the environment `v1-all`
  | 'catch_all_copy'    // copied from the catch-all project (the default; the user may decline on a terminal)

export interface MigrationEntry {
  env: string
  name: string
  kind: EntryKind
  /** The v1 record and value key ('all' or an environment) the value comes from. */
  source: { recordId: string; recordName: string; envKey: string }
  via: MigrationVia
  /** Set when the entry got another name to avoid a (project, env, name) collision. */
  renamedFrom?: string
}

export interface MigrationProject {
  name: string
  scopes: ScopeRule[]
  environments: Environment[]
  default_env: string | null
  /** True for the project made of v1 `any` records. */
  catchAll: boolean
  entries: MigrationEntry[]
}

export type MigrationNote =
  | { kind: 'multi_scope'; recordId: string; name: string; projects: string[] }   // one v1 record copied into several projects
  | { kind: 'renamed'; project: string; env: string; from: string; to: string }
  | { kind: 'shadowed_all'; project: string; name: string }                       // kept in env `v1-all`
  | { kind: 'default_dropped'; scope: ScopeRule; env: string }                     // a v1 default whose scope became no project
  | { kind: 'protected_dropped'; envs: string[] }
  /** The user kept the catch-all separate: runs in `project` no longer get these names (0.3 injected them). */
  | { kind: 'catch_all_not_merged'; project: string; catchAll: string; names: string[] }
  | { kind: 'nested_project'; inner: string; outer: string }                     // runs inside `inner` no longer load `outer`
  /** A path:/glob: project whose directory is not inside a repo: every repository under `dir` now loads only `project`. */
  | { kind: 'path_shadows_repos'; project: string; dir: string }
  | { kind: 'no_values'; recordId: string; name: string }
  | { kind: 'empty_vault' }

export interface MigrationPlan {
  projects: MigrationProject[]
  notes: MigrationNote[]
  counts: { records: number; values: number; projects: number; entries: number }
  /** Hex SHA-256 of canonicalJson of this plan without `digest`. `migrate` (apply) must send it back. */
  digest: string
}

// ---------------------------------------------------------------------------
// Runtime

export interface RepoIdentity {
  identity: string      // "github.com/org/repo", or "dir:/abs/path/.git" when there is no origin remote
  commonDir: string     // realpath of the common git dir
  root: string          // realpath of the worktree root (the directory holding .git)
}

/**
 * What the client reports about itself. Self-reported, never a security boundary (SPEC "Threat model"); the
 * kernel-verified process chain comes from PeerIdentityProvider, not from here.
 */
export interface CallerContext {
  pid: number
  cwd: string           // realpath
  repo: RepoIdentity | null
  command: string[]     // the child command (run), [] otherwise
  tty: boolean          // /dev/tty can be opened
  /** At this Mac's screen: false when SSH_CONNECTION/SSH_TTY/SSH_CLIENT is set or a tmux session was attached over SSH. */
  gui: boolean
  /** Which client sent the request (audit, and the window's restrictions in ARCHITECTURE "The window"). Self-reported. */
  client: 'cli' | 'window'
}

/** How a request names a project. Absent from a request = resolve from caller.cwd (ARCHITECTURE "Project resolution"). */
export type ProjectRef = { id: string } | { name: string }

/** A name of the selected project that has no entry in the selected environment. */
export interface MissingEntry {
  name: string
  has: string[]         // environments of the project that do have an entry with this name
}

/** A decrypted value on its way to a child process. */
export interface InjectedValue {
  name: string
  kind: EntryKind
  value: Buffer
}

/**
 * A user grant (daemon memory only). Covers a request only when the requester's identity is kernel-verified and no
 * agent is in its process chain (ARCHITECTURE "Authorization"). `run`: covers `run` of (project, env) when every
 * injected entry is covered: `entryIds` 'all' = every entry of that project+env at the time of use; otherwise the ids
 * of the entries approved (a rename keeps the id, a new entry under a granted name has another id and is not
 * covered). `write`: covers the entry writes of ARCHITECTURE's table in (project, env); `names`/`entryIds` 'all'.
 */
export interface Grant {
  id: string                     // uuid
  kind: 'run' | 'write'
  projectId: string
  env: string
  /** Display: the names approved, or 'all'. */
  names: 'all' | string[]
  /** Authorization: 'all', or the ids of the entries approved (same order as `names`). */
  entryIds: 'all' | string[]
  until: 'time' | 'lock'
  created_at: number             // epoch ms
  expires_at: number             // epoch ms; until-lock: created_at + UNTIL_LOCK_MAX_MS
  /** Display only: the approving request's chain, nearest first ("secrets ← zsh ← iTerm2"). */
  requester: string
}

/** What the user picked in an approval (panel dropdown or terminal). minutes: integer 1..MAX_GRANT_MINUTES. */
export type GrantChoice =
  | { type: 'once' }
  | { type: 'minutes'; minutes: number }
  | { type: 'until-lock' }

/** A token's lifetime. minutes: integer 1..MAX_TOKEN_MINUTES. session: until the session root exits (no time bound). */
export type TokenDuration =
  | { type: 'minutes'; minutes: number }
  | { type: 'session' }

/**
 * A session root: one process for as long as it lives. `exec` keeps all three fields; a reused pid matches neither
 * `uniqueid` (64-bit, never reused within a boot) nor `start`. Compared field by field.
 */
export interface ProcessRef {
  pid: number
  uniqueid: number
  /** Start time, microseconds since the epoch. */
  start: number
}

/**
 * An agent token as the daemon keeps it (memory only). The token string itself is never stored: only `hash`.
 * Covers `run` only, for (projectId, env) and the entries approved, presented by a process whose verified chain
 * contains `root`.
 */
export interface AgentToken {
  id: string                     // uuid; shown, revocable; not the secret
  hash: string                   // hex SHA-256 of the UTF-8 token string
  projectId: string
  env: string
  names: string[]                // approved (the user may untick, never add); display and `run` defaults
  entryIds: string[]             // the approved entries' ids (same order): what coverage checks
  requested: string[]            // what the agent asked for
  label: string | null           // --as: the agent's own claim, never verified
  root: ProcessRef & { name: string; path: string | null }
  /** Display of the detected agent, e.g. "claude (4242)"; null when no agent was detected (root = the requester's parent). */
  agent: string | null
  until: 'time' | 'session'
  created_at: number
  /** null for `session` tokens (no time bound). */
  expires_at: number | null
}

/**
 * Why a token stopped working, kept as an in-memory tombstone (hash → reason, time) until the daemon exits, so the
 * error can say so. `scope_removed`: its environment or project was removed or renamed.
 */
export type TokenEndReason = 'expired' | 'revoked' | 'locked' | 'session_ended' | 'scope_removed'

// ---------------------------------------------------------------------------
// Process identity (native/spike-peer/README.md; ARCHITECTURE "Process identity")

/**
 * One process of a kernel-verified chain, exactly as the helper's `peer` subcommand reports it (validated by the
 * daemon). Environment values never leave the helper: only which requested marker specs matched.
 */
export interface ProcessInfo {
  pid: number
  ppid: number
  /** Audit-token pidversion. Changes on `exec`: identifies a program image, used only for the peer capture check. */
  pidversion: number
  /** 64-bit, never reused within a boot: identifies the process. */
  uniqueid: number
  /** The uniqueid of the process's original parent (kept when launchd adopts it). */
  puniqueid: number
  /** Microseconds since the epoch. */
  start: number
  uid: number
  /** Kernel names: p_name (≤ 32 characters) and p_comm (≤ 16, the exec'd file name). Claude Code's comm is its version. */
  name: string
  comm: string
  /** proc_pidpath (symlinks resolved), null when unreadable. */
  path: string | null
  /** argv[0] as the parent chose it (a hint only), null when unreadable. */
  argv0: string | null
  /** For interpreters (AGENT_INTERPRETERS): the first argument that does not start with `-` (the script), else null. */
  script: string | null
  /**
   * 'read'; 'hidden' (an Apple platform binary, or a process started with an empty environment: no environment to
   * read, treated as unknown); 'unreadable' (other uid).
   */
  env: 'read' | 'hidden' | 'unreadable'
  /** The requested marker specs this process's environment matches; [] unless env is 'read'. */
  markers: string[]
  /** 'peer' (chain[0]); 'parent' (verified: child.ppid = pid and child.puniqueid = uniqueid); 'adopted' (launchd took
   *  the previous process after its real parent exited, as for tmux servers and nohup; the chain is still complete). */
  link: 'peer' | 'parent' | 'adopted'
}

/** Why a request's process could not be verified. Every one fails closed (ARCHITECTURE "Process identity"). */
export type UnverifiedReason =
  | 'no_helper'       // no usable helper: LOAD_SECRETS_HELPER=none, no package, hash mismatch
  | 'helper_failed'   // timeout (PEER_IDENTITY_DEADLINE_MS), crash, malformed or failed answer
  | 'pid_reused'      // chain[0] no longer has the captured pidversion
  | 'link_broken'     // a parent pid now names another process
  | 'too_deep'        // more than 64 levels

/**
 * The connecting process, as the daemon knows it. `verified: true` only from the kernel (the helper's `peer` on the
 * accepted socket, captured before the request waited on the mutex) with a complete chain. Anything else is
 * `verified: false`: treated as possibly an AI agent (no user grant covers it, no grant is created, no token is issued
 * or accepted). The client-reported `caller.pid` never decides anything.
 */
export type PeerIdentity =
  | {
      verified: true
      /** The audit token of the peer socket at capture time. */
      peer: { pid: number; pidversion: number; uid: number }
      /** Helper attestation of the socket peer's running Load Secrets window code, never a caller claim. */
      nativeWindow?: boolean
      /** chain[0] is the peer (the `secrets` CLI or the window host), then its parents, ending with launchd. ≤ 64. */
      chain: ProcessInfo[]
    }
  | { verified: false; reason: UnverifiedReason; /** One line for panels, `doctor` and the audit; never secret. */ detail: string }

/**
 * The daemon's only source of process identity. `Conn` is the connection object (the daemon uses net.Socket).
 * Implementations: the kernel one (src/native/peer.ts over the helper's `peer` subcommand) and the test fake
 * (test/fixtures/fake-peer.ts). There is no `ps` provider: client-reported pids never satisfy token binding or agent
 * detection.
 */
export interface PeerIdentityProvider<Conn = unknown> {
  readonly kind: 'kernel' | 'fake'
  /**
   * Identify the process at the other end of `conn`. Called as soon as the request line is parsed, before the request
   * waits on the mutex. Never rejects: every failure resolves `{verified: false, …}`; the peer having already gone
   * resolves `null` (the daemon then treats the client as gone). Leaves `conn` flowing (a provider that passes the
   * socket to a child process calls `socket.resume()` afterwards). `markers` are Settings.agent_env_markers.
   *
   * `callerPid` is the client-reported caller.pid: only test fakes may use it to pick an identity; a production
   * provider ignores it (it is not kernel-verified).
   */
  identify(conn: Conn, opts: { markers: readonly string[]; callerPid?: number }): Promise<PeerIdentity | null>
  /** Stop every helper process. Idempotent. */
  close(): Promise<void>
}

/**
 * Exit notification for session roots (not the authority: a token is valid only when its root is in the requester's
 * verified chain). Production: kqueue NOTE_EXIT inside the helper's long-running `watch`; tests: a fake.
 */
export interface ProcessExitWatcher {
  /** `onExit` fires once: when the process exits, or at once when it is already gone or the pid names another process. */
  watch(ref: ProcessRef, onExit: () => void): { stop(): void }
}

/** One element of a displayed process chain (panels, Sessions, audit), nearest first. */
export interface ChainItem {
  name: string          // "secrets" for the peer; the matched agent NAME for an agent; else basename(path) or comm
  pid: number
  agent: boolean
  root: boolean         // the token's session root (token panel) or false
}

/** Result of agent detection on a verified identity (pure; ARCHITECTURE "Agent detection"). */
export interface AgentDetection {
  /**
   * The detected agent, or null. `executable`: a process of the chain matched an agent_executables entry (`pid` is
   * that process). `marker`: no process matched, but a process carries a marker (`pid` null, `marker` the first spec
   * matched): the agent has no process of its own in the chain, so tokens are refused.
   */
  agent: { name: string; pid: number | null; via: 'executable' | 'marker'; marker?: string } | null
  /**
   * Where a token from this requester would be bound: the agent's process (via executable); null for a marker-only
   * agent; with no agent, the peer's parent unless it is launchd (then null).
   */
  root: (ProcessRef & { name: string; path: string | null }) | null
  chain: ChainItem[]
}

// ---------------------------------------------------------------------------
// Native helper boundary (helper protocol 2; the TS side is src/native/helper.ts)

/** Approval panel dropdown items. `custom` opens a number field and a minutes/hours pop-up bounded by `maxMinutes`. */
export type ApprovalDuration = 'once' | 'minutes:15' | 'minutes:60' | 'minutes:240' | 'until-lock' | 'custom'
/** Token panel dropdown items (no `once`). `custom`: a number field and a minutes/hours/days pop-up. */
export type TokenDurationOption = 'minutes:15' | 'minutes:60' | 'minutes:240' | 'session' | 'custom'

/** The fresh-approval panel shown before the system sheet (Touch ID, or the login password) for every fresh approval. */
export interface ApprovalPanel {
  kind: 'approval'
  op: string                       // request type
  title: string                    // one line, wording in ARCHITECTURE "Panel text"
  project: string | null           // project name (or the one being created)
  env: string | null
  names: string[]                  // panel shows 8, then "and N more"
  missing: string[]
  command: string                  // shellJoin(caller.command) or "secrets <op>"
  cwd: string                      // displayPath(caller.cwd); self-reported
  detail?: string                  // what the approval covers beyond the above (≤ 1024 characters)
  chain: ChainItem[]               // [] when not verified
  verified: boolean
  /** When !verified: why ("the native helper could not read the calling process"); the panel adds "this approval covers this request only". */
  whyUnverified?: string
  agent: string | null             // "claude (4242)" → "requested by an AI agent; this approval covers this request only"
  durations: ApprovalDuration[]    // [] → Deny / Approve only (agent, unverified, or no grant possible); else preselected 'once'
  maxMinutes: number               // MAX_GRANT_MINUTES
}

/** The token panel (`secrets request`). Names are checkboxes (all ticked; the user may untick, never add). */
export interface TokenPanel {
  kind: 'token'
  project: string
  env: string
  names: string[]
  cwd: string
  chain: ChainItem[]
  root: ChainItem                  // the session root the token will be bound to
  rootPath: string | null          // its executable path, shown on a detail line
  agent: string | null             // "claude (4242)"; null when no agent was detected (root = the requester's parent)
  label: string | null             // shown as the agent's own claim
  durations: TokenDurationOption[] // always all five
  preselect: TokenDurationOption   // from --for
  customMinutes?: number           // when preselect is 'custom': 1..maxMinutes
  maxMinutes: number               // MAX_TOKEN_MINUTES
}

export type Panel = ApprovalPanel | TokenPanel

/** What the user chose, returned with the shared secret after Touch ID. Validated again by the daemon. */
export type PanelDecision =
  | { kind: 'approval'; choice: GrantChoice }
  | { kind: 'token'; names: string[]; duration: TokenDuration }

// ---------------------------------------------------------------------------
// Window launch (CLI → src/window/launch.ts)

/** What the window selects when it opens or is brought to the front. */
export type WindowSelection =
  | { kind: 'project'; projectId: string }
  | { kind: 'create'; name: string; scope: ScopeRule }     // "Create project <name>" entry, prefilled; nothing created yet
  | { kind: 'last' }                                        // the last viewed project

export interface WindowLaunch {
  home: string                     // pathsFor(home) of the vault this window shows
  selection: WindowSelection
  /**
   * argv (node's execPath, then the agent entry) that starts the agent when the window finds none. Sent in every
   * `show`; the host saves it in pathsFor(home).windowState for later launches from the Dock or Spotlight, and runs it
   * only when its last element is the agent entry of the host's own installation (ARCHITECTURE "The window").
   */
  agentCommand: string[]
}

// ---------------------------------------------------------------------------
// Audit

export type AuditOutcome =
  | 'prompt'    // fresh approval happened (Touch ID or passphrase)
  | 'grant'     // covered by a live user grant (grant_id set)
  | 'token'     // covered by an agent token (token_id set)
  | 'denied'    // wrong passphrase, panel denied/cancelled/timed out, client gone
  | 'missing'   // strict run refused before any authorization
  | 'error'     // any other error (detail = code)
  | 'none'      // nothing to decrypt or write

export interface AuditEntry {
  ts: string
  op: string                // Request['type'], or 'lock' / 'token_end' for agent-initiated events
  pid: number               // the peer's pid (verified when `verified`), else caller.pid
  client?: 'cli' | 'window' // caller.client (self-reported)
  project: string | null    // project name at the time
  env: string | null
  cwd: string
  repo: string | null
  command: string[]
  names: string[]
  outcome: AuditOutcome
  grant_id?: string
  token_id?: string
  agent?: string            // "claude (4242)"
  chain?: string            // "secrets ← bash ← claude (4242) ← zsh ← iTerm2"
  verified?: boolean
  detail?: string
}

// ---------------------------------------------------------------------------
// Errors

export type ErrorCode =
  | 'no_vault'            // setup has not been run
  | 'vault_exists'
  | 'needs_migration'     // the vault file is format 1: `secrets migrate`
  | 'bad_passphrase'
  | 'tampered'            // MAC mismatch, GCM failure, invalid protector params, or revision rollback
  | 'no_project'          // cwd resolves to no project and none was named
  | 'no_env'              // no environment given and the project has no default
  | 'unknown_env'
  | 'ambiguous'           // cwd matches several projects equally
  | 'not_found'
  | 'exists'
  | 'missing'             // --strict run with a missing entry
  | 'invalid_name'
  | 'invalid_scope'
  | 'nested_env_mismatch'
  | 'cancelled'           // the user aborted a prompt
  | 'denied'              // a panel or the system sheet was denied, cancelled or timed out
  | 'no_auth_method'      // no way to ask the user (no panel path, no terminal)
  | 'no_gui'              // the window or a token panel needs this Mac's screen
  | 'token_invalid'       // SECRETS_TOKEN unknown, expired, revoked, ended, from another session, or unverifiable
  | 'token_mismatch'      // a valid token that does not cover this run
  | 'agent_unavailable'
  | 'io'
  | 'invalid_request'
  | 'internal'

export class SecretsError extends Error {
  constructor(
    public readonly code: ErrorCode,
    message: string,
    /** Each hint is a pasteable shell command, optionally followed by two spaces and `# note`. */
    public readonly hints: string[] = [],
  ) {
    super(message)
    this.name = 'SecretsError'
  }
}

/** Process exit codes. `run` otherwise mirrors the child (128 + signal when signalled). */
export const EXIT = {
  ok: 0,
  error: 1,
  usage: 2,
  no_env: 3,            // no project or no environment selected
  denied: 4,
  no_auth_method: 5,    // no way to approve: no panel path and no terminal, or the screen is needed (no_gui)
  missing_strict: 6,
  token_invalid: 7,
  token_mismatch: 8,
  cancelled: 130,
} as const

/** The only ErrorCode → exit code mapping. */
export function exitCodeFor(code: ErrorCode): number {
  switch (code) {
    case 'no_env': case 'no_project': return EXIT.no_env
    case 'bad_passphrase': case 'denied': return EXIT.denied
    case 'no_auth_method': case 'no_gui': return EXIT.no_auth_method
    case 'missing': return EXIT.missing_strict
    case 'token_invalid': return EXIT.token_invalid
    case 'token_mismatch': return EXIT.token_mismatch
    case 'cancelled': return EXIT.cancelled
    case 'invalid_name': case 'invalid_scope': case 'invalid_request':
    case 'unknown_env': case 'nested_env_mismatch': return EXIT.usage
    default: return EXIT.error
  }
}
