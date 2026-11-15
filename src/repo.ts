/**
 * Git repository identity without running git. Owner: scopes/resolve module.
 * Walk up from cwd to the nearest `.git` (dir or file). A `.git` file (worktree) contains `gitdir: <path>`;
 * `<path>/commondir` holds the common dir (relative to <path>, or absolute). `root` = realpath of the directory
 * that holds that `.git`. Identity = normalized `[remote "origin"] url` from `<common>/config`, else
 * `dir:<realpath common dir>`. Returns null when no `.git` is found up to the filesystem root. Never throws
 * on unreadable/garbled git metadata: falls back to the `dir:` form or null.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type { RepoIdentity } from './types.js'

/** realpath, or the resolved path when the target does not exist / cannot be resolved. */
async function realpathOrResolve(p: string): Promise<string> {
  try {
    return await fs.realpath(p)
  } catch {
    return path.resolve(p)
  }
}

async function readTextOrNull(p: string): Promise<string | null> {
  try {
    return await fs.readFile(p, 'utf8')
  } catch {
    return null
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

export async function detectRepo(cwd: string): Promise<RepoIdentity | null> {
  let dir = await realpathOrResolve(cwd)
  for (;;) {
    const dotGit = path.join(dir, '.git')
    let st: Awaited<ReturnType<typeof fs.stat>> | null = null
    try {
      st = await fs.stat(dotGit)
    } catch {
      st = null
    }
    if (st !== null && (st.isDirectory() || st.isFile())) {
      return identityFor(dir, dotGit, st.isDirectory())
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

async function identityFor(dir: string, dotGit: string, isDir: boolean): Promise<RepoIdentity> {
  const root = await realpathOrResolve(dir)
  let gitDir = dotGit
  if (!isDir) {
    const text = await readTextOrNull(dotGit)
    const target = text === null ? null : parseGitdirFile(text, dir)
    // Garbled `.git` file: fall back to the file itself so we still return a `dir:` identity.
    gitDir = target ?? dotGit
  }
  // A linked worktree's gitdir holds `commondir`; a main checkout or a submodule gitdir has none.
  const commondirText = await readTextOrNull(path.join(gitDir, 'commondir'))
  const commonRaw = commondirText !== null && commondirText.trim().length > 0
    ? path.resolve(gitDir, commondirText.trim())
    : gitDir
  const commonDir = await realpathOrResolve(commonRaw)
  const config = await readTextOrNull(path.join(commonDir, 'config'))
  const origin = config === null ? null : parseOriginUrl(config)
  const identity = origin !== null ? normalizeRemoteUrl(origin) : `dir:${commonDir}`
  return { identity, commonDir, root }
}

/**
 * "git@github.com:Org/Repo.git" | "https://user@github.com/Org/Repo.git/" | "ssh://git@github.com:22/Org/Repo"
 *   -> "github.com/Org/Repo"   (host lowercased, path case preserved, no .git, no trailing slash, no user, no port)
 * Local paths ("/x/y.git", "file:///x/y") -> "dir:/x/y.git" style (realpath not applied; verbatim after scheme strip).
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
