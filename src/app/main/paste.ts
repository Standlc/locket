/**
 * Edit > Paste (docs/electron-app.md §7.2 Files, §7.3 menu.ts). No `electron` import at run time: menu.ts passes
 * Electron's clipboard and Menu, so the decision is unit-tested with fakes.
 *
 * - The item has the role's label and ⌘V, and does what the role does (`paste:` sent to the first responder: the
 *   focused page, the sheet, or a native panel's text field), unless the general pasteboard holds files: a file copied
 *   in Finder reaches page script on paste (the paste event's clipboardData.files, in any frame of the page), outside
 *   choose_import_file and import-file.ts's rules. That paste is refused and logged; text pastes as before.
 * - The pasteboard is only asked which types it holds (Chromium's `text/uri-list`, which is what makes Blink hand a
 *   paste's files to the page, and the raw macOS file types); nothing is read from it here. A question that fails
 *   counts as files (refused).
 * - There is no Paste and Match Style item, and a page cannot paste by itself: clipboard-read is denied (hardening.ts)
 *   and Blink allows document.execCommand('paste') only from the menu or a key binding.
 */
import type { MenuItemConstructorOptions } from 'electron'
import type { Logger } from '../contracts.js'

/** The part of Electron's clipboard this needs (the main process's has() answers asynchronously). */
export interface Pasteboard {
  has(format: string): Promise<boolean>
}

/** Chromium's type for file URLs on the pasteboard. */
export const FILES_FORMAT = 'text/uri-list'
/** The macOS pasteboard types of files (a file URL per item, the legacy list of paths), as Electron names raw types. */
export const RAW_FILE_FORMATS: readonly string[] = ['public.file-url', 'NSFilenamesPboardType']
  .map(t => `electron application/osclipboard;format="${t}"`)

export async function pasteboardHoldsFiles(p: Pasteboard): Promise<boolean> {
  const answers = await Promise.all([FILES_FORMAT, ...RAW_FILE_FORMATS].map(f => p.has(f).catch(() => true)))
  return answers.some(Boolean)
}

export interface PasteOptions {
  pasteboard: Pasteboard
  /** The role's action: Menu.sendActionToFirstResponder('paste:'). */
  paste(): void
  log: Logger
}

export function pasteItem(o: PasteOptions): MenuItemConstructorOptions {
  return {
    label: 'Paste',
    accelerator: 'CommandOrControl+V',
    click: () => {
      void pasteboardHoldsFiles(o.pasteboard).then(files => {
        if (files) o.log.event('paste_refused', { reason: 'files' })
        else o.paste()
      })
    },
  }
}
