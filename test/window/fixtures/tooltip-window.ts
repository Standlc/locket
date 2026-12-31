/**
 * An Electron main process for test/window/ui-tooltip.test.ts, driven with one JSON request per line on stdin, each
 * answered by one line on stdout: {result} or {error}. Its window is never shown and it never takes the focus: the page
 * only believes it has it (`focus`), and gets the same events as if it did. It exits when stdin closes.
 */
import path from 'node:path'
import readline from 'node:readline'
import { app, BrowserWindow } from 'electron'

export type Request =
  /** Load the page afresh, with the focus. */
  | { op: 'open' }
  /** Run source in the page. */
  | { op: 'page'; source: string }
  | { op: 'mouse'; type: 'mouseMove' | 'mouseDown' | 'mouseUp'; x: number; y: number }
  | { op: 'key'; key: string; shift: boolean }
  /** The window gets or loses the focus. */
  | { op: 'focus'; on: boolean }

app.setActivationPolicy('prohibited')
app.setPath('userData', process.env['HOME'] as string)

async function handle(win: BrowserWindow, request: Request): Promise<unknown> {
  const wc = win.webContents
  const focus = (enabled: boolean): Promise<unknown> => wc.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled })
  switch (request.op) {
    case 'open':
      await win.loadFile(path.join(app.getAppPath(), 'index.html'))
      if (!wc.debugger.isAttached()) wc.debugger.attach()
      return focus(true)
    case 'page': return wc.executeJavaScript(request.source)
    case 'mouse': return wc.sendInputEvent({ type: request.type, x: request.x, y: request.y, button: 'left', clickCount: 1 })
    case 'key': {
      const key = { keyCode: request.key, modifiers: request.shift ? ['shift' as const] : [] }
      wc.sendInputEvent({ type: 'keyDown', ...key })
      if (request.key === 'Enter' || request.key.length === 1) wc.sendInputEvent({ type: 'char', keyCode: request.key === 'Enter' ? '\r' : request.key })
      return wc.sendInputEvent({ type: 'keyUp', ...key })
    }
    case 'focus': return focus(request.on)
  }
}

void app.whenReady().then(() => {
  const win = new BrowserWindow({ width: 640, height: 400, useContentSize: true, show: false, webPreferences: { backgroundThrottling: false } })
  const lines = readline.createInterface({ input: process.stdin })
  lines.on('close', () => app.exit(0))
  lines.on('line', line => {
    handle(win, JSON.parse(line) as Request).then(result => ({ result: result ?? null }), (e: unknown) => ({ error: String(e) }))
      .then(reply => process.stdout.write(JSON.stringify(reply) + '\n'))
  })
})
