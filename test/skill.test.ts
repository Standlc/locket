import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { run } from '../src/cli/main.js'
import { installAgentSkill, SKILL_FILES } from '../src/skill.js'

const bundled = new URL('../skills/locket/', import.meta.url)
const agents = '.agents/skills/locket'
const claude = '.claude/skills/locket'
let root: string
beforeEach(async () => { root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'locket-skill-'))) })
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(root, { recursive: true, force: true })
})

/** Every file under `folder`, by relative path. */
async function filesIn(folder: string | URL): Promise<Record<string, string>> {
  const base = folder instanceof URL ? folder.pathname : folder
  const entries = await fs.readdir(base, { recursive: true, withFileTypes: true })
  return Object.fromEntries(await Promise.all(entries.filter(e => e.isFile()).map(async e => {
    const file = path.join(e.parentPath, e.name)
    return [path.relative(base, file), await fs.readFile(file, 'utf8')]
  })))
}

it('names the messages Locket prints when a sandbox blocks it', async () => {
  const skill = await fs.readFile(new URL('SKILL.md', bundled), 'utf8')
  for (const [message, source, code] of [
    ['cannot reach the agent (EPERM)', '../src/agent/client.ts', 'cannot reach the agent ('],
    ['could not start the agent', '../src/agent/client.ts', 'could not start the agent'],
    // The installed command checks its own app first, and the sandbox blocks the macOS service that check needs.
    ['the installed Locket bundle failed signature verification', '../native/helper/Sources/PackagedLauncher.swift',
      'the installed Locket bundle failed signature verification'],
  ] as const) {
    expect(skill).toContain('`' + message + '`')
    expect(await fs.readFile(new URL(source, import.meta.url), 'utf8')).toContain(code)
  }
})

it('installs every bundled file, and SKILL.md links to each of the others', async () => {
  const shipped = await filesIn(bundled)
  expect(Object.keys(shipped).sort()).toEqual([...SKILL_FILES].sort())
  for (const name of SKILL_FILES.filter(n => n !== 'SKILL.md')) expect(shipped['SKILL.md']).toContain(`](${name})`)
  expect(await installAgentSkill(root)).toEqual({ directory: root, created: 6 })
  for (const folder of [agents, claude]) expect(await filesIn(path.join(root, folder))).toEqual(shipped)
})

it('installs at the worktree root from a nested checkout without a vault or update check', async () => {
  const common = path.join(root, 'main', '.git')
  const worktree = path.join(root, 'check\u001b[31mout')
  const nested = path.join(worktree, 'packages', 'api')
  await fs.mkdir(path.join(common, 'worktrees', 'checkout'), { recursive: true })
  await fs.writeFile(path.join(common, 'worktrees', 'checkout', 'commondir'), '../..')
  await fs.mkdir(nested, { recursive: true })
  await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${common}/worktrees/checkout\n`)
  vi.spyOn(process, 'cwd').mockReturnValue(nested)
  const out = vi.fn()
  const deps = { out, stdoutIsTty: () => true, stderrIsTty: () => true, stdinIsTty: () => true, cliContext: vi.fn(), checkForUpdate: vi.fn() }
  expect(await run(['skill', 'install'], deps)).toBe(0)
  expect(Object.keys(await filesIn(path.join(worktree, claude)))).toHaveLength(3)
  expect(await fs.readdir(nested)).toEqual([])
  expect(await fs.readdir(path.join(root, 'main'))).toEqual(['.git'])
  expect(await run(['skill', 'install'], deps)).toBe(0)
  expect(out).toHaveBeenLastCalledWith(expect.stringContaining('already installed'))
  expect(out.mock.calls.join('')).not.toContain('\u001b')
  expect(deps.cliContext).not.toHaveBeenCalled()
  expect(deps.checkForUpdate).not.toHaveBeenCalled()
})

it('two concurrent installers publish each complete file once and can repair a missing copy', async () => {
  const results = await Promise.all([installAgentSkill(root), installAgentSkill(root)])
  expect(results.reduce((sum, r) => sum + r.created, 0)).toBe(6)
  await fs.unlink(path.join(root, agents, 'references/troubleshooting.md'))
  expect(await installAgentSkill(root)).toEqual({ directory: root, created: 1 })
  expect(await filesIn(path.join(root, agents))).toEqual(await filesIn(bundled))
  expect(await filesIn(path.join(root, claude))).toEqual(await filesIn(bundled))
})

it.each(['SKILL.md', 'references/repeated-runs.md'])('keeps a different %s and installs nothing, until its folder is deleted', async name => {
  const target = path.join(root, claude, name)
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(target, 'Local instructions')
  await expect(installAgentSkill(root)).rejects.toMatchObject({ code: 'exists', message: expect.stringContaining('delete that folder and install again') })
  expect(await filesIn(root)).toEqual({ [`${claude}/${name}`]: 'Local instructions' })
  await fs.rm(path.join(root, claude), { recursive: true })
  expect(await installAgentSkill(root)).toMatchObject({ created: 6 })
})

it('names each outdated folder at once, and a shared one once', async () => {
  const outdate = async (folder: string): Promise<void> => {
    await fs.mkdir(path.join(root, folder), { recursive: true })
    for (const name of ['SKILL.md', 'references']) await fs.rm(path.join(root, folder, name), { recursive: true, force: true })
    await fs.writeFile(path.join(root, folder, 'SKILL.md'), 'Earlier version')
  }
  await outdate(agents)
  await outdate(claude)
  await expect(installAgentSkill(root)).rejects.toMatchObject({ message: expect.stringContaining(`in ${root}/${agents} and ${root}/${claude}. If you have no changes to keep there, delete those folders`) })
  await fs.rm(path.join(root, '.claude'), { recursive: true })
  await fs.symlink('.agents', path.join(root, '.claude'))
  await expect(installAgentSkill(root)).rejects.toMatchObject({ message: expect.stringContaining(`in ${root}/${agents}. If you have no changes to keep there, delete that folder`) })
})

it('installs after the user deletes the outdated folder it named, also when that is a link', async () => {
  const shared = path.join(root, 'ai/locket')
  await fs.mkdir(shared, { recursive: true })
  await fs.writeFile(path.join(shared, 'SKILL.md'), 'Earlier version')
  await fs.mkdir(path.join(root, '.agents/skills'), { recursive: true })
  await fs.symlink('../../ai/locket', path.join(root, agents))
  await expect(installAgentSkill(root)).rejects.toMatchObject({ message: expect.stringContaining(`in ${root}/${agents}. If you`) })
  await fs.rm(path.join(root, agents), { recursive: true })
  expect(await installAgentSkill(root)).toMatchObject({ created: 6 })
})

it('judges a link to a missing folder by where it really leads', async () => {
  const checkout = path.join(root, 'checkout')
  await fs.mkdir(path.join(checkout, '.claude'), { recursive: true })
  await fs.mkdir(path.join(root, 'outside'))
  await fs.symlink('../outside', path.join(checkout, 'away'))
  await fs.symlink('../away/skills', path.join(checkout, '.claude/skills'))
  await expect(installAgentSkill(checkout)).rejects.toMatchObject({ code: 'exists' })
  expect((await fs.readdir(checkout)).sort()).toEqual(['.claude', 'away'])
  await fs.unlink(path.join(checkout, '.claude/skills'))
  await fs.symlink(checkout, path.join(root, 'alias'))
  await fs.symlink(path.join(root, 'alias/.agents/skills'), path.join(checkout, '.claude/skills'))
  expect(await installAgentSkill(checkout)).toMatchObject({ created: 3 })
})

it('leaves ordinary permissions even under the agent’s private umask', async () => {
  const before = process.umask(0o077)
  try { await installAgentSkill(root) } finally { process.umask(before) }
  for (const name of ['.agents', '.claude/skills', `${claude}/references`]) expect((await fs.stat(path.join(root, name))).mode & 0o777).toBe(0o755)
  expect((await fs.stat(path.join(root, claude, 'SKILL.md'))).mode & 0o777).toBe(0o644)
})

it.each([
  ['.claude/skills', '../.agents/skills', '.agents/skills'],
  ['.claude', '.agents', '.agents'],
  ['.claude/skills/locket', '../../.agents/skills/locket', '.agents/skills/locket'],
])('installs one shared copy when %s links to %s', async (link, to, shared) => {
  // Also before the shared folder exists: the first copy creates it.
  for (const existing of [false, true]) {
    if (existing) await fs.mkdir(path.join(root, shared), { recursive: true })
    await fs.mkdir(path.dirname(path.join(root, link)), { recursive: true })
    await fs.symlink(to, path.join(root, link))
    expect(await installAgentSkill(root)).toEqual({ directory: root, created: 3 })
    expect(await filesIn(path.join(root, agents))).toEqual(await filesIn(bundled))
    expect((await fs.lstat(path.join(root, link))).isSymbolicLink()).toBe(true)
    expect(await installAgentSkill(root)).toMatchObject({ created: 0 })
    for (const name of await fs.readdir(root)) await fs.rm(path.join(root, name), { recursive: true })
  }
})

it('refuses a link that leaves the checkout, and a linked skill file, before installing either copy', async () => {
  const checkout = path.join(root, 'checkout')
  const outside = path.join(root, 'checkout-other')
  await fs.mkdir(path.join(checkout, '.claude'), { recursive: true })
  await fs.mkdir(outside)
  await fs.symlink(outside, path.join(checkout, '.claude/skills'))
  await expect(installAgentSkill(checkout)).rejects.toMatchObject({ code: 'exists', message: expect.stringContaining('.claude/skills must be a folder inside this checkout') })
  expect(await fs.readdir(outside)).toEqual([])
  expect(await fs.readdir(checkout)).toEqual(['.claude'])
  await fs.rename(outside, path.join(root, 'moved'))
  await expect(installAgentSkill(checkout)).rejects.toMatchObject({ code: 'exists' })
  expect(await fs.readdir(checkout)).toEqual(['.claude'])
  await fs.rename(path.join(root, 'moved'), outside)
  await fs.unlink(path.join(checkout, '.claude/skills'))
  await fs.mkdir(path.join(checkout, claude), { recursive: true })
  await fs.copyFile(new URL('SKILL.md', bundled), path.join(outside, 'SKILL.md'))
  await fs.symlink(path.join(outside, 'SKILL.md'), path.join(checkout, claude, 'SKILL.md'))
  await expect(installAgentSkill(checkout)).rejects.toMatchObject({ code: 'exists' })
  expect(await fs.readdir(checkout)).toEqual(['.claude'])
})

it.each(['ENOTSUP', 'EPERM'])('installs on a drive without hard links (%s), and still overwrites nothing there', async code => {
  const noLinks = Object.assign(new Error('no hard links'), { code })
  const link = vi.spyOn(fs, 'link').mockRejectedValue(noLinks)
  // Another program writes the file after the check and before the copy.
  link.mockImplementationOnce(async (_temp, file) => { await fs.writeFile(file, 'Local instructions'); throw noLinks })
  await expect(installAgentSkill(root)).rejects.toMatchObject({ code: 'exists' })
  expect(await filesIn(root)).toEqual({ [`${agents}/${SKILL_FILES[0]}`]: 'Local instructions' })
  await fs.rm(path.join(root, agents), { recursive: true })
  expect(await installAgentSkill(root)).toMatchObject({ created: 6 })
  for (const folder of [agents, claude]) expect(await filesIn(path.join(root, folder))).toEqual(await filesIn(bundled))
})
