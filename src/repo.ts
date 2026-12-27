/**
 * Git repository identity without running git. Owner: scopes/resolve module.
 * Walk up from cwd to the nearest `.git` (dir or file). A `.git` file (worktree) contains `gitdir: <path>`;
 * `<path>/commondir` holds the common dir (relative to <path>, or absolute). `root` = realpath of the directory
 * that holds that `.git`. Identity = normalized `[remote "origin"] url` from `<common>/config`, else
 * `dir:<realpath common dir>`. Returns null when no `.git` is found up to the filesystem root. Never throws
 * on unreadable/garbled git metadata: falls back to the `dir:` form or null.
 *
 * Ownership: the identity is whatever these files say, so only the current user may say it. As in Git's ownership
 * check (ensure_valid_ownership, which `safe.directory` relaxes), the folder holding `.git`, the `.git` entry and the
 * gitdir (the `.git` directory, or the `gitdir:` target of a `.git` file) must belong to the current user. Locket
 * also requires this of the common directory. The `commondir` and `config` files inside them may belong to the user
 * or to root (uid 0), since `sudo git config` and the like rewrite `config` as root; Git does not check them. Git
 * checks a symbolic link itself; Locket checks the link and what it points to. Files are read only when regular (a
 * FIFO is opened without blocking and skipped) and are checked on the open handle, so they cannot be swapped after
 * the check. The folder check stops a `.git` file hard-linked into another account's folder. When a piece belongs to
 * someone else, the result is null, "no repository", and the walk stops there: a `.git` another account planted in
 * /tmp or /Users/Shared gives no folder below it an identity, and no repository further up is used instead. A
 * repository the user owns further down still has its own identity. Missing files keep their fallbacks above. Unlike
 * Git, Locket reads no `safe.directory` exception, and when run as root it does not use SUDO_UID to accept the
 * invoking user's repositories. This makes the identity the user's own claim, not an authenticated one: a checkout
 * the user unpacked can still name any origin, so scope rules only select a project and never authorize a request
 * (ARCHITECTURE §9.1).
 */
import fs from 'node:fs/promises'
import { constants, type Stats } from 'node:fs'
import path from 'node:path'
import type { RepoIdentity } from './types.js'

/** Thrown inside identityFor when git metadata belongs to someone else; detectRepo answers null. */
class ForeignMetadata extends Error {}

/**
 * Whose git metadata is accepted: `uid`, the current user's (null where there is none: no checks), and `uidOf`, which
 * reads the owner from a stat (tests replace it, since they cannot chown a file to root or to another account).
 */
interface Owner {
  uid: number | null
  uidOf: (st: Stats) => number
}

/** The current user's uid, or null where there is none (checks are then skipped). */
function currentUid(): number | null {
  return typeof process.getuid === 'function' ? process.getuid() : null
}

/** ForeignMetadata unless `st` belongs to the user, or, when `orRoot`, to root (uid 0). */
function assertOwned(st: Stats, owner: Owner, orRoot: boolean): void {
  if (owner.uid === null) return
  const uid = owner.uidOf(st)
  if (uid !== owner.uid && !(orRoot && uid === 0)) throw new ForeignMetadata()
}

/**
 * stat of `p` when it exists: a symbolic link must be the user's, and so must its target. null when it is missing
 * or dangling; ForeignMetadata when someone else owns either.
 */
async function ownedStat(p: string, owner: Owner): Promise<Stats | null> {
  let link: Stats
  try {
    link = await fs.lstat(p)
  } catch {
    return null
  }
  assertOwned(link, owner, false)
  if (!link.isSymbolicLink()) return link
  let target: Stats
  try {
    target = await fs.stat(p)
  } catch {
    return null
  }
  assertOwned(target, owner, false)
  return target
}

/**
 * Text of a regular file the user owns, or, when `orRoot`, root owns (the link, when `p` is one, and the opened file,
 * checked with fstat on the handle). null when it is missing, unreadable or not a regular file (never blocks on a
 * FIFO); ForeignMetadata when someone else owns it. A file that is not a link is opened with O_NOFOLLOW, so it cannot
 * become one in between.
 */
async function readOwnedText(p: string, owner: Owner, orRoot: boolean): Promise<string | null> {
  let link: Stats
  try {
    link = await fs.lstat(p)
  } catch {
    return null
  }
  assertOwned(link, owner, orRoot)
  let handle: fs.FileHandle
  try {
    handle = await fs.open(p, constants.O_RDONLY | constants.O_NONBLOCK | (link.isSymbolicLink() ? 0 : constants.O_NOFOLLOW))
  } catch {
    return null
  }
  try {
    const st = await handle.stat()
    assertOwned(st, owner, orRoot)
    if (!st.isFile()) return null
    return await handle.readFile('utf8')
  } catch (e) {
    if (e instanceof ForeignMetadata) throw e
    return null
  } finally {
    await handle.close().catch(() => undefined)
  }
}

/** realpath, or the resolved path when the target does not exist / cannot be resolved. */
async function realpathOrResolve(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

/** The `gitdir: <path>` target of a `.git` file, resolved against the file's directory; null when garbled. */
function parseGitdirFile(text: string, baseDir: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const m = /^gitdir:\s*(.+?)\s*$/.exec(raw)
    if (m && m[1] && m[1].length > 0) return path.resolve(baseDir, m[1])
  }
  return null
}

/**
 * Minimal git-config reader: the first `url` in `[remote "origin"]`. Section and key names are
 * case-insensitive, the subsection is case-sensitive, `#`/`;` start comments, values may be quoted.
 */
export function parseOriginUrl(configText: string): string | null {
  let inOrigin = false
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue
    const section = /^\[\s*([^\]\s"]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]$/.exec(line)
    if (section) {
      const name = (section[1] ?? '').toLowerCase()
      const sub = section[2] !== undefined ? section[2].replace(/\\(.)/g, '$1') : null
      inOrigin = name === 'remote' && sub === 'origin'
      continue
    }
    if (!inOrigin) continue
    const kv = /^([A-Za-z][A-Za-z0-9-]*)\s*=\s*(.*)$/.exec(line)
    if (!kv || (kv[1] ?? '').toLowerCase() !== 'url') continue
    const value = unquoteConfigValue(kv[2] ?? '')
    if (value.length > 0) return value
  }
  return null
}

function unquoteConfigValue(v: string): string {
  const s = v.trim()
  if (s.startsWith('"')) {
    let out = ''
    for (let i = 1; i < s.length; i++) {
      const c = s[i]
      if (c === '\\' && i + 1 < s.length) { out += s[i + 1]; i++; continue }
      if (c === '"') break
      out += c
    }
    return out
  }
  const cut = s.search(/[#;]/)
  return (cut >= 0 ? s.slice(0, cut) : s).trim()
}

/**
 * The repository `cwd` is in, or null (see the header, including ownership). `uid` is the user git metadata must
 * belong to (root may also own `commondir` and `config`); the default is the current user's. Tests pass another
 * `uid`, or a `uidOf` that reports another owner for some files, to see metadata as another account's or root's.
 */
export async function detectRepo(
  cwd: string, uid: number | null = currentUid(), uidOf: (st: Stats) => number = st => st.uid,
): Promise<RepoIdentity | null> {
  const owner: Owner = { uid, uidOf }
  let dir = await realpathOrResolve(cwd)
  try {
    for (;;) {
      const dotGit = path.join(dir, '.git')
      const st = await ownedStat(dotGit, owner)
      if (st !== null && (st.isDirectory() || st.isFile())) {
        await ownedStat(dir, owner)
        return await identityFor(dir, dotGit, st.isDirectory(), owner)
      }
      const parent = path.dirname(dir)
      if (parent === dir) return null
      dir = parent
    }
  } catch (e) {
    if (e instanceof ForeignMetadata) return null
    throw e
  }
}

async function identityFor(dir: string, dotGit: string, isDir: boolean, owner: Owner): Promise<RepoIdentity> {
  const root = await realpathOrResolve(dir)
  let gitDir = dotGit
  if (!isDir) {
    const text = await readOwnedText(dotGit, owner, false)
    const target = text === null ? null : parseGitdirFile(text, dir)
    if (target !== null) await ownedStat(target, owner)
    // Garbled `.git` file: fall back to the file itself so we still return a `dir:` identity.
    gitDir = target ?? dotGit
  }
  // A linked worktree's gitdir holds `commondir`; a main checkout or a submodule gitdir has none. Files inside the
  // user's git directory may also be root's (`sudo git config` rewrites `config` as root).
  const commondirText = await readOwnedText(path.join(gitDir, 'commondir'), owner, true)
  const commonRaw = commondirText !== null && commondirText.trim().length > 0
    ? path.resolve(gitDir, commondirText.trim())
    : gitDir
  const commonDir = await realpathOrResolve(commonRaw)
  await ownedStat(commonDir, owner)
  const config = await readOwnedText(path.join(commonDir, 'config'), owner, true)
  const origin = config === null ? null : parseOriginUrl(config)
  const identity = origin !== null ? normalizeRemoteUrl(origin) : `dir:${commonDir}`
  return { identity, commonDir, root }
}

/**
 * "git@github.com:Org/Repo.git" | "https://user@github.com/Org/Repo.git/" | "ssh://git@github.com:22/Org/Repo"
 *   -> "github.com/Org/Repo"   (host lowercased, path case preserved, no .git, no trailing slash, no user, no port)
 * Local paths ("/x/y.git", "file:///x/y") -> "dir:/x/y.git" style (realpath not applied; verbatim after scheme strip).
 *
 * What collapses, on purpose. Scheme, user, port and a `.git` suffix are dropped so that every way of reaching one
 * forge repository is one identity: an https clone and an ssh clone (`git@host:org/repo`, or `ssh://git@host:2222/…`
 * on a self-hosted server whose ssh port differs from https) load the same project. Two different repositories that
 * differ only there (`alice@host:repo` and `bob@host:repo`, relative to each account's home on a plain ssh server; one
 * path on two ports of one host; `/srv/x` and `/srv/x.git`) therefore share an identity. Telling them apart would need
 * the user or port kept in the scp form, which `git@github.com:org/repo` is too, so it would split the common forms
 * and orphan every project already saved under them. Local remotes share the `dir:` namespace with the common-directory
 * identity: a clone whose origin is another repository's Git directory (`git clone ~/src/up/.git`) has that
 * repository's identity, as all clones of one forge repository do, and the `file://` and plain spellings of one path
 * agree. A relative path (`../up`, from `git remote add`) is kept as written, so two clones naming different `../up`
 * folders share it. None of this lets a checkout claim more than its origin URL already can (see the header).
 */
export function normalizeRemoteUrl(url: string): string {
  const s = url.trim()
  const withScheme = /^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/]*)(\/.*)?$/.exec(s)
  if (withScheme) {
    const scheme = (withScheme[1] ?? '').toLowerCase()
    const authority = withScheme[2] ?? ''
    const rest = withScheme[3] ?? ''
    if (scheme === 'file') {
      const local = authority === '' || authority.toLowerCase() === 'localhost' ? rest : `//${authority}${rest}`
      return `dir:${local}`
    }
    return joinIdentity(hostOf(authority), rest)
  }
  // scp-like: [user@]host:path, where no slash precedes the colon.
  const scp = /^(?:[^@/]+@)?(\[[^\]]*\]|[^:/]+):(.*)$/.exec(s)
  if (scp && !s.startsWith('/') && !s.startsWith('.') && !s.startsWith('~')) {
    return joinIdentity(hostOf(scp[1] ?? ''), scp[2] ?? '')
  }
  return `dir:${s}`
}

/** Host from an authority: drop userinfo and port, keep IPv6 brackets' content, lowercase. */
function hostOf(authority: string): string {
  const at = authority.lastIndexOf('@')
  let hostport = at >= 0 ? authority.slice(at + 1) : authority
  if (hostport.startsWith('[')) {
    const close = hostport.indexOf(']')
    hostport = close >= 0 ? hostport.slice(1, close) : hostport.slice(1)
  } else {
    const colon = hostport.lastIndexOf(':')
    if (colon >= 0) hostport = hostport.slice(0, colon)
  }
  return hostport.toLowerCase()
}

/** Join host and repository path: no leading/trailing slashes, no `.git` suffix; path case preserved. */
function joinIdentity(host: string, rawPath: string): string {
  let p = rawPath.replace(/^\/+/, '').replace(/\/+$/, '')
  p = p.replace(/\.git$/i, '').replace(/\/+$/, '')
  return p.length > 0 ? `${host}/${p}` : host
}
