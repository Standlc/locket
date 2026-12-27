/** stderr output helpers shared by CLI commands and the run banner. Contract file. */
import pc from 'picocolors'
import { displaySafe } from './cli/format.js'

/** Split "command  # note" into its parts. */
function splitHint(h: string): { cmd: string; note: string | null } {
  const i = h.indexOf('  # ')
  return i < 0 ? { cmd: h, note: null } : { cmd: h.slice(0, i), note: h.slice(i + 4) }
}

export const ui = {
  info: (msg: string) => process.stderr.write(msg + '\n'),
  warn: (msg: string) => process.stderr.write(pc.yellow('! ') + msg + '\n'),
  /** `note: <msg>` (a project response's warnings, the LOCKET_TOKEN-is-ignored note), terminal-safe. Always printed. */
  note: (msg: string) => process.stderr.write(pc.yellow('note: ') + displaySafe(msg) + '\n'),
  /** One dim line (`waiting for approval in the Locket panel…`). */
  dim: (msg: string) => process.stderr.write(pc.dim(msg) + '\n'),
  /**
   * error: <first line of message>
   *   <continuation lines of message>
   *   <hint command>   # note (dim), notes aligned across hints
   * Each line and hint goes through displaySafe: a message can quote what others chose (the repositories of every
   * project, another session's process name), so it carries no colour of its own.
   */
  error: (msg: string, hints: string[] = []) => {
    const [first, ...rest] = msg.split('\n').map(displaySafe)
    process.stderr.write(pc.red('error: ') + (first ?? '') + '\n')
    for (const line of rest) process.stderr.write('  ' + line + '\n')
    const parts = hints.map(h => splitHint(displaySafe(h)))
    const width = Math.max(0, ...parts.map(p => p.cmd.length))
    for (const p of parts) {
      process.stderr.write('  ' + p.cmd + (p.note ? ' '.repeat(width - p.cmd.length + 3) + pc.dim('# ' + p.note) : '') + '\n')
    }
  },
  /** An environment name inside `[…]`. v2 has no protected environments: every one looks the same. */
  envLabel: (env: string) => pc.cyan(env),
}
