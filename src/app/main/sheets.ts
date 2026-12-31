/**
 * Passphrase dialogs render in their own sandboxed WebContentsView over the main window. The main page has
 * no access to the form or its answer. Each view uses the sheet preload and in-memory session and loads SHEET_URL.
 * Only the active view's top frame can answer. Closing, reloading the parent, or losing the renderer cancels.
 * A vault other than the account's default one (SheetsOptions.vault) is named in every dialog (SheetAsk.vault).
 * Folder and import pickers continue to use the system open dialog.
 */
import path from 'node:path'
import { dialog, session, WebContentsView } from 'electron'
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron'
import type { BuildKind, Logger, PassphraseAnswer, PassphraseAsk, Presenter, SheetAnswer, SheetAsk } from '../contracts.js'
import { IPC, SHEET_URL } from '../contracts.js'
import { checkAnswer } from '../sheets/model.js'
import { hardenContents, hardenedWebPreferences, prepareSession } from './hardening.js'
import type { TestHooks } from './test-hooks.js'
import { dialogPath } from './validate.js'
import type { MainWindow } from './window.js'

export const SHEET_PARTITION = 'locket-sheet'
const SHEET_LOAD_TIMEOUT_MS = 15_000

interface OpenSheet {
  contents: WebContents
  ask: SheetAsk
  loadTimeout: NodeJS.Timeout
  resolve(answer: SheetAnswer | null): void
  dispose(): void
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

  async chooseFolder(skill?: { directory: string | null }): Promise<string | null> {
    if (__LOCKET_BUILD__ === 'test') {
      const hooks = this.o.testHooks
      hooks?.dialogs.push({ kind: 'folder', directory: skill?.directory ?? null })
      return dialogPath(hooks?.folder ?? null)
    }
    const win = this.o.main.win
    if (win.isDestroyed()) return null
    const r = await dialog.showOpenDialog(win, {
      properties: skill ? ['openDirectory'] : ['openDirectory', 'createDirectory'],
      message: skill ? 'Choose the project folder for the Codex and Claude Code skill' : 'Choose the repository or folder of the project',
      buttonLabel: skill ? 'Add agent skill' : 'Choose',
      ...(skill?.directory ? { defaultPath: skill.directory } : {}),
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
    const view = new WebContentsView({
      webPreferences: {
        ...hardenedWebPreferences({
          build: this.o.build, partition: SHEET_PARTITION, preload: path.join(this.o.appPath, 'preload', 'sheet.cjs'),
        }),
        transparent: true,
      },
    })
    view.setBackgroundColor('#00000000')
    const wc = view.webContents
    let condemned = false
    hardenContents(wc, { allowed: [SHEET_URL], log: this.o.log, label: 'sheet', onSubframe: () => { condemned = true } })
    return new Promise<SheetAnswer | null>(resolve => {
      const resize = (): void => {
        const { width, height } = parent.getContentBounds()
        view.setBounds({ x: 0, y: 0, width, height })
      }
      const focus = (): void => {
        if (this.live && parent.isFocused() && !wc.isDestroyed()) wc.focus()
      }
      const cancel = (): void => this.finish(s, null)
      const s: OpenSheet = {
        contents: wc, ask, resolve, condemned: () => condemned,
        loadTimeout: setTimeout(() => {
          this.o.log.event('sheet_load_timeout', { kind: ask.kind })
          cancel()
        }, SHEET_LOAD_TIMEOUT_MS),
        dispose: () => {
          parent.off('resize', resize)
          if (!parent.isDestroyed()) {
            parent.webContents.off('focus', focus)
            parent.webContents.off('did-start-loading', cancel)
            parent.contentView.removeChildView(view)
          }
          if (!wc.isDestroyed()) wc.close()
        },
      }
      this.current = s
      this.o.log.event('sheet', { kind: ask.kind })
      this.o.main.sheetWillOpen()
      parent.contentView.addChildView(view)
      resize()
      parent.on('resize', resize)
      parent.webContents.on('focus', focus)
      parent.webContents.once('did-start-loading', cancel)
      wc.once('destroyed', cancel)
      wc.once('render-process-gone', cancel)
      wc.on('before-input-event', (event, input) => {
        if (input.type === 'keyDown' && input.meta && !input.alt && !input.shift && !input.control && input.key.toLowerCase() === 'w') {
          event.preventDefault()
          setImmediate(cancel)
        }
      })
      focus()
      wc.loadURL(SHEET_URL).catch(cancel)
    })
  }

  /** The open sheet when `event` comes from its main frame at SHEET_URL, else null. */
  private sender(event: IpcMainEvent | IpcMainInvokeEvent): OpenSheet | null {
    const s = this.current
    if (s === null || s.condemned() || s.contents.isDestroyed()) return null
    const wc = s.contents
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
    clearTimeout(s.loadTimeout)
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
    if (s !== this.current) return
    this.current = null
    clearTimeout(s.loadTimeout)
    s.dispose()
    this.o.main.sheetDidClose()
    this.o.log.event('sheet_done', { kind: s.ask.kind, answered: answer !== null })
    s.resolve(answer)
  }
}
