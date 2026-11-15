import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { detectRepo, normalizeRemoteUrl, parseOriginUrl } from '../src/repo.js'
import { createSuggestion, projectRuleFor, repoRule, resolveProject, selectProject } from '../src/projects.js'

let tmp: string          // realpath of the temp root (macOS tmpdir is a symlink into /private)
let rawTmp: string

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // Keep the user's global/system git config out of the picture.
    env: { ...process.env, HOME: tmp, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
}

beforeAll(async () => {
  rawTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  tmp = await fs.realpath(rawTmp)
})
afterAll(async () => {
  await fs.rm(rawTmp, { recursive: true, force: true })
})

describe('detectRepo with real git repositories', () => {
  it('reads the origin remote from a `git init` repository', async () => {
    const app = path.join(tmp, 'app')
    await fs.mkdir(app)
    git(app, 'init', '-q')
    git(app, 'remote', 'add', 'origin', 'git@github.com:Org/Repo.git')

    const id = await detectRepo(app)
    expect(id).toEqual({
      identity: 'github.com/Org/Repo',
      commonDir: path.join(app, '.git'),
      root: app,
    })
  })

  it('finds the repository from a nested subdirectory', async () => {
    const app = path.join(tmp, 'app')
    const deep = path.join(app, 'src', 'deeply', 'nested')
    await fs.mkdir(deep, { recursive: true })
    const id = await detectRepo(deep)
    expect(id).toEqual({
      identity: 'github.com/Org/Repo',
      commonDir: path.join(app, '.git'),
      root: app,
    })
  })

  it('resolves a `git worktree add` checkout to the same identity and common dir, with its own root', async () => {
    const app = path.join(tmp, 'app')
    const wt = path.join(tmp, 'app-wt')
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init')
    git(app, 'worktree', 'add', '-q', wt)
    // Sanity: the worktree has a `.git` FILE, so this path cannot be satisfied by a directory walk alone.
    expect((await fs.stat(path.join(wt, '.git'))).isFile()).toBe(true)

    const id = await detectRepo(wt)
    expect(id).toEqual({
      identity: 'github.com/Org/Repo',
      commonDir: path.join(app, '.git'),
      root: wt,
    })

    const nested = path.join(wt, 'a', 'b')
    await fs.mkdir(nested, { recursive: true })
    expect(await detectRepo(nested)).toEqual({
      identity: 'github.com/Org/Repo',
      commonDir: path.join(app, '.git'),
      root: wt,
    })
  })

  it('falls back to the dir: form when there is no origin remote', async () => {
    const plain = path.join(tmp, 'plain')
    await fs.mkdir(plain)
    git(plain, 'init', '-q')
    git(plain, 'remote', 'add', 'upstream', 'git@github.com:Org/Upstream.git')   // not origin
    const id = await detectRepo(plain)
    expect(id).toEqual({
      identity: `dir:${path.join(plain, '.git')}`,
      commonDir: path.join(plain, '.git'),
      root: plain,
    })
  })

  it('a worktree of a remote-less repo shares the dir: identity of the common dir', async () => {
    const plain = path.join(tmp, 'plain')
    const wt = path.join(tmp, 'plain-wt')
    git(plain, 'commit', '-q', '--allow-empty', '-m', 'init')
    git(plain, 'worktree', 'add', '-q', wt)
    const id = await detectRepo(wt)
    expect(id).toEqual({
      identity: `dir:${path.join(plain, '.git')}`,
      commonDir: path.join(plain, '.git'),
      root: wt,
    })
  })

  it('a project created before origin exists stays selected in its linked worktrees after origin is added or changed', async () => {
    const app = path.join(tmp, 'origin-added')
    const worktree = path.join(tmp, 'origin-added-worktree')
    await fs.mkdir(app)
    git(app, 'init', '-q')
    const initial = await detectRepo(app)
    expect(initial).not.toBeNull()
    const project = { id: 'local-project', name: 'origin-added', scopes: [repoRule(initial!)] }
    git(app, 'remote', 'add', 'origin', 'git@github.com:Org/New.git')
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init')
    git(app, 'worktree', 'add', '-q', worktree)

    for (const origin of ['git@github.com:Org/New.git', 'https://github.com/Other/Renamed.git']) {
      git(app, 'remote', 'set-url', 'origin', origin)
      for (const cwd of [app, worktree]) {
        const current = await detectRepo(cwd)
        expect(current?.identity).toBe(normalizeRemoteUrl(origin))
        expect(selectProject([project], { cwd, repo: current })).toBe(project)
        expect(createSuggestion([project], { cwd, repo: current })).toBeNull()
      }
    }
    expect(project.scopes).toEqual([{ kind: 'repo', identity: `dir:${path.join(app, '.git')}` }])
  })

  it('a project can wait for git init without matching folders, then loads from the repo and every worktree', async () => {
    const app = path.join(tmp, 'pending-project')
    const worktree = path.join(tmp, 'pending-project-worktree')
    await fs.mkdir(app)
    const outside = { cwd: app, repo: await detectRepo(app) }
    expect(outside.repo).toBeNull()
    const project = { id: 'pending-project', name: 'pending-project', scopes: [projectRuleFor(outside)] }
    expect(resolveProject([project], outside)).toEqual({ kind: 'none' })
    expect(selectProject([project], outside, { id: project.id })).toBe(project)
    expect(createSuggestion([project], outside)).toBeNull()
    expect(await fs.stat(path.join(app, '.git')).then(() => true, () => false)).toBe(false)

    git(app, 'init', '-q')
    expect(selectProject([project], { cwd: app, repo: await detectRepo(app) })).toBe(project)
    git(app, 'remote', 'add', 'origin', 'git@github.com:Org/Pending.git')
    git(app, 'commit', '-q', '--allow-empty', '-m', 'init')
    git(app, 'worktree', 'add', '-q', worktree)
    for (const cwd of [app, worktree]) {
      const context = { cwd, repo: await detectRepo(cwd) }
      expect(selectProject([project], context)).toBe(project)
      expect(createSuggestion([project], context)).toBeNull()
    }
  })

  it('returns null outside any repository', async () => {
    const none = path.join(tmp, 'none', 'sub')
    await fs.mkdir(none, { recursive: true })
    expect(await detectRepo(none)).toBeNull()
  })

  it('returns null for a directory that does not exist, without throwing', async () => {
    expect(await detectRepo(path.join(tmp, 'none', 'does-not-exist'))).toBeNull()
  })

  it('walks from the realpath when cwd is reached through a symlink', async () => {
    const app = path.join(tmp, 'app')
    const link = path.join(tmp, 'app-link')
    await fs.symlink(app, link)
    const id = await detectRepo(path.join(link, 'src'))
    expect(id?.root).toBe(app)
    expect(id?.identity).toBe('github.com/Org/Repo')
    // The non-realpath form of the temp dir also resolves to the real root.
    const viaRaw = await detectRepo(path.join(rawTmp, 'app', 'src'))
    expect(viaRaw?.root).toBe(app)
  })

  it('uses the nearest .git (a nested repo shadows its parent)', async () => {
    const inner = path.join(tmp, 'app', 'vendor', 'inner')
    await fs.mkdir(inner, { recursive: true })
    git(inner, 'init', '-q')
    git(inner, 'remote', 'add', 'origin', 'https://github.com/Other/Inner.git')
    const id = await detectRepo(path.join(inner))
    expect(id?.identity).toBe('github.com/Other/Inner')
    expect(id?.root).toBe(inner)
  })
})

describe('detectRepo with hand-made git metadata', () => {
  it('handles a relative gitdir without commondir (submodule layout)', async () => {
    const base = path.join(tmp, 'subm')
    const sub = path.join(base, 'sub')
    const modules = path.join(base, '.git', 'modules', 'sub')
    await fs.mkdir(sub, { recursive: true })
    await fs.mkdir(modules, { recursive: true })
    await fs.writeFile(path.join(sub, '.git'), 'gitdir: ../.git/modules/sub\n')
    await fs.writeFile(path.join(modules, 'config'), '[core]\n\tbare = false\n[remote "origin"]\n\turl = https://github.com/Org/Sub.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n')
    expect(await detectRepo(path.join(sub))).toEqual({
      identity: 'github.com/Org/Sub',
      commonDir: modules,
      root: sub,
    })
  })

  it('handles an absolute commondir', async () => {
    const base = path.join(tmp, 'abscommon')
    const main = path.join(base, 'main')
    const wt = path.join(base, 'wt')
    const gitdir = path.join(main, '.git', 'worktrees', 'wt')
    await fs.mkdir(gitdir, { recursive: true })
    await fs.mkdir(wt, { recursive: true })
    await fs.writeFile(path.join(main, '.git', 'config'), '[remote "origin"]\n\turl = ssh://git@GitHub.com:22/Org/Abs\n')
    await fs.writeFile(path.join(wt, '.git'), `gitdir: ${gitdir}\n`)
    await fs.writeFile(path.join(gitdir, 'commondir'), path.join(main, '.git') + '\n')
    expect(await detectRepo(wt)).toEqual({
      identity: 'github.com/Org/Abs',
      commonDir: path.join(main, '.git'),
      root: wt,
    })
  })

  it('never throws on a garbled .git file: dir: identity for the directory holding it', async () => {
    const dir = path.join(tmp, 'garbled')
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, '.git'), 'this is not a gitdir pointer\n')
    const id = await detectRepo(dir)
    expect(id).not.toBeNull()
    expect(id?.root).toBe(dir)
    expect(id?.identity.startsWith('dir:')).toBe(true)
  })

  it('never throws when gitdir points at a path that does not exist', async () => {
    const dir = path.join(tmp, 'stale')
    await fs.mkdir(dir)
    await fs.writeFile(path.join(dir, '.git'), `gitdir: ${path.join(tmp, 'gone', '.git', 'worktrees', 'x')}\n`)
    const id = await detectRepo(dir)
    expect(id).not.toBeNull()
    expect(id?.root).toBe(dir)
    expect(id?.identity).toBe(`dir:${path.join(tmp, 'gone', '.git', 'worktrees', 'x')}`)
  })

  it('never throws on an unreadable or garbled config: dir: identity', async () => {
    const dir = path.join(tmp, 'badconfig')
    await fs.mkdir(path.join(dir, '.git'), { recursive: true })
    await fs.writeFile(path.join(dir, '.git', 'config'), '[remote "origin"\nurl = \n[[[\n')
    expect(await detectRepo(dir)).toEqual({
      identity: `dir:${path.join(dir, '.git')}`,
      commonDir: path.join(dir, '.git'),
      root: dir,
    })
    // config that is a directory, not a file
    const dir2 = path.join(tmp, 'configdir')
    await fs.mkdir(path.join(dir2, '.git', 'config'), { recursive: true })
    expect((await detectRepo(dir2))?.identity).toBe(`dir:${path.join(dir2, '.git')}`)
  })
})

describe('parseOriginUrl', () => {
  it('reads the url of [remote "origin"] only', () => {
    expect(parseOriginUrl('[remote "upstream"]\n\turl = a\n[remote "origin"]\n\turl = b\n')).toBe('b')
    expect(parseOriginUrl('[remote "upstream"]\n\turl = a\n')).toBeNull()
    expect(parseOriginUrl('')).toBeNull()
  })
  it('section and key names are case-insensitive, the subsection is not', () => {
    expect(parseOriginUrl('[Remote "origin"]\n\tURL = x\n')).toBe('x')
    expect(parseOriginUrl('[remote "Origin"]\n\turl = x\n')).toBeNull()
  })
  it('handles quotes, comments, blank lines and CRLF', () => {
    expect(parseOriginUrl('\r\n[remote "origin"]\r\n  ; comment\r\n  url = "git@h:o/r.git"  # trailing\r\n')).toBe('git@h:o/r.git')
    expect(parseOriginUrl('[remote "origin"]\nurl = git@h:o/r.git ; comment\n')).toBe('git@h:o/r.git')
    expect(parseOriginUrl('[remote "origin"]\nurl = "a\\"b"\n')).toBe('a"b')
  })
  it('ignores pushurl and keys outside the section; takes the first url', () => {
    expect(parseOriginUrl('[remote "origin"]\n\tpushurl = p\n\turl = u1\n\turl = u2\n')).toBe('u1')
    expect(parseOriginUrl('url = top\n[remote "origin"]\n\tfetch = x\n')).toBeNull()
  })
  it('an empty url counts as absent', () => {
    expect(parseOriginUrl('[remote "origin"]\n\turl =\n')).toBeNull()
  })
})

describe('normalizeRemoteUrl', () => {
  const table: [string, string][] = [
    ['git@github.com:Org/Repo.git', 'github.com/Org/Repo'],
    ['git@github.com:Org/Repo', 'github.com/Org/Repo'],
    ['git@GitHub.COM:Org/Repo.git', 'github.com/Org/Repo'],
    ['deploy@gitlab.example.com:group/sub/Repo.git', 'gitlab.example.com/group/sub/Repo'],
    ['github.com:Org/Repo.git', 'github.com/Org/Repo'],
    ['https://user@github.com/Org/Repo.git/', 'github.com/Org/Repo'],
    ['https://user:token@github.com/Org/Repo.git', 'github.com/Org/Repo'],
    ['https://github.com/Org/Repo', 'github.com/Org/Repo'],
    ['HTTPS://GitHub.com/Org/Repo.GIT', 'github.com/Org/Repo'],
    ['http://github.com:8080/Org/Repo.git', 'github.com/Org/Repo'],
    ['ssh://git@github.com:22/Org/Repo', 'github.com/Org/Repo'],
    ['ssh://git@github.com/Org/Repo.git', 'github.com/Org/Repo'],
    ['git+ssh://git@github.com/Org/Repo.git', 'github.com/Org/Repo'],
    ['git://github.com/Org/Repo.git', 'github.com/Org/Repo'],
    ['ssh://git@[::1]:2222/Org/Repo.git', '::1/Org/Repo'],
    ['  git@github.com:Org/Repo.git\n', 'github.com/Org/Repo'],
    ['https://github.com/', 'github.com'],
    ['/x/y.git', 'dir:/x/y.git'],
    ['/x/y/', 'dir:/x/y/'],
    ['file:///x/y', 'dir:/x/y'],
    ['file:///x/y.git', 'dir:/x/y.git'],
    ['file://localhost/x/y', 'dir:/x/y'],
    ['../sibling/repo.git', 'dir:../sibling/repo.git'],
    ['~/repos/x', 'dir:~/repos/x'],
    ['relative/path', 'dir:relative/path'],
  ]
  for (const [input, expected] of table) {
    it(`${JSON.stringify(input)} -> ${expected}`, () => {
      expect(normalizeRemoteUrl(input)).toBe(expected)
    })
  }
  it('the three documented spellings of one repo collapse to one identity', () => {
    const a = normalizeRemoteUrl('git@github.com:Org/Repo.git')
    const b = normalizeRemoteUrl('https://user@github.com/Org/Repo.git/')
    const c = normalizeRemoteUrl('ssh://git@github.com:22/Org/Repo')
    expect(a).toBe(b)
    expect(b).toBe(c)
  })
  it('preserves path case so Org/Repo and org/repo stay distinct', () => {
    expect(normalizeRemoteUrl('git@github.com:Org/Repo.git')).not.toBe(normalizeRemoteUrl('git@github.com:org/repo.git'))
  })
})
