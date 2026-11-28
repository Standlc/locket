/**
 * What a test build exposes to Playwright (docs/electron-app.md §10.2): one main-process global, `__locketTest`, read and
 * set with electronApp.evaluate. Never reachable from a page or a socket. main.ts creates it only under
 * `__LOCKET_BUILD__ === 'test'`, so a release or dev bundle contains no reference to it.
 *
 * - events: every log event since startup (capped), as parsed JSON.
 * - folder / importFile: what chooseFolder / chooseImportFile answer instead of showing a dialog (null cancels);
 *   dialogs records each request with the starting directory it was given.
 * - clipboard: every text copy_name wrote, in order, instead of the general pasteboard (0.4's private pasteboard).
 * - mainWindow: the BrowserWindow, for checks such as isVisible(); presenter: the sheets, to drive a passphrase or
 *   setup sheet directly (its page is then driven like any other); approvalUi: the window's approval blocking.
 */
import type { BrowserWindow } from 'electron'
import type { ApprovalUi, Presenter } from '../contracts.js'
import type { RunAnswer, RunPresentation } from '../sheets/run-model.js'
import type { TokenAnswer, TokenPresentation } from '../sheets/token-model.js'

export const MAX_EVENTS = 5_000

export interface TestHooks {
  tokenPanel?: (model: TokenPresentation) => Promise<TokenAnswer | null>
  runPanel?: (model: RunPresentation) => Promise<RunAnswer | null>
  events: Record<string, unknown>[]
  folder: string | null
  importFile: string | null
  dialogs: { kind: 'folder' | 'import_file'; directory: string | null }[]
  clipboard: string[]
  mainWindow: BrowserWindow | null
  presenter: Presenter | null
  approvalUi: ApprovalUi | null
}

declare global {
  // eslint-disable-next-line no-var
  var __locketTest: TestHooks | undefined
}

export function installTestHooks(): TestHooks {
  const hooks: TestHooks = { events: [], folder: null, importFile: null, dialogs: [], clipboard: [], mainWindow: null, presenter: null, approvalUi: null }
  globalThis.__locketTest = hooks
  return hooks
}

/** A log writer that also records the event for the tests. */
export function recordingWriter(hooks: TestHooks, write: (line: string) => void): (line: string) => void {
  return line => {
    write(line)
    if (hooks.events.length >= MAX_EVENTS) hooks.events.shift()
    try {
      hooks.events.push(JSON.parse(line) as Record<string, unknown>)
    } catch {
      // not JSON: nothing to record
    }
  }
}
