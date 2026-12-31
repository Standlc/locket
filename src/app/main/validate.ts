/**
 * Validation of what the page sends, and the filter on what the agent answers (docs/electron-app.md §7.1 item 5,
 * §7.3; 0.4 Validate.swift, the call parsing of Bridge.swift, WindowState.validId/validCommand). Pure: no Electron.
 *
 * Rules enforced here:
 * - Every BridgeCall field is checked for type and bound; booleans must be real booleans, strings non-empty, at most
 *   MAX_NAME (MAX_PATH, MAX_NOTES) UTF-16 units and without NUL. Ids are ASCII `[A-Za-z0-9_-]{1,128}` (stricter than
 *   0.4's Unicode alphanumerics: every id the agent issues is a UUID).
 * - A `request` body is rebuilt field by field from an allow-list per WindowRequestType, so `v`, `caller`, `auth`,
 *   `grant`, `value`, `token` and unknown keys the page put in it never reach the agent. The window names every
 *   project by `{id}` and every entry write by environment: nothing resolves from a cwd or a default.
 * - Only own properties are read (a `__proto__` key is data, never the prototype).
 * - The response filter: only WindowResponse types reach the page; a response with `value`, `values`, `entries`,
 *   `token` or `passphrase` at the top, or `value`, `values`, `token` or `passphrase` at any depth (or nested deeper
 *   than 40), is dropped. `needs_unlock` never reaches the page. Errors keep a known code (else `internal`), a message
 *   of at most 2000 characters and at most 16 hints of at most 4096.
 */
import { ENV_NAME_RE, NAME_RE, RESERVED_ENV_NAMES, RESERVED_NAME_PREFIX } from '../../types.js'
import type { ScopeRule, WindowSelection } from '../../types.js'
import type { WindowRequestType, WindowSessionState } from '../../protocol.js'

export const MAX_NAME = 256
export const MAX_PATH = 4096
export const MAX_NOTES = 16 * 1024
export const MAX_ID = 128
export const MAX_VALUE_BYTES = 1024 * 1024
export const MAX_IMPORT_ENTRIES = 1000
/** WindowState.swift: at most 8 arguments of at most 4096 characters. */
export const MAX_COMMAND_ARGS = 8
export const MAX_COMMAND_ARG = 4096

export class Refusal extends Error {}

const refuse = (message: string): Refusal => new Refusal(message)

export type Json = Record<string, unknown>

/** A plain JSON object (not null, not an array). */
export function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** An own property, or undefined (never one inherited from a prototype). */
export function own(o: Json, k: string): unknown {
  return Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined
}

/** Present and not null (Swift's `if let v = o[k], !(v is NSNull)`). */
function given(o: Json, k: string): boolean {
  const v = own(o, k)
  return v !== undefined && v !== null
}

/** Present at all, null included (Swift's `o[k] != nil`). */
function present(o: Json, k: string): boolean {
  return own(o, k) !== undefined
}

/** J.string: a string of at most `max` UTF-16 units. */
export function jsonString(v: unknown, max: number): string | null {
  return typeof v === 'string' && v.length <= max ? v : null
}

/** J.int: a finite integer below 2^53. */
export function jsonInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) ? v : null
}

/** Validate.str: non-empty, at most `max`, no NUL, optionally absolute. */
export function str(o: Json, k: string, max = MAX_NAME, absolute = false): string {
  const s = jsonString(own(o, k), max)
  if (s === null || s.length === 0 || s.includes('\0')) throw refuse(`${k} must be a non-empty string of at most ${max} characters`)
  if (absolute && !s.startsWith('/')) throw refuse(`${k} must be an absolute path`)
  return s
}

function optBool(o: Json, k: string, out: Json): void {
  if (!given(o, k)) return
  const v = own(o, k)
  if (typeof v !== 'boolean') throw refuse(`${k} must be a boolean`)
  out[k] = v
}

const ID_RE = /^[A-Za-z0-9_-]+$/

/** WindowState.validId, ASCII only. */
export function validId(v: unknown): string | null {
  const s = jsonString(v, MAX_ID)
  return s !== null && s.length > 0 && ID_RE.test(s) ? s : null
}

/** WindowState.validCommand: 1 to 8 non-empty strings of at most 4096 characters, no NUL. */
export function validCommand(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length === 0 || v.length > MAX_COMMAND_ARGS) return null
  const out: string[] = []
  for (const x of v) {
    const s = jsonString(x, MAX_COMMAND_ARG)
    if (s === null || s.length === 0 || s.includes('\0')) return null
    out.push(s)
  }
  return out
}

/** `{id}` only: the window never names a project by name or leaves it to resolution. */
export function projectId(v: unknown, field = 'project'): { id: string } {
  const id = isObject(v) && Object.keys(v).length === 1 ? validId(own(v, 'id')) : null
  if (id === null) throw refuse(`${field} must be {id}`)
  return { id }
}

export function rule(v: unknown): ScopeRule {
  if (!isObject(v) || own(v, 'kind') !== 'repo') throw refuse('a project must be associated with a repository')
  return { kind: 'repo', identity: str(v, 'identity', MAX_PATH) }
}

export function rules(v: unknown): ScopeRule[] {
  if (!Array.isArray(v) || v.length !== 1) throw refuse('a project must be associated with exactly one repository')
  return v.map(rule)
}

export function kind(v: unknown): 'value' {
  if (v !== 'value') throw refuse('kind must be value')
  return v
}

// ---------------------------------------------------------------------------
// request bodies

/** src/protocol.ts WindowRequestType. */
export const WINDOW_TYPES: ReadonlySet<WindowRequestType> = new Set<WindowRequestType>([
  'status', 'list', 'describe_dir', 'grants_list', 'grant_revoke', 'lock',
  'project_add', 'project_rename', 'project_remove',
  'env_add', 'env_update', 'env_rename', 'env_remove', 'env_default',
  'update_entry', 'remove', 'rename', 'copy_value',
])

/** Window request types that never authorize: no activation hand-off, no overlay, the short timeout. */
export const NEVER_APPROVAL: ReadonlySet<string> = new Set(['status', 'list', 'describe_dir', 'grants_list', 'grant_revoke', 'lock'])

/**
 * Writes authorized by the agent's process-bound app edit session. They never open an individual approval or ask a
 * passphrase after expiry: the explicit Unlock is the only way to renew editing authorization.
 */
export const SESSION_WRITES: ReadonlySet<string> = new Set([
  'set', 'update_entry', 'remove', 'rename', 'copy_value', 'import', 'project_add', 'project_rename',
  'project_remove', 'env_add', 'env_update', 'env_remove', 'env_rename', 'env_default',
])

/** The rebuilt WindowRequestBody (without `v` and `caller`, which the agent link adds). */
export function requestBody(any: unknown): Json {
  const type = isObject(any) ? own(any, 'type') : undefined
  if (!isObject(any) || typeof type !== 'string') throw refuse('request needs a body with a type')
  if (!WINDOW_TYPES.has(type as WindowRequestType)) throw refuse(`request type ${type} is not available to the window`)
  const b = any
  const out: Json = { type }
  switch (type as WindowRequestType) {
    case 'status':
      optBool(b, 'whoami', out)
      break
    case 'list':
    case 'grants_list':
    case 'lock':
      break
    case 'describe_dir':
      out['dir'] = str(b, 'dir', MAX_PATH, true)
      break
    case 'grant_revoke': {
      const id = own(b, 'id')
      if (id === 'all') out['id'] = 'all'
      else {
        const v = validId(id)
        if (v === null) throw refuse('id must be a grant or token id, or all')
        out['id'] = v
      }
      break
    }
    case 'project_add':
      out['name'] = str(b, 'name')
      out['scopes'] = rules(own(b, 'scopes'))
      break
    case 'project_rename':
      out['project'] = projectId(own(b, 'project'))
      out['to'] = str(b, 'to')
      break
    case 'project_remove':
      out['project'] = projectId(own(b, 'project'))
      optBool(b, 'deleteEntries', out)
      break
    case 'env_add':
      out['name'] = str(b, 'name')
      if (given(b, 'inject_as')) out['inject_as'] = str(b, 'inject_as')
      if (given(b, 'create')) {
        if (given(b, 'project')) throw refuse('env_add names a project or creates one, not both')
        const c = own(b, 'create')
        const p = isObject(c) ? own(c, 'project') : undefined
        if (!isObject(p)) throw refuse('create must be {project: {name, scopes}}')
        out['create'] = { project: { name: str(p, 'name'), scopes: rules(own(p, 'scopes')) } }
      } else {
        out['project'] = projectId(own(b, 'project'))
      }
      break
    case 'env_update':
      out['project'] = projectId(own(b, 'project'))
      out['name'] = str(b, 'name')
      out['inject_as'] = own(b, 'inject_as') === null ? null : str(b, 'inject_as')
      break
    case 'env_rename':
      out['project'] = projectId(own(b, 'project'))
      out['from'] = str(b, 'from')
      out['to'] = str(b, 'to')
      break
    case 'env_remove':
      out['project'] = projectId(own(b, 'project'))
      out['name'] = str(b, 'name')
      optBool(b, 'deleteEntries', out)
      break
    case 'env_default':
      out['project'] = projectId(own(b, 'project'))
      out['env'] = own(b, 'env') === null ? null : str(b, 'env')
      break
    case 'update_entry':
      out['project'] = projectId(own(b, 'project'))
      out['env'] = str(b, 'env')
      out['name'] = str(b, 'name')
      if (present(b, 'toName')) out['toName'] = str(b, 'toName')
      if (present(b, 'toEnv')) out['toEnv'] = str(b, 'toEnv')
      if (given(b, 'kind')) out['kind'] = kind(own(b, 'kind'))
      if (present(b, 'notes')) out['notes'] = own(b, 'notes') === null ? null : str(b, 'notes', MAX_NOTES)
      break
    case 'remove':
      out['project'] = projectId(own(b, 'project'))
      out['env'] = str(b, 'env')
      out['name'] = str(b, 'name')
      break
    case 'rename':
      out['project'] = projectId(own(b, 'project'))
      out['env'] = str(b, 'env')
      out['from'] = str(b, 'from')
      out['to'] = str(b, 'to')
      break
    case 'copy_value':
      out['project'] = projectId(own(b, 'project'))
      out['name'] = str(b, 'name')
      out['from'] = str(b, 'from')
      out['to'] = str(b, 'to')
      if (given(b, 'toProject')) out['toProject'] = projectId(own(b, 'toProject'), 'toProject')
      optBool(b, 'replace', out)
      break
  }
  return out
}

// ---------------------------------------------------------------------------
// the other calls (Bridge.swift EditEntryCall, SetValueCall, ImportValuesCall, copy_name, the reads)

export function utf8Bytes(s: string): number {
  return Buffer.byteLength(s, 'utf8')
}

/** reveal, reveal_edit_value and copy: {projectId, env, name}. */
export function entryRef(b: Json, call: string): { projectId: string; env: string; name: string } {
  const fail = refuse(`${call} needs projectId, env and name`)
  const projectId = validId(own(b, 'projectId'))
  if (projectId === null) throw fail
  try {
    return { projectId, env: str(b, 'env'), name: str(b, 'name') }
  } catch {
    throw fail
  }
}

/** copy_name: a valid secret name (it is metadata; nothing is read). */
export function copyName(b: Json): string {
  const name = jsonString(own(b, 'name'), MAX_NAME)
  if (name === null || !NAME_RE.test(name)) throw refuse('copy_name needs a valid secret name')
  return name
}

export interface EditEntryCall {
  /** The rebuilt update_entry body, without the value. */
  request: Json
  /** New text, when the value changes. */
  value: string | undefined
}

export function editEntry(b: Json): EditEntryCall {
  const id = validId(own(b, 'projectId'))
  if (id === null) throw refuse('edit_entry needs a projectId')
  const request = requestBody({ ...b, type: 'update_entry', project: { id } })
  let value: string | undefined
  if (present(b, 'value')) {
    const text = own(b, 'value')
    if (typeof text !== 'string') throw refuse('value must be text')
    if (utf8Bytes(text) > MAX_VALUE_BYTES) throw refuse('The value is larger than 1 MiB.')
    value = text
  }
  if (request['toName'] === undefined && request['toEnv'] === undefined && value === undefined) throw refuse('No changes to save.')
  return { request, value }
}

export interface SetValueCall {
  projectId: string | null
  create: { name: string; scopes: ScopeRule[] } | null
  env: string
  createEnv: boolean
  name: string
  kind: 'value'
  replace: boolean
  notes: string | null
  value: string
}

export function setValue(b: Json): SetValueCall {
  const p = own(b, 'project')
  if (!isObject(p) || Object.keys(p).length !== 1) throw refuse('project must be {id} or {create}')
  let projectIdValue: string | null = null
  let create: SetValueCall['create'] = null
  if (present(p, 'id')) {
    projectIdValue = projectId(p).id
  } else {
    const c = own(p, 'create')
    if (!isObject(c)) throw refuse('project must be {id} or {create}')
    create = { name: str(c, 'name'), scopes: rules(own(c, 'scopes')) }
  }
  const env = str(b, 'env')
  const name = str(b, 'name')
  const k = kind(own(b, 'kind'))
  const replace = own(b, 'replace')
  if (typeof replace !== 'boolean') throw refuse('replace must be a boolean')
  let createEnv = false
  if (given(b, 'createEnv')) {
    const ce = own(b, 'createEnv')
    if (typeof ce !== 'boolean') throw refuse('createEnv must be a boolean')
    createEnv = ce
  }
  let notes: string | null = null
  if (given(b, 'notes')) {
    const text = jsonString(own(b, 'notes'), MAX_NOTES)
    if (text === null || text.includes('\0')) throw refuse(`notes must be a string of at most ${MAX_NOTES} characters`)
    notes = text
  }
  if (replace && create !== null) throw refuse('a draft project has no entry to replace')
  const value = own(b, 'value')
  if (typeof value !== 'string' || value.length === 0) throw refuse('Enter a value.')
  if (utf8Bytes(value) > MAX_VALUE_BYTES) throw refuse('The value is larger than 1 MiB.')
  return { projectId: projectIdValue, create, env, createEnv, name, kind: k, replace, notes, value }
}

export interface ImportValuesCall {
  projectId: string
  env: string
  entries: { name: string; value: string }[]
}

export function importValues(b: Json): ImportValuesCall {
  const id = validId(own(b, 'projectId'))
  if (id === null) throw refuse('import_values needs a projectId')
  const env = str(b, 'env')
  if (!ENV_NAME_RE.test(env) || RESERVED_ENV_NAMES.includes(env)) throw refuse('Choose a valid environment.')
  const raw = own(b, 'entries')
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_IMPORT_ENTRIES || !raw.every(isObject)) {
    throw refuse('Import between 1 and 1,000 secrets.')
  }
  const names = new Set<string>()
  const entries: ImportValuesCall['entries'] = []
  let total = 0
  for (const entry of raw as Json[]) {
    const name = jsonString(own(entry, 'name'), MAX_NAME)
    if (name === null || !NAME_RE.test(name) || name.startsWith(RESERVED_NAME_PREFIX) || names.has(name)) {
      throw refuse('Each imported secret needs a valid, unique name.')
    }
    names.add(name)
    const value = own(entry, 'value')
    if (typeof value !== 'string' || value.includes('\0')) throw refuse('Imported values must be text without null bytes.')
    total += utf8Bytes(value)
    if (total > MAX_VALUE_BYTES) throw refuse('The imported values are larger than 1 MiB in total.')
    entries.push({ name, value })
  }
  return { projectId: id, env, entries }
}

/** remember_selection: an id, or null/absent. */
export function rememberedId(b: Json): string | null {
  const raw = own(b, 'projectId')
  if (raw === undefined || raw === null) return null
  const id = validId(raw)
  if (id === null) throw refuse('projectId must be an id or null')
  return id
}

/** window_session: action status or unlock. */
export function sessionAction(b: Json): 'status' | 'unlock' {
  const a = own(b, 'action')
  if (a !== 'status' && a !== 'unlock') throw refuse('window_session action must be status or unlock')
  return a
}

/** A WindowShow selection (0.4 Host.selection), rebuilt; null when invalid. */
export function parseSelection(v: unknown): WindowSelection | null {
  if (!isObject(v)) return null
  switch (own(v, 'kind')) {
    case 'project': {
      const id = validId(own(v, 'projectId'))
      return id === null ? null : { kind: 'project', projectId: id }
    }
    case 'create': {
      const name = jsonString(own(v, 'name'), MAX_NAME)
      if (name === null || name.length === 0 || name.includes('\0')) return null
      try {
        return { kind: 'create', name, scope: rule(own(v, 'scope')) }
      } catch {
        return null
      }
    }
    case 'last':
      return { kind: 'last' }
    default:
      return null
  }
}

/** A folder or file path from a native dialog: absolute, bounded, no NUL. */
export function dialogPath(v: unknown): string | null {
  const s = jsonString(v, MAX_PATH)
  return s !== null && s.startsWith('/') && !s.includes('\0') ? s : null
}

// ---------------------------------------------------------------------------
// agent responses

export const ALLOWED_TYPES: ReadonlySet<string> = new Set(['ok', 'project', 'list', 'dir', 'status', 'grants', 'revoked', 'setup', 'copied', 'skill_installed'])
export const FORBIDDEN_TOP_KEYS: ReadonlySet<string> = new Set(['value', 'values', 'entries', 'token', 'passphrase'])
/** `entries` legitimately appears inside a project. */
export const FORBIDDEN_DEEP_KEYS: ReadonlySet<string> = new Set(['value', 'values', 'token', 'passphrase'])
export const ERROR_CODES: ReadonlySet<string> = new Set([
  'no_vault', 'vault_exists', 'bad_passphrase', 'tampered', 'no_project', 'no_env', 'unknown_env',
  'ambiguous', 'not_found', 'exists', 'missing', 'invalid_name', 'invalid_scope', 'nested_env_mismatch', 'cancelled',
  'denied', 'no_auth_method', 'no_gui', 'token_invalid', 'token_mismatch', 'agent_unavailable', 'io',
  'invalid_request', 'internal',
])
const MAX_DEPTH = 40
const MAX_MESSAGE = 2000
const MAX_HINTS = 16
const MAX_HINT = 4096

/** A forbidden key at any depth, or nesting deeper than 40 (treated as forbidden). */
export function hasDeepKey(v: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return true
  if (Array.isArray(v)) return v.some(x => hasDeepKey(x, depth + 1))
  if (isObject(v)) {
    for (const [k, x] of Object.entries(v)) {
      if (FORBIDDEN_DEEP_KEYS.has(k) || hasDeepKey(x, depth + 1)) return true
    }
  }
  return false
}

export type PageOutcome =
  | { kind: 'page'; response: Json }
  | { kind: 'error'; code: string; message: string; hints: string[] }
  | { kind: 'needs_unlock'; response: Json }
  | { kind: 'dropped'; type: string }

/** An agent error's page form (code, bounded message and hints). */
export function pageError(res: Json): { code: string; message: string; hints: string[] } {
  const c = own(res, 'code')
  const code = typeof c === 'string' && ERROR_CODES.has(c) ? c : 'internal'
  const m = own(res, 'message')
  let message = typeof m === 'string' ? m : code
  const chars = Array.from(message)
  if (chars.length > MAX_MESSAGE) message = chars.slice(0, MAX_MESSAGE).join('') + '…'
  const h = own(res, 'hints')
  const hints = (Array.isArray(h) ? h.slice(0, MAX_HINTS) : []).filter((x): x is string => jsonString(x, MAX_HINT) !== null)
  return { code, message, hints }
}

export function classify(res: Json): PageOutcome {
  const t = own(res, 'type')
  const type = typeof t === 'string' ? t : '?'
  if (type === 'error') return { kind: 'error', ...pageError(res) }
  if (type === 'needs_unlock') return { kind: 'needs_unlock', response: res }
  if (!ALLOWED_TYPES.has(type) || Object.keys(res).some(k => FORBIDDEN_TOP_KEYS.has(k)) || hasDeepKey(res)) {
    return { kind: 'dropped', type }
  }
  return { kind: 'page', response: res }
}

/** A dropped response's type for the log: a plain request-type word, else '?' (agent text is not logged as is). */
export function loggableType(type: string): string {
  return /^[a-z_]{1,32}$/.test(type) ? type : '?'
}

/**
 * window_session metadata, rebuilt in its exact shape (Bridge.sessionMetadata): only type, unlocked, available,
 * expiresAt and reason; a misbehaving agent cannot smuggle anything into the page here.
 */
export function sessionMetadata(res: Json): WindowSessionState | null {
  const allowed = new Set(['type', 'unlocked', 'available', 'expiresAt', 'reason'])
  if (!Object.keys(res).every(k => allowed.has(k)) || own(res, 'type') !== 'window_session') return null
  const unlocked = own(res, 'unlocked')
  const available = own(res, 'available')
  const expiresAt = own(res, 'expiresAt')
  if (typeof unlocked !== 'boolean' || typeof available !== 'boolean') return null
  if (!(expiresAt === null || (jsonInt(expiresAt) ?? -1) >= 0)) return null
  if (unlocked && !available) return null
  const out: WindowSessionState = { unlocked, available, expiresAt: expiresAt as number | null }
  if (present(res, 'reason')) {
    const reason = jsonString(own(res, 'reason'), 512)
    if (reason === null) return null
    out.reason = reason
  }
  return out
}

/** project_directory: exactly {type, directory}, directory null or an absolute bounded path. */
export function projectDirectory(res: Json): { directory: string | null } | null {
  const keys = Object.keys(res)
  if (keys.length !== 2 || !keys.includes('type') || !keys.includes('directory') || own(res, 'type') !== 'project_directory') return null
  const d = own(res, 'directory')
  if (d === null) return { directory: null }
  const path = dialogPath(d)
  return path === null ? null : { directory: path }
}
