// Helpers for the UI suites (test/app/e2e: ports of SelfTest*.swift onto the harness of app.ts). Each check gets its
// own app and home; these helpers only read and drive it:
//
// - the fake agent's world (ids and fake secrets: they must match fake-agent.mjs), its mode and its request log;
// - bridge calls from the page's main world (window.secretsHost, whose preload adds the documentId), and scripts run
//   in the page under its CSP (webContents.executeJavaScript, unlike Playwright's evaluate);
// - a recorder, in the main process, of every bridge reply (with the call it answers) and every pushed event;
// - the passphrase sheet, answered or cancelled as a user would;
// - the general pasteboard, only ever read (pbpaste, compared by hash, never printed);
// - light and dark snapshots for a person to look at (never compared), written to .tmp-dist/snapshots.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { Page } from '@playwright/test'
import { expect, pageAt, ROOT, START_URL } from './app.js'
import type { Harness } from './app.js'

export const API = '11111111-1111-4111-8111-111111111111'
export const BILLING = '22222222-2222-4222-8222-222222222222'
export const GLOBAL = '44444444-4444-4444-8444-444444444444'
export const FAKE_VALUE = 'postgres://app:FAKE-VALUE-7f3a9c@db.internal/api'
export const FAKE_TOKEN = 'lst_FAKETOKENfaketokenFAKETOKENfaketokenFAKE0'
export const PASSPHRASE = 'correct horse battery staple (test)'
export const NEW_VALUE = 'sk_test_FAKE-NEW-VALUE-51c2'
const SNAPSHOTS = path.join(ROOT, '.tmp-dist', 'snapshots')

const b64 = (s: string): string => Buffer.from(s).toString('base64')

/** What must never reach the page (SelfTest.secrets): stored values, tokens, passphrases, closed drafts. */
export const SECRETS = [FAKE_VALUE, b64(FAKE_VALUE), FAKE_TOKEN, PASSPHRASE, NEW_VALUE, b64(NEW_VALUE), 'FAKE-VALUE', 'FAKE-NEW-VALUE']

export function leaks(text: string): string[] {
  return SECRETS.filter(s => text.includes(s))
}

export function setMode(h: Harness, mode: string): void {
  fs.writeFileSync(path.join(h.home, 'fake-mode'), mode + '\n', { mode: 0o600 })
}

/** Lets a `held-read` get answer. */
export function release(h: Harness): void {
  fs.writeFileSync(path.join(h.home, 'fake-release'), '', { mode: 0o600 })
}

export type AgentRequest = Record<string, unknown> & { type: string }

/** Every request the fake agent received, in order. */
export function agentLog(h: Harness): AgentRequest[] {
  let text = ''
  try {
    text = fs.readFileSync(path.join(h.home, 'fake-daemon.log'), 'utf8')
  } catch {
    return []
  }
  return text.split('\n').filter(Boolean).map(l => JSON.parse(l) as AgentRequest)
}

export function logged(h: Harness, type: string): AgentRequest[] {
  return agentLog(h).filter(r => r.type === type)
}

/** The main window's live page (Playwright keeps none for a renderer that crashed). */
export function mainPage(h: Harness): Promise<Page> {
  return pageAt(h.app, START_URL)
}

export type Reply = Record<string, unknown> & { ok: boolean }

/** One bridge call as the page makes it. */
export async function call(h: Harness, c: Record<string, unknown>): Promise<Reply> {
  const page = await mainPage(h)
  return page.evaluate(body => (window as unknown as { secretsHost: { call(c: unknown): Promise<Reply> } }).secretsHost.call(body), c)
}

/** Runs `source` (an async function body) in the main page through webContents.executeJavaScript, under its CSP. */
export function inPage<T>(h: Harness, source: string): Promise<T> {
  return h.app.evaluate(({ webContents }, { src, url }) => {
    const wc = webContents.getAllWebContents().find(w => w.getURL() === url)
    if (wc === undefined) throw new Error(`no web contents at ${url}`)
    return wc.executeJavaScript(`(async () => { ${src} })()`)
  }, { src: source, url: START_URL }) as Promise<T>
}

/** The page shows `project` (default api). */
export async function rendered(page: Page, project = 'api'): Promise<void> {
  await expect(page.getByTestId('project-name')).toHaveText(project)
}

/** The app with the api project rendered and its prod tab selected. */
export async function onProd(h: Harness): Promise<Page> {
  await rendered(h.page)
  await h.page.locator('[data-env=prod]').click()
  await expect(h.page.locator('[data-reveal=STRIPE_KEY]')).toBeVisible()
  return h.page
}

export async function eventCount(h: Harness, type: string, fields: Record<string, unknown> = {}): Promise<number> {
  return (await h.events()).filter(e => e.type === type && Object.entries(fields).every(([k, v]) => e[k] === v)).length
}

// ------------------------------------------------------------------------------------------------ bridge recorder

export interface Recorded {
  replies: { call: string; reply: Reply }[]
  events: Record<string, unknown>[]
}

/**
 * Records every reply of IPC.call (with the call it answers) and every IPC.event the main process sends, from now on.
 * It wraps the registered handler in Electron's ipcMain invoke table and WebFrameMain#send: test-only reach into
 * Electron internals (0.4's Bridge kept `replies` and `pushes` itself).
 */
export async function recordBridge(h: Harness): Promise<void> {
  await h.app.evaluate(({ ipcMain, webContents }) => {
    const g = globalThis as unknown as { __lsRecord?: Recorded }
    if (g.__lsRecord !== undefined) return
    const rec: Recorded = { replies: [], events: [] }
    g.__lsRecord = rec
    const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => Promise<Reply>> })._invokeHandlers
    const original = handlers.get('secrets:call')
    if (original === undefined) throw new Error('no secrets:call handler')
    handlers.set('secrets:call', async (event: unknown, payload: unknown) => {
      const reply = await original(event, payload)
      const c = typeof payload === 'object' && payload !== null ? (payload as { call?: unknown }).call : undefined
      rec.replies.push(JSON.parse(JSON.stringify({ call: typeof c === 'string' ? c : '?', reply })) as Recorded['replies'][number])
      return reply
    })
    const frame = webContents.getAllWebContents()[0]?.mainFrame
    if (frame === undefined) throw new Error('no web contents')
    const proto = Object.getPrototypeOf(frame) as { send(channel: string, ...args: unknown[]): void }
    const send = proto.send
    proto.send = function (this: unknown, channel: string, ...args: unknown[]) {
      if (channel === 'secrets:event') rec.events.push(JSON.parse(JSON.stringify(args[0])) as Record<string, unknown>)
      return send.call(this, channel, ...args)
    }
  })
}

export function recorded(h: Harness): Promise<Recorded> {
  return h.app.evaluate(() => {
    const rec = (globalThis as unknown as { __lsRecord?: Recorded }).__lsRecord
    if (rec === undefined) throw new Error('recordBridge() first')
    return { replies: rec.replies.slice(), events: rec.events.slice() }
  })
}

// ------------------------------------------------------------------------------------------------ sheets

export interface PassphraseSheet {
  page: Page
  title: string
  canGrant: boolean
}

/** Waits for the passphrase sheet and reads what it asks. */
async function passphraseSheet(h: Harness): Promise<PassphraseSheet> {
  const page = await h.sheet()
  await expect(page.getByTestId('sheet-passphrase')).toBeVisible()
  const title = (await page.getByTestId('sheet-subtitle').textContent()) ?? ''
  const canGrant = (await page.getByTestId('sheet-grant').count()) > 0
  return { page, title, canGrant }
}

/** Approves the open passphrase sheet with `passphrase`; resolves with what it asked once it is gone. */
export async function approveSheet(h: Harness, passphrase = PASSPHRASE): Promise<PassphraseSheet> {
  const s = await passphraseSheet(h)
  await s.page.getByTestId('sheet-passphrase').fill(passphrase)
  await s.page.getByTestId('sheet-approve').click()
  await expect.poll(() => s.page.isClosed()).toBe(true)
  return s
}

export async function cancelSheet(h: Harness): Promise<void> {
  const s = await passphraseSheet(h)
  await s.page.getByTestId('sheet-cancel').click()
  await expect.poll(() => s.page.isClosed()).toBe(true)
}

// ------------------------------------------------------------------------------------------------ pasteboard

/** A digest of the general pasteboard's text: read only, never written, never printed. */
export function pasteboardDigest(): string {
  const text = execFileSync('/usr/bin/pbpaste', { encoding: 'buffer', timeout: 5_000 })
  return createHash('sha256').update(text).digest('hex')
}

// ------------------------------------------------------------------------------------------------ snapshots

const STATIC_CSS = '*, *::before, *::after { transition: none !important; animation: none !important; }'

/** Turns CSS transitions and animations off in the page at `url` (a user stylesheet: the page's CSP does not apply). */
export async function staticPage(h: Harness, url: string): Promise<void> {
  await h.app.evaluate(async ({ webContents }, { css, url }) => {
    const wc = webContents.getAllWebContents().find(w => w.getURL() === url)
    if (wc === undefined) throw new Error(`no web contents at ${url}`)
    await wc.insertCSS(css, { cssOrigin: 'user' })
  }, { css: STATIC_CSS, url })
}

/**
 * The window's native appearance (nativeTheme: window and sheet backgrounds) and the page's prefers-color-scheme
 * (Playwright emulates `light` for every page it drives, whatever nativeTheme says).
 */
async function setTheme(h: Harness, page: Page, theme: 'light' | 'dark' | 'system'): Promise<void> {
  await h.app.evaluate(({ nativeTheme }, t) => { nativeTheme.themeSource = t }, theme)
  if (theme === 'system') {
    await page.emulateMedia({ colorScheme: 'light' })
    return
  }
  await page.emulateMedia({ colorScheme: theme })
  await page.waitForFunction(dark => matchMedia('(prefers-color-scheme: dark)').matches === dark, theme === 'dark')
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
}

/** `<name>-light.png` and `<name>-dark.png` of `page` (call staticPage for it first). */
export async function snapshot(h: Harness, page: Page, name: string): Promise<void> {
  fs.mkdirSync(SNAPSHOTS, { recursive: true })
  for (const theme of ['light', 'dark'] as const) {
    await setTheme(h, page, theme)
    const file = path.join(SNAPSHOTS, `${name}-${theme}.png`)
    await page.screenshot({ path: file, animations: 'disabled', caret: 'hide' })
    expect(fs.statSync(file).size, file).toBeGreaterThan(1_000)
  }
  await setTheme(h, page, 'system')
}
