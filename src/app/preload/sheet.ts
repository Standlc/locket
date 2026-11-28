/**
 * The sheet pages' preload (docs/electron-app.md §7.3 sheets.ts): exposes only `window.sheetHost` with ask, submit
 * and cancel, and only in the main frame of a page at exactly locket://app/sheet.html. Sandboxed: CommonJS, `electron`
 * the only import at run time.
 *
 * - First, guards.ts (drops refused, WebRTC globals removed from the main world), whatever the page.
 * - ask() resolves to what this sheet asks (IPC.sheetAsk; the main process answers only this sheet's main frame).
 * - submit(answer) or cancel() sends one answer (IPC.sheetDone), once: later calls do nothing. The answer is copied
 *   into a fresh object of plain fields; the main process validates it again and closes the sheet.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { IPC, SHEET_URL } from '../contracts.js'
import { installGuards } from './guards.js'

installGuards()

function plain(answer: unknown): Record<string, unknown> {
  const a = (typeof answer === 'object' && answer !== null ? answer : {}) as Record<string, unknown>
  const out: Record<string, unknown> = { kind: typeof a['kind'] === 'string' ? a['kind'] : 'cancel' }
  if (typeof a['passphrase'] === 'string') out['passphrase'] = a['passphrase']
  const g = a['grant']
  if (typeof g === 'object' && g !== null) {
    const grant = g as Record<string, unknown>
    out['grant'] = { type: typeof grant['type'] === 'string' ? grant['type'] : '', minutes: typeof grant['minutes'] === 'number' ? grant['minutes'] : null }
  } else {
    out['grant'] = null
  }
  return out
}

if (window.location.href === SHEET_URL && window.top === window) {
  let done = false
  const send = (answer: Record<string, unknown>): void => {
    if (done) return
    done = true
    ipcRenderer.send(IPC.sheetDone, answer)
  }
  contextBridge.exposeInMainWorld('sheetHost', {
    ask: (): Promise<unknown> => ipcRenderer.invoke(IPC.sheetAsk),
    submit: (answer: unknown): void => send(plain(answer)),
    cancel: (): void => send({ kind: 'cancel' }),
  })
}
