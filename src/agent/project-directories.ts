/** Local checkout hints for the native file picker. Not vault data or an authorization boundary. */
import fs from 'node:fs/promises'
import { constants } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RepoIdentity, ScopeRule } from '../types.js'
import { detectRepo } from '../repo.js'

const MAX_HINTS = 128
const MAX_FILE_BYTES = 1024 * 1024
const validPath = (s: unknown): s is string => typeof s === 'string' && s.length <= 4096 && path.isAbsolute(s) && !s.includes('\0')
function validHint(v: unknown): v is RepoIdentity {
  if (typeof v !== 'object' || v === null) return false
  const r = v as Partial<RepoIdentity>
  return typeof r.identity === 'string' && r.identity.length > 0 && r.identity.length <= 4096
    && !r.identity.includes('\0') && validPath(r.root) && validPath(r.commonDir)
}
function matches(scopes: readonly ScopeRule[], repo: RepoIdentity): boolean {
  return scopes.some(s => s.kind === 'repo' && (s.identity === repo.identity || s.identity === `dir:${repo.commonDir}`))
}

/** All methods run under the agent's request mutex. Missing, stale and corrupt hints simply fall back to null. */
export class ProjectDirectories {
  private hints: RepoIdentity[] = []
  private loaded = false
  constructor(private readonly file: string) {}

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const handle = await fs.open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const stat = await handle.stat()
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) return
        const data: unknown = JSON.parse(await handle.readFile('utf8'))
        if (typeof data !== 'object' || data === null) return
        const record = data as { version?: unknown; repositories?: unknown }
        if (record.version === 1 && Array.isArray(record.repositories)) this.hints = record.repositories.filter(validHint).slice(0, MAX_HINTS)
      } finally { await handle.close() }
    } catch { /* This optional UI hint cache must never fail a vault operation. */ }
  }

  async remember(repo: RepoIdentity | null): Promise<void> {
    if (repo === null || !validHint(repo)) return
    await this.load()
    const first = this.hints[0]
    if (first?.identity === repo.identity && first.commonDir === repo.commonDir && first.root === repo.root) return
    this.hints = [{ identity: repo.identity, commonDir: repo.commonDir, root: repo.root }, ...this.hints.filter(r => r.root !== repo.root)].slice(0, MAX_HINTS)
    let text = JSON.stringify({ version: 1, repositories: this.hints }) + '\n'
    while (Buffer.byteLength(text) > MAX_FILE_BYTES && this.hints.length > 0) {
      this.hints.pop()
      text = JSON.stringify({ version: 1, repositories: this.hints }) + '\n'
    }
    const tmp = `${this.file}.${randomUUID()}.tmp`
    try {
      const handle = await fs.open(tmp, 'wx', 0o600)
      try { await handle.writeFile(text) } finally { await handle.close() }
      await fs.rename(tmp, this.file)
    } catch { /* Best effort only; the next lookup can still use the in-memory hint. */ }
    finally { await fs.unlink(tmp).catch(() => undefined) }
  }

  async directory(scopes: readonly ScopeRule[], current: RepoIdentity | null): Promise<string | null> {
    await this.load()
    const candidates = [
      ...(current !== null && validHint(current) && matches(scopes, current) ? [current.root] : []),
      ...this.hints.filter(r => matches(scopes, r)).map(r => r.root),
    ]
    for (const candidate of new Set(candidates)) {
      try {
        if (!(await fs.stat(candidate)).isDirectory()) continue
        const repo = await detectRepo(candidate)
        if (repo !== null && matches(scopes, repo)) return repo.root
      } catch { /* A deleted or inaccessible checkout is no longer a useful hint. */ }
    }
    for (const scope of scopes) {
      const candidate = scope.kind === 'path' ? scope.dir
        : scope.kind === 'repo' && scope.identity.startsWith('dir:') && path.basename(scope.identity.slice(4)) === '.git'
          ? path.dirname(scope.identity.slice(4)) : null
      if (candidate === null || !validPath(candidate)) continue
      try {
        const dir = await fs.realpath(candidate)
        if (!(await fs.stat(dir)).isDirectory()) continue
        if (scope.kind === 'path') return dir
        const repo = await detectRepo(dir)
        if (repo === null || matches(scopes, repo)) return dir
      } catch { /* Pending folders may have moved or been removed. */ }
    }
    return null
  }
}
