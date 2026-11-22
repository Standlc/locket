/**
 * Install and Uninstall `secrets` Command (docs/electron-app.md §6.2), release builds only. No `electron` import: menu.ts
 * shows the outcome. The commands are built here (unit-tested) and run through /usr/bin/osascript `do shell script …
 * with administrator privileges`, which shows the system's administrator prompt.
 *
 * - The only variable is the launcher, derived from the real path of the running main executable
 *   (`BUNDLE/Contents/MacOS/Load Secrets` → `BUNDLE/Contents/Resources/bin/secrets`), never from input. A bundle path
 *   with a quote, a backslash or a control character (newlines included) is refused, so single-quoting it is exact in
 *   sh; the sh command is then escaped once for the AppleScript string literal.
 * - Install accepts only a bundle that stays where it is and that no other user can replace: an allowlist, since
 *   /usr/local/bin is on every user's PATH and the launcher is a script nothing verifies. The bundle's real parent is
 *   the real /Applications or the real ~/Applications (~ from the user database), it is not translocated by Gatekeeper
 *   (`/AppTranslocation/`, gone after logout), and every directory from / down to the launcher, and the launcher
 *   itself, is owned by root or this user and writable by neither other users nor a group (except wheel and admin,
 *   whose members can become root anyway: /Applications is root:admin 0775), and the parent's volume is not read-only
 *   (access(2) answers EROFS). Anything else (/tmp, /Users/Shared, a volume under /Volumes or mounted anywhere else, a
 *   folder another user can write) is MOVE_FIRST: the user moves the app to /Applications first. A copy that is
 *   deleted later leaves a link nobody else can fill, since only root, admins and this user write those directories.
 * - Install links /usr/local/bin/secrets → the launcher (creating /usr/local/bin when missing); an existing link is
 *   replaced, an existing regular file or directory is left alone.
 * - Uninstall removes /usr/local/bin/secrets only when it is a symlink into this bundle (checked again by the root
 *   shell, so it never removes anything else).
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bundleOfMainExecutable, layout } from '../../bundle.js'

export const LINK = '/usr/local/bin/secrets'
const OSASCRIPT = '/usr/bin/osascript'

export class InstallError extends Error {}

/** A path we can single-quote for sh and embed in an AppleScript string as is. */
export function quotable(p: string): boolean {
  return path.isAbsolute(p) && !/['"\\\u0000-\u001f\u007f]/.test(p)
}

/** BUNDLE and its launcher for the running app, or an InstallError. `realExecutable` is process.execPath's real path. */
export function installation(realExecutable: string): { bundle: string; launcher: string } {
  const bundle = bundleOfMainExecutable(realExecutable)
  if (bundle === null) throw new InstallError('Load Secrets is not running from Load Secrets.app.')
  if (!quotable(bundle)) throw new InstallError('The path of Load Secrets.app contains a quote, a backslash or a control character.')
  return { bundle, launcher: layout(bundle).launcher }
}

export const MOVE_FIRST = 'Move Load Secrets to the Applications folder and open it from there, then install the secrets command.'

/** What checkInstallable reads from the file system (unit-tested with fakes). */
export interface InstallFs {
  /** realpath(3), or null when it fails. */
  realpath(p: string): string | null
  /** lstat(2) owner, group and mode bits, or null when it fails. */
  owner(p: string): { uid: number; gid: number; mode: number } | null
  /** access(2) for writing answers EROFS (see readOnlyVolume). */
  readOnly(dir: string): boolean
  /** This user's id. */
  uid: number
  /** This user's home directory from the user database (not $HOME). */
  userHome: string
}

/**
 * access(2) for writing answers EROFS: the volume is read-only. A permission error is not that (a standard user cannot
 * write /Applications); the bundle's parent is probed, so App Management's protection of the bundle never answers.
 */
function readOnlyVolume(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.W_OK)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EROFS'
  }
}

export function systemFs(): InstallFs {
  return {
    realpath: p => { try { return fs.realpathSync.native(p) } catch { return null } },
    owner: p => { try { const st = fs.lstatSync(p); return { uid: st.uid, gid: st.gid, mode: st.mode } } catch { return null } },
    readOnly: readOnlyVolume,
    uid: process.getuid?.() ?? -1,
    userHome: os.userInfo().homedir,
  }
}

/** wheel and admin: their members can become root anyway. */
const ROOT_GROUPS: ReadonlySet<number> = new Set([0, 80])

/** Owned by root or `uid`, and writable by no other user and no group but wheel or admin. */
export function privateTo(o: { uid: number; gid: number; mode: number } | null, uid: number): boolean {
  if (o === null || (o.uid !== 0 && o.uid !== uid)) return false
  if ((o.mode & 0o002) !== 0) return false
  return (o.mode & 0o020) === 0 || ROOT_GROUPS.has(o.gid)
}

/** Throws MOVE_FIRST unless `bundle` (a real path) may be linked from /usr/local/bin (see the header). */
export function checkInstallable(bundle: string, fsx: InstallFs = systemFs()): void {
  if (/\/AppTranslocation\//i.test(bundle)) throw new InstallError(MOVE_FIRST)
  const parent = path.dirname(bundle)
  const folders = ['/Applications', path.join(fsx.userHome, 'Applications')].map(p => fsx.realpath(p))
  if (!folders.includes(parent)) throw new InstallError(MOVE_FIRST)
  const launcher = layout(bundle).launcher
  for (let p = launcher; ; p = path.dirname(p)) {
    if (!privateTo(fsx.owner(p), fsx.uid)) throw new InstallError(MOVE_FIRST)
    if (p === '/') break
  }
  if (fsx.readOnly(parent)) throw new InstallError(MOVE_FIRST)
}

export function installShell(launcher: string): string {
  if (!quotable(launcher)) throw new InstallError('unsafe launcher path')
  return `/bin/mkdir -p /usr/local/bin && if [ -e ${LINK} ] && [ ! -L ${LINK} ]; then echo '${LINK} exists and is not a link' >&2; exit 3; fi && /bin/ln -sfn '${launcher}' ${LINK}`
}

export function uninstallShell(bundle: string): string {
  if (!quotable(bundle)) throw new InstallError('unsafe bundle path')
  return `[ -L ${LINK} ] && case "$(/usr/bin/readlink ${LINK})" in '${bundle}/'*) /bin/rm -f ${LINK} ;; *) exit 3 ;; esac`
}

/** An AppleScript string literal. */
export function appleScriptString(s: string): string {
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new InstallError('the command cannot be embedded in AppleScript')
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
}

/** osascript's argv for one shell command run as an administrator. */
export function osascriptArgs(shell: string): string[] {
  return ['-e', `do shell script ${appleScriptString(shell)} with administrator privileges`]
}

/** /usr/local/bin/secrets is a symlink into `bundle` (an absolute or relative target). */
export function linkedInto(bundle: string, link = LINK): boolean {
  try {
    if (!fs.lstatSync(link).isSymbolicLink()) return false
    const target = path.resolve(path.dirname(link), fs.readlinkSync(link))
    return target.startsWith(bundle + path.sep)
  } catch {
    return false
  }
}

function runAsAdmin(shell: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(OSASCRIPT, osascriptArgs(shell), { timeout: 120_000 }, (err, _stdout, stderr) => {
      if (err === null) return resolve()
      // -128: the user cancelled the administrator prompt.
      if (/-128\)/.test(String(stderr))) return reject(new InstallError('cancelled'))
      reject(new InstallError(String(stderr).trim().split('\n').pop() || 'the command failed'))
    })
  })
}

export async function installCommand(realExecutable: string): Promise<string> {
  const { bundle, launcher } = installation(realExecutable)
  if (!fs.existsSync(launcher)) throw new InstallError('This copy of Load Secrets has no secrets launcher.')
  checkInstallable(bundle)
  await runAsAdmin(installShell(launcher))
  return `${LINK} now runs ${launcher}.`
}

export async function uninstallCommand(realExecutable: string): Promise<string> {
  const { bundle } = installation(realExecutable)
  if (!linkedInto(bundle)) throw new InstallError(`${LINK} is not a link to this copy of Load Secrets.`)
  await runAsAdmin(uninstallShell(bundle))
  return `${LINK} was removed.`
}
