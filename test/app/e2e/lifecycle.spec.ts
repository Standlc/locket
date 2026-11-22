// The window's lifecycle (window.ts, host.ts, main.ts): one instance per home, approval blocking, renderer crashes,
// and the development messages on window.sock in a test build started with --dev-url.
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { _electron } from '@playwright/test'
import { APP_DIR, appEnv, expect, START_URL, test } from '../fixtures/app.js'
import { eventCount, inPage, rendered } from '../fixtures/ui.js'

test('a second instance on the same home hands over and exits', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  const second = await _electron.launch({ args: [APP_DIR, '--home', h.home, '--offscreen'], env: appEnv(h.home, h.userHome), timeout: 15_000 })
    .catch((e: Error) => e)
  if (!(second instanceof Error)) await second.close()
  expect(second).toBeInstanceOf(Error)
  expect((second as Error).message).toContain('"type":"handed_off"')
  await h.waitForEvent('activate', { called: false, reason: 'second-instance' })
  expect(await h.socket({ v: 1, type: 'show', selection: { kind: 'last' }, agentCommand: ['/usr/bin/true'] })).toMatchObject({ type: 'ok' })
})

test('approval blocking: keys never reach the page, the hand-off is only logged', async ({ harness }) => {
  const h = await harness()
  await h.waitForEvent('serving')
  await h.page.evaluate(() => {
    const i = document.createElement('input')
    i.id = 'probe-input'
    document.body.append(i)
    i.focus()
  })
  const ui = (method: 'begin' | 'end'): Promise<void> => h.app.evaluate((_e, m) => { (globalThis as unknown as { __lsTest: { approvalUi: Record<string, () => void> } }).__lsTest.approvalUi[m]!() }, method)
  // Native-like key events (Playwright's own keyboard goes through the inspector, which before-input-event never sees).
  const type = (text: string): Promise<void> => h.app.evaluate(({ BrowserWindow }, t) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents
    for (const c of t) {
      wc.sendInputEvent({ type: 'keyDown', keyCode: c })
      wc.sendInputEvent({ type: 'char', keyCode: c })
      wc.sendInputEvent({ type: 'keyUp', keyCode: c })
    }
  }, text)
  await ui('begin')
  await type('blocked')
  await h.page.waitForTimeout(300)
  expect(await h.page.inputValue('#probe-input')).toBe('')
  await h.waitForEvent('yield_activation', { to: 'com.load-secrets.helper', called: false })
  await ui('end')
  await h.waitForEvent('activate', { called: false, reason: 'approval' })
  await type('typed')
  await expect.poll(() => h.page.inputValue('#probe-input')).toBe('typed')
})

test('a renderer crash reloads the page, which renders the vault and is served again', async ({ harness }) => {
  const h = await harness()
  await rendered(h.page)
  await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.forcefullyCrashRenderer())
  await h.waitForEvent('webcontent_terminated', { count: 1 })
  await expect.poll(() => h.app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0]!.webContents
    return !wc.isCrashed() && !wc.isLoading() ? wc.getURL() : null
  })).toBe(START_URL)
  // Playwright keeps no Page for a renderer that crashed: the new one is driven through executeJavaScript.
  await expect.poll(() => inPage(h, `return document.querySelector('[data-testid=project-name]')?.textContent ?? null`).catch(() => null)).toBe('api')
  expect(await inPage(h, `return await window.secretsHost.call({ call: 'request', body: { type: 'status' } })`))
    .toMatchObject({ ok: true, response: { type: 'status' } })
  expect(await eventCount(h, 'bridge_refused')).toBe(0)
})

test('a test build with --dev-url: only that origin loads, and dev-status, dev-reload and dev-quit work', async ({ harness }) => {
  let hits = 0
  const server = http.createServer((req, res) => {
    hits++
    if (req.url !== '/dev.html') { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'none'; img-src *" })
    res.end('<!doctype html><title>dev</title><p id="dev">dev page</p><img src="http://localhost:1/x.png">')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  const url = `http://127.0.0.1:${port}/dev.html`
  try {
    const h = await harness({ args: ({ home }) => ['--home', home, '--offscreen', '--dev-url', url] })
    await expect.poll(() => h.page.url()).toBe(url)
    await expect(h.page.locator('#dev')).toHaveText('dev page')
    expect(await h.socket({ v: 1, type: 'dev-status' })).toEqual({ type: 'dev-status', pid: h.app.process().pid, url })
    const before = hits
    expect(await h.socket({ v: 1, type: 'dev-reload' })).toMatchObject({ type: 'ok' })
    await expect.poll(() => hits).toBeGreaterThan(before)
    await h.waitForEvent('request_cancelled', { session: 'main', scheme: 'http', path: '/x.png' })
    expect(await h.socket({ v: 1, type: 'dev-quit' })).toMatchObject({ type: 'ok' })
    expect(await h.exited).toBe(0)
  } finally {
    server.close()
  }
})
