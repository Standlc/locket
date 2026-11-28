import type { App } from 'electron'

/** Ordinary quit and Squirrel both close every window. The first request owns the final quit or relaunch. */
export function attachQuitHandlers(app: Pick<App, 'on' | 'quit'>, cleanup: () => Promise<void>) {
  let shutdown: Promise<void> | null = null
  let allowQuit = false
  const quitAfterCleanup = (finish: () => void): Promise<void> => shutdown ??= (async () => {
    // Allow the updater's three-second agent shutdown request to finish, even if another cleanup stalls.
    const bound = new Promise<void>(resolve => setTimeout(resolve, 4_000).unref())
    await Promise.race([Promise.resolve().then(cleanup).catch(() => undefined), bound])
    allowQuit = true
    finish()
  })()

  app.on('before-quit', event => {
    if (allowQuit) return
    event.preventDefault()
    void quitAfterCleanup(() => app.quit())
  })
  app.on('window-all-closed', () => { void quitAfterCleanup(() => app.quit()) })
  return quitAfterCleanup
}
