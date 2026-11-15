/**
 * The native macOS helper `load-secrets-helper`, TypeScript side of helper protocol 2 (ARCHITECTURE §12; v1 basics in
 * docs/m2-design.md §3 and §8): Secure Enclave key creation, the approval and token panels followed by the system
 * sheet, lock/sleep notifications with session-root exit watches, the concealed pasteboard write, and the kernel
 * identity of a socket's peer. One process per call; one JSON request on stdin, one JSON line on stdout.
 *
 * - Resolution (findHelper) never reads a path from the environment or from a client, and never uses Node's module
 *   resolution (which honours NODE_PATH and ~/.node_modules): `LOAD_SECRETS_HELPER=none` disables the helper,
 *   anything else is ignored. Candidates, each realpath'd, in order: the package `@load-secrets/darwin-<arch>` in our
 *   own package root's node_modules, the same package hoisted next to our package root in the same node_modules, and
 *   the dev build `<repo>/native/helper/bin/load-secrets-helper`. A package binary is accepted only when its SHA-256
 *   is the one native/helper/build.sh recorded for that arch in helper-hashes.ts, and that hash is checked again
 *   before every spawn; the dev build is exempt only while its real path is inside this repo's native/helper/bin.
 * - Every child gets helperEnv() (run/spawn.ts), never process.env: inside `secrets run -- zsh` that holds every
 *   injected value. `HelperOptions.extraEnv` adds FAKE_HELPER_* variables for the test fake only (any other name is
 *   refused); it is a constructor option set by code, never from a request, a file or the environment.
 * - Every response is validated by hand: wrong type, missing field, non-canonical base64, a wrong length or an out of
 *   range number is `{type:'error', code:'internal'}`, as are a crash, a spawn failure and a timeout. The helper's own
 *   error codes (§8.7 plus `untrusted_launcher` and `peer_unavailable`) pass through. Key material comes back as
 *   Buffers the caller zeroes.
 * - Panels are sent sanitized (§12.1): strings made well-formed, stripped of control and bidi-override characters
 *   (a process name cannot fake a panel line) and clipped to the helper's limits; an unverified or agent requester
 *   gets no durations whatever the caller built. A decision is checked against the panel that was sent.
 * - Nothing here logs. Failure messages name subcommands and fields, never values.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import type net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  ApprovalDuration, ApprovalPanel, ChainItem, GrantChoice, Panel, PanelDecision, ProcessInfo, TokenDuration,
  TokenDurationOption, TokenPanel,
} from '../types.js'
import {
  DURATION_PRESETS, MAX_AGENT_MARKERS, MAX_GRANT_MINUTES, MAX_LABEL_CHARS, MAX_TOKEN_MINUTES, PANEL_TIMEOUT_S,
  PEER_IDENTITY_DEADLINE_MS, SecretsError,
} from '../types.js'
import { helperEnv } from '../run/spawn.js'
import { P256_SCALAR_BYTES, decodeBase64, isP256PublicKey, padScalar, zero } from '../crypto/index.js'
import { HELPER_SHA256 } from './helper-hashes.js'

export const HELPER_BINARY = 'load-secrets-helper'
/** The helper protocol this module speaks (`version.protocol`). */
export const HELPER_PROTOCOL = 2
/** `se-agree.reason` limit (§8.3): 1-120 characters. */
export const REASON_MAX_CHARS = 120
/** `se-agree.timeout_s` the agent passes. */
export const SE_AGREE_DEFAULT_TIMEOUT_S = PANEL_TIMEOUT_S
/** The Swift side refuses larger key blobs (§8 / README `bad_length`). */
export const MAX_KEY_BLOB_BYTES = 8 * 1024
/** `peer`: at most this many marker specs (MAX_AGENT_MARKERS), each at most MARKER_SPEC_MAX_BYTES. */
export const MAX_MARKER_SPECS = MAX_AGENT_MARKERS
export const MARKER_SPEC_MAX_BYTES = 256
/** A marker spec: `NAME` (present) or `NAME=VALUE` (exactly equal). */
export const MARKER_SPEC_RE = /^[A-Za-z_][A-Za-z0-9_]*(?:=[^\u0000-\u001f\u007f]*)?$/
/** `watch_pid` ids: what helperExitWatcher generates, and what the helper echoes in `proc_exit`. */
export const WATCH_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

/** The approval panel's dropdown items, in display order. */
export const APPROVAL_DURATIONS: readonly ApprovalDuration[] = ['once', 'minutes:15', 'minutes:60', 'minutes:240', 'until-lock', 'custom']
/** The token panel's dropdown items: always exactly these five, in this order. */
export const TOKEN_DURATION_OPTIONS: readonly TokenDurationOption[] = ['minutes:15', 'minutes:60', 'minutes:240', 'session', 'custom']

/**
 * Panel limits the helper enforces (`bad_request` otherwise; ARCHITECTURE §12.1), in characters. The TypeScript side
 * clips to these (the command to 4096 as in v1, below the helper's 16384) and refuses what it cannot clip.
 */
export const PANEL_LIMITS = {
  op: 64, title: 256, project: 256, env: 256, name: 1024, names: 256, command: 16384, cwd: 4096, detail: 1024,
  whyUnverified: 1024, agent: 256, label: 256, chainName: 256, rootPath: 4096, chain: 32,
} as const

/** Backstop after timeout_s for se-agree: the helper answers `denied/timeout` itself well before. */
const SE_AGREE_KILL_GRACE_MS = 10_000
/** Non-interactive calls (version, available, se-create, test-agree, copy's `ok`). */
const CALL_TIMEOUT_MS = 10_000
/** After a one-shot call answered, how long the process may linger before it is killed. */
const LINGER_MS = 2_000
/** After watch's stdin is closed, how long it may take to exit before it is killed. */
const WATCH_STOP_MS = 2_000
/** After an aborted call got SIGTERM (se-agree closes its panel and sheet on it), SIGKILL as a backstop. */
const ABORT_KILL_MS = 1_000
const MAX_LINE_BYTES = 64 * 1024
const MAX_STDERR_BYTES = 2048
const MAX_MESSAGE_CHARS = 300
/** The command shown in the panel (the helper accepts up to PANEL_LIMITS.command). */
const PANEL_COMMAND_CHARS = 4096
const EXTRA_ENV_NAME = /^FAKE_HELPER_[A-Z0-9_]+$/

// ---------------------------------------------------------------------------
// Types

/** The helper's fixed error codes. Spawn failures, crashes, timeouts and malformed answers are `internal`. */
export type HelperErrorCode =
  | 'usage' | 'unknown_subcommand' | 'bad_request' | 'request_too_large' | 'bad_base64' | 'bad_length'
  | 'bad_public_key' | 'bad_private_key' | 'bad_key_blob' | 'bad_utf8' | 'se_unavailable' | 'no_gui'
  | 'access_control' | 'se_create_failed' | 'auth_failed' | 'agreement_failed' | 'pasteboard_failed'
  | 'snapshot_failed' | 'internal' | 'untrusted_launcher' | 'peer_unavailable'

export const HELPER_ERROR_CODES: readonly HelperErrorCode[] = [
  'usage', 'unknown_subcommand', 'bad_request', 'request_too_large', 'bad_base64', 'bad_length',
  'bad_public_key', 'bad_private_key', 'bad_key_blob', 'bad_utf8', 'se_unavailable', 'no_gui',
  'access_control', 'se_create_failed', 'auth_failed', 'agreement_failed', 'pasteboard_failed',
  'snapshot_failed', 'internal', 'untrusted_launcher', 'peer_unavailable',
]

export interface HelperFailure { type: 'error'; code: HelperErrorCode; message: string }
export interface HelperVersion { type: 'version'; version: string; protocol: number }
export type Biometry = 'touchID' | 'none' | 'other'
/** `se && gui` is what the agent needs; biometry may be `none` while the password fallback still works (§8.9). */
export interface HelperAvailability { type: 'available'; se: boolean; biometry: Biometry; gui: boolean }
/** `keyBlob` stays base64 (it is stored as is in the vault); `publicKey` is the 65-byte X9.63 point. */
export interface HelperSeKey { type: 'se_key'; keyBlob: string; publicKey: Buffer }
/**
 * `sharedSecret` is 32 bytes: zero it when done. `decision` is what the user chose in the panel, already checked
 * against the panel that was sent (an approval choice the panel did not offer comes back as once; the daemon still
 * validates it again, §9.2/§9.5). test-agree (no panel) answers an approval of once.
 */
export interface HelperShared { type: 'shared'; sharedSecret: Buffer; decision: PanelDecision }
export type DenialReason = 'user' | 'cancelled' | 'timeout'
export interface HelperDenied { type: 'denied'; why: DenialReason }
export type SeAgreeResult = HelperShared | HelperDenied | HelperFailure
export interface HelperOk { type: 'ok' }

/** The audit token of the peer socket, as `peer` reports it. Only pid, pidversion and euid are required. */
export interface PeerToken {
  pid: number
  pidversion: number
  euid: number
  egid?: number
  ruid?: number
  rgid?: number
  auid?: number
  asid?: number
}
export type PeerIncompleteReason = 'peer_gone' | 'pid_reused' | 'link_broken' | 'too_deep'
/**
 * A structurally valid `peer` answer (parsePeerAnswer): every number and string bounded, every field typed. The
 * semantic checks of ARCHITECTURE §8.1 (pidversion of chain[0], links, launchd last, markers ⊆ sent, own euid) are
 * native/peer.ts's validatePeerAnswer. An incomplete answer carries no chain (whatever came is dropped).
 */
export type PeerAnswer =
  | { type: 'peer'; complete: true; reason: null; peer: PeerToken; chain: ProcessInfo[]; nativeWindow?: boolean }
  | { type: 'peer'; complete: false; reason: PeerIncompleteReason; peer: null; chain: [] }

export type WatchEvent =
  | 'screen_locked' | 'screen_unlocked' | 'will_sleep' | 'did_wake' | 'session_resigned' | 'session_active'
export const WATCH_EVENTS: readonly WatchEvent[] = [
  'screen_locked', 'screen_unlocked', 'will_sleep', 'did_wake', 'session_resigned', 'session_active',
]
/** `proc_exit.why`: `exit` (NOTE_EXIT fired), `gone` (already gone, or the pid names another process). */
export type ProcExitWhy = 'exit' | 'gone'
export interface WatchExit { code: number | null; signal: NodeJS.Signals | null }
export interface HelperWatch {
  /** true once the `ready` line arrived; false when the helper failed or exited first. */
  ready: Promise<boolean>
  /** Close stdin (the helper exits 0 at EOF); SIGKILL after 2 s as a backstop. Idempotent. */
  stop(): void
  /** Resolves when the process has exited, for whatever reason. */
  exited: Promise<WatchExit>
  /**
   * Watch a process for exit (`watch_pid`): `id` (WATCH_ID_RE) is echoed by `proc_exit`. Lines written before `ready`
   * are queued and sent once it arrives. false: invalid arguments, or this watch has ended (nothing will fire).
   */
  watchPid(id: string, pid: number, uniqueid: number): boolean
  /** `unwatch_pid`; false when `id` is not watched here. */
  unwatchPid(id: string): boolean
  /** Called once per watched id on its `proc_exit` (unknown ids and malformed lines are ignored). Set by the owner. */
  onProcExit: ((id: string, why: ProcExitWhy) => void) | null
}

export interface SeAgreeRequest {
  keyBlob: string            // the protector's base64 key_blob
  peerPublicKey: Buffer      // the protector's wrapped.ephemeral_pub, 65 bytes
  reason: string             // buildReason(...); truncated to 120 characters here
  /** The approval panel or the token panel (§12.3), sanitized here (panelForWire). Required in protocol 2. */
  panel: Panel
  /** Native-only direct system authentication; the helper independently reattests this process image. */
  windowAuth?: { pid: number; pidversion: number; uniqueid: number; start: number }
  timeoutS?: number          // default 60; the child is killed after timeoutS + 10 s
  /**
   * The request's client went away. On abort the child gets SIGTERM (the helper closes its panel and the system sheet
   * and exits), SIGKILL 1 s later as a backstop, and the call answers `denied/cancelled` at once.
   */
  signal?: AbortSignal
}

export interface CopyOptions {
  /** Tests only: a private named pasteboard instead of the general one (`Apple…` names are refused). */
  pasteboard?: string
}

export interface PeerOptions {
  /** Aborting kills the `peer` child and answers `internal` (the provider maps that to helper_failed). */
  signal?: AbortSignal
}

export interface HelperOptions {
  /** Added to helperEnv() for every child. Tests only: names must match FAKE_HELPER_*. */
  extraEnv?: Readonly<Record<string, string>>
  /**
   * The binary's expected SHA-256 (hex), checked before every spawn: a mismatch fails the call (`internal`) without
   * running anything. Default: the hash findHelper() verified for this path (a package binary), else none (the dev
   * build, a test fixture).
   */
  sha256?: string
  /** Deadline for the non-interactive calls, default 10 s. */
  timeoutMs?: number
  /** se-agree backstop after timeout_s, default 10 s (tests shorten it). */
  killGraceMs?: number
  /** Deadline for `peer`, default PEER_IDENTITY_DEADLINE_MS (tests shorten it). */
  peerTimeoutMs?: number
}

// ---------------------------------------------------------------------------
// Text helpers

/** Replace lone UTF-16 surrogates with U+FFFD so the JSON the helper decodes is valid Unicode. */
function wellFormed(s: string): string {
  return s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�')
}

/** At most `max` code points (never more Swift Characters), ending in an ellipsis when cut. */
function clip(s: string, max: number): string {
  const points = Array.from(s)
  if (points.length <= max) return s
  return points.slice(0, Math.max(0, max - 1)).join('') + '…'
}

/**
 * C0/C1 controls, DEL and the bidi controls (embeddings, overrides, isolates, marks): a process or file name that
 * carries one could break a panel line or reorder what it shows. Each becomes U+FFFD.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY = /[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g

/** One panel line: a string, well-formed, without control or bidi characters, at most `max` characters. */
function line(s: unknown, max: number): string {
  return clip(wellFormed(typeof s === 'string' ? s : '').replace(UNSAFE_DISPLAY, '�'), max)
}

/**
 * The `se-agree` reason as the helper accepts it (§8.3): well-formed, at most 120 characters, cut with an
 * ellipsis ("…" counts as one). Counted in code points, which is never fewer than the Characters Swift counts.
 */
export function truncateReason(s: string): string {
  return clip(wellFormed(String(s)).replace(UNSAFE_DISPLAY, ' '), REASON_MAX_CHARS)
}

const ENTRY_WRITE_OPS: ReadonlySet<string> = new Set(['set', 'import', 'update_entry', 'remove', 'rename'])
const ENROL_OPS: ReadonlySet<string> = new Set(['setup', 'protector_enroll'])

export interface ReasonParts {
  op: string                       // request type; 'token_request' for the token panel
  project: string | null           // project name (or the one being created); null for vault-wide ops
  env: string | null
  count: number                    // run, export, token_request: the secrets decrypted or requested
  name?: string                    // get: the entry
  purpose?: 'reveal' | 'copy'      // get
  command?: string                 // run: shellJoin(caller.command)
}

function plural(n: number): string {
  return `${n} secret${n === 1 ? '' : 's'}`
}

/**
 * The text of the system sheet (ARCHITECTURE §12.3), already truncated to 120 characters:
 *   run     `unlock 2 secrets from api [staging] for npm test` (no command: `for secrets run`)
 *   get     `reveal DB_URL from api [prod]` / `copy DB_URL from api [prod]`
 *   export  `export 3 secrets from api [dev]`
 *   writes  `change secrets in api [dev]` (set, import, update_entry, remove, rename)
 *   admin   `change api`; settings_update `change load-secrets settings`; migrate `migrate the vault`
 *   token   `allow a token for 2 secrets from api [staging]`
 *   enrol   `confirm Touch ID for load-secrets` (setup, protector_enroll)
 */
export function buildReason(p: ReasonParts): string {
  if (ENROL_OPS.has(p.op)) return 'confirm Touch ID for load-secrets'
  if (p.op === 'settings_update') return 'change load-secrets settings'
  if (p.op === 'migrate') return 'migrate the vault'
  const project = typeof p.project === 'string' && p.project !== '' ? p.project : 'load-secrets'
  const where = `${project}${typeof p.env === 'string' && p.env !== '' ? ` [${p.env}]` : ''}`
  const n = Number.isInteger(p.count) && p.count >= 0 ? p.count : 0
  switch (p.op) {
    case 'run': {
      const target = p.command !== undefined && p.command.length > 0 ? p.command : 'secrets run'
      return truncateReason(`unlock ${plural(n)} from ${where} for ${target}`)
    }
    case 'get':
      return truncateReason(`${p.purpose === 'copy' ? 'copy' : 'reveal'} ${p.name ?? 'a secret'} from ${where}`)
    case 'export':
      return truncateReason(`export ${plural(n)} from ${where}`)
    case 'token_request':
      return truncateReason(`allow a token for ${plural(n)} from ${where}`)
    default:
      if (ENTRY_WRITE_OPS.has(p.op)) return truncateReason(`change secrets in ${where}`)
      return truncateReason(`change ${project}`)
  }
}

/** The token panel's preselection for an agent's `--for` (TokenPanel.preselect / customMinutes). */
export function tokenPreselect(d: TokenDuration): { preselect: TokenDurationOption; customMinutes?: number } {
  if (d.type === 'session') return { preselect: 'session' }
  if (DURATION_PRESETS.includes(d.minutes)) return { preselect: `minutes:${d.minutes}` as TokenDurationOption }
  return { preselect: 'custom', customMinutes: d.minutes }
}

// ---------------------------------------------------------------------------
// Panels on the wire (§12.1)

type Json = Record<string, unknown>

function asObject(v: unknown): Json | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Json) : null
}

function isPid(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 99_999
}

function lines(xs: unknown, max: number): string[] {
  const out: string[] = []
  for (const x of Array.isArray(xs) ? xs : []) {
    const s = line(x, max)
    if (s !== '' && !out.includes(s)) out.push(s)
  }
  return out
}

/** A ChainItem as sent, or null when its pid is not a pid. An empty name becomes `?`. */
function chainItemForWire(c: unknown): ChainItem | null {
  const o = asObject(c)
  if (o === null || !isPid(o['pid'])) return null
  return { name: line(o['name'], PANEL_LIMITS.chainName) || '?', pid: o['pid'], agent: o['agent'] === true, root: o['root'] === true }
}

function chainForWire(xs: unknown): ChainItem[] {
  const out: ChainItem[] = []
  for (const c of Array.isArray(xs) ? xs : []) {
    const item = chainItemForWire(c)
    if (item !== null) out.push(item)
  }
  return out.slice(0, PANEL_LIMITS.chain)
}

function nullableLine(s: unknown, max: number): string | null {
  if (s === null || s === undefined) return null
  const v = line(s, max)
  return v === '' ? null : v
}

/**
 * The approval panel as sent: every field present (`detail` and `whyUnverified` only when non-empty), strings
 * cleaned and clipped, names and missing deduplicated (at most 256 each). Least privilege whatever the caller built:
 * an unverified panel has an empty chain and no durations; a panel naming an agent has no durations; durations are
 * distinct ApprovalDuration members in display order; maxMinutes is MAX_GRANT_MINUTES.
 */
function approvalPanelForWire(p: ApprovalPanel): ApprovalPanel {
  const chain = chainForWire(p.chain)
  const verified = p.verified === true && chain.length > 0
  const agent = nullableLine(p.agent, PANEL_LIMITS.agent)
  const wanted = Array.isArray(p.durations) ? p.durations : []
  const durations = verified && agent === null ? APPROVAL_DURATIONS.filter(d => wanted.includes(d)) : []
  const out: ApprovalPanel = {
    kind: 'approval',
    op: line(p.op, PANEL_LIMITS.op) || 'request',
    title: line(p.title, PANEL_LIMITS.title) || 'load-secrets',
    project: nullableLine(p.project, PANEL_LIMITS.project),
    env: nullableLine(p.env, PANEL_LIMITS.env),
    names: lines(p.names, PANEL_LIMITS.name).slice(0, PANEL_LIMITS.names),
    missing: lines(p.missing, PANEL_LIMITS.name).slice(0, PANEL_LIMITS.names),
    command: line(p.command, PANEL_COMMAND_CHARS),
    cwd: line(p.cwd, PANEL_LIMITS.cwd),
    chain: verified ? chain : [],
    verified,
    agent,
    durations,
    maxMinutes: MAX_GRANT_MINUTES,
  }
  const detail = typeof p.detail === 'string' ? line(p.detail.trim(), PANEL_LIMITS.detail) : ''
  if (detail !== '') out.detail = detail
  if (!verified) out.whyUnverified = line(p.whyUnverified, PANEL_LIMITS.whyUnverified) || 'the calling process could not be verified'
  return out
}

/**
 * The token panel as sent, or why it cannot be (refused before anything runs: no project or environment, no names,
 * more than 256 names, a chain shorter than 2, no valid root). durations are always the five options; an unknown
 * preselect becomes 1 hour; customMinutes is sent only with `custom` and must be in 1..MAX_TOKEN_MINUTES.
 */
function tokenPanelForWire(p: TokenPanel): TokenPanel | string {
  const project = line(p.project, PANEL_LIMITS.project)
  const env = line(p.env, PANEL_LIMITS.env)
  if (project === '' || env === '') return 'the token panel needs a project and an environment'
  const names = lines(p.names, PANEL_LIMITS.name)
  if (names.length === 0) return 'the token panel needs at least one name'
  if (names.length > PANEL_LIMITS.names) return `the token panel shows at most ${PANEL_LIMITS.names} names`
  const chain = chainForWire(p.chain)
  if (chain.length < 2) return 'the token panel needs the requester\'s chain'
  const root = chainItemForWire(p.root)
  if (root === null) return 'the token panel needs its session root'
  let preselect: TokenDurationOption = TOKEN_DURATION_OPTIONS.includes(p.preselect) ? p.preselect : 'minutes:60'
  const custom = p.customMinutes
  const customOk = typeof custom === 'number' && Number.isInteger(custom) && custom >= 1 && custom <= MAX_TOKEN_MINUTES
  if (preselect === 'custom' && !customOk) preselect = 'minutes:60'
  const label = nullableLine(p.label, Math.min(PANEL_LIMITS.label, MAX_LABEL_CHARS))
  const out: TokenPanel = {
    kind: 'token',
    project,
    env,
    names,
    cwd: line(p.cwd, PANEL_LIMITS.cwd),
    chain,
    root,
    rootPath: nullableLine(p.rootPath, PANEL_LIMITS.rootPath),
    agent: nullableLine(p.agent, PANEL_LIMITS.agent),
    label,
    durations: [...TOKEN_DURATION_OPTIONS],
    preselect,
    maxMinutes: MAX_TOKEN_MINUTES,
  }
  if (preselect === 'custom') out.customMinutes = custom as number
  return out
}

/** The panel exactly as se-agree sends it, or why it cannot be sent (the call then fails `bad_request`, nothing runs). */
export function panelForWire(p: Panel): Panel | string {
  const o = asObject(p)
  if (o === null) return 'the panel must be an object'
  if (o['kind'] === 'approval') return approvalPanelForWire(p as ApprovalPanel)
  if (o['kind'] === 'token') return tokenPanelForWire(p as TokenPanel)
  return 'unknown panel kind'
}

function isSafeCount(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n)
}

/**
 * The decision of a `shared` answer checked against the panel that was sent (§12.1), or null when malformed (the
 * call then fails `internal`, after Touch ID: nothing is approved).
 * - approval: `{kind:'approval', choice}` with choice once | minutes (a safe integer ≥ 1) | until-lock; a choice the
 *   panel did not offer (a preset not listed, minutes other than a listed preset without `custom` or above
 *   maxMinutes, until-lock not listed) is downgraded to once: least privilege, never an error after Touch ID.
 * - token: `{kind:'token', names, duration}` with names a non-empty, duplicate-free subset of the panel's names and
 *   duration minutes 1..MAX_TOKEN_MINUTES or session; anything else is malformed (nothing is issued).
 */
export function parseDecision(raw: unknown, panel: Panel): PanelDecision | null {
  const o = asObject(raw)
  if (o === null || o['kind'] !== panel.kind) return null
  if (panel.kind === 'approval') {
    const c = asObject(o['choice'])
    if (c === null) return null
    const once: PanelDecision = { kind: 'approval', choice: { type: 'once' } }
    let choice: GrantChoice
    switch (c['type']) {
      case 'once':
        return once
      case 'until-lock':
        choice = { type: 'until-lock' }
        return panel.durations.includes('until-lock') ? { kind: 'approval', choice } : once
      case 'minutes': {
        const m = c['minutes']
        if (!isSafeCount(m) || m < 1) return null
        const preset = DURATION_PRESETS.includes(m) && panel.durations.includes(`minutes:${m}` as ApprovalDuration)
        const custom = panel.durations.includes('custom') && m <= Math.min(panel.maxMinutes, MAX_GRANT_MINUTES)
        return preset || custom ? { kind: 'approval', choice: { type: 'minutes', minutes: m } } : once
      }
      default:
        return null
    }
  }
  const names = o['names']
  if (!Array.isArray(names) || names.length === 0) return null
  const seen = new Set<string>()
  for (const n of names) {
    if (typeof n !== 'string' || !panel.names.includes(n) || seen.has(n)) return null
    seen.add(n)
  }
  const d = asObject(o['duration'])
  if (d === null) return null
  let duration: TokenDuration
  if (d['type'] === 'session') {
    duration = { type: 'session' }
  } else if (d['type'] === 'minutes' && isSafeCount(d['minutes']) && d['minutes'] >= 1 && d['minutes'] <= MAX_TOKEN_MINUTES) {
    duration = { type: 'minutes', minutes: d['minutes'] }
  } else {
    return null
  }
  return { kind: 'token', names: [...names] as string[], duration }
}

// ---------------------------------------------------------------------------
// `peer` answers

const U32 = 0xFFFF_FFFF
const MAX_CHAIN = 64
const MAX_INFO_STRING_BYTES = 1024
const MAX_MARKERS_PER_ITEM = 32
const PEER_REASONS: readonly PeerIncompleteReason[] = ['peer_gone', 'pid_reused', 'link_broken', 'too_deep']

function intIn(n: unknown, min: number, max: number): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= min && n <= max
}

function boundedString(s: unknown): s is string {
  return typeof s === 'string' && Buffer.byteLength(s, 'utf8') <= MAX_INFO_STRING_BYTES
}

/** `null` or absent → null; a bounded string → itself; else undefined (invalid). */
function nullableString(s: unknown): string | null | undefined {
  if (s === null || s === undefined) return null
  return boundedString(s) ? s : undefined
}

function processInfo(raw: unknown, i: number): ProcessInfo | string {
  const o = asObject(raw)
  if (o === null) return `chain[${i}] is not an object`
  if (!isPid(o['pid'])) return `chain[${i}].pid`
  if (!intIn(o['ppid'], 0, 99_999)) return `chain[${i}].ppid`
  if (!intIn(o['pidversion'], 0, U32)) return `chain[${i}].pidversion`
  for (const k of ['uniqueid', 'puniqueid', 'start'] as const) {
    if (!intIn(o[k], 0, Number.MAX_SAFE_INTEGER)) return `chain[${i}].${k}`
  }
  if (!intIn(o['uid'], 0, U32)) return `chain[${i}].uid`
  if (!boundedString(o['name'])) return `chain[${i}].name`
  if (!boundedString(o['comm'])) return `chain[${i}].comm`
  const p = nullableString(o['path'])
  const argv0 = nullableString(o['argv0'])
  const script = nullableString(o['script'])
  if (p === undefined) return `chain[${i}].path`
  if (argv0 === undefined) return `chain[${i}].argv0`
  if (script === undefined) return `chain[${i}].script`
  const env = o['env']
  if (env !== 'read' && env !== 'hidden' && env !== 'unreadable') return `chain[${i}].env`
  const markers = o['markers']
  if (!Array.isArray(markers) || markers.length > MAX_MARKERS_PER_ITEM || !markers.every(boundedString)) return `chain[${i}].markers`
  const link = o['link']
  if (link !== 'peer' && link !== 'parent' && link !== 'adopted') return `chain[${i}].link`
  return {
    pid: o['pid'], ppid: o['ppid'], pidversion: o['pidversion'], uniqueid: o['uniqueid'] as number,
    puniqueid: o['puniqueid'] as number, start: o['start'] as number, uid: o['uid'], name: o['name'], comm: o['comm'],
    path: p, argv0, script, env, markers: [...markers] as string[], link,
  }
}

/**
 * The structural half of `peer` answer validation: `{type:'peer', complete, reason, peer, chain}` with every integer
 * and string bounded (pids 1..99999, ppid 0..99999, uids and pidversion 32-bit, uniqueid/puniqueid/start safe
 * integers, strings ≤ 1024 bytes, chain 2..64 items, ≤ 32 markers per item, `env` and `link` from their sets;
 * absent `path`/`argv0`/`script` read as null). A complete answer needs `reason` null; an incomplete one a known
 * reason (its peer and chain are dropped). Unknown keys are ignored. Returns why it is invalid, as a field path.
 */
export function parsePeerAnswer(raw: unknown): { ok: true; answer: PeerAnswer } | { ok: false; why: string } {
  const o = asObject(raw)
  if (o === null || o['type'] !== 'peer') return { ok: false, why: 'type' }
  if (typeof o['complete'] !== 'boolean') return { ok: false, why: 'complete' }
  if (!o['complete']) {
    const reason = o['reason']
    if (typeof reason !== 'string' || !(PEER_REASONS as readonly string[]).includes(reason)) return { ok: false, why: 'reason' }
    return { ok: true, answer: { type: 'peer', complete: false, reason: reason as PeerIncompleteReason, peer: null, chain: [] } }
  }
  if (o['reason'] !== null && o['reason'] !== undefined) return { ok: false, why: 'reason' }
  const t = asObject(o['peer'])
  if (t === null) return { ok: false, why: 'peer' }
  if (!isPid(t['pid'])) return { ok: false, why: 'peer.pid' }
  if (!intIn(t['pidversion'], 0, U32)) return { ok: false, why: 'peer.pidversion' }
  if (!intIn(t['euid'], 0, U32)) return { ok: false, why: 'peer.euid' }
  const peer: PeerToken = { pid: t['pid'], pidversion: t['pidversion'], euid: t['euid'] }
  for (const k of ['egid', 'ruid', 'rgid', 'auid'] as const) {
    if (t[k] === undefined) continue
    if (!intIn(t[k], 0, U32)) return { ok: false, why: `peer.${k}` }
    peer[k] = t[k] as number
  }
  if (t['asid'] !== undefined) {
    if (!intIn(t['asid'], -0x8000_0000, U32)) return { ok: false, why: 'peer.asid' }
    peer.asid = t['asid'] as number
  }
  const chain = o['chain']
  if (!Array.isArray(chain) || chain.length < 2 || chain.length > MAX_CHAIN) return { ok: false, why: 'chain' }
  const items: ProcessInfo[] = []
  for (const [i, c] of chain.entries()) {
    const item = processInfo(c, i)
    if (typeof item === 'string') return { ok: false, why: item }
    items.push(item)
  }
  if (o['nativeWindow'] !== undefined && typeof o['nativeWindow'] !== 'boolean') return { ok: false, why: 'nativeWindow' }
  return { ok: true, answer: { type: 'peer', complete: true, reason: null, peer, chain: items,
    ...(o['nativeWindow'] === true ? { nativeWindow: true } : {}) } }
}

/** null when `markers` can be sent to `peer` (≤ 32 specs, each MARKER_SPEC_RE and ≤ 256 bytes); else why not. */
export function markerSpecsProblem(markers: readonly string[]): string | null {
  if (!Array.isArray(markers)) return 'markers must be a list'
  if (markers.length > MAX_MARKER_SPECS) return `at most ${MAX_MARKER_SPECS} marker specs`
  for (const m of markers) {
    if (typeof m !== 'string' || !MARKER_SPEC_RE.test(m) || Buffer.byteLength(m, 'utf8') > MARKER_SPEC_MAX_BYTES) {
      return 'invalid marker spec'
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Resolution

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false
    fs.accessSync(p, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** Hex SHA-256 of a file's bytes, or null when it cannot be read. */
export function sha256File(p: string): string | null {
  try {
    return createHash('sha256').update(fs.readFileSync(p)).digest('hex')
  } catch {
    return null
  }
}

/** Real paths of package binaries findHelper() verified, with their hash: Helper checks it again before every spawn. */
const verified = new Map<string, string>()

export interface HelperBinary {
  /** The binary's real path (what is spawned). */
  path: string
  /** Its verified SHA-256 for a package binary; null for the dev build (exempt). */
  sha256: string | null
  /** Where it was found. */
  source: 'package' | 'hoisted' | 'dev'
}

export interface FindHelperOptions {
  /** Tests: the hash table, npm arch → hex SHA-256. Default HELPER_SHA256 (written by native/helper/build.sh). */
  hashes?: Readonly<Record<string, string>>
}

/** The package root of the module at `from`: two levels above src/native/helper.ts or dist/native/helper.js. */
function packageRootOf(from: string): string {
  return path.resolve(path.dirname(fileURLToPath(from)), '..', '..')
}

/** `<dir>/@load-secrets/darwin-<arch>/bin/load-secrets-helper`. */
function packageBinary(nodeModules: string): string {
  return path.join(nodeModules, '@load-secrets', `darwin-${process.arch}`, 'bin', HELPER_BINARY)
}

function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

/**
 * The candidates, in order, never through Node's module resolution: our own `<root>/node_modules/@load-secrets/…`,
 * the hoisted sibling when `<root>` itself sits in a node_modules folder (`…/node_modules/load-secrets` →
 * `…/node_modules/@load-secrets/…`, also for a scoped parent), and the dev build `<root>/native/helper/bin`.
 */
function helperCandidates(root: string): { path: string; source: HelperBinary['source'] }[] {
  const out: { path: string; source: HelperBinary['source'] }[] = [{ path: packageBinary(path.join(root, 'node_modules')), source: 'package' }]
  const parent = path.dirname(root)
  if (path.basename(parent) === 'node_modules') {
    out.push({ path: packageBinary(parent), source: 'hoisted' })
  } else if (path.basename(parent).startsWith('@') && path.basename(path.dirname(parent)) === 'node_modules') {
    out.push({ path: packageBinary(path.dirname(parent)), source: 'hoisted' })
  }
  out.push({ path: path.join(root, 'native', 'helper', 'bin', HELPER_BINARY), source: 'dev' })
  return out
}

/**
 * The helper binary with how it was verified, or null (docs/m2-design.md §4, as fixed after the milestone-2 review):
 * `LOAD_SECRETS_HELPER=none` → null; not macOS → null; then the candidates of helperCandidates(), each realpath'd and
 * accepted only as an executable regular file: a package binary (own or hoisted) only when its SHA-256 equals the
 * hash recorded for `process.arch` (a planted or stale package is skipped), the dev build only while its real path is
 * inside `<root>/native/helper/bin` (realpath'd root). No environment variable can name a path; NODE_PATH and
 * $HOME/.node_modules play no part. `from` is the module URL whose package root is searched (tests).
 */
export function resolveHelper(env: NodeJS.ProcessEnv = process.env, from: string = import.meta.url, opts: FindHelperOptions = {}): HelperBinary | null {
  if (env['LOAD_SECRETS_HELPER'] === 'none') return null
  if (process.platform !== 'darwin') return null
  const hashes = opts.hashes ?? HELPER_SHA256
  let root: string
  try {
    root = packageRootOf(from)
  } catch {
    return null
  }
  const realRoot = realpathOrNull(root)
  for (const c of helperCandidates(root)) {
    const real = realpathOrNull(c.path)
    if (real === null || !isExecutableFile(real)) continue
    if (c.source === 'dev') {
      if (realRoot === null || path.dirname(real) !== path.join(realRoot, 'native', 'helper', 'bin')) continue
      return { path: real, sha256: null, source: 'dev' }
    }
    const expected = hashes[process.arch]
    if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) continue
    if (sha256File(real) !== expected) continue
    verified.set(real, expected)
    return { path: real, sha256: expected, source: c.source }
  }
  return null
}

/**
 * resolveHelper()'s path, or null. A package binary found here stays pinned to its verified hash: a Helper built on
 * this path re-checks it before every spawn.
 */
export function findHelper(env: NodeJS.ProcessEnv = process.env, from: string = import.meta.url, opts: FindHelperOptions = {}): string | null {
  return resolveHelper(env, from, opts)?.path ?? null
}

// ---------------------------------------------------------------------------
// Response validation

function failure(message: string, code: HelperErrorCode = 'internal'): HelperFailure {
  return { type: 'error', code, message }
}

function malformed(subcommand: string): HelperFailure {
  return failure(`malformed answer from the helper (${subcommand})`)
}

/** Printable, bounded copy of a helper-supplied message (it names fields, never values, but is untrusted text). */
function cleanMessage(s: string): string {
  return clip(wellFormed(s).replace(UNSAFE_DISPLAY, ' '), MAX_MESSAGE_CHARS)
}

/** `{type:'error'}` → HelperFailure (unknown codes become `internal`; an integer `errno` is appended); else null. */
function asFailure(o: Json, subcommand: string): HelperFailure | null {
  if (o['type'] !== 'error') return null
  const code = o['code']
  const errno = o['errno']
  let message = typeof o['message'] === 'string' ? cleanMessage(o['message']) : ''
  if (typeof errno === 'number' && Number.isSafeInteger(errno)) message = `${message || 'failed'} (errno ${errno})`
  if (typeof code === 'string' && (HELPER_ERROR_CODES as readonly string[]).includes(code)) {
    return failure(message || code, code as HelperErrorCode)
  }
  return failure(`helper ${subcommand} failed with an unknown error${message ? `: ${message}` : ''}`)
}

/** Canonical base64 of exactly `length` bytes, or null. */
function bytesField(o: Json, key: string, length: number): Buffer | null {
  const buf = decodeBase64(o[key])
  if (buf === null) return null
  if (buf.length !== length) {
    zero(buf)
    return null
  }
  return buf
}

// ---------------------------------------------------------------------------
// Process plumbing

type CallResult = { ok: true; value: Json } | { ok: false; failure: HelperFailure; aborted?: true }

interface CallOptions {
  timeoutMs: number
  /** copy: own process group, released (unref) once it answered, stderr ignored. */
  detached?: boolean
  /** Aborting sends SIGTERM (SIGKILL 1 s later) and settles at once with `aborted`. */
  signal?: AbortSignal
  /**
   * peer: the accepted socket, passed to the child as fd 3 (`stdio[3]`). Node pauses a socket it passes in stdio;
   * once the child has exited (or could not start) the socket is resumed unless destroyed, else the agent would never
   * see the client's `end`/`close` and `server.close()` would never complete (ARCHITECTURE §8.1).
   */
  socket?: net.Socket
}

function errnoOf(e: unknown): string {
  const code = typeof e === 'object' && e !== null ? (e as { code?: unknown }).code : undefined
  return typeof code === 'string' ? code : 'unknown error'
}

let watchIds = 0

export class Helper {
  readonly path: string
  private readonly extraEnv: Readonly<Record<string, string>>
  private readonly timeoutMs: number
  private readonly killGraceMs: number
  private readonly peerTimeoutMs: number
  /** Expected SHA-256 of the binary, checked before every spawn; null = not pinned (dev build, test fixture). */
  readonly sha256: string | null

  /** `helperPath` comes from findHelper() or, in tests, a fixture; never from a request or the environment. */
  constructor(helperPath: string, opts: HelperOptions = {}) {
    if (typeof helperPath !== 'string' || !path.isAbsolute(helperPath)) {
      throw new SecretsError('internal', 'the helper path must be absolute')
    }
    const extra: Record<string, string> = {}
    for (const [name, value] of Object.entries(opts.extraEnv ?? {})) {
      if (!EXTRA_ENV_NAME.test(name) || typeof value !== 'string') {
        throw new SecretsError('internal', `helper extraEnv only carries FAKE_HELPER_* variables (got ${name})`)
      }
      extra[name] = value
    }
    const pinned = opts.sha256 ?? verified.get(helperPath) ?? null
    if (pinned !== null && !/^[0-9a-f]{64}$/.test(pinned)) throw new SecretsError('internal', 'the helper hash must be 64 hex digits')
    this.path = helperPath
    this.sha256 = pinned
    this.extraEnv = Object.freeze(extra)
    this.timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS
    this.killGraceMs = opts.killGraceMs ?? SE_AGREE_KILL_GRACE_MS
    this.peerTimeoutMs = opts.peerTimeoutMs ?? PEER_IDENTITY_DEADLINE_MS
  }

  private env(): Record<string, string> {
    return helperEnv(this.extraEnv)
  }

  /** null when the binary may be spawned; else why not (its bytes no longer hash to the pinned SHA-256). */
  private unverified(): string | null {
    if (this.sha256 === null) return null
    return sha256File(this.path) === this.sha256 ? null : 'the helper binary does not match its recorded SHA-256; refusing to run it'
  }

  /**
   * Spawn `<helper> <subcommand>`, write `request` (zeroed once written), resolve with the first stdout line parsed
   * as a JSON object. No line, a crash, a spawn error, the deadline or an oversized line → `internal` failure.
   */
  private call(subcommand: string, request: Buffer, opts: CallOptions): Promise<CallResult> {
    return new Promise<CallResult>(resolve => {
      const chunks: Buffer[] = []
      let size = 0
      let stderr = ''
      let settled = false
      let exited = false
      let child: ChildProcess
      let timer: NodeJS.Timeout | undefined
      let resumed = false

      const resumeSocket = (): void => {
        if (resumed || opts.socket === undefined) return
        resumed = true
        if (!opts.socket.destroyed) opts.socket.resume()
      }
      const settle = (r: CallResult): void => {
        if (settled) return
        settled = true
        if (timer !== undefined) clearTimeout(timer)
        for (const c of chunks) zero(c)
        chunks.length = 0
        resolve(r)
      }
      const fail = (message: string): void => settle({ ok: false, failure: failure(message) })

      const refused = this.unverified()
      if (refused !== null) {
        zero(request)
        fail(refused)
        return
      }
      if (opts.signal?.aborted === true) {
        zero(request)
        settle({ ok: false, failure: failure(`helper ${subcommand} cancelled`), aborted: true })
        return
      }

      const errPipe = opts.detached ? 'ignore' : 'pipe'
      try {
        child = spawn(this.path, [subcommand], {
          stdio: opts.socket === undefined ? ['pipe', 'pipe', errPipe] : ['pipe', 'pipe', errPipe, opts.socket],
          env: this.env(),
          detached: opts.detached === true,
        })
      } catch (e) {
        zero(request)
        resumeSocket()
        fail(`cannot run the helper (${errnoOf(e)})`)
        return
      }

      timer = setTimeout(() => {
        child.kill('SIGKILL')
        fail(`helper ${subcommand} did not answer within ${Math.round(opts.timeoutMs / 1000)} s`)
      }, opts.timeoutMs)

      const signal = opts.signal
      if (signal !== undefined) {
        const onAbort = (): void => {
          if (settled) return
          child.kill('SIGTERM')
          const backstop = setTimeout(() => { if (!exited) child.kill('SIGKILL') }, ABORT_KILL_MS)
          backstop.unref()
          child.once('exit', () => clearTimeout(backstop))
          settle({ ok: false, failure: failure(`helper ${subcommand} cancelled`), aborted: true })
        }
        signal.addEventListener('abort', onAbort, { once: true })
        child.once('close', () => signal.removeEventListener('abort', onAbort))
      }

      child.on('error', e => {
        if (child.pid === undefined) resumeSocket()   // never started: 'close' may not follow
        fail(`cannot run the helper (${errnoOf(e)})`)
      })
      child.on('exit', () => { exited = true })
      child.on('close', (code, sig) => {
        resumeSocket()
        const why = sig !== null ? `signal ${sig}` : `status ${code}`
        const detail = stderr.trim() === '' ? '' : `: ${cleanMessage(stderr.trim())}`
        fail(`helper ${subcommand} exited (${why}) without answering${detail}`)
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < MAX_STDERR_BYTES) stderr += chunk.toString('utf8').slice(0, MAX_STDERR_BYTES - stderr.length)
      })

      const stdin = child.stdin!
      stdin.on('error', () => undefined)   // EPIPE when the helper exits early: its exit status tells the story
      stdin.once('close', () => zero(request))
      stdin.end(request)

      const stdout = child.stdout!
      stdout.on('data', (chunk: Buffer) => {
        if (settled) { zero(chunk); return }
        const nl = chunk.indexOf(0x0a)
        chunks.push(chunk)
        size += nl < 0 ? chunk.length : nl
        if (size > MAX_LINE_BYTES) {
          child.kill('SIGKILL')
          fail(`helper ${subcommand} answered with an oversized line`)
          return
        }
        if (nl < 0) return
        const all = Buffer.concat(chunks)
        const text = all.subarray(0, size)
        let value: unknown
        try {
          value = JSON.parse(text.toString('utf8'))
        } catch {
          value = undefined
        }
        zero(all)
        const object = asObject(value)
        settle(object === null ? { ok: false, failure: malformed(subcommand) } : { ok: true, value: object })
        if (opts.detached) {
          stdout.destroy()
          child.unref()
        } else if (!exited) {
          // One answer per process: a helper that lingers after answering is killed.
          const linger = setTimeout(() => { if (!exited) child.kill('SIGKILL') }, LINGER_MS)
          linger.unref()
          child.once('exit', () => clearTimeout(linger))
        }
      })
    })
  }

  private static request(body: Json): Buffer {
    return Buffer.from(JSON.stringify(body) + '\n', 'utf8')
  }

  /** `version` → `{type:'version', version, protocol}`. The caller decides whether `protocol` is HELPER_PROTOCOL. */
  async version(): Promise<HelperVersion | HelperFailure> {
    const r = await this.call('version', Helper.request({}), { timeoutMs: this.timeoutMs })
    if (!r.ok) return r.failure
    const o = r.value
    const fail = asFailure(o, 'version')
    if (fail) return fail
    const version = o['version']
    const protocol = o['protocol']
    if (o['type'] !== 'version' || typeof version !== 'string' || version.length === 0 || version.length > 64
      || typeof protocol !== 'number' || !Number.isInteger(protocol)) return malformed('version')
    return { type: 'version', version, protocol }
  }

  /** `available` → Secure Enclave, biometry (unknown kinds → 'other'), console GUI session. */
  async available(): Promise<HelperAvailability | HelperFailure> {
    const r = await this.call('available', Helper.request({}), { timeoutMs: this.timeoutMs })
    if (!r.ok) return r.failure
    const o = r.value
    const fail = asFailure(o, 'available')
    if (fail) return fail
    const { se, gui, biometry } = o
    if (o['type'] !== 'available' || typeof se !== 'boolean' || typeof gui !== 'boolean' || typeof biometry !== 'string') {
      return malformed('available')
    }
    const kind: Biometry = biometry === 'touchID' || biometry === 'none' ? biometry : 'other'
    return { type: 'available', se, biometry: kind, gui }
  }

  /** `se-create` → a new Secure Enclave key (never prompts). The public key is checked to be a P-256 point. */
  async seCreate(): Promise<HelperSeKey | HelperFailure> {
    const r = await this.call('se-create', Helper.request({}), { timeoutMs: this.timeoutMs })
    if (!r.ok) return r.failure
    const o = r.value
    const fail = asFailure(o, 'se-create')
    if (fail) return fail
    if (o['type'] !== 'se_key') return malformed('se-create')
    const blob = decodeBase64(o['key_blob'])
    if (blob === null || blob.length === 0 || blob.length > MAX_KEY_BLOB_BYTES) return malformed('se-create')
    zero(blob)
    const publicKey = decodeBase64(o['public_key'])
    if (publicKey === null || !isP256PublicKey(publicKey)) return malformed('se-create')
    return { type: 'se_key', keyBlob: o['key_blob'] as string, publicKey }
  }

  /**
   * `se-agree`: the panel (approval or token, sanitized by panelForWire) → the system sheet → ECDH with the Secure
   * Enclave key. A panel that cannot be sent fails `bad_request` without spawning anything. `reason` is truncated to
   * 120 characters. The child is killed after timeoutS + 10 s (the helper answers `denied/timeout` itself at
   * timeoutS). The decision is checked against the panel sent (parseDecision): malformed → `internal`. An aborted
   * `signal` kills the child (SIGTERM: the helper closes the panel and the sheet) and answers `denied/cancelled`.
   * The helper's `untrusted_launcher` (started by something other than our agent) passes through like any code.
   */
  async seAgree(req: SeAgreeRequest): Promise<SeAgreeResult> {
    const panel = panelForWire(req.panel)
    if (typeof panel === 'string') return failure(panel, 'bad_request')
    const timeoutS = req.timeoutS ?? SE_AGREE_DEFAULT_TIMEOUT_S
    const reason = truncateReason(req.reason) || 'load-secrets'
    const peer = Buffer.isBuffer(req.peerPublicKey) ? req.peerPublicKey.toString('base64') : ''
    const body: Json = { key_blob: req.keyBlob, peer_public_key: peer, reason, panel, timeout_s: timeoutS }
    if (req.windowAuth !== undefined) body['window_auth'] = { ...req.windowAuth }
    const bounded = Number.isFinite(timeoutS) ? Math.min(Math.max(timeoutS, 0), 600) : SE_AGREE_DEFAULT_TIMEOUT_S
    const callOpts: CallOptions = { timeoutMs: bounded * 1000 + this.killGraceMs }
    if (req.signal !== undefined) callOpts.signal = req.signal
    const r = await this.call('se-agree', Helper.request(body), callOpts)
    if (!r.ok) return r.aborted === true ? { type: 'denied', why: 'cancelled' } : r.failure
    const o = r.value
    const fail = asFailure(o, 'se-agree')
    if (fail) return fail
    if (o['type'] === 'shared') {
      const decision = parseDecision(o['decision'], panel)
      if (decision === null) return failure('malformed panel decision from the helper (se-agree)')
      const secret = bytesField(o, 'shared_secret', P256_SCALAR_BYTES)
      if (secret === null) return malformed('se-agree')
      return { type: 'shared', sharedSecret: secret, decision }
    }
    if (o['type'] === 'denied') {
      const why = o['why']
      if (why === 'user' || why === 'cancelled' || why === 'timeout') return { type: 'denied', why }
    }
    return malformed('se-agree')
  }

  /** `test-agree` (software scalar, no UI): byte-compatibility checks only. The scalar is left-padded to 32 bytes. */
  async testAgree(privateKey: Buffer, peerPublicKey: Buffer): Promise<HelperShared | HelperFailure> {
    const scalar = padScalar(privateKey)
    const body = Helper.request({ private_key: scalar.toString('base64'), peer_public_key: peerPublicKey.toString('base64') })
    zero(scalar)
    const r = await this.call('test-agree', body, { timeoutMs: this.timeoutMs })
    if (!r.ok) return r.failure
    const fail = asFailure(r.value, 'test-agree')
    if (fail) return fail
    if (r.value['type'] !== 'shared') return malformed('test-agree')
    const secret = bytesField(r.value, 'shared_secret', P256_SCALAR_BYTES)
    if (secret === null) return malformed('test-agree')
    return { type: 'shared', sharedSecret: secret, decision: { kind: 'approval', choice: { type: 'once' } } }
  }

  /**
   * `peer` (§12.2): the kernel identity of the process at the other end of `socket`, which is passed as fd 3, with
   * `{"markers": [...]}` on stdin and a PEER_IDENTITY_DEADLINE_MS deadline. The socket is resumed once the child has
   * exited. Invalid marker specs fail `bad_request` without spawning; a destroyed socket answers `peer_gone` (the
   * client left); a timeout, a crash, an abort or a malformed answer is `internal`; the helper's `peer_unavailable`
   * passes through. The answer is structurally valid (parsePeerAnswer); the §8.1 checks are validatePeerAnswer's.
   */
  async peer(socket: net.Socket, markers: readonly string[], opts: PeerOptions = {}): Promise<PeerAnswer | HelperFailure> {
    const problem = markerSpecsProblem(markers)
    if (problem !== null) return failure(problem, 'bad_request')
    if (socket.destroyed) return { type: 'peer', complete: false, reason: 'peer_gone', peer: null, chain: [] }
    const callOpts: CallOptions = { timeoutMs: this.peerTimeoutMs, socket }
    if (opts.signal !== undefined) callOpts.signal = opts.signal
    const r = await this.call('peer', Helper.request({ markers: [...new Set(markers)] }), callOpts)
    if (!r.ok) return r.failure
    const fail = asFailure(r.value, 'peer')
    if (fail) return fail
    const parsed = parsePeerAnswer(r.value)
    return parsed.ok ? parsed.answer : malformed('peer')
  }

  /**
   * `watch`: lock / sleep / session events until stop(), plus session-root exit watches (§12.2). The first line must
   * be `ready`; then every known event is passed to `onEvent`, and `proc_exit` of a watched id to `onProcExit`
   * (unknown events, unknown ids and malformed lines are ignored; a throwing handler does not stop the watch).
   */
  watch(onEvent: (event: WatchEvent) => void): HelperWatch {
    let resolveReady!: (ok: boolean) => void
    let resolveExit!: (e: WatchExit) => void
    const ready = new Promise<boolean>(r => { resolveReady = r })
    const exited = new Promise<WatchExit>(r => { resolveExit = r })
    const dead = (): HelperWatch => ({
      ready, exited, stop: () => undefined, watchPid: () => false, unwatchPid: () => false, onProcExit: null,
    })
    if (this.unverified() !== null) {
      resolveReady(false)
      resolveExit({ code: null, signal: null })
      return dead()
    }
    let child: ChildProcess
    try {
      child = spawn(this.path, ['watch'], { stdio: ['pipe', 'pipe', 'ignore'], env: this.env() })
    } catch {
      resolveReady(false)
      resolveExit({ code: null, signal: null })
      return dead()
    }

    let stopped = false
    let isReady = false
    let pending = ''
    let killTimer: NodeJS.Timeout | undefined
    const watched = new Set<string>()
    const queued: string[] = []
    const send = (o: Json): void => {
      const text = JSON.stringify(o) + '\n'
      if (isReady) child.stdin?.write(text)
      else queued.push(text)
    }
    const stop = (): void => {
      if (stopped) return
      stopped = true
      queued.length = 0
      child.stdin?.end()
      killTimer = setTimeout(() => child.kill('SIGKILL'), WATCH_STOP_MS)
      killTimer.unref()
    }

    const handle: HelperWatch = {
      ready,
      exited,
      stop,
      watchPid(id: string, pid: number, uniqueid: number): boolean {
        if (stopped || typeof id !== 'string' || !WATCH_ID_RE.test(id) || !isPid(pid) || !intIn(uniqueid, 0, Number.MAX_SAFE_INTEGER)) return false
        watched.add(id)
        send({ op: 'watch_pid', id, pid, uniqueid })
        return true
      },
      unwatchPid(id: string): boolean {
        if (stopped || !watched.delete(id)) return false
        send({ op: 'unwatch_pid', id })
        return true
      },
      onProcExit: null,
    }

    child.on('error', () => {
      resolveReady(false)
      if (child.pid === undefined) resolveExit({ code: null, signal: null })   // never started: no 'close' follows
    })
    child.on('close', (code, signal) => {
      if (killTimer !== undefined) clearTimeout(killTimer)
      stopped = true
      watched.clear()
      resolveReady(false)
      resolveExit({ code, signal })
    })
    child.stdin!.on('error', () => undefined)
    child.stdin!.write('{}\n')

    const handleLine = (text: string): void => {
      let o: Json | null
      try {
        o = asObject(JSON.parse(text))
      } catch {
        o = null
      }
      if (!isReady) {
        if (o !== null && o['type'] === 'ready') {
          isReady = true
          resolveReady(true)
          for (const q of queued.splice(0)) child.stdin?.write(q)
        } else {
          resolveReady(false)   // an error line (or garbage) instead of ready: this watch is over
          stop()
        }
        return
      }
      if (o === null || o['type'] !== 'event') return
      const event = o['event']
      if (event === 'proc_exit') {
        const id = o['id']
        const why = o['why']
        if (typeof id !== 'string' || (why !== 'exit' && why !== 'gone') || !watched.delete(id)) return
        try {
          handle.onProcExit?.(id, why)
        } catch {
          // The owner's handler must not take the watch down with it.
        }
        return
      }
      if (typeof event !== 'string' || !(WATCH_EVENTS as readonly string[]).includes(event)) return
      try {
        onEvent(event as WatchEvent)
      } catch {
        // The agent's handler must not take the watch down with it.
      }
    }

    child.stdout!.setEncoding('utf8')
    child.stdout!.on('data', (chunk: string) => {
      pending += chunk
      let nl: number
      while ((nl = pending.indexOf('\n')) >= 0) {
        const text = pending.slice(0, nl)
        pending = pending.slice(nl + 1)
        if (text.trim() !== '') handleLine(text)
      }
      if (pending.length > MAX_LINE_BYTES) {
        pending = ''
        stop()
      }
    })
    return handle
  }

  /**
   * `copy`: concealed + transient pasteboard write, cleared by the helper after `clearAfterS` seconds unless the
   * pasteboard changed meanwhile. The helper runs detached in its own process group; this resolves as soon as it
   * answered `ok` and releases it (unref), so the CLI can exit while the clear is pending. `value` must be UTF-8
   * (else `bad_utf8`); the caller still owns and zeroes it.
   */
  async copy(value: Buffer, clearAfterS: number, opts: CopyOptions = {}): Promise<HelperOk | HelperFailure> {
    const body: Json = { value: value.toString('base64'), clear_after_s: clearAfterS }
    if (opts.pasteboard !== undefined) body['pasteboard'] = opts.pasteboard
    const r = await this.call('copy', Helper.request(body), { timeoutMs: this.timeoutMs, detached: true })
    if (!r.ok) return r.failure
    const fail = asFailure(r.value, 'copy')
    if (fail) return fail
    return r.value['type'] === 'ok' ? { type: 'ok' } : malformed('copy')
  }
}

/** A fresh `watch_pid` id (WATCH_ID_RE). */
export function newWatchId(): string {
  watchIds += 1
  return `w${process.pid}-${watchIds}`
}
