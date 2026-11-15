/**
 * `secrets migrate [--dry-run | --yes]`: vault format 1 (0.3) → format 2 (ARCHITECTURE §4, §16). Owner: CLI.
 *
 * One dry run with `copyCatchAll: true` (the default: what 0.3 runs saw) and, when that plan copies from the
 * catch-all (`catch_all_copy` entries), one with `false`. The default plan is printed (stdout) in the pinned rendering:
 *
 *   load-secrets 0.4 keeps secrets per project and environment. Your 0.3 vault becomes:
 *
 *   api       repo:github.com/acme/api   environments prod, staging   default staging
 *     prod     DATABASE_URL     own value
 *     staging  OPENAI_API_KEY   copied from the catch-all
 *   global    any (catch-all)            environments prod, staging   no default
 *     prod     OPENAI_API_KEY   all value
 *
 *   What changes for your runs:
 *     - a directory loads one project now (0.3 merged every matching scope)
 *     - only repository projects load automatically; use --project NAME for legacy folder, glob and catch-all projects
 *     - one line per note
 *
 *   14 values from 9 secrets → 15 entries in 3 projects. Nothing is dropped.
 *
 * Then, on a TTY: when the plan copies from the catch-all, `0.3 loaded the catch-all's A, B in every directory. Copy
 * them into api, web so their runs keep them? [Y/n]` (n → the `false` plan, whose "What changes" block is printed),
 * then `Apply? [y/N]` (n → cancelled). `--yes` applies the default plan without asking; without a TTY and without
 * `--yes` it prints the plan and `nothing changed; run secrets migrate on a terminal, or secrets migrate --yes`, exit 0.
 * `--dry-run` only prints. Applying sends the plan's digest back (the agent refuses a vault that changed since), then
 * prints `migrated: N entries in M projects; the 0.3 vault is kept as PATH` and how to undo it.
 */
import path from 'node:path'
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import type { CliContext } from '../context.js'
import type { MigrationEntry, MigrationNote, MigrationPlan, MigrationProject } from '../../types.js'
import { SecretsError } from '../../types.js'
import { pathsFor } from '../../paths.js'
import { displayPath, formatScopeRule } from '../../scopes.js'
import { shellJoin } from '../../resolve.js'
import { ui } from '../../ui.js'
import { count, pad, width } from '../format.js'
import { base, usage } from './shared.js'

export const PLAN_HEADLINE = 'load-secrets 0.4 keeps secrets per project and environment. Your 0.3 vault becomes:'
export const CHANGES_HEADLINE = 'What changes for your runs:'
export const ONE_PROJECT_LINE = 'a directory loads one project now (0.3 merged every matching scope)'
export const NOTHING_CHANGED = 'nothing changed; run secrets migrate on a terminal, or secrets migrate --yes'

/** Column gaps of the pinned rendering: project lines (name, scopes, environments), entry lines (env, name). */
const PROJECT_GAPS = [4, 3, 3]
const ENTRY_GAPS = [2, 3]

function sourceText(e: MigrationEntry): string {
  const base = e.via === 'own' ? 'own value'
    : e.via === 'all' ? 'all value'
      : e.via === 'shadowed_all' ? 'unused all value (kept)'
        : 'copied from the catch-all'
  return e.renamedFrom !== undefined ? `${base} (renamed from ${e.renamedFrom})` : base
}

function scopeCell(p: MigrationProject): string {
  if (p.catchAll) return 'any (catch-all)'
  return p.scopes.map(r => formatScopeRule(r, { tilde: true })).join(', ')
}

function columns(rows: string[][], gaps: number[], indent: string): string[] {
  const widths: number[] = []
  for (const r of rows) r.forEach((c, i) => { widths[i] = Math.max(widths[i] ?? 0, width(c)) })
  return rows.map(r => (indent + r.map((c, i) => (i === r.length - 1 ? c : pad(c, (widths[i] ?? 0) + (gaps[i] ?? 2)))).join('')).replace(/\s+$/, ''))
}

/** The projects and their entries, aligned across the whole plan. */
export function planBody(plan: MigrationPlan): string[] {
  const projectRows = plan.projects.map(p => [
    p.name,
    scopeCell(p),
    `environments ${p.environments.length > 0 ? p.environments.map(e => e.name).join(', ') : '(none)'}`,
    p.default_env !== null ? `default ${p.default_env}` : 'no default',
  ])
  const projectLines = columns(projectRows, PROJECT_GAPS, '')
  const entryRows = plan.projects.map(p => p.entries.map(e => [e.env, e.name, sourceText(e)]))
  const entryLines = columns(entryRows.flat(), ENTRY_GAPS, '  ')
  const out: string[] = []
  let k = 0
  plan.projects.forEach((p, i) => {
    out.push(projectLines[i] ?? p.name)
    for (let j = 0; j < p.entries.length; j++) out.push(entryLines[k++] ?? '')
  })
  return out
}

/** The environment a shadowed `all` value of NAME went to in PROJECT (`v1-all`, or `v1-all-2` when that existed). */
function shadowEnv(plan: MigrationPlan, project: string, name: string): string {
  const p = plan.projects.find(x => x.name === project)
  return p?.entries.find(e => e.via === 'shadowed_all' && e.name === name)?.env ?? 'v1-all'
}

/** One "What changes" line per note (ARCHITECTURE §16). */
export function noteLine(n: MigrationNote, plan: MigrationPlan): string {
  switch (n.kind) {
    case 'catch_all_not_merged':
      return `runs in ${n.project} no longer get ${n.names.join(', ')} (0.3 loaded ${n.names.length === 1 ? 'it' : 'them'} from the catch-all)`
    case 'nested_project':
      return `${n.outer} loads automatically in its repository; use --project ${shellJoin([n.inner])} for ${n.inner}'s legacy folder project`
    case 'path_shadows_repos':
      return `${n.project} keeps its legacy folder association for ${displayPath(n.dir)}; use --project ${shellJoin([n.project])} to access it explicitly`
    case 'renamed':
      return `${n.project} [${n.env}]: ${n.from} is now ${n.to} (two 0.3 secrets had the same name); runs get ${n.to}`
    case 'default_dropped':
      return `the 0.3 default ${n.env} of ${formatScopeRule(n.scope, { tilde: true })} has no project; runs there need --env`
    case 'shadowed_all': {
      const env = shadowEnv(plan, n.project, n.name)
      return `${n.project} keeps ${n.name}'s unused all value in environment ${env} (runs load it only with --env ${env})`
    }
    case 'protected_dropped':
      return `${n.envs.join(', ')} ${n.envs.length === 1 ? 'is' : 'are'} no longer protected: every environment asks the same way`
    case 'multi_scope':
      return `${n.name} was loadable from several scopes; it is copied into ${n.projects.join(', ')}`
    case 'no_values':
      return `${n.name} had no value; skipped`
    case 'empty_vault':
      return 'the vault has no secrets'
  }
}

export function changesBlock(plan: MigrationPlan): string[] {
  const legacy = plan.projects.some(p => p.scopes.every(rule => rule.kind !== 'repo'))
    ? ['  - only repository projects load automatically; use --project NAME for legacy folder, glob and catch-all projects']
    : []
  return [CHANGES_HEADLINE, `  - ${ONE_PROJECT_LINE}`, ...legacy, ...plan.notes.map(n => `  - ${noteLine(n, plan)}`)]
}

export function totalsLine(plan: MigrationPlan): string {
  const c = plan.counts
  return `${count(c.values, 'value')} from ${count(c.records, 'secret')} → ${count(c.entries, 'entry', 'entries')} in ${count(c.projects, 'project')}. Nothing is dropped.`
}

/** The whole rendering of a plan, newline-terminated. */
export function renderPlan(plan: MigrationPlan): string {
  const body = planBody(plan)
  return [PLAN_HEADLINE, '', ...body, ...(body.length > 0 ? [''] : []), ...changesBlock(plan), '', totalsLine(plan)].join('\n') + '\n'
}

/** What the plan copies from the catch-all: the names and the projects that get them. */
export function catchAllCopies(plan: MigrationPlan): { names: string[]; projects: string[] } {
  const names = new Set<string>()
  const projects: string[] = []
  for (const p of plan.projects) {
    const copied = p.entries.filter(e => e.via === 'catch_all_copy')
    if (copied.length === 0) continue
    projects.push(p.name)
    for (const e of copied) names.add(e.name)
  }
  return { names: [...names].sort(), projects }
}

/** `0.3 loaded the catch-all's A, B in every directory. Copy them into api, web so their runs keep them?` (or null). */
export function catchAllQuestion(plan: MigrationPlan): string | null {
  const { names, projects } = catchAllCopies(plan)
  if (names.length === 0) return null
  const them = names.length === 1 ? 'it' : 'them'
  const their = projects.length === 1 ? 'its' : 'their'
  return `0.3 loaded the catch-all's ${names.join(', ')} in every directory. Copy ${them} into ${projects.join(', ')} so ${their} runs keep ${them}?`
}

async function dryRun(deps: CliDeps, ctx: CliContext, copyCatchAll: boolean): Promise<MigrationPlan> {
  const req = { type: 'migrate' as const, ...base(ctx), dryRun: true, copyCatchAll }
  return deps.expect(await deps.send(ctx.client, req), 'migration').plan
}

/** The newest `format1-vault-*.json` of the backups directory, or null. */
async function newestFormat1Backup(deps: CliDeps, backups: string): Promise<string | null> {
  const names = await deps.readdir(backups).catch(() => [] as string[])
  const found = names.filter(n => /^format1-vault-.+\.json$/.test(n)).sort()
  const last = found[found.length - 1]
  return last === undefined ? null : path.join(backups, last)
}

export function undoLines(backup: string | null, vault: string): string[] {
  const from = backup ?? path.join(path.dirname(vault), 'backups', 'format1-vault-<time>-<pid>.json')
  return [
    'to undo it (changes made since are lost):',
    '  secrets agent stop',
    `  cp ${shellJoin([from])} ${shellJoin([vault])}`,
    'then run secrets migrate again, or reinstall load-secrets 0.3.0',
  ]
}

export function register(program: Command, deps: CliDeps): void {
  program
    .command('migrate')
    .description('convert a 0.3 vault to projects (shows the plan first; the 0.3 file is kept in backups/)')
    .option('--dry-run', 'only print the plan')
    .option('-y, --yes', 'apply the default plan without asking')
    .action(async (opts: { dryRun?: boolean; yes?: boolean }) => {
      if (opts.dryRun === true && opts.yes === true) throw usage('--dry-run and --yes are exclusive', ['secrets migrate --dry-run'])
      const ctx = await deps.cliContext()
      const copyPlan = await dryRun(deps, ctx, true)
      const question = catchAllQuestion(copyPlan)
      const keepPlan = question !== null ? await dryRun(deps, ctx, false) : null
      deps.out(renderPlan(copyPlan))
      if (opts.dryRun === true) return

      let plan = copyPlan
      let copyCatchAll = true
      if (opts.yes !== true) {
        if (!deps.hasTty()) {
          ui.info(NOTHING_CHANGED)
          return
        }
        if (question !== null && keepPlan !== null && !(await deps.confirm(question, true))) {
          plan = keepPlan
          copyCatchAll = false
          deps.out('\n' + changesBlock(keepPlan).join('\n') + '\n\n' + totalsLine(keepPlan) + '\n')
        }
        if (!(await deps.confirm('Apply?', false))) throw new SecretsError('cancelled', 'cancelled')
      }

      const req = { type: 'migrate' as const, ...base(ctx), dryRun: false, planDigest: plan.digest, copyCatchAll }
      const res = deps.expect(await deps.send(ctx.client, req), 'migration')
      const p = pathsFor(ctx.home)
      const backup = res.backup ?? await newestFormat1Backup(deps, p.backups)
      const applied = res.plan
      ui.info(`migrated: ${count(applied.counts.entries, 'entry', 'entries')} in ${count(applied.counts.projects, 'project')}; the 0.3 vault is kept as ${backup !== null ? displayPath(backup) : displayPath(p.backups) + '/format1-vault-…'}`)
      for (const line of undoLines(backup, p.vault)) ui.info(line)
    })
}
