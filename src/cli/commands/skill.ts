import type { Command } from 'commander'
import { detectRepo } from '../../repo.js'
import { installAgentSkill, readSkillGuide } from '../../skill.js'
import { SecretsError } from '../../types.js'
import type { CliDeps } from '../main.js'

export function register(program: Command, deps: CliDeps): void {
  const skill = program.command('skill').description('agent instructions for using Locket in a repository')
  skill.command('show').description('print the agent guide for this version of Locket').action(async () => {
    deps.out(await readSkillGuide())
  })
  skill.command('install').description('add the Codex and Claude Code skill to this Git checkout').action(async () => {
    const repo = await detectRepo(process.cwd())
    if (repo === null) throw new SecretsError('no_project', 'Run locket skill install inside a Git checkout.')
    const { directory, created } = await installAgentSkill(repo.root)
    deps.out(`Locket agent skill ${created === 0 ? 'already installed' : 'installed'} in ${directory}.\n`)
  })
}
