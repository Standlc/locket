import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { bestMatch, displayPath, formatScopeRule, matchesScope, scopeRuleEquals } from '../src/scopes.js'
import { scopeRuleSchema } from '../src/schemas.js'
import type { RepoIdentity, ScopeRule } from '../src/types.js'

const HOME = '/Users/fixture'
let originalHome: string | undefined
beforeEach(() => { originalHome = process.env.HOME; process.env.HOME = HOME })
afterEach(() => { if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome })
const repo: RepoIdentity = { identity: 'github.com/acme/app', root: `${HOME}/app`, commonDir: `${HOME}/app/.git` }
const remote: ScopeRule = { kind: 'repo', identity: repo.identity }
const local: ScopeRule = { kind: 'repo', identity: `dir:${repo.commonDir}` }

describe('repository scopes', () => {
  it('accepts only repository identities', () => {
    expect(scopeRuleSchema.safeParse(remote).success).toBe(true)
    expect(scopeRuleSchema.safeParse(local).success).toBe(true)
    for (const rule of [{kind:'path', dir:'/work/app'}, {kind:'glob', pattern:'/work/**'}, {kind:'any'}, {kind:'repo', identity:''}]) {
      expect(scopeRuleSchema.safeParse(rule).success).toBe(false)
    }
  })

  it('matches origin identity across checkouts and worktrees', () => {
    expect(matchesScope(remote, {cwd:'/other/checkout', repo:{...repo, root:'/other/checkout', commonDir:'/other/checkout/.git'}})).toBe(true)
    expect(matchesScope(remote, {cwd:'/worktree', repo:{...repo, root:'/worktree'}})).toBe(true)
    expect(matchesScope(remote, {cwd:repo.root, repo:{...repo, identity:'github.com/acme/other'}})).toBe(false)
  })

  it('keeps a local association after an origin is added and across worktrees', () => {
    expect(matchesScope(local, {cwd:repo.root, repo:{...repo, identity:local.identity}})).toBe(true)
    expect(matchesScope(local, {cwd:'/worktree', repo:{...repo, root:'/worktree'}})).toBe(true)
    expect(matchesScope(local, {cwd:'/other', repo:{...repo, commonDir:'/other/.git'}})).toBe(false)
  })

  it('does not select a project until Git is initialized', () => {
    expect(matchesScope(local, {cwd:repo.root, repo:null})).toBe(false)
    expect(bestMatch([remote], {cwd:repo.root, repo:null})).toBeNull()
    expect(bestMatch([remote], {cwd:repo.root, repo})).toBe(remote)
    expect(bestMatch([], {cwd:repo.root, repo})).toBeNull()
  })

  it('compares exact identities and formats local paths for display', () => {
    expect(scopeRuleEquals(remote, {...remote})).toBe(true)
    expect(scopeRuleEquals(remote, local)).toBe(false)
    expect(formatScopeRule(remote)).toBe('repo:github.com/acme/app')
    expect(formatScopeRule(local)).toBe(`repo:dir:${HOME}/app/.git`)
    expect(formatScopeRule(local, {tilde:true})).toBe('repo:dir:~/app/.git')
    expect(displayPath(HOME)).toBe('~')
    expect(displayPath(`${HOME}/app`)).toBe('~/app')
    expect(displayPath(`${HOME}-other/app`)).toBe(`${HOME}-other/app`)
    process.env.HOME = '/'
    expect(displayPath('/work/app')).toBe('/work/app')
  })
})
