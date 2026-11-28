/**
 * Release builds check GitHub Releases at launch and every six hours. An explicitly configured Squirrel.Mac feed
 * takes precedence and installs updates signed with the same Developer ID.
 * On quit after a successful download handoff or a staged Squirrel update, stop the agent so the replacement
 * bundle starts its own version. Squirrel's Restart action also waits for this shutdown before quitAndInstall.
 */
import { autoUpdater, dialog, shell } from 'electron'
import type { BrowserWindow } from 'electron'
import type { AgentLink, BuildKind, Logger, UpdateOffer } from '../contracts.js'
import { getAvailableUpdate, UPDATE_CHECK_INTERVAL_MS } from '../../updates.js'

const SHUTDOWN_TIMEOUT_MS = 3_000

export interface Updates {
  /** Stop checking for releases and, after a download handoff or a staged update, stop the agent. */
  beforeQuit(): Promise<void>
}

const OFF: Updates = { beforeQuit: async () => undefined }

export function startUpdates(o: {
  build: BuildKind; feed: string; version: string; home: string; agent: AgentLink; log: Logger
  window(): BrowserWindow | null
  offer(update: UpdateOffer | null): void
}): Updates {
  if (o.build !== 'release') return OFF
  let stopOnQuit = false
  let stopped: Promise<void> | null = null
  const stopAgent = (): Promise<void> => stopped ??= (async () => {
    const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), SHUTDOWN_TIMEOUT_MS).unref())
    const r = await Promise.race([o.agent.send({ type: 'shutdown' }, SHUTDOWN_TIMEOUT_MS, { start: false }).catch(() => null), timeout])
    o.log.event('update_agent_shutdown', { ok: r !== null && r.ok })
  })()
  if (o.feed === '') {
    let closed = false
    const check = async (): Promise<void> => {
      const update = await getAvailableUpdate(o.version, o.home)
      if (closed) return
      o.offer(update === null ? null : {
        version: update.version,
        download: async () => {
          await shell.openExternal(update.downloadUrl)
          stopOnQuit = true
          if (closed) await stopAgent()
        },
      })
    }
    void check()
    const timer = setInterval(() => { void check() }, UPDATE_CHECK_INTERVAL_MS).unref()
    return { beforeQuit: async () => {
      closed = true
      clearInterval(timer)
      if (stopOnQuit) await stopAgent()
    } }
  }
  autoUpdater.on('error', e => o.log.event('update_error', { message: e.message.slice(0, 200) }))
  autoUpdater.on('update-downloaded', async () => {
    stopOnQuit = true
    o.log.event('update_downloaded')
    const win = o.window()
    const box = { type: 'info' as const, message: 'A new version of Locket is ready.', detail: 'Restart to use it. The vault locks.', buttons: ['Restart', 'Later'], defaultId: 0, cancelId: 1 }
    const r = win !== null && !win.isDestroyed() ? await dialog.showMessageBox(win, box) : await dialog.showMessageBox(box)
    if (r.response !== 0) return
    await stopAgent()
    autoUpdater.quitAndInstall()
  })
  autoUpdater.setFeedURL({ url: o.feed })
  const check = (): void => {
    try {
      autoUpdater.checkForUpdates()
    } catch (e) {
      o.log.event('update_error', { message: e instanceof Error ? e.message.slice(0, 200) : 'error' })
    }
  }
  check()
  const timer = setInterval(check, UPDATE_CHECK_INTERVAL_MS).unref()
  return { beforeQuit: async () => {
    clearInterval(timer)
    if (stopOnQuit) await stopAgent()
  } }
}
