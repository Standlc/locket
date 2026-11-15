/**
 * `secrets project ls | add NAME | rename OLD NEW | rm NAME [--yes]`. Owner: CLI.
 *
 * `ls`: `NAME  REPOSITORY  ENVIRONMENTS  DEFAULT  ENTRIES`, `*` before the project this directory resolves to.
 * `add`: the agent binds this repository, or the current folder's future Git repository. `rm` of a project with entries: on a TTY `PROJECT has N
 * secrets. Delete them too? [y/N]` (y → deleteEntries, n → cancelled); without a TTY `--yes` means yes, else the
 * agent's `invalid_request`.
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import { findProject } from '../../projects.js'
import { SecretsError } from '../../types.js'
import { ui } from '../../ui.js'
import { count } from '../format.js'
import { reportOutcome } from '../unlock.js'
import { base, envNames, fetchList, printTable, repositoryText } from './shared.js'

/**
 * The deleteEntries decision for `project rm` / `env rm` of something with `n` entries: --yes → true; a TTY → the
 * question (`WHAT has N secrets. Delete them too?`; n → cancelled); else false (the agent refuses with its hint).
 */
export async function deleteEntriesAnswer(deps: CliDeps, what: string, n: number, yes: boolean): Promise<boolean> {
  if (n === 0) return false
  if (yes) return true
  if (!deps.hasTty()) return false
  if (await deps.confirm(`${what} has ${count(n, 'secret')}. Delete them too?`, false)) return true
  throw new SecretsError('cancelled', 'cancelled')
}

export function register(program: Command, deps: CliDeps): void {
  const project = program.command('project').description('projects: a repository, its environments and secrets')

  project
    .command('ls', { isDefault: true })
    .description('list projects; * marks the one this directory resolves to')
    .action(async () => {
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      if (list.projects.length === 0) {
        ui.info('no projects yet  (cd into a repository and run: secrets add NAME --env ENV)')
        return
      }
      const here = list.resolved.kind === 'project' ? list.resolved.projectId : null
      const rows = list.projects.map(p => [
        p.id === here ? '*' : '',
        p.name,
        repositoryText(p.scopes),
        envNames(p),
        p.default_env ?? '-',
        String(p.entries.length),
      ])
      printTable(deps, rows, ['', 'NAME', 'REPOSITORY', 'ENVIRONMENTS', 'DEFAULT', 'ENTRIES'])
    })

  project
    .command('add <name>')
    .description('create a project for this repository, or connect after git init in this folder')
    .action(async (name: string) => {
      const ctx = await deps.cliContext()
      const req = { type: 'project_add' as const, ...base(ctx), name }
      const res = deps.expect(await deps.send(ctx.client, req, { report: false }), 'project')
      ui.info(`created project ${res.project.name} (${repositoryText(res.project.scopes)}), environments ${envNames(res.project)}`)
      reportOutcome(res, deps.now())
    })

  project
    .command('rename <old> <new>')
    .description('rename a project (its entries, grants and tokens stay)')
    .action(async (from: string, to: string) => {
      const ctx = await deps.cliContext()
      const res = deps.expect(await deps.send(ctx.client, { type: 'project_rename', ...base(ctx), project: { name: from }, to }), 'project')
      ui.info(`renamed project ${from} to ${res.project.name}`)
    })

  project
    .command('rm <name>')
    .description('remove a project; asks before deleting its secrets (--yes without a terminal)')
    .option('-y, --yes', 'delete its secrets too, without asking')
    .action(async (name: string, opts: { yes?: boolean }) => {
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const p = findProject(list.projects, { name })
      const n = p.entries.length
      const deleteEntries = await deleteEntriesAnswer(deps, p.name, n, opts.yes === true)
      const req = { type: 'project_remove' as const, ...base(ctx), project: { id: p.id }, ...(deleteEntries ? { deleteEntries: true } : {}) }
      deps.expect(await deps.send(ctx.client, req), 'ok')
      ui.info(`removed project ${p.name}${n > 0 ? ` and its ${count(n, 'secret')}` : ''}`)
    })
}
