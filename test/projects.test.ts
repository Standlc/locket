/**
 * projects.ts (ARCHITECTURE §5): name candidates and collisions, resolution specificity and ties, selectProject's
 * errors byte for byte, project creation suggestions, masking and summaries.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  compareProjectNames, createSuggestion, deriveProjectName, findProject,
  firstFreeSuffix, isValidProjectName, nameCandidates, projectRuleFor, projectSummary, repoRule,
  resolveProject, resolvedView, ruleOwner, sameProjectName, selectProject,
} from '../src/projects.js'
import type { ProjectLike } from '../src/projects.js'
import type { ScopeContext } from '../src/scopes.js'
import { encryptWithAad, entryAad, deriveSubkeys } from '../src/crypto/index.js'
import type { Entry, Project, RepoIdentity, ScopeRule } from '../src/types.js'
import { PROJECT_NAME_RE, SecretsError, exitCodeFor } from '../src/types.js'

const HOME = '/Users/fixture'
let savedHome: string | undefined
beforeEach(() => { savedHome = process.env['HOME']; process.env['HOME'] = HOME })
afterEach(() => { if (savedHome === undefined) delete process.env['HOME']; else process.env['HOME'] = savedHome })

const repo = (identity: string): ScopeRule => ({ kind: 'repo', identity })
const dir = (d: string): ScopeRule => ({ kind: 'repo', identity: `dir:${d}/.git` })
const OTHER: ScopeRule = repo('github.com/acme/global')

const API: RepoIdentity = { identity: 'github.com/acme/api', commonDir: `${HOME}/src/api/.git`, root: `${HOME}/src/api` }
const WEB: RepoIdentity = { identity: 'github.com/acme/web', commonDir: `${HOME}/src/web/.git`, root: `${HOME}/src/web` }
const LOCAL: RepoIdentity = { identity: `dir:${HOME}/src/notes/.git`, commonDir: `${HOME}/src/notes/.git`, root: `${HOME}/src/notes` }

const ctx = (cwd: string, r: RepoIdentity | null = null): ScopeContext => ({ cwd, repo: r })
let serial = 0
const proj = (name: string, ...scopes: ScopeRule[]): ProjectLike => ({ id: `id-${name}-${serial++}`, name, scopes })

function caught(fn: () => unknown): SecretsError {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(SecretsError)
    return e as SecretsError
  }
  throw new Error('expected a SecretsError')
}

describe('names', () => {
  it('isValidProjectName is PROJECT_NAME_RE; sameProjectName ignores case', () => {
    for (const ok of ['api', 'acme/api', 'my.app', 'a_b-c', 'github.com/acme/api', 'x'.repeat(100), '_x']) expect(isValidProjectName(ok)).toBe(true)
    for (const bad of ['', '.api', '-api', 'a//b', 'a/', '/a', 'a b', 'x'.repeat(101), 'a/.b', 'ü']) expect(isValidProjectName(bad)).toBe(false)
    expect(sameProjectName('API', 'api')).toBe(true)
    expect(sameProjectName('acme/Api', 'ACME/api')).toBe(true)
    expect(sameProjectName('api', 'api2')).toBe(false)
    expect(['web', 'Api', 'api', 'b'].sort(compareProjectNames)).toEqual(['Api', 'api', 'b', 'web'])
  })

  it('nameCandidates: the table of §5.1', () => {
    expect(nameCandidates(repo('github.com/acme/api'))).toEqual(['api', 'acme/api', 'github.com/acme/api'])
    expect(nameCandidates(repo('gitlab.com/group/sub/proj'))).toEqual(['proj', 'sub/proj', 'gitlab.com/group/sub/proj'])
    expect(nameCandidates(repo('host/repo'))).toEqual(['repo', 'host/repo'])
    expect(nameCandidates(repo('host'))).toEqual(['host'])
    expect(nameCandidates(repo(`dir:${HOME}/src/notes/.git`))).toEqual(['notes', 'src/notes'])
    expect(nameCandidates(repo('dir:/srv/git/tools.git'))).toEqual(['tools', 'git/tools'])
    expect(nameCandidates(dir(`${HOME}/me/scratch`))).toEqual(['scratch', 'me/scratch'])
    expect(nameCandidates(dir('/work'))).toEqual(['work'])
  })

  it('nameCandidates sanitizes: odd characters, runs of -, leading . and -, empty segments, 100 characters, empty', () => {
    expect(nameCandidates(dir('/srv/My App (old)'))).toEqual(['My-App-old-', 'srv/My-App-old-'])
    expect(nameCandidates(dir('/srv/.hidden'))).toEqual(['hidden', 'srv/hidden'])
    expect(nameCandidates(dir('/srv/---x'))).toEqual(['x', 'srv/x'])
    expect(nameCandidates(dir('/srv/日本'))).toEqual(['project', 'srv'])
    expect(nameCandidates(repo('github.com/acme/.dots'))).toEqual(['dots', 'acme/dots', 'github.com/acme/dots'])
    const long = 'a'.repeat(150)
    const [first] = nameCandidates(dir(`/srv/${long}`))
    expect(first).toBe('a'.repeat(100))
    for (const rule of [dir(`/srv/${long}`), repo(`h/${'b'.repeat(98)}/c`), dir('/x/...'), repo('~/x')]) {
      for (const c of nameCandidates(rule)) expect(c, c).toMatch(PROJECT_NAME_RE)
    }
  })

  it('deriveProjectName: the first free candidate, case-insensitively; then the last candidate plus -2, -3, …', () => {
    const r = repo('github.com/acme/api')
    expect(deriveProjectName(r, [])).toBe('api')
    expect(deriveProjectName(r, ['API'])).toBe('acme/api')
    expect(deriveProjectName(r, ['api', 'Acme/API'])).toBe('github.com/acme/api')
    expect(deriveProjectName(r, ['api', 'acme/api', 'github.com/acme/api'])).toBe('github.com/acme/api-2')
    expect(deriveProjectName(r, ['api', 'acme/api', 'github.com/acme/api', 'github.com/acme/api-2'])).toBe('github.com/acme/api-3')
  })

  it('a suffix keeps the name within 100 characters and valid', () => {
    const base = 'a'.repeat(100)
    const name = firstFreeSuffix(base, [])
    expect(name).toBe(`${'a'.repeat(98)}-2`)
    expect(name).toMatch(PROJECT_NAME_RE)
    expect(firstFreeSuffix(`${'a'.repeat(97)}/b-c`, [])).toMatch(PROJECT_NAME_RE)
    expect(deriveProjectName(dir(`/s/${base}`), [base, `s/${base}`.slice(0, 100)])).toMatch(PROJECT_NAME_RE)
  })
})

describe('rules', () => {
  it('repoRule and projectRuleFor', () => {
    expect(repoRule(API)).toEqual(repo('github.com/acme/api'))
    expect(repoRule(LOCAL)).toEqual(repo(`dir:${HOME}/src/notes/.git`))
    expect(projectRuleFor(ctx(`${HOME}/src/api/lib`, API))).toEqual(repo('github.com/acme/api'))
    expect(projectRuleFor(ctx(`${HOME}/scratch`))).toEqual(repo(`dir:${HOME}/scratch/.git`))
    expect(projectRuleFor(ctx('/a/b/'))).toEqual(repo('dir:/a/b/.git'))
    expect(projectRuleFor(ctx('/'))).toEqual(repo('dir:/.git'))
  })

  it('ruleOwner', () => {
    const a = proj('api', repo('github.com/acme/api'))
    const b = proj('web', repo('github.com/acme/web'))
    expect(ruleOwner([a, b], repo('github.com/acme/api'))).toBe(a)
    expect(ruleOwner([a, b], repo('github.com/acme/web'))).toBe(b)
    expect(ruleOwner([a, b], OTHER)).toBeNull()
  })
})

describe('resolution', () => {
  const api = proj('api', repo('github.com/acme/api'))
  const web = proj('web', repo('github.com/acme/web'))
  const global = proj('global', OTHER)
  const scratch = proj('scratch', dir(`${HOME}/scratch`))
  const tools = proj('tools', dir(`${HOME}/src/api/tools`))
  const deep = proj('deep', dir(`${HOME}/src/api/tools/deep`))
  const all = [api, web, global, scratch, tools, deep]

  it('only repository associations select automatically; other folders cannot override them or act as a fallback', () => {
    expect(resolveProject(all, ctx(`${HOME}/src/api`, API))).toEqual({ kind: 'project', project: api, rule: repo('github.com/acme/api') })
    expect(resolveProject(all, ctx(`${HOME}/src/api/tools/x`, API))).toMatchObject({ kind: 'project', project: api })
    expect(resolveProject(all, ctx(`${HOME}/src/api/tools/deep/y`, API))).toMatchObject({ kind: 'project', project: api })
    expect(resolveProject(all, ctx(`${HOME}/scratch/z`))).toEqual({ kind: 'none' })
    expect(resolveProject(all, ctx('/tmp'))).toEqual({ kind: 'none' })
    expect(resolveProject([api, web], ctx('/tmp'))).toEqual({ kind: 'none' })
    expect(resolveProject([], ctx('/tmp'))).toEqual({ kind: 'none' })
  })

  it('a local Git-directory project and an existing origin project remain an explicit ambiguity', () => {
    const local = proj('local', repo(`dir:${API.commonDir}`))
    const remote = proj('remote', repo(API.identity))
    const context = ctx('/other/worktree', API)
    expect(resolveProject([remote, local], context)).toEqual({ kind: 'ambiguous', projects: [local, remote] })
    expect(caught(() => selectProject([remote, local], context)).code).toBe('ambiguous')
    expect(createSuggestion([remote, local], context)).toBeNull()
    expect(selectProject([remote, local], context, { id: local.id })).toBe(local)
  })

  it('findProject: id, exact name, case-insensitive name; not_found pinned', () => {
    expect(findProject(all, { id: api.id })).toBe(api)
    expect(findProject(all, { name: 'web' })).toBe(web)
    expect(findProject(all, { name: 'WEB' })).toBe(web)
    const byId = caught(() => findProject(all, { id: 'nope' }))
    expect(byId.code).toBe('not_found')
    expect(byId.message).toBe('no project with id nope')
    expect(byId.hints).toEqual(['locket project ls'])
    const byName = caught(() => findProject(all, { name: 'billing' }))
    expect(byName.message).toBe('no project named billing\nprojects: api, deep, global, scratch, tools, web')
    expect(byName.hints).toEqual(['locket project ls'])
    expect(caught(() => findProject([], { name: 'x' })).message).toBe('no project named x\nprojects: (none)')
  })

  it('selectProject: a ref wins over resolution, from any directory', () => {
    expect(selectProject(all, ctx(`${HOME}/src/api`, API), { name: 'web' })).toBe(web)
    expect(selectProject(all, ctx(`${HOME}/src/api`, API))).toBe(api)
  })

  it('selectProject none, inside a repo: no_project with the repo hint', () => {
    const e = caught(() => selectProject([web, scratch], ctx(`${HOME}/src/api/lib`, API)))
    expect(e.code).toBe('no_project')
    expect(exitCodeFor(e.code)).toBe(3)
    expect(e.message).toBe('no project for ~/src/api/lib\nprojects: scratch (repo:dir:~/scratch/.git), web (repo:github.com/acme/web)')
    expect(e.hints).toEqual(['locket project add api  # scoped to this repo', 'locket project ls'])
    // The name the hint suggests is the one project_add would derive.
    expect(caught(() => selectProject([proj('api', repo('gitlab.com/x/api'))], ctx(`${HOME}/src/api`, API))).hints[0])
      .toBe('locket project add acme/api  # scoped to this repo')
  })

  it('selectProject none, outside a repo: project creation binds the folder pending Git initialization', () => {
    const e = caught(() => selectProject([web], ctx(`${HOME}/me/scratch`)))
    expect(e.message).toBe('no project for ~/me/scratch\nprojects: web (repo:github.com/acme/web)')
    expect(e.hints).toEqual(['locket project add scratch  # links when Git is initialized here', 'locket project ls'])
    expect(caught(() => selectProject([], ctx('/srv/my dir'))).hints).toEqual([
      'locket project add my-dir  # links when Git is initialized here',
      'locket project ls',
    ])
    expect(caught(() => selectProject([], ctx('/srv/x'))).message).toBe('no project for /srv/x\nprojects: (none)')
  })

  it('a pending project gives initialization and explicit access hints without suggesting a duplicate', () => {
    const pending = proj('scratch', projectRuleFor(ctx(`${HOME}/scratch`)))
    const e = caught(() => selectProject([pending], ctx(`${HOME}/scratch`)))
    expect(e.code).toBe('no_project')
    expect(e.message).toContain('initialize Git here to connect scratch')
    expect(e.hints).toEqual(['git init  # connects scratch', 'locket ls --project scratch'])
    expect(selectProject([pending], ctx(`${HOME}/scratch`), { name: 'scratch' })).toBe(pending)
  })

  it('selectProject ambiguous: the tied projects with their matching rules, and the two hints', () => {
    const b = proj('b', repo(API.identity))
    const a = proj('a', repo(`dir:${API.commonDir}`))
    const e = caught(() => selectProject([b, a], ctx('/w/x/y', API)))
    expect(e.code).toBe('ambiguous')
    expect(exitCodeFor(e.code)).toBe(1)
    expect(e.message).toBe(`/w/x/y matches several projects equally:\n  a  repo:dir:~/src/api/.git\n  b  repo:${API.identity}`)
    expect(e.hints).toEqual(['locket ls --project a', 'locket ls --project b'])
  })

  it('selectProject: a line break in the folder or a repository shows as ↵, so it cannot add a line to the error', () => {
    // Repositories and a folder name that someone other than the reader chose.
    const odd = proj('odd', repo('github.com/acme/a\nerror: fake\rline'))
    const local = proj('local', dir(`${HOME}/x\ny`))
    const none = caught(() => selectProject([odd, local], ctx(`${HOME}/new\nlocket project add evil`)))
    expect(none.code).toBe('no_project')
    expect(none.message).toBe(
      'no project for ~/new↵locket project add evil\nprojects: local (repo:dir:~/x↵y/.git), odd (repo:github.com/acme/a↵error: fake↵line)')
    expect(none.hints).toEqual(['locket project add new-locket-project-add-evil  # links when Git is initialized here', 'locket project ls'])
    const pending = caught(() => selectProject([proj('p', projectRuleFor(ctx('/s\r\nt')))], ctx('/s\r\nt')))
    expect(pending.message).toBe('no project for /s↵↵t\nprojects: p (repo:dir:/s↵↵t/.git)\ninitialize Git here to connect p')
    const twin: RepoIdentity = { identity: 'github.com/acme/b\nc', commonDir: `${HOME}/b\nc/.git`, root: `${HOME}/b\nc` }
    const tied = caught(() => selectProject([proj('b', repo(twin.identity)), proj('a', repo(`dir:${twin.commonDir}`))], ctx('/w\n/y', twin)))
    expect(tied.code).toBe('ambiguous')
    expect(tied.message).toBe('/w↵/y matches several projects equally:\n  a  repo:dir:~/b↵c/.git\n  b  repo:github.com/acme/b↵c')
    // Only the message changes: the project keeps its identity.
    expect(odd.scopes[0]!.identity).toBe('github.com/acme/a\nerror: fake\rline')
  })

  it('resolvedView', () => {
    expect(resolvedView(all, ctx(`${HOME}/src/api`, API))).toEqual({
      kind: 'project', projectId: api.id, rule: repo('github.com/acme/api'), create: null,
    })
    expect(resolvedView([web], ctx(`${HOME}/src/api`, API))).toEqual({
      kind: 'none', create: { name: 'api', scope: repo('github.com/acme/api') },
    })
    const b = proj('b', repo(API.identity))
    const a = proj('a', repo(`dir:${API.commonDir}`))
    expect(resolvedView([b, a], ctx('/w/x/y', API))).toEqual({ kind: 'ambiguous', projectIds: [a.id, b.id] })
  })
})

describe('createSuggestion (§5.3)', () => {
  const global = proj('global', OTHER)

  it('no match in a repo → the repo project', () => {
    expect(createSuggestion([], ctx(`${HOME}/src/api/lib`, API))).toEqual({ name: 'api', scope: repo('github.com/acme/api') })
  })

  it('an unrelated repository does not prevent repository creation or appear as the selected project', () => {
    expect(createSuggestion([global], ctx(`${HOME}/src/api`, API))).toEqual({ name: 'api', scope: repo('github.com/acme/api') })
    expect(resolvedView([global], ctx(`${HOME}/src/api`, API))).toEqual({
      kind: 'none', create: { name: 'api', scope: repo('github.com/acme/api') },
    })
  })

  it('the name avoids taken names; a remote-less repo uses its dir: identity', () => {
    expect(createSuggestion([global, proj('api', repo('gitlab.com/o/api'))], ctx(`${HOME}/src/api`, API)))
      .toEqual({ name: 'acme/api', scope: repo('github.com/acme/api') })
    expect(createSuggestion([], ctx(`${HOME}/src/notes`, LOCAL))).toEqual({ name: 'notes', scope: repo(`dir:${HOME}/src/notes/.git`) })
  })

  it('an associated repository prevents duplicate creation, while unrelated repositories do not', () => {
    expect(createSuggestion([global, proj('api', repo('github.com/acme/api'))], ctx(`${HOME}/src/api`, API))).toBeNull()
    expect(createSuggestion([global, proj('src', dir(`${HOME}/src`))], ctx(`${HOME}/src/api`, API)))
      .toEqual({ name: 'api', scope: repo(API.identity) })
    expect(createSuggestion([global, proj('g', dir(`${HOME}/src/another`))], ctx(`${HOME}/src/api`, API)))
      .toEqual({ name: 'api', scope: repo(API.identity) })
  })

  it('outside a repo → null; ambiguous → null', () => {
    expect(createSuggestion([], ctx(`${HOME}/scratch`))).toBeNull()
    expect(createSuggestion([global], ctx(`${HOME}/scratch`))).toBeNull()
    expect(createSuggestion([proj('a', repo(API.identity)), proj('b', repo(`dir:${API.commonDir}`))], ctx(`${HOME}/src/api`, API))).toBeNull()
  })
})

describe('summaries', () => {
  const enc = deriveSubkeys(Buffer.alloc(32, 3), '7e0b5a1c-2c3d-4e5f-8a9b-0c1d2e3f4a5b').enc
  const NOW = Date.UTC(2026, 10, 8, 9)
  const ISO = new Date(NOW).toISOString()
  let n = 0
  const entry = (env: string, name: string, bytes: number, kind: Entry['kind'] = 'value', notes?: string): Entry => {
    const id = `00000000-0000-4000-8000-${String(++n).padStart(12, '0')}`
    const e: Entry = { id, env, name, kind, value: encryptWithAad(enc, Buffer.alloc(bytes, 0x61), entryAad({ projectId: 'p', env, entryId: id }), NOW), created_at: ISO }
    if (notes !== undefined) e.notes = notes
    return e
  }

  it('derives masking from the ciphertext length for current and legacy entries', () => {
    const malformed = entry('prod', 'MALFORMED', 8)
    malformed.value.ct = 'AAAA'
    const project: Project = {
      ...proj('api', repo(API.identity)), created_at: ISO, environments: [{ name: 'prod' }],
      entries: [entry('prod', 'LEGACY', 3, 'file'), entry('prod', 'EMPTY', 0),
        entry('prod', 'SHORT', 7), entry('prod', 'MASKED', 8), malformed],
    }
    const { entries } = projectSummary(project, ctx('/tmp'))
    expect(entries.map(e => [e.name, e.masking])).toEqual([
      ['EMPTY', 'too_short'], ['LEGACY', 'too_short'], ['MALFORMED', 'too_short'], ['MASKED', 'masked'], ['SHORT', 'too_short'],
    ])
    expect(entries[0]?.empty).toBe(true)
  })

  it('projectSummary: entries by environment (project order) then name, metadata only, matchesCaller', () => {
    const p: Project = {
      id: 'p', name: 'api', scopes: [repo('github.com/acme/api')], created_at: ISO,
      environments: [{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }],
      entries: [entry('staging', 'B', 20), entry('prod', 'Z', 20), entry('staging', 'A', 2, 'value', 'short one'), entry('prod', 'K', 9, 'file')],
    }
    const s = projectSummary(p, ctx(`${HOME}/src/api`, API))
    expect(s).toEqual({
      id: 'p', name: 'api', scopes: [repo('github.com/acme/api')], created_at: ISO, default_env: null, matchesCaller: true,
      environments: [{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }],
      entries: [
        { id: p.entries[3]!.id, env: 'prod', name: 'K', kind: 'value', created_at: ISO, updated_at: ISO, masking: 'masked' },
        { id: p.entries[1]!.id, env: 'prod', name: 'Z', kind: 'value', created_at: ISO, updated_at: ISO, masking: 'masked' },
        { id: p.entries[2]!.id, env: 'staging', name: 'A', kind: 'value', notes: 'short one', created_at: ISO, updated_at: ISO, masking: 'too_short' },
        { id: p.entries[0]!.id, env: 'staging', name: 'B', kind: 'value', created_at: ISO, updated_at: ISO, masking: 'masked' },
      ],
    })
    expect(JSON.stringify(s)).not.toContain(p.entries[0]!.value.ct)
    expect(projectSummary({ ...p, default_env: 'staging' }, ctx('/tmp')).default_env).toBe('staging')
    expect(projectSummary(p, ctx('/tmp')).matchesCaller).toBe(false)
    // Copies: changing the summary does not change the project.
    s.scopes.push(OTHER)
    s.environments[0]!.name = 'x'
    expect(p.scopes).toHaveLength(1)
    expect(p.environments[0]!.name).toBe('prod')
  })

  it('reports a sole environment as the effective default without persisting it', () => {
    const p: Project = {
      id: 'p', name: 'api', scopes: [repo('github.com/acme/api')], created_at: ISO,
      environments: [{ name: 'preview' }], entries: [],
    }
    expect(projectSummary(p, ctx('/tmp')).default_env).toBe('preview')
    expect(p).not.toHaveProperty('default_env')
    p.environments.push({ name: 'prod' })
    expect(projectSummary(p, ctx('/tmp')).default_env).toBeNull()
    p.environments.splice(0, 1)
    expect(projectSummary(p, ctx('/tmp')).default_env).toBe('prod')
    expect(p).not.toHaveProperty('default_env')
    p.environments = []
    expect(projectSummary(p, ctx('/tmp')).default_env).toBeNull()
  })
})
