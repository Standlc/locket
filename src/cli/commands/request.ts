/**
 * `locket request --env E --only A,B [--project P] [--for DURATION] [--as LABEL]` (ARCHITECTURE §9.5, §16). Owner: CLI.
 *
 * Blocks until the user decides in the token panel, then prints on stdout exactly, in this order and nothing else:
 *
 *   LOCKET_TOKEN=locket_…
 *   LOCKET_TOKEN_ID=<uuid>
 *   LOCKET_TOKEN_PROJECT=<project name>
 *   LOCKET_TOKEN_ENV=<env>
 *   LOCKET_TOKEN_NAMES=<granted names, comma-separated>
 *   LOCKET_TOKEN_NOT_GRANTED=<requested names the user unticked, comma-separated; may be empty>
 *   LOCKET_TOKEN_UNTIL=time|session
 *   LOCKET_TOKEN_EXPIRES=<ISO 8601, empty for session>
 *
 * and on stderr `granted N secrets from PROJECT [ENV] until HH:MM` (`until MMM D HH:MM` when not today, `until NAME
 * (PID) exits` for a session token), then `use it: LOCKET_TOKEN=<token> locket run -- <command>` (the literal
 * `<token>`: the token is printed once, on stdout).
 *
 * `--for`: `15m`, `1h`, `4h`, `session`, `<N>m` (1..43200), `<N>h` (1..720) or `<N>d` (1..30); default 1h. Anything
 * else is a usage error before any request. The panel preselects the presets, the session item, or Custom… with
 * that value (native/helper.ts tokenPreselect); the user may pick anything.
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import type { TokenView } from '../../protocol.js'
import type { TokenDuration } from '../../types.js'
import { DEFAULT_TOKEN_MINUTES, MAX_TOKEN_MINUTES } from '../../types.js'
import { ui } from '../../ui.js'
import { count, displaySafe, when } from '../format.js'
import { base, placeText, usage } from './shared.js'
import { namesCollector } from './run.js'

const UNIT_MAX: Record<string, number> = { m: MAX_TOKEN_MINUTES, h: MAX_TOKEN_MINUTES / 60, d: MAX_TOKEN_MINUTES / (24 * 60) }
const UNIT_MINUTES: Record<string, number> = { m: 1, h: 60, d: 24 * 60 }

/** `--for` → the duration the agent asks for (see the module header). */
export function parseDuration(text: string | undefined): TokenDuration {
  if (text === undefined) return { type: 'minutes', minutes: DEFAULT_TOKEN_MINUTES }
  const t = text.trim()
  if (t === 'session') return { type: 'session' }
  const m = /^([1-9][0-9]{0,5})([mhd])$/.exec(t)
  if (m !== null) {
    const n = Number.parseInt(m[1] as string, 10)
    const unit = m[2] as string
    if (n <= (UNIT_MAX[unit] ?? 0)) return { type: 'minutes', minutes: n * (UNIT_MINUTES[unit] ?? 1) }
  }
  throw usage(
    `--for takes 15m, 1h, 4h, session, or a number of minutes (1-${MAX_TOKEN_MINUTES}m), hours (1-${MAX_TOKEN_MINUTES / 60}h) or days (1-${MAX_TOKEN_MINUTES / 1440}d) (got ${JSON.stringify(text)})`,
  )
}

/** The stdout block (module header), with a trailing newline. */
export function tokenLines(token: string, view: TokenView): string {
  const notGranted = view.requested.filter(n => !view.names.includes(n))
  return [
    `LOCKET_TOKEN=${token}`,
    `LOCKET_TOKEN_ID=${view.id}`,
    `LOCKET_TOKEN_PROJECT=${view.project.name}`,
    `LOCKET_TOKEN_ENV=${view.env}`,
    `LOCKET_TOKEN_NAMES=${view.names.join(',')}`,
    `LOCKET_TOKEN_NOT_GRANTED=${notGranted.join(',')}`,
    `LOCKET_TOKEN_UNTIL=${view.until}`,
    `LOCKET_TOKEN_EXPIRES=${view.until === 'time' && view.expires_at !== null ? new Date(view.expires_at).toISOString() : ''}`,
  ].join('\n') + '\n'
}

/** `until HH:MM` / `until MMM D HH:MM` / `until NAME (PID) exits`. */
export function tokenUntil(view: TokenView, now: number): string {
  if (view.until === 'session' || view.expires_at === null) return `until ${displaySafe(view.root.name)} (${view.root.pid}) exits`
  return `until ${when(view.expires_at, now)}`
}

export function register(program: Command, deps: CliDeps): void {
  program
    .command('request')
    .description('ask the user, in the token panel, for an agent token that lets `locket run` use these secrets')
    .requiredOption('--env <name>', 'the environment the token covers')
    .requiredOption('--only <names>', 'the secrets the token covers (comma-separated, repeatable)', namesCollector, [])
    .option('--project <name>', 'project (default: the one this directory belongs to)')
    .option('--for <duration>', 'how long: 15m, 1h, 4h, session, <N>m, <N>h or <N>d (up to 30 days; default 1h)')
    .option('--as <label>', 'what you are doing, shown in the panel as your own claim')
    .action(async (opts: { env: string; only: string[]; project?: string; for?: string; as?: string }) => {
      const duration = parseDuration(opts.for)
      const names = [...new Set(opts.only)]
      if (names.length === 0) throw usage('name the secrets the command needs: --only A,B')
      const ctx = await deps.cliContext()
      const req = {
        type: 'token_request' as const, ...base(ctx), env: opts.env, names, duration,
        ...(opts.project !== undefined ? { project: { name: opts.project } } : {}),
        ...(opts.as !== undefined ? { label: opts.as } : {}),
      }
      const res = deps.expect(await deps.send(ctx.client, req), 'token')
      deps.out(tokenLines(res.token, res.view))
      ui.info(`granted ${count(res.view.names.length, 'secret')} from ${placeText(res.view.project.name, res.view.env)} ${tokenUntil(res.view, deps.now())}`)
      ui.info('use it: LOCKET_TOKEN=<token> locket run -- <command>')
    })
}
