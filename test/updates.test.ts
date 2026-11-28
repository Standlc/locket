import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAvailableUpdate, githubUpdateFeed, githubUpdateVersion, UPDATE_CHECK_INTERVAL_MS } from '../src/updates.js'

const mac = { platform: 'darwin', arch: 'arm64' } as const
const release = {
  name: 'November release',
  notes: 'Changes in this release',
  url: 'https://github.com/Standlc/locket/releases/download/v0.10.0/Locket-0.10.0-darwin-arm64.zip',
}
const expected = { version: '0.10.0' }
let home: string

beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'locket-updates-')) })
afterEach(async () => {
  vi.restoreAllMocks()
  await fs.rm(home, { recursive: true, force: true })
})

describe('release checks', () => {
  it('reads the public Squirrel feed and caches the version from the ZIP despite a free-form release title', async () => {
    const request = vi.fn(async () => Response.json(release))
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, request })).toEqual(expected)
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, request })).toEqual(expected)
    expect(request).toHaveBeenCalledTimes(1)
    expect(request).toHaveBeenCalledWith('https://update.electronjs.org/Standlc/locket/darwin-arm64/0.9.0',
      expect.objectContaining({ signal: expect.any(AbortSignal), redirect: 'error' }))
  })

  it('binds a no-update response to the installed version and never offers an equal or older release', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementation(async () => Response.json(release))
    const check = (installed: string) => getAvailableUpdate(installed, home, { ...mac, request })
    expect(await check('1.0.0')).toBeNull()
    expect(await check('1.0.0')).toBeNull()
    expect(await check('0.9.0')).toEqual(expected)
    expect(await check('0.10.0')).toBeNull()
    expect(await check('1.0.0')).toBeNull()
    expect(request).toHaveBeenCalledTimes(4)
  })

  it('accepts a plain tag and checks Intel and Apple silicon independently', async () => {
    const intel = release.url.replace('/v0.10.0/', '/0.10.0/').replace('-arm64.zip', '-x64.zip')
    const request = vi.fn(async () => Response.json({ ...release, url: intel }))
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, request })).toBeNull()
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, arch: 'x64', request })).toEqual(expected)
    expect(request).toHaveBeenLastCalledWith(githubUpdateFeed('0.9.0', 'x64'), expect.any(Object))
  })

  it('ignores cached disk image offers from older installations', async () => {
    await fs.writeFile(path.join(home, 'update-arm64.json'), JSON.stringify({
      expiresAt: Date.now() + UPDATE_CHECK_INTERVAL_MS, tag: 'v0.10.0',
    }))
    const request = vi.fn(async () => new Response(null, { status: 204 }))
    expect(await getAvailableUpdate('0.9.0', home, { ...mac, request })).toBeNull()
    expect(request).toHaveBeenCalledOnce()
  })

  it.each([
    release.url.replace('.zip', '.dmg'),
    release.url.replace('github.com', 'example.test'),
    release.url.replace('/locket/', '/another-project/'),
    release.url.replace('v0.10.0/', 'v0.10.0-rc.1/'),
    release.url.replace('Locket-0.10.0-', 'Locket-0.9.0-'),
    githubUpdateFeed('0.9.0', mac.arch),
  ])('does not extract an update version from %s', url => {
    expect(githubUpdateVersion(url, mac.arch)).toBeNull()
  })

  it('refreshes after six hours and recovers from a corrupt cache', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000)
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementation(async () => Response.json(release))
    const check = () => getAvailableUpdate('0.9.0', home, { ...mac, request })
    expect(await check()).toBeNull()
    clock.mockReturnValue(1_000 + UPDATE_CHECK_INTERVAL_MS)
    expect(await check()).toEqual(expected)
    await fs.writeFile(path.join(home, 'update-squirrel-arm64.json'), '{')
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
