import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, BrowserWindow, ipcMain, Menu, protocol, screen, session } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { DEV_BUILD_REL, HELPER_ID, HELPER_NAME } from '../../bundle.js'
import { APP_SCHEME, IPC, TOKEN_PANEL_URL } from '../contracts.js'
import { validAnswer } from '../sheets/token-model.js'
import type { TokenAnswer, TokenPresentation } from '../sheets/token-model.js'
import { addonPath, loadActivation } from './activation.js'
import { hardenContents, hardenedWebPreferences, HOST_RESOLVER, HOST_RESOLVER_RULES, prepareSession, proxyConfig } from './hardening.js'
import { createLogger } from './log.js'

const PARTITION = 'lsw-token'
const GUARD_MS = 350
const WIDTH = 508
const log = createLogger(null)

/** A separate window process with only the consent IPC. A close, crash, or failed load resolves as Deny. */
export async function presentTokenPanel(model: TokenPresentation, offscreen = false, onAllow?: () => void): Promise<TokenAnswer | null> {
  const appPath = app.getAppPath()
  await prepareSession(session.fromPartition(PARTITION), { build: 'release', devOrigin: null, webRoot: path.join(appPath, 'web'), log, label: 'token' })
  const win = new BrowserWindow({
    title: 'Load Secrets', type: 'panel', width: WIDTH, height: 440, useContentSize: true,
    show: false, alwaysOnTop: true, minimizable: false, maximizable: false, fullscreenable: false,
    webPreferences: hardenedWebPreferences({ build: 'release', partition: PARTITION, preload: path.join(appPath, 'preload', 'token.cjs') }),
  })
  win.setContentProtection(true)
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  const wc = win.webContents
  const sender = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    if (win.isDestroyed() || event.sender !== wc) return false
    const frame = event.senderFrame
    return frame !== null && frame.url === TOKEN_PANEL_URL && frame.parent === null &&
      frame.processId === wc.mainFrame.processId && frame.routingId === wc.mainFrame.routingId
  }

  return new Promise(resolve => {
    let done = false
    let acceptAfter = Infinity
    function finish(answer: TokenAnswer | null): void {
      if (done) return
      done = true
      ipcMain.removeHandler(IPC.tokenAsk)
      ipcMain.removeListener(IPC.tokenDone, onDone)
      if (answer) onAllow?.()
      if (!win.isDestroyed()) win.destroy()
      resolve(answer)
    }
    function onDone(event: IpcMainEvent, answer: unknown): void {
      if (!sender(event) || performance.now() < acceptAfter) return
      finish(validAnswer(answer, model.names.length) ? answer : null)
    }
    ipcMain.handle(IPC.tokenAsk, event => sender(event) ? model : null)
    ipcMain.on(IPC.tokenDone, onDone)
    hardenContents(wc, { allowed: [TOKEN_PANEL_URL], log, label: 'token', onSubframe: () => {
      // Defer destruction until Chromium has finished dispatching its frame event.
      acceptAfter = Infinity
      setImmediate(() => finish(null))
    } })
    wc.on('before-mouse-event', event => { if (performance.now() < acceptAfter) event.preventDefault() })
    wc.on('before-input-event', (event, input) => {
      if (performance.now() < acceptAfter || (input.key === 'Enter' && input.isAutoRepeat)) event.preventDefault()
      else if (input.type === 'keyDown' && input.key === 'Escape') { event.preventDefault(); finish(null) }
    })
    wc.once('render-process-gone', () => finish(null))
    win.once('closed', () => finish(null))
    void win.loadURL(TOKEN_PANEL_URL).then(async () => {
      // Wait for React to render the actual request before sizing and starting the accidental-input guard.
      const height: unknown = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code: `new Promise(resolve => {
        const measure = () => {
          const form = document.querySelector('form')
          if (!form) return
          observer.disconnect()
          resolve(Math.ceil(form.getBoundingClientRect().height))
        }
        const observer = new MutationObserver(measure)
        observer.observe(document.body, { childList: true, subtree: true })
        measure()
      })` }])
      if (done) return
      if (typeof height !== 'number' || !Number.isFinite(height)) { finish(null); return }
      const available = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workAreaSize.height
      win.setContentSize(WIDTH, Math.max(200, Math.min(height + 2, available - 80)))
      win.center()
      if (!offscreen) {
        app.focus({ steal: true })
        win.show()
        win.focus()
      }
      acceptAfter = performance.now() + GUARD_MS
    }).catch(() => finish(null))
  })
}

/** Read exactly one bounded line, keeping stdin open afterwards so loss of the helper closes the window. */
function presentation(): Promise<TokenPresentation> {
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0)
    let received = false
    process.stdin.on('end', () => app.quit())
    process.stdin.on('error', () => app.quit())
    process.stdin.on('data', (part: Buffer) => {
      if (received || pending.length + part.length > 1024 * 1024) { app.quit(); return }
      pending = Buffer.concat([pending, part])
      const end = pending.indexOf(10)
      if (end < 0) return
      received = true
      if (end !== pending.length - 1) { reject(new Error('Invalid panel input')); return }
      try { resolve(JSON.parse(pending.toString('utf8', 0, end)) as TokenPresentation) } catch (e) { reject(e) }
    })
    process.stdout.write('ready\n')
  })
}

export function startTokenPanel(): void {
  app.setActivationPolicy('accessory')
  const appPath = app.getAppPath()
  if (__LS_BUILD__ === 'dev' && !appPath.endsWith(path.sep + DEV_BUILD_REL)) { app.exit(1); return }
  const helper = __LS_BUILD__ === 'release' ? path.join(process.resourcesPath, '..', 'Helpers', HELPER_NAME)
    : path.join(appPath.slice(0, -DEV_BUILD_REL.length), 'native', 'helper', 'bin', HELPER_NAME)
  if (spawnSync(helper, ['token-panel-parent'], { stdio: 'ignore', timeout: 2000 }).status !== 0) {
    app.exit(1)
    return
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-token-'))
  app.setPath('userData', profile)
  app.on('will-quit', () => { try { fs.rmSync(profile, { recursive: true, force: true }) } catch { /* exiting */ } })
  app.on('window-all-closed', () => { /* Keep the signed host live until the helper verifies the decision. */ })
  process.on('SIGTERM', () => app.quit())
  process.stdout.on('error', () => app.quit())
  app.enableSandbox()
  app.commandLine.appendSwitch('host-resolver-rules', HOST_RESOLVER_RULES)
  protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true } }])
  void Promise.all([app.whenReady(), presentation()]).then(async ([, model]) => {
    Menu.setApplicationMenu(null)
    app.configureHostResolver(HOST_RESOLVER)
    await session.defaultSession.setProxy(proxyConfig(null))
    const activation = loadActivation(addonPath(__LS_BUILD__, { resourcesPath: process.resourcesPath, appPath, arch: process.arch }), log)
    const answer = await presentTokenPanel(model, false, () => activation.yieldActivation(HELPER_ID))
    process.stdout.write(JSON.stringify(answer) + '\n')
  }).catch(() => app.exit(1))
}
