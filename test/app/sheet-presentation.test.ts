import { EventEmitter } from 'node:events'
import { WebContentsView, type IpcMain } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { IPC, SHEET_URL } from '../../src/app/contracts.js'
import { Sheets } from '../../src/app/main/sheets.js'
import type { MainWindow } from '../../src/app/main/window.js'

vi.mock('electron', () => ({ WebContentsView: vi.fn(), session: { fromPartition: vi.fn() } }))
vi.mock('../../src/app/main/hardening.js', () => ({
  prepareSession: vi.fn(), hardenContents: vi.fn(), hardenedWebPreferences: vi.fn(),
}))

function fixture() {
  const frame = { url: SHEET_URL, parent: null, processId: 1, routingId: 2 }
  const contents = Object.assign(new EventEmitter(), {
    mainFrame: frame, isDestroyed: () => false, focus: vi.fn(),
    loadURL: vi.fn().mockResolvedValue(undefined), close: vi.fn(),
  })
  const view = { webContents: contents, setBounds: vi.fn(), setBackgroundColor: vi.fn() }
  vi.mocked(WebContentsView).mockImplementation(() => view as unknown as WebContentsView)
  const parent = Object.assign(new EventEmitter(), {
    webContents: new EventEmitter(), isFocused: () => true, isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentBounds: vi.fn(() => ({ x: 40, y: 50, width: 980, height: 640 })),
  })
  const main = { win: parent, sheetWillOpen: vi.fn(), sheetDidClose: vi.fn() }
  const sheets = new Sheets({ main: main as unknown as MainWindow, appPath: '/app', build: 'dev', offscreen: false,
    log: { event: vi.fn() }, testHooks: null })
  const ipc = Object.assign(new EventEmitter(), { handle: vi.fn() })
  sheets.attach(ipc as unknown as IpcMain)
  return { contents, view, parent, main, sheets, ipc, sender: { sender: contents, senderFrame: frame } }
}

afterEach(() => { vi.useRealTimers() })

it('uses one full-window dialog view and takes an answer only from its own top frame', async () => {
  vi.useFakeTimers()
  const { contents, view, parent, main, sheets, ipc, sender } = fixture()
  const answer = sheets.askNewPassphrase()
  await vi.advanceTimersByTimeAsync(0)
  expect(parent.contentView.addChildView).toHaveBeenCalledExactlyOnceWith(view)
  expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 980, height: 640 })
  expect(contents.loadURL).toHaveBeenCalledWith(SHEET_URL)
  await expect(sheets.askNewPassphrase()).resolves.toBeNull()
  parent.getContentBounds.mockReturnValue({ x: 30, y: 10, width: 760, height: 460 })
  parent.emit('resize')
  expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 760, height: 460 })

  const ask = ipc.handle.mock.calls[0]![1]
  expect(() => ask({ ...sender, sender: parent.webContents })).toThrow('refused')
  expect(ask(sender)).toEqual({ kind: 'setup' })
  await vi.advanceTimersByTimeAsync(20_000)
  const reply = { kind: 'setup', passphrase: 'example phrase' }
  ipc.emit(IPC.sheetDone, { ...sender, senderFrame: { ...sender.senderFrame, parent: sender.senderFrame } }, reply)
  expect(contents.close).not.toHaveBeenCalled()
  ipc.emit(IPC.sheetDone, sender, reply)
  await expect(answer).resolves.toBe(reply.passphrase)
  expect(parent.contentView.removeChildView).toHaveBeenCalledWith(view)
  expect(contents.close).toHaveBeenCalledOnce()
  expect(main.sheetDidClose).toHaveBeenCalledOnce()
  expect(parent.listenerCount('resize')).toBe(0)
})

it.each(['reload', 'crash', 'timeout'] as const)('cancels and removes the dialog on %s', async reason => {
  vi.useFakeTimers()
  const { sheets, contents, parent, main } = fixture()
  const answer = sheets.askNewPassphrase()
  await vi.advanceTimersByTimeAsync(0)
  if (reason === 'reload') parent.webContents.emit('did-start-loading')
  if (reason === 'crash') contents.emit('render-process-gone')
  if (reason === 'timeout') await vi.advanceTimersByTimeAsync(20_000)
  await expect(answer).resolves.toBeNull()
  sheets.closeAll()
  expect(contents.close).toHaveBeenCalledOnce()
  expect(main.sheetDidClose).toHaveBeenCalledOnce()
})
