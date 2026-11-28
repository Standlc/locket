/** The public Squirrel.Mac feed and the packaged CLI's cached update notice. */
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'

const REPOSITORY = 'Standlc/locket'
export const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
const ERROR_RETRY_MS = 15 * 60 * 1000

// The release builder uses stable major.minor.patch versions. GitHub tags may also start with "v".
const tagSchema = z.string().max(64).regex(/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/)
const releaseSchema = z.object({ url: z.string() })
const cacheSchema = z.object({ installed: tagSchema, expiresAt: z.number().finite(), availableVersion: tagSchema.nullable() })
type Cache = z.infer<typeof cacheSchema>

export interface AvailableUpdate {
  version: string
}

function versionOf(tag: string): string {
  return tag.replace(/^v/, '')
}

function isNewer(version: string, installed: string): boolean {
  const current = versionOf(installed).split('.').map(BigInt)
  for (const [i, component] of version.split('.').map(BigInt).entries()) {
    if (component !== current[i]) return component > current[i]!
  }
  return false
}

export function githubUpdateFeed(version: string, arch = process.arch): string {
  return `https://update.electronjs.org/${REPOSITORY}/darwin-${arch}/${encodeURIComponent(version)}`
}

/** Only the matching public release ZIP identifies a version. Squirrel's release name can be a human-written title. */
export function githubUpdateVersion(url: string, arch = process.arch): string | null {
  const tag = tagSchema.safeParse(url.split('/').at(-2))
  if (!tag.success) return null
  const version = versionOf(tag.data)
  const zip = `Locket-${version}-darwin-${arch}.zip`
  const expected = `https://github.com/${REPOSITORY}/releases/download/${tag.data}/${zip}`
  return url === expected ? version : null
}

async function offeredVersion(installed: string, arch: NodeJS.Architecture, request: typeof fetch): Promise<string | null> {
  const response = await request(githubUpdateFeed(installed, arch), {
    headers: { Accept: 'application/json', 'User-Agent': 'Locket-update-check' },
    redirect: 'error',
    signal: AbortSignal.timeout(2_000),
  })
  if (response.status === 204) return null
  if (!response.ok) throw new Error(`Update service returned ${response.status}`)
  const release = releaseSchema.safeParse(await response.json())
  return release.success ? githubUpdateVersion(release.data.url, arch) : null
}

async function readCache(file: string, installed: string, now: number): Promise<Cache | null> {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 1024) return null
      const cache = cacheSchema.parse(JSON.parse(await handle.readFile('utf8')))
      return cache.installed === installed && cache.expiresAt > now && cache.expiresAt <= now + UPDATE_CHECK_INTERVAL_MS ? cache : null
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

async function writeCache(file: string, cache: Cache): Promise<void> {
  const temp = `${file}.${randomUUID()}.tmp`
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
    await fs.writeFile(temp, JSON.stringify(cache), { flag: 'wx', mode: 0o600 })
    await fs.rename(temp, file)
  } catch {
    // Updates are still available when the state directory is read-only.
    await fs.unlink(temp).catch(() => undefined)
  }
}

export async function getAvailableUpdate(currentVersion: string, home: string, {
  arch = process.arch, platform = process.platform, request = fetch,
} = {}): Promise<AvailableUpdate | null> {
  if (platform !== 'darwin' || (arch !== 'arm64' && arch !== 'x64') || !tagSchema.safeParse(currentVersion).success) return null
  const file = path.join(home, `update-squirrel-${arch}.json`)
  const now = Date.now()
  let cache = await readCache(file, currentVersion, now)
  if (cache === null) {
    try {
      const availableVersion = await offeredVersion(currentVersion, arch, request)
      cache = { installed: currentVersion, availableVersion, expiresAt: now + UPDATE_CHECK_INTERVAL_MS }
    } catch {
      // Offline, rate-limited, or no releases yet. Avoid delaying every CLI invocation on a failed check.
      cache = { installed: currentVersion, availableVersion: null, expiresAt: now + ERROR_RETRY_MS }
    }
    await writeCache(file, cache)
  }
  if (cache.availableVersion === null) return null
  const version = versionOf(cache.availableVersion)
  if (!isNewer(version, currentVersion)) return null
  return { version }
}
