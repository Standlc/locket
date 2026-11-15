/**
 * Bare `secrets` and `secrets window` (ARCHITECTURE §15.3). Owner: CLI.
 *
 * - Bare `secrets` without a terminal on stdout prints the help, whose first line is `open the window: secrets window`
 *   (main.ts), so scripts and agents never open a window by accident.
 * - Bare `secrets` on a terminal: over SSH (`caller.gui` false) `the load-secrets window needs this Mac's screen; over
 *   SSH, use the CLI:` and the command summary, exit 0. When the window cannot be found (windowAvailable(): no bundle,
 *   LOAD_SECRETS_HELPER=none, a hash mismatch) it says so and prints the same summary, exit 0, instead of failing.
 *   Otherwise the selection, then launchWindow.
 * - `secrets window`: no terminal needed; over SSH `no_gui`; `io` "the load-secrets window is not available (WHY)" when
 *   windowAvailable() fails; else the selection, then launchWindow.
 * - The selection comes from `list`: `resolved.create` non-null → `{kind: 'create', name, scope}` (a repo with no
 *   project of its own: nothing is created until the user saves or clicks Create);
 *   `project` → `{kind: 'project', projectId}`; anything else → `{kind: 'last'}`. A missing vault (`no_vault`) or a
 *   format-1 vault (`needs_migration`) → `{kind: 'last'}` too: the window learns from `status` and shows its setup
 *   screen or the migration notice.
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import type { WindowSelection } from '../../types.js'
import { EXIT, SecretsError } from '../../types.js'
import { ui } from '../../ui.js'
import { fetchList } from './shared.js'

export const HELP_FIRST_LINE = 'open the window: secrets window'
export const SSH_LINE = "the load-secrets window needs this Mac's screen; over SSH, use the CLI:"
export const NO_GUI_MESSAGE = "the load-secrets window needs this Mac's screen (this terminal is an SSH session)"

/** One line per command (ARCHITECTURE §16), for SSH sessions and when the window is missing. */
export const COMMAND_SUMMARY: readonly string[] = [
  'secrets ls [--env E] [--project P | --all]                 names per environment, never values',
  'secrets add NAME [--env E] [--project P]    store a value (masked prompt or stdin)',
  'secrets edit NAME [--env E] [--project P]   replace a value',
  'secrets rm NAME [--env E] [--project P] [--yes]             remove one entry',
  'secrets mv OLD NEW [--env E] [--project P]                  rename one entry',
  'secrets cp NAME --from E --to E2 [--to-project P2]          copy a value inside the vault',
  'secrets get NAME [--env E] (--reveal | --copy)              one value, explicitly',
  'secrets import FILE [--env E] [--dry-run]                   a .env file into an environment',
  'secrets export [--env E] --i-know                           every value of an environment, in plaintext',
  'secrets run [--env E] [--only A,B] [--no-mask] -- CMD…      run a command with the secrets in its environment',
  'secrets request --env E --only A,B [--for 1h] [--as LABEL]  an agent token, approved at the Mac',
  'secrets project ls | add NAME | rename OLD NEW | rm NAME    projects',
  'secrets env ls | add E | rename A B | rm E | default [E]    environments of a project',
  'secrets grants ls | revoke (ID | --all)                     live grants and tokens',
  'secrets lock                                                end every grant and token',
  'secrets log [--project P] [--env E] [-n N]                  the audit log',
  'secrets settings | agent status | agent stop | doctor       the agent and its settings',
  'secrets setup | passphrase | enroll-touch-id | migrate      the vault',
]

function printSummary(deps: CliDeps, first: string): void {
  deps.out([first, ...COMMAND_SUMMARY.map(l => `  ${l}`)].join('\n') + '\n')
}

/** What the window selects, from `list` (see the module header). */
export async function windowSelection(deps: CliDeps): Promise<{ selection: WindowSelection; home: string }> {
  const ctx = await deps.cliContext()
  try {
    const list = await fetchList(deps, ctx)
    const r = list.resolved
    if (r.kind !== 'ambiguous' && r.create !== null) return { selection: { kind: 'create', name: r.create.name, scope: r.create.scope }, home: ctx.home }
    if (r.kind === 'project') return { selection: { kind: 'project', projectId: r.projectId }, home: ctx.home }
    return { selection: { kind: 'last' }, home: ctx.home }
  } catch (e) {
    if (e instanceof SecretsError && (e.code === 'no_vault' || e.code === 'needs_migration')) return { selection: { kind: 'last' }, home: ctx.home }
    throw e
  }
}

async function open(deps: CliDeps): Promise<void> {
  const { selection, home } = await windowSelection(deps)
  await deps.launchWindow({ home, selection, agentCommand: deps.agentCommand() })
}

/** Bare `secrets` on a terminal. Returns the exit code. */
export async function bareSecrets(deps: CliDeps): Promise<number> {
  if (!deps.gui()) {
    printSummary(deps, SSH_LINE)
    return EXIT.ok
  }
  const available = deps.windowAvailable()
  if (!available.ok) {
    ui.info(`the load-secrets window is not available (${available.why})`)
    printSummary(deps, 'use the CLI:')
    return EXIT.ok
  }
  await open(deps)
  return EXIT.ok
}

export function register(program: Command, deps: CliDeps): void {
  program
    .command('window')
    .description('open the load-secrets window, or bring it to the front (bare `secrets` does too, on a terminal)')
    .action(async () => {
      if (!deps.gui()) throw new SecretsError('no_gui', NO_GUI_MESSAGE)
      const available = deps.windowAvailable()
      if (!available.ok) throw new SecretsError('io', `the load-secrets window is not available (${available.why})`, ['secrets doctor'])
      await open(deps)
    })
}
