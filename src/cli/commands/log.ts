/**
 * `locket log [--project P] [--env E] [-n N]`. Owner: CLI.
 * Reads audit.jsonl directly (readAudit) and never contacts (or starts) the agent. Columns: TIME, PROJECT, ENV, WHAT
 * (the command, or the op), N (names), OUTCOME (with the grant or token id, the error code, the denial reason), BY
 * (the detected agent, `unverified` when the chain could not be read, else the chain). Every cell goes through
 * displaySafe before it is cut to width: the audit log keeps the command and process names exactly as recorded, and an
 * escape sequence in them shows as `�` instead of rewriting the table.
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import { readAudit } from '../../agent/audit.js'
import { pathsFor } from '../../paths.js'
import { shellJoin } from '../../resolve.js'
import type { AuditEntry } from '../../types.js'
import { ui } from '../../ui.js'
import { displaySafe, truncate, when } from '../format.js'
import { parseCount, printTable } from './shared.js'

const WHAT_WIDTH = 40
const BY_WIDTH = 48

/** Denial reasons the agent records in `detail`. */
const DENIAL_DETAILS: ReadonlySet<string> = new Set(['user', 'cancelled', 'timeout', 'client_gone'])

/** "16:32" today, else "Nov 7 16:32"; "?" for an unparseable timestamp. */
export function formatTime(iso: string, now: number): string {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) return '?'
  return when(ms, now)
}

/**
 * `grant 1a2b3c4d`, `token 1a2b3c4d`, `error CODE`, `denied WHY`, `none EVENT` for agent-initiated locks and token
 * and grant ends, else the outcome. Terminal-safe (displaySafe).
 */
export function outcomeCell(e: AuditEntry): string {
  return displaySafe(outcomeText(e))
}

function outcomeText(e: AuditEntry): string {
  if (e.outcome === 'grant' && e.grant_id !== undefined) return `grant ${e.grant_id.slice(0, 8)}`
  if (e.outcome === 'token' && e.token_id !== undefined) return `token ${e.token_id.slice(0, 8)}`
  if (e.outcome === 'prompt' && e.token_id !== undefined) return `prompt (token ${e.token_id.slice(0, 8)})`
  if (e.outcome === 'error' && e.detail !== undefined) return `error ${e.detail}`
  if (e.outcome === 'denied' && e.detail !== undefined && DENIAL_DETAILS.has(e.detail)) return `denied ${e.detail}`
  if ((e.op === 'lock' || e.op === 'token_end' || e.op === 'grant_end') && e.outcome === 'none' && e.detail !== undefined && e.command.length === 0) return `none ${e.detail}`
  return e.outcome
}

/** The detected agent, `unverified`, or the chain cut to BY_WIDTH; terminal-safe (displaySafe). */
export function byCell(e: AuditEntry): string {
  if (e.agent !== undefined && e.agent !== '') return displaySafe(e.agent)
  if (e.verified === false) return 'unverified'
  if (e.chain !== undefined && e.chain !== '') return truncate(displaySafe(e.chain), BY_WIDTH)
  return '-'
}

export function logRows(entries: AuditEntry[], now: number): string[][] {
  return entries.map(e => [
    formatTime(e.ts, now),
    displaySafe(e.project ?? '-'),
    displaySafe(e.env ?? '-'),
    truncate(displaySafe(shellJoin(e.command) || e.op), WHAT_WIDTH),
    String(e.names.length),
    outcomeCell(e),
    byCell(e),
  ])
}

export function register(program: Command, deps: CliDeps): void {
  program
    .command('log')
    .description('show the audit log, newest last (never values)')
    .option('--project <name>', 'only this project')
    .option('--env <name>', 'only this environment')
    .option('-n, --lines <count>', 'number of entries to show', '20')
    .action(async (opts: { project?: string; env?: string; lines: string }) => {
      const n = parseCount(opts.lines, '-n')
      const entries = await readAudit(pathsFor(deps.home()).audit, {
        n,
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(opts.project !== undefined ? { project: opts.project } : {}),
      })
      if (entries.length === 0) {
        ui.info('no log entries')
        return
      }
      printTable(deps, logRows(entries, deps.now()), ['TIME', 'PROJECT', 'ENV', 'WHAT', 'N', 'OUTCOME', 'BY'])
    })
}
