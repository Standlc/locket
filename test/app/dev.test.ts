/**
 * scripts/dev-app.mjs (docs/electron-app.md §8): its option parsing, safeguards, identity choice, the dev app's signing
 * and the native builds' marker. The refusals are also checked end to end: the script exits before it starts Vite,
 * builds anything or launches an app. The default vault is never touched: $HOME points at a temporary directory.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
// @ts-expect-error a plain .mjs script without declarations
import { checkOptions, codesignArgs, launchEnv, markerCurrent, markerEntry, nativeEnv, parseArgs, parseCDHash, prepareDevHome, samePath, signingIdentity } from '../../scripts/dev-app.mjs'

const ROOT = path.resolve(import.meta.dirname, '..', '..')

describe('parseArgs', () => {
  it("keeps dev-window.mjs's flags and adds the watch flags", () => {
    expect(parseArgs([])).toMatchObject({ home: path.join(ROOT, '.tmp-dist', 'window-dev'), port: 5173, offscreen: false, watchAgent: false, watchHelper: false })
    expect(parseArgs(['--home', '/tmp/lsdev', '--port', '6000', '--offscreen', '--watch-agent', '--watch-helper']))
      .toEqual({ home: '/tmp/lsdev', port: 6000, offscreen: true, watchAgent: true, watchHelper: true, help: false })
    expect(() => parseArgs(['--nope'])).toThrow('Unknown option or missing value: --nope')
    expect(() => parseArgs(['--home'])).toThrow('missing value')
    expect(() => parseArgs(['--home', '--offscreen'])).toThrow('missing value')
  })
})

describe('checkOptions', () => {
  const home = '/tmp/lsdev-check'
  it('refuses another platform, a bad port, the default vault and long socket paths', () => {
    const o = { home, port: 5173 }
    expect(() => checkOptions(o, { platform: 'linux' })).toThrow('needs macOS')
    expect(() => checkOptions({ ...o, port: 0 }, { platform: 'darwin' })).toThrow('--port')
    expect(() => checkOptions({ ...o, port: 70000 }, { platform: 'darwin' })).toThrow('--port')
    expect(() => checkOptions({ ...o, home: '/u/Library/Application Support/load-secrets' }, { platform: 'darwin', homedir: '/u' })).toThrow('not the normal vault')
    expect(() => checkOptions({ ...o, home: '/tmp/' + 'x'.repeat(100) }, { platform: 'darwin' })).toThrow('too long')
    expect(() => checkOptions(o, { platform: 'darwin', homedir: '/u' })).not.toThrow()
  })

  it('refuses case variants and unnormalized forms of the default vault, created or not', () => {
    const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-devcase-')))
    try {
      const variants = [
        path.join(fakeHome, 'library', 'application support', 'LOAD-SECRETS'),
        path.join(fakeHome, 'Library', 'Application Support', 'load-secrets') + '/',
        `${fakeHome}//Library/./Application Support/x/../load-secrets`,
        path.join(fakeHome.toUpperCase(), 'Library', 'Application Support', 'load-secrets'),
      ]
      for (const created of [false, true]) {
        if (created) fs.mkdirSync(path.join(fakeHome, 'Library', 'Application Support', 'load-secrets'), { recursive: true })
        for (const home of variants) {
          expect(() => checkOptions({ home, port: 5173 }, { platform: 'darwin', homedir: fakeHome })).toThrow('not the normal vault')
        }
      }
      expect(() => checkOptions({ home: '/u/library/application support/LOAD-SECRETS', port: 5173 }, { platform: 'darwin', homedir: '/u' })).toThrow('not the normal vault')
      expect(samePath(path.join(fakeHome, 'a'), path.join(fakeHome, 'b'))).toBe(false)
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true })
    }
  })

  it('refuses the default vault reached through a link followed by "..": realpath(3) of the raw path, as the kernel resolves it', () => {
    const fakeHome = fs.realpathSync(fs.mkdtempSync('/tmp/lsdlink'))
    try {
      const vault = path.join(fakeHome, 'Library', 'Application Support', 'load-secrets')
      fs.mkdirSync(path.join(vault, 'sub'), { recursive: true })
      const links = path.join(fakeHome, 'links')
      fs.mkdirSync(links)
      fs.symlinkSync(vault, path.join(links, 'vault'))
      fs.symlinkSync(path.join(vault, 'sub'), path.join(links, 'sub'))
      // path.resolve would make these <links>/load-secrets and <links>: not the vault, lexically.
      for (const home of [path.join(links, 'vault') + '/../load-secrets/', path.join(links, 'sub') + '/..', path.join(links, 'sub') + '/../../load-secrets']) {
        expect(() => checkOptions({ home, port: 5173 }, { platform: 'darwin', homedir: fakeHome }), home).toThrow('not the normal vault')
      }
      expect(() => checkOptions({ home: path.join(links, 'other'), port: 5173 }, { platform: 'darwin', homedir: fakeHome })).not.toThrow()
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true })
    }
  })

  it('refuses a not-yet-created default vault spelled with a character APFS folds (ſ is s, ß is ss): full case folding', () => {
    const fakeHome = fs.realpathSync(fs.mkdtempSync('/tmp/lsdfold'))
    try {
      fs.mkdirSync(path.join(fakeHome, 'Library', 'Application Support'), { recursive: true })
      const support = path.join(fakeHome, 'Library', 'Application Support')
      for (const home of [path.join(support, 'load-\u017fecrets'), path.join(support, 'LOAD-SECRET\u017f'), path.join(fakeHome, 'Library', 'Application \u017fupport', 'load-secrets')]) {
        expect(() => checkOptions({ home, port: 5173 }, { platform: 'darwin', homedir: fakeHome }), home).toThrow('not the normal vault')
      }
      expect(fs.existsSync(path.join(support, 'load-secrets')), 'nothing was created').toBe(false)
      expect(samePath(path.join(fakeHome, 'stra\u00dfe'), path.join(fakeHome, 'STRASSE'))).toBe(true)
      expect(samePath(path.join(fakeHome, 'load-\u0455ecrets'), path.join(fakeHome, 'load-secrets')), 'a Cyrillic dze is another name').toBe(false)
      expect(samePath(path.join(fakeHome, 'cafe\u0301'), path.join(fakeHome, 'CAF\u00c9')), 'NFD and NFC, any case').toBe(true)
      // $HOME pointed elsewhere for one run does not hide the vault under the user database's home directory.
      const userHome = path.join(fakeHome, 'user')
      const theirs = path.join(userHome, 'Library', 'Application Support', 'load-\u017fecrets')
      expect(() => checkOptions({ home: theirs, port: 5173 }, { platform: 'darwin', homedir: path.join(fakeHome, 'other'), userHome })).toThrow('not the normal vault')
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})

describe('prepareDevHome', () => {
  it('creates the dev home 0700, and refuses (removing what it created) a real path that is the default vault', () => {
    const fakeHome = fs.realpathSync(fs.mkdtempSync('/tmp/lsdprep'))
    try {
      const vault = path.join(fakeHome, 'Library', 'Application Support', 'load-secrets')
      fs.mkdirSync(vault, { recursive: true, mode: 0o700 })
      fs.writeFileSync(path.join(vault, 'marker'), 'x')
      const home = path.join(fakeHome, 'dev', 'home')
      expect(prepareDevHome(home, { homedir: fakeHome })).toBe(home)
      expect(fs.statSync(home).mode & 0o777).toBe(0o700)
      fs.symlinkSync(vault, path.join(fakeHome, 'link'))
      expect(() => prepareDevHome(path.join(fakeHome, 'link'), { homedir: fakeHome })).toThrow('not the normal vault')
      expect(fs.readdirSync(vault)).toEqual(['marker'])
      // A vault not created yet: a dangling link is not followed by mkdir; a link to its parent is, so the vault made
      // through it is refused by its real path and removed again.
      fs.rmSync(vault, { recursive: true })
      expect(() => prepareDevHome(path.join(fakeHome, 'link'), { homedir: fakeHome })).toThrow()
      expect(fs.existsSync(vault)).toBe(false)
      fs.symlinkSync(path.dirname(vault), path.join(fakeHome, 'support'))
      expect(() => prepareDevHome(path.join(fakeHome, 'support', 'load-secrets'), { homedir: fakeHome })).toThrow('not the normal vault')
      expect(fs.existsSync(vault)).toBe(false)
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})

describe('the native builds follow the dev app identity', () => {
  it('CODESIGN_IDENTITY for both build.sh runs is the dev app identity; the marker needs that identity and binary', () => {
    const identity = { id: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01', label: 'Apple Development: Me (TEAM123456)', adhoc: false }
    expect(nativeEnv(identity)).toMatchObject({ CODESIGN_IDENTITY: identity.id, ARCHS: process.arch === 'arm64' ? 'arm64' : 'x86_64' })
    expect(nativeEnv({ id: '-', label: 'ad hoc', adhoc: true })['CODESIGN_IDENTITY']).toBe('-')
    const marker = { helper: { identity: identity.id, mtimeMs: 10 } }
    expect(markerCurrent(marker, 'helper', identity, 10)).toBe(true)
    expect(markerCurrent(marker, 'helper', { id: '-', label: 'ad hoc', adhoc: true }, 10)).toBe(false)
    expect(markerCurrent(marker, 'helper', identity, 11)).toBe(false)
    expect(markerCurrent(marker, 'app-addon', identity, 10)).toBe(false)
    expect(markerCurrent({}, 'helper', identity, 10)).toBe(false)
  })

  it("the helper's marker records the dev app's CDHash it was built against: remaking or re-signing the app rebuilds it", () => {
    const adhoc = { id: '-', label: 'ad hoc', adhoc: true }
    const cdhash = 'a'.repeat(40)
    const entry = markerEntry('helper', adhoc, 10, cdhash)
    expect(entry).toEqual({ identity: '-', mtimeMs: 10, devApp: cdhash })
    const marker = { helper: entry }
    expect(markerCurrent(marker, 'helper', adhoc, 10, cdhash)).toBe(true)
    expect(markerCurrent(marker, 'helper', adhoc, 10, 'b'.repeat(40)), 'the dev app re-signed').toBe(false)
    expect(markerCurrent(marker, 'helper', adhoc, 10, null), 'the dev app removed').toBe(false)
    expect(markerCurrent(marker, 'helper', adhoc, 11, cdhash)).toBe(false)
    // A marker written before the CDHash was recorded: current only while there is no dev app to pin.
    expect(markerCurrent({ helper: { identity: '-', mtimeMs: 10 } }, 'helper', adhoc, 10, cdhash)).toBe(false)
    expect(markerCurrent({ helper: { identity: '-', mtimeMs: 10 } }, 'helper', adhoc, 10, null)).toBe(true)
    expect(markerEntry('helper', adhoc, 10)).toEqual({ identity: '-', mtimeMs: 10, devApp: null })
    // The addon does not depend on the dev app's CDHash.
    expect(markerEntry('app-addon', adhoc, 10, cdhash)).toEqual({ identity: '-', mtimeMs: 10 })
    expect(markerCurrent({ 'app-addon': markerEntry('app-addon', adhoc, 10, cdhash) }, 'app-addon', adhoc, 10, 'b'.repeat(40))).toBe(true)
  })

  it("reads the CDHash line of codesign -dvvv as native/helper/build.sh does (40 lowercase hex digits)", () => {
    const out = [
      'Executable=/x/Load Secrets Dev.app/Contents/MacOS/Electron',
      'Identifier=com.load-secrets.app.dev',
      'CodeDirectory v=20500 size=441 flags=0x10002(adhoc,runtime) hashes=3+7 location=embedded',
      'CandidateCDHash sha256=0a962ea57ad1eafafe732d6546f48437dfc1f0b6',
      'CandidateCDHashFull sha256=0a962ea57ad1eafafe732d6546f48437dfc1f0b6ffff0000ffff0000ffff0000',
      'CDHash=0a962ea57ad1eafafe732d6546f48437dfc1f0b6',
      'Signature=adhoc',
    ].join('\n')
    expect(parseCDHash(out)).toBe('0a962ea57ad1eafafe732d6546f48437dfc1f0b6')
    expect(parseCDHash(out.replace('CDHash=0a96', 'CDHash=0A96'))).toBeNull()
    expect(parseCDHash(out.replace(/^CDHash=.*$/m, 'CDHash=0a962ea5'))).toBeNull()
    expect(parseCDHash('code object is not signed at all')).toBeNull()
  })
})

describe('signingIdentity', () => {
  it('CODESIGN_IDENTITY, else the first Apple Development or Developer ID Application identity, else ad hoc', () => {
    const saved = process.env['CODESIGN_IDENTITY']
    delete process.env['CODESIGN_IDENTITY']
    try {
      const listing = [
        '  1) 1111111111111111111111111111111111111111 "Mac Developer: Old (AAAAAAAAAA)"',
        '  2) ABCDEF0123456789ABCDEF0123456789ABCDEF01 "Apple Development: Me (TEAM123456)"',
        '  3) 2222222222222222222222222222222222222222 "Developer ID Application: Me (TEAM123456)"',
        '     3 valid identities found',
      ].join('\n')
      expect(signingIdentity(() => listing)).toEqual({ id: 'ABCDEF0123456789ABCDEF0123456789ABCDEF01', label: 'Apple Development: Me (TEAM123456)', adhoc: false })
      expect(signingIdentity(() => '     0 valid identities found\n')).toEqual({ id: '-', label: 'ad hoc', adhoc: true })
      expect(signingIdentity(() => { throw new Error('no security') })).toEqual({ id: '-', label: 'ad hoc', adhoc: true })
      process.env['CODESIGN_IDENTITY'] = 'Developer ID Application: X (Y)'
      expect(signingIdentity(() => listing)).toEqual({ id: 'Developer ID Application: X (Y)', label: 'Developer ID Application: X (Y)', adhoc: false })
    } finally {
      if (saved === undefined) delete process.env['CODESIGN_IDENTITY']
      else process.env['CODESIGN_IDENTITY'] = saved
    }
  })
})

describe('launchEnv', () => {
  it('gives open (and so the dev app) only helperEnv names: no NODE_*, ELECTRON_*, DYLD_* or npm variables', () => {
    const env = launchEnv({
      PATH: '/usr/bin:/bin', HOME: '/Users/u', USER: 'u', LOGNAME: 'u', SHELL: '/bin/zsh', TMPDIR: '/tmp/', LANG: 'en_US.UTF-8',
      LC_ALL: 'C', NODE_ENV: 'development', NODE_OPTIONS: '--require x', NODE: '/n', ELECTRON_RUN_AS_NODE: '1',
      DYLD_INSERT_LIBRARIES: '/x', npm_lifecycle_event: 'dev', VSCODE_INJECTION: '1', lc_all: 'x',
    })
    expect(env).toEqual({ PATH: '/usr/bin:/bin', HOME: '/Users/u', USER: 'u', LOGNAME: 'u', SHELL: '/bin/zsh', TMPDIR: '/tmp/', LANG: 'en_US.UTF-8', LC_ALL: 'C' })
  })
})

describe('codesignArgs', () => {
  const devApp = path.join(ROOT, '.tmp-dist', 'electron-dev', 'Load Secrets Dev.app')
  const entitlements = (name: string): unknown => JSON.parse(spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(ROOT, 'packaging', 'entitlements', name)], { encoding: 'utf8' }).stdout)

  it('always hardens: app.plist with an identity, app-dev-adhoc.plist ad hoc (no library validation: an ad hoc Electron cannot load its framework under it)', () => {
    const withId = codesignArgs({ id: 'ABCDEF0123456789', label: 'Apple Development: x', adhoc: false }) as string[]
    expect(withId).toEqual(['--force', '--deep', '--options', 'runtime', '--entitlements', path.join(ROOT, 'packaging', 'entitlements', 'app.plist'),
      '--sign', 'ABCDEF0123456789', devApp])
    const adhoc = codesignArgs({ id: '-', label: 'ad hoc', adhoc: true }) as string[]
    expect(adhoc).toEqual(['--force', '--deep', '--options', 'runtime', '--entitlements', path.join(ROOT, 'packaging', 'entitlements', 'app-dev-adhoc.plist'),
      '--sign', '-', devApp])
  })

  it("app-dev-adhoc.plist is exactly allow-jit and disable-library-validation, the set the dev helper's pin requires; app.plist allow-jit only", () => {
    expect(entitlements('app-dev-adhoc.plist')).toEqual({ 'com.apple.security.cs.allow-jit': true, 'com.apple.security.cs.disable-library-validation': true })
    expect(entitlements('app.plist')).toEqual({ 'com.apple.security.cs.allow-jit': true })
    const swift = fs.readFileSync(path.join(ROOT, 'native', 'helper', 'Sources', 'Installation.swift'), 'utf8')
    const declared = /static let devAdhocEntitlements: \[String: Bool\] = \[([^\]]*)\]/.exec(swift)?.[1] ?? ''
    expect([...declared.matchAll(/"([^"]+)": true/g)].map(m => m[1]).sort())
      .toEqual(Object.keys(entitlements('app-dev-adhoc.plist') as object).sort())
  })
})

describe('the script refuses before starting anything', () => {
  const run = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'dev-app.mjs'), ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 20_000, env: { ...process.env, ...env },
  })

  it('the default vault, a long home, a bad port and an unknown flag', () => {
    const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-devhome-')))
    try {
      const vault = path.join(fakeHome, 'Library', 'Application Support', 'load-secrets')
      fs.mkdirSync(vault, { recursive: true })
      const before = fs.readdirSync(vault)
      for (const [args, message] of [
        [['--home', vault], 'Use a separate dev home, not the normal vault.'],
        [['--home', '/tmp/' + 'x'.repeat(100)], 'The dev home path is too long'],
        [['--port', '0'], '--port must be between 1 and 65535'],
        [['--bogus'], 'Unknown option or missing value: --bogus'],
      ] as const) {
        const r = run([...args], { HOME: fakeHome })
        expect(r.status).toBe(1)
        expect(r.stderr).toContain(message)
        expect(r.stdout).not.toContain('Vite:')
      }
      expect(fs.readdirSync(vault)).toEqual(before)
      expect(fs.existsSync('/tmp/' + 'x'.repeat(100))).toBe(false)
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true })
    }
  })
})
