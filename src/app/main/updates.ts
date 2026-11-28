/** Squirrel.Mac downloads and verifies the signed app before offering a restart. */
import { autoUpdater } from 'electron'
import type { AgentLink, BuildKind, Logger, UpdateOffer } from '../contracts.js'
import { githubUpdateFeed, githubUpdateVersion, UPDATE_CHECK_INTERVAL_MS } from '../../updates.js'

const SHUTDOWN_TIMEOUT_MS = 3_000

export interface Updates {
  /** A staged update can also install on ordinary quit. Lock the vault and stop the old agent first. */
  beforeQuit(): Promise<void>
}

export function startUpdates(o: {
  build: BuildKind; feed: string; version: string; agent: AgentLink; log: Logger
  offer(update: UpdateOffer): void
  quitAfterCleanup(finish: () => void): Promise<void>
  restartFailed(): void
}): Updates {
  if (o.build !== 'release') return { beforeQuit: async () => undefined }
  let checking = false
  let staged = false
  let closing = false
  let restarting = false
  let stopped: Promise<void> | null = null

  const stopAgent = (): Promise<void> => stopped ??= (async () => {
    const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), SHUTDOWN_TIMEOUT_MS).unref())
    const r = await Promise.race([o.agent.send({ type: 'shutdown' }, SHUTDOWN_TIMEOUT_MS, { start: false }).catch(() => null), timeout])
    o.log.event('update_agent_shutdown', { ok: r !== null && r.ok })
  })()
  const onError = (error: unknown): void => {
    checking = false
    o.log.event('update_error', { message: error instanceof Error ? error.message.slice(0, 200) : 'error' })
    if (restarting) {
      restarting = false
      o.restartFailed()
    }
  }
  autoUpdater.on('error', onError)
  autoUpdater.on('update-not-available', () => { checking = false })
  autoUpdater.on('update-downloaded', (_event, _notes, name, _date, url) => {
    checking = false
    staged = true
    if (closing) {
      void stopAgent()
      return
    }
    o.log.event('update_downloaded')
    const version = githubUpdateVersion(url) ?? /^v?(\d+\.\d+\.\d+)$/.exec(name)?.[1] ?? ''
    o.offer({ version, install: () => o.quitAfterCleanup(() => {
      restarting = true
      try { autoUpdater.quitAndInstall() } catch (error) { onError(error) }
    }) })
  })

  const check = (): void => {
    if (closing || checking || staged) return
    checking = true
    try {
      autoUpdater.checkForUpdates()
    } catch (error) {
      onError(error)
    }
  }
  try {
    autoUpdater.setFeedURL({ url: o.feed || githubUpdateFeed(o.version) })
    check()
  } catch (error) {
    onError(error)
  }
  const timer = setInterval(check, UPDATE_CHECK_INTERVAL_MS).unref()
  return { beforeQuit: async () => {
    closing = true
    clearInterval(timer)
    if (staged) await stopAgent()
  } }
}
