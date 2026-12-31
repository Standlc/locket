/**
 * Electron hardening shared by the main window and the sheets (docs/electron-app.md §7.2). No `electron` import at run
 * time: every function takes the Session or WebContents it hardens, so the rules are unit-tested with fakes.
 *
 * - Chromium's resolver maps every name and IP literal to "not found" except 127.0.0.1, the dev origin's host.
 *   main.ts sets HOST_RESOLVER_RULES before ready and disables DNS-over-HTTPS on ready (HOST_RESOLVER).
 *   Native update checks and signed ZIP downloads run through Squirrel.Mac, outside Chromium's network stack.
 *   Without the Chromium DNS restrictions, page scripts can send data in DNS queries using <link rel=dns-prefetch>
 *   or a WebRTC TURN server's name. Those queries bypass the proxy, CSP and webRequest.
 * - webPreferences: sandbox, contextIsolation, no Node anywhere (main frame, subframes, workers), no <webview>, no
 *   spellcheck, no navigation on drag and drop, no JavaScript dialogs (0.4 answered alert/confirm/prompt itself), no
 *   File System Access pickers (showOpenFilePicker and the rest: Blink's FileSystemAccessLocal off in every frame),
 *   DevTools only in dev builds, an in-memory partition (never `persist:`), and one preload.
 * - Session: every permission request and check denied (clipboard-read included: a page never pastes by itself),
 *   device and display-media pickers cancelled, downloads cancelled, spellcheck off, and webRequest cancels every URL
 *   whose scheme is not locket, except exactly the dev origin over http and ws (Vite and its HMR socket) when there is
 *   one. In dev builds the DevTools frontend also loads its bundled files and local theme. Sockets webRequest never
 *   sees (WebRTC's ICE, TURN over TCP, preconnects) fail closed: the proxy is DEAD_PROXY,
 *   loopback included (`<-loopback>`), and only the dev origin's host and port bypass it. locket: is not network, so
 *   never proxied.
 * - WebContents, before the first load: WebRTC may use proxied connections only (`disable_non_proxied_udp`, so no
 *   UDP at all, and TCP meets the dead proxy); window.open denied; will-navigate, will-frame-navigate and
 *   will-redirect prevented unless the target is the main frame at exactly the allowed URL; <webview> never attached;
 *   no context menu; a page's beforeunload never vetoes a close or a quit (will-prevent-unload is overridden);
 *   every <input type=file> chooser is intercepted and cancelled through the contents' own DevTools protocol session
 *   (Page.setInterceptFileChooserDialog), so no panel opens and no file reaches the page. That session coexists with
 *   other clients such as Playwright's (Chromium shows no chooser while any session intercepts) and is attached again
 *   after a detach. The preloads' guards.ts covers drops on the page itself.
 * - Subframes: the app's pages have none, so any frame other than the main one is hostile (an about:blank or srcdoc
 *   frame needs no navigation, so the CSP and will-frame-navigate never see it; its window receives drops and pastes
 *   below the preloads' guards, which run in the main frame only, and has its own RTCPeerConnection). On frame-created
 *   (or a subframe's navigation, did-frame-navigate) the renderer is ended at once (forcefullyCrashRenderer), logged
 *   once per renderer that ends: the owner's render-process-gone then loads the main page again (window.ts, a bounded
 *   number of times) or closes the sheet as a cancel (sheets.ts). `onSubframe` lets the owner count.
 */
import type { ProxyConfig, Session, WebContents, WebPreferences } from 'electron'
import type { BuildKind, Logger } from '../contracts.js'
import { loggedPath, registerAppScheme } from './scheme.js'

export interface PreferencesOptions {
  build: BuildKind
  /** In memory: never `persist:`. */
  partition: string
  /** Absolute path of the preload (`<appPath>/preload/*.cjs`). */
  preload: string
}

export function hardenedWebPreferences(o: PreferencesOptions): WebPreferences {
  if (o.partition.startsWith('persist:')) throw new Error('the app uses in-memory partitions only')
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webviewTag: false,
    spellcheck: false,
    navigateOnDragDrop: false,
    devTools: o.build === 'dev',
    partition: o.partition,
    preload: o.preload,
    safeDialogs: true,
    disableDialogs: true,
    // CompositeBGColorAnimation is not about security. Before Chrome 159 (crbug.com/575916161), a control whose background
    // and text fade together can flash its first background for a frame as the fade ends. Drop it once Electron has 159.
    disableBlinkFeatures: 'FileSystemAccessLocal,CompositeBGColorAnimation',
  }
}

/** Chromium's `--host-resolver-rules` (main.ts appends it before ready): every name is not found, but 127.0.0.1. */
export const HOST_RESOLVER_RULES = 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'
/** app.configureHostResolver on ready: no DNS-over-HTTPS. */
export const HOST_RESOLVER = { secureDnsMode: 'off' } as const

/**
 * A proxy no process can receive on: a TCP connect to a multicast address fails in the kernel (EAFNOSUPPORT) before
 * any packet is sent. Under HOST_RESOLVER_RULES the address does not even resolve. Not 127.0.0.1:9 (macOS refuses an
 * unprivileged bind of 127.0.0.1:9 but allows *:9, which then receives connections to 127.0.0.1:9), nor an unassigned
 * loopback address such as 127.0.0.2 (no one receives, but a connect hangs instead of failing).
 */
export const DEAD_PROXY = 'http://224.0.0.0:9'
export const WEBRTC_POLICY = 'disable_non_proxied_udp'

/** The session's proxy: the dead one for everything, loopback included, except exactly the dev origin's host:port. */
export function proxyConfig(devOrigin: string | null): ProxyConfig {
  const bypass = ['<-loopback>']
  if (devOrigin !== null) bypass.push(devOrigin.slice('http://'.length))
  return { mode: 'fixed_servers', proxyRules: DEAD_PROXY, proxyBypassRules: bypass.join(',') }
}

/** webRequest's rule: locket:, or exactly the dev origin over http and ws. */
export function requestAllowed(url: string, devOrigin: string | null): boolean {
  if (url.startsWith('locket://')) return true
  if (devOrigin === null) return false
  const host = devOrigin.slice('http://'.length)
  return url.startsWith(`${devOrigin}/`) || url.startsWith(`ws://${host}/`)
}

/** Navigation rule: the main frame, to exactly one of `allowed`. */
export function navigationAllowed(url: string, isMainFrame: boolean, allowed: readonly string[]): boolean {
  return isMainFrame && allowed.includes(url)
}

export interface SessionOptions {
  build: BuildKind
  /** `http://127.0.0.1:PORT` in development, else null. */
  devOrigin: string | null
  /** `<appPath>/web`, served at locket://app/. */
  webRoot: string
  log: Logger
  /** Names the session in the log (`main`, `sheet`). */
  label: string
}

const prepared = new WeakSet<Session>()

/** Hardens `ses` and registers the locket scheme on it, once per session. */
export async function prepareSession(ses: Session, o: SessionOptions): Promise<void> {
  if (prepared.has(ses)) return
  prepared.add(ses)
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    o.log.event('permission_denied', { session: o.label, permission })
    callback(false)
  })
  ses.setPermissionCheckHandler(() => false)
  ses.setDevicePermissionHandler(() => false)
  ses.setDisplayMediaRequestHandler((_request, callback) => callback(null))
  ses.on('select-hid-device', (event, _details, callback) => { event.preventDefault(); callback() })
  ses.on('select-serial-port', (event, _ports, _wc, callback) => { event.preventDefault(); callback('') })
  ses.on('select-usb-device', (event, _details, callback) => { event.preventDefault(); callback() })
  ses.on('will-download', (event, item) => {
    event.preventDefault()
    item.cancel()
    o.log.event('download_cancelled', { session: o.label })
  })
  ses.setSpellCheckerEnabled(false)
  ses.webRequest.onBeforeRequest((details, callback) => {
    // Electron loads the inspector in a separate 'remote' WebContents in the inspected window's session.
    const { url } = details
    const inspectorAsset = o.build === 'dev' &&
      (url.startsWith('devtools://devtools/bundled/') || url.split('?', 1)[0] === 'devtools://theme/colors.css') &&
      details.webContents?.getType() === 'remote'
    const ok = inspectorAsset || requestAllowed(url, o.devOrigin)
    if (!ok) o.log.event('request_cancelled', { session: o.label, scheme: details.url.split(':', 1)[0] ?? '', path: loggedPath(details.url) })
    callback({ cancel: !ok })
  })
  registerAppScheme(ses, o.webRoot, o.log)
  await ses.setProxy(proxyConfig(o.devOrigin))
}

export interface ContentsOptions {
  /** The only URLs the main frame may navigate to. */
  allowed: readonly string[]
  log: Logger
  label: string
  /** Called once per renderer process ended for a subframe, before it ends (its render-process-gone follows). */
  onSubframe?(): void
}

/** Every rule above for one WebContents; call it right after the contents exist, before anything loads. */
export function hardenContents(wc: WebContents, o: ContentsOptions): void {
  wc.setWebRTCIPHandlingPolicy(WEBRTC_POLICY)
  const block = (what: string, url: string, main: boolean): void => {
    o.log.event('navigation_blocked', { contents: o.label, what, mainFrame: main, scheme: url.split(':', 1)[0] ?? '', path: loggedPath(url) })
  }
  wc.setWindowOpenHandler(details => {
    o.log.event('popup_blocked', { contents: o.label, path: loggedPath(details.url) })
    return { action: 'deny' }
  })
  wc.on('will-navigate', event => {
    if (navigationAllowed(event.url, event.isMainFrame, o.allowed)) return
    event.preventDefault()
    block('navigate', event.url, event.isMainFrame)
  })
  wc.on('will-frame-navigate', event => {
    if (navigationAllowed(event.url, event.isMainFrame, o.allowed)) return
    event.preventDefault()
    block('frame-navigate', event.url, event.isMainFrame)
  })
  wc.on('will-redirect', event => {
    if (navigationAllowed(event.url, event.isMainFrame, o.allowed)) return
    event.preventDefault()
    block('redirect', event.url, event.isMainFrame)
  })
  wc.on('will-attach-webview', event => {
    event.preventDefault()
    o.log.event('webview_blocked', { contents: o.label })
  })
  wc.on('context-menu', event => event.preventDefault())
  wc.on('select-bluetooth-device', (event, _devices, callback) => { event.preventDefault(); callback('') })
  wc.on('will-prevent-unload', event => {
    event.preventDefault()
    o.log.event('unload_veto_ignored', { contents: o.label })
  })
  refuseSubframes(wc, o)
  interceptFileChoosers(wc, o)
}

/** frame-created's frame is not this contents' main frame (a subframe, or the root of another frame tree). */
export function isSubframe(frame: { parent: unknown; frameTreeNodeId: number } | null | undefined, mainFrameTreeNodeId: number): boolean {
  return frame !== null && frame !== undefined && (frame.parent !== null || frame.frameTreeNodeId !== mainFrameTreeNodeId)
}

function refuseSubframes(wc: WebContents, o: ContentsOptions): void {
  // One log and one onSubframe per renderer that ends, however many frames the page made before it did; the next
  // renderer (render-process-gone, then a new load) starts afresh.
  let ending = false
  wc.on('render-process-gone', () => { ending = false })
  const end = (how: string, url: string | null): void => {
    if (wc.isDestroyed()) return
    if (!ending) {
      ending = true
      o.log.event('subframe_refused', { contents: o.label, how, ...(url === null ? {} : { scheme: url.split(':', 1)[0] ?? '' }) })
      o.onSubframe?.()
    }
    // Never from inside Chromium's own frame-created/did-frame-navigate dispatch: ending the renderer re-entrantly is
    // where a main-process use-after-free was seen once (NSWindow layout into a freed view). One tick later is enough:
    // a drop needs the user to drag, which takes far longer.
    setImmediate(() => { if (!wc.isDestroyed() && !wc.isCrashed()) wc.forcefullyCrashRenderer() })
  }
  wc.on('frame-created', (_event, details) => {
    if (isSubframe(details.frame, wc.mainFrame.frameTreeNodeId)) end('created', null)
  })
  wc.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame) => {
    if (!isMainFrame) end('navigated', url)
  })
}

/** Attaching again after a detach stops after this many tries (a dev build's DevTools could otherwise loop). */
const MAX_ATTACH = 5

function interceptFileChoosers(wc: WebContents, o: ContentsOptions): void {
  const dbg = wc.debugger
  let attempts = 0
  const logged = (enabled: boolean) => (): void => o.log.event('file_chooser_interception', { contents: o.label, enabled })
  const enable = (): void => {
    if (wc.isDestroyed() || attempts >= MAX_ATTACH) return
    attempts++
    try {
      if (!dbg.isAttached()) dbg.attach()
    } catch {
      logged(false)()
      return
    }
    // Resolves once the contents navigated for the first time; no chooser can open before then. A contents closed
    // meanwhile needs nothing.
    void dbg.sendCommand('Page.enable')
      .then(() => dbg.sendCommand('Page.setInterceptFileChooserDialog', { enabled: true, cancel: true }))
      .then(logged(true), () => { if (!wc.isDestroyed()) logged(false)() })
  }
  dbg.on('message', (_event, method) => {
    if (method === 'Page.fileChooserOpened') o.log.event('file_chooser_refused', { contents: o.label })
  })
  dbg.on('detach', () => { setImmediate(enable) })
  enable()
}
