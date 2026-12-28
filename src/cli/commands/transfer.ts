/**
 * `locket import FILE`, `locket export --i-know`. Owner: CLI.
 *
 * import: the file is parsed first (importEntries refuses unquoted multi-line values and invalid names, by line
 * number, nothing written); `--dry-run` prints the names only, with no request. Then the project and environment as
 * `add` does (ARCHITECTURE §13): the repo's project is created when none of its own matches (`create.project: true`),
 * a missing environment is asked about on a TTY. One request; existing entries are replaced (they keep their ids).
 * After importing ./.env the CLI suggests deleting it. Import skips comments, so when the file has a commented-out
 * assignment (a setting Locket refused, perhaps) it first says to save what is still needed.
 * export: `--i-know` required; always a fresh approval; NAME=value lines on stdout.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { Command } from 'commander'
import type { CliDeps } from '../main.js'
import { zero } from '../../crypto/index.js'
import { formatDotenv } from '../../dotenv.js'
import { shellJoin } from '../../resolve.js'
import { SecretsError } from '../../types.js'
import { ui } from '../../ui.js'
import { count } from '../format.js'
import { reportOutcome } from '../unlock.js'
import {
  base, chooseEnv, createdProjectLine, fetchList, importEntries, placeText, printLines, projectArgs, resolveTarget,
  sctxOf, targetFields,
} from './shared.js'

function errnoCode(e: unknown): string {
  if (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string') return (e as { code: string }).code
  return 'unknown error'
}

/** A commented-out assignment (`# NODE_OPTIONS=…`), which import skips. */
const COMMENTED_ASSIGNMENT = /^[ \t]*#[# \t]*(?:export[ \t]+)?[A-Za-z_][A-Za-z0-9_]*[ \t]*=/m

export const EXPORT_REFUSAL = 'export prints every value in plaintext; add --i-know to confirm'

export function register(program: Command, deps: CliDeps): void {
  program
    .command('import <file>')
    .description('import a .env file into one environment; existing entries are replaced')
    .option('--env <name>', 'target environment (default: the project\'s default environment)')
    .option('--project <name>', 'project (default: the one this directory belongs to; in a repo without one, it is created)')
    .option('--dry-run', 'only list the names that would be imported')
    .action(async (file: string, opts: { env?: string; project?: string; dryRun?: boolean }) => {
      let text: string
      try {
        text = await fs.readFile(file, 'utf8')
      } catch (e) {
        throw new SecretsError('io', `cannot read ${file} (${errnoCode(e)})`)
      }
      const parsed = importEntries(text, file)
      if (opts.dryRun === true) {
        printLines(deps, [...new Set(parsed.map(e => e.name))])
        return
      }
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project, { create: true })
      const choice = await chooseEnv(deps, t, opts.env, {
        create: true,
        onceHint: e => shellJoin(['locket', 'import', file, '--env', e, ...projectArgs(t)]),
      })
      const entries = parsed.map(e => {
        const buf = Buffer.from(e.value, 'utf8')
        const value = buf.toString('base64')
        zero(buf)
        return { name: e.name, value }
      })
      const req = { type: 'import' as const, ...base(ctx), ...targetFields(t, choice), env: choice.env, entries }
      const res = deps.expect(await deps.send(ctx.client, req, { report: false }), 'project')
      const created = createdProjectLine(res)
      if (created !== null) ui.info(created)
      for (const w of res.warnings ?? []) ui.note(w)
      const added = res.imported?.created.length ?? 0
      const replaced = res.imported?.updated.length ?? 0
      ui.info(`imported ${added + replaced} into ${placeText(res.project.name, choice.env)} (${added} new, ${replaced} replaced)`)
      reportOutcome({ ...res, warnings: [] }, deps.now())
      if (path.resolve(file) === path.resolve('.env')) {
        if (COMMENTED_ASSIGNMENT.test(text)) ui.warn('.env has commented-out lines, which were not imported: save any you need before you delete it')
        ui.info('next: rm .env && echo .env >> .gitignore')
      }
    })

  program
    .command('export')
    .description('print NAME=value lines in plaintext for one environment (always asks; never covered by a grant)')
    .option('--env <name>', 'environment (default: the project\'s default environment)')
    .option('--project <name>', 'project (default: the one this directory belongs to)')
    .option('--i-know', 'confirm that every value will be printed in plaintext')
    .action(async (opts: { env?: string; project?: string; iKnow?: boolean }) => {
      if (opts.iKnow !== true) {
        const retry = ['locket', 'export', ...(opts.env !== undefined ? ['--env', opts.env] : []), ...(opts.project !== undefined ? ['--project', opts.project] : []), '--i-know']
        throw new SecretsError('invalid_request', EXPORT_REFUSAL, [shellJoin(retry)])
      }
      const ctx = await deps.cliContext()
      const list = await fetchList(deps, ctx)
      const t = resolveTarget(list, sctxOf(ctx.caller), opts.project)
      const { env } = await chooseEnv(deps, t, opts.env, {
        onceHint: e => shellJoin(['locket', 'export', '--env', e, ...projectArgs(t), '--i-know']),
      })
      const res = deps.expect(await deps.send(ctx.client, { type: 'export', ...base(ctx), ...targetFields(t), env }), 'export')
      const entries = res.entries.map(e => {
        const buf = Buffer.from(e.value, 'base64')
        const value = buf.toString('utf8')
        zero(buf)
        return { name: e.name, value }
      })
      deps.out(formatDotenv(entries))
      ui.warn(`${count(entries.length, 'value')} printed in plaintext from ${placeText(res.project.name, res.env)}`)
    })
}
