/** The Electron hardening shared by the window and the sheets (src/app/main/hardening.ts; docs/electron-app.md §7.2). */
import { EventEmitter } from 'node:events'
import net from 'node:net'
import type { Session, WebContents } from 'electron'
import { describe, expect, it } from 'vitest'
import { parseDevUrl } from '../../src/app/contracts.js'
import { DEAD_PROXY, HOST_RESOLVER, HOST_RESOLVER_RULES, hardenContents, hardenedWebPreferences, isSubframe, navigationAllowed, prepareSession, proxyConfig, requestAllowed } from '../../src/app/main/hardening.js'

const log = (events: Record<string, unknown>[]) => ({ event: (type: string, fields: Record<string, unknown> = {}) => { events.push({ type, ...fields }) } })

describe('hardenedWebPreferences', () => {
  it('is exactly the hardened set, with DevTools only in dev builds', () => {
    const base = {
      sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false,
      webviewTag: false, spellcheck: false, navigateOnDragDrop: false, partition: 'locket', preload: '/app/preload/bridge.cjs',
      safeDialogs: true, disableDialogs: true, disableBlinkFeatures: 'FileSystemAccessLocal,CompositeBGColorAnimation',
    }
    expect(hardenedWebPreferences({ build: 'release', partition: 'locket', preload: '/app/preload/bridge.cjs' })).toEqual({ ...base, devTools: false })
    expect(hardenedWebPreferences({ build: 'test', partition: 'locket', preload: '/app/preload/bridge.cjs' })).toEqual({ ...base, devTools: false })
    expect(hardenedWebPreferences({ build: 'dev', partition: 'locket', preload: '/app/preload/bridge.cjs' })).toEqual({ ...base, devTools: true })
  })

  it('refuses a persistent partition', () => {
    expect(() => hardenedWebPreferences({ build: 'release', partition: 'persist:locket', preload: '/p' })).toThrow('in-memory')
  })
})

describe('requestAllowed', () => {
  it('lets only locket through, plus exactly the dev origin over http and ws', () => {
    for (const url of ['locket://app/app.js', 'locket://other/x']) expect(requestAllowed(url, null)).toBe(true)
    for (const url of ['https://example.com/', 'http://127.0.0.1:5173/dev.html', 'ws://127.0.0.1:5173/', 'file:///etc/hosts', 'data:text/plain,x', 'blob:locket://app/x', 'devtools://devtools/x']) {
      expect(requestAllowed(url, null)).toBe(false)
    }
    const dev = 'http://127.0.0.1:5173'
    for (const url of ['http://127.0.0.1:5173/dev.html', 'http://127.0.0.1:5173/@vite/client', 'ws://127.0.0.1:5173/?token=x']) expect(requestAllowed(url, dev)).toBe(true)
    for (const url of ['http://127.0.0.1:51730/x', 'http://127.0.0.1:5174/x', 'https://127.0.0.1:5173/x', 'http://localhost:5173/x', 'ws://127.0.0.1:5174/', 'http://127.0.0.1:5173.evil/']) {
      expect(requestAllowed(url, dev)).toBe(false)
    }
  })
})

describe('navigationAllowed', () => {
  it('needs the main frame and exactly an allowed URL', () => {
    const allowed = ['locket://app/index.html']
    expect(navigationAllowed('locket://app/index.html', true, allowed)).toBe(true)
    expect(navigationAllowed('locket://app/index.html', false, allowed)).toBe(false)
    expect(navigationAllowed('locket://app/sheet.html', true, allowed)).toBe(false)
    expect(navigationAllowed('locket://app/index.html?x', true, allowed)).toBe(false)
    expect(navigationAllowed('https://example.com/', true, allowed)).toBe(false)
  })
})

class FakeDebugger extends EventEmitter {
  attached = false
  attaches = 0
  failAttach = false
  failCommand: string | null = null
  readonly commands: [string, unknown][] = []
  isAttached(): boolean { return this.attached }
  attach(): void {
    if (this.failAttach) throw new Error('No target available')
    this.attaches++
    this.attached = true
  }
  async sendCommand(method: string, params?: unknown): Promise<unknown> {
    this.commands.push(params === undefined ? [method, undefined] : [method, params])
    if (method === this.failCommand) throw new Error('refused')
    return {}
  }
}

class FakeContents extends EventEmitter {
  openHandler: ((d: { url: string }) => { action: string }) | null = null
  webrtc: string | null = null
  destroyed = false
  crashes = 0
  readonly mainFrame = { frameTreeNodeId: 1, processId: 7 }
  readonly debugger = new FakeDebugger()
  setWindowOpenHandler(h: (d: { url: string }) => { action: string }): void { this.openHandler = h }
  setWebRTCIPHandlingPolicy(policy: string): void { this.webrtc = policy }
  isDestroyed(): boolean { return this.destroyed }
  forcefullyCrashRenderer(): void { this.crashes++ }
  isCrashed(): boolean { return false }
}

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

function navEvent(url: string, isMainFrame: boolean): { url: string; isMainFrame: boolean; prevented: boolean; preventDefault(): void } {
  return { url, isMainFrame, prevented: false, preventDefault() { this.prevented = true } }
}

describe('hardenContents', () => {
  it('denies popups, foreign navigations, redirects and webviews', () => {
    const events: Record<string, unknown>[] = []
    const wc = new FakeContents()
    hardenContents(wc as unknown as WebContents, { allowed: ['locket://app/index.html'], log: log(events), label: 'main' })
    expect(wc.openHandler?.({ url: 'https://example.com/x?secret' })).toEqual({ action: 'deny' })
    for (const name of ['will-navigate', 'will-frame-navigate', 'will-redirect']) {
      const bad = navEvent('https://example.com/', true)
      wc.emit(name, bad)
      expect(bad.prevented).toBe(true)
      const sub = navEvent('locket://app/index.html', false)
      wc.emit(name, sub)
      expect(sub.prevented).toBe(true)
      const ok = navEvent('locket://app/index.html', true)
      wc.emit(name, ok)
      expect(ok.prevented).toBe(false)
    }
    const webview = { prevented: false, preventDefault() { this.prevented = true } }
    wc.emit('will-attach-webview', webview)
    expect(webview.prevented).toBe(true)
    expect(events[0]).toEqual({ type: 'popup_blocked', contents: 'main', path: '/x' })
    expect(events.filter(e => e.type === 'navigation_blocked')).toHaveLength(6)
  })

  it('WebRTC on proxied connections only, set before anything loads; a page beforeunload never vetoes', () => {
    const events: Record<string, unknown>[] = []
    const wc = new FakeContents()
    hardenContents(wc as unknown as WebContents, { allowed: ['locket://app/sheet.html'], log: log(events), label: 'sheet' })
    expect(wc.webrtc).toBe('disable_non_proxied_udp')
    const unload = { prevented: false, preventDefault() { this.prevented = true } }
    wc.emit('will-prevent-unload', unload)
    expect(unload.prevented).toBe(true)
    expect(events).toContainEqual({ type: 'unload_veto_ignored', contents: 'sheet' })
  })

  it('intercepts and cancels every file chooser through its own debugger session, attached again after a detach', async () => {
    const events: Record<string, unknown>[] = []
    const wc = new FakeContents()
    hardenContents(wc as unknown as WebContents, { allowed: ['locket://app/index.html'], log: log(events), label: 'main' })
    await tick()
    expect(wc.debugger.commands).toEqual([['Page.enable', undefined], ['Page.setInterceptFileChooserDialog', { enabled: true, cancel: true }]])
    expect(events).toContainEqual({ type: 'file_chooser_interception', contents: 'main', enabled: true })
    wc.debugger.emit('message', {}, 'Page.fileChooserOpened', { mode: 'selectSingle' })
    wc.debugger.emit('message', {}, 'Page.frameNavigated', {})
    expect(events.filter(e => e.type === 'file_chooser_refused')).toEqual([{ type: 'file_chooser_refused', contents: 'main' }])

    wc.debugger.attached = false
    wc.debugger.emit('detach', {}, 'target closed')
    await tick()
    await tick()
    expect(wc.debugger.attaches).toBe(2)
    expect(wc.debugger.commands).toHaveLength(4)
    // A detach loop (a dev build's DevTools) stops after five attachments; a destroyed contents is never attached.
    for (let i = 0; i < 6; i++) {
      wc.debugger.attached = false
      wc.debugger.emit('detach', {}, 'replaced')
      await tick()
    }
    expect(wc.debugger.attaches).toBe(5)
    const gone = new FakeContents()
    hardenContents(gone as unknown as WebContents, { allowed: [], log: log(events), label: 'gone' })
    gone.destroyed = true
    gone.debugger.attached = false
    gone.debugger.emit('detach', {}, 'target closed')
    await tick()
    expect(gone.debugger.attaches).toBe(1)
  })

  it('ends the renderer one tick later (never inside the frame dispatch) for any frame but the main one, created or navigated; logs and counts once per renderer that ends', async () => {
    const events: Record<string, unknown>[] = []
    const wc = new FakeContents()
    let counted = 0
    hardenContents(wc as unknown as WebContents, { allowed: ['locket://app/index.html'], log: log(events), label: 'main', onSubframe: () => { counted++ } })
    const created = (frame: unknown): void => { wc.emit('frame-created', {}, { frame }) }
    // The main frame (its first load, a reload) and a frame already gone are not subframes.
    created({ parent: null, frameTreeNodeId: 1, processId: 7 })
    created(null)
    wc.emit('did-frame-navigate', {}, 'locket://app/index.html', -1, '', true, 7, 1)
    await tick()
    expect([wc.crashes, counted, events.filter(e => e.type === 'subframe_refused')]).toEqual([0, 0, []])
    // An about:blank frame, then more frames of the same page: ended each time, logged and counted once.
    created({ parent: { frameTreeNodeId: 1 }, frameTreeNodeId: 2, processId: 7 })
    created({ parent: { frameTreeNodeId: 1 }, frameTreeNodeId: 3, processId: 7 })
    wc.emit('did-frame-navigate', {}, 'about:srcdoc', -1, '', false, 7, 3)
    expect([wc.crashes, counted]).toEqual([0, 1])
    await tick()
    expect([wc.crashes, counted]).toEqual([3, 1])
    // Once that renderer is gone, the next page is logged and counted again. The root of another frame tree too.
    wc.emit('render-process-gone', {}, { reason: 'killed', exitCode: 0 })
    wc.emit('did-frame-navigate', {}, 'about:srcdoc?x=secret', -1, '', false, 7, 4)
    wc.emit('render-process-gone', {}, { reason: 'killed', exitCode: 0 })
    created({ parent: null, frameTreeNodeId: 5, processId: 7 })
    await tick()
    expect([wc.crashes, counted]).toEqual([5, 3])
    expect(events.filter(e => e.type === 'subframe_refused')).toEqual([
      { type: 'subframe_refused', contents: 'main', how: 'created' },
      { type: 'subframe_refused', contents: 'main', how: 'navigated', scheme: 'about' },
      { type: 'subframe_refused', contents: 'main', how: 'created' },
    ])
    // A destroyed contents is left alone.
    wc.destroyed = true
    created({ parent: { frameTreeNodeId: 1 }, frameTreeNodeId: 6, processId: 11 })
    await tick()
    expect(wc.crashes).toBe(5)
    // A contents destroyed between the refusal and the deferred end is left alone too.
    wc.destroyed = false
    wc.emit('render-process-gone', {}, { reason: 'killed', exitCode: 0 })
    created({ parent: { frameTreeNodeId: 1 }, frameTreeNodeId: 7, processId: 11 })
    wc.destroyed = true
    await tick()
    expect(wc.crashes).toBe(5)
  })

  it('isSubframe: a parent, or another frame tree node than the main frame', () => {
    expect(isSubframe({ parent: null, frameTreeNodeId: 1 }, 1)).toBe(false)
    expect(isSubframe({ parent: {}, frameTreeNodeId: 2 }, 1)).toBe(true)
    expect(isSubframe({ parent: null, frameTreeNodeId: 2 }, 1)).toBe(true)
    expect(isSubframe(null, 1)).toBe(false)
    expect(isSubframe(undefined, 1)).toBe(false)
  })

  it('logs an interception that could not be enabled', async () => {
    const events: Record<string, unknown>[] = []
    const refused = new FakeContents()
    refused.debugger.failCommand = 'Page.setInterceptFileChooserDialog'
    hardenContents(refused as unknown as WebContents, { allowed: [], log: log(events), label: 'a' })
    const unattachable = new FakeContents()
    unattachable.debugger.failAttach = true
    hardenContents(unattachable as unknown as WebContents, { allowed: [], log: log(events), label: 'b' })
    await tick()
    expect(events.filter(e => e.type === 'file_chooser_interception')).toEqual([
      { type: 'file_chooser_interception', contents: 'b', enabled: false },
      { type: 'file_chooser_interception', contents: 'a', enabled: false },
    ])
  })
})

describe('proxyConfig', () => {
  it('a dead proxy no process can receive on (multicast) for everything, loopback included; only the dev origin bypasses it', () => {
    expect(DEAD_PROXY).toBe('http://224.0.0.0:9')
    expect(proxyConfig(null)).toEqual({ mode: 'fixed_servers', proxyRules: 'http://224.0.0.0:9', proxyBypassRules: '<-loopback>' })
    expect(proxyConfig('http://127.0.0.1:5173')).toEqual({ mode: 'fixed_servers', proxyRules: 'http://224.0.0.0:9', proxyBypassRules: '<-loopback>,127.0.0.1:5173' })
  })

  it('the proxy address refuses a TCP connect at once on this Mac, and a listener on every address at its port gets nothing', async () => {
    const u = new URL(DEAD_PROXY)
    const port = Number(u.port)
    const got: string[] = []
    const any = net.createServer(c => { got.push(String(c.remoteAddress)); c.destroy() })
    const bound = await new Promise<boolean>(resolve => { any.once('error', () => resolve(false)); any.listen(port, '0.0.0.0', () => resolve(true)) })
    try {
      const started = Date.now()
      const code = await new Promise<string>(resolve => {
        const c = net.connect({ host: u.hostname, port })
        c.once('connect', () => { c.destroy(); resolve('connected') })
        c.once('error', e => resolve((e as NodeJS.ErrnoException).code ?? 'error'))
        setTimeout(() => { c.destroy(); resolve('timeout') }, 3_000).unref()
      })
      expect(code).toBe('EAFNOSUPPORT')
      expect(Date.now() - started).toBeLessThan(1_000)
      expect(got).toEqual([])
    } finally {
      if (bound) any.close()
    }
  })

  it('no host name resolves, IP literals and the proxy included, but exactly the dev origin host (always 127.0.0.1); no DoH', () => {
    expect(HOST_RESOLVER_RULES).toBe('MAP * ~NOTFOUND, EXCLUDE 127.0.0.1')
    expect(HOST_RESOLVER).toEqual({ secureDnsMode: 'off' })
    expect(parseDevUrl('http://127.0.0.1:5173/dev.html')?.origin).toBe('http://127.0.0.1:5173')
    expect(parseDevUrl('http://localhost:5173/dev.html')).toBeNull()
  })
})

describe('prepareSession', () => {
  it.each(['dev', 'release', 'test'] as const)('applies the %s session rules and registers locket once', async build => {
    const events: Record<string, unknown>[] = []
    const handlers: Record<string, unknown> = {}
    const emitter = new EventEmitter()
    let registered = 0
    let proxy: unknown = null
    const ses = Object.assign(emitter, {
      setPermissionRequestHandler: (h: unknown) => { handlers['request'] = h },
      setPermissionCheckHandler: (h: unknown) => { handlers['check'] = h },
      setDevicePermissionHandler: (h: unknown) => { handlers['device'] = h },
      setDisplayMediaRequestHandler: (h: unknown) => { handlers['display'] = h },
      setSpellCheckerEnabled: (on: boolean) => { handlers['spell'] = on },
      webRequest: { onBeforeRequest: (h: unknown) => { handlers['before'] = h } },
      protocol: { handle: (scheme: string) => { if (scheme === 'locket') registered++ } },
      setProxy: async (p: unknown) => { proxy = p },
    })
    const o = { build, devOrigin: 'http://127.0.0.1:5173', webRoot: '/app/web', log: log(events), label: 'main' }
    await prepareSession(ses as unknown as Session, o)
    await prepareSession(ses as unknown as Session, o)
    expect(registered).toBe(1)
    expect(proxy).toEqual({ mode: 'fixed_servers', proxyRules: DEAD_PROXY, proxyBypassRules: '<-loopback>,127.0.0.1:5173' })
    expect(handlers['spell']).toBe(false)
    let granted: boolean | null = null
    ;(handlers['request'] as (wc: unknown, p: string, cb: (b: boolean) => void) => void)(null, 'media', b => { granted = b })
    expect(granted).toBe(false)
    expect((handlers['check'] as () => boolean)()).toBe(false)
    expect((handlers['device'] as () => boolean)()).toBe(false)
    let streams: unknown = 'unset'
    ;(handlers['display'] as (r: unknown, cb: (s: unknown) => void) => void)({}, s => { streams = s })
    expect(streams).toBeNull()
    const before = handlers['before'] as (d: { url: string; webContents?: { getType(): string } }, cb: (r: { cancel: boolean }) => void) => void
    const decision = (url: string, type?: string): boolean => {
      let cancelled = false
      before({ url, webContents: type ? { getType: () => type } : undefined }, r => { cancelled = r.cancel })
      return cancelled
    }
    for (const url of ['devtools://devtools/bundled/devtools_app.html', 'devtools://theme/colors.css?sets=ui,chrome']) {
      expect(decision(url, 'remote')).toBe(build !== 'dev')
      expect(decision(url, 'window')).toBe(true)
      expect(decision(url)).toBe(true)
    }
    expect(decision('devtools://devtools/remote/serve_file/script.js', 'remote')).toBe(true)
    expect(decision('https://example.com/script.js', 'remote')).toBe(true)
    expect(decision('locket://app/index.html')).toBe(false)
    expect(decision('http://127.0.0.1:5173/dev.html')).toBe(false)
    expect(decision('https://example.com/?q=secret')).toBe(true)
    expect(events).toContainEqual({ type: 'request_cancelled', session: 'main', scheme: 'https', path: '/' })
    let cancelled = false
    const download = { prevented: false, preventDefault() { this.prevented = true } }
    emitter.emit('will-download', download, { cancel: () => { cancelled = true } })
    expect([download.prevented, cancelled]).toEqual([true, true])
    let picked: unknown = 'unset'
    const pick = { prevented: false, preventDefault() { this.prevented = true } }
    emitter.emit('select-hid-device', pick, {}, (id?: string) => { picked = id })
    expect([pick.prevented, picked]).toEqual([true, undefined])
  })
})
