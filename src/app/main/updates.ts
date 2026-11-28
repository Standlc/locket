/** Squirrel.Mac verifies updates from __LOCKET_UPDATE_FEED__ or the default GitHub release feed before offering a restart. */
import { autoUpdater } from 'electron'
import { UpdateRestartError, type BuildKind, type Logger, type UpdateOffer } from '../contracts.js'
import type { AgentLinkState } from './agent.js'
import { githubUpdateFeed, githubUpdateVersion, UPDATE_CHECK_INTERVAL_MS } from '../../updates.js'

const SHUTDOWN_TIMEOUT_MS = 3_000

export interface Updates {
  /** Watch for staging throughout window cleanup. An ordinary metadata check leaves the agent running. */
  beforeQuit(concurrentCleanup?: Promise<void>): Promise<void>
  checkNow(): void
}

export const NO_UPDATES: Updates = { beforeQuit: async cleanup => { await cleanup }, checkNow: () => {} }

export function startUpdates(o: {
  build: BuildKind; feed: string; version: string; agent: Pick<AgentLinkState, 'stopForUpdate'>; log: Logger
  offer(update: UpdateOffer): void
  quitAfterCleanup(finish: () => void, prepare?: () => Promise<void>): Promise<void>
  restartFailed(): void
  notifyCheckResult?(result: 'current' | 'error'): void
  checkRestartAllowed?(): Promise<void>
}): Updates {
  if (o.build !== 'release') return NO_UPDATES
  let checking = false
  let available = false
  let manualCheck = false
  let configured = false
  let staged: UpdateOffer | null = null
  let closing = false
  let restarting = false
  let stopped: Promise<boolean> | null = null
  let quittingStop: Promise<boolean> | null = null

  const stopAgent = (): Promise<boolean> => stopped ??= (async () => {
    const ok = await o.agent.stopForUpdate(SHUTDOWN_TIMEOUT_MS).catch(() => false)
    o.log.event('update_agent_shutdown', { ok })
    if (!ok) stopped = null
    return ok
  })()
  const report = (result: 'current' | 'error'): void => {
    if (manualCheck && !closing) o.notifyCheckResult?.(result)
    manualCheck = false
  }
  const onError = (error: unknown): void => {
    checking = false
    available = staged !== null
    report('error')
    o.log.event('update_error', { message: error instanceof Error ? error.message.slice(0, 200) : 'error' })
    if (restarting) {
      restarting = false
      o.restartFailed()
    }
  }
  const markAvailable = (): void => {
    available = true
    if (closing) quittingStop ??= stopAgent()
  }
  autoUpdater.on('error', onError)
  autoUpdater.on('update-available', markAvailable)
  autoUpdater.on('update-not-available', () => {
    checking = false
    available = staged !== null
    report('current')
  })
  autoUpdater.on('update-downloaded', (_event, _notes, name, _date, url) => {
    markAvailable()
    checking = false
    manualCheck = false
    if (closing) return
    o.log.event('update_downloaded')
    const version = githubUpdateVersion(url) ?? /^v?(\d+\.\d+\.\d+)$/.exec(name)?.[1] ?? ''
    staged = { version, install: () => o.quitAfterCleanup(() => {
      restarting = true
      try { autoUpdater.quitAndInstall() } catch (error) { onError(error) }
    }, async () => {
      await o.checkRestartAllowed?.()
      if (!await stopAgent()) {
        throw new UpdateRestartError('Locket could not confirm the vault is locked. Finish any active CLI requests and try the update again.')
      }
    }) }
    o.offer(staged)
  })

  const check = (): void => {
    if (closing || checking || staged !== null) return
    checking = true
    try {
      if (!configured) {
        autoUpdater.setFeedURL({ url: o.feed || githubUpdateFeed(o.version) })
        if (!checking) return // Squirrel can emit an error synchronously while configuring its native updater.
        configured = true
      }
      autoUpdater.checkForUpdates()
    } catch (error) {
      onError(error)
    }
  }
  check()
  const timer = setInterval(check, UPDATE_CHECK_INTERVAL_MS).unref()
  return {
    beforeQuit: async concurrentCleanup => {
      closing = true
      clearInterval(timer)
      if (available) quittingStop ??= stopAgent()
      try {
        await concurrentCleanup
      } finally {
        // The availability/download event may have started agent shutdown while window cleanup was pending.
        await quittingStop
      }
    },
    checkNow: () => {
      if (closing) return
      if (staged !== null) { o.offer(staged); return }
      manualCheck = true
      check()
    },
  }
}
