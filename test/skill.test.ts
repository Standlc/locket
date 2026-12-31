import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { run } from '../src/cli/main.js'
import { installAgentSkill } from '../src/skill.js'

let root: string
const agents = '.agents/skills/locket/SKILL.md'
const claude = '.claude/skills/locket/SKILL.md'
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'locket-skill-'))) })
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

it('installs at the worktree root from a nested checkout and shows the guide without a vault or update check', async () => {
  const common = path.join(root, 'main', '.git')
  const worktree = path.join(root, 'checkout')
  const nested = path.join(worktree, 'packages', 'api')
  await fs.mkdir(path.join(common, 'worktrees', 'checkout'), { recursive: true })
  await fs.writeFile(path.join(common, 'worktrees', 'checkout', 'commondir'), '../..')
  await fs.mkdir(nested, { recursive: true })
  await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${common}/worktrees/checkout\n`)
  vi.spyOn(process, 'cwd').mockReturnValue(nested)
  const out = vi.fn()
  const deps = { out, stdoutIsTty: () => true, stderrIsTty: () => true, stdinIsTty: () => true, cliContext: vi.fn(), checkForUpdate: vi.fn() }
  expect(await run(['skill', 'install'], deps)).toBe(0)
  const template = await fs.readFile(new URL('../skills/locket/SKILL.md', import.meta.url), 'utf8')
  for (const file of [agents, claude]) expect(await fs.readFile(path.join(worktree, file), 'utf8')).toBe(template)
  expect(await fs.readdir(nested)).toEqual([])
  expect(await fs.readdir(path.join(root, 'main'))).toEqual(['.git'])
  expect(await run(['skill', 'install'], deps)).toBe(0)
  expect(out).toHaveBeenLastCalledWith(expect.stringContaining('already installed'))
  expect(await run(['skill', 'show'], deps)).toBe(0)
  expect(out).toHaveBeenLastCalledWith(await fs.readFile(new URL('../skills/locket/guide.md', import.meta.url), 'utf8'))
  expect(deps.cliContext).not.toHaveBeenCalled()
  expect(deps.checkForUpdate).not.toHaveBeenCalled()
})

it('two concurrent installers publish each complete file once and can repair a missing copy', async () => {
  const results = await Promise.all([installAgentSkill(root), installAgentSkill(root)])
  expect(results.reduce((sum, r) => sum + r.created, 0)).toBe(2)
  await fs.unlink(path.join(root, agents))
  expect(await installAgentSkill(root)).toEqual({ directory: root, created: 1 })
  expect(await fs.readFile(path.join(root, agents))).toEqual(await fs.readFile(path.join(root, claude)))
})

it('preserves custom skills and refuses linked destinations before installing either copy', async () => {
  const target = path.join(root, claude)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, 'Local instructions')
  await expect(installAgentSkill(root)).rejects.toMatchObject({ code: 'exists' })
  expect(await fs.readFile(target, 'utf8')).toBe('Local instructions')
  expect(await fs.readdir(root)).toEqual(['.claude'])
  const outside = path.join(root, 'elsewhere')
  await fs.rename(path.join(root, '.claude'), outside)
  await fs.symlink(outside, path.join(root, '.claude'))
  await expect(installAgentSkill(root)).rejects.toMatchObject({ code: 'exists' })
  expect(await fs.readFile(path.join(outside, 'skills/locket/SKILL.md'), 'utf8')).toBe('Local instructions')
  await expect(fs.access(path.join(root, '.agents'))).rejects.toMatchObject({ code: 'ENOENT' })
})
