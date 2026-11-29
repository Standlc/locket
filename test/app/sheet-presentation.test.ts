import { EventEmitter } from 'node:events'
import { BrowserWindow } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { nextSheetHeight, paintSizedSheet } from '../../src/app/main/sheet-size.js'
import { Sheets } from '../../src/app/main/sheets.js'
import type { MainWindow } from '../../src/app/main/window.js'

vi.mock('electron', () => ({
  BrowserWindow: vi.fn(),
  nativeTheme: { shouldUseDarkColors: true },
  session: { fromPartition: vi.fn() },
}))
vi.mock('../../src/app/main/hardening.js', () => ({
  prepareSession: vi.fn(), hardenContents: vi.fn(), hardenedWebPreferences: vi.fn(),
}))
vi.mock('../../src/app/main/sheet-size.js', () => ({ nextSheetHeight: vi.fn(), paintSizedSheet: vi.fn() }))

afterEach(() => { vi.useRealTimers() })

it('presents the fitted sheet once its form is painted, even if the empty page signalled ready earlier', async () => {
  vi.useFakeTimers()
  const contents = Object.assign(new EventEmitter(), { isCrashed: () => false })
  let height = 300
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    isDestroyed: () => false,
    setContentProtection: vi.fn(), loadURL: vi.fn().mockResolvedValue(undefined), show: vi.fn(),
    setContentSize: vi.fn((_width: number, h: number) => { height = h }),
    getContentBounds: () => ({ height }),
    destroy: () => win.emit('closed'),
  })
  vi.mocked(BrowserWindow).mockImplementation(() => win as unknown as BrowserWindow)
  vi.mocked(nextSheetHeight).mockResolvedValueOnce(328).mockResolvedValueOnce(360)
    .mockImplementation(() => new Promise(() => {}))
  let painted!: () => void
  vi.mocked(paintSizedSheet).mockReturnValue(new Promise(resolve => { painted = resolve }))
  const main = { win, sheetWillOpen: vi.fn(), sheetDidClose: vi.fn() } as unknown as MainWindow
  const sheets = new Sheets({ main, appPath: '/app', build: 'dev', offscreen: false, log: { event: vi.fn() }, testHooks: null })

  const answer = sheets.askNewPassphrase()
  await vi.advanceTimersByTimeAsync(0)
  win.emit('ready-to-show')
  contents.emit('did-finish-load')
  await vi.advanceTimersByTimeAsync(1_500)
  expect(paintSizedSheet).toHaveBeenCalledWith(contents, 328)
  expect(win.show).not.toHaveBeenCalled()

  painted()
  await vi.advanceTimersByTimeAsync(20_000)
  expect(win.show).toHaveBeenCalledOnce()
  expect(win.setContentSize).toHaveBeenLastCalledWith(392, 360)
  expect(main.sheetDidClose).not.toHaveBeenCalled()
  sheets.closeAll()
  await expect(answer).resolves.toBeNull()
})
