// The host's hardening beyond the CSP (hardening.ts, preload/guards.ts, window.ts, sheets.ts, menu.ts, paste.ts,
// main.ts) on the test-mode build, offscreen, with the fake agent. Nothing here opens a panel, a DevTools window or a
// file chooser: where a failed protection could show one, the check asserts the protection's state instead
// (scripts/manual-test.sh covers the rest by hand).
//
// - No network outside the CSP: WebRTC's STUN (UDP) and TURN (TCP) from the main page and the sheet reach nothing, the
//   sessions' proxy is dead (a listener on every address at its port gets nothing, and a proxied request fails at
//   once), no host name is ever resolved (dns-prefetch, a TURN server's name), and a --dev-url session reaches exactly
//   its dev origin (http and ws).
// - Any subframe (about:blank, srcdoc, or one the CSP stops) ends its page: the main page loads again (a bounded number
//   of times), the sheet closes as a cancel, and a file dropped meanwhile reaches no frame.
// - A page's beforeunload never keeps the window open or aborts a quit, and the edit session still ends.
// - A dropped file reaches neither page script nor a file input; every WebContents intercepts file choosers; no File
//   System Access pickers; a page cannot paste by itself, and Edit > Paste refuses while the pasteboard holds files
//   (checked by type only: nothing here reads or writes the pasteboard's contents).
// - A test build never serves the default home, however its path is spelled (a link then `..`, a dangling link, a
//   case-folded name).
// - The approval overlay comes back after a reload while an approval waits; copy_name writes only the test hook.
// - Content protection, the saved-state defaults, the application menu, no DevTools, and the sheet page's own rules.
import { randomBytes } from 'node:crypto'
import dgram from 'node:dgram'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { FILES_FORMAT, RAW_FILE_FORMATS } from '../../../src/app/main/paste.js'
import { expect, launchRefused, SHEET_URL, START_URL, test } from '../fixtures/app.js'
import type { Harness } from '../fixtures/app.js'

const API = '11111111-1111-4111-8111-111111111111'
const ASK = {
  title: 'Change PSQL_URL in api [prod]', lines: [], canGrant: false, grantLabel: '', untilLock: false, maxMinutes: 720, attemptsLeft: 3, wrong: false,
}

type Hooks = { presenter: { askPassphrase(a: typeof ASK): Promise<unknown> }; clipboard: string[] }

/** Runs `source` (an expression) in the page at `url` through webContents.executeJavaScript, under that page's CSP. */
function inPage<T>(h: Harness, url: string, source: string, gesture = false): Promise<T> {
  return h.app.evaluate(({ BrowserWindow }, a) => {
    const w = BrowserWindow.getAllWindows().find(x => x.webContents.getURL() === a.url)
    if (w === undefined) throw new Error(`no window at ${a.url}`)
    return w.webContents.executeJavaScript(a.source, a.gesture)
  }, { url, source, gesture }) as Promise<T>
}

/** A world of our own for test probes (the sheet's measure world is 1001; Electron's preloads run in 999). */
const PROBE_WORLD = 1099

/**
 * Runs `source` in an isolated world of the page at `url`: page script that needs no subframe (one would end the
 * page) and the globals the preload removed from the main world (RTCPeerConnection) as a page could have them.
 */
function inWorld<T>(h: Harness, url: string, source: string): Promise<T> {
  return h.app.evaluate(({ BrowserWindow }, a) => {
    const w = BrowserWindow.getAllWindows().find(x => x.webContents.getURL() === a.url)
    if (w === undefined) throw new Error(`no window at ${a.url}`)
    return w.webContents.executeJavaScriptInIsolatedWorld(a.world, [{ code: a.source }])
  }, { url, source, world: PROBE_WORLD }) as Promise<T>
}

/** Opens a passphrase sheet (its answer is left pending) and waits for its form. */
async function openSheet(h: Harness): Promise<void> {
  void h.app.evaluate((_e, a) => (globalThis as unknown as { __lsTest: Hooks }).__lsTest.presenter.askPassphrase(a), ASK).catch(() => undefined)
  await expect((await h.sheet()).getByTestId('sheet-passphrase')).toBeVisible()
}

/** The fake agent's request log (<home>/fake-daemon.log): the request types, in order. */
function agentTypes(h: Harness): string[] {
  try {
    return fs.readFileSync(path.join(h.home, 'fake-daemon.log'), 'utf8').trim().split('\n').filter(Boolean).map(l => (JSON.parse(l) as { type: string }).type)
  } catch {
    return []
  }
}

/** A STUN (UDP) and a TURN (TCP) listener on loopback that count what reaches them. */
async function listeners(): Promise<{ udp: number; tcp: number; packets(): number; connections(): number; close(): void }> {
  let packets = 0
  let connections = 0
  const udp = dgram.createSocket('udp4')
  udp.on('message', () => { packets++ })
  await new Promise<void>(resolve => udp.bind(0, '127.0.0.1', resolve))
  const tcp = net.createServer(c => { connections++; c.on('error', () => undefined) })
  await new Promise<void>(resolve => tcp.listen(0, '127.0.0.1', resolve))
  return {
    udp: udp.address().port, tcp: (tcp.address() as AddressInfo).port,
    packets: () => packets, connections: () => connections,
    close() { udp.close(); tcp.close() },
  }
}

/**
 * Page script (for inWorld) that gathers ICE candidates against `udp` (STUN, TURN over UDP) and `tcp` (TURN over TCP).
 * The main world has no RTCPeerConnection (the preload removed it) and a subframe would end the page, so it runs in an
 * isolated world, which has its own: the same network rules apply to it.
 */
const rtcProbe = (udp: number, tcp: number): string => `(async () => {
  const pc = new RTCPeerConnection({ iceServers: [
    { urls: 'stun:127.0.0.1:${udp}' },
    { urls: 'turn:127.0.0.1:${tcp}?transport=tcp', username: 'exfil-value', credential: 'x' },
    { urls: 'turn:127.0.0.1:${udp}?transport=udp', username: 'exfil-value', credential: 'x' },
  ] })
  pc.createDataChannel('x')
  await pc.setLocalDescription(await pc.createOffer())
  await new Promise(r => setTimeout(r, 2500))
  const candidates = (pc.localDescription?.sdp.match(/a=candidate/g) ?? []).length
  pc.close()
  return { candidates }
})()`

/** The dead proxy's port (hardening.ts DEAD_PROXY) and what session.resolveProxy answers for it. */
const PROXY_PORT = 9
const PROXY = 'PROXY 224.0.0.0:9'

/**
 * Listeners on every address (IPv4 and IPv6) at the proxy's port. macOS refuses an unprivileged bind of 127.0.0.1:9
 * but allows the wildcard, which then gets every connection to a local address at that port: what any local process
 * could receive from the proxy. Connections from other machines are dropped unread.
 */
async function wildcardListeners(port: number): Promise<{ local(): string[]; close(): void }> {
  const local: string[] = []
  const servers = ['0.0.0.0', '::'].map(() => net.createServer(c => {
    c.on('error', () => undefined)
    const from = c.remoteAddress ?? ''
    if (/^(::ffff:)?127\./.test(from) || from === '::1') {
      c.once('data', d => { local.push(String(d).split('\r\n', 1)[0] ?? '') })
      setTimeout(() => c.destroy(), 1_000).unref()
    } else {
      c.destroy()
    }
  }))
  await Promise.all(servers.map((s, i) => new Promise<void>((resolve, reject) => {
    s.once('error', e => reject(new Error(`cannot listen on *:${port} (${(e as NodeJS.ErrnoException).code ?? 'error'}): something already listens there`)))
    s.listen({ port, host: i === 0 ? '0.0.0.0' : '::', ipv6Only: i === 1 }, resolve)
  })))
  return { local: () => local.slice(), close: () => { for (const s of servers) s.close() } }
}

test('WebRTC reaches nothing from the main page or the sheet, and every session proxy is dead', async ({ harness }) => {
  const h = await harness()
  const l = await listeners()
  const any = await wildcardListeners(PROXY_PORT)
  try {
    await openSheet(h)
    for (const url of [START_URL, SHEET_URL]) {
      expect({ url, main: await inPage(h, url, 'typeof window.RTCPeerConnection') }).toEqual({ url, main: 'undefined' })
      const r = await inWorld<Record<string, unknown>>(h, url, rtcProbe(l.udp, l.tcp))
      expect({ url, ...r }).toEqual({ url, candidates: 0 })
    }
    await new Promise(r => setTimeout(r, 500))
    expect({ packets: l.packets(), connections: l.connections(), proxyPort: any.local() }).toEqual({ packets: 0, connections: 0, proxyPort: [] })
    const state = await h.app.evaluate(async ({ BrowserWindow, session }, target) => {
      // A proxied request (the default session has no webRequest filter) fails at once, and reaches nothing.
      const started = Date.now()
      const fetched = await session.defaultSession.fetch(target).then(r => `status ${r.status}`, (e: Error) => e.message)
      return {
        policies: BrowserWindow.getAllWindows().map(w => w.webContents.getWebRTCIPHandlingPolicy()),
        proxies: await Promise.all([session.fromPartition('lsw'), session.fromPartition('lsw-sheet'), session.defaultSession]
          .flatMap(s => ['https://example.com/', 'http://127.0.0.1:5173/'].map(u => s.resolveProxy(u)))),
        fetched, ms: Date.now() - started,
      }
    }, `http://127.0.0.1:${l.tcp}/proxied`)
    expect(state.policies).toEqual(['disable_non_proxied_udp', 'disable_non_proxied_udp'])
    expect(new Set(state.proxies)).toEqual(new Set([PROXY]))
    expect(state.fetched).toMatch(/^net::ERR_/)
    expect(state.ms).toBeLessThan(3_000)
    expect({ connections: l.connections(), proxyPort: any.local() }).toEqual({ connections: 0, proxyPort: [] })
  } finally {
    l.close()
    any.close()
  }
})

/** Net-log event types of a host name resolution (or of an attempt at one). */
const RESOLUTION = /^(HOST_RESOLVER|DNS_|DOH_)/

type NetLog = { constants: { logEventTypes: Record<string, number> }; events: { type: number; params?: unknown }[] }

/** Records the net log while `act` runs; returns its events' type names, and those that resolve a name holding `tag`. */
async function netLogDuring(h: Harness, file: string, tag: string, act: () => Promise<void>): Promise<{ types: string[]; resolved: string[] }> {
  await h.app.evaluate(({ netLog }, f) => netLog.startLogging(f, { captureMode: 'everything' }), file)
  await act()
  await h.page.waitForTimeout(1_000)
  await h.app.evaluate(({ netLog }) => netLog.stopLogging())
  const log = JSON.parse(fs.readFileSync(file, 'utf8')) as NetLog
  const names = new Map(Object.entries(log.constants.logEventTypes).map(([k, v]) => [v, k]))
  const typeOf = (e: { type: number }): string => names.get(e.type) ?? String(e.type)
  const resolved = log.events
    .filter(e => RESOLUTION.test(typeOf(e)) && JSON.stringify(e.params ?? {}).includes(tag))
    .map(e => `${typeOf(e)} ${(JSON.stringify(e.params).match(new RegExp(`[a-z]+-[a-z]+-${tag}`)) ?? [''])[0]}`)
  return { types: log.events.map(typeOf), resolved: [...new Set(resolved)] }
}

/** Page script: a dns-prefetch of `host` (main world), and a TURN server by that name (isolated world, below). */
const prefetch = (host: string): string => `(() => { const l = document.createElement('link'); l.rel = 'dns-prefetch'; l.href = 'https://${host}/'; document.head.append(l); return 1 })()`
const turnByName = (host: string): string => `(async () => {
  const pc = new RTCPeerConnection({ iceServers: [{ urls: 'turn:${host}:443?transport=tcp', username: 'u', credential: 'c' }] })
  pc.createDataChannel('x')
  await pc.setLocalDescription(await pc.createOffer())
  await new Promise(r => setTimeout(r, 2000))
  pc.close()
  return 1
})()`

test('no host name is ever resolved: dns-prefetch and a TURN server name, from the main page and the sheet; no DoH', async ({ harness }) => {
  // DoH on a loopback port of our own in secure mode, for the second half: were a name resolved, it would stay here.
  const resolver = net.createServer(c => c.destroy())
  await new Promise<void>(resolve => resolver.listen(0, '127.0.0.1', resolve))
  try {
    const h = await harness()
    await openSheet(h)
    const tag = randomBytes(4).toString('hex')
    // The app's own resolver configuration: dns-prefetch of *.localhost names (Chromium answers those itself, RFC 6761,
    // so nothing would leave this Mac), and no DNS-over-HTTPS activity at all.
    const own = await netLogDuring(h, path.join(h.root, 'net-own.json'), tag, async () => {
      for (const [label, url] of [['main', START_URL], ['sheet', SHEET_URL]] as const) await inPage(h, url, prefetch(`own-${label}-${tag}.localhost`))
    })
    expect(own.types.length).toBeGreaterThan(0)
    expect(own.resolved).toEqual([])
    expect(own.types.filter(t => t.startsWith('DOH_'))).toEqual([])
    // TURN names (WebRTC resolves *.localhost without the resolver, so these are .example names): through our DoH.
    await h.app.evaluate(({ app }, port) => {
      app.configureHostResolver({ enableBuiltInResolver: true, secureDnsMode: 'secure', secureDnsServers: [`https://127.0.0.1:${port}/dns-query`] })
    }, (resolver.address() as AddressInfo).port)
    const doh = await netLogDuring(h, path.join(h.root, 'net-doh.json'), tag, async () => {
      for (const [label, url] of [['main', START_URL], ['sheet', SHEET_URL]] as const) {
        await inPage(h, url, prefetch(`prefetch-${label}-${tag}.example`))
        await inWorld(h, url, turnByName(`turn-${label}-${tag}.example`))
      }
    })
    expect(doh.resolved).toEqual([])
  } finally {
    resolver.close()
  }
})

test('a --dev-url session reaches exactly its dev origin over http and ws, and WebRTC still nothing', async ({ harness }) => {
  const upgrades: string[] = []
  const server = http.createServer((req, res) => {
    if (req.url !== '/dev.html') { res.writeHead(404).end(); return }
    const port = (server.address() as AddressInfo).port
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': `default-src 'none'; connect-src ws://127.0.0.1:${port}` })
    res.end('<!doctype html><title>dev</title><p id="dev">dev page</p>')
  })
  server.on('upgrade', (req, socket) => { upgrades.push(String(req.url)); socket.destroy() })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const url = `http://127.0.0.1:${port}/dev.html`
  const l = await listeners()
  try {
    const h = await harness({ args: ({ home }) => ['--home', home, '--offscreen', '--dev-url', url] })
    await expect.poll(() => h.page.url()).toBe(url)
    await expect(h.page.locator('#dev')).toHaveText('dev page')
    await inPage(h, url, `new Promise(r => { const w = new WebSocket('ws://127.0.0.1:${port}/hmr'); w.onerror = w.onclose = () => r(1); setTimeout(r, 2000) })`)
    expect(upgrades).toEqual(['/hmr'])
    expect(await inWorld<Record<string, unknown>>(h, url, rtcProbe(l.udp, l.tcp))).toMatchObject({ candidates: 0 })
    await new Promise(r => setTimeout(r, 500))
    expect({ packets: l.packets(), connections: l.connections() }).toEqual({ packets: 0, connections: 0 })
    const proxies = await h.app.evaluate(({ session }, p) => Promise.all([`http://127.0.0.1:${p}/x`, `http://127.0.0.1:${p + 1}/x`, 'http://localhost:5173/']
      .map(u => session.fromPartition('lsw').resolveProxy(u))), port)
    expect(proxies).toEqual(['DIRECT', PROXY, PROXY])
  } finally {
    l.close()
    server.close()
  }
})

/** The page reached the agent (so the bridge knows it is up), then arms a beforeunload veto after a user gesture. */
async function armUnloadVeto(h: Harness): Promise<void> {
  await h.waitForEvent('serving')
  await expect.poll(() => agentTypes(h).length).toBeGreaterThan(1)
  await h.page.waitForTimeout(300)
  await inPage(h, START_URL, `window.addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = 'stay' }); 1`)
  await inPage(h, START_URL, '1', true)
}

test('a page beforeunload cannot keep the window open: closing still quits and ends the edit session', async ({ harness }) => {
  const h = await harness()
  await armUnloadVeto(h)
  await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  expect(await h.exited).toBe(0)
  expect(agentTypes(h)).toContain('window_session_end')
})

test('a page beforeunload cannot abort a quit, and the edit session still ends', async ({ harness }) => {
  const h = await harness()
  await armUnloadVeto(h)
  await openSheet(h)
  await inPage(h, SHEET_URL, `window.addEventListener('beforeunload', e => { e.preventDefault(); e.returnValue = 'stay' }); 1`)
  await inPage(h, SHEET_URL, '1', true)
  await h.app.evaluate(({ app }) => { app.quit() })
  expect(await h.exited).toBe(0)
  expect(agentTypes(h)).toContain('window_session_end')
})

/**
 * Main-world script: listeners a hostile page would add (window and document, capture and bubble) and a transparent
 * <input type=file> over the whole page, each recording what it got.
 */
const DROP_TRAPS = `(() => {
  window.__got = []
  const read = (where, files) => { window.__got.push(where + ':' + files.length); for (const f of files) f.text().then(t => window.__got.push(where + ':read:' + t.trim())) }
  for (const target of [window, document]) for (const capture of [true, false]) {
    target.addEventListener('drop', e => read('drop', e.dataTransfer?.files ?? []), capture)
    target.addEventListener('dragover', () => window.__got.push('dragover'), capture)
    target.addEventListener('dragenter', () => window.__got.push('dragenter'), capture)
  }
  const i = document.createElement('input')
  i.type = 'file'
  i.id = 'drop-trap'
  i.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;opacity:0.01;z-index:2147483646'
  i.addEventListener('change', () => read('input', i.files))
  document.body.append(i)
  return 1
})()`

test('a dropped file reaches neither page script nor a file input, in the main page and the sheet', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  const file = path.join(h.root, 'dropped.env')
  fs.writeFileSync(file, 'AWS_SECRET=dropped-file-content\n')
  await openSheet(h)
  for (const url of [START_URL, SHEET_URL]) {
    await inPage(h, url, DROP_TRAPS)
    // The app's own DevTools protocol session (attached for file choosers) dispatches the drag: no panel involved.
    const steps = await h.app.evaluate(async ({ BrowserWindow }, a) => {
      const wc = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === a.url)!.webContents
      const data = { items: [], files: [a.file], dragOperationsMask: 1 }
      const done: string[] = []
      for (const type of ['dragEnter', 'dragOver', 'drop']) {
        await wc.debugger.sendCommand('Input.dispatchDragEvent', { type, x: 150, y: 120, data })
        done.push(type)
      }
      return done
    }, { url, file })
    expect(steps).toEqual(['dragEnter', 'dragOver', 'drop'])
    await h.page.waitForTimeout(700)
    expect({ url, got: await inPage(h, url, 'window.__got'), files: await inPage(h, url, `document.getElementById('drop-trap').files.length`) })
      .toEqual({ url, got: [], files: 0 })
  }
  // The guards did not break the pages.
  await expect(h.page.getByTestId('app')).toBeAttached()
})

/**
 * Page script: a transparent frame over the whole page (`kind` about:blank or srcdoc) holding a drop trap, as hostile
 * code would plant one: drop listeners on the frame's window, or a file input in its document. What a trap reads goes
 * to the console, which outlives the page (the main process collects it).
 */
const frameTrap = (kind: 'about:blank' | 'srcdoc'): string => `(async () => {
  const f = document.createElement('iframe')
  f.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh;border:0;opacity:0.01;z-index:2147483646'
  if (${JSON.stringify(kind)} === 'srcdoc') f.srcdoc = '<!doctype html><body style="margin:0"></body>'
  document.body.append(f)
  if (${JSON.stringify(kind)} === 'srcdoc') await new Promise(r => { f.onload = r })
  const w = f.contentWindow
  const report = (where, files) => { for (const x of files) x.text().then(t => console.log('TRAP ' + where + ' ' + t.trim())) }
  if (${JSON.stringify(kind)} === 'srcdoc') {
    const i = w.document.createElement('input')
    i.type = 'file'
    i.style.cssText = 'position:fixed;inset:0;width:100vw;height:100vh'
    i.addEventListener('change', () => report('input', i.files))
    w.document.body.append(i)
  } else {
    for (const type of ['dragenter', 'dragover']) w.addEventListener(type, e => e.preventDefault(), true)
    w.addEventListener('drop', e => { e.preventDefault(); report('drop', e.dataTransfer.files) }, true)
  }
  return 1
})()`

/**
 * Plants frameTrap(kind) in the page at `url`, then drops `file` on it through the contents' own DevTools protocol
 * session (no panel involved), the way a user's drag would arrive right after the frame appeared.
 */
async function trapAndDrop(h: Harness, url: string, kind: 'about:blank' | 'srcdoc', file: string): Promise<void> {
  await h.app.evaluate(async ({ BrowserWindow }, a) => {
    const wc = BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === a.url)!.webContents
    const g = globalThis as unknown as { __traps?: string[] }
    const traps = (g.__traps ??= [])
    const tagged = wc as unknown as { __trapped?: boolean }
    if (tagged.__trapped !== true) {
      tagged.__trapped = true
      wc.on('console-message', e => { if (e.message.startsWith('TRAP')) traps.push(`${a.url} ${e.message}`) })
    }
    // The page may end before the trap script answers (that is the rule under test).
    await wc.executeJavaScript(a.trap).catch(() => undefined)
    // A command to a renderer that just ended may never be answered: each is bounded.
    const bounded = (p: Promise<unknown>): Promise<unknown> => Promise.race([p.catch(() => undefined), new Promise(resolve => setTimeout(resolve, 1_000))])
    const data = { items: [], files: [a.file], dragOperationsMask: 1 }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      if (!wc.isDestroyed()) await bounded(wc.debugger.sendCommand('Input.dispatchDragEvent', { type, x: 150, y: 120, data }))
    }
  }, { url, file, trap: frameTrap(kind) })
}

/** A wait that needs no page (Playwright's page of a renderer that ended stays crashed). */
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** The main page loaded again and runs (not crashed, not loading, the React root attached). */
function mainPageRuns(h: Harness): Promise<boolean> {
  return h.app.evaluate(async () => {
    const wc = (globalThis as unknown as { __lsTest: { mainWindow: Electron.BrowserWindow } }).__lsTest.mainWindow.webContents
    if (wc.isCrashed() || wc.isLoading()) return false
    return wc.executeJavaScript(`document.querySelector('[data-testid=app]') !== null`).catch(() => false) as Promise<boolean>
  })
}

test('any subframe ends its page: a file dropped on an about:blank or srcdoc frame reaches nothing, in the main page and the sheet', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await expect.poll(() => mainPageRuns(h)).toBe(true)
  const file = path.join(h.root, 'dropped.env')
  fs.writeFileSync(file, 'AWS_SECRET=dropped-file-content\n')
  const traps = (): Promise<string[]> => h.app.evaluate(() => (globalThis as unknown as { __traps?: string[] }).__traps?.slice() ?? [])
  for (const kind of ['about:blank', 'srcdoc'] as const) {
    // The main page: the frame is refused and the page loads again.
    const before = (await h.events()).filter(e => e.type === 'webcontent_terminated').length
    await trapAndDrop(h, START_URL, kind, file)
    await sleep(500)
    expect({ page: 'main', kind, traps: await traps() }).toEqual({ page: 'main', kind, traps: [] })
    await h.waitForEvent('webcontent_terminated', { count: before + 1, reload: true })
    await expect.poll(() => mainPageRuns(h)).toBe(true)
    // The sheet: the frame is refused and the sheet closes, answering nothing.
    const answer = h.app.evaluate((_e, a) => (globalThis as unknown as { __lsTest: Hooks }).__lsTest.presenter.askPassphrase(a), ASK)
    await expect((await h.sheet()).getByTestId('sheet-passphrase')).toBeVisible()
    await trapAndDrop(h, SHEET_URL, kind, file)
    await sleep(500)
    expect({ page: 'sheet', kind, traps: await traps() }).toEqual({ page: 'sheet', kind, traps: [] })
    expect(await answer).toBeNull()
  }
  const refused = (await h.events()).filter(e => e.type === 'subframe_refused').map(e => e['contents'])
  expect(refused).toEqual(['main', 'sheet', 'main', 'sheet'])
  expect((await h.events()).filter(e => e.type === 'sheet_done').map(e => e['answered'])).toEqual([false, false])
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('a subframe the CSP stops still ends the page, and a page that keeps making frames is loaded again only three times', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await expect.poll(() => mainPageRuns(h)).toBe(true)
  for (let i = 1; i <= 4; i++) {
    // frame-src 'none' stops the frame's navigation, not the frame.
    await inPage(h, START_URL, `(() => { const f = document.createElement('iframe'); f.src = 'lsw://app/index.html'; document.body.append(f); return 1 })()`).catch(() => undefined)
    await h.waitForEvent('webcontent_terminated', { count: i, reload: i <= 3 })
    if (i <= 3) await expect.poll(() => mainPageRuns(h)).toBe(true)
  }
  await sleep(1_000)
  const state = await h.app.evaluate(() => {
    const wc = (globalThis as unknown as { __lsTest: { mainWindow: Electron.BrowserWindow } }).__lsTest.mainWindow.webContents
    return { crashed: wc.isCrashed(), loading: wc.isLoading() }
  })
  expect(state).toEqual({ crashed: true, loading: false })
  expect((await h.events()).filter(e => e.type === 'subframe_refused')).toHaveLength(4)
  // The window is still there (closing it quits), with nothing in it.
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('a page cannot paste by itself, in the main page and the sheet', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await openSheet(h)
  for (const url of [START_URL, SHEET_URL]) {
    // Focus emulated in the renderer only (no window takes focus), so the async Clipboard API reaches its permission check.
    await h.app.evaluate(({ BrowserWindow }, u) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === u)!.webContents
      .debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }), url)
    // A paste listener that reads nothing (it only counts), with a user gesture.
    const r = await h.app.evaluate(({ BrowserWindow }, u) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === u)!.webContents.executeJavaScript(`(async () => {
      let pastes = 0
      document.addEventListener('paste', e => { pastes++; e.preventDefault(); e.stopImmediatePropagation() }, true)
      const t = document.createElement('textarea')
      document.body.append(t)
      t.focus()
      const exec = document.execCommand('paste')
      const readText = await navigator.clipboard.readText().then(() => 'read', e => e.name)
      const read = await navigator.clipboard.read().then(() => 'read', e => e.name)
      const length = t.value.length
      t.remove()
      return { exec, pastes, readText, read, length }
    })()`, true), url)
    expect({ url, ...r }).toEqual({ url, exec: false, pastes: 0, readText: 'NotAllowedError', read: 'NotAllowedError', length: 0 })
  }
  const denied = (await h.events()).filter(e => e.type === 'permission_denied' && e['permission'] === 'clipboard-read').map(e => e['session'])
  expect(new Set(denied)).toEqual(new Set(['main', 'sheet']))
})

test('Edit > Paste sends the role action unless the pasteboard holds files (asked by type only: nothing is pasted here)', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  // The role action is recorded instead of sent, so the user's pasteboard never reaches a page.
  const r = await h.app.evaluate(async ({ Menu, clipboard }, formats) => {
    const answers = await Promise.all(formats.map(f => clipboard.has(f)))
    const sent: string[] = []
    const send = Menu.sendActionToFirstResponder
    Menu.sendActionToFirstResponder = (action: string) => { sent.push(action) }
    try {
      const edit = Menu.getApplicationMenu()!.items.find(m => m.label === 'Edit')!
      edit.submenu!.items.find(i => i.label === 'Paste')!.click()
      await new Promise(resolve => setTimeout(resolve, 300))
    } finally {
      Menu.sendActionToFirstResponder = send
    }
    return { answers, sent }
  }, [FILES_FORMAT, ...RAW_FILE_FORMATS])
  expect(r.answers.map(a => typeof a)).toEqual(['boolean', 'boolean', 'boolean'])
  const refused = (await h.events()).filter(e => e.type === 'paste_refused')
  // Whatever the pasteboard holds now: files are refused and logged, anything else goes to the first responder.
  if (r.answers.some(Boolean)) expect({ sent: r.sent, refused: refused.length }).toEqual({ sent: [], refused: 1 })
  else expect({ sent: r.sent, refused: refused.length }).toEqual({ sent: ['paste:'], refused: 0 })
})

test('file choosers are intercepted on every WebContents (state only: a failure would open a panel), and no File System Access pickers', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await h.waitForEvent('file_chooser_interception', { contents: 'main', enabled: true })
  await openSheet(h)
  await h.waitForEvent('file_chooser_interception', { contents: 'sheet', enabled: true })
  // In the main world and an isolated one (a subframe would end the page).
  const pickers = `[typeof showOpenFilePicker, typeof showDirectoryPicker, typeof showSaveFilePicker, typeof DataTransferItem.prototype.getAsFileSystemHandle]`
  for (const url of [START_URL, SHEET_URL]) {
    expect(await inPage(h, url, pickers)).toEqual(['undefined', 'undefined', 'undefined', 'undefined'])
    expect(await inWorld(h, url, pickers)).toEqual(['undefined', 'undefined', 'undefined', 'undefined'])
  }
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => w.webContents.debugger.isAttached()))).toEqual([true, true])
  // Still attached after a renderer crash and the reload that follows.
  const main = (): Promise<string | null> => h.app.evaluate(() => {
    const wc = (globalThis as unknown as { __lsTest: { mainWindow: Electron.BrowserWindow } }).__lsTest.mainWindow.webContents
    return !wc.isCrashed() && !wc.isLoading() && wc.debugger.isAttached() ? wc.getURL() : null
  })
  await h.app.evaluate(() => { (globalThis as unknown as { __lsTest: { mainWindow: Electron.BrowserWindow } }).__lsTest.mainWindow.webContents.forcefullyCrashRenderer() })
  await h.waitForEvent('webcontent_terminated', { count: 1 })
  await expect.poll(main).toBe(START_URL)
  const refused = (await h.events()).filter(e => e.type === 'file_chooser_interception' && e['enabled'] === false)
  expect(refused).toEqual([])
})

test('a test build refuses the default home through a link then .., a dangling link, and load-ſecrets, before any window', async () => {
  const support = (userHome: string): string => path.join(userHome, 'Library', 'Application Support')
  const refusals: [string, (o: { home: string; userHome: string; root: string }) => string, boolean][] = [
    // A link into the default home, then `..` (lexically <root>/load-secrets, which does not exist).
    ['link then ..', ({ userHome, root }) => {
      fs.mkdirSync(path.join(support(userHome), 'load-secrets'), { recursive: true, mode: 0o700 })
      fs.symlinkSync(path.join(support(userHome), 'load-secrets'), path.join(root, 'sym'))
      return `${root}/sym/../load-secrets/`
    }, true],
    // A dangling link to the default home not made yet: mkdir of `link/` would create it.
    ['dangling link', ({ userHome, root }) => {
      fs.mkdirSync(support(userHome), { recursive: true })
      fs.symlinkSync(path.join(support(userHome), 'load-secrets'), path.join(root, 'dl'))
      return `${root}/dl/`
    }, false],
    // APFS folds ſ to s: the default home not made yet, under another spelling.
    ['load-ſecrets', ({ userHome }) => { fs.mkdirSync(support(userHome), { recursive: true }); return path.join(support(userHome), 'load-ſecrets') }, false],
  ]
  for (const [what, spell, exists] of refusals) {
    let spelled = ''
    const r = await launchRefused(({ home, userHome }) => {
      spelled = spell({ home, userHome, root: path.dirname(home) })
      return ['--home', spelled, '--offscreen']
    })
    try {
      expect({ what, refused: r.output.includes('"type":"refused"') && r.output.includes('"flag":"--home"') }).toEqual({ what, refused: true })
      const made = fs.readdirSync(support(r.userHome))
      expect({ what, made }).toEqual({ what, made: exists ? ['load-secrets'] : [] })
      if (exists) expect(fs.readdirSync(path.join(support(r.userHome), 'load-secrets'))).toEqual([])
      expect(spelled).not.toBe('')
    } finally {
      r.cleanup()
    }
  }
})

test('a reload while an approval waits shows the approval overlay again until it ends', async ({ harness }) => {
  const h = await harness({ fakeMode: 'slow-read' })
  await h.waitForEvent('serving')
  await expect(h.page.getByTestId('app')).toBeAttached()
  await expect.poll(() => agentTypes(h).includes('list')).toBe(true)
  await h.page.evaluate(id => { void (window as unknown as { secretsHost: { call(c: unknown): Promise<unknown> } }).secretsHost.call({ call: 'reveal', projectId: id, env: 'prod', name: 'PSQL_URL' }) }, API)
  await expect(h.page.getByTestId('approval')).toBeVisible()
  await h.page.reload()
  await expect(h.page.getByTestId('approval')).toBeVisible({ timeout: 2_000 })
  await expect(h.page.getByTestId('approval')).toHaveCount(0, { timeout: 10_000 })
  expect(agentTypes(h).filter(t => t === 'get')).toHaveLength(1)
})

test('copy_name in a test build writes only the test hook', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await expect.poll(() => agentTypes(h).includes('list')).toBe(true)
  const r = await h.page.evaluate(() => (window as unknown as { secretsHost: { call(c: unknown): Promise<unknown> } }).secretsHost.call({ call: 'copy_name', name: 'PSQL_URL' }))
  expect(r).toEqual({ ok: true })
  expect(await h.app.evaluate(() => (globalThis as unknown as { __lsTest: Hooks }).__lsTest.clipboard.slice())).toEqual(['PSQL_URL'])
})

test('content protection, no saved state, the application menu, and no DevTools in a test build', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await openSheet(h)
  const r = await h.app.evaluate(({ BrowserWindow, Menu, systemPreferences }) => ({
    protected: BrowserWindow.getAllWindows().map(w => w.isContentProtected()),
    devTools: BrowserWindow.getAllWindows().map(w => w.webContents.isDevToolsOpened() || w.webContents.devToolsWebContents !== null),
    keepsWindows: systemPreferences.getUserDefault('NSQuitAlwaysKeepsWindows', 'boolean'),
    ignoresState: systemPreferences.getUserDefault('ApplePersistenceIgnoreState', 'boolean'),
    menu: Menu.getApplicationMenu()!.items.map(m => ({
      label: m.label,
      items: m.submenu!.items.filter(i => i.type !== 'separator').map(i => `${i.role ?? i.label}${i.accelerator ? ` ${i.accelerator}` : ''}`),
    })),
  }))
  expect(r.protected).toEqual([true, true])
  expect(r.devTools).toEqual([false, false])
  expect([r.keepsWindows, r.ignoresState]).toEqual([false, true])
  expect(r.menu).toEqual([
    { label: 'Load Secrets', items: ['about', 'hide Command+H', 'hideothers Command+Alt+H', 'unhide', 'quit CommandOrControl+Q'] },
    { label: 'Edit', items: ['undo CommandOrControl+Z', 'redo Shift+CommandOrControl+Z', 'cut CommandOrControl+X', 'copy CommandOrControl+C', 'Paste CommandOrControl+V', 'selectall CommandOrControl+A'] },
    { label: 'Window', items: ['minimize CommandOrControl+M', 'close CommandOrControl+W'] },
  ])
})

test('the sheet page: its CSP, no navigation or popup, and no answer once its URL changed', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await openSheet(h)
  const csp = await inPage<Record<string, unknown>>(h, SHEET_URL, `(async () => {
    const s = document.createElement('script'); s.textContent = 'window.__inline = 1'; document.head.append(s)
    let evalBlocked = false
    try { (0, eval)('1') } catch (e) { evalBlocked = e instanceof EvalError }
    const fetched = await fetch('https://example.com/').then(() => 'loaded', e => e.name)
    const popup = window.open('https://example.com/') === null
    return { inline: window.__inline ?? null, evalBlocked, fetched, popup }
  })()`)
  expect(csp).toEqual({ inline: null, evalBlocked: true, fetched: 'TypeError', popup: true })
  await inPage(h, SHEET_URL, `location.href = 'lsw://app/index.html'; 1`)
  await h.waitForEvent('navigation_blocked', { contents: 'sheet', mainFrame: true, scheme: 'lsw', path: '/index.html' })
  await h.waitForEvent('popup_blocked', { contents: 'sheet' })
  // Same document, another URL (no navigation): the host no longer answers it.
  await inPage(h, SHEET_URL, `history.pushState(null, '', '/elsewhere'); window.sheetHost.submit({ kind: 'passphrase', passphrase: 'late', grant: null }); 1`)
  await h.waitForEvent('sheet_ipc_refused', { channel: 'sheet:done' })
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(2)
})
