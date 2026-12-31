/** The app's home and userData (src/app/main/home.ts; 0.4 HomePaths.prepare). Temporary directories only. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { homeDir } from '../../src/paths.js'
import { separateVault, windowTitle } from '../../src/app/contracts.js'
import {
  accountDefaultHome, canonicalPath, defaultHome, foldedName, homeIsPrivate, isAccountDefaultHome, isDefaultHome, isUpdateHome,
  prepareAppData, prepareHome, samePath, shownVault, socketPathFits,
} from '../../src/app/main/home.js'

let root: string
let savedHome: string | undefined

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-home-')))
  savedHome = process.env['HOME']
})

afterEach(() => {
  vi.restoreAllMocks()
  if (savedHome === undefined) delete process.env['HOME']
  else process.env['HOME'] = savedHome
  fs.rmSync(root, { recursive: true, force: true })
})

describe('prepareHome', () => {
  it('creates a missing home 0700, parents included, and returns its real path', () => {
    const home = path.join(root, 'a', 'b')
    expect(prepareHome(home)).toBe(home)
    expect(fs.statSync(home).mode & 0o777).toBe(0o700)
  })

  it('tightens an existing home with group or other access', () => {
    const home = path.join(root, 'open')
    fs.mkdirSync(home, { mode: 0o755 })
    fs.chmodSync(home, 0o755)
    prepareHome(home)
    expect(fs.statSync(home).mode & 0o777).toBe(0o700)
  })

  it('resolves symlinks', () => {
    const target = path.join(root, 'target')
    fs.mkdirSync(target, { mode: 0o700 })
    fs.symlinkSync(target, path.join(root, 'link'))
    expect(prepareHome(path.join(root, 'link'))).toBe(target)
  })

  it('refuses a relative path and a file', () => {
    expect(() => prepareHome('relative/home')).toThrow('--home must be absolute')
    fs.writeFileSync(path.join(root, 'file'), '')
    expect(() => prepareHome(path.join(root, 'file'))).toThrow('home is not a directory')
  })
})

describe('prepareAppData', () => {
  it('creates <home>/app 0700 and tightens it', () => {
    const dir = prepareAppData(root)
    expect(dir).toBe(path.join(root, 'app'))
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
    fs.chmodSync(dir, 0o770)
    prepareAppData(root)
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  })

  it('refuses a symlink or a file in its place', () => {
    fs.mkdirSync(path.join(root, 'elsewhere'))
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'app'))
    expect(() => prepareAppData(root)).toThrow('app data is not a directory')
    fs.rmSync(path.join(root, 'app'))
    fs.writeFileSync(path.join(root, 'app'), '')
    expect(() => prepareAppData(root)).toThrow('app data is not a directory')
  })
})

describe('the default home', () => {
  it('allows only the vault a normal account launch will reopen to own updates', () => {
    const account = path.join(root, 'account')
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: account })
    process.env['HOME'] = path.join(root, 'override')
    const alternate = prepareHome(defaultHome())
    const support = path.join(account, 'Library', 'Application Support')
    const custom = prepareHome(path.join(support, 'separate-vault'))
    fs.writeFileSync(path.join(custom, 'vault.json'), '{}')
    expect(isUpdateHome(alternate)).toBe(false)
    expect(isUpdateHome(custom)).toBe(false)
    const current = prepareHome(path.join(support, 'locket'))
    expect(isUpdateHome(current)).toBe(true)
    fs.symlinkSync(current, path.join(root, 'alias'))
    expect(isUpdateHome(prepareHome(path.join(root, 'alias')))).toBe(true)
  })

  it('is under $HOME when absolute, and compared by real path', () => {
    process.env['HOME'] = root
    const def = path.join(root, 'Library', 'Application Support', 'locket')
    expect(defaultHome()).toBe(def)
    expect(isDefaultHome(def)).toBe(true)
    expect(isDefaultHome(path.join(root, 'other'))).toBe(false)
    fs.mkdirSync(def, { recursive: true })
    fs.symlinkSync(def, path.join(root, 'alias'))
    expect(isDefaultHome(path.join(root, 'alias'))).toBe(true)
  })

  it('refuses case variants and unnormalized forms, whether the default home exists or not (APFS is case-insensitive)', () => {
    process.env['HOME'] = root
    const variants = (base: string): string[] => [
      path.join(base, 'library', 'application support', 'LOCKET'),
      path.join(base, 'LIBRARY', 'Application Support', 'Locket') + '/',
      `${base}//Library/./Application Support/x/../locket`,
    ]
    // Not created yet: the nearest existing ancestor ($HOME) is resolved, the rest compared without case.
    for (const v of variants(root)) expect({ v, refused: isDefaultHome(v) }).toEqual({ v, refused: true })
    expect(fs.existsSync(path.join(root, 'Library'))).toBe(false)
    fs.mkdirSync(path.join(root, 'Library', 'Application Support', 'locket'), { recursive: true })
    for (const v of variants(root)) expect({ v, refused: isDefaultHome(v) }).toEqual({ v, refused: true })
    // Through a symlink to $HOME typed in another case, and $HOME itself typed in another case.
    fs.symlinkSync(root, path.join(root, 'Alias'))
    expect(isDefaultHome(path.join(root, 'alias', 'LIBRARY', 'application support', 'locket'))).toBe(true)
    const upper = root.replace(/\/ls-home-/, '/LS-HOME-')
    expect(isDefaultHome(path.join(upper, 'Library', 'Application Support', 'locket'))).toBe(true)
    expect(isDefaultHome(path.join(root, 'Library', 'Application Support', 'locket-dev'))).toBe(false)
    expect(isDefaultHome(path.join(root, 'Library', 'Application Support'))).toBe(false)
  })

  it('canonicalPath gives the on-disk case of what exists, and the rest normalized', () => {
    fs.mkdirSync(path.join(root, 'Real'))
    expect(canonicalPath(path.join(root, 'REAL'))).toBe(path.join(root, 'Real'))
    expect(canonicalPath(path.join(root, 'real', 'Not', '..', 'Yet', '/'))).toBe(path.join(root, 'Real', 'Yet'))
    expect(canonicalPath('/')).toBe('/')
    expect(samePath(path.join(root, 'real', 'A'), path.join(root, 'REAL', 'a'))).toBe(true)
    expect(samePath(path.join(root, 'real', 'A'), path.join(root, 'REAL', 'b'))).toBe(false)
  })

  it('resolves a link before the `..` that follows it, as the kernel does', () => {
    process.env['HOME'] = root
    const def = path.join(root, 'Library', 'Application Support', 'locket')
    fs.mkdirSync(path.join(def, 'inner'), { recursive: true })
    fs.mkdirSync(path.join(root, 'x'))
    fs.symlinkSync(def, path.join(root, 'x', 'sym'))
    fs.symlinkSync(path.join(def, 'inner'), path.join(root, 'x', 'deep'))
    // Lexically /…/x/locket, which does not exist; the kernel reads the default home.
    const raw = `${root}/x/sym/../locket/`
    expect(canonicalPath(raw)).toBe(def)
    expect(isDefaultHome(raw)).toBe(true)
    expect(isDefaultHome(`${root}/x/deep/..`)).toBe(true)
    expect(isDefaultHome(`${root}/x/deep/../../LOCKET`)).toBe(true)
    expect(prepareHome(raw)).toBe(def)
    expect(isDefaultHome(`${root}/x/sym/../other`)).toBe(false)
  })

  it('the default home not created yet: a link then `..`, a dangling link (mkdir of `link/` creates its target), a loop', () => {
    process.env['HOME'] = root
    const support = path.join(root, 'Library', 'Application Support')
    fs.mkdirSync(path.join(support, 'other'), { recursive: true })
    fs.mkdirSync(path.join(root, 'x'))
    fs.symlinkSync(path.join(support, 'other'), path.join(root, 'x', 'sym'))
    expect(isDefaultHome(`${root}/x/sym/../locket`)).toBe(true)
    expect(isDefaultHome(`${root}/x/sym/../missing/../locket/`)).toBe(true)
    fs.symlinkSync(path.join(support, 'locket'), path.join(root, 'x', 'dangling'))
    fs.symlinkSync('../Library/Application Support/locket', path.join(root, 'x', 'relative'))
    fs.symlinkSync(path.join(root, 'x', 'dangling'), path.join(root, 'x', 'chain'))
    for (const raw of ['dangling', 'dangling/', 'relative/', 'chain/']) {
      expect({ raw, refused: isDefaultHome(`${root}/x/${raw}`) }).toEqual({ raw, refused: true })
    }
    fs.symlinkSync(path.join(root, 'x', 'loop2'), path.join(root, 'x', 'loop1'))
    fs.symlinkSync(path.join(root, 'x', 'loop1'), path.join(root, 'x', 'loop2'))
    expect(isDefaultHome(`${root}/x/loop1/`)).toBe(false)
    expect(fs.existsSync(path.join(support, 'locket'))).toBe(false)
  })

  it('folds the default path as APFS does and ignores normalization form', () => {
    process.env['HOME'] = root
    const variant = path.join(root, 'Library', 'Application ſupport', 'locKet')
    expect(isDefaultHome(variant)).toBe(true)
    fs.mkdirSync(defaultHome(), { recursive: true })
    expect(isDefaultHome(variant)).toBe(true)
    expect(foldedName('Straße')).toBe(foldedName('STRASSE'))
    expect(samePath(path.join(root, 'café'), path.join(root, 'CAFE\u0301'))).toBe(true)
  })

  it('is also the default home under the user database home, whatever $HOME says', () => {
    const userDb = path.join(root, 'db-home')
    fs.mkdirSync(userDb)
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: userDb })
    process.env['HOME'] = path.join(root, 'launch-home')
    expect(isDefaultHome(path.join(userDb, 'Library', 'Application Support', 'Locket'))).toBe(true)
    expect(isDefaultHome(path.join(root, 'launch-home', 'Library', 'Application Support', 'locket'))).toBe(true)
    expect(isDefaultHome(path.join(root, 'elsewhere', 'Library', 'Application Support', 'locket'))).toBe(false)
  })

  it('prepareHome returns the on-disk case', () => {
    fs.mkdirSync(path.join(root, 'Home'), { mode: 0o700 })
    expect(prepareHome(path.join(root, 'HOME'))).toBe(path.join(root, 'Home'))
  })

  it('uses the same default for the CLI and app', () => {
    vi.stubEnv('HOME', root)
    vi.stubEnv('LOCKET_HOME', '')
    try {
      const expected = path.join(root, 'Library', 'Application Support', 'locket')
      expect(homeDir()).toBe(expected)
      expect(defaultHome()).toBe(expected)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('without --home, the app opens the default home of the user database, whatever $HOME says', () => {
    const account = path.join(root, 'account')
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: account })
    process.env['HOME'] = path.join(root, 'lookalike')
    expect(accountDefaultHome()).toBe(path.join(account, 'Library', 'Application Support', 'locket'))
    // The CLI still follows $HOME, and passes --home.
    expect(defaultHome()).toBe(path.join(root, 'lookalike', 'Library', 'Application Support', 'locket'))
  })

  it('ignores a relative $HOME', () => {
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: root })
    process.env['HOME'] = 'relative'
    expect(defaultHome()).toBe(path.join(os.userInfo().homedir, 'Library', 'Application Support', 'locket'))
  })
})

describe('the vault on screen', () => {
  it('names every home but the account default one, by its real path, even one $HOME calls the default', () => {
    const account = path.join(root, 'account')
    vi.spyOn(os, 'userInfo').mockReturnValue({ ...os.userInfo(), homedir: account })
    const own = prepareHome(path.join(account, 'Library', 'Application Support', 'locket'))
    expect(shownVault(own)).toBeNull()
    expect(isAccountDefaultHome(own)).toBe(true)
    fs.symlinkSync(own, path.join(root, 'alias'))
    expect(shownVault(prepareHome(path.join(root, 'alias')))).toBeNull()
    // `open --env HOME=<root>/lookalike -a Locket --args --home <its default>`: isDefaultHome counts it, the window names it.
    process.env['HOME'] = path.join(root, 'lookalike')
    const lookalike = prepareHome(defaultHome())
    expect(isDefaultHome(lookalike)).toBe(true)
    expect(shownVault(lookalike)).toBe(lookalike)
    const separate = prepareHome(path.join(root, 'v'))
    expect(shownVault(separate)).toBe(separate)
    expect(shownVault(prepareHome(path.join(account, 'Library', 'Application Support', 'locket-2')))).toBe(path.join(account, 'Library', 'Application Support', 'locket-2'))
  })

  it('shows a bidi override, a control character, a line separator or a blank Hangul filler in the path as U+FFFD', () => {
    const tricky = prepareHome(path.join(root, 'x\u202etekcol\n'))
    expect(shownVault(tricky)).toBe(path.join(root, 'x\uFFFDtekcol\uFFFD'))
    const blank = prepareHome(path.join(root, 'v\u3164\u2028\uffa0'))
    expect(shownVault(blank)).toBe(path.join(root, 'v\uFFFD\uFFFD\uFFFD'))
  })

  it('names the vault when the user database has no home for this user', () => {
    vi.spyOn(os, 'userInfo').mockImplementation(() => { throw new Error('no entry') })
    expect(shownVault(root)).toBe(root)
    expect(() => accountDefaultHome()).toThrow()
  })

  it('titles the window with a separate vault, and only then', () => {
    expect(windowTitle(false, null)).toBe('Locket')
    expect(windowTitle(true, null)).toBe('Locket — Development')
    expect(windowTitle(false, '/private/tmp/v')).toBe('Locket — Separate vault: /private/tmp/v')
    expect(windowTitle(true, '/tmp/lsdev')).toBe('Locket — Development — Separate vault: /tmp/lsdev')
    expect(separateVault('/private/tmp/v')).toBe('Separate vault: /private/tmp/v')
  })
})

describe('homeIsPrivate and socketPathFits', () => {
  it('needs a 0700 directory of this user', () => {
    fs.chmodSync(root, 0o700)
    expect(homeIsPrivate(root)).toBe(true)
    fs.chmodSync(root, 0o750)
    expect(homeIsPrivate(root)).toBe(false)
    fs.chmodSync(root, 0o700)
    expect(homeIsPrivate(path.join(root, 'missing'))).toBe(false)
  })

  it('allows at most 103 bytes', () => {
    expect(socketPathFits('/' + 'a'.repeat(102))).toBe(true)
    expect(socketPathFits('/' + 'a'.repeat(103))).toBe(false)
    expect(socketPathFits('/' + 'é'.repeat(52))).toBe(false)
  })
})
