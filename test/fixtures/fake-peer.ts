/**
 * Test doubles for process identity (ARCHITECTURE §8.1, §8.2): a PeerIdentityProvider of kind `fake` returning
 * scripted identities, a ProcessExitWatcher whose exits a test triggers, builders for verified chains, the helper's
 * `peer` JSON for FAKE_HELPER_PEER, and the callers of the §18 world (human, tmux, Claude Code native and npm, a
 * marker-only agent, the window host, every unverified reason) plus the chain the peer spike observed.
 *
 * The fake picks an identity by the request's `caller.pid` (a test convenience; production never reads caller.pid for
 * identity): the agent may pass it as `identify(socket, {markers, callerPid})` (or `caller`), else `pidOf(conn)`
 * decides, else the next queued identity, else `fallback`. Nothing here runs `ps` or reads another process.
 */
import type {
  PeerIdentity, PeerIdentityProvider, ProcessExitWatcher, ProcessInfo, ProcessRef, UnverifiedReason,
} from '../../src/types.js'

type Verified = Extract<PeerIdentity, { verified: true }>

const UID = typeof process.getuid === 'function' ? process.getuid() : 501

/** One process of a chain to build; links (ppid, puniqueid, link) are computed by chainOf. */
export interface ProcSpec {
  pid: number
  /** Kernel p_name (≤ 32) and p_comm (≤ 16); default: the path's basename, cut. */
  name?: string
  comm?: string
  path?: string | null
  argv0?: string | null
  script?: string | null
  env?: ProcessInfo['env']
  markers?: string[]
  uid?: number
  uniqueid?: number
  pidversion?: number
  start?: number
  /** The edge to the next item is an adoption by launchd (tmux servers, nohup): this process's ppid is 1. */
  adopted?: boolean
}

const BOOT = 1_788_009_882_954_694   // µs, launchd's start in the spike sample

export const LAUNCHD: ProcessInfo = {
  pid: 1, ppid: 0, pidversion: 655, uniqueid: 1, puniqueid: 0, start: BOOT, uid: 0, name: 'launchd', comm: 'launchd',
  path: '/sbin/launchd', argv0: null, script: null, env: 'unreadable', markers: [], link: 'parent',
}

function basename(p: string | null | undefined): string {
  if (p === null || p === undefined) return ''
  return p.slice(p.lastIndexOf('/') + 1)
}

/**
 * A complete chain, nearest first, ending with launchd (appended when the last spec is not pid 1). uniqueid defaults
 * to pid × 1000 + 7, start to a time derived from pid, pidversion to pid × 10 + 3, uid to this process's uid. Every
 * link satisfies §8.1: child.ppid = parent.pid and child.puniqueid = parent.uniqueid, or (adopted) ppid 1 with
 * puniqueid naming a parent that exited.
 */
export function chainOf(specs: ProcSpec[]): ProcessInfo[] {
  const items: ProcessInfo[] = specs.filter(s => s.pid !== 1).map((s, i) => {
    const path = s.path === undefined ? null : s.path
    const base = basename(path)
    const env = s.env ?? 'read'
    return {
      pid: s.pid,
      ppid: 0,
      pidversion: s.pidversion ?? s.pid * 10 + 3,
      uniqueid: s.uniqueid ?? s.pid * 1000 + 7,
      puniqueid: 0,
      start: s.start ?? BOOT + 1_000_000 * (s.pid + 1000),
      uid: s.uid ?? UID,
      name: s.name ?? (base.slice(0, 32) || `proc${s.pid}`),
      comm: s.comm ?? (base.slice(0, 16) || `proc${s.pid}`),
      path,
      argv0: s.argv0 === undefined ? (base || null) : s.argv0,
      script: s.script ?? null,
      env,
      markers: env === 'read' ? [...(s.markers ?? [])] : [],
      link: i === 0 ? 'peer' : 'parent',
    }
  })
  items.push({ ...LAUNCHD, link: 'parent' })
  const live = specs.filter(s => s.pid !== 1)
  for (let i = 0; i < items.length - 1; i++) {
    const child = items[i]!
    const parent = items[i + 1]!
    if (live[i]?.adopted === true) {
      if (parent.pid !== 1) throw new Error('fake-peer: only launchd adopts')
      child.ppid = 1
      child.puniqueid = child.uniqueid - 1   // the parent that exited
      parent.link = 'adopted'
    } else {
      child.ppid = parent.pid
      child.puniqueid = parent.uniqueid
    }
  }
  return items
}

/** A verified identity over chainOf(specs). */
export function verified(specs: ProcSpec[]): Verified {
  const chain = chainOf(specs)
  return { verified: true, peer: { pid: chain[0]!.pid, pidversion: chain[0]!.pidversion, uid: UID }, chain }
}

const UNVERIFIED_TEXT: Record<UnverifiedReason, string> = {
  no_helper: 'the native helper is not available, so the calling process cannot be verified',
  helper_failed: 'the native helper could not read the calling process',
  pid_reused: 'the calling process changed while it was being read',
  link_broken: 'the calling process changed while it was being read',
  too_deep: 'the calling process is nested too deeply to verify',
}

export function unverified(reason: UnverifiedReason): Extract<PeerIdentity, { verified: false }> {
  return { verified: false, reason, detail: UNVERIFIED_TEXT[reason] }
}

/** The helper's `peer` answer for a verified identity (FAKE_HELPER_PEER, validatePeerAnswer tests). */
export function peerAnswerJson(identity: Verified, peer: Partial<Record<'euid' | 'egid' | 'ruid' | 'rgid' | 'auid' | 'asid', number>> = {}): Record<string, unknown> {
  return {
    type: 'peer',
    peer: { pid: identity.peer.pid, pidversion: identity.peer.pidversion, euid: identity.peer.uid, egid: 20, ruid: identity.peer.uid, rgid: 20, auid: identity.peer.uid, asid: 100024, ...peer },
    chain: identity.chain.map(p => ({ ...p, markers: [...p.markers] })),
    complete: true,
    reason: null,
  }
}

/** A refRoot of a chain item (what a token records). */
export function refOf(p: ProcessInfo): ProcessRef {
  return { pid: p.pid, uniqueid: p.uniqueid, start: p.start }
}

// ---------------------------------------------------------------------------
// The callers of the §18 world. Pids are distinct so a test can key identities by caller.pid.

export const HOME_DIR = '/Users/me'
export const CLI_NODE = '/opt/homebrew/Cellar/node/24.20.0/bin/node'
export const CLI_SCRIPT = '/opt/homebrew/lib/node_modules/load-secrets/dist/cli/main.js'
export const CLAUDE_MARKERS = ['CLAUDECODE=1', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT']

/** Our CLI as the peer: `node …/load-secrets/dist/cli/main.js`. */
export function cli(pid: number, markers: string[] = []): ProcSpec {
  return { pid, name: 'node', comm: 'node', path: CLI_NODE, argv0: 'node', script: CLI_SCRIPT, env: 'read', markers }
}

function zsh(pid: number, extra: Partial<ProcSpec> = {}): ProcSpec {
  return { pid, name: 'zsh', comm: 'zsh', path: '/bin/zsh', argv0: '-zsh', env: 'hidden', ...extra }
}

const LOGIN = (pid: number): ProcSpec => ({ pid, name: 'login', comm: 'login', path: '/usr/bin/login', argv0: 'login', env: 'unreadable', uid: 0 })
const ITERM = (pid: number): ProcSpec => ({ pid, name: 'iTerm2', comm: 'iTerm2', path: '/Applications/iTerm.app/Contents/MacOS/iTerm2', env: 'read' })

export const PIDS = {
  humanApi: 5101, humanWorktree: 5201, humanTmux: 5301, claudeNative: 6102, claudeNpm: 6202, markerOnly: 6302,
  window: 7001, spike: 66342,
  claudeNativeAgent: 4242, claudeNpmAgent: 4343,
  unverified: { no_helper: 8001, helper_failed: 8002, pid_reused: 8003, link_broken: 8004, too_deep: 8005 } as Record<UnverifiedReason, number>,
} as const

/** A person in a terminal: `secrets ← zsh ← login ← iTerm2`. Root = the terminal's zsh. */
export const HUMAN_API = verified([cli(5101), zsh(5100), LOGIN(5099), ITERM(5000)])
/** The same person in a second worktree's terminal tab. */
export const HUMAN_WORKTREE = verified([cli(5201), zsh(5200), LOGIN(5199), ITERM(5000)])
/** A person in a tmux pane: the tmux server was adopted by launchd (an `adopted` edge; the chain is complete). */
export const HUMAN_TMUX = verified([
  cli(5301), zsh(5300, { argv0: '-zsh' }),
  { pid: 5299, name: 'tmux', comm: 'tmux', path: '/opt/homebrew/Cellar/tmux/3.5a/bin/tmux', argv0: 'tmux', env: 'read', adopted: true },
])
/**
 * Claude Code's native binary: comm and name are its version (`2.1.319`), the path is under
 * ~/.local/share/claude/versions/, argv0 `claude`; its markers show only in the non-Apple CLI, never in the
 * per-command /bin/zsh it starts for each Bash call, and not in claude itself.
 */
export const CLAUDE_NATIVE = verified([
  cli(6102, CLAUDE_MARKERS), zsh(6101, { argv0: '/bin/zsh' }),
  { pid: 4242, name: '2.1.319', comm: '2.1.319', path: `${HOME_DIR}/.local/share/claude/versions/2.1.319`, argv0: 'claude', env: 'read' },
  zsh(6000), LOGIN(5999), ITERM(5000),
])
/** Claude Code from npm: `node …/@anthropic-ai/claude-code/cli.js`. */
export const CLAUDE_NPM = verified([
  cli(6202, CLAUDE_MARKERS), zsh(6201, { argv0: '/bin/zsh' }),
  { pid: 4343, name: 'node', comm: 'node', path: CLI_NODE, argv0: 'node', script: '/opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js', env: 'read' },
  zsh(6200), LOGIN(6199), ITERM(5000),
])
/**
 * A marker-only agent (Cursor's IDE agent): CURSOR_AGENT=1 on the CLI, a per-command /bin/zsh with a hidden
 * environment above it, then Cursor's own processes, none of them an agent executable.
 */
export const MARKER_ONLY = verified([
  cli(6302, ['CURSOR_AGENT=1']), zsh(6301, { argv0: '/bin/zsh' }),
  { pid: 6300, name: 'Cursor Helper (Plugin)', comm: 'Cursor Helper (', path: '/Applications/Cursor.app/Contents/Frameworks/Cursor Helper (Plugin).app/Contents/MacOS/Cursor Helper (Plugin)', env: 'read' },
  { pid: 6299, name: 'Cursor', comm: 'Cursor', path: '/Applications/Cursor.app/Contents/MacOS/Cursor', env: 'read' },
])
/** The window host, started by LaunchServices: `Load Secrets ← launchd` (no root: tokens refused, no shell). */
export const WINDOW = verified([
  { pid: 7001, name: 'Load Secrets', comm: 'Load Secrets', path: `${HOME_DIR}/.npm-global/lib/node_modules/@load-secrets/darwin-arm64/app/Load Secrets.app/Contents/MacOS/Load Secrets`, argv0: `${HOME_DIR}/.npm-global/lib/node_modules/@load-secrets/darwin-arm64/app/Load Secrets.app/Contents/MacOS/Load Secrets`, env: 'read' },
])
/** A script started by launchd directly (`launchctl submit`, a double fork): no agent, no root. */
export const LAUNCHD_CHILD = verified([cli(7101)])

/**
 * The chain the peer spike observed for a CLI run by Claude Code's Bash tool inside VS Code (native/spike-peer/
 * README.md §2), with the numbers of its "Proposed JSON" for the first three processes: node ← zsh (per-command) ←
 * 2.1.319 (Claude Code) ← zsh (the terminal shell) ← Code Helper ← Code ← launchd.
 */
export const SPIKE_ANSWER: Record<string, unknown> = {
  type: 'peer',
  peer: { pid: 66342, pidversion: 24773598, euid: UID, egid: 20, ruid: UID, rgid: 20, auid: UID, asid: 100024 },
  chain: [
    { pid: 66342, ppid: 66341, pidversion: 24773598, uniqueid: 12989640, puniqueid: 12989639, start: 1794159759602981,
      uid: UID, name: 'node', comm: 'node', path: '/opt/homebrew/Cellar/node@24/24.20.0/bin/node', argv0: 'node',
      script: '/opt/homebrew/lib/node_modules/load-secrets/dist/cli/main.js', env: 'read',
      markers: ['CLAUDECODE=1', 'CLAUDE_CODE_ENTRYPOINT', 'AI_AGENT'], link: 'peer' },
    { pid: 66341, ppid: 84195, pidversion: 24773596, uniqueid: 12989639, puniqueid: 12610619, start: 1794159759599562,
      uid: UID, name: 'zsh', comm: 'zsh', path: '/bin/zsh', argv0: '/bin/zsh', env: 'hidden', markers: [], link: 'parent' },
    { pid: 84195, ppid: 93217, pidversion: 24302457, uniqueid: 12610619, puniqueid: 11129989, start: 1794141246357487,
      uid: UID, name: '2.1.319', comm: '2.1.319', path: '/Users/me/.local/share/claude/versions/2.1.319', argv0: 'claude',
      env: 'read', markers: [], link: 'parent' },
    { pid: 93217, ppid: 20074, pidversion: 23111001, uniqueid: 11129989, puniqueid: 10200074, start: 1794100000000000,
      uid: UID, name: 'zsh', comm: 'zsh', path: '/bin/zsh', argv0: '-zsh', env: 'hidden', markers: [], link: 'parent' },
    { pid: 20074, ppid: 20009, pidversion: 20000741, uniqueid: 10200074, puniqueid: 10200009, start: 1794000000100000,
      uid: UID, name: 'Code Helper', comm: 'Code Helper', path: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper',
      argv0: '/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper', env: 'read', markers: [], link: 'parent' },
    { pid: 20009, ppid: 1, pidversion: 20000091, uniqueid: 10200009, puniqueid: 1, start: 1794000000000000,
      uid: UID, name: 'Code', comm: 'Code', path: '/Applications/Visual Studio Code.app/Contents/MacOS/Code',
      argv0: '/Applications/Visual Studio Code.app/Contents/MacOS/Code', env: 'read', markers: [], link: 'parent' },
    // launchd as the README prints it: no argv0 and no script keys (absent reads as null).
    { pid: 1, ppid: 0, pidversion: 655, uniqueid: 1, puniqueid: 0, start: 1788009882954694, uid: 0, name: 'launchd',
      comm: 'launchd', path: '/sbin/launchd', env: 'unreadable', markers: [], link: 'parent' },
  ],
  complete: true,
  reason: null,
}

/** Every caller of the §18 world, keyed by its CLI pid. */
export function worldIdentities(): Map<number, PeerIdentity> {
  const m = new Map<number, PeerIdentity>([
    [PIDS.humanApi, HUMAN_API], [PIDS.humanWorktree, HUMAN_WORKTREE], [PIDS.humanTmux, HUMAN_TMUX],
    [PIDS.claudeNative, CLAUDE_NATIVE], [PIDS.claudeNpm, CLAUDE_NPM], [PIDS.markerOnly, MARKER_ONLY], [PIDS.window, WINDOW],
  ])
  for (const [reason, pid] of Object.entries(PIDS.unverified) as [UnverifiedReason, number][]) m.set(pid, unverified(reason))
  return m
}

// ---------------------------------------------------------------------------
// The provider

export interface IdentifyCall {
  conn: unknown
  markers: string[]
  callerPid: number | null
  /** Resolution order of this call (1-based) and whether it has resolved yet. */
  seq: number
  resolved: boolean
}

export interface FakePeerOptions {
  /** Identities by caller pid (default worldIdentities()). */
  identities?: Map<number, PeerIdentity | null>
  /** When no pid is known or it is not in `identities` (default: unverified helper_failed: fail closed). */
  fallback?: PeerIdentity | null
  /** Another way to find the caller pid of a connection. */
  pidOf?: (conn: unknown) => number | null
}

/**
 * PeerIdentityProvider of kind `fake`. `calls` records every identify() (for "identify runs before the mutex wait and
 * not for list"); `hold()` makes identify() wait until the returned release() is called; `queue` hands out
 * identities in order to calls without a known pid. Never rejects.
 */
export class FakePeerProvider implements PeerIdentityProvider<unknown> {
  readonly kind = 'fake' as const
  readonly identities: Map<number, PeerIdentity | null>
  fallback: PeerIdentity | null
  readonly queue: (PeerIdentity | null)[] = []
  readonly calls: IdentifyCall[] = []
  closed = false
  private readonly pidOf: ((conn: unknown) => number | null) | undefined
  private gate: Promise<void> | null = null

  constructor(opts: FakePeerOptions = {}) {
    this.identities = opts.identities ?? worldIdentities()
    this.fallback = opts.fallback === undefined ? unverified('helper_failed') : opts.fallback
    this.pidOf = opts.pidOf
  }

  /** Script the identity for a caller pid. */
  set(pid: number, identity: PeerIdentity | null): this {
    this.identities.set(pid, identity)
    return this
  }

  /** Later identify() calls wait until release() is called. */
  hold(): () => void {
    let release!: () => void
    this.gate = new Promise<void>(r => { release = r })
    const gate = this.gate
    return () => {
      release()
      if (this.gate === gate) this.gate = null
    }
  }

  private callerPid(conn: unknown, opts: Record<string, unknown>): number | null {
    if (typeof opts['callerPid'] === 'number') return opts['callerPid']
    const caller = opts['caller']
    if (typeof caller === 'object' && caller !== null && typeof (caller as { pid?: unknown }).pid === 'number') return (caller as { pid: number }).pid
    return this.pidOf?.(conn) ?? null
  }

  async identify(conn: unknown, opts: { markers: readonly string[] }): Promise<PeerIdentity | null> {
    const pid = this.callerPid(conn, opts as unknown as Record<string, unknown>)
    const call: IdentifyCall = { conn, markers: [...opts.markers], callerPid: pid, seq: this.calls.length + 1, resolved: false }
    this.calls.push(call)
    if (this.gate !== null) await this.gate
    let identity: PeerIdentity | null
    if (this.closed) identity = unverified('helper_failed')
    else if (pid !== null && this.identities.has(pid)) identity = this.identities.get(pid)!
    else if (this.queue.length > 0) identity = this.queue.shift()!
    else identity = this.fallback
    call.resolved = true
    return identity === null ? null : structuredClone(identity)
  }

  async close(): Promise<void> {
    this.closed = true
  }
}

// ---------------------------------------------------------------------------
// The exit watcher

interface FakeWatch { ref: ProcessRef; onExit: () => void; live: boolean }

function same(a: ProcessRef, b: ProcessRef): boolean {
  return a.pid === b.pid && a.uniqueid === b.uniqueid && a.start === b.start
}

/**
 * ProcessExitWatcher whose exits a test triggers: exit(ref or pid) fires every live watch of that process once (on a
 * microtask, as a helper line would arrive). A process marked gone (or exited earlier) fires at once when watched.
 */
export class FakeExitWatcher implements ProcessExitWatcher {
  readonly watches: FakeWatch[] = []
  private readonly gone: ProcessRef[] = []

  watch(ref: ProcessRef, onExit: () => void): { stop(): void } {
    const w: FakeWatch = { ref: { pid: ref.pid, uniqueid: ref.uniqueid, start: ref.start }, onExit, live: true }
    this.watches.push(w)
    if (this.gone.some(g => same(g, ref))) this.fire(w)
    return { stop: () => { w.live = false } }
  }

  private fire(w: FakeWatch): void {
    w.live = false
    queueMicrotask(() => w.onExit())
  }

  /** The process exited: fires its live watches; returns how many. Later watches of it fire at once. */
  exit(target: ProcessRef | number): number {
    let n = 0
    for (const w of this.watches) {
      const hit = typeof target === 'number' ? w.ref.pid === target : same(w.ref, target)
      if (!w.live || !hit) continue
      if (!this.gone.some(g => same(g, w.ref))) this.gone.push({ ...w.ref })
      this.fire(w)
      n++
    }
    if (typeof target !== 'number' && !this.gone.some(g => same(g, target))) this.gone.push({ ...target })
    return n
  }

  /** Mark a process gone before anything watches it (a root that exited while no watch ran). */
  markGone(ref: ProcessRef): void {
    this.gone.push({ ...ref })
  }

  /** The processes watched right now (live watches). */
  active(): ProcessRef[] {
    return this.watches.filter(w => w.live).map(w => ({ ...w.ref }))
  }
}
