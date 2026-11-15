import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import path from 'node:path'
import {
  parseScopeRule, formatScopeRule, scopeRuleEquals, matchesScope, specificity, bestMatch,
  describeWhere, displayPath, hasRemoteRepo,
} from '../src/scopes.js'
import * as scopes from '../src/scopes.js'
import type { ScopeContext } from '../src/scopes.js'
import { SecretsError } from '../src/types.js'
import type { RepoIdentity, ScopeRule } from '../src/types.js'

// os.homedir() reads $HOME on POSIX, so a fake home makes `~` handling deterministic and keeps the
// tests away from the real home directory.
const HOME = '/Users/fakehome'
let savedHome: string | undefined
beforeEach(() => { savedHome = process.env['HOME']; process.env['HOME'] = HOME })
afterEach(() => { if (savedHome === undefined) delete process.env['HOME']; else process.env['HOME'] = savedHome })

const remoteRepo: RepoIdentity = {
  identity: 'github.com/cleavr/app',
  commonDir: `${HOME}/me/cleavr/app/.git`,
  root: `${HOME}/me/cleavr/app`,
}
const localRepo: RepoIdentity = {
  identity: `dir:${HOME}/me/local/.git`,
  commonDir: `${HOME}/me/local/.git`,
  root: `${HOME}/me/local`,
}
const ctx = (cwd: string, repo: RepoIdentity | null = null): ScopeContext => ({ cwd, repo })

function expectInvalid(s: string): void {
  let err: unknown
  try { parseScopeRule(s) } catch (e) { err = e }
  expect(err).toBeInstanceOf(SecretsError)
  const se = err as SecretsError
  expect(se.code).toBe('invalid_scope')
  expect(se.hints).toContain('secrets scope add path:/abs/dir NAME')
  expect(se.hints.length).toBeGreaterThan(1)
}

describe('parseScopeRule', () => {
  it('parses an absolute path', () => {
    expect(parseScopeRule('path:/a/b')).toEqual({ kind: 'path', dir: '/a/b' })
  })
  it('strips trailing slashes but keeps "/"', () => {
    expect(parseScopeRule('path:/a/b/')).toEqual({ kind: 'path', dir: '/a/b' })
    expect(parseScopeRule('path:/a/b///')).toEqual({ kind: 'path', dir: '/a/b' })
    expect(parseScopeRule('path:/')).toEqual({ kind: 'path', dir: '/' })
    expect(parseScopeRule('path://')).toEqual({ kind: 'path', dir: '/' })
  })
  it('expands a leading ~ for path rules', () => {
    expect(parseScopeRule('path:~')).toEqual({ kind: 'path', dir: HOME })
    expect(parseScopeRule('path:~/')).toEqual({ kind: 'path', dir: HOME })
    expect(parseScopeRule('path:~/me/scratch/')).toEqual({ kind: 'path', dir: `${HOME}/me/scratch` })
  })
  it('does not expand ~user forms or a ~ in the middle', () => {
    expect(parseScopeRule('path:/a/~/b')).toEqual({ kind: 'path', dir: '/a/~/b' })
    expect(parseScopeRule('path:~bob/x')).toEqual({ kind: 'path', dir: path.resolve('~bob/x') })
  })
  it('resolves relative and dotted paths without touching the filesystem', () => {
    expect(parseScopeRule('path:/a/b/../c/./d')).toEqual({ kind: 'path', dir: '/a/c/d' })
    expect(parseScopeRule('path:rel/dir')).toEqual({ kind: 'path', dir: path.resolve('rel/dir') })
    expect(parseScopeRule('path:.')).toEqual({ kind: 'path', dir: process.cwd() })
  })
  it('parses glob rules verbatim except for a leading ~', () => {
    expect(parseScopeRule('glob:/Users/me/**/scratch')).toEqual({ kind: 'glob', pattern: '/Users/me/**/scratch' })
    expect(parseScopeRule('glob:~/me/**')).toEqual({ kind: 'glob', pattern: `${HOME}/me/**` })
    expect(parseScopeRule('glob:~')).toEqual({ kind: 'glob', pattern: HOME })
    // glob: no resolve, no trailing-slash stripping, no dot-segment normalization
    expect(parseScopeRule('glob:/a/b/')).toEqual({ kind: 'glob', pattern: '/a/b/' })
    expect(parseScopeRule('glob:/a/../b')).toEqual({ kind: 'glob', pattern: '/a/../b' })
    expect(parseScopeRule('glob:**/x')).toEqual({ kind: 'glob', pattern: '**/x' })
  })
  it('parses repo identities verbatim', () => {
    expect(parseScopeRule('repo:github.com/org/repo')).toEqual({ kind: 'repo', identity: 'github.com/org/repo' })
    expect(parseScopeRule('repo:dir:/x/.git')).toEqual({ kind: 'repo', identity: 'dir:/x/.git' })
    expect(parseScopeRule('repo:~/x')).toEqual({ kind: 'repo', identity: '~/x' })
  })
  it('parses any', () => {
    expect(parseScopeRule('any')).toEqual({ kind: 'any' })
  })
  it('rejects everything else with invalid_scope and the form hints', () => {
    for (const s of ['', 'foo', 'path:', 'glob:', 'repo:', 'PATH:/x', 'Any', 'any:', 'any ', ' any', '/abs/dir', 'path', 'path /x']) {
      expectInvalid(s)
    }
  })
  it('names the offending rule in the message', () => {
    expect(() => parseScopeRule('bogus:x')).toThrow(/bogus:x/)
  })
})

describe('formatScopeRule', () => {
  it('formats canonically by default', () => {
    expect(formatScopeRule({ kind: 'path', dir: `${HOME}/me/scratch` })).toBe(`path:${HOME}/me/scratch`)
    expect(formatScopeRule({ kind: 'glob', pattern: `${HOME}/me/**` })).toBe(`glob:${HOME}/me/**`)
    expect(formatScopeRule({ kind: 'repo', identity: 'github.com/org/repo' })).toBe('repo:github.com/org/repo')
    expect(formatScopeRule({ kind: 'any' })).toBe('any')
  })
  it('replaces a leading home dir with ~ when tilde is requested', () => {
    expect(formatScopeRule({ kind: 'path', dir: `${HOME}/me/scratch` }, { tilde: true })).toBe('path:~/me/scratch')
    expect(formatScopeRule({ kind: 'path', dir: HOME }, { tilde: true })).toBe('path:~')
    expect(formatScopeRule({ kind: 'path', dir: '/opt/x' }, { tilde: true })).toBe('path:/opt/x')
    expect(formatScopeRule({ kind: 'path', dir: `${HOME}x/y` }, { tilde: true })).toBe(`path:${HOME}x/y`)
    expect(formatScopeRule({ kind: 'glob', pattern: `${HOME}/me/**` }, { tilde: true })).toBe('glob:~/me/**')
    expect(formatScopeRule({ kind: 'repo', identity: 'github.com/org/repo' }, { tilde: true })).toBe('repo:github.com/org/repo')
    expect(formatScopeRule({ kind: 'any' }, { tilde: true })).toBe('any')
  })
  it('tilde: false behaves like the default', () => {
    expect(formatScopeRule({ kind: 'path', dir: `${HOME}/x` }, { tilde: false })).toBe(`path:${HOME}/x`)
  })
})

describe('parse/format round trips', () => {
  const canonical = [
    'path:/a/b',
    'path:/',
    `path:${HOME}/me/scratch`,
    'glob:/Users/me/**/scratch',
    `glob:${HOME}/me/**`,
    'repo:github.com/org/repo',
    'repo:dir:/x/y/.git',
    'any',
  ]
  it('format(parse(s)) is s for canonical strings', () => {
    for (const s of canonical) expect(formatScopeRule(parseScopeRule(s))).toBe(s)
  })
  it('parse(format(r)) equals r, with and without tilde', () => {
    for (const s of canonical) {
      const r = parseScopeRule(s)
      expect(parseScopeRule(formatScopeRule(r))).toEqual(r)
      expect(parseScopeRule(formatScopeRule(r, { tilde: true }))).toEqual(r)
    }
  })
  it('non-canonical inputs normalize: ~ and trailing slash', () => {
    expect(formatScopeRule(parseScopeRule('path:~/me/scratch/'))).toBe(`path:${HOME}/me/scratch`)
    expect(formatScopeRule(parseScopeRule('path:~/me/scratch/'), { tilde: true })).toBe('path:~/me/scratch')
    expect(formatScopeRule(parseScopeRule('path:~/'), { tilde: true })).toBe('path:~')
    expect(formatScopeRule(parseScopeRule('glob:~/me/**'), { tilde: true })).toBe('glob:~/me/**')
  })
})

describe('scopeRuleEquals', () => {
  it('compares structurally per kind', () => {
    expect(scopeRuleEquals({ kind: 'any' }, { kind: 'any' })).toBe(true)
    expect(scopeRuleEquals({ kind: 'path', dir: '/a' }, { kind: 'path', dir: '/a' })).toBe(true)
    expect(scopeRuleEquals({ kind: 'path', dir: '/a' }, { kind: 'path', dir: '/a/b' })).toBe(false)
    expect(scopeRuleEquals({ kind: 'glob', pattern: '/a/**' }, { kind: 'glob', pattern: '/a/**' })).toBe(true)
    expect(scopeRuleEquals({ kind: 'glob', pattern: '/a/**' }, { kind: 'glob', pattern: '/a/*' })).toBe(false)
    expect(scopeRuleEquals({ kind: 'repo', identity: 'h/o/r' }, { kind: 'repo', identity: 'h/o/r' })).toBe(true)
    expect(scopeRuleEquals({ kind: 'repo', identity: 'h/o/r' }, { kind: 'repo', identity: 'h/o/R' })).toBe(false)
  })
  it('different kinds never equal even with the same text', () => {
    expect(scopeRuleEquals({ kind: 'path', dir: '/a' }, { kind: 'glob', pattern: '/a' })).toBe(false)
    expect(scopeRuleEquals({ kind: 'repo', identity: 'x' }, { kind: 'glob', pattern: 'x' })).toBe(false)
    expect(scopeRuleEquals({ kind: 'any' }, { kind: 'path', dir: '/' })).toBe(false)
  })
})

describe('matchesScope', () => {
  it.each<ScopeRule>([
    { kind: 'path', dir: '/a/b' },
    { kind: 'path', dir: '/' },
    { kind: 'glob', pattern: '/a/**' },
    { kind: 'glob', pattern: '**' },
    { kind: 'any' },
  ])('legacy $kind scopes never select automatically, including inside a repository', rule => {
    for (const cwd of ['/a/b', '/a/b/c', '/other']) {
      expect(matchesScope(rule, ctx(cwd))).toBe(false)
      expect(matchesScope(rule, ctx(cwd, remoteRepo))).toBe(false)
    }
  })

  describe('repo', () => {
    const rule: ScopeRule = { kind: 'repo', identity: 'github.com/cleavr/app' }
    it('matches on identity equality regardless of cwd', () => {
      expect(matchesScope(rule, ctx('/anywhere', remoteRepo))).toBe(true)
      expect(matchesScope(rule, ctx('/other/worktree/deep', remoteRepo))).toBe(true)
    })
    it('does not match a different identity, a dir: repo or no repo', () => {
      expect(matchesScope(rule, ctx('/x', { ...remoteRepo, identity: 'github.com/cleavr/other' }))).toBe(false)
      expect(matchesScope(rule, ctx('/x', { ...remoteRepo, identity: 'github.com/Cleavr/app' }))).toBe(false)
      expect(matchesScope(rule, ctx('/x', localRepo))).toBe(false)
      expect(matchesScope(rule, ctx(remoteRepo.root, null))).toBe(false)
    })
    it('dir: identities match their own worktrees', () => {
      expect(matchesScope({ kind: 'repo', identity: localRepo.identity }, ctx('/x', localRepo))).toBe(true)
    })
    it('a saved Git-directory identity keeps matching after origin changes, but not another clone', () => {
      const saved: ScopeRule = { kind: 'repo', identity: localRepo.identity }
      const withOrigin = { ...localRepo, identity: 'github.com/cleavr/local' }
      expect(matchesScope(saved, ctx('/other/worktree', withOrigin))).toBe(true)
      expect(matchesScope(saved, ctx('/other/worktree', { ...withOrigin, identity: 'github.com/new-owner/local' }))).toBe(true)
      expect(matchesScope(saved, ctx('/other/clone', { ...withOrigin, commonDir: '/other/clone/.git' }))).toBe(false)
      expect(matchesScope(saved, ctx(localRepo.root))).toBe(false)
    })
  })

})

describe('specificity', () => {
  it('orders path > glob > repo > any, longer path/glob first', () => {
    const longPath: ScopeRule = { kind: 'path', dir: '/a/b/c/d' }
    const shortPath: ScopeRule = { kind: 'path', dir: '/a' }
    const rootPath: ScopeRule = { kind: 'path', dir: '/' }
    const longGlob: ScopeRule = { kind: 'glob', pattern: '/a/very/long/pattern/that/is/longer/than/any/path/here/**' }
    const shortGlob: ScopeRule = { kind: 'glob', pattern: '/a/*' }
    const repo: ScopeRule = { kind: 'repo', identity: 'github.com/org/repo' }
    const any: ScopeRule = { kind: 'any' }

    expect(specificity(longPath)).toBeGreaterThan(specificity(shortPath))
    expect(specificity(shortPath)).toBeGreaterThan(specificity(rootPath))
    expect(specificity(rootPath)).toBeGreaterThan(specificity(longGlob))
    expect(specificity(longGlob)).toBeGreaterThan(specificity(shortGlob))
    expect(specificity(shortGlob)).toBeGreaterThan(specificity(repo))
    expect(specificity(repo)).toBeGreaterThan(specificity(any))
  })
  it('uses the pinned numbers', () => {
    expect(specificity({ kind: 'path', dir: '/a/b' })).toBe(3_000_004)
    expect(specificity({ kind: 'glob', pattern: '/a/**' })).toBe(2_000_005)
    expect(specificity({ kind: 'repo', identity: 'whatever/long/identity' })).toBe(1_000_000)
    expect(specificity({ kind: 'any' })).toBe(0)
  })
  it('two repo rules tie, as do two equal-length paths', () => {
    expect(specificity({ kind: 'repo', identity: 'a' })).toBe(specificity({ kind: 'repo', identity: 'bbbbbbbbb' }))
    expect(specificity({ kind: 'path', dir: '/ab' })).toBe(specificity({ kind: 'path', dir: '/cd' }))
  })
})

describe('bestMatch', () => {
  const rules: ScopeRule[] = [
    { kind: 'any' },
    { kind: 'repo', identity: 'github.com/cleavr/app' },
    { kind: 'glob', pattern: `${HOME}/me/**` },
    { kind: 'path', dir: `${HOME}/me/cleavr/app` },
  ]
  it('returns the repository rule while ignoring legacy path, glob and catch-all rules', () => {
    expect(bestMatch(rules, ctx(`${HOME}/me/cleavr/app/src`, remoteRepo))).toEqual(rules[1])
    expect(bestMatch(rules, ctx(`${HOME}/me/other`, remoteRepo))).toEqual(rules[1])
    expect(bestMatch(rules, ctx('/tmp/wt', remoteRepo))).toEqual(rules[1])
    expect(bestMatch(rules, ctx('/tmp/elsewhere', null))).toBeNull()
  })
  it('returns null when nothing matches', () => {
    expect(bestMatch([rules[1]!, rules[3]!], ctx('/tmp/elsewhere', null))).toBeNull()
    expect(bestMatch([], ctx('/'))).toBeNull()
  })
  it('on equal specificity returns the first matching rule', () => {
    const a: ScopeRule = { kind: 'repo', identity: remoteRepo.identity }
    const b: ScopeRule = { kind: 'repo', identity: `dir:${remoteRepo.commonDir}` }
    expect(bestMatch([a, b], ctx('/ab/x', remoteRepo))).toBe(a)
  })
})

describe('hasRemoteRepo (hereRule is gone in v2: projects.ts projectRuleFor is the default rule)', () => {
  it('is true only inside a repository with an origin remote', () => {
    expect(hasRemoteRepo(ctx('/x', remoteRepo))).toBe(true)
    expect(hasRemoteRepo(ctx('/x', localRepo))).toBe(false)
    expect(hasRemoteRepo(ctx('/x', null))).toBe(false)
  })
  it('scopes.ts no longer exports hereRule', () => {
    expect('hereRule' in scopes).toBe(false)
  })
})

describe('describeWhere', () => {
  it('produces the pinned phrases', () => {
    expect(describeWhere({ kind: 'repo', identity: 'github.com/cleavr/app' })).toBe('this repo (github.com/cleavr/app)')
    expect(describeWhere({ kind: 'path', dir: `${HOME}/me/scratch` })).toBe('this directory (~/me/scratch)')
    expect(describeWhere({ kind: 'path', dir: '/opt/app' })).toBe('this directory (/opt/app)')
    expect(describeWhere({ kind: 'glob', pattern: `${HOME}/me/**` })).toBe('paths matching ~/me/**')
    expect(describeWhere({ kind: 'any' })).toBe('anywhere')
  })
})

describe('displayPath', () => {
  it('replaces a leading home directory with ~', () => {
    expect(displayPath(HOME)).toBe('~')
    expect(displayPath(`${HOME}/me/scratch`)).toBe('~/me/scratch')
    expect(displayPath(`${HOME}/`)).toBe('~/')
  })
  it('leaves other paths alone, including a sibling that merely shares the prefix', () => {
    expect(displayPath('/opt/x')).toBe('/opt/x')
    expect(displayPath(`${HOME}2/x`)).toBe(`${HOME}2/x`)
    expect(displayPath('/Users')).toBe('/Users')
    expect(displayPath('')).toBe('')
  })
  it('tolerates a HOME with a trailing slash', () => {
    process.env['HOME'] = `${HOME}/`
    expect(displayPath(`${HOME}/x`)).toBe('~/x')
    expect(displayPath(HOME)).toBe('~')
  })
})
