/**
 * The application menu (docs/electron-app.md §7.3 menu.ts; 0.4 App.swift MainMenu): App (About, Install and Uninstall
 * `locket` Command in release builds, Hide, Hide Others, Show All, Quit ⌘Q), Edit (the text fields need it: roles,
 * except Paste, which is paste.ts's item: the role's action, refused while the pasteboard holds files), Window
 * (Minimize ⌘M, Close ⌘W, and Toggle Developer Tools in dev builds, the only ones with DevTools). Nothing in it takes
 * input from the page.
 */
import fs from 'node:fs'
import { app, clipboard, dialog, Menu } from 'electron'
import type { BrowserWindow, MenuItemConstructorOptions, MessageBoxOptions } from 'electron'
import type { BuildKind, Logger } from '../contracts.js'
import { InstallError, installCommand, uninstallCommand } from './install.js'
import { pasteItem } from './paste.js'

export interface MenuOptions {
  build: BuildKind
  log: Logger
  window(): BrowserWindow | null
  checkForUpdates(): void
}

async function showMessage(win: BrowserWindow | null, box: MessageBoxOptions): Promise<void> {
  if (win !== null && !win.isDestroyed()) await dialog.showMessageBox(win, box)
  else await dialog.showMessageBox(box)
}

const updateMessages = {
  current: { type: 'info', message: 'Locket is up to date.' },
  error: { type: 'warning', message: 'Locket could not check for updates.', detail: 'Check your internet connection and try again.' },
  'other-vault': { type: 'info', message: 'Updates are managed from the default vault.', detail: 'Close this vault window, open Locket from Applications, and choose Locket → Check for Updates…' },
} satisfies Record<string, MessageBoxOptions>

export function showUpdateCheckResult(win: BrowserWindow | null, result: keyof typeof updateMessages): Promise<void> {
  return showMessage(win, { ...updateMessages[result], buttons: ['OK'] })
}

async function runInstall(o: MenuOptions, what: 'install' | 'uninstall'): Promise<void> {
  const exe = fs.realpathSync(process.execPath)
  let message: string
  let failed = false
  try {
    message = what === 'install' ? await installCommand(exe) : await uninstallCommand(exe)
  } catch (e) {
    if (e instanceof InstallError && e.message === 'cancelled') return
    failed = true
    message = e instanceof Error ? e.message : 'The command failed.'
  }
  o.log.event('install_command', { what, ok: !failed })
  await showMessage(o.window(), { type: failed ? 'warning' : 'info', message: failed ? `Could not ${what} the locket command.` : 'Done.', detail: message, buttons: ['OK'] })
}

export function template(o: MenuOptions): MenuItemConstructorOptions[] {
  const name = 'Locket'
  const releaseItems: MenuItemConstructorOptions[] = o.build === 'release'
    ? [
        { label: 'Check for Updates…', click: o.checkForUpdates },
        { type: 'separator' },
        { label: 'Install “locket” Command…', click: () => void runInstall(o, 'install') },
        { label: 'Uninstall “locket” Command', click: () => void runInstall(o, 'uninstall') },
        { type: 'separator' },
      ]
    : []
  return [
    {
      label: name,
      submenu: [
        { role: 'about', label: `About ${name}` },
        { type: 'separator' },
        ...releaseItems,
        { role: 'hide', label: `Hide ${name}` },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit', label: `Quit ${name}` },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' },
        pasteItem({ pasteboard: clipboard, paste: () => Menu.sendActionToFirstResponder('paste:'), log: o.log }),
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Window',
      role: 'window',
      submenu: [
        { role: 'minimize' }, { role: 'close' },
        ...(o.build === 'dev' ? [{ type: 'separator' as const }, { role: 'toggleDevTools' as const }] : []),
      ],
    },
  ]
}

export function installMenu(o: MenuOptions): void {
  app.setAboutPanelOptions({ applicationName: 'Locket', applicationVersion: __LOCKET_VERSION__, version: '' })
  Menu.setApplicationMenu(Menu.buildFromTemplate(template(o)))
}
