import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAvailableUpdate, UPDATE_CHECK_INTERVAL_MS } from '../src/updates.js'

const mac = { platform: 'darwin', arch: 'arm64' } as const
const uploaded = { name: 'Locket-0.10.0-arm64.dmg', state: 'uploaded' }
const release = { tag_name: 'v0.10.0', draft: false, prerelease: false, assets: [uploaded] }
const expected = {
  version: '0.10.0',
  downloadUrl: 'https://github.com/Standlc/locket/releases/download/v0.10.0/Locket-0.10.0-arm64.dmg',
}
let home: string

beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'locket-updates-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(home, { recursive: true, force: true })
})

describe('release checks', () => {
  it('uses a matching uploaded DMG and compares installed versions even on cache hits', async () => {
    const request = vi.fn(async () => Response.json({
      ...release, assets: [{ ...uploaded, browser_download_url: 'https://other.invalid/file' }],
    }))
    for (const [installed, update] of [['0.9.0', expected], ['0.10.0', null], ['1.0.0', null]] as const) {
      expect(await getAvailableUpdate(installed, home, { ...mac, request })).toEqual(update)
    }
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('https://api.github.com/repos/Standlc/locket/releases/latest',
      expect.objectContaining({ signal: expect.any(AbortSignal), redirect: 'error' }))
  })

  it('preserves a tag without v and caches availability independently for Intel and Apple silicon', async () => {
    const request = vi.fn(async () => Response.json({
      ...release, tag_name: '0.10.0', assets: [{ ...uploaded, name: 'Locket-0.10.0-x64.dmg' }],
    }))
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, request })).toBeNull()
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, arch: 'x64', request })).toEqual({
      version: '0.10.0', downloadUrl: 'https://github.com/Standlc/locket/releases/download/0.10.0/Locket-0.10.0-x64.dmg',
    })
  })

  it.each([
    { ...release, draft: true }, { ...release, prerelease: true }, { ...release, tag_name: 'v0.10.0-rc.1' },
    { ...release, tag_name: 'v0.10.0/elsewhere' }, { ...release, assets: [{ ...uploaded, state: 'starter' }] },
    { ...release, assets: [] }, { message: 'No releases' },
  ])('ignores unavailable or malformed releases (%#)', async response => {
    const request = vi.fn(async () => Response.json(response))
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, request })).toBeNull()
  })

  it('refreshes after six hours and recovers from a corrupt cache', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...release, assets: [] }))
      .mockResolvedValueOnce(Response.json(release))
      .mockResolvedValueOnce(Response.json(release))
    const check = () => getAvailableUpdate('0.9.0', home, { ...mac, request })
    expect(await check()).toBeNull()
    clock.mockReturnValue(1_000 + UPDATE_CHECK_INTERVAL_MS)
    expect(await check()).toEqual(expected)
    await fs.writeFile(path.join(home, 'update-arm64.json'), '{')
    expect(await check()).toEqual(expected)
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('backs off after a network failure and retries without affecting the command', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const request = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json(release))
    const check = () => getAvailableUpdate('0.9.0', home, { ...mac, request })
    expect(await check()).toBeNull()
    expect(await check()).toBeNull()
    expect(request).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(1_000 + 15 * 60 * 1_000)
    expect(await check()).toBeNull()
    clock.mockReturnValue(1_000 + 30 * 60 * 1_000)
    expect(await check()).toEqual(expected)
  })
})
