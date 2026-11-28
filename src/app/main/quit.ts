import type { App } from 'electron'

/** Ordinary quit and Squirrel both close every window. The first request owns the final quit or relaunch. */
export function attachQuitHandlers(app: Pick<App, 'on' | 'quit'>, cleanup: () => Promise<void>) {
  let shutdown: Promise<void> | null = null
  let allowQuit = false
  let ordinaryRequested = false
  const quitAfterCleanup = (finish: () => void, prepare?: () => Promise<void>): Promise<void> => shutdown ??= (async () => {
    if (prepare) {
      try {
        await Promise.resolve().then(prepare)
      } catch (error) {
        // A failed update preflight leaves IPC and the window live. An explicit concurrent quit still wins.
        shutdown = null
        if (ordinaryRequested) void quitAfterCleanup(() => app.quit())
        throw error
      }
    }
    // Allow the updater's three-second agent shutdown request to finish, even if another cleanup stalls.
    const bound = new Promise<void>(resolve => setTimeout(resolve, 4_000).unref())
    await Promise.race([Promise.resolve().then(cleanup).catch(() => undefined), bound])
    allowQuit = true
    finish()
  })()

  const ordinaryQuit = (): void => {
    ordinaryRequested = true
    if (shutdown === null) void quitAfterCleanup(() => app.quit())
  }
  app.on('before-quit', event => {
    if (allowQuit) return
    event.preventDefault()
    ordinaryQuit()
  })
  app.on('window-all-closed', ordinaryQuit)
  return quitAfterCleanup
}
