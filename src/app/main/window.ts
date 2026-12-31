/**
 * The one window (docs/electron-app.md §7.2, §7.4; 0.4 WebWindow.swift and the ApprovalUi half of Approval.swift).
 *
 * - A BrowserWindow with hardening.ts's webPreferences (partition `locket`, preload/bridge.cjs) loading START_URL, or
 *   exactly the dev URL in development. 980×640 content, at least 760×460, centred, a hidden title bar over a
 *   full-size page (titleBarStyle 'hidden'; the top 24 px drag the window, as WindowDragRegion did), the page's
 *   background, content protection on. Shown on ready-to-show unless offscreen; never restored from saved state.
 * - Titled by contracts.ts windowTitle, which names a vault other than the account's default one (home.ts
 *   shownVault). The page's <title> never replaces it (page-title-updated is dropped), so the page cannot hide it.
 * - Navigation, popups, <webview> and subframes per hardening.ts; a renderer that dies is replaced by a fresh load of
 *   the page, except after more than MAX_SUBFRAME_RELOADS renderers were ended for a subframe: the app's page has none,
 *   so a page that keeps making them is not loaded again (and no benign path can loop); the window stays, empty, and
 *   closing it quits as always.
 * - ApprovalUi: begin() yields activation to the helper (live builds; test builds only log `called: false`), stops
 *   every keyboard event reaching the page (before-input-event; the page's own overlay, driven by the bridge's
 *   `approval` event, takes the clicks) and makes the window unfocusable, so a click on it cannot make it key or main
 *   while the helper's panel or the Touch ID sheet waits. setEnabled(false) is not used: on macOS it attaches an
 *   invisible sheet. While a passphrase dialog is open, the window accepts input in the isolated dialog view. end() undoes all of it and, when the window is not
 *   focused, activates the app (live builds only).
 */
import path from 'node:path'
import { app, BrowserWindow, nativeTheme } from 'electron'
import type { ApprovalUi, BuildKind, Logger } from '../contracts.js'
import { START_URL, windowTitle } from '../contracts.js'
import { HELPER_ID } from '../../bundle.js'
import type { Activation } from './activation.js'
import { hardenContents, hardenedWebPreferences } from './hardening.js'
import { watchWindowIdle } from './idle-lock.js'

export const MAIN_PARTITION = 'locket'
export const CONTENT_WIDTH = 980
export const CONTENT_HEIGHT = 640
export const MIN_WIDTH = 760
export const MIN_HEIGHT = 460
const DRAG_HEIGHT = 24
/** Loads of the page after a renderer was ended for a subframe (hardening.ts), per window. */
export const MAX_SUBFRAME_RELOADS = 3

/** A user stylesheet (the page's CSP does not apply to it): the top edge drags the window. */
const DRAG_CSS = `html::before { content: ""; position: fixed; top: 0; left: 0; right: 0; height: ${DRAG_HEIGHT}px; z-index: 2147483647; -webkit-app-region: drag; app-region: drag; }`

export function backgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? '#09090b' : '#ffffff'
}

export interface MainWindowOptions {
  appPath: string
  build: BuildKind
  /** Never on screen (test builds). */
  offscreen: boolean
  devUrl: { url: string; origin: string } | null
  /** The vault when it is not the account's default one (home.ts shownVault), else null. */
  vault: string | null
  log: Logger
  activation: Activation
}

export class MainWindow {
  readonly win: BrowserWindow
  readonly startUrl: string
  readonly approvalUi: ApprovalUi
  private readonly live: boolean
  private blocking = false
  private sheetOpen = false
  private crashes = 0
  private subframeEnds = 0
  private shown = false
  private idleWatch?: ReturnType<typeof watchWindowIdle>

  constructor(private readonly o: MainWindowOptions) {
    this.live = !o.offscreen
    this.startUrl = o.devUrl?.url ?? START_URL
    this.win = new BrowserWindow({
      width: CONTENT_WIDTH,
      height: CONTENT_HEIGHT,
      useContentSize: true,
      minWidth: MIN_WIDTH,
      minHeight: MIN_HEIGHT,
      center: true,
      show: false,
      title: windowTitle(o.devUrl !== null, o.vault),
      titleBarStyle: 'hidden',
      backgroundColor: backgroundColor(),
      webPreferences: hardenedWebPreferences({ build: o.build, partition: MAIN_PARTITION, preload: path.join(o.appPath, 'preload', 'bridge.cjs') }),
    })
    const win = this.win
    win.setContentProtection(true)
    const wc = win.webContents
    hardenContents(wc, { allowed: [this.startUrl], log: o.log, label: 'main', onSubframe: () => { this.subframeEnds++ } })
    wc.on('before-input-event', event => {
      if (this.blocking || this.sheetOpen) event.preventDefault()
    })
    win.on('page-title-updated', event => event.preventDefault())
    wc.on('dom-ready', () => {
      wc.insertCSS(DRAG_CSS, { cssOrigin: 'user' }).catch(() => undefined)
      wc.setVisualZoomLevelLimits(1, 1).catch(() => undefined)
    })
    wc.on('render-process-gone', (_event, details) => {
      this.crashes++
      const reload = this.subframeEnds <= MAX_SUBFRAME_RELOADS
      o.log.event('webcontent_terminated', { count: this.crashes, reason: details.reason, reload })
      // Reload outside the render-process-gone dispatch (re-entrant navigation of a dead renderer is fragile in Electron).
      if (reload) setImmediate(() => { if (!win.isDestroyed()) this.load() })
    })
    win.once('ready-to-show', () => this.firstShow())
    wc.once('did-fail-load', () => this.firstShow())
    const theme = (): void => { if (!win.isDestroyed()) win.setBackgroundColor(backgroundColor()) }
    nativeTheme.on('updated', theme)
    win.once('closed', () => nativeTheme.off('updated', theme))

    this.approvalUi = {
      begin: () => {
        this.blocking = true
        this.idleWatch?.checkFocus()
        const called = this.live && o.activation.yieldActivation(HELPER_ID)
        o.log.event('yield_activation', { to: HELPER_ID, called })
        if (this.live && !this.sheetOpen && !win.isDestroyed()) win.setFocusable(false)
      },
      end: () => {
        this.blocking = false
        if (win.isDestroyed()) return
        if (this.live) win.setFocusable(true)
        const needed = this.live && !win.isFocused()
        if (needed) {
          o.activation.activate()
          win.focus()
        }
        this.idleWatch?.checkFocus()
        o.log.event('activate', { called: needed, reason: 'approval' })
      },
    }
  }

  load(): void {
    this.win.loadURL(this.startUrl).catch(() => undefined)
  }

  watchIdle(onIdle: () => void, onReturn: () => void): () => void {
    if (!this.live) return () => undefined
    const watch = watchWindowIdle(app, this.win, () => this.blocking && !this.sheetOpen, onIdle, onReturn)
    this.idleWatch = watch
    return () => {
      this.idleWatch = undefined
      watch.stop()
    }
  }

  private firstShow(): void {
    if (this.shown || this.win.isDestroyed()) return
    this.shown = true
    if (!this.live) return
    this.win.show()
  }

  /** `show` from the CLI (activate unless the CLI runs `open -a` next), `second-instance`, or a Dock reopen. */
  bringForward(reason: string, activate: boolean): void {
    const win = this.win
    if (!this.live || !this.shown || win.isDestroyed()) {
      this.o.log.event('activate', { called: false, reason })
      return
    }
    if (win.isMinimized()) win.restore()
    if (activate) {
      win.show()
      app.focus()
      win.focus()
    } else {
      // Ordered front without taking focus: the CLI's `open -a` (or the Dock) is what activates the app.
      win.showInactive()
    }
    this.o.log.event('activate', { called: activate, reason })
  }

  /** Keep the underlying document out of the tab order and accessibility tree while the dialog has focus. */
  sheetWillOpen(): void {
    this.sheetOpen = true
    if (this.win.isDestroyed()) return
    void this.win.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: 'document.documentElement.inert = true' }]).catch(() => {})
    if (this.live) {
      this.win.setFocusable(true)
      if (!this.win.isFocused()) this.bringForward('passphrase', true)
    }
  }

  sheetDidClose(): void {
    this.sheetOpen = false
    if (this.win.isDestroyed()) return
    void this.win.webContents.executeJavaScriptInIsolatedWorld(1001, [{ code: 'document.documentElement.inert = false' }]).catch(() => {})
    if (this.live && this.blocking) this.win.setFocusable(false)
    else if (this.live && this.win.isFocused()) this.win.webContents.focus()
  }
}
