/** The app's command-line rules (src/app/main/args.ts; docs/electron-app.md §5.2, §7.2), with home.ts's default-home check. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { flagName, isSerial, parseDevArgs, parseReleaseArgs, parseTestArgs } from '../../src/app/main/args.js'
import { isDefaultHome } from '../../src/app/main/home.js'

const BUILD = '/repo/.tmp-dist/electron-dev/build'
const ctx = { appPath: BUILD, isDefaultHome: (h: string) => h === '/Users/me/Library/Application Support/load-secrets' }
const LOADER = '/repo/node_modules/playwright-core/lib/server/electron/loader.js'
const URL = 'http://127.0.0.1:5173/dev.html'

describe('release builds', () => {
  it('accept nothing, --home ABS and a -psn_ serial, each once, in any order', () => {
    expect(parseReleaseArgs([])).toEqual({ ok: true, args: { home: null, devUrl: null, offscreen: false } })
    expect(parseReleaseArgs(['--home', '/h'])).toEqual({ ok: true, args: { home: '/h', devUrl: null, offscreen: false } })
    expect(parseReleaseArgs(['-psn_0_12345', '--home', '/h']).ok).toBe(true)
    expect(parseReleaseArgs(['--home', '/h', '-psn_0_1']).ok).toBe(true)
  })

  it.each([
    [['--home'], '--home'],
    [['--home', 'relative'], '--home'],
    [['--home', '/a', '--home', '/b'], '--home'],
    [['--home=/h'], '--home'],
    [['-psn_0_1', '-psn_0_2'], '-psn_'],
    [['-psn_x'], '-psn_'],
    [['--remote-debugging-port=9222'], '--remote-debugging-port'],
    [['--remote-debugging-pipe'], '--remote-debugging-pipe'],
    [['--inspect'], '--inspect'],
    [['--inspect-brk=0'], '--inspect-brk'],
    [['--js-flags=--allow-natives-syntax'], '--js-flags'],
    [['--user-data-dir=/tmp/x'], '--user-data-dir'],
    [['--enable-logging'], '--enable-logging'],
    [['--offscreen'], '--offscreen'],
    [['--dev-url', URL], '--dev-url'],
    [['-NSDocumentRevisionsDebugMode', 'YES'], '-NSDocumentRevisionsDebugMode'],
    [['/some/app'], '<positional>'],
    [['--home', '/h', 'extra'], '<positional>'],
  ])('refuse %j, naming %s', (argv, flag) => {
    expect(parseReleaseArgs(argv)).toMatchObject({ ok: false, flag })
  })
})

describe('dev builds', () => {
  it('accept exactly <build> --home ABS [--dev-url URL]', () => {
    expect(parseDevArgs([BUILD, '--home', '/tmp/h'], ctx)).toEqual({ ok: true, args: { home: '/tmp/h', devUrl: null, offscreen: false } })
    expect(parseDevArgs([BUILD, '--home', '/tmp/h', '--dev-url', URL], ctx))
      .toEqual({ ok: true, args: { home: '/tmp/h', devUrl: { url: URL, origin: 'http://127.0.0.1:5173' }, offscreen: false } })
  })

  it.each([
    [[], '<missing>'],
    [['/elsewhere', '--home', '/tmp/h'], '<positional>'],
    [[BUILD + '/', '--home', '/tmp/h'], '<positional>'],
    [[BUILD], '<missing>'],
    [[BUILD, '--dev-url', URL, '--home', '/tmp/h'], '--dev-url'],
    [[BUILD, '--home', 'rel'], '--home'],
    [[BUILD, '--home', '/tmp/h', '--offscreen'], '--offscreen'],
    [[BUILD, '--home', '/tmp/h', '--dev-url', 'http://localhost:5173/dev.html'], '--dev-url'],
    [[BUILD, '--home', '/tmp/h', '--dev-url', 'http://user@127.0.0.1:5173/dev.html'], '--dev-url'],
    [[BUILD, '--home', '/tmp/h', '--dev-url', 'https://127.0.0.1:5173/dev.html'], '--dev-url'],
    [[BUILD, '--home', '/tmp/h', '--dev-url', URL, '--inspect'], '--dev-url'],
    [[BUILD, '--home', '/tmp/h', '-psn_0_1'], '-psn_'],
    [[BUILD, '--home', '/Users/me/Library/Application Support/load-secrets'], '--home'],
    [[BUILD, '--home', '/Users/me/Library/Application Support/load-secrets', '--dev-url', URL], '--home'],
  ])('refuse %j, naming %s', (argv, flag) => {
    expect(parseDevArgs(argv, ctx)).toMatchObject({ ok: false, flag })
  })
})

describe('test builds', () => {
  it('need <build>, --home and --offscreen; --dev-url is optional; any order after <build>', () => {
    expect(parseTestArgs([BUILD, '--home', '/tmp/h', '--offscreen'], ctx)).toEqual({ ok: true, args: { home: '/tmp/h', devUrl: null, offscreen: true } })
    expect(parseTestArgs([BUILD, '--offscreen', '--dev-url', URL, '--home', '/tmp/h'], ctx)).toMatchObject({ ok: true, args: { offscreen: true, devUrl: { url: URL } } })
  })

  it("accept Playwright's launcher prefix only in its exact form and place", () => {
    expect(parseTestArgs(['-r', LOADER, '--inspect=0', '--remote-debugging-port=0', BUILD, '--home', '/tmp/h', '--offscreen'], ctx).ok).toBe(true)
    expect(parseTestArgs(['-r', '/tmp/evil.js', '--inspect=0', '--remote-debugging-port=0', BUILD, '--home', '/tmp/h', '--offscreen'], ctx).ok).toBe(false)
    expect(parseTestArgs(['-r', LOADER, '--inspect=9229', '--remote-debugging-port=0', BUILD, '--home', '/tmp/h', '--offscreen'], ctx).ok).toBe(false)
    expect(parseTestArgs([BUILD, '--home', '/tmp/h', '--offscreen', '--remote-debugging-port=0'], ctx)).toMatchObject({ ok: false, flag: '--remote-debugging-port' })
    expect(parseTestArgs([BUILD, '--home', '/tmp/h', '--offscreen', '--inspect=0'], ctx)).toMatchObject({ ok: false, flag: '--inspect' })
  })

  it.each([
    [[BUILD, '--home', '/tmp/h'], '--offscreen'],
    [[BUILD, '--offscreen'], '--home'],
    [[BUILD, '--home', '/tmp/h', '--offscreen', '--offscreen'], '--offscreen'],
    [[BUILD, '--home', '/tmp/h', '--home', '/tmp/i', '--offscreen'], '--home'],
    [[BUILD, '--home', '/tmp/h', '--offscreen', '--dev-url', 'http://127.0.0.1:0/dev.html'], '--dev-url'],
    [['/other', '--home', '/tmp/h', '--offscreen'], '<positional>'],
    [[BUILD, '--home', '/Users/me/Library/Application Support/load-secrets', '--offscreen'], '--home'],
  ])('refuse %j, naming %s', (argv, flag) => {
    expect(parseTestArgs(argv, ctx)).toMatchObject({ ok: false, flag })
  })
})

describe('helpers', () => {
  it('isSerial is -psn_ and digits or underscores only', () => {
    expect(isSerial('-psn_0_12345')).toBe(true)
    expect(isSerial('-psn_')).toBe(false)
    expect(isSerial('-psn_1a')).toBe(false)
  })

  it('flagName never returns a value', () => {
    expect(flagName('--js-flags=--expose-gc')).toBe('--js-flags')
    expect(flagName('/Users/me/secret-path')).toBe('<positional>')
    expect(flagName('--\u0000bad')).toBe('<unprintable>')
    expect(flagName('-psn_0_1')).toBe('-psn_')
    expect(flagName(undefined)).toBe('<missing>')
  })
})

describe('the default home through home.ts (case-insensitive canonical paths)', () => {
  it('test and dev builds refuse case variants of the default home, created or not', () => {
    const saved = process.env['HOME']
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ls-args-')))
    process.env['HOME'] = root
    const real = { appPath: BUILD, isDefaultHome }
    try {
      const variants = [
        path.join(root, 'library', 'application support', 'LOAD-SECRETS'),
        path.join(root, 'Library', 'Application Support', 'load-secrets') + '/',
        `${root}//Library/Application Support/./load-secrets`,
      ]
      for (const created of [false, true]) {
        if (created) fs.mkdirSync(path.join(root, 'Library', 'Application Support', 'load-secrets'), { recursive: true })
        for (const home of variants) {
          expect(parseTestArgs([BUILD, '--home', home, '--offscreen'], real)).toMatchObject({ ok: false, flag: '--home' })
          expect(parseDevArgs([BUILD, '--home', home, '--dev-url', URL], real)).toMatchObject({ ok: false, flag: '--home' })
        }
      }
      expect(parseTestArgs([BUILD, '--home', path.join(root, 'h'), '--offscreen'], real)).toMatchObject({ ok: true })
    } finally {
      if (saved === undefined) delete process.env['HOME']
      else process.env['HOME'] = saved
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
