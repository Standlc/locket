import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { app, BrowserWindow, Menu, nativeTheme, protocol, screen, session } from 'electron'
import type { IpcMainEvent, IpcMainInvokeEvent } from 'electron'
import { DEV_BUILD_REL, HELPER_ID, HELPER_NAME } from '../../bundle.js'
import { APP_SCHEME, IPC, RUN_PANEL_URL, TOKEN_PANEL_URL } from '../contracts.js'
import { validRunAnswer } from '../sheets/run-model.js'
import type { RunAnswer, RunPresentation } from '../sheets/run-model.js'
import { validAnswer } from '../sheets/token-model.js'
import type { TokenAnswer, TokenPresentation } from '../sheets/token-model.js'
import { addonPath, loadActivation } from './activation.js'
import { hardenContents, hardenedWebPreferences, HOST_RESOLVER, HOST_RESOLVER_RULES, prepareSession, proxyConfig } from './hardening.js'
import { createLogger } from './log.js'
import { nextSheetHeight } from './sheet-size.js'

const GUARD_MS = 350
const WIDTH = 400
const log = createLogger(null)

interface ConsentPanel<Model, Answer> {
  name: 'token' | 'run'
  url: string
  ask: string
  done: string
  validAnswer(input: unknown, model: Model): input is Answer
}

export const tokenPanel: ConsentPanel<TokenPresentation, TokenAnswer> = {
  name: 'token', url: TOKEN_PANEL_URL, ask: IPC.tokenAsk, done: IPC.tokenDone,
  validAnswer: (input, model): input is TokenAnswer => validAnswer(input, model.names.length),
}

export const runPanel: ConsentPanel<RunPresentation, RunAnswer> = {
  name: 'run', url: RUN_PANEL_URL, ask: IPC.runAsk, done: IPC.runDone, validAnswer: validRunAnswer,
}

/** A separate window process with only the consent IPC. A close, crash, or failed load resolves as Deny. */
export async function presentConsentPanel<Model, Answer>(
  panel: ConsentPanel<Model, Answer>, model: Model, offscreen = false, onAllow?: () => void,
): Promise<Answer | null> {
  const appPath = app.getAppPath()
  const partition = `locket-${panel.name}`
  await prepareSession(session.fromPartition(partition), { build: 'release', devOrigin: null, webRoot: path.join(appPath, 'web'), log, label: panel.name })
  const win = new BrowserWindow({
    title: 'Locket', type: 'panel', width: WIDTH, height: 440, useContentSize: true,
    titleBarStyle: panel.name === 'run' ? 'hidden' : 'default',
    show: false, alwaysOnTop: true, minimizable: false, maximizable: false, fullscreenable: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#18181b' : '#ffffff', // Matches the form's popover surface.
    webPreferences: hardenedWebPreferences({ build: 'release', partition, preload: path.join(appPath, 'preload', `${panel.name}.cjs`) }),
  })
  win.setContentProtection(true)
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  const wc = win.webContents
  const ipc = wc.ipc
  const sender = (event: IpcMainEvent | IpcMainInvokeEvent): boolean => {
    if (win.isDestroyed() || event.sender !== wc) return false
    const frame = event.senderFrame
    return frame !== null && frame.url === panel.url && frame.parent === null &&
      frame.processId === wc.mainFrame.processId && frame.routingId === wc.mainFrame.routingId
  }

  return new Promise(resolve => {
    let done = false
    let acceptAfter = Infinity
    function finish(answer: Answer | null, destroyWindow = true): void {
      if (done) return
      done = true
      ipc.removeHandler(panel.ask)
      ipc.removeListener(panel.done, onDone)
      if (answer !== null) onAllow?.()
      if (destroyWindow && !win.isDestroyed()) {
        // Take the intact panel off screen before Chromium releases its drawing surface.
        win.hide()
        win.destroy()
      }
      resolve(answer)
    }
    function onDone(event: IpcMainEvent, answer: unknown): void {
      if (!sender(event) || performance.now() < acceptAfter) return
      finish(panel.validAnswer(answer, model) ? answer : null)
    }
    ipc.handle(panel.ask, event => sender(event) ? model : null)
    ipc.on(panel.done, onDone)
    hardenContents(wc, { allowed: [panel.url], log, label: panel.name, onSubframe: () => {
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
    win.once('close', () => {
      // The title-bar button and app.quit() already own the native close.
      win.hide()
      finish(null, false)
    })
    win.once('closed', () => finish(null, false))
    void win.loadURL(panel.url).then(async () => {
      let last = -1
      while (!done) {
        const first = last === -1
        last = await nextSheetHeight(wc, last)
        if (done || wc.isDestroyed() || wc.isCrashed()) return
        const available = screen.getDisplayMatching(win.getBounds()).workAreaSize.height
        win.setContentSize(win.getContentBounds().width, Math.max(200, Math.min(last, available - 80)))
        if (first) {
          win.center()
          if (!offscreen) {
            app.focus({ steal: true })
            win.show()
            win.focus()
          }
          acceptAfter = performance.now() + GUARD_MS
        }
      }
    }).catch(() => finish(null))
  })
}

/** Read exactly one bounded line, keeping stdin open afterwards so loss of the helper closes the window. */
function presentation<Model>(): Promise<Model> {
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
      try { resolve(JSON.parse(pending.toString('utf8', 0, end)) as Model) } catch (e) { reject(e) }
    })
    process.stdout.write('ready\n')
  })
}

export function startConsentPanel<Model, Answer>(panel: ConsentPanel<Model, Answer>): void {
  app.setActivationPolicy('accessory')
  const appPath = app.getAppPath()
  if (__LOCKET_BUILD__ === 'dev' && !appPath.endsWith(path.sep + DEV_BUILD_REL)) { app.exit(1); return }
  const helper = __LOCKET_BUILD__ === 'release' ? path.join(process.resourcesPath, '..', 'Helpers', HELPER_NAME)
    : path.join(appPath.slice(0, -DEV_BUILD_REL.length), 'native', 'helper', 'bin', HELPER_NAME)
  if (spawnSync(helper, ['consent-panel-parent'], { stdio: 'ignore', timeout: 2000 }).status !== 0) {
    app.exit(1)
    return
  }
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `ls-${panel.name}-`))
  app.setPath('userData', profile)
  app.on('will-quit', () => { try { fs.rmSync(profile, { recursive: true, force: true }) } catch { /* exiting */ } })
  app.on('window-all-closed', () => { /* Keep the signed host live until the helper verifies the decision. */ })
  process.on('SIGTERM', () => app.quit())
  process.stdout.on('error', () => app.quit())
  app.enableSandbox()
  app.commandLine.appendSwitch('host-resolver-rules', HOST_RESOLVER_RULES)
  protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true } }])
  void Promise.all([app.whenReady(), presentation<Model>()]).then(async ([, model]) => {
    Menu.setApplicationMenu(null)
    app.configureHostResolver(HOST_RESOLVER)
    await session.defaultSession.setProxy(proxyConfig(null))
    const activation = loadActivation(addonPath(__LOCKET_BUILD__, { resourcesPath: process.resourcesPath, appPath, arch: process.arch }), log)
    const answer = await presentConsentPanel(panel, model, false, () => activation.yieldActivation(HELPER_ID))
    process.stdout.write(JSON.stringify(answer) + '\n')
  }).catch(() => app.exit(1))
}
