/**
 * The home the app serves (0.4 HomePaths in Options.swift) and Electron's userData inside it (docs/electron-app.md
 * §7.2). No `electron` import: unit-tested under vitest.
 *
 * - The default home is `~/Library/Application Support/locket`. Without --home (a Finder or Dock launch, a Squirrel
 *   relaunch), the app opens it with `~` the user's home directory from the user database (accountDefaultHome),
 *   never $HOME: `open --env HOME=/tmp/x -a Locket` must not move the app to another vault. LOCKET_HOME is not
 *   consulted: the app takes any other home from --home only (the CLI passes it, from LOCKET_HOME or $HOME).
 * - shownVault: the account's default home (by real path) is not named on screen; any other home is, by its real path
 *   (contracts.ts shownText), in the window title, a badge in the window and the unlock and setup screens
 *   and sheets (main.ts passes it on).
 * - isDefaultHome compares canonical paths (0.4 compared realpath(3) results): realpath(3) of the path as given, which
 *   gives the on-disk case (Node's JS realpath keeps the typed case) and resolves a link before the `..` after it, as
 *   the kernel does; for a path that does not exist yet, realpath(3) of its nearest existing prefix (the path as given,
 *   cut at a `/`) followed by the rest, normalized, a dangling link on the way followed to its target. Then without
 *   case and normalization: APFS folds case fully (`ſ` is `s`) and ignores the Unicode normalization form; folding
 *   more than APFS only refuses more, as a case-sensitive volume would. It is the default home under $HOME or under
 *   the user's home directory from the user database (a $HOME set for one launch must not hide the real vault).
 * - main.ts checks the prepared real home again in dev and test builds and exits before the lock, the socket or the
 *   agent when it is the default home, whatever spelling reached it.
 * - prepareHome: absolute, created 0700 when missing, resolved to its real path (realpath(3)), a directory owned by
 *   this user, and chmod 0700 when group or other bits are set.
 * - prepareAppData: `<home>/app` (userData, where Electron keeps its single instance lock), a real directory (not a
 *   symlink) owned by this user, 0700.
 * - The socket paths must fit sun_path (103 bytes and a NUL).
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { defaultVaultHome } from '../../paths.js'
import { shownText } from '../contracts.js'

export class HomeError extends Error {}

/** sun_path is 104 bytes on macOS, NUL included. */
export const MAX_SOCKET_PATH = 103

function userHome(): string {
  const env = process.env['HOME'] ?? ''
  return env.startsWith('/') ? env : os.userInfo().homedir
}

/** The default home under $HOME when it is absolute (as the CLI's paths.ts homeDir finds it); isDefaultHome counts it. */
export function defaultHome(): string {
  return defaultVaultHome(userHome())
}

/** The default home under the user database's home directory: what the app opens without --home. Throws without one. */
export function accountDefaultHome(): string {
  return defaultVaultHome(os.userInfo().homedir)
}

/** The prepared (real) home is the account's default home: the vault a normal Finder launch opens. */
export function isAccountDefaultHome(preparedHome: string): boolean {
  try {
    return fs.realpathSync.native(accountDefaultHome()) === preparedHome
  } catch {
    return false
  }
}

/** Squirrel relaunches without --home. Only the vault opened by a normal Finder launch owns updates. */
export function isUpdateHome(preparedHome: string): boolean {
  return isAccountDefaultHome(preparedHome)
}

/**
 * What the window names of the vault it serves: null for the account's default home, else the real path as
 * contracts.ts shownText shows it, so the path cannot hide or reorder characters. Two separate paths can still look
 * alike (look-alike letters, combining marks), but every vault other than the default one is named as separate.
 */
export function shownVault(preparedHome: string): string | null {
  return isAccountDefaultHome(preparedHome) ? null : shownText(preparedHome)
}

/** The kernel's limit on links followed in one lookup (MAXSYMLINKS). */
const MAX_LINKS = 32

/** Where the link `p` points, as a path to look up (relative targets from the link's directory), or null. */
function linkTarget(p: string): string | null {
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return null
    const target = fs.readlinkSync(p)
    return target.startsWith('/') ? target : `${path.dirname(p)}/${target}`
  } catch {
    return null
  }
}

/**
 * realpath(3) of `p` as given (the kernel resolves each link before a `..` that follows it), or of its nearest
 * existing prefix followed by the rest of `p` (normalized: what does not exist yet holds no link). A dangling link on
 * the way is followed to its target, as mkdir(2) of `link/` does on macOS (it creates the target). A relative `p` is
 * taken from the working directory, unnormalized.
 */
export function canonicalPath(p: string, links = 0): string {
  let dir = p.startsWith('/') ? p : `${process.cwd()}/${p}`
  const rest: string[] = []
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(dir), ...rest)
    } catch {
      const trimmed = dir.replace(/\/+$/, '')
      if (trimmed === '') return path.join('/', ...rest)
      const target = links < MAX_LINKS ? linkTarget(trimmed) : null
      if (target !== null) return canonicalPath([target, ...rest].join('/'), links + 1)
      const cut = trimmed.lastIndexOf('/')
      rest.unshift(trimmed.slice(cut + 1))
      dir = trimmed.slice(0, cut) || '/'
    }
  }
}

/** A name compared as APFS compares names by default, or more loosely: full case folding, any normalization form. */
export function foldedName(s: string): string {
  return s.normalize('NFD').toUpperCase().toLowerCase().normalize('NFC')
}

/** The same directory on a case-insensitive volume (APFS's default). */
export function samePath(a: string, b: string): boolean {
  return foldedName(canonicalPath(a)) === foldedName(canonicalPath(b))
}

/** The default home, under $HOME or under the user's home directory from the user database (when there is one). */
export function isDefaultHome(home: string): boolean {
  if (samePath(home, defaultHome())) return true
  let userDb: string
  try {
    userDb = os.userInfo().homedir
  } catch {
    return false
  }
  return userDb.startsWith('/') && samePath(home, defaultVaultHome(userDb))
}

function uid(): number {
  return process.getuid?.() ?? -1
}

/** Creates the home (0700) when missing, then requires a private directory of this user. Returns its real path. */
export function prepareHome(raw: string): string {
  if (!raw.startsWith('/')) throw new HomeError('--home must be absolute')
  try {
    fs.mkdirSync(raw, 0o700)
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code
    if (code === 'ENOENT') fs.mkdirSync(raw, { recursive: true, mode: 0o700 })
    else if (code !== 'EEXIST') throw new HomeError(`home: ${code ?? 'error'}`)
  }
  let real: string
  try {
    real = fs.realpathSync.native(raw)
  } catch (e) {
    throw new HomeError(`home: ${(e as NodeJS.ErrnoException).code ?? 'error'}`)
  }
  const st = fs.statSync(real)
  if (!st.isDirectory()) throw new HomeError('home is not a directory')
  if (st.uid !== uid()) throw new HomeError('home is owned by another user')
  if ((st.mode & 0o077) !== 0) fs.chmodSync(real, 0o700)
  return real
}

/** `<home>/app` for app.setPath('userData'), created 0700. `home` is prepareHome's real path. */
export function prepareAppData(home: string): string {
  const dir = path.join(home, 'app')
  try {
    fs.mkdirSync(dir, 0o700)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new HomeError(`app data: ${(e as NodeJS.ErrnoException).code ?? 'error'}`)
  }
  const st = fs.lstatSync(dir)
  if (!st.isDirectory()) throw new HomeError('app data is not a directory')
  if (st.uid !== uid()) throw new HomeError('app data is owned by another user')
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700)
  return dir
}

/** The home is still a directory of this user with no group or other access (host.ts checks it per connection). */
export function homeIsPrivate(home: string): boolean {
  try {
    const st = fs.lstatSync(home)
    return st.isDirectory() && st.uid === uid() && (st.mode & 0o777) === 0o700
  } catch {
    return false
  }
}

export function socketPathFits(p: string): boolean {
  return Buffer.byteLength(p) <= MAX_SOCKET_PATH
}
