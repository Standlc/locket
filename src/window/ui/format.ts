/** Display helpers for the window UI. Pure: the clock is a parameter. */
import type { GrantView, TokenView } from '../../protocol.js'
import type { ScopeRule } from '../../types.js'

/** The string form of a rule, as the CLI prints it (`path:/abs`, `glob:…`, `repo:github.com/acme/api`, `any`). */
export function ruleText(r: ScopeRule): string {
  switch (r.kind) {
    case 'path': return `path:${r.dir}`
    case 'glob': return `glob:${r.pattern}`
    case 'repo': return `repo:${r.identity}`
    case 'any': return 'any'
  }
}

/** Show local repository folders without internal identity prefixes or the Git metadata suffix. */
export function repositoryLabel(identity: string): string {
  return identity.startsWith('dir:') ? identity.slice(4).replace(/\/\.git$/, '') : identity
}

/** Repository details for project navigation; legacy projects remain viewable without scope controls. */
export function scopeSummary(scopes: readonly ScopeRule[]): string {
  const repositories = scopes.filter((scope): scope is Extract<ScopeRule, { kind: 'repo' }> => scope.kind === 'repo')
  const first = repositories[0]
  if (first === undefined) return 'Repository not linked'
  const label = repositoryLabel(first.identity)
  return repositories.length > 1 ? `${label} +${repositories.length - 1}` : label
}

export function sameRule(a: ScopeRule, b: ScopeRule): boolean {
  return ruleText(a) === ruleText(b)
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function two(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** `HH:MM` today, else `MMM D HH:MM` (as the CLI prints times). */
export function when(ms: number, now: number): string {
  const d = new Date(ms)
  const t = new Date(now)
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`
  const sameDay = d.getFullYear() === t.getFullYear() && d.getMonth() === t.getMonth() && d.getDate() === t.getDate()
  return sameDay ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`
}

export function grantExpiry(g: GrantView, now: number): string {
  return g.until === 'lock' ? `until the screen locks (at most ${when(g.expires_at, now)})` : `until ${when(g.expires_at, now)}`
}

export function tokenExpiry(t: TokenView, now: number): string {
  if (t.until === 'session' || t.expires_at === null) return `until ${t.root.name} (${t.root.pid}) exits`
  return `until ${when(t.expires_at, now)}`
}

export function namesText(names: 'all' | readonly string[]): string {
  return names === 'all' ? 'every secret' : names.join(', ')
}
