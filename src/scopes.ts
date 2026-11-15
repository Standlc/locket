/**
 * Scope rules: legacy parsing/formatting, repository matching and display helpers. Owner: core.
 * Pure: no filesystem access. Callers supply real paths for the directory and repository context;
 * projects.ts projectRuleFor chooses the repository association for new projects.
 */
import os from 'node:os'
import path from 'node:path'
import type { RepoIdentity, ScopeRule } from './types.js'
import { SecretsError } from './types.js'

export interface ScopeContext { cwd: string; repo: RepoIdentity | null }

const SCOPE_HINTS = [
  'secrets scope add path:/abs/dir NAME',
  'secrets scope add glob:~/me/** NAME',
  'secrets scope add repo:github.com/org/repo NAME',
  'secrets scope add any NAME',
]

/** os.homedir() without a trailing slash (unless it is "/"). Read at call time so tests can set HOME. */
function home(): string {
  const h = os.homedir()
  return h.length > 1 && h.endsWith('/') ? h.replace(/\/+$/, '') : h
}

/** Expand a leading `~` ("~" alone or "~/…") to the home directory. "~user" forms are left alone. */
function expandTilde(p: string): string {
  if (p === '~') return home()
  if (p.startsWith('~/')) return path.join(home(), p.slice(2))
  return p
}

/** Strip trailing slashes but keep "/" itself. */
function stripTrailingSlash(p: string): string {
  let out = p
  while (out.length > 1 && out.endsWith('/')) out = out.slice(0, -1)
  return out
}

function invalidScope(s: string): SecretsError {
  return new SecretsError(
    'invalid_scope',
    `invalid scope rule: ${s}\nforms: path:/abs/dir, glob:/pattern/**, repo:host/org/repo, any`,
    SCOPE_HINTS,
  )
}

/**
 * "path:/abs" | "glob:pattern" | "repo:identity" | "any". path: expand a leading `~` to os.homedir(),
 * path.resolve, strip a trailing slash (keep "/"). glob: expand `~` only. repo: identity verbatim (non-empty).
 * Anything else → SecretsError('invalid_scope', ..., ['secrets scope add path:/abs/dir NAME', ...]).
 */
export function parseScopeRule(s: string): ScopeRule {
  if (typeof s !== 'string') throw invalidScope(String(s))
  if (s === 'any') return { kind: 'any' }
  if (s.startsWith('path:')) {
    const raw = s.slice('path:'.length)
    if (raw.length === 0) throw invalidScope(s)
    return { kind: 'path', dir: stripTrailingSlash(path.resolve(expandTilde(raw))) }
  }
  if (s.startsWith('glob:')) {
    const raw = s.slice('glob:'.length)
    if (raw.length === 0) throw invalidScope(s)
    return { kind: 'glob', pattern: expandTilde(raw) }
  }
  if (s.startsWith('repo:')) {
    const identity = s.slice('repo:'.length)
    if (identity.length === 0) throw invalidScope(s)
    return { kind: 'repo', identity }
  }
  throw invalidScope(s)
}

/** Canonical/absolute by default (storage, equality). `tilde: true` replaces a leading home dir with `~` (display, hints). */
export function formatScopeRule(r: ScopeRule, opts?: { tilde?: boolean }): string {
  const tilde = opts?.tilde === true
  switch (r.kind) {
    case 'path': return `path:${tilde ? displayPath(r.dir) : r.dir}`
    case 'glob': return `glob:${tilde ? displayPath(r.pattern) : r.pattern}`
    case 'repo': return `repo:${r.identity}`
    case 'any': return 'any'
  }
}

export function scopeRuleEquals(a: ScopeRule, b: ScopeRule): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'path': return a.dir === (b as Extract<ScopeRule, { kind: 'path' }>).dir
    case 'glob': return a.pattern === (b as Extract<ScopeRule, { kind: 'glob' }>).pattern
    case 'repo': return a.identity === (b as Extract<ScopeRule, { kind: 'repo' }>).identity
    case 'any': return true
  }
}

/**
 * Automatic selection uses repositories only: current identity, or the shared Git directory recorded before
 * an origin remote existed. Legacy path/glob/any rules remain readable but never automatically select a project.
 */
export function matchesScope(rule: ScopeRule, ctx: ScopeContext): boolean {
  return rule.kind === 'repo' && ctx.repo !== null
    && (ctx.repo.identity === rule.identity || `dir:${ctx.repo.commonDir}` === rule.identity)
}

/** Higher wins. path: 3_000_000 + dir.length; glob: 2_000_000 + pattern.length; repo: 1_000_000; any: 0. */
export function specificity(rule: ScopeRule): number {
  switch (rule.kind) {
    case 'path': return 3_000_000 + rule.dir.length
    case 'glob': return 2_000_000 + rule.pattern.length
    case 'repo': return 1_000_000
    case 'any': return 0
  }
}

/** The matching rule with the highest specificity, or null. */
export function bestMatch(rules: ScopeRule[], ctx: ScopeContext): ScopeRule | null {
  let best: ScopeRule | null = null
  let bestSpec = -1
  for (const rule of rules) {
    if (!matchesScope(rule, ctx)) continue
    const spec = specificity(rule)
    if (spec > bestSpec) { best = rule; bestSpec = spec }
  }
  return best
}

/** True when ctx is inside a repository that has an origin remote (identity not of the `dir:` form). */
export function hasRemoteRepo(ctx: ScopeContext): boolean {
  return ctx.repo !== null && !ctx.repo.identity.startsWith('dir:')
}

/** "this repo (github.com/cleavr/app)" | "this directory (~/me/scratch)" | "paths matching ~/me/**" | "anywhere". */
export function describeWhere(rule: ScopeRule): string {
  switch (rule.kind) {
    case 'repo': return `this repo (${rule.identity})`
    case 'path': return `this directory (${displayPath(rule.dir)})`
    case 'glob': return `paths matching ${displayPath(rule.pattern)}`
    case 'any': return 'anywhere'
  }
}

/** Replace a leading os.homedir() with "~". */
export function displayPath(p: string): string {
  const h = home()
  if (h === '/' || h.length === 0) return p
  if (p === h) return '~'
  if (p.startsWith(h + '/')) return '~' + p.slice(h.length)
  return p
}
