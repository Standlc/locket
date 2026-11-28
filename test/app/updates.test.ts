import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { autoUpdater, type App } from 'electron'
import { attachQuitHandlers } from '../../src/app/main/quit.js'
import { startUpdates, type Updates } from '../../src/app/main/updates.js'
import type { BuildKind, UpdateOffer } from '../../src/app/contracts.js'
import { UPDATE_CHECK_INTERVAL_MS } from '../../src/updates.js'
import { FakeAgent, FakeLog } from './fixtures/bridge-fakes.js'

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events')
  return { autoUpdater: Object.assign(new EventEmitter(), {
    setFeedURL: vi.fn(), checkForUpdates: vi.fn(), quitAndInstall: vi.fn(),
  }) }
})

function desktop(feed = '', build: BuildKind = 'release') {
  const app = Object.assign(new EventEmitter(), { quit: vi.fn() })
  const agent = new FakeAgent()
  const log = new FakeLog()
  const offer = vi.fn<(update: UpdateOffer) => void>()
  const restartFailed = vi.fn()
  let updates: Updates
  const cleanup = vi.fn(async () => { await updates.beforeQuit() })
  const quitAfterCleanup = attachQuitHandlers(app as unknown as App, cleanup)
  updates = startUpdates({ feed, build, version: '0.5.0', agent, log, offer, restartFailed, quitAfterCleanup })
  return { app, agent, log, offer, restartFailed, quitAfterCleanup, cleanup, updates }
}

function stage(name = 'Release title', url = `https://github.com/Standlc/locket/releases/download/v0.6.0/Locket-0.6.0-darwin-${process.arch}.zip`) {
  autoUpdater.emit('update-downloaded', {}, '', name, new Date(), url)
}

describe('in-app updates', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { autoUpdater.removeAllListeners(); vi.useRealTimers(); vi.resetAllMocks() })

  it('polls the architecture-specific feed and offers a restart only after Squirrel stages the app', async () => {
    const d = desktop()
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({ url: `https://update.electronjs.org/Standlc/locket/darwin-${process.arch}/0.5.0` })
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce()
    autoUpdater.emit('update-available')
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce()
    expect(d.offer).not.toHaveBeenCalled()
    stage()
    expect(d.offer).toHaveBeenCalledExactlyOnceWith({ version: '0.6.0', install: expect.any(Function) })
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce()
    expect(d.agent.types()).toEqual([])
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
  })

  it('quiesces the vault before handing restart to Squirrel, including concurrent ordinary quit events', async () => {
    const d = desktop()
    stage()
    const lateQuit = { preventDefault: vi.fn() }
    vi.mocked(autoUpdater.quitAndInstall).mockImplementation(() => {
      expect(d.agent.types()).toEqual(['shutdown'])
      d.app.emit('window-all-closed')
      d.app.emit('before-quit', lateQuit)
    })
    const installing = d.offer.mock.calls[0]![0].install()
    const earlyQuit = { preventDefault: vi.fn() }
    d.app.emit('before-quit', earlyQuit)
    await installing
    expect(earlyQuit.preventDefault).toHaveBeenCalledOnce()
    expect(lateQuit.preventDefault).not.toHaveBeenCalled()
    expect(d.cleanup).toHaveBeenCalledOnce()
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledOnce()
    expect(d.app.quit).not.toHaveBeenCalled()
  })

  it('quits normally if a staged offer was dismissed and stops checking', async () => {
    const d = desktop()
    stage()
    d.app.emit('window-all-closed')
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
    expect(d.agent.types()).toEqual(['shutdown'])
    expect(d.app.quit).toHaveBeenCalledOnce()
    expect(autoUpdater.quitAndInstall).not.toHaveBeenCalled()
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledOnce()
  })

  it('recovers from a failed check and from no update without disrupting the app', async () => {
    const d = desktop()
    autoUpdater.emit('error', new Error('offline'))
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
    autoUpdater.emit('update-not-available')
    await vi.advanceTimersByTimeAsync(UPDATE_CHECK_INTERVAL_MS)
    expect(autoUpdater.checkForUpdates).toHaveBeenCalledTimes(3)
    expect(d.offer).not.toHaveBeenCalled()
    expect(d.restartFailed).not.toHaveBeenCalled()
    await d.updates.beforeQuit()
    expect(d.agent.types()).toEqual([])
  })

  it('offers unnamed custom-feed updates and reports a relaunch failure after window cleanup', async () => {
    const d = desktop('https://example.test/feed')
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({ url: 'https://example.test/feed' })
    stage('', 'https://example.test/signed.zip')
    const offer = d.offer.mock.calls[0]![0]
    expect(offer.version).toBe('')
    await offer.install()
    autoUpdater.emit('error', new Error('relaunch failed'))
    expect(d.restartFailed).toHaveBeenCalledOnce()
  })

  it.each(['dev', 'test'] as const)('leaves %s builds offline', async build => {
    const d = desktop('', build)
    await d.updates.beforeQuit()
    expect(autoUpdater.setFeedURL).not.toHaveBeenCalled()
    expect(autoUpdater.checkForUpdates).not.toHaveBeenCalled()
  })
})
