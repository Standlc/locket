/**
 * The app's entry (docs/electron-app.md §7.2 Startup, §7.3 main.ts; 0.4 main.swift). The order is the rule:
 *
 * 1. The argv check (args.ts) before anything else: a refusal logs the flag name and exits 64, before any window.
 * 2. The home (home.ts): --home, else the account's default home from the user database (never $HOME); absolute,
 *    0700, real, ours; in dev and test builds never the default home, whatever spelling reached it (exit 64, checked
 *    again on the real path before anything else uses it); its socket paths fit sun_path. Then userData =
 *    `<home>/app` (0700), set before anything touches userData, and no saved window state is ever restored. A home
 *    other than the account's default one is named in the window title, the page and the sheets (home.ts shownVault).
 * 3. Electron's single instance lock (in userData, so one instance per home): a second instance quits at once and the
 *    first brings its window forward (second-instance).
 * 4. No host name resolution (hardening.ts HOST_RESOLVER_RULES, every build), locket:// registered as privileged
 *    (standard, secure; nothing more), the sandbox enforced for every renderer, no popup or <webview> and WebRTC on
 *    proxied connections only for any WebContents (DevTools in dev builds included), and the activation policy
 *    ('prohibited' offscreen, else 'regular'). Outside test builds, the names of environment variables that keep the
 *    helper from attesting the window (environment.ts) are logged (`window_env`): with them, no edit session.
 * 5. On ready: no DNS-over-HTTPS, the default session's proxy fails closed like the app's own (hardening.ts), the
 *    main session (hardening.ts, scheme.ts), the window (window.ts), the bridge with its agent link and window state
 *    (bridge-core's modules) driven by the sheets (sheets.ts) and the ApprovalUi, window.sock (host.ts), the menu and
 *    updates. Then the page loads.
 * 6. Closing the window ends the edit session (bridge.shutdown) and quits; any quit awaits that shutdown once, bounded.
 *    The screen locking, the Mac sleeping, the session resigning or the displays sleeping end the edit session too
 *    (0.4 Host.swift observeLocks); display sleep comes from the activation addon, since Electron has no event for it
 *    and the helper's `watch` does not report it. A minute away locks the window and prompts once on return.
 * 7. copy_name writes Electron's clipboard, except in test builds: the test hooks' list (never the user's pasteboard).
 */
import fs from 'node:fs'
import path from 'node:path'
import { app, clipboard, dialog, ipcMain, powerMonitor, protocol, session, systemPreferences } from 'electron'
import type { Logger } from '../contracts.js'
import { APP_SCHEME, UpdateRestartError } from '../contracts.js'
import { pathsFor } from '../../paths.js'
import { addonPath, loadActivation } from './activation.js'
import { createAgentLink } from './agent.js'
import type { ArgsContext, ArgsResult } from './args.js'
import { parseDevArgs, parseReleaseArgs, parseTestArgs } from './args.js'
import { Bridge } from './bridge.js'
import { windowEnvironmentRefusals } from './environment.js'
import { HOST_RESOLVER, HOST_RESOLVER_RULES, prepareSession, proxyConfig, WEBRTC_POLICY } from './hardening.js'
import { accountDefaultHome, HomeError, isDefaultHome, isUpdateHome, prepareAppData, prepareHome, shownVault, socketPathFits } from './home.js'
import { devControls, startHost } from './host.js'
import type { DevControls, HostServer } from './host.js'
import { createLogger } from './log.js'
import { installMenu, showUpdateCheckResult } from './menu.js'
import { otherInstancesRunning } from './other-instances.js'
import { presentConsentPanel, runPanel, startConsentPanel, tokenPanel } from './consent-panel.js'
import { attachQuitHandlers } from './quit.js'
import { Sheets } from './sheets.js'
import { openWindowState } from './state.js'
import { installTestHooks, recordingWriter } from './test-hooks.js'
import type { TestHooks } from './test-hooks.js'
import { startUpdates } from './updates.js'
import type { Updates } from './updates.js'
import { MAIN_PARTITION, MainWindow } from './window.js'

const EXIT_USAGE = 64
const EXIT_FAIL = 2

const stdout = (line: string): void => { process.stdout.write(line + '\n') }
const testHooks: TestHooks | null = __LOCKET_BUILD__ === 'test' ? installTestHooks() : null
const log: Logger = createLogger(__LOCKET_BUILD__ === 'test' && testHooks !== null ? recordingWriter(testHooks, stdout) : stdout)

function exitNow(code: number, type: string, fields: Record<string, unknown>): never {
  log.event(type, fields)
  process.exit(code)
}

function checkArgs(): ArgsResult {
  const argv = process.argv.slice(1)
  const ctx: ArgsContext = { appPath: app.getAppPath(), isDefaultHome }
  if (__LOCKET_BUILD__ === 'release') {
    return parseReleaseArgs(argv)
  } else if (__LOCKET_BUILD__ === 'dev') {
    return parseDevArgs(argv, ctx)
  } else {
    // A refused test launch must not show up in the Dock either.
    if (argv.includes('--offscreen')) app.setActivationPolicy('prohibited')
    return parseTestArgs(argv, ctx)
  }
}

function start(): void {
  const checked = checkArgs()
  if (!checked.ok) exitNow(EXIT_USAGE, 'refused', { flag: checked.flag, reason: checked.reason })
  const { home: rawHome, devUrl, offscreen } = checked.args

  let home: string
  let userData: string
  try {
    home = prepareHome(rawHome ?? accountDefaultHome())
  } catch (e) {
    exitNow(EXIT_FAIL, 'error', { message: e instanceof HomeError ? e.message : 'home: cannot prepare' })
  }
  // The argv check compared the path as given; this compares the directory it turned out to be.
  if (__LOCKET_BUILD__ !== 'release' && isDefaultHome(home)) {
    exitNow(EXIT_USAGE, 'refused', { flag: '--home', reason: 'development and test builds never serve the default home' })
  }
  try {
    userData = prepareAppData(home)
  } catch (e) {
    exitNow(EXIT_FAIL, 'error', { message: e instanceof HomeError ? e.message : 'home: cannot prepare' })
  }
  const paths = pathsFor(home)
  if (!socketPathFits(paths.windowSocket) || !socketPathFits(paths.socket)) {
    exitNow(EXIT_FAIL, 'error', { message: 'the home path is too long for its sockets (at most 103 bytes)' })
  }
  app.setPath('userData', userData)
  systemPreferences.registerDefaults({ NSQuitAlwaysKeepsWindows: false, ApplePersistenceIgnoreState: true })

  if (!app.requestSingleInstanceLock()) {
    log.event('handed_off', { home })
    app.exit(0)
    return
  }
  app.commandLine.appendSwitch('host-resolver-rules', HOST_RESOLVER_RULES)
  if (__LOCKET_BUILD__ !== 'test') {
    const names = windowEnvironmentRefusals(process.env)
    if (names.length > 0) log.event('window_env', { names, attested: false, fix: 'launchctl unsetenv NAME, then open the app again' })
  }
  protocol.registerSchemesAsPrivileged([{ scheme: APP_SCHEME, privileges: { standard: true, secure: true } }])
  app.enableSandbox()
  // A backstop for any WebContents (DevTools in dev builds included): no popups, no <webview>.
  app.on('web-contents-created', (_event, wc) => {
    wc.setWebRTCIPHandlingPolicy(WEBRTC_POLICY)
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    wc.on('will-attach-webview', event => event.preventDefault())
  })
  app.setActivationPolicy(offscreen ? 'prohibited' : 'regular')

  const build = __LOCKET_BUILD__
  const isDefault = isDefaultHome(home)
  const vault = shownVault(home)
  let stopping: (() => Promise<void>) | null = null
  const quitAfterCleanup = attachQuitHandlers(app, () => stopping?.() ?? Promise.resolve())
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.on(signal, () => app.quit())
  let mainWindow: MainWindow | null = null
  app.on('second-instance', () => mainWindow?.bringForward('second-instance', true))
  app.on('activate', () => mainWindow?.bringForward('reopen', false))

  void app.whenReady().then(async () => {
    const appPath = app.getAppPath()
    const webRoot = path.join(appPath, 'web')
    app.configureHostResolver(HOST_RESOLVER)
    await session.defaultSession.setProxy(proxyConfig(devUrl?.origin ?? null))
    await prepareSession(session.fromPartition(MAIN_PARTITION), { build, devOrigin: devUrl?.origin ?? null, webRoot, log, label: 'main' })

    const activation = loadActivation(addonPath(build, { resourcesPath: process.resourcesPath, appPath, arch: process.arch }), log)
    const main = new MainWindow({ appPath, build, offscreen, devUrl, vault, log, activation })
    mainWindow = main
    if (testHooks !== null) {
      testHooks.mainWindow = main.win
      testHooks.approvalUi = main.approvalUi
      testHooks.tokenPanel = model => presentConsentPanel(tokenPanel, model, true)
      testHooks.runPanel = model => presentConsentPanel(runPanel, model, true)
    }

    const sheets = new Sheets({ main, appPath, build, offscreen, vault, log, testHooks })
    sheets.attach(ipcMain)
    if (testHooks !== null) testHooks.presenter = sheets
    const state = openWindowState(paths.windowState, build, log)
    const agent = createAgentLink({ paths, build, log, state, execPath: fs.realpathSync(process.execPath) })
    const bridge = new Bridge({
      paths, build, devOrigin: devUrl?.origin ?? null, vault, presenter: sheets, approvalUi: main.approvalUi, agent, state, log,
      writeText: __LOCKET_BUILD__ === 'test' && testHooks !== null ? text => { testHooks.clipboard.push(text) } : text => clipboard.writeText(text),
      onAuthenticate: () => main.bringForward('authenticate', true),
      isWindowFocused: () => app.isActive() && !main.win.isDestroyed() && main.win.isFocused(),
    })
    bridge.attach(ipcMain, main.win.webContents)
    const stopWatchingIdle = main.watchIdle(
      () => bridge.endWindowSession('idle'),
      () => { void bridge.unlockOnReturn().catch(() => log.event('idle_unlock_failed')) },
    )

    let host: HostServer | null = null
    let updates: Updates | null = null
    stopping = async () => {
      stopWatchingIdle()
      sheets.closeAll()
      const cleanup = bridge.shutdown().then(() => host?.close())
      if (updates !== null) await updates.beforeQuit(cleanup)
      else await cleanup
    }
    main.win.once('closed', () => sheets.closeAll())

    let dev: DevControls | null = null
    if (__LOCKET_BUILD__ !== 'release' && devUrl !== null) {
      dev = devControls({ url: devUrl.url, quit: () => app.quit(), reload: () => { if (!main.win.isDestroyed()) main.load() } })
    }
    try {
      host = await startHost({
        paths, bridge, state, log, dev, isDefaultHome: isDefault,
        bringForward: activate => main.bringForward('show', activate),
      })
    } catch (e) {
      exitNow(EXIT_FAIL, 'error', { message: e instanceof Error ? e.message : 'window.sock' })
    }
    const liveWindow = () => main.win.isDestroyed() ? null : main.win
    if (__LOCKET_BUILD__ === 'release' && isUpdateHome(home)) {
      updates = startUpdates({
        build, feed: __LOCKET_UPDATE_FEED__, version: __LOCKET_VERSION__, agent, log, quitAfterCleanup,
        offer: update => bridge.offerUpdate(update),
        notifyCheckResult: result => void showUpdateCheckResult(liveWindow(), result),
        checkRestartAllowed: async () => {
          const others = await otherInstancesRunning(activation)
          if (others === true) throw new UpdateRestartError('Close the other Locket windows and finish any approval prompts, then try the update again.')
          if (others === null) throw new UpdateRestartError('Locket could not check for other running copies. Quit all copies of Locket, open it from Applications, and try again.')
        },
        restartFailed: () => {
          dialog.showErrorBox('Locket could not restart to update', 'Reopen Locket to try again.')
          app.quit()
        },
      })
    }
    installMenu({
      build, log, window: liveWindow,
      checkForUpdates: () => {
        if (updates !== null) updates.checkNow()
        else void showUpdateCheckResult(liveWindow(), 'other-vault')
      },
    })

    const endSession = (): void => bridge.endWindowSession()
    powerMonitor.on('lock-screen', endSession)
    powerMonitor.on('suspend', endSession)
    powerMonitor.on('user-did-resign-active', endSession)
    activation.onScreensSleep(endSession)

    main.load()
    log.event('serving', {
      pid: process.pid, ppid: process.ppid, socket: paths.windowSocket, live: !offscreen, build, dev: devUrl !== null,
    })
  }).catch(e => exitNow(EXIT_FAIL, 'error', { message: e instanceof Error ? e.message : 'startup failed' }))
}

const argv = process.argv.slice(1)
// Match the helper's attested argv exactly. The regular window parser rejects both panel flags.
const panelArgv = __LOCKET_BUILD__ === 'release' ? argv.length === 1 : argv.length === 2 && argv[0] === app.getAppPath()
const panelFlag = __LOCKET_BUILD__ !== 'test' && panelArgv ? argv.at(-1) : undefined
if (panelFlag === '--token-panel') {
  startConsentPanel(tokenPanel)
} else if (panelFlag === '--run-panel') {
  startConsentPanel(runPanel)
} else {
  start()
}
