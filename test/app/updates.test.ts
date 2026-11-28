import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { autoUpdater, shell } from 'electron'
import type { UpdateOffer } from '../../src/app/contracts.js'
import { startUpdates } from '../../src/app/main/updates.js'
import { getAvailableUpdate, UPDATE_CHECK_INTERVAL_MS } from '../../src/updates.js'
import { FakeAgent, FakeLog } from './fixtures/bridge-fakes.js'

vi.mock('electron', () => ({
  autoUpdater: { on: vi.fn(), setFeedURL: vi.fn(), checkForUpdates: vi.fn() },
  dialog: {},
  shell: { openExternal: vi.fn() },
}))
vi.mock('../../src/updates.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/updates.js')>(),
  getAvailableUpdate: vi.fn(),
}))

const options = () => ({
  build: 'release' as const, version: '0.4.0', home: '/tmp/locket-updates-test', feed: '',
  agent: new FakeAgent(), log: new FakeLog(), offer: vi.fn<(offer: UpdateOffer | null) => void>(), window: () => null,
})
const release = { version: '1.0.0', downloadUrl: 'https://example.test/Locket.dmg' }

describe('desktop release checks', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks() })

  it('offers releases on launch, withdraws obsolete offers and stops polling at quit', async () => {
    const o = options()
    vi.mocked(getAvailableUpdate).mockResolvedValueOnce(release).mockResolvedValue(null)
    const updates = startUpdates(o)
    expect(getAvailableUpdate).toHaveBeenCalledWith(o.version, o.home)
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS - 1)
    expect(o.offer).toHaveBeenCalledExactlyOnceWith({ version: release.version, download: expect.any(Function) })
    await vi.advanceTimersByTimeAsync(1)
    expect(o.offer).toHaveBeenLastCalledWith(null)
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
    await updates.beforeQuit()
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
    expect(getAvailableUpdate).toHaveBeenCalledTimes(2)
    expect(o.agent.types()).toEqual([])
  })

  it.each([true, false])('stops the agent once on quit only after a successful browser handoff (success=%s)', async success => {
    const o = options()
    vi.mocked(getAvailableUpdate).mockResolvedValue(release)
    const send = vi.spyOn(o.agent, 'send')
    if (success) vi.mocked(shell.openExternal).mockResolvedValueOnce()
    else vi.mocked(shell.openExternal).mockRejectedValueOnce(new Error('browser unavailable'))
    const updates = startUpdates(o)
    await vi.advanceTimersByTimeAsync(0)
    const download = o.offer.mock.calls[0]?.[0]?.download
    expect(download).toBeTypeOf('function')
    if (success) await download!()
    else await expect(download!()).rejects.toThrow('browser unavailable')
    expect(shell.openExternal).toHaveBeenCalledWith(release.downloadUrl)
    expect(send).not.toHaveBeenCalled()
    await updates.beforeQuit()
    await updates.beforeQuit()
    if (success) expect(send).toHaveBeenCalledExactlyOnceWith({ type: 'shutdown' }, 3000, { start: false })
    else expect(send).not.toHaveBeenCalled()
  })

  it('preserves explicitly configured Squirrel feeds', () => {
    const o = { ...options(), feed: 'https://example.test/feed' }
    startUpdates(o)
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({ url: o.feed })
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce()
    expect(getAvailableUpdate).not.toHaveBeenCalled()
  })

  it.each(['dev', 'test'] as const)('skips checks for %s builds', build => {
    startUpdates({ ...options(), build })
    expect(getAvailableUpdate).not.toHaveBeenCalled()
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
  })
})
