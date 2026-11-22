/**
 * Updates (docs/electron-app.md §9.2): Electron's autoUpdater (Squirrel.Mac, which installs only an update signed with
 * the same Developer ID) on __LS_UPDATE_FEED__. Release builds only; an empty feed (every build for now, §12.1) turns
 * it off entirely.
 *
 * - Checked at start and every 6 hours. A downloaded update is offered; Restart sends the agent `shutdown` (bounded,
 *   so the vault locks and a new CLI never talks to an old agent) and then quitAndInstall. If the user waits, the
 *   update applies at the next launch, so the same shutdown runs before the app quits (beforeQuit).
 */
import { autoUpdater, dialog } from 'electron'
import type { BrowserWindow } from 'electron'
import type { AgentLink, BuildKind, Logger } from '../contracts.js'

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
const SHUTDOWN_TIMEOUT_MS = 3_000

export interface Updates {
  /** Before the app quits: stop the agent when an update is waiting. Never throws. */
  beforeQuit(): Promise<void>
}

const OFF: Updates = { beforeQuit: async () => undefined }

export function startUpdates(o: { build: BuildKind; feed: string; agent: AgentLink; log: Logger; window(): BrowserWindow | null }): Updates {
  if (o.build !== 'release' || o.feed === '') return OFF
  let downloaded = false
  let stopped: Promise<void> | null = null
  const stopAgent = (): Promise<void> => stopped ??= (async () => {
    const timeout = new Promise<null>(resolve => setTimeout(() => resolve(null), SHUTDOWN_TIMEOUT_MS).unref())
    const r = await Promise.race([o.agent.send({ type: 'shutdown' }, SHUTDOWN_TIMEOUT_MS, { start: false }).catch(() => null), timeout])
    o.log.event('update_agent_shutdown', { ok: r !== null && r.ok })
  })()
  autoUpdater.on('error', e => o.log.event('update_error', { message: e.message.slice(0, 200) }))
  autoUpdater.on('update-downloaded', async () => {
    downloaded = true
    o.log.event('update_downloaded')
    const win = o.window()
    const box = { type: 'info' as const, message: 'A new version of Load Secrets is ready.', detail: 'Restart to use it. The vault locks.', buttons: ['Restart', 'Later'], defaultId: 0, cancelId: 1 }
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
  setInterval(check, CHECK_EVERY_MS).unref()
  return { beforeQuit: async () => { if (downloaded) await stopAgent() } }
}
