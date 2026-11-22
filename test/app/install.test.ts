/**
 * Install and Uninstall `secrets` Command (src/app/main/install.ts; docs/electron-app.md §6.2): the command
 * construction only. Nothing here runs osascript or touches /usr/local/bin.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { MOVE_FIRST, appleScriptString, checkInstallable, installShell, installation, linkedInto, osascriptArgs, privateTo, quotable, systemFs, uninstallShell } from '../../src/app/main/install.js'
import type { InstallFs } from '../../src/app/main/install.js'

const BUNDLE = '/Applications/Load Secrets.app'
const EXE = `${BUNDLE}/Contents/MacOS/Load Secrets`
const LAUNCHER = `${BUNDLE}/Contents/Resources/bin/secrets`

describe('installation', () => {
  it('derives the launcher from the running main executable only', () => {
    expect(installation(EXE)).toEqual({ bundle: BUNDLE, launcher: LAUNCHER })
    expect(() => installation('/Applications/Other.app/Contents/MacOS/Load Secrets')).toThrow('not running from Load Secrets.app')
    expect(() => installation('/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')).toThrow('not running from Load Secrets.app')
  })

  it.each(["/Users/o'brien/Load Secrets.app", '/a"b/Load Secrets.app', '/a\\b/Load Secrets.app', '/a\nb/Load Secrets.app', '/a\u0007/Load Secrets.app'])('refuses %j', bundle => {
    expect(quotable(bundle)).toBe(false)
    expect(() => installation(`${bundle}/Contents/MacOS/Load Secrets`)).toThrow('quote, a backslash or a control character')
  })

  it('accepts spaces, dollars, backticks and globs (single-quoted for sh)', () => {
    expect(quotable('/Users/me/My $HOME `x` [a]*/Load Secrets.app')).toBe(true)
  })
})

describe('checkInstallable', () => {
  const ME = 502
  const OTHER = 503
  const DIR = 0o040755
  const FILE = 0o100755
  type Entry = [uid: number, gid: number, mode: number]
  /** The path components of the launcher below `bundle`, each [uid, gid, mode]. */
  const app = (bundle: string, owner: Entry = [ME, 80, DIR], launcher: Entry = [ME, 80, FILE]): Record<string, Entry> => ({
    [bundle]: owner, [`${bundle}/Contents`]: owner, [`${bundle}/Contents/Resources`]: owner, [`${bundle}/Contents/Resources/bin`]: owner,
    [`${bundle}/Contents/Resources/bin/secrets`]: launcher,
  })
  /** This Mac's layout as lstat(2) sees it: / and /Applications (root:admin 0775), the user's home and folders. */
  const base: Record<string, Entry> = {
    '/': [0, 0, DIR], '/Applications': [0, 80, 0o040775], '/Users': [0, 80, DIR], '/Users/me': [ME, 20, 0o040750],
    '/Users/me/Applications': [ME, 20, DIR], '/Users/Shared': [0, 0, 0o041777], '/private': [0, 0, DIR], '/private/tmp': [0, 0, 0o041777],
    '/private/var': [0, 0, DIR], '/Volumes': [0, 0, DIR], '/Volumes/Load Secrets': [ME, 20, DIR], '/Users/me/mnt': [ME, 20, DIR],
    '/private/tmp/m': [ME, 0, DIR],
  }
  function fakeFs(entries: Record<string, Entry>, o: { real?: Record<string, string>; readOnly?: string[]; probed?: string[] } = {}): InstallFs {
    return {
      realpath: p => o.real?.[p] ?? (p in entries ? p : null),
      owner: p => { const e = entries[p]; return e === undefined ? null : { uid: e[0], gid: e[1], mode: e[2] } },
      readOnly: dir => { o.probed?.push(dir); return o.readOnly?.includes(dir) ?? false },
      uid: ME,
      userHome: '/Users/me',
    }
  }
  const accepted = (bundle: string, f: InstallFs): boolean => {
    try {
      checkInstallable(bundle, f)
      return true
    } catch (e) {
      expect((e as Error).message).toBe(MOVE_FIRST)
      return false
    }
  }

  it('accepts a bundle directly in /Applications or ~/Applications, owned by this user or root', () => {
    const probed: string[] = []
    expect(accepted(BUNDLE, fakeFs({ ...base, ...app(BUNDLE) }, { probed }))).toBe(true)
    expect(probed).toEqual(['/Applications'])
    expect(accepted(BUNDLE, fakeFs({ ...base, ...app(BUNDLE, [0, 80, DIR], [0, 0, FILE]) }))).toBe(true)
    const mine = '/Users/me/Applications/Load Secrets.app'
    expect(accepted(mine, fakeFs({ ...base, ...app(mine, [ME, 20, DIR], [ME, 20, FILE]) }))).toBe(true)
    expect(MOVE_FIRST).toContain('Applications folder')
  })

  it('refuses /tmp, /Users/Shared, /Volumes, a custom mount point, a translocated bundle and any other folder: move it first', () => {
    for (const bundle of [
      '/private/tmp/Load Secrets.app',
      '/Users/Shared/Load Secrets.app',
      '/Volumes/Load Secrets/Load Secrets.app',
      '/private/tmp/m/Load Secrets.app',
      '/Users/me/mnt/Load Secrets.app',
      '/private/var/folders/x1/abc/T/AppTranslocation/0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0/d/Load Secrets.app',
      '/Applications/Utilities/Load Secrets.app',
      '/Users/me/Load Secrets.app',
      '/Users/me/Downloads/Load Secrets.app',
    ]) {
      expect({ bundle, accepted: accepted(bundle, fakeFs({ ...base, ...app(bundle) })) }).toEqual({ bundle, accepted: false })
    }
  })

  it('compares real paths: a ~/Applications that is a link into /tmp is refused by its ancestors', () => {
    const bundle = '/private/tmp/apps/Load Secrets.app'
    const f = fakeFs({ ...base, '/private/tmp/apps': [ME, 20, DIR], ...app(bundle) }, { real: { '/Users/me/Applications': '/private/tmp/apps' } })
    expect(accepted(bundle, f)).toBe(false)
    // A real /Applications elsewhere: the bundle must sit in that one.
    const moved = fakeFs({ ...base, ...app(BUNDLE) }, { real: { '/Applications': '/System/Volumes/Data/Applications' } })
    expect(accepted(BUNDLE, moved)).toBe(false)
  })

  it('refuses a launcher, or a directory on its way, that another user or a group can write, or that another user owns', () => {
    const cases: Record<string, Entry>[] = [
      { ...base, ...app(BUNDLE), [`${BUNDLE}/Contents/Resources/bin`]: [ME, 20, 0o040775] },
      { ...base, ...app(BUNDLE), [`${BUNDLE}/Contents/Resources/bin/secrets`]: [ME, 80, 0o100757] },
      { ...base, ...app(BUNDLE), [`${BUNDLE}/Contents`]: [OTHER, 20, DIR] },
      { ...base, ...app(BUNDLE, [OTHER, 80, DIR], [OTHER, 80, FILE]) },
      { ...base, ...app(BUNDLE), '/Applications': [0, 20, 0o040775] },
      { ...base, ...app(BUNDLE), '/': [0, 0, 0o040777] },
    ]
    for (const [i, entries] of cases.entries()) expect({ i, accepted: accepted(BUNDLE, fakeFs(entries)) }).toEqual({ i, accepted: false })
    const missing = { ...base, ...app(BUNDLE) }
    delete missing[`${BUNDLE}/Contents/Resources/bin/secrets`]
    expect(accepted(BUNDLE, fakeFs(missing))).toBe(false)
  })

  it('refuses a read-only volume (access(2) EROFS of the parent only)', () => {
    expect(accepted(BUNDLE, fakeFs({ ...base, ...app(BUNDLE) }, { readOnly: ['/Applications'] }))).toBe(false)
  })

  it('privateTo: root or this user, writable by no other user and no group but wheel or admin', () => {
    expect(privateTo({ uid: 0, gid: 80, mode: 0o040775 }, ME)).toBe(true)
    expect(privateTo({ uid: 0, gid: 0, mode: 0o040775 }, ME)).toBe(true)
    expect(privateTo({ uid: ME, gid: 20, mode: 0o040755 }, ME)).toBe(true)
    expect(privateTo({ uid: ME, gid: 20, mode: 0o040775 }, ME)).toBe(false)
    expect(privateTo({ uid: 0, gid: 0, mode: 0o041777 }, ME)).toBe(false)
    expect(privateTo({ uid: OTHER, gid: 20, mode: 0o040755 }, ME)).toBe(false)
    expect(privateTo(null, ME)).toBe(false)
  })

  it('on this Mac: /Applications passes, /tmp and /Users/Shared do not; EROFS only reads as read-only', () => {
    const real = systemFs()
    expect(privateTo(real.owner('/Applications'), real.uid)).toBe(true)
    expect(privateTo(real.owner('/'), real.uid)).toBe(true)
    expect(privateTo(real.owner('/private/tmp'), real.uid)).toBe(false)
    expect(privateTo(real.owner('/Users/Shared'), real.uid)).toBe(false)
    expect(real.realpath('/tmp')).toBe('/private/tmp')
    // The sealed system volume answers EPERM (SIP), /tmp is writable; neither is EROFS.
    expect(real.readOnly('/System/Library')).toBe(false)
    expect(real.readOnly(os.tmpdir())).toBe(false)
    expect(() => checkInstallable(path.join(os.tmpdir(), 'Load Secrets.app'))).toThrow(MOVE_FIRST)
  })
})

describe('the commands', () => {
  it('install links /usr/local/bin/secrets to the single-quoted launcher, never over a regular file', () => {
    expect(installShell(LAUNCHER)).toBe(
      "/bin/mkdir -p /usr/local/bin && if [ -e /usr/local/bin/secrets ] && [ ! -L /usr/local/bin/secrets ]; then echo '/usr/local/bin/secrets exists and is not a link' >&2; exit 3; fi"
      + " && /bin/ln -sfn '/Applications/Load Secrets.app/Contents/Resources/bin/secrets' /usr/local/bin/secrets")
    expect(() => installShell("/x'y")).toThrow('unsafe')
  })

  it('uninstall removes the link only when it points into this bundle', () => {
    expect(uninstallShell(BUNDLE)).toBe(
      `[ -L /usr/local/bin/secrets ] && case "$(/usr/bin/readlink /usr/local/bin/secrets)" in '/Applications/Load Secrets.app/'*) /bin/rm -f /usr/local/bin/secrets ;; *) exit 3 ;; esac`)
    expect(() => uninstallShell('/a"b')).toThrow('unsafe')
  })

  it('osascript gets one -e with the command as an escaped AppleScript string', () => {
    expect(appleScriptString('a "b" \\c')).toBe('"a \\"b\\" \\\\c"')
    expect(() => appleScriptString('a\nb')).toThrow('cannot be embedded')
    const args = osascriptArgs(uninstallShell(BUNDLE))
    expect(args[0]).toBe('-e')
    expect(args).toHaveLength(2)
    expect(args[1]).toBe(`do shell script "[ -L /usr/local/bin/secrets ] && case \\"$(/usr/bin/readlink /usr/local/bin/secrets)\\" in '/Applications/Load Secrets.app/'*) /bin/rm -f /usr/local/bin/secrets ;; *) exit 3 ;; esac" with administrator privileges`)
  })
})

describe('linkedInto', () => {
  it('is true only for a symlink resolving inside the bundle', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-link-'))
    try {
      const link = path.join(dir, 'secrets')
      fs.symlinkSync(LAUNCHER, link)
      expect(linkedInto(BUNDLE, link)).toBe(true)
      expect(linkedInto('/Applications/Load Secrets.app.old', link)).toBe(false)
      expect(linkedInto('/Applications/Load', link)).toBe(false)
      fs.rmSync(link)
      fs.writeFileSync(link, '')
      expect(linkedInto(BUNDLE, link)).toBe(false)
      expect(linkedInto(BUNDLE, path.join(dir, 'missing'))).toBe(false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
