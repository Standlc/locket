/**
 * `secrets run [--env E] [--project P] [--only A,B] [--strict] [-q] [--no-mask] -- CMD…` (ARCHITECTURE §14). Owner: CLI.
 *
 * main.ts splits argv on the first `--` before commander sees anything, so the child's own flags are never parsed
 * here (`deps.tail` holds the command words); positional words before `--` are a usage error, never dropped. Nested
 * runs (NESTED_MARKER set) pass through without touching the agent (SECRETS_TOKEN removed from the child's
 * environment there too). Otherwise send() resolves, authorizes and decrypts (with SECRETS_TOKEN when it is set: the
 * token is then the only authorization path, and `--env`, `--project` and `--only` default to the token's), and
 * runWithSecrets spawns the child with masking on (unless `--no-mask`) and the run response's `agent`, which masks
 * terminal streams too.
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import type { InjectedValue } from '../../types.js'
import { SecretsError } from '../../types.js'
import { shellJoin } from '../../resolve.js'
import { base } from './shared.js'

interface RunOptions {
  env?: string
  project?: string
  only: string[]
  strict?: boolean
  quiet?: boolean
  mask: boolean
}

const EXAMPLE = 'secrets run --env staging -- npm test'

/** The flags as typed, for the "put -- before the command" hint. */
function flagsOf(opts: RunOptions): string[] {
  const out: string[] = []
  if (opts.env !== undefined) out.push('--env', opts.env)
  if (opts.project !== undefined) out.push('--project', opts.project)
  if (opts.only.length > 0) out.push('--only', opts.only.join(','))
  if (opts.strict === true) out.push('--strict')
  if (opts.quiet === true) out.push('-q')
  if (!opts.mask) out.push('--no-mask')
  return out
}

/** `--only A,B` (repeatable): names split on commas, trimmed, empty pieces dropped. */
export function namesCollector(v: string, prev: string[]): string[] {
  return [...prev, ...v.split(',').map(s => s.trim()).filter(s => s.length > 0)]
}

export function register(program: Command, deps: CliDeps): void {
  program
    .command('run')
    .description('run a command with secrets in its environment; its output is masked where an agent could read it')
    .usage('[options] -- <command...>')
    .option('--env <name>', 'environment (default: the project\'s default, or the token\'s)')
    .option('--project <name>', 'project (default: the one this directory belongs to, or the token\'s)')
    .option('--only <names>', 'inject only these secrets (comma-separated, repeatable)', namesCollector, [])
    .option('--strict', 'fail (exit 6) when a name has no entry in the environment')
    .option('-q, --quiet', 'no banner, no missing-entry warnings')
    .option('--no-mask', 'do not mask the values in the command\'s output')
    .allowExcessArguments(true)
    // Without `--` the child's own flags would otherwise surface as commander's "unknown option" instead of the pinned
    // "put -- before the command"; with `--` present, typos stay errors.
    .allowUnknownOption(deps.tail === null)
    .action(async (opts: RunOptions, cmd: Command) => {
      const command = deps.tail
      if (command === null) {
        if (cmd.args.length > 0) {
          throw new SecretsError('invalid_request', 'put -- before the command', [
            `secrets run ${shellJoin([...flagsOf(opts), '--', ...cmd.args])}`,
          ])
        }
        throw new SecretsError('invalid_request', 'no command given', [`${EXAMPLE}  # example`])
      }
      if (command.length === 0) throw new SecretsError('invalid_request', 'no command given', [`${EXAMPLE}  # example`])
      if (cmd.args.length > 0) {
        const flags = flagsOf(opts)
        throw new SecretsError('invalid_request', `unexpected argument${cmd.args.length > 1 ? 's' : ''} before --: ${shellJoin(cmd.args)}`, [
          `secrets run ${shellJoin([...flags, '--', ...cmd.args, '--', ...command])}  # all of it is the command`,
          `secrets run ${shellJoin([...flags, '--', ...command])}  # only what follows --`,
        ])
      }

      const only = opts.only.length > 0 ? opts.only : undefined
      const strict = opts.strict === true
      const quiet = opts.quiet === true

      const nested = deps.nestedEnv(opts.env)
      if (nested !== null) deps.exit(await deps.passThrough(command, nested, only !== undefined || strict))

      const ctx = await deps.cliContext(command)
      const req = {
        type: 'run' as const, ...base(ctx),
        ...(opts.project !== undefined ? { project: { name: opts.project } } : {}),
        ...(opts.env !== undefined ? { env: opts.env } : {}),
        ...(only !== undefined ? { only } : {}),
        ...(strict ? { strict: true } : {}),
      }
      const res = deps.expect(await deps.send(ctx.client, req, { quiet }), 'run')
      const injected: InjectedValue[] = res.values.map(v => ({ name: v.name, kind: v.kind, value: Buffer.from(v.value, 'base64') }))
      const code = await deps.runWithSecrets(command, injected, {
        project: res.project,
        env: res.env,
        environment: res.environment,
        cwd: ctx.caller.cwd,
        quiet,
        missing: res.missing,
        mask: opts.mask,
        agent: res.agent,
        outcome: res.outcome,
      })
      deps.exit(code)
    })
}
