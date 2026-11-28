import type { App, BrowserWindow } from 'electron'

const IDLE_MS = 60_000

/** Time spent outside the main app, including when its only window is hidden or minimized. */
export function watchWindowIdle(
  app: App, win: BrowserWindow, yieldingToHelper: () => boolean, onIdle: () => void, onReturn: () => void,
): { checkFocus(): void; stop(): void } {
  let awaySince: number | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  const clearAbsence = (): void => {
    clearTimeout(timer)
    timer = undefined
    awaySince = null
  }
  const away = (): void => {
    if (awaySince !== null) return
    awaySince = performance.now()
    timer = setTimeout(() => {
      timer = undefined
      onIdle()
    }, IDLE_MS)
  }
  const resign = (): void => {
    // Approval deliberately activates the helper to show its Touch ID prompt.
    if (!yieldingToHelper()) away()
  }
  const appInFront = (): boolean => app.isActive() && win.isVisible() && !win.isMinimized()
  const foreground = (): void => {
    if (!appInFront()) return
    // Focus can be delivered before an overdue timer when the event loop resumes.
    const overdue = awaySince !== null && timer !== undefined && performance.now() - awaySince >= IDLE_MS
    clearAbsence()
    if (overdue) onIdle()
    // An app-owned sheet counts as active. Wait for the main window to be key before requesting another prompt.
    if (win.isFocused() && !yieldingToHelper()) onReturn()
  }
  const windowFocus = (): void => { if (win.isFocused()) foreground() }
  // At startup and either end of a helper handoff there may be no corresponding app activation event.
  const checkFocus = (): void => {
    if (stopped) return
    if (yieldingToHelper()) clearAbsence()
    else if (!appInFront() || !win.isFocused()) {
      // The prior interval may have elapsed while an initial unlock was still pending.
      if (timer === undefined) awaySince = null
      away()
    } else if (awaySince !== null) foreground()
  }
  const stop = (): void => {
    stopped = true
    clearAbsence()
    app.off('did-resign-active', resign)
    app.off('did-become-active', foreground)
    win.off('hide', away)
    win.off('minimize', away)
    win.off('show', windowFocus)
    win.off('restore', windowFocus)
    win.off('focus', windowFocus)
    win.off('closed', stop)
  }

  // App activation covers switching apps while a native file picker or a child passphrase sheet is key.
  app.on('did-resign-active', resign)
  app.on('did-become-active', foreground)
  win.on('hide', away)
  win.on('minimize', away)
  win.on('show', windowFocus)
  win.on('restore', windowFocus)
  win.on('focus', windowFocus)
  win.once('closed', stop)
  checkFocus()
  return { checkFocus, stop }
}
