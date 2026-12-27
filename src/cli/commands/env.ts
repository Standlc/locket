/**
 * `locket env ls | add E [--inject-as VAR | --no-inject-as] | rename FROM TO | rm E [--yes] | default [E]
 * [--project P]`: the environments of one project. Owner: CLI.
 *
 * - `add E`: env_add; in a repo without a project of its own the repo's project is created with it (create.project).
 *   On an existing E with `--inject-as`/`--no-inject-as`: env_update (v1's "add changes only the flags given");
 *   neither flag on an existing E → the agent's `exists`. A denied `--inject-as` variable (denied-names.ts, such as
 *   PATH) is refused before any request, as the agent would.
 * - `rm E` with entries: on a TTY `PROJECT [E] has N secrets. Delete them too? [y/N]`; without a TTY `--yes` means yes,
 *   else the agent's `invalid_request`.
 * - `default` without an argument prints the default (stdout) from `list`; with one, env_default. Clearing a default
 *   is done in the window.
 */
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import { shellJoin } from '../../resolve.js'
import { ui } from '../../ui.js'
import { count } from '../format.js'
import {
  base, createdProjectLine, deniedNameError, fetchList, placeText, printTable, projectArgs, resolveTarget, sctxOf, targetFields,
} from './shared.js'
import { deleteEntriesAnswer } from './project.js'
import { reportOutcome } from '../unlock.js'

const PROJECT_OPTION = ['--project <name>', 'project (default: the one this directory belongs to)'] as const

export function register(program: Command, deps: CliDeps): void {
  const env = program.command('env').description('the environments of a project (prod, staging, …)')

  env
    .command('ls', { isDefault: true })
    .description('list the environments of a project and their entries')
    .option(...PROJECT_OPTION)
    .action(async (opts: { project?: string }) => {
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const p = resolveTarget(list, sctxOf(ctx.caller), opts.project).project
      if (p === null) return
      const rows = p.environments.map(e => [
        e.name,
        e.inject_as ?? '-',
        String(p.entries.filter(x => x.env === e.name).length),
        e.name === p.default_env ? 'default' : '',
      ])
      deps.out(`${p.name}\n`)
      printTable(deps, rows, ['NAME', 'INJECT_AS', 'ENTRIES', 'DEFAULT'])
    })

  env
    .command('add <name>')
    .description('add an environment, or change the --inject-as of an existing one')
    .option('--inject-as <var>', 'the child of `locket run` also receives <var>=<environment name>')
    .option('--no-inject-as', 'stop injecting the variable')
    .option(...PROJECT_OPTION)
    .action(async (name: string, opts: { injectAs?: string | false; project?: string }) => {
      const denied = typeof opts.injectAs === 'string' ? deniedNameError(opts.injectAs, 'inject_as variable') : null
      if (denied !== null) throw denied
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project, { create: true })
      const exists = t.project?.environments.some(e => e.name === name) === true
      if (exists && opts.injectAs !== undefined) {
        const injectAs = opts.injectAs === false ? null : opts.injectAs
        const res = deps.expect(await deps.send(ctx.client, { type: 'env_update', ...base(ctx), ...targetFields(t), name, inject_as: injectAs }), 'project')
        ui.info(injectAs === null ? `${placeText(res.project.name, name)}: no inject_as` : `${placeText(res.project.name, name)}: inject_as ${injectAs}`)
        return
      }
      const fields = targetFields(t)
      const req = {
        type: 'env_add' as const, ...base(ctx), name,
        ...(fields.project !== undefined ? { project: fields.project } : {}),
        ...(fields.create?.project === true ? { create: { project: true as const } } : {}),
        ...(typeof opts.injectAs === 'string' ? { inject_as: opts.injectAs } : {}),
      }
      const res = deps.expect(await deps.send(ctx.client, req, { report: false }), 'project')
      const created = createdProjectLine(res)
      if (created !== null) ui.info(created)
      for (const w of res.warnings ?? []) ui.note(w)
      ui.info(`added environment ${name} to ${res.project.name}${typeof opts.injectAs === 'string' ? ` (inject_as ${opts.injectAs})` : ''}`)
      reportOutcome({ ...res, warnings: [] }, deps.now())
    })

  env
    .command('rename <from> <to>')
    .description('rename an environment: its entries are re-encrypted, the default follows, its grants and tokens end')
    .option(...PROJECT_OPTION)
    .action(async (from: string, to: string, opts: { project?: string }) => {
      const ctx = await deps.cliContext()
      const req = { type: 'env_rename' as const, ...base(ctx), from, to, ...(opts.project !== undefined ? { project: { name: opts.project } } : {}) }
      const res = deps.expect(await deps.send(ctx.client, req), 'project')
      ui.info(`renamed ${placeText(res.project.name, from)} to [${to}]; its entries were re-encrypted, its grants and tokens ended`)
    })

  env
    .command('rm <name>')
    .description('remove an environment; asks before deleting its secrets (--yes without a terminal)')
    .option('-y, --yes', 'delete its secrets too, without asking')
    .option(...PROJECT_OPTION)
    .action(async (name: string, opts: { yes?: boolean; project?: string }) => {
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project)
      const p = t.project
      if (p === null) return
      const n = p.entries.filter(e => e.env === name).length
      const deleteEntries = p.environments.some(e => e.name === name)
        ? await deleteEntriesAnswer(deps, placeText(p.name, name), n, opts.yes === true)
        : false
      const req = { type: 'env_remove' as const, ...base(ctx), ...targetFields(t), name, ...(deleteEntries ? { deleteEntries: true } : {}) }
      const res = deps.expect(await deps.send(ctx.client, req), 'project')
      ui.info(`removed environment ${name} from ${res.project.name}${n > 0 ? ` and its ${count(n, 'secret')}` : ''}`)
    })

  env
    .command('default [name]')
    .description('print the default environment of a project, or set it')
    .option(...PROJECT_OPTION)
    .action(async (name: string | undefined, opts: { project?: string }) => {
      const ctx = await deps.cliContext()
      if (name === undefined) {
        const list = await fetchList(deps, ctx)
        const t = resolveTarget(list, sctxOf(ctx.caller), opts.project)
        const p = t.project
        if (p === null) return
        if (p.default_env !== null) {
          deps.out(`${p.default_env}\n`)
          return
        }
        const suggested = (p.environments.find(e => e.name !== 'prod') ?? p.environments[0])?.name ?? 'ENV'
        ui.info(`${p.name} has no default environment  (${shellJoin(['locket', 'env', 'default', suggested, ...projectArgs(t)])})`)
        return
      }
      const req = { type: 'env_default' as const, ...base(ctx), env: name, ...(opts.project !== undefined ? { project: { name: opts.project } } : {}) }
      const res = deps.expect(await deps.send(ctx.client, req), 'project')
      ui.info(`the default environment of ${res.project.name} is now ${name}`)
    })
}
