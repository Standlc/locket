/**
 * `locket agent status | stop`, `locket settings`, `locket doctor`. Owner: CLI.
 *
 * `agent status` never starts the agent: the agent's pid, the vault (path and format), unlocked, live grants and
 * tokens, protectors, the helper, peer identity (`kernel` / `none (WHY)`), the lock watch, where the agent was started
 * from, the window bundle, the settings.
 * An agent left running by another version of Locket cannot be authenticated, and one that waits for an approval does
 * not answer in time. `status` and `doctor` say so instead of "not running", and `stop` still asks either to exit.
 * `doctor` checks Node, file modes, the socket, the terminal, tools, the helper, the Secure Enclave, the GUI session,
 * the vault format, peer identity and the window (✓ ok, ✗ failed → exit 1, ! a note), then sends `status` with
 * `whoami` (starting the agent if needed) and prints `this process:` as the agent sees it: its chain, the detected
 * agent, and where a token would be bound or why tokens are refused (or why it is unverified), then the agent lists
 * in force. Doctor only runs the helper's non-interactive `version` and `available`: it never shows a panel.
 * The lines of `agent status` and `doctor` go through displaySafe: process names, paths and the agent's and helper's
 * explanations are shown, never acted on by the terminal.
 * `settings` shows or changes the settings; `--agents` / `--agent-markers` replace a whole list (comma-separated).
 */
import fs from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import path from 'node:path'
import type { Stats } from 'node:fs'
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import { pathsFor } from '../../paths.js'
import type { HelperStatus, StatusResponse, WatchState } from '../../protocol.js'
import { PROTOCOL_VERSION } from '../../protocol.js'
import { HELPER_PROTOCOL } from '../../native/helper.js'
import type { HelperAvailability } from '../../native/helper.js'
import { NoAnswerError } from '../../agent/client.js'
import { stopAgentHint } from '../../native/agent-auth.js'
import { shellJoin } from '../../resolve.js'
import { displayPath } from '../../scopes.js'
import type { Settings } from '../../types.js'
import { DEFAULT_SETTINGS, SecretsError } from '../../types.js'
import { ui } from '../../ui.js'
import { displaySafe } from '../format.js'
import { base, fileExists, parseCount, printLines, usage } from './shared.js'

const STOP_WAIT_MS = 3_000
const POLL_MS = 50
const MIN_NODE_MAJOR = 22
const NOT_AUTHENTICATED = 'running, but this version of Locket cannot authenticate it; it may be from another version'
const NO_ANSWER = 'running, but it did not answer in time; it may be waiting for an approval'

type ProtectorKind = StatusResponse['protectors'][number]

/** `protectors: passphrase, se (Touch ID)`; `none` without a vault, `unknown` when it cannot be read. */
export function protectorsLine(kinds: ProtectorKind[] | null | undefined): string {
  if (kinds === undefined || kinds === null) return 'protectors: unknown'
  if (kinds.length === 0) return 'protectors: none'
  return `protectors: ${kinds.map(k => (k === 'se' ? 'se (Touch ID)' : k)).join(', ')}`
}

/** `lock watch: <state> (…)`: until-lock grants are offered only while it is `ready`. */
export function watchLine(state: WatchState, ctx: { startedFrom?: string; gui?: boolean } = {}): string {
  const note: Record<WatchState, string> = {
    ready: ' (until lock offered)',
    starting: '',
    stopped: ' (runs while the key is held)',
    failed: ' (until lock not offered)',
    unavailable: ' (no helper: until lock not offered)',
  }
  if (state !== 'failed' && state !== 'unavailable') {
    if (ctx.startedFrom === 'ssh') return `lock watch: ${state} (until lock not offered: the agent was started over SSH)`
    if (ctx.gui === false) return `lock watch: ${state} (until lock not offered while the screen is locked or nobody is at the console)`
  }
  return `lock watch: ${state}${note[state] ?? ''}`
}

export function helperLine(h: HelperStatus | null | undefined): string {
  if (h === null || h === undefined) return 'helper: none (no Touch ID panel; the passphrase is asked instead)'
  if (h.why !== undefined && h.why !== '') return `helper: ${displayPath(h.path)} ${h.version ?? 'version unknown'} (unusable: ${h.why})`
  const yn = (b: boolean): string => (b ? 'yes' : 'no')
  return `helper: ${displayPath(h.path)} ${h.version ?? 'version unknown'} (secure enclave ${yn(h.se)}, gui session ${yn(h.gui)}, biometry ${h.biometry})`
}

/** `peer identity: kernel` / `peer identity: none (WHY)` / `peer identity: fake (tests)`. */
export function peerLine(s: Pick<StatusResponse, 'peerIdentity' | 'peerWhy'>): string {
  if (s.peerIdentity === 'kernel') return 'peer identity: kernel'
  if (s.peerIdentity === 'fake') return 'peer identity: fake (tests)'
  return `peer identity: none (${s.peerWhy ?? 'the native helper is not available'}; no user grants, no tokens: every run asks)`
}

/** `vault: PATH (format 2)` / `(missing)`. */
export function vaultLine(vaultPath: string, format: 2 | null): string {
  if (format === null) return `vault: ${displayPath(vaultPath)} (missing)`
  return `vault: ${displayPath(vaultPath)} (format 2)`
}

/** `window: PATH` / `window: PATH (dev build)` / `window: unavailable (WHY)`. */
export function windowLine(w: ReturnType<CliDeps['windowAvailable']>): string {
  if (!w.ok) return `window: unavailable (${w.why})`
  return `window: ${displayPath(w.bundle.path)}${w.bundle.dev ? ' (dev build)' : ''}`
}

/** The `this process:` block of doctor (from `status` with `whoami`), terminal-safe (process names are anything). */
export function requesterLines(r: NonNullable<StatusResponse['requester']>): string[] {
  if (!r.verified) {
    return [
      `this process: not verified (${displaySafe(r.whyUnverified ?? 'the calling process could not be verified')})`,
      '  treated as possibly an AI agent: no user grant covers it and no token is issued or accepted',
    ]
  }
  const lines = [`this process: ${displaySafe(r.chain)}`]
  lines.push(r.agent !== null ? `  AI agent: ${displaySafe(r.agent)} (user grants never cover it)` : '  no AI agent detected')
  if (r.tokenRoot !== null) lines.push(`  a token would bind to ${displaySafe(r.tokenRoot)}`)
  else lines.push(`  no token: ${displaySafe(r.tokenRefused ?? 'tokens are refused for this process')}`)
  return lines
}

/** The agent lists in force (doctor). */
export function agentListLines(s: Settings): string[] {
  return [
    `agent executables: ${s.agent_executables.length > 0 ? s.agent_executables.join(', ') : '(none)'}`,
    `agent markers: ${s.agent_env_markers.length > 0 ? s.agent_env_markers.join(', ') : '(none)'}`,
  ]
}

/** `locket settings` rows: the flag names and their values, so the output reads like the command that changes it. */
export function settingsRows(s: Settings): string[] {
  return [
    `lock-on-sleep      ${s.lock_on_sleep ? 'on' : 'off'}`,
    `idle-minutes       ${s.agent_idle_minutes}`,
    `clipboard-seconds  ${s.clipboard_clear_seconds}`,
    `agents             ${s.agent_executables.join(',')}`,
    `agent-markers      ${s.agent_env_markers.join(',')}`,
  ]
}

export function settingsLine(s: Settings): string {
  return `settings: idle ${s.agent_idle_minutes}m, lock on sleep ${s.lock_on_sleep ? 'yes' : 'no'}, clipboard clear ${s.clipboard_clear_seconds}s`
}

function parseOnOff(text: string): boolean {
  if (text === 'on') return true
  if (text === 'off') return false
  throw usage(`--lock-on-sleep takes on or off (got ${JSON.stringify(text)})`, ['locket settings --lock-on-sleep off'])
}

function parseBounded(text: string, flag: string, max: number): number {
  const n = parseCount(text, flag)
  if (n > max) throw usage(`${flag} must be at most ${max} (got ${n})`)
  return n
}

/** `--agents a,b` → ['a', 'b'] (trimmed, empty pieces dropped, duplicates removed; '' → []). */
export function parseList(text: string): string[] {
  return [...new Set(text.split(',').map(s => s.trim()).filter(s => s.length > 0))]
}

async function statOrNull(p: string): Promise<Stats | null> {
  try {
    return await fs.stat(p)
  } catch {
    return null
  }
}

function octal(st: Stats): string {
  return '0' + (st.mode & 0o777).toString(8)
}

async function which(name: string): Promise<string | null> {
  for (const dir of (process.env['PATH'] ?? '').split(path.delimiter)) {
    if (dir.length === 0) continue
    const candidate = path.join(dir, name)
    try {
      await fs.access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

async function waitForGone(p: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (!(await fileExists(p))) return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}

/** A doctor line: ✓ ok, ✗ failed (counts toward the exit status), ! a note (an optional feature not available). */
interface Check { ok: boolean; note?: boolean; text: string }

function mark(c: Check): string {
  if (c.note === true) return '!'
  return c.ok ? '✓' : '✗'
}

export function register(program: Command, deps: CliDeps): void {
  const agent = program.command('agent').description('the background agent that holds the vault key, grants and tokens')

  /** `status` from a running agent; null when it does not answer. Never starts one. */
  async function liveStatus(home: string): Promise<StatusResponse | null> {
    try {
      const client = await deps.connect({ home, autoStart: false })
      return deps.expect(await client.request({ type: 'status', v: PROTOCOL_VERSION }), 'status')
    } catch {
      return null
    }
  }

  /** Format and protectors from the vault file's plaintext header; null when it cannot be read. */
  async function fileHeader(vaultPath: string): Promise<{ format: 2; protectors: ProtectorKind[] } | null> {
    try {
      const r = await deps.readVaultFile(vaultPath)
      return { format: r.format, protectors: r.protectors.map(p => p.type) }
    } catch {
      return null
    }
  }

  agent
    .command('status')
    .description('is the agent running, is the vault unlocked, live grants and tokens, the helper and the window')
    .action(async () => {
      const home = deps.home()
      const p = pathsFor(home)
      const presence = await deps.agentPresence(home)
      const status = presence === 'running' ? await liveStatus(home) : null
      const silent = presence === 'unauthenticated' || presence === 'busy'   // running, but it tells us nothing
      const why = presence === 'unauthenticated' ? 'agent not authenticated' : presence === 'busy' ? 'agent did not answer' : 'agent not running'
      const agentLine = status !== null ? `running (pid ${status.pid})`
        : presence === 'unauthenticated' ? `${NOT_AUTHENTICATED} (stop it: ${stopAgentHint(home)})`
        : presence === 'busy' ? NO_ANSWER : 'not running'
      const header = status === null ? await fileHeader(p.vault) : null
      const vaultExists = status?.vaultExists ?? (await fileExists(p.vault))
      const format = status !== null ? status.vaultFormat : (vaultExists ? header?.format ?? null : null)
      const protectors = status?.protectors ?? (vaultExists ? header?.protectors ?? null : [])
      printLines(deps, [
        `agent: ${agentLine}`,
        vaultLine(p.vault, vaultExists ? format : null),
        `unlocked: ${silent ? 'unknown' : status?.unlocked === true ? 'yes' : 'no'}`,
        `grants: ${silent ? 'unknown' : status?.grants.length ?? 0}`,
        `tokens: ${silent ? 'unknown' : status?.tokens.length ?? 0}`,
        protectorsLine(protectors),
        status === null ? `helper: unknown (${why})` : helperLine(status.helper),
        status === null ? `peer identity: unknown (${why})` : peerLine(status),
        ...(status !== null ? [watchLine(status.watch, { startedFrom: status.startedFrom, ...(status.helper !== null ? { gui: status.helper.gui } : {}) })] : []),
        ...(status !== null ? [`started from: ${status.startedFrom}`] : []),
        windowLine(deps.windowAvailable()),
        silent ? 'settings: unknown' : settingsLine(status?.settings ?? DEFAULT_SETTINGS),
      ].map(displaySafe))
    })

  agent
    .command('stop')
    .description('ask the agent to exit (ends every grant and token)')
    .action(async () => {
      const home = deps.home()
      const p = pathsFor(home)
      const presence = await deps.agentPresence(home)
      if (presence === 'none') {
        ui.info('agent was not running')
        return
      }
      let queued = false   // the agent has the request and carries it out once the open approval ends
      try {
        if (presence === 'unauthenticated') {
          await deps.stopUnauthenticated(home)
        } else {
          // A busy agent still carries out a queued shutdown after this client has gone.
          const client = await deps.connect({ home, autoStart: false, ...(presence === 'busy' ? { timeoutMs: STOP_WAIT_MS } : {}) })
          await client.request({ type: 'shutdown', v: PROTOCOL_VERSION })
        }
      } catch (e) {
        // the agent may close the connection as it exits; the socket vanishing is the real signal
        queued = e instanceof NoAnswerError
      }
      if (!(await waitForGone(p.socket, STOP_WAIT_MS))) {
        if (queued) {
          // Not a plain kill: the agent would close its socket, look gone, and still wait for the approval.
          // The hints are bare commands: an interactive zsh does not take `# …` as a comment.
          throw new SecretsError('io', 'the agent has not stopped yet; if an approval is open, answer it and the agent stops\n'
            + 'run the first command to check again after answering, or the second to end the agent now without answering', [
            stopAgentHint(home),
            `kill -9 $(cat ${shellJoin([p.pidFile])})`,
          ])
        }
        throw new SecretsError('io', `the agent did not stop within ${STOP_WAIT_MS / 1000} s`, [
          `kill $(cat ${shellJoin([p.pidFile])})`,
          `tail -n 40 ${shellJoin([p.agentLog])}`,
        ])
      }
      ui.info('agent stopped')
      if (presence === 'unauthenticated') {
        ui.info('This version of Locket could not authenticate it. If it comes back, quit every older Locket window and run this again.')
      }
    })

  program
    .command('settings')
    .description('show the settings, or change them (always asks for approval)')
    .option('--lock-on-sleep <on|off>', 'sleeping ends every grant and token and drops the vault key (default on)')
    .option('--idle-minutes <n>', 'the agent exits after this many minutes without a request, while nothing is live (default 30)')
    .option('--clipboard-seconds <n>', 'get --copy clears the clipboard after this many seconds (default 30)')
    .option('--agents <list>', 'agent executables, comma-separated: NAME or NAME:/path/fragment (replaces the list)')
    .option('--agent-markers <list>', 'agent environment markers, comma-separated: NAME or NAME=VALUE (replaces the list)')
    .action(async (opts: { lockOnSleep?: string; idleMinutes?: string; clipboardSeconds?: string; agents?: string; agentMarkers?: string }) => {
      const patch: Partial<Settings> = {}
      if (opts.lockOnSleep !== undefined) patch.lock_on_sleep = parseOnOff(opts.lockOnSleep)
      if (opts.idleMinutes !== undefined) patch.agent_idle_minutes = parseBounded(opts.idleMinutes, '--idle-minutes', 100000)
      if (opts.clipboardSeconds !== undefined) patch.clipboard_clear_seconds = parseBounded(opts.clipboardSeconds, '--clipboard-seconds', 3600)
      if (opts.agents !== undefined) patch.agent_executables = parseList(opts.agents)
      if (opts.agentMarkers !== undefined) patch.agent_env_markers = parseList(opts.agentMarkers)
      const ctx = await deps.cliContext()
      if (Object.keys(patch).length === 0) {
        const status = await ctx.status()
        if (!status.vaultExists) throw new SecretsError('no_vault', 'no vault yet; create one first', ['locket setup'])
        printLines(deps, settingsRows(status.settings))
        return
      }
      const res = deps.expect(await deps.send(ctx.client, { type: 'settings_update', ...base(ctx), settings: patch }), 'status')
      printLines(deps, settingsRows(res.settings))
      ui.info(`settings updated: ${Object.keys(patch).map(k => k.replace(/_/g, ' ')).join(', ')}`)
    })

  program
    .command('doctor')
    .description('check the install, the vault, the helper and the window, and show this process as the agent sees it')
    .action(async () => {
      const home = deps.home()
      const p = pathsFor(home)
      const checks: Check[] = []

      const nodeVersion = process.versions.node
      const major = Number.parseInt(nodeVersion.split('.')[0] ?? '0', 10)
      checks.push({ ok: major >= MIN_NODE_MAJOR, text: `node ${nodeVersion}${major >= MIN_NODE_MAJOR ? '' : ` (need >= ${MIN_NODE_MAJOR})`}` })

      const homeStat = await statOrNull(home)
      if (homeStat === null) checks.push({ ok: false, text: `home ${displayPath(home)} missing (run: locket setup)` })
      else if (!homeStat.isDirectory()) checks.push({ ok: false, text: `home ${displayPath(home)} is not a directory` })
      else checks.push({ ok: (homeStat.mode & 0o777) === 0o700, text: `home ${displayPath(home)} mode ${octal(homeStat)}${(homeStat.mode & 0o777) === 0o700 ? '' : ' (want 0700)'}` })

      const vaultStat = await statOrNull(p.vault)
      if (vaultStat === null) {
        checks.push({ ok: false, text: `vault ${displayPath(p.vault)} missing (run: locket setup)` })
      } else {
        checks.push({ ok: vaultStat.isFile() && (vaultStat.mode & 0o777) === 0o600, text: `vault ${displayPath(p.vault)} mode ${octal(vaultStat)}${(vaultStat.mode & 0o777) === 0o600 ? '' : ' (want 0600)'}` })
        const header = await fileHeader(p.vault)
        if (header === null) checks.push({ ok: false, text: 'vault file unreadable or not a vault file' })
        else checks.push({ ok: true, text: 'vault format 2' })
      }

      const socketStat = await statOrNull(p.socket)
      if (socketStat === null) checks.push({ ok: true, text: 'socket none (agent not running)' })
      else checks.push({ ok: (socketStat.mode & 0o777) === 0o600, text: `socket ${displayPath(p.socket)} mode ${octal(socketStat)}${(socketStat.mode & 0o777) === 0o600 ? '' : ' (want 0600)'}` })

      const presence = await deps.agentPresence(home)
      if (presence === 'running') checks.push({ ok: true, text: 'agent reachable' })
      else if (presence === 'unauthenticated') checks.push({ ok: false, text: `agent ${NOT_AUTHENTICATED} (stop it: ${stopAgentHint(home)})` })
      else if (presence === 'busy') checks.push({ ok: true, note: true, text: `agent ${NO_ANSWER}` })
      else if (socketStat !== null) checks.push({ ok: false, text: 'agent socket present but nothing answers (stale; the next command replaces it)' })
      else checks.push({ ok: true, text: 'agent not running (starts on demand)' })

      const interactive = process.stdin.isTTY === true || process.stdout.isTTY === true
      checks.push({ ok: true, text: interactive ? 'terminal interactive' : 'terminal not interactive (stdin and stdout are not terminals)' })
      const tty = deps.hasTty()
      checks.push({ ok: tty, text: tty ? '/dev/tty openable (passphrase prompts work)' : '/dev/tty cannot be opened (no passphrase prompts; run from an interactive shell)' })

      const pbcopy = await which('pbcopy')
      checks.push({ ok: pbcopy !== null, text: pbcopy !== null ? `pbcopy ${pbcopy}` : 'pbcopy not on PATH (locket get --copy unavailable)' })
      const git = await which('git')
      checks.push({ ok: git !== null, text: git !== null ? `git ${git}` : 'git not on PATH (existing repositories are still detected; git is needed to initialize new ones)' })

      const located = deps.locateHelper()
      let available: HelperAvailability | null = null
      if (located.disabled) {
        checks.push({ ok: true, note: true, text: 'helper disabled (LOCKET_HELPER=none: no panels, no verified identity, so no grants or tokens; the passphrase is asked)' })
      } else if (located.helper === null) {
        checks.push({ ok: true, note: true, text: 'helper not found (no panels, no verified identity, so no grants or tokens; the passphrase still works)' })
      } else {
        const helper = located.helper
        const shown = displayPath(helper.path)
        const v = await helper.version()
        if (v.type === 'error') {
          checks.push({ ok: false, text: `helper ${shown} does not answer (${v.message})` })
        } else if (v.protocol !== HELPER_PROTOCOL) {
          checks.push({ ok: false, text: `helper ${shown} ${v.version}, protocol ${v.protocol} (this CLI speaks ${HELPER_PROTOCOL}; reinstall locket)` })
        } else {
          checks.push({ ok: true, text: `helper ${shown} ${v.version}, protocol ${v.protocol}` })
          const a = await helper.available()
          if (a.type === 'error') checks.push({ ok: false, text: `helper availability check failed (${a.message})` })
          else available = a
        }
      }
      if (available !== null) {
        if (!available.se) checks.push({ ok: true, note: true, text: 'secure enclave not available on this Mac (passphrase only; no agent tokens)' })
        else if (available.biometry === 'touchID') checks.push({ ok: true, text: 'secure enclave available (Touch ID ready)' })
        else checks.push({ ok: true, text: 'secure enclave available (Touch ID not usable right now: the sheet offers the login password)' })
      }
      if (!deps.gui()) checks.push({ ok: true, note: true, text: 'gui session: no, over SSH (the passphrase is asked on this terminal; no window, no token panel)' })
      else if (available !== null && !available.gui) checks.push({ ok: true, note: true, text: 'gui session: none on the console (no panel can appear)' })
      else checks.push({ ok: true, text: available !== null ? 'gui session (console, not over SSH)' : 'gui session (not over SSH)' })

      const window = deps.windowAvailable()
      checks.push(window.ok ? { ok: true, text: windowLine(window).replace(/^window: /, 'window ') } : { ok: true, note: true, text: `window unavailable (${window.why})` })

      // The agent's view of this process: needs the agent (started if needed).
      let status: StatusResponse | null = null
      if (presence === 'running' || presence === 'none') {
        try {
          const client = await deps.connect({ home, autoStart: true })
          status = deps.expect(await client.request({ type: 'status', v: PROTOCOL_VERSION, whoami: true }), 'status')
        } catch (e) {
          checks.push({ ok: false, text: `agent did not answer (${e instanceof Error ? e.message : String(e)})` })
        }
      }
      if (status !== null) {
        checks.push(status.peerIdentity === 'none'
          ? { ok: true, note: true, text: peerLine(status) }
          : { ok: true, text: peerLine(status) })
        if (vaultStat !== null) {
          checks.push(status.protectors.includes('se')
            ? { ok: true, text: 'touch id enrolled in this vault' }
            : { ok: true, note: true, text: 'touch id not enrolled in this vault (locket enroll-touch-id; agent tokens need it)' })
        }
        checks.push({ ok: true, text: `grants ${status.grants.length}, tokens ${status.tokens.length}` })
      }

      printLines(deps, checks.map(c => `${mark(c)} ${displaySafe(c.text)}`))
      if (status !== null) {
        printLines(deps, ['', ...(status.requester !== undefined ? requesterLines(status.requester) : ['this process: unknown (the agent did not say)']), ...agentListLines(status.settings)])
      }
      const failed = checks.filter(c => !c.ok).length
      if (failed > 0) throw new SecretsError('io', `${failed} check${failed > 1 ? 's' : ''} failed`)
    })
}
