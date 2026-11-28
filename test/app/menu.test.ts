import { dialog, type BrowserWindow } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { showUpdateCheckResult, template, type MenuOptions } from '../../src/app/main/menu.js'

vi.mock('electron', () => ({
  app: {}, clipboard: {}, Menu: {},
  dialog: { showMessageBox: vi.fn() },
}))

function updateItem(build: MenuOptions['build'], checkForUpdates = vi.fn()) {
  const menu = template({ build, log: { event: vi.fn() }, window: () => null, checkForUpdates })
  const items = menu.find(item => item.label === 'Locket')?.submenu
  if (!Array.isArray(items)) throw new Error('Missing Locket application menu')
  return items.find(item => item.label === 'Check for Updates…')
}

describe('Check for Updates…', () => {
  afterEach(() => { vi.clearAllMocks() })

  it('dispatches a manual update check when selected from the release application menu', () => {
    const check = vi.fn()
    const item = updateItem('release', check)
    expect(check).not.toHaveBeenCalled()
    const click = item?.click as (() => void) | undefined
    expect(click).toBeTypeOf('function')
    click!()
    expect(check).toHaveBeenCalledOnce()
  })

  it.each(['dev', 'test'] as const)('omits the command from the %s application menu', build => {
    expect(updateItem(build)).toBeUndefined()
  })

  it('shows an up-to-date result as a sheet attached to the active window', async () => {
    const window = { isDestroyed: () => false } as BrowserWindow
    await showUpdateCheckResult(window, 'current')
    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith(window, {
      type: 'info', message: 'Locket is up to date.', buttons: ['OK'],
    })
  })

  it('shows the retry advice without attaching to a destroyed window', async () => {
    const window = { isDestroyed: () => true } as BrowserWindow
    await showUpdateCheckResult(window, 'error')
    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith({
      type: 'warning', message: 'Locket could not check for updates.',
      detail: 'Check your internet connection and try again.', buttons: ['OK'],
    })
  })

  it('directs users of another vault to the default app when there is no parent window', async () => {
    await showUpdateCheckResult(null, 'other-vault')
    expect(dialog.showMessageBox).toHaveBeenCalledExactlyOnceWith({
      type: 'info', message: 'Updates are managed from the default vault.',
      detail: 'Close this vault window, open Locket from Applications, and choose Locket → Check for Updates…',
      buttons: ['OK'],
    })
  })
})
