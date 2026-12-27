/**
 * Agent detection over a kernel-verified process chain (ARCHITECTURE §8.3). Pure: no clock, no I/O, no `ps`.
 *
 * Facts come from the helper's `peer` answer (native/peer.ts validated them): kernel path and comm, the parent-chosen
 * argv[0], an interpreter's script, and which of the requested marker specs each readable environment matched. The
 * rules come from Settings (`agent_executables`, `agent_env_markers`), so the lists stay editable. Detection only ever
 * restricts the process it names (no user grant covers it); binding a token or a user grant never uses names, only the
 * session root found here (pid, uniqueid, start), and insideSession() is checked against a later verified chain.
 */
import type { AgentDetection, ChainItem, PeerIdentity, ProcessInfo, ProcessRef, Settings, UnverifiedReason } from '../types.js'
import { AGENT_INTERPRETERS } from '../types.js'

type VerifiedIdentity = Extract<PeerIdentity, { verified: true }>
export type AgentRule = { name: string; fragment: string | null }

const LAUNCHD_PID = 1
/** Display chain length (nearest first). */
export const MAX_CHAIN_ITEMS = 8
const NAME_MAX_CHARS = 64
const FRAGMENT_MIN_CHARS = 2
const FRAGMENT_MAX_CHARS = 200
// eslint-disable-next-line no-control-regex
const PRINTABLE = /^[^\u0000-\u001f\u007f-\u009f]+$/u
const SCRIPT_SUFFIX = /\.(?:js|mjs|cjs|ts|py)$/i
const PYTHON = /^python\d+(?:\.\d+)*$/i
const WINDOW_HOST = 'Locket'
/** Lowercase: an executable whose path contains this lies inside an app bundle. */
const APP_BUNDLE_PART = '.app/contents/'

/**
 * One `agent_executables` entry: `NAME` (1-64 printable characters without `/` or `:`) or `NAME:FRAGMENT` (FRAGMENT
 * 2-200 printable characters starting with `/`). null when invalid (such an entry never matches anything).
 */
export function parseAgentRule(entry: string): AgentRule | null {
  if (typeof entry !== 'string') return null
  const colon = entry.indexOf(':')
  const name = colon < 0 ? entry : entry.slice(0, colon)
  const fragment = colon < 0 ? null : entry.slice(colon + 1)
  const nameChars = Array.from(name).length
  if (nameChars < 1 || nameChars > NAME_MAX_CHARS || !PRINTABLE.test(name) || name.includes('/')) return null
  if (fragment !== null) {
    const chars = Array.from(fragment).length
    if (chars < FRAGMENT_MIN_CHARS || chars > FRAGMENT_MAX_CHARS || !PRINTABLE.test(fragment) || !fragment.startsWith('/')) return null
  }
  return { name, fragment }
}

function basename(p: string | null): string | null {
  if (p === null) return null
  const trimmed = p.replace(/\/+$/, '')
  const b = trimmed.slice(trimmed.lastIndexOf('/') + 1)
  return b === '' ? null : b
}

/** `basename(path)` or `comm` is a known interpreter (node, python3.12, …), compared case-insensitively. */
export function isInterpreter(p: ProcessInfo): boolean {
  for (const n of [basename(p.path), p.comm]) {
    if (n === null || n === '') continue
    const lower = n.toLowerCase()
    if (AGENT_INTERPRETERS.includes(lower) || PYTHON.test(lower)) return true
  }
  return false
}

/**
 * names(p): the lowercased basename of the path, comm, name, the basename of argv[0] and, for an interpreter, the
 * basename of its script; each with one trailing .js/.mjs/.cjs/.ts/.py removed.
 */
export function processNames(p: ProcessInfo): Set<string> {
  const raw = [basename(p.path), p.comm, p.name, basename(p.argv0)]
  if (isInterpreter(p)) raw.push(basename(p.script))
  const out = new Set<string>()
  for (const n of raw) {
    if (n === null || n === '') continue
    const stripped = n.toLowerCase().replace(SCRIPT_SUFFIX, '')
    if (stripped !== '') out.add(stripped)
  }
  return out
}

/** paths(p): the executable path, plus the script for an interpreter. */
export function processPaths(p: ProcessInfo): string[] {
  const out: string[] = []
  if (p.path !== null) out.push(p.path)
  if (p.script !== null && isInterpreter(p)) out.push(p.script)
  return out
}

/** The first rule (settings order) matching p, or null. NAME: case-insensitive name; NAME:FRAGMENT: path substring. */
function matchingRule(p: ProcessInfo, rules: readonly AgentRule[]): AgentRule | null {
  let names: Set<string> | null = null
  let paths: string[] | null = null
  for (const r of rules) {
    if (r.fragment === null) {
      names ??= processNames(p)
      if (names.has(r.name.toLowerCase())) return r
    } else {
      paths ??= processPaths(p)
      const fragment = r.fragment
      if (paths.some(x => x.includes(fragment))) return r
    }
  }
  return null
}

function rulesOf(settings: Pick<Settings, 'agent_executables'>): AgentRule[] {
  const out: AgentRule[] = []
  for (const e of Array.isArray(settings.agent_executables) ? settings.agent_executables : []) {
    const r = parseAgentRule(e)
    if (r !== null) out.push(r)
  }
  return out
}

/** Markers of p that still are in the settings' list, only from a readable environment (never an Apple binary's). */
function markersOf(p: ProcessInfo, known: ReadonlySet<string>): string[] {
  if (p.env !== 'read') return []
  return p.markers.filter(m => known.has(m))
}

/** The display name: `locket` for our CLI, `Locket` for the window host, else basename(path) ?? comm. */
function displayName(p: ProcessInfo, index: number): string {
  if (index === 0) {
    if (basename(p.path) === WINDOW_HOST || p.comm === WINDOW_HOST) return WINDOW_HOST
    const names = processNames(p)
    if (names.has('node') || names.has('locket')) return 'locket'
  }
  return basename(p.path) ?? (p.comm !== '' ? p.comm : p.name !== '' ? p.name : String(p.pid))
}

function rootOf(p: ProcessInfo, name: string): NonNullable<AgentDetection['root']> {
  return { pid: p.pid, uniqueid: p.uniqueid, start: p.start, name, path: p.path }
}

/**
 * §8.3 on a verified identity:
 * - by executable: the nearest process of chain[1..] (never the peer, our own client; never launchd) matching an
 *   `agent_executables` rule → agent {name: the rule's NAME, pid, via 'executable'}, root = that process;
 * - by marker: otherwise, a process with a marker of `agent_env_markers` (only readable environments carry any) →
 *   agent {name 'an AI agent', pid null, via 'marker', marker: the first spec of the nearest marked process}, root
 *   null (the agent has no process of its own in the chain: tokens are refused);
 * - no agent: the process that invoked the CLI is the root unless it is launchd (then null). For the packaged CLI,
 *   that process is the parent of the attested launcher. A user grant this request approves is bound to that root
 *   unless its own parent is launchd or it is an app bundle process (grantRootOf); otherwise the request gets no grant.
 * `chain`: the display items for chain[0..] up to and excluding launchd, at most 8, with `agent` and `root` flags.
 */
export function detectAgent(identity: VerifiedIdentity, settings: Pick<Settings, 'agent_executables' | 'agent_env_markers'>): AgentDetection {
  const procs = identity.chain
  // Only an attested CLI has the signed, per-invocation launcher at index 1.
  // Its parent owns the session. Keep all kernel links and inherited marker checks.
  const firstCaller = identity.trustedCLI === true ? 2 : 1
  const rules = rulesOf(settings)
  const known = new Set(Array.isArray(settings.agent_env_markers) ? settings.agent_env_markers : [])

  let agent: AgentDetection['agent'] = null
  let agentIndex = -1
  let root: AgentDetection['root'] = null
  let rootIndex = -1

  for (let i = firstCaller; i < procs.length; i++) {
    const p = procs[i]!
    if (p.pid === LAUNCHD_PID) break
    const rule = matchingRule(p, rules)
    if (rule !== null) {
      agent = { name: rule.name, pid: p.pid, via: 'executable' }
      agentIndex = i
      root = rootOf(p, rule.name)
      rootIndex = i
      break
    }
  }
  if (agent === null) {
    for (const p of procs) {
      if (p.pid === LAUNCHD_PID) break
      const marks = markersOf(p, known)
      if (marks.length > 0) {
        agent = { name: 'an AI agent', pid: null, via: 'marker', marker: marks[0]! }
        break
      }
    }
  }
  if (agent === null) {
    const parent = procs[firstCaller]
    if (parent !== undefined && parent.pid !== LAUNCHD_PID) {
      root = rootOf(parent, displayName(parent, firstCaller))
      rootIndex = firstCaller
    }
  }

  const chain: ChainItem[] = []
  for (let i = 0; i < procs.length && chain.length < MAX_CHAIN_ITEMS; i++) {
    if (i > 0 && i < firstCaller) continue
    const p = procs[i]!
    if (p.pid === LAUNCHD_PID) break
    chain.push({
      name: i === agentIndex ? agent!.name : displayName(p, i),
      pid: p.pid,
      agent: i === agentIndex,
      root: i === rootIndex,
    })
  }
  return { agent, root, chain }
}

/**
 * True when the verified executable path is unreadable, or lies inside an app bundle (`.app/Contents/`, in any letter
 * case) and is not Python. Python is left out because its framework builds, the python3 of Apple's command line tools
 * included, run from `Python.app/Contents/MacOS/Python`.
 */
function appBundleProcess(p: ProcessInfo): boolean {
  if (p.path === null) return true
  if (!p.path.toLowerCase().includes(APP_BUNDLE_PART)) return false
  const exe = (basename(p.path) ?? '').toLowerCase()
  return exe !== 'python' && !PYTHON.test(exe)
}

/**
 * §9.3: the session root a user grant approved by this request is bound to, or null (Once only). Only with no agent:
 * the detection's root, the process that ran `locket` (chain[1], chain[2] for the attested CLI), and only when:
 * - the next process of the verified chain, that root's parent, is not launchd. A process whose parent is launchd
 *   (started or adopted by it) is either a host that outlives the command and starts other sessions (a tmux server
 *   running `tmux new-window 'locket add X'`, an app's main process that runs `locket` itself) or a process that left
 *   its session (a shell adopted after its parent exited);
 * - the root is not an app bundle process (appBundleProcess). Such processes include Code Helper, Cursor Helper and
 *   other Electron helpers, which host other sessions: a VS Code task runs `locket` from the Code Helper that also
 *   hosts every VS Code terminal. Other bundle executables, such as Xcode's make, get Once only too. A root whose path
 *   cannot be read counts as one, since it cannot be told apart from such a host. A shell whose parent is in a bundle,
 *   such as a VS Code terminal's zsh, is the root itself and keeps durations.
 * A grant bound to such a root could cover commands that do not come from the person's shell, such as an agent's
 * `tmux new-window 'locket rm Y'` or a command in another VS Code terminal, so none is created.
 */
export function grantRootOf(identity: VerifiedIdentity, det: AgentDetection): AgentDetection['root'] {
  const root = det.root
  if (det.agent !== null || root === null) return null
  const rootIndex = identity.trustedCLI === true ? 2 : 1
  const p = identity.chain[rootIndex]
  if (p === undefined || p.pid !== root.pid || p.uniqueid !== root.uniqueid || p.start !== root.start) return null
  const parent = identity.chain[rootIndex + 1]
  if (parent === undefined || parent.pid === LAUNCHD_PID) return null
  if (appBundleProcess(p)) return null
  return root
}

/** `locket ← zsh ← claude (4242) ← zsh ← Code Helper ← Code`: names, with ` (pid)` after agent and root items. */
export function chainText(chain: ChainItem[]): string {
  return chain.map(c => (c.agent || c.root ? `${c.name} (${c.pid})` : c.name)).join(' ← ')
}

/** `claude (4242)` (by executable), `an AI agent (CURSOR_AGENT=1)` (by marker), null (no agent). */
export function agentLabel(d: AgentDetection): string | null {
  const a = d.agent
  if (a === null) return null
  if (a.via === 'executable' && a.pid !== null) return `${a.name} (${a.pid})`
  return `${a.name} (${a.marker ?? 'marker'})`
}

/**
 * The token and grant binding check: the identity is verified and a process of chain[1..] (chain[2..] for the attested
 * CLI, whose launcher is per invocation) is `root` (same pid, uniqueid and start). A root that exited cannot appear in
 * a later verified chain (launchd adopts its children), and a reused pid matches neither uniqueid nor start.
 */
export function insideSession(identity: PeerIdentity | null | undefined, root: ProcessRef): boolean {
  if (identity === null || identity === undefined || identity.verified !== true) return false
  return identity.chain.slice(identity.trustedCLI === true ? 2 : 1).some(p => p.pid === root.pid && p.uniqueid === root.uniqueid && p.start === root.start)
}

/** One line for panels, `doctor` and the audit (§8.1). */
export function unverifiedText(reason: UnverifiedReason): string {
  switch (reason) {
    case 'no_helper': return 'the native helper is not available, so the calling process cannot be verified'
    case 'helper_failed': return 'the native helper could not read the calling process'
    case 'pid_reused':
    case 'link_broken': return 'the calling process changed while it was being read'
    case 'too_deep': return 'the calling process is nested too deeply to verify'
    default: return 'the calling process could not be verified'
  }
}
