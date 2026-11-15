/**
 * projects.ts (ARCHITECTURE §5): name candidates and collisions, resolution specificity and ties, selectProject's
 * errors byte for byte, createSuggestion, broad rules and shadowing warnings, masking and summaries.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import {
  broadRuleError, broadRuleReason, compareProjectNames, createSuggestion, deriveProjectName, entryMasking, findProject,
  firstFreeSuffix, globLiteralDir, isValidProjectName, nameCandidates, projectRuleFor, projectSummary, repoRule,
  resolveProject, resolvedView, ruleOwner, sameProjectName, selectProject, shadowWarnings,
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
const dir = (d: string): ScopeRule => ({ kind: 'path', dir: d })
const glob = (pattern: string): ScopeRule => ({ kind: 'glob', pattern })
const ANY: ScopeRule = { kind: 'any' }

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
    expect(nameCandidates(dir('/'))).toEqual(['root'])
    expect(nameCandidates(glob('/work/app/**'))).toEqual(['app', 'work/app', 'glob-app'])
    expect(nameCandidates(glob(`${HOME}/**/scratch`))).toEqual(['fixture', 'Users/fixture', 'glob-fixture'])
    expect(nameCandidates(glob('/*/x'))).toEqual(['glob'])
    expect(nameCandidates(glob('**'))).toEqual(['glob'])
    expect(nameCandidates(ANY)).toEqual(['global'])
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
    for (const rule of [dir(`/srv/${long}`), repo(`h/${'b'.repeat(98)}/c`), dir('/x/...'), glob('/[a]/b'), repo('~/x')]) {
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
    expect(deriveProjectName(ANY, ['global'])).toBe('global-2')
    expect(deriveProjectName(dir('/'), ['root'])).toBe('root-2')
  })

  it('a suffix keeps the name within 100 characters and valid', () => {
    const base = 'a'.repeat(100)
    const name = firstFreeSuffix(base, [])
    expect(name).toBe(`${'a'.repeat(98)}-2`)
    expect(name).toMatch(PROJECT_NAME_RE)
    expect(firstFreeSuffix(`${'a'.repeat(97)}/b-c`, [])).toMatch(PROJECT_NAME_RE)
    expect(deriveProjectName(dir(`/s/${base}`), [base, `s/${base}`.slice(0, 100)])).toMatch(PROJECT_NAME_RE)
  })

  it('globLiteralDir', () => {
    expect(globLiteralDir('/work/app/**')).toBe('/work/app')
    expect(globLiteralDir('/work/**/scratch')).toBe('/work')
    expect(globLiteralDir('/work/app')).toBe('/work/app')
    expect(globLiteralDir('/work/{a,b}/x')).toBe('/work')
    expect(globLiteralDir('/**')).toBeNull()
    expect(globLiteralDir('**/x')).toBeNull()
    expect(globLiteralDir('rel/**')).toBe('rel')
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
    const a = proj('api', repo('github.com/acme/api'), dir('/x'))
    const b = proj('web', repo('github.com/acme/web'))
    expect(ruleOwner([a, b], dir('/x'))).toBe(a)
    expect(ruleOwner([a, b], repo('github.com/acme/web'))).toBe(b)
    expect(ruleOwner([a, b], ANY)).toBeNull()
  })
})

describe('resolution', () => {
  const api = proj('api', repo('github.com/acme/api'))
  const web = proj('web', repo('github.com/acme/web'))
  const global = proj('global', ANY)
  const scratch = proj('scratch', dir(`${HOME}/scratch`))
  const tools = proj('tools', glob(`${HOME}/src/api/tools/**`))
  const deep = proj('deep', dir(`${HOME}/src/api/tools/deep`))
  const all = [api, web, global, scratch, tools, deep]

  it('only repository associations select automatically; legacy rules cannot override them or act as a fallback', () => {
    expect(resolveProject(all, ctx(`${HOME}/src/api`, API))).toEqual({ kind: 'project', project: api, rule: repo('github.com/acme/api') })
    expect(resolveProject(all, ctx(`${HOME}/src/api/tools/x`, API))).toMatchObject({ kind: 'project', project: api })
    expect(resolveProject(all, ctx(`${HOME}/src/api/tools/deep/y`, API))).toMatchObject({ kind: 'project', project: api })
    expect(resolveProject(all, ctx(`${HOME}/scratch/z`))).toEqual({ kind: 'none' })
    expect(resolveProject(all, ctx('/tmp'))).toEqual({ kind: 'none' })
    expect(resolveProject([api, web], ctx('/tmp'))).toEqual({ kind: 'none' })
    expect(resolveProject([], ctx('/tmp'))).toEqual({ kind: 'none' })
  })

  it('legacy projects remain available through explicit selection without automatically claiming folders', () => {
    const outer = proj('outer', dir('/w'))
    const inner = proj('inner', dir('/w/x'))
    expect(resolveProject([outer, inner], ctx('/w/x/y'))).toEqual({ kind: 'none' })
    expect(selectProject([outer, inner], ctx('/w/x/y'), { name: 'inner' })).toBe(inner)
    const b = proj('b', glob('/w/*/y'))
    const a = proj('a', glob('/w/x/*'))
    expect(resolveProject([b, a], ctx('/w/x/y'))).toEqual({ kind: 'none' })
    expect(selectProject([b, a], ctx('/w/x/y'), { id: b.id })).toBe(b)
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
    expect(byId.hints).toEqual(['secrets project ls'])
    const byName = caught(() => findProject(all, { name: 'billing' }))
    expect(byName.message).toBe('no project named billing\nprojects: api, deep, global, scratch, tools, web')
    expect(byName.hints).toEqual(['secrets project ls'])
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
    expect(e.message).toBe('no project for ~/src/api/lib\nprojects: scratch (path:~/scratch), web (repo:github.com/acme/web)')
    expect(e.hints).toEqual(['secrets project add api  # scoped to this repo', 'secrets project ls'])
    // The name the hint suggests is the one project_add would derive.
    expect(caught(() => selectProject([proj('api', repo('gitlab.com/x/api'))], ctx(`${HOME}/src/api`, API))).hints[0])
      .toBe('secrets project add acme/api  # scoped to this repo')
  })

  it('selectProject none, outside a repo: project creation binds the folder pending Git initialization', () => {
    const e = caught(() => selectProject([web], ctx(`${HOME}/me/scratch`)))
    expect(e.message).toBe('no project for ~/me/scratch\nprojects: web (repo:github.com/acme/web)')
    expect(e.hints).toEqual(['secrets project add scratch  # links when Git is initialized here', 'secrets project ls'])
    expect(caught(() => selectProject([], ctx('/srv/my dir'))).hints).toEqual([
      'secrets project add my-dir  # links when Git is initialized here',
      'secrets project ls',
    ])
    expect(caught(() => selectProject([], ctx('/srv/x'))).message).toBe('no project for /srv/x\nprojects: (none)')
  })

  it('a pending project gives initialization and explicit access hints without suggesting a duplicate', () => {
    const pending = proj('scratch', projectRuleFor(ctx(`${HOME}/scratch`)))
    const e = caught(() => selectProject([pending], ctx(`${HOME}/scratch`)))
    expect(e.code).toBe('no_project')
    expect(e.message).toContain('initialize Git here to connect scratch')
    expect(e.hints).toEqual(['git init  # connects scratch', 'secrets ls --project scratch'])
    expect(selectProject([pending], ctx(`${HOME}/scratch`), { name: 'scratch' })).toBe(pending)
  })

  it('selectProject ambiguous: the tied projects with their matching rules, and the two hints', () => {
    const b = proj('b', repo(API.identity))
    const a = proj('a', repo(`dir:${API.commonDir}`))
    const e = caught(() => selectProject([b, a], ctx('/w/x/y', API)))
    expect(e.code).toBe('ambiguous')
    expect(exitCodeFor(e.code)).toBe(1)
    expect(e.message).toBe(`/w/x/y matches several projects equally:\n  a  repo:dir:${API.commonDir}\n  b  repo:${API.identity}`)
    expect(e.hints).toEqual(['secrets ls --project a', 'secrets ls --project b'])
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
  const global = proj('global', ANY)

  it('no match in a repo → the repo project', () => {
    expect(createSuggestion([], ctx(`${HOME}/src/api/lib`, API))).toEqual({ name: 'api', scope: repo('github.com/acme/api') })
  })

  it('a legacy catch-all does not prevent repository creation or appear as the selected project', () => {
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

  it('an associated repository prevents duplicate creation, while legacy folder associations do not', () => {
    expect(createSuggestion([global, proj('api', repo('github.com/acme/api'))], ctx(`${HOME}/src/api`, API))).toBeNull()
    expect(createSuggestion([global, proj('src', dir(`${HOME}/src`))], ctx(`${HOME}/src/api`, API)))
      .toEqual({ name: 'api', scope: repo(API.identity) })
    expect(createSuggestion([global, proj('g', glob(`${HOME}/src/*`))], ctx(`${HOME}/src/api`, API)))
      .toEqual({ name: 'api', scope: repo(API.identity) })
  })

  it('outside a repo → null; ambiguous → null', () => {
    expect(createSuggestion([], ctx(`${HOME}/scratch`))).toBeNull()
    expect(createSuggestion([global], ctx(`${HOME}/scratch`))).toBeNull()
    expect(createSuggestion([proj('a', repo(API.identity)), proj('b', repo(`dir:${API.commonDir}`))], ctx(`${HOME}/src/api`, API))).toBeNull()
  })
})

describe('broad rules (§5.4)', () => {
  it('broadRuleReason: /, home, an ancestor of home, and globs matching / or home', () => {
    expect(broadRuleReason(dir('/'), HOME)).toBe('/')
    expect(broadRuleReason(dir(HOME), HOME)).toBe('~')
    expect(broadRuleReason(dir(HOME), `${HOME}/`)).toBe('~')
    expect(broadRuleReason(dir('/Users'), HOME)).toBe('/Users')
    expect(broadRuleReason(glob('/**'), HOME)).toBe('/')
    expect(broadRuleReason(glob('**'), HOME)).toBe('/')
    expect(broadRuleReason(glob('/Users/*'), HOME)).toBe('~')
    expect(broadRuleReason(glob('/Users'), HOME)).toBe('/Users')
    expect(broadRuleReason(glob(`${HOME}`), HOME)).toBe('~')
  })

  it('broadRuleReason: null for a normal path or glob, a sibling of home, repo and any', () => {
    expect(broadRuleReason(dir(`${HOME}/src`), HOME)).toBeNull()
    expect(broadRuleReason(dir('/Users/other'), HOME)).toBeNull()
    expect(broadRuleReason(dir('/Users/fix'), HOME)).toBeNull()
    expect(broadRuleReason(glob(`${HOME}/src/**`), HOME)).toBeNull()
    expect(broadRuleReason(glob('/work/**'), HOME)).toBeNull()
    expect(broadRuleReason(repo('github.com/acme/api'), HOME)).toBeNull()
    expect(broadRuleReason(ANY, HOME)).toBeNull()
    expect(broadRuleReason(glob('[unclosed'), HOME)).toBeNull()
  })

  it('broadRuleError: the pinned invalid_scope message and hint', () => {
    const e = broadRuleError(dir(HOME), 'api', HOME)!
    expect(e.code).toBe('invalid_scope')
    expect(exitCodeFor(e.code)).toBe(2)
    expect(e.message).toBe('path:~ is too broad: every repository under ~ would load api instead of its own project (path: and glob: rules beat repo: rules)')
    expect(e.hints).toEqual(['secrets scope add any --project api  # a catch-all: used only where no other project matches'])
    expect(broadRuleError(glob('/**'), 'my tools', HOME)!.message)
      .toBe('glob:/** is too broad: every repository under / would load my tools instead of its own project (path: and glob: rules beat repo: rules)')
    expect(broadRuleError(glob('/**'), 'my tools', HOME)!.hints[0]).toBe("secrets scope add any --project 'my tools'  # a catch-all: used only where no other project matches")
    expect(broadRuleError(dir(`${HOME}/src`), 'api', HOME)).toBeNull()
  })

  it('retired folder rules no longer claim to shadow repository projects', () => {
    const api = proj('api', repo(API.identity))
    const target = proj('tools', dir('/opt/tools'))
    for (const rule of [dir(`${HOME}/src/api`), glob(`${HOME}/src/**`), repo(API.identity), ANY]) {
      expect(shadowWarnings([api, target], rule, target, ctx(`${HOME}/src/api/lib`, API))).toEqual([])
    }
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

  it('entryMasking from the ciphertext length: too_short under 8 bytes, masked from 8; legacy tags are ignored', () => {
    expect(entryMasking(entry('prod', 'A', 3, 'file'))).toBe('too_short')
    expect(entryMasking(entry('prod', 'A', 0))).toBe('too_short')
    expect(entryMasking(entry('prod', 'A', 7))).toBe('too_short')
    expect(entryMasking(entry('prod', 'A', 8))).toBe('masked')
    expect(entryMasking({ kind: 'value', value: { nonce: 'AAAA', ct: 'AAAA', updated_at: ISO } })).toBe('too_short')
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
    s.scopes.push(ANY)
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
