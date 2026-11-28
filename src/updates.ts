/** Public release metadata, shared by the packaged CLI and the Electron main process. */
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
const releaseSchema = z.object({
  draft: z.literal(false),
  prerelease: z.literal(false),
  tag_name: tagSchema,
  assets: z.array(z.object({ name: z.string(), state: z.string() })),
})
const cacheSchema = z.object({ expiresAt: z.number().finite(), tag: tagSchema.nullable() })
type Cache = z.infer<typeof cacheSchema>

export interface AvailableUpdate {
  version: string
  downloadUrl: string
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

function dmgName(tag: string, arch: string): string {
  return `Locket-${versionOf(tag)}-${arch}.dmg`
}

async function latestTag(arch: string, request: typeof fetch): Promise<string | null> {
  const response = await request(`https://api.github.com/repos/${REPOSITORY}/releases/latest`, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Locket-update-check' },
    redirect: 'error',
    signal: AbortSignal.timeout(2_000),
  })
  if (!response.ok) throw new Error(`GitHub returned ${response.status}`)
  const release = releaseSchema.safeParse(await response.json())
  if (!release.success) return null
  const { tag_name, assets } = release.data
  const dmg = dmgName(tag_name, arch)
  return assets.some(asset => asset.name === dmg && asset.state === 'uploaded') ? tag_name : null
}

async function readCache(file: string, now: number): Promise<Cache | null> {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 1024) return null
      const cache = cacheSchema.parse(JSON.parse(await handle.readFile('utf8')))
      return cache.expiresAt > now && cache.expiresAt <= now + UPDATE_CHECK_INTERVAL_MS ? cache : null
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
  const file = path.join(home, `update-${arch}.json`)
  const now = Date.now()
  let cache = await readCache(file, now)
  if (cache === null) {
    try {
      cache = { tag: await latestTag(arch, request), expiresAt: now + UPDATE_CHECK_INTERVAL_MS }
    } catch {
      // Offline, rate-limited, or no releases yet. Avoid delaying every CLI invocation on a failed check.
      cache = { tag: null, expiresAt: now + ERROR_RETRY_MS }
    }
    await writeCache(file, cache)
  }
  if (cache.tag === null) return null
  const version = versionOf(cache.tag)
  if (!isNewer(version, currentVersion)) return null
  // Only a tag survives the network/cache boundary. Both host and asset path are owned by this build.
  return { version, downloadUrl: `https://github.com/${REPOSITORY}/releases/download/${cache.tag}/${dmgName(cache.tag, arch)}` }
}
