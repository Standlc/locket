/**
 * `locket grants ls | revoke (ID | --all)`, `locket lock`. Owner: CLI. User grants and agent tokens alike.
 *
 * `grants ls`: `KIND  PROJECT  ENV  NAMES  EXPIRES  WHO  ID`; kinds `run`, `write`, `token`; EXPIRES a time (`MMM D
 * HH:MM` when not today; `lock` for an until-lock grant), or `NAME (PID) exits` for a session token; WHO = for a grant
 * the session it is bound to, `NAME (PID) session` (an older agent that sends no root: the requester's chain), or for a
 * token `NAME (PID)` and its label in quotes; ID = the first 8 characters. Requesters, process names and labels go
 * through displaySafe (a label may hold bidi or zero-width characters; a process may name itself anything).
 * `revoke ID` resolves a unique prefix among grants and tokens from `grants_list`.
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import type { GrantView, TokenView } from '../../protocol.js'
import { SecretsError } from '../../types.js'
import { ui } from '../../ui.js'
import { count, displaySafe, truncate, when } from '../format.js'
import { base, placeText, printTable, usage } from './shared.js'

const LABEL_MAX = 24

function namesCell(names: 'all' | string[]): string {
  return names === 'all' ? 'all' : names.join(',')
}

/** `zsh (4242) session`: the session a grant is bound to (it covers only commands from inside it). */
export function grantWho(g: GrantView): string {
  return g.root !== undefined ? `${g.root.name} (${g.root.pid}) session` : g.requester
}

export function grantRow(g: GrantView, now: number): string[] {
  return [g.kind, g.project.name, g.env, namesCell(g.names), g.until === 'lock' ? `lock (max ${when(g.expires_at, now)})` : when(g.expires_at, now), displaySafe(grantWho(g)), g.id.slice(0, 8)]
}

export function tokenWho(t: TokenView): string {
  const who = displaySafe(t.agent ?? `${t.root.name} (${t.root.pid})`)
  return t.label !== null ? `${who} "${truncate(displaySafe(t.label), LABEL_MAX)}"` : who
}

export function tokenRow(t: TokenView, now: number): string[] {
  const expires = t.until === 'session' || t.expires_at === null ? `${displaySafe(t.root.name)} (${t.root.pid}) exits` : when(t.expires_at, now)
  return ['token', t.project.name, t.env, namesCell(t.names), expires, tokenWho(t), t.id.slice(0, 8)]
}

export function register(program: Command, deps: CliDeps): void {
  const grants = program.command('grants').description('live user grants and agent tokens: what runs or writes without a prompt, until when')

  grants
    .command('ls', { isDefault: true })
    .description('list live grants and tokens')
    .action(async () => {
      const ctx = await deps.cliContext()
      const res = deps.expect(await deps.send(ctx.client, { type: 'grants_list', ...base(ctx) }), 'grants')
      if (res.grants.length === 0 && res.tokens.length === 0) {
        ui.info('no grants or tokens')
        return
      }
      const now = deps.now()
      const rows = [...res.grants.map(g => grantRow(g, now)), ...res.tokens.map(t => tokenRow(t, now))]
      printTable(deps, rows, ['KIND', 'PROJECT', 'ENV', 'NAMES', 'EXPIRES', 'WHO', 'ID'])
    })

  grants
    .command('revoke [id]')
    .description('revoke one grant or token (ID or a unique prefix of it), or all of them with --all')
    .option('--all', 'revoke every grant and token')
    .action(async (id: string | undefined, opts: { all?: boolean }) => {
      const all = opts.all === true
      if ((id === undefined) === !all) throw usage('pass a grant or token id (or a unique prefix) or --all, not both', ['locket grants ls', 'locket grants revoke --all'])
      const ctx = await deps.cliContext()
      if (all) {
        const res = deps.expect(await deps.send(ctx.client, { type: 'grant_revoke', ...base(ctx), id: 'all' }), 'revoked')
        ui.info(`revoked ${count(res.count, 'grant or token', 'grants and tokens')}`)
        return
      }
      const list = deps.expect(await deps.send(ctx.client, { type: 'grants_list', ...base(ctx) }), 'grants')
      const items = [
        ...list.grants.map(g => ({ id: g.id, what: `${g.kind} grant`, project: g.project.name, env: g.env })),
        ...list.tokens.map(t => ({ id: t.id, what: 'token', project: t.project.name, env: t.env })),
      ]
      const matches = items.filter(x => x.id.startsWith(id as string))
      if (matches.length === 0) throw new SecretsError('not_found', `no grant or token matching ${id}`, ['locket grants ls'])
      if (matches.length > 1) {
        throw new SecretsError(
          'ambiguous',
          `several grants or tokens match ${id}; use a longer prefix\n${matches.map(m => `${m.id}  ${m.what}  ${m.project} [${m.env}]`).join('\n')}`,
          matches.map(m => `locket grants revoke ${m.id}`),
        )
      }
      const target = matches[0]!
      deps.expect(await deps.send(ctx.client, { type: 'grant_revoke', ...base(ctx), id: target.id }), 'revoked')
      ui.info(`revoked ${target.what} ${target.id.slice(0, 8)} (${placeText(target.project, target.env)})`)
    })

  program
    .command('lock')
    .description('end every grant and token and make the agent forget the vault key')
    .action(async () => {
      const ctx = await deps.cliContext()
      const res = deps.expect(await deps.send(ctx.client, { type: 'lock', ...base(ctx) }), 'revoked')
      ui.info(`locked; ${count(res.count, 'grant or token', 'grants and tokens')} ended`)
    })
}
