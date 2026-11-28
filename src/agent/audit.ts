/**
 * Append-only JSONL audit log (ARCHITECTURE §10 "Audit"). Owner: agent module. Never contains a value, a passphrase or
 * a token string: an entry is written field by field from AuditEntry's keys only (anything else a caller attaches is
 * dropped), and every token-shaped substring (`locket_` + 43 base64url characters, e.g. in a command such as
 * `sh -c 'LOCKET_TOKEN=locket_… …'`) is replaced by `locket_[redacted]` before the line exists. Readers skip a trailing
 * partial line and damaged lines; lines written by 0.3 (no project, chain or agent fields) still read, with project
 * null.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { AuditEntry, AuditOutcome } from '../types.js'
import { SecretsError, TOKEN_PREFIX } from '../types.js'

/** Any token-shaped substring (TOKEN_RE without its anchors). */
const TOKEN_LIKE = /locket_[A-Za-z0-9_-]{43}/g
const REDACTED = `${TOKEN_PREFIX}[redacted]`
const OUTCOMES: readonly AuditOutcome[] = ['prompt', 'grant', 'token', 'denied', 'missing', 'error', 'none']

function errnoCode(e: unknown): string {
  if (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string') {
    return (e as { code: string }).code
  }
  return 'unknown error'
}

/** `s` with every token-shaped substring replaced. */
export function redactTokens(s: string): string {
  return s.replace(TOKEN_LIKE, REDACTED)
}

function text(s: unknown): string {
  return redactTokens(typeof s === 'string' ? s : String(s))
}

function nullableText(s: unknown): string | null {
  return s === null || s === undefined ? null : text(s)
}

/**
 * The entry exactly as written: AuditEntry's keys in a fixed order, optional ones only when set, every string
 * token-redacted. Throws `internal` for an entry without its required fields (a bug: nothing is written).
 */
export function auditLine(entry: AuditEntry): AuditEntry {
  const e = entry as unknown as Record<string, unknown>
  if (typeof e['ts'] !== 'string' || typeof e['op'] !== 'string' || typeof e['outcome'] !== 'string'
    || !(OUTCOMES as readonly string[]).includes(e['outcome']) || typeof e['pid'] !== 'number'
    || !Array.isArray(e['names']) || !Array.isArray(e['command'])) {
    throw new SecretsError('internal', 'malformed audit entry')
  }
  const out: AuditEntry = {
    ts: e['ts'],
    op: text(e['op']),
    pid: e['pid'],
    project: nullableText(e['project']),
    env: nullableText(e['env']),
    cwd: text(e['cwd'] ?? ''),
    repo: nullableText(e['repo']),
    command: (e['command'] as unknown[]).map(text),
    names: (e['names'] as unknown[]).map(text),
    outcome: e['outcome'] as AuditOutcome,
  }
  if (e['client'] === 'cli' || e['client'] === 'window') out.client = e['client']
  for (const k of ['grant_id', 'token_id', 'agent', 'chain', 'detail'] as const) {
    if (e[k] !== undefined && e[k] !== null) out[k] = text(e[k])
  }
  if (typeof e['verified'] === 'boolean') out.verified = e['verified']
  return out
}

/** One line per entry, written with a single O_APPEND write so concurrent appenders never interleave. */
export async function appendAudit(p: string, entry: AuditEntry): Promise<void> {
  const line = JSON.stringify(auditLine(entry)) + '\n'
  try {
    await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 })
    const handle = await fs.open(p, 'a', 0o600)
    try {
      await handle.write(line, null, 'utf8')
      await handle.datasync()
    } finally {
      await handle.close()
    }
  } catch (e) {
    throw new SecretsError('io', `cannot write audit log (${errnoCode(e)})`)
  }
}

function optionalString(e: Record<string, unknown>, k: string): boolean {
  return e[k] === undefined || typeof e[k] === 'string'
}

/** A v2 entry, or a 0.3 one (no `project`: read as null). Optional fields must have their types. */
function asAuditEntry(x: unknown): AuditEntry | null {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return null
  const e = x as Record<string, unknown>
  const ok = typeof e['ts'] === 'string' && typeof e['op'] === 'string' && typeof e['outcome'] === 'string'
    && typeof e['pid'] === 'number' && typeof e['cwd'] === 'string'
    && Array.isArray(e['names']) && e['names'].every(n => typeof n === 'string')
    && Array.isArray(e['command']) && e['command'].every(c => typeof c === 'string')
    && (e['env'] === null || typeof e['env'] === 'string')
    && (e['repo'] === null || typeof e['repo'] === 'string')
    && (e['project'] === undefined || e['project'] === null || typeof e['project'] === 'string')
    && (e['client'] === undefined || e['client'] === 'cli' || e['client'] === 'window')
    && (e['verified'] === undefined || typeof e['verified'] === 'boolean')
    && ['grant_id', 'token_id', 'agent', 'chain', 'detail'].every(k => optionalString(e, k))
  if (!ok) return null
  return (e['project'] === undefined ? { ...e, project: null } : e) as unknown as AuditEntry
}

export interface ReadAuditOptions {
  /** Keep the newest n after filtering. */
  n?: number
  env?: string
  repo?: string
  outcome?: string
  /** A project name, compared case-insensitively (names are unique that way); 0.3 lines have none. */
  project?: string
}

/** Newest last. Filters are exact matches (the project name ignoring case). */
export async function readAudit(p: string, opts: ReadAuditOptions = {}): Promise<AuditEntry[]> {
  let raw: string
  try {
    raw = await fs.readFile(p, 'utf8')
  } catch (e) {
    if (errnoCode(e) === 'ENOENT') return []
    throw new SecretsError('io', `cannot read audit log (${errnoCode(e)})`)
  }
  const lines = raw.split('\n')
  // A complete file ends with '\n', so the last element is '' — or a partial line still being written. Either way it goes.
  lines.pop()
  const project = opts.project?.toLowerCase()
  const out: AuditEntry[] = []
  for (const l of lines) {
    if (l.trim().length === 0) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(l)
    } catch {
      continue   // a damaged line never hides the rest of the log
    }
    const entry = asAuditEntry(parsed)
    if (entry === null) continue
    if (opts.env !== undefined && entry.env !== opts.env) continue
    if (opts.repo !== undefined && entry.repo !== opts.repo) continue
    if (opts.outcome !== undefined && entry.outcome !== opts.outcome) continue
    if (project !== undefined && (entry.project === null || entry.project.toLowerCase() !== project)) continue
    out.push(entry)
  }
  if (opts.n !== undefined) {
    if (opts.n <= 0) return []
    return out.slice(Math.max(0, out.length - opts.n))
  }
  return out
}
