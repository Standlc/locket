// Smoke checks of the Electron host (docs/electron-app.md §7.1, §7.2, §10.2) on the test-mode build, offscreen, with a
// temporary home and the fake agent: nothing on screen, the page served by lsw:// under its CSP, no network, no
// navigation, no popups, the scheme's 403 and 404, the page's globals, window.sock, the command-line refusals, and
// closing the window quits the app.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { APP_DIR, expect, launchRefused, START_URL, test } from '../fixtures/app.js'
import type { Harness } from '../fixtures/app.js'

function front(): string {
  return execFileSync('/usr/bin/lsappinfo', ['front'], { encoding: 'utf8' }).trim()
}

/** Fetches through the main window's session from the main process: the scheme handler and webRequest as a page sees them. */
async function schemeFetch(h: Harness, url: string, method = 'GET'): Promise<{ status: number; headers: Record<string, string>; length: number }> {
  return h.app.evaluate(async ({ session }, { url, method }) => {
    const r = await session.fromPartition('lsw').fetch(url, { method })
    const body = new Uint8Array(await r.arrayBuffer())
    return { status: r.status, headers: Object.fromEntries(r.headers.entries()), length: body.length }
  }, { url, method })
}

test('nothing on screen, and the frontmost app does not change', async ({ harness }) => {
  const before = front()
  const h = await harness()
  await h.waitForEvent('serving')
  const windows = await h.app.evaluate(({ app, BrowserWindow }) => ({
    visible: BrowserWindow.getAllWindows().map(w => w.isVisible()),
    focusable: BrowserWindow.getAllWindows().map(w => w.isFocusable()),
    dock: app.dock?.isVisible() ?? null,
  }))
  expect(windows.visible).toEqual([false])
  expect(windows.dock).toBe(false)
  expect(front()).toBe(before)
})

test('the page comes from lsw://app/index.html with the CSP header', async ({ harness }) => {
  const h = await harness()
  expect(h.page.url()).toBe(START_URL)
  const [response] = await Promise.all([h.page.waitForResponse(START_URL), h.page.reload()])
  const headers = await response.allHeaders()
  expect(response.status()).toBe(200)
  expect(headers['content-security-policy']).toContain("default-src 'none'")
  expect(headers['content-security-policy']).toContain("connect-src 'none'")
  expect(headers['cache-control']).toBe('no-store')
  expect(headers['x-content-type-options']).toBe('nosniff')
  // The top edge drags the window (a user stylesheet, outside the page's CSP).
  expect(await h.page.evaluate(() => getComputedStyle(document.documentElement, '::before').getPropertyValue('app-region'))).toBe('drag')
  const served = await schemeFetch(h, 'lsw://app/app.js')
  expect(served.status).toBe(200)
  expect(served.headers['content-type']).toBe('text/javascript; charset=utf-8')
  expect(served.length).toBe(fs.statSync(path.join(APP_DIR, 'web', 'app.js')).size)
})

/**
 * Runs `source` (an async function body) in the main page through webContents.executeJavaScript, which is subject to
 * the page's CSP like the page's own code (Playwright's page.evaluate goes through the inspector, which may eval).
 */
async function inPage<T>(h: Harness, source: string): Promise<T> {
  return h.app.evaluate(({ BrowserWindow }, src) => BrowserWindow.getAllWindows()[0]!.webContents.executeJavaScript(`(async () => { ${src} })()`), source) as Promise<T>
}

test('inline script, eval, fetch and WebSocket are blocked by the CSP', async ({ harness }) => {
  const h = await harness()
  const r = await inPage<Record<string, unknown>>(h, `
    const violations = []
    document.addEventListener('securitypolicyviolation', e => violations.push(e.effectiveDirective))
    const s = document.createElement('script')
    s.textContent = 'window.__inline = 1'
    document.head.append(s)
    let evalBlocked = false
    try { (0, eval)('1') } catch (e) { evalBlocked = e instanceof EvalError }
    let fnBlocked = false
    try { new Function('return 1') } catch (e) { fnBlocked = e instanceof EvalError }
    window.__timer = 0
    setTimeout('window.__timer = 1', 0)
    const fetchOutcome = await fetch('https://example.com/').then(() => 'loaded', e => e.name)
    const ownFetch = await fetch('lsw://app/app.js').then(() => 'loaded', e => e.name)
    let ws = 'created'
    try { const w = new WebSocket('ws://127.0.0.1:9/'); await new Promise(r => { w.onerror = () => { ws = 'error'; r() }; w.onopen = () => { ws = 'open'; r() }; setTimeout(r, 1000) }) } catch (e) { ws = e.name }
    await new Promise(r => setTimeout(r, 200))
    return { inline: window.__inline ?? null, evalBlocked, fnBlocked, timer: window.__timer, fetchOutcome, ownFetch, ws, violations }
  `)
  expect(r).toMatchObject({ inline: null, evalBlocked: true, fnBlocked: true, timer: 0, fetchOutcome: 'TypeError', ownFetch: 'TypeError' })
  expect(r['ws']).not.toBe('open')
  expect(r['violations']).toEqual(expect.arrayContaining(['script-src-elem', 'script-src', 'connect-src']))
  expect((r['violations'] as string[]).filter(v => v === 'connect-src').length).toBeGreaterThanOrEqual(3)
})

test('navigation elsewhere and window.open are refused', async ({ harness }) => {
  const h = await harness()
  // file: and data: top-level navigations are refused by Chromium itself before will-navigate; the others by the host.
  for (const target of ['https://example.com/', 'lsw://app/sheet.html', 'file:///etc/hosts', 'data:text/html,hi']) {
    await h.page.evaluate(t => { window.location.href = t }, target)
    await h.page.waitForTimeout(300)
    expect(h.page.url()).toBe(START_URL)
  }
  await h.waitForEvent('navigation_blocked', { contents: 'main', mainFrame: true, scheme: 'https', path: '/' })
  await h.waitForEvent('navigation_blocked', { contents: 'main', mainFrame: true, scheme: 'lsw', path: '/sheet.html' })
  const opened = await h.page.evaluate(() => window.open('lsw://app/index.html') === null && window.open('https://example.com/') === null)
  expect(opened).toBe(true)
  await h.waitForEvent('popup_blocked', { contents: 'main' })
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('the scheme: 404 for other paths and dot segments, 403 for POST and other hosts', async ({ harness }) => {
  const h = await harness()
  const cases: [string, string, number][] = [
    ['GET', 'lsw://app/x.js', 404],
    ['GET', 'lsw://app/%2E%2E%2Fpackage.json', 404],
    ['GET', 'lsw://app/..%2F..%2Fpackage.json', 404],
    ['GET', 'lsw://app/app.js/', 404],
    ['GET', 'lsw://app/app.js?x=1', 404],
    ['GET', 'lsw://app/%61pp.js', 404],
    ['GET', 'lsw://app/sub/app.js', 404],
    ['POST', 'lsw://app/index.html', 403],
    ['GET', 'lsw://other/index.html', 403],
    ['GET', 'lsw://app/', 200],
    ['GET', 'lsw://app/sheet.html', 200],
  ]
  for (const [method, url, status] of cases) {
    const r = await schemeFetch(h, url, method)
    expect({ url, method, status: r.status }).toEqual({ url, method, status })
    if (status !== 200) {
      expect(r.length).toBe(0)
      expect(r.headers['cache-control']).toBe('no-store')
    }
  }
  // Chromium canonicalizes %2E%2E as a dot segment before any handler sees the URL: /%2E%2E/app.js is /app.js itself.
  const dots = await schemeFetch(h, 'lsw://app/%2E%2E/%2e%2e/app.js')
  expect([dots.status, dots.length]).toEqual([200, fs.statSync(path.join(APP_DIR, 'web', 'app.js')).size])
  const refused = (await h.events()).filter(e => e.type === 'scheme_refused')
  expect(refused.every(e => typeof e['path'] === 'string' && !String(e['path']).includes('?'))).toBe(true)
})

test('the page has window.secretsHost and no Node', async ({ harness }) => {
  const h = await harness()
  const g = await h.page.evaluate(() => ({
    host: typeof (window as unknown as { secretsHost?: unknown }).secretsHost,
    call: typeof (window as unknown as { secretsHost?: { call?: unknown } }).secretsHost?.call,
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (globalThis as unknown as { process?: unknown }).process,
    module: typeof (globalThis as unknown as { module?: unknown }).module,
    ipc: typeof (window as unknown as { ipcRenderer?: unknown }).ipcRenderer,
    sheetHost: typeof (window as unknown as { sheetHost?: unknown }).sheetHost,
  }))
  expect(g).toEqual({ host: 'object', call: 'function', require: 'undefined', process: 'undefined', module: 'undefined', ipc: 'undefined', sheetHost: 'undefined' })
})

test('window.sock: 0600 in a 0700 home, show and errors', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  expect(fs.statSync(path.join(h.home, 'window.sock')).mode & 0o777).toBe(0o600)
  expect(fs.statSync(h.home).mode & 0o777).toBe(0o700)
  expect(fs.statSync(path.join(h.home, 'app')).mode & 0o777).toBe(0o700)
  const pid = h.app.process().pid
  expect(await h.socket({ v: 1, type: 'show', selection: { kind: 'last' }, agentCommand: ['/usr/bin/true'] })).toEqual({ type: 'ok', pid })
  expect(await h.socket({ v: 2, type: 'show' })).toEqual({ type: 'error', message: 'expected {v: 1, type}' })
  expect(await h.socket({ v: 1, type: 'show', selection: { kind: 'nope' }, agentCommand: ['x'] })).toEqual({ type: 'error', message: 'invalid selection' })
  expect(await h.socket({ v: 1, type: 'show', selection: { kind: 'last' }, agentCommand: [] })).toEqual({ type: 'error', message: 'invalid agentCommand' })
  expect(await h.socket({ v: 1, type: 'eval', js: '1' })).toEqual({ type: 'error', message: 'unknown message type' })
  expect(await h.socket({ v: 1, type: 'dev-quit' })).toEqual({ type: 'error', message: 'unknown message type' })
  await h.waitForEvent('activate', { called: false, reason: 'show' })
})

test('closing the window quits the app', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close())
  expect(await h.exited).toBe(0)
  expect(fs.existsSync(path.join(h.home, 'window.sock'))).toBe(false)
})

test('a test build refuses switches, the default home and a missing --offscreen, before any window', async () => {
  const refusals: [(o: { home: string; userHome: string }) => string[], string][] = [
    [({ home }) => ['--home', home, '--offscreen', '--remote-debugging-port=9222'], '--remote-debugging-port'],
    [({ home }) => ['--home', home, '--offscreen', '--inspect'], '--inspect'],
    [({ home }) => ['--home', home], '--offscreen'],
    [({ home }) => ['--home', home, '--offscreen', '--dev-url', 'http://localhost:5173/dev.html'], '--dev-url'],
    [({ userHome }) => ['--home', path.join(userHome, 'Library', 'Application Support', 'load-secrets'), '--offscreen'], '--home'],
  ]
  for (const [args, flag] of refusals) {
    const r = await launchRefused(args)
    try {
      expect(r.output).toContain('"type":"refused"')
      expect(r.output).toContain(`"flag":"${flag}"`)
      expect(fs.readdirSync(r.home)).toEqual([])
      expect(fs.existsSync(path.join(r.userHome, 'Library'))).toBe(false)
    } finally {
      r.cleanup()
    }
  }
})
