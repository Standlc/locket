/** Repository matching and display helpers. Pure apart from displayPath's home directory lookup. */
import os from 'node:os'
import type { RepoIdentity, ScopeRule } from './types.js'

export interface ScopeContext { cwd: string; repo: RepoIdentity | null }

export function formatScopeRule(rule: ScopeRule, opts?: { tilde?: boolean }): string {
  const identity = opts?.tilde && rule.identity.startsWith('dir:')
    ? `dir:${displayPath(rule.identity.slice(4))}` : rule.identity
  return `repo:${identity}`
}

export function scopeRuleEquals(a: ScopeRule, b: ScopeRule): boolean {
  return a.identity === b.identity
}

/** Match origin identity or the shared Git directory recorded before an origin existed. */
export function matchesScope(rule: ScopeRule, ctx: ScopeContext): boolean {
  return ctx.repo !== null && (ctx.repo.identity === rule.identity || `dir:${ctx.repo.commonDir}` === rule.identity)
}

export function bestMatch(rules: readonly ScopeRule[], ctx: ScopeContext): ScopeRule | null {
  return rules.find(rule => matchesScope(rule, ctx)) ?? null
}

/** Replace a leading home directory with `~`. */
export function displayPath(p: string): string {
  const home = os.homedir().replace(/\/+$/, '')
  if (!home) return p
  if (p === home) return '~'
  return p.startsWith(home + '/') ? '~' + p.slice(home.length) : p
}
