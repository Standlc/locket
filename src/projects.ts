/**
 * Projects: names, repository associations, auto-creation suggestions, legacy scope helpers and summaries.
 * Owner: core. Pure: no clock and no filesystem; displayPath reads `os.homedir()` at call time so tests can set HOME.
 * Error texts and hints are pinned here because the CLI prints them verbatim.
 */
import path from 'node:path'
import picomatch from 'picomatch'
import type { Entry, Project, ProjectRef, RepoIdentity, ScopeRule } from './types.js'
import { MIN_MASK_BYTES, PROJECT_NAME_RE, SecretsError } from './types.js'
import type { CreateSuggestion, EntrySummary, ProjectSummary, Resolved } from './protocol.js'
import type { ScopeContext } from './scopes.js'
import { bestMatch, displayPath, formatScopeRule, matchesScope, scopeRuleEquals, specificity } from './scopes.js'
import { effectiveDefaultEnvironment, shellJoin } from './resolve.js'
import { plaintextLength } from './crypto/index.js'

/** What resolution and naming need of a project (a Project, a ProjectSummary, a migration plan's project). */
export interface ProjectLike { id: string; name: string; scopes: ScopeRule[] }

export type ProjectResolution<P> =
  | { kind: 'project'; project: P; rule: ScopeRule }
  | { kind: 'none' }
  | { kind: 'ambiguous'; projects: P[] }

const MAX_NAME_CHARS = 100

/** PROJECT_NAME_RE: 1-100 characters, `/`-separated segments of [A-Za-z0-9_.-] not starting with `.` or `-`. */
export function isValidProjectName(name: string): boolean {
  return typeof name === 'string' && PROJECT_NAME_RE.test(name)
}

/** Project names are unique compared case-insensitively (they are ASCII by PROJECT_NAME_RE). */
export function sameProjectName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}

/** Display order of projects: by name, case-insensitively, then by the exact name. Extra export. */
export function compareProjectNames(a: string, b: string): number {
  const la = a.toLowerCase()
  const lb = b.toLowerCase()
  if (la !== lb) return la < lb ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

function byProjectName<P extends { name: string }>(a: P, b: P): number {
  return compareProjectNames(a.name, b.name)
}

// ---------------------------------------------------------------------------
// Names (§5.1)

/**
 * ARCHITECTURE §5.1 sanitizing: characters outside `[A-Za-z0-9_.-/]` → `-`, runs of `-` collapsed, leading `.`/`-` of
 * each segment removed, empty segments dropped, cut to 100 characters; empty → `project`. The result always matches
 * PROJECT_NAME_RE.
 */
function sanitizeName(raw: string): string {
  const s = raw
    .replace(/[^A-Za-z0-9_.\-/]/g, '-')
    .replace(/-+/g, '-')
    .split('/')
    .map(seg => seg.replace(/^[.-]+/, ''))
    .filter(seg => seg.length > 0)
    .join('/')
    .slice(0, MAX_NAME_CHARS)
    .replace(/\/+$/, '')
  return s.length === 0 ? 'project' : s
}

/** Glob metacharacters (picomatch, extglobs included): a path segment holding none of them is literal. */
const GLOB_META_RE = /[*?[\]{}()!\\]/

/**
 * The leading wildcard-free directory of a glob pattern (`/work/app/**` → `/work/app`, `/work/**\/scratch` → `/work`),
 * or null when its first segment already has a wildcard (or it is `/` alone). Relative patterns give a relative
 * directory. Extra export (the migration maps it to a repository, §4.1 M8).
 */
export function globLiteralDir(pattern: string): string | null {
  const absolute = pattern.startsWith('/')
  const segs = pattern.split('/').slice(absolute ? 1 : 0)
  const literal: string[] = []
  for (const seg of segs) {
    if (seg === '' || GLOB_META_RE.test(seg)) break
    literal.push(seg)
  }
  if (literal.length === 0) return null
  return (absolute ? '/' : '') + literal.join('/')
}

/** basename of a directory and of its parent ('' when there is none). */
function lastTwo(dir: string): { base: string; parent: string } {
  const clean = dir.length > 1 ? dir.replace(/\/+$/, '') : dir
  const base = path.posix.basename(clean)
  const parentDir = path.posix.dirname(clean)
  const parent = parentDir === clean ? '' : path.posix.basename(parentDir)
  return { base, parent }
}

function dedupeNames(names: string[]): string[] {
  const out: string[] = []
  for (const n of names) if (!out.some(o => sameProjectName(o, n))) out.push(n)
  return out
}

/**
 * ARCHITECTURE §5.1, most preferred first, each sanitized, duplicates (case-insensitive) removed:
 * `repo:host/a/b/c` → `c`, `b/c`, `host/a/b/c`; `repo:dir:<commonDir>` → the repository directory's name (the directory
 * holding `.git`, or commonDir minus `.git`), then `<parent>/<name>`; `path:<dir>` → `basename` (`root` for `/`), then
 * `<parent>/<basename>`; `glob:<pattern>` → the basename of its leading wildcard-free directory (`glob` when none), then
 * `<parent>/<basename>` and `glob-<basename>`; `any` → `global`.
 */
export function nameCandidates(rule: ScopeRule): string[] {
  const raw: string[] = []
  switch (rule.kind) {
    case 'repo': {
      if (rule.identity.startsWith('dir:')) {
        const common = rule.identity.slice('dir:'.length)
        const repoDir = common.endsWith('/.git') ? common.slice(0, -'/.git'.length) : common.replace(/\.git$/i, '')
        const { base, parent } = lastTwo(repoDir.length === 0 ? '/' : repoDir)
        raw.push(base)
        if (parent !== '') raw.push(`${parent}/${base}`)
      } else {
        const segs = rule.identity.split('/').filter(s => s.length > 0)
        const c = segs[segs.length - 1] ?? rule.identity
        raw.push(c)
        if (segs.length >= 2) raw.push(`${segs[segs.length - 2]}/${c}`)
        raw.push(rule.identity)
      }
      break
    }
    case 'path': {
      if (rule.dir === '/' || rule.dir.replace(/\/+$/, '') === '') { raw.push('root'); break }
      const { base, parent } = lastTwo(rule.dir)
      raw.push(base)
      if (parent !== '') raw.push(`${parent}/${base}`)
      break
    }
    case 'glob': {
      const dir = globLiteralDir(rule.pattern)
      const { base, parent } = dir === null ? { base: '', parent: '' } : lastTwo(dir)
      if (base === '') { raw.push('glob'); break }
      raw.push(base)
      if (parent !== '') raw.push(`${parent}/${base}`)
      raw.push(`glob-${base}`)
      break
    }
    case 'any':
      raw.push('global')
      break
  }
  return dedupeNames(raw.map(sanitizeName))
}

/** `${base}-${k}`, the base cut so the result stays within 100 characters and valid. */
function suffixed(base: string, k: number): string {
  const suffix = `-${k}`
  const cut = base.slice(0, MAX_NAME_CHARS - suffix.length).replace(/\/+$/, '')
  return `${cut.length === 0 ? 'project' : cut}${suffix}`
}

/**
 * The lowest free `${last}-k` (k = 2, 3, …) against `taken` (case-insensitive). Extra export (the migration's name
 * collisions, §4.1 M2).
 */
export function firstFreeSuffix(last: string, taken: readonly string[]): string {
  for (let k = 2; ; k++) {
    const name = suffixed(last, k)
    if (!taken.some(t => sameProjectName(t, name))) return name
  }
}

/** The first candidate not in `taken` (case-insensitive); else the last candidate plus `-2`, `-3`, … */
export function deriveProjectName(rule: ScopeRule, taken: readonly string[]): string {
  const candidates = nameCandidates(rule)
  for (const c of candidates) if (!taken.some(t => sameProjectName(t, c))) return c
  return firstFreeSuffix(candidates[candidates.length - 1] ?? 'project', taken)
}

/** `{kind: 'repo', identity: repo.identity}`: every worktree of the repository (a remote-less repo has a `dir:` identity). */
export function repoRule(repo: RepoIdentity): ScopeRule {
  return { kind: 'repo', identity: repo.identity }
}

/** Bind to this repository, or its future shared Git directory when the selected folder is not a repo yet. */
export function projectRuleFor(ctx: ScopeContext): ScopeRule {
  if (ctx.repo !== null) return repoRule(ctx.repo)
  return { kind: 'repo', identity: `dir:${path.join(ctx.cwd, '.git')}` }
}

/** The project that owns `rule` (a rule belongs to at most one project), or null. */
export function ruleOwner<P extends ProjectLike>(projects: readonly P[], rule: ScopeRule): P | null {
  return projects.find(p => p.scopes.some(r => scopeRuleEquals(r, rule))) ?? null
}

// ---------------------------------------------------------------------------
// Resolution (§5.2)

function projectNames(projects: readonly ProjectLike[]): string {
  if (projects.length === 0) return '(none)'
  return [...projects].sort(byProjectName).map(p => p.name).join(', ')
}

/**
 * `{id}` → that project, else `not_found` `no project with id ID`; `{name}` → the exact name, else the
 * case-insensitive match, else `not_found` `no project named NAME\nprojects: a, b`. Hint `secrets project ls`.
 */
export function findProject<P extends ProjectLike>(projects: readonly P[], ref: ProjectRef): P {
  if ('id' in ref && typeof ref.id === 'string') {
    const byId = projects.find(p => p.id === ref.id)
    if (byId !== undefined) return byId
    throw new SecretsError('not_found', `no project with id ${ref.id}`, ['secrets project ls'])
  }
  const name = (ref as { name: string }).name
  const exact = projects.find(p => p.name === name)
  if (exact !== undefined) return exact
  const folded = projects.find(p => sameProjectName(p.name, name))
  if (folded !== undefined) return folded
  throw new SecretsError('not_found', `no project named ${name}\nprojects: ${projectNames(projects)}`, ['secrets project ls'])
}

/**
 * For each project, its best matching rule (scopes.ts bestMatch) and that rule's specificity. None matches → `none`;
 * otherwise the highest specificity; several projects at that value → `ambiguous` (sorted by name).
 */
export function resolveProject<P extends ProjectLike>(projects: readonly P[], ctx: ScopeContext): ProjectResolution<P> {
  let top = -1
  let winners: { project: P; rule: ScopeRule }[] = []
  for (const project of projects) {
    const rule = bestMatch(project.scopes, ctx)
    if (rule === null) continue
    const spec = specificity(rule)
    if (spec > top) { top = spec; winners = [{ project, rule }] }
    else if (spec === top) winners.push({ project, rule })
  }
  const first = winners[0]
  if (first === undefined) return { kind: 'none' }
  if (winners.length === 1) return { kind: 'project', project: first.project, rule: first.rule }
  return { kind: 'ambiguous', projects: winners.map(w => w.project).sort(byProjectName) }
}

function scopesText(p: ProjectLike): string {
  return p.scopes.map(r => formatScopeRule(r, { tilde: true })).join(', ')
}

/**
 * The project a request acts on (ARCHITECTURE §5.2): `ref` → findProject; else cwd resolves it.
 * `none` → `no_project` with a project-add hint. Outside Git, a project links to its selected folder once Git
 * is initialized there; an existing pending binding gets initialization and explicit-selection hints instead.
 * `ambiguous` → `ambiguous` with explicit project-selection hints. DIR is displayPath(cwd).
 */
export function selectProject<P extends ProjectLike>(projects: readonly P[], ctx: ScopeContext, ref?: ProjectRef): P {
  if (ref !== undefined) return findProject(projects, ref)
  const r = resolveProject(projects, ctx)
  if (r.kind === 'project') return r.project
  const dir = displayPath(ctx.cwd)
  if (r.kind === 'ambiguous') {
    const lines = r.projects.map(p => `  ${p.name}  ${formatScopeRule(bestMatch(p.scopes, ctx) ?? p.scopes[0]!, { tilde: true })}`)
    const hints = r.projects.map(p => `secrets ls --project ${shellJoin([p.name])}`)
    throw new SecretsError('ambiguous', `${dir} matches several projects equally:\n${lines.join('\n')}`, hints)
  }
  const listed = projects.length === 0
    ? '(none)'
    : [...projects].sort(byProjectName).map(p => `${p.name} (${scopesText(p)})`).join(', ')
  const message = `no project for ${dir}\nprojects: ${listed}`
  const names = projects.map(p => p.name)
  if (ctx.repo !== null) {
    const name = deriveProjectName(repoRule(ctx.repo), names)
    throw new SecretsError('no_project', message, [`secrets project add ${shellJoin([name])}  # scoped to this repo`, 'secrets project ls'])
  }
  const rule = projectRuleFor(ctx)
  const pending = ruleOwner(projects, rule)
  if (pending !== null) {
    throw new SecretsError('no_project', `${message}\ninitialize Git here to connect ${pending.name}`, [
      `git init  # connects ${pending.name}`,
      `secrets ls --project ${shellJoin([pending.name])}`,
    ])
  }
  const name = deriveProjectName(rule, names)
  throw new SecretsError('no_project', message, [
    `secrets project add ${shellJoin([name])}  # links when Git is initialized here`,
    'secrets project ls',
  ])
}

// ---------------------------------------------------------------------------
// Auto-creation (§5.3)

/**
 * The `create` of `Resolved`: the repo's project `{name: deriveProjectName(repoRule(repo), names), scope:
 * repoRule(repo)}` exactly when the caller is in a Git repository with no associated project. A pending project
 * outside Git is never automatically selected or created; explicit project creation can pre-bind its folder.
 */
export function createSuggestion(projects: readonly ProjectLike[], ctx: ScopeContext): CreateSuggestion | null {
  if (ctx.repo === null) return null
  const r = resolveProject(projects, ctx)
  if (r.kind !== 'none') return null
  const scope = repoRule(ctx.repo)
  return { name: deriveProjectName(scope, projects.map(p => p.name)), scope }
}

/** How ctx resolves, for `list` and `describe_dir` (protocol Resolved), with `create` from createSuggestion. */
export function resolvedView(projects: readonly ProjectLike[], ctx: ScopeContext): Resolved {
  const r = resolveProject(projects, ctx)
  switch (r.kind) {
    case 'project': return { kind: 'project', projectId: r.project.id, rule: r.rule, create: createSuggestion(projects, ctx) }
    case 'none': return { kind: 'none', create: createSuggestion(projects, ctx) }
    case 'ambiguous': return { kind: 'ambiguous', projectIds: r.projects.map(p => p.id) }
  }
}

// ---------------------------------------------------------------------------
// Broad rules and shadowing (§5.4)

function stripSlash(p: string): string {
  const s = p.replace(/\/+$/, '')
  return s.length === 0 ? '/' : s
}

/**
 * Non-null when `rule` would make every repository under the root or the home directory load one project: `path:/`,
 * `path:<home>`, a `path:` that is an ancestor of home, or a `glob:` that matches `/`, home or an ancestor of home
 * (picomatch with `dot`, as resolution matches). The value is DIR of the pinned `invalid_scope` message (see
 * broadRuleError): the broadest directory the rule covers, `~` for home. Pure: `home` is a parameter.
 */
export function broadRuleReason(rule: ScopeRule, home: string): string | null {
  const h = stripSlash(home)
  const show = (dir: string): string => (dir === h && h !== '/' ? '~' : dir)
  if (rule.kind === 'path') {
    const dir = stripSlash(rule.dir)
    if (dir === '/' || dir === h || h.startsWith(dir + '/')) return show(dir)
    return null
  }
  if (rule.kind === 'glob') {
    let isMatch: (s: string) => boolean
    try {
      isMatch = picomatch(rule.pattern, { dot: true })
    } catch {
      return null   // a pattern picomatch refuses never matches
    }
    // `/`, then each ancestor of home down to home itself: the first match is the broadest directory covered.
    const prefixes = ['/']
    if (h !== '/') {
      const segs = h.split('/').filter(s => s.length > 0)
      for (let i = 1; i <= segs.length; i++) prefixes.push('/' + segs.slice(0, i).join('/'))
    }
    for (const p of prefixes) if (isMatch(p)) return show(p)
    return null
  }
  return null
}

/**
 * The pinned refusal of a broad rule (ARCHITECTURE §5.4), or null when `rule` is not broad: `invalid_scope` `RULE is too
 * broad: every repository under DIR would load PROJECT instead of its own project (path: and glob: rules beat repo:
 * rules)`, hint `secrets scope add any --project PROJECT  # a catch-all: used only where no other project matches`.
 * Extra export, for project_add, scope_add and create.project.
 */
export function broadRuleError(rule: ScopeRule, projectName: string, home: string): SecretsError | null {
  const dir = broadRuleReason(rule, home)
  if (dir === null) return null
  return new SecretsError(
    'invalid_scope',
    `${formatScopeRule(rule, { tilde: true })} is too broad: every repository under ${dir} would load ${projectName} instead of its own project (path: and glob: rules beat repo: rules)`,
    [`secrets scope add any --project ${shellJoin([projectName])}  # a catch-all: used only where no other project matches`],
  )
}

/** Legacy call-site compatibility: repository-only resolution has no path/glob shadowing. */
export function shadowWarnings(_projects: readonly ProjectLike[], _rule: ScopeRule, _target: ProjectLike, _ctx: ScopeContext): string[] {
  return []
}

// ---------------------------------------------------------------------------
// Summaries

/**
 * What `secrets run` does with an entry, from its ciphertext length only (never by decrypting):
 * 'too_short' for a value under MIN_MASK_BYTES (or a malformed ciphertext, which cannot be masked either);
 * else 'masked'.
 */
export function entryMasking(entry: Pick<Entry, 'kind' | 'value'>): EntrySummary['masking'] {
  const n = plaintextLength(entry.value)
  return n === null || n < MIN_MASK_BYTES ? 'too_short' : 'masked'
}

/** Metadata of one project for `list` and `project` responses: entries sorted by environment (project order), then name. */
export function projectSummary(project: Project, ctx: ScopeContext): ProjectSummary {
  const order = new Map(project.environments.map((e, i) => [e.name, i]))
  const rank = (env: string): number => order.get(env) ?? Number.MAX_SAFE_INTEGER
  const entries: EntrySummary[] = [...project.entries]
    .sort((a, b) => rank(a.env) - rank(b.env) || (a.env < b.env ? -1 : a.env > b.env ? 1 : 0) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(e => {
      const s: EntrySummary = {
        id: e.id, env: e.env, name: e.name, kind: 'value', created_at: e.created_at, updated_at: e.value.updated_at,
        masking: entryMasking(e),
      }
      if (e.notes !== undefined) s.notes = e.notes
      return s
    })
  return {
    id: project.id,
    name: project.name,
    scopes: project.scopes.map(r => ({ ...r })),
    environments: project.environments.map(e => ({ ...e })),
    default_env: effectiveDefaultEnvironment(project),
    entries,
    created_at: project.created_at,
    matchesCaller: project.scopes.some(r => matchesScope(r, ctx)),
  }
}
