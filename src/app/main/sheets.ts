/**
 * The Presenter of contracts.ts (docs/electron-app.md §7.3 sheets.ts; 0.4 Presenter.swift LivePresenter).
 *
 * - askPassphrase / askNewPassphrase: a modal child BrowserWindow of the main window (a sheet on macOS), with the
 *   hardened webPreferences, its own preload (preload/sheet.cjs) and its own in-memory partition (`locket-sheet`, the same
 *   scheme handler and session hardening), loading exactly SHEET_URL. One sheet at a time: a second ask while one is
 *   open is a cancel.
 * - IPC.sheetAsk and IPC.sheetDone are answered only for the open sheet's WebContents, from its main frame at
 *   SHEET_URL. The answer is taken once and checked again (model.ts checkAnswer; anything off is a cancel), then the
 *   sheet is destroyed and the reference dropped: the passphrase is handed to the caller and kept nowhere here. A sheet
 *   closed any other way (⌘W, the main window closing, a renderer crash, its renderer ended for a subframe by
 *   hardening.ts) is a cancel: it is never loaded again, so no ask is left pending.
 * - A vault other than the account's default one (SheetsOptions.vault) is named in every sheet (SheetAsk.vault).
 * - The sheet's height follows its content (clamped to 120–640 px). Its native opening animation starts after
 *   Chromium paints the form at the fitted size. Test builds keep the window hidden for Playwright.
 * - chooseFolder / chooseImportFile: dialog.showOpenDialog on the main window with Presenter.swift's options. Test
 *   builds never show a dialog: they answer from test-hooks.ts.
 */
import path from 'node:path'
import { BrowserWindow, dialog, nativeTheme, session } from 'electron'
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import type { BuildKind, Logger, PassphraseAnswer, PassphraseAsk, Presenter, SheetAnswer, SheetAsk } from '../contracts.js'
import { IPC, SHEET_URL } from '../contracts.js'
import { checkAnswer } from '../sheets/model.js'
import { hardenContents, hardenedWebPreferences, prepareSession } from './hardening.js'
import { nextSheetHeight, paintSizedSheet } from './sheet-size.js'
import type { TestHooks } from './test-hooks.js'
import { dialogPath } from './validate.js'
import type { MainWindow } from './window.js'

export const SHEET_PARTITION = 'locket-sheet'
export const SHEET_WIDTH = 392
const MIN_HEIGHT = 120
const MAX_HEIGHT = 640
const SHEET_LOAD_TIMEOUT_MS = 15_000

interface OpenSheet {
  win: BrowserWindow
  ask: SheetAsk
  done: boolean
  resolve(answer: SheetAnswer | null): void
  /** A subframe was refused: the renderer is about to be ended (hardening.ts). */
  condemned(): boolean
}

export interface SheetsOptions {
  main: MainWindow
  appPath: string
  build: BuildKind
  offscreen: boolean
  /** The vault when it is not the account's default one (home.ts shownVault): each sheet names it. */
  vault: string | null
  log: Logger
  /** Test builds only. */
  testHooks: TestHooks | null
}

export class Sheets implements Presenter {
  private current: OpenSheet | null = null
  private readonly live: boolean

  constructor(private readonly o: SheetsOptions) {
    this.live = !o.offscreen
  }

  /** Registers IPC.sheetAsk and IPC.sheetDone (once per process). */
  attach(ipc: IpcMain): void {
    ipc.handle(IPC.sheetAsk, event => this.onAsk(event))
    ipc.on(IPC.sheetDone, (event, answer: unknown) => this.onDone(event, answer))
  }

  async askPassphrase(ask: PassphraseAsk): Promise<PassphraseAnswer | null> {
    const a = await this.open({ kind: 'passphrase', ask, ...this.vault() })
    return a?.kind === 'passphrase' ? { passphrase: a.passphrase, grant: a.grant } : null
  }

  async askNewPassphrase(): Promise<string | null> {
    const a = await this.open({ kind: 'setup', ...this.vault() })
    return a?.kind === 'setup' ? a.passphrase : null
  }

  async chooseFolder(): Promise<string | null> {
    if (__LOCKET_BUILD__ === 'test') {
      const hooks = this.o.testHooks
      hooks?.dialogs.push({ kind: 'folder', directory: null })
      return dialogPath(hooks?.folder ?? null)
    }
    const win = this.o.main.win
    if (win.isDestroyed()) return null
    const r = await dialog.showOpenDialog(win, {
      properties: ['openDirectory', 'createDirectory'],
      message: 'Choose the repository or folder of the project',
      buttonLabel: 'Choose',
    })
    return r.canceled ? null : dialogPath(r.filePaths[0] ?? null)
  }

  async chooseImportFile(directory: string | null): Promise<string | null> {
    if (__LOCKET_BUILD__ === 'test') {
      const hooks = this.o.testHooks
      hooks?.dialogs.push({ kind: 'import_file', directory })
      return dialogPath(hooks?.importFile ?? null)
    }
    const win = this.o.main.win
    if (win.isDestroyed()) return null
    const start = dialogPath(directory)
    const r = await dialog.showOpenDialog(win, {
      properties: ['openFile', 'showHiddenFiles'],
      message: 'Choose a .env file to import',
      buttonLabel: 'Import',
      ...(start === null ? {} : { defaultPath: start }),
    })
    return r.canceled ? null : dialogPath(r.filePaths[0] ?? null)
  }

  private vault(): { vault?: string } {
    return this.o.vault === null ? {} : { vault: this.o.vault }
  }

  /** Cancels the open sheet (the main window is closing). */
  closeAll(): void {
    if (this.current !== null) this.finish(this.current, null)
  }

  private async open(ask: SheetAsk): Promise<SheetAnswer | null> {
    const parent = this.o.main.win
    const refused = (): boolean => {
      if (this.current === null && !parent.isDestroyed()) return false
      this.o.log.event('sheet_refused', { kind: ask.kind, why: this.current !== null ? 'busy' : 'no window' })
      return true
    }
    if (refused()) return null
    await prepareSession(session.fromPartition(SHEET_PARTITION), { build: this.o.build, devOrigin: null, webRoot: path.join(this.o.appPath, 'web'), log: this.o.log, label: 'sheet' })
    if (refused()) return null
    this.o.main.sheetWillOpen()
    const win = new BrowserWindow({
      parent,
      modal: true,
      show: false,
      width: SHEET_WIDTH,
      height: 300,
      useContentSize: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      title: 'Locket',
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#18181b' : '#ffffff', // Match the sheet's popover surface.
      webPreferences: hardenedWebPreferences({
        build: this.o.build, partition: SHEET_PARTITION, preload: path.join(this.o.appPath, 'preload', 'sheet.cjs'),
      }),
    })
    win.setContentProtection(true)
    const wc = win.webContents
    let condemned = false
    hardenContents(wc, { allowed: [SHEET_URL], log: this.o.log, label: 'sheet', onSubframe: () => { condemned = true } })
    return new Promise<SheetAnswer | null>(resolve => {
      const s: OpenSheet = { win, ask, done: false, resolve, condemned: () => condemned }
      this.current = s
      this.o.log.event('sheet', { kind: ask.kind })
      const timeout = setTimeout(() => {
        this.o.log.event('sheet_load_timeout', { kind: ask.kind })
        this.finish(s, null)
      }, SHEET_LOAD_TIMEOUT_MS)
      wc.once('did-finish-load', () => {
        void this.fit(s, () => {
          clearTimeout(timeout)
          if (this.live) win.show()
        }).catch(() => this.finish(s, null))
      })
      win.once('closed', () => {
        clearTimeout(timeout)
        this.finish(s, null)
      })
      wc.on('render-process-gone', () => this.finish(s, null))
      win.loadURL(SHEET_URL).catch(() => this.finish(s, null))
    })
  }

  /** Fit the initial form before presenting it, then follow height changes such as validation messages. */
  private async fit(s: OpenSheet, show: () => void): Promise<void> {
    const wc = s.win.webContents
    const isOpen = (): boolean => !s.done && !s.win.isDestroyed() && !s.condemned() && !wc.isCrashed()
    let last = -1
    while (isOpen()) {
      const first = last === -1
      last = await nextSheetHeight(wc, last)
      // No resize once the renderer is condemned or gone: AppKit would lay out a view Chromium is tearing down.
      if (!isOpen()) return
      s.win.setContentSize(SHEET_WIDTH, Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, last)))
      if (first) {
        await paintSizedSheet(wc, s.win.getContentBounds().height)
        if (isOpen()) show()
      }
    }
  }

  /** The open sheet when `event` comes from its main frame at SHEET_URL, else null. */
  private sender(event: IpcMainEvent | IpcMainInvokeEvent): OpenSheet | null {
    const s = this.current
    if (s === null || s.done || s.win.isDestroyed()) return null
    const wc: WebContents = s.win.webContents
    const frame = event.senderFrame
    if (event.sender !== wc || frame === null || frame.parent !== null || frame.url !== SHEET_URL) return null
    const main = wc.mainFrame
    return frame.processId === main.processId && frame.routingId === main.routingId ? s : null
  }

  private onAsk(event: IpcMainInvokeEvent): SheetAsk {
    const s = this.sender(event)
    if (s === null) {
      this.o.log.event('sheet_ipc_refused', { channel: IPC.sheetAsk })
      throw new Error('refused')
    }
    return structuredClone(s.ask)
  }

  private onDone(event: IpcMainEvent, raw: unknown): void {
    const s = this.sender(event)
    if (s === null) {
      this.o.log.event('sheet_ipc_refused', { channel: IPC.sheetDone })
      return
    }
    const answer = checkAnswer(s.ask, raw)
    if (answer === null) this.o.log.event('sheet_answer_refused', { kind: s.ask.kind })
    this.finish(s, answer?.kind === 'cancel' ? null : answer)
  }

  private finish(s: OpenSheet, answer: SheetAnswer | null): void {
    if (s.done) return
    s.done = true
    if (this.current === s) this.current = null
    if (!s.win.isDestroyed()) s.win.destroy()
    this.o.main.sheetDidClose()
    this.o.log.event('sheet_done', { kind: s.ask.kind, answered: answer !== null })
    s.resolve(answer)
  }
}
