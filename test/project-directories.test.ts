import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { ProjectDirectories } from '../src/agent/project-directories.js'
import { detectRepo } from '../src/repo.js'
import type { ScopeRule } from '../src/types.js'

const homes: string[] = []
afterEach(async () => { await Promise.all(homes.splice(0).map(p => fs.rm(p, { recursive: true, force: true }))) })
async function setup(): Promise<{ home: string; file: string; cache: ProjectDirectories }> {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'ls-project-dirs-')))
  homes.push(home)
  const file = path.join(home, 'project-directories.json')
  return { home, file, cache: new ProjectDirectories(file) }
}
async function repoAt(dir: string, remote = 'github.com/acme/app') {
  await fs.mkdir(path.join(dir, '.git'), { recursive: true })
  await fs.writeFile(path.join(dir, '.git', 'config'), `[remote "origin"]\nurl = https://${remote}.git\n`)
  return (await detectRepo(dir))!
}
const scope = (identity = 'github.com/acme/app'): ScopeRule[] => [{ kind: 'repo', identity }]

describe('project directory hints', () => {
  it('remembers remote repositories across agent restarts, using a private metadata file', async () => {
    const { home, file, cache } = await setup()
    const repo = await repoAt(path.join(home, 'checkout'))
    await cache.remember(repo)
    expect(await new ProjectDirectories(file).directory(scope(), null)).toBe(repo.root)
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600)
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ version: 1, repositories: [repo] })
  })

  it('uses the current worktree, then the last remembered worktree, for the same repository', async () => {
    const { home, cache } = await setup()
    const main = await repoAt(path.join(home, 'checkout'))
    const worktree = path.join(home, 'worktree')
    await fs.mkdir(worktree)
    const gitdir = path.join(main.commonDir, 'worktrees', 'branch')
    await fs.mkdir(gitdir, { recursive: true })
    await fs.writeFile(path.join(worktree, '.git'), `gitdir: ${gitdir}\n`)
    await fs.writeFile(path.join(gitdir, 'commondir'), '../..\n')
    const linked = (await detectRepo(worktree))!
    await cache.remember(main)
    expect(await cache.directory(scope(), linked)).toBe(worktree)
    await cache.remember(linked)
    expect(await cache.directory(scope(), null)).toBe(worktree)
    expect(await cache.directory(scope(`dir:${main.commonDir}`), null)).toBe(worktree)
  })

  it('opens pending folders before Git exists and keeps finding them after initialization', async () => {
    const { home, cache } = await setup()
    const dir = path.join(home, 'future-project')
    await fs.mkdir(dir)
    const association = scope(`dir:${path.join(dir, '.git')}`)
    expect(await cache.directory(association, null)).toBe(dir)
    await repoAt(dir)
    expect(await cache.directory(association, null)).toBe(dir)
  })

  it('revalidates roots so deleted folders, changed remotes and forged hints cannot select another repo', async () => {
    const { home, cache } = await setup()
    const repo = await repoAt(path.join(home, 'checkout'))
    await cache.remember(repo)
    await repoAt(repo.root, 'github.com/acme/different')
    expect(await cache.directory(scope(), repo)).toBeNull()
    await fs.rm(repo.root, { recursive: true })
    expect(await cache.directory(scope(), repo)).toBeNull()
    expect(await cache.directory(scope('github.com/unknown/repo'), null)).toBeNull()
  })

  it('ignores corrupt or symlink cache files and supports existing legacy path folders', async () => {
    const { home, file } = await setup()
    await fs.writeFile(file, 'invalid JSON')
    expect(await new ProjectDirectories(file).directory(scope(), null)).toBeNull()
    await fs.unlink(file)
    const repo = await repoAt(path.join(home, 'checkout'))
    const other = path.join(home, 'elsewhere.json')
    await fs.writeFile(other, JSON.stringify({ version: 1, repositories: [repo] }))
    await fs.symlink(other, file)
    expect(await new ProjectDirectories(file).directory(scope(), null)).toBeNull()
    expect(await new ProjectDirectories(file).directory([{ kind: 'path', dir: home }], null)).toBe(home)
    expect(await new ProjectDirectories(file).directory([{ kind: 'any' }], null)).toBeNull()
  })
})
