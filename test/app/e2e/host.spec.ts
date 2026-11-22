// The host's own state beyond hardening.spec.ts (SelfTest.swift hardening's context menu, load.no-network-port): no
// context menu in the main window or a sheet, and no network socket. Content protection, the saved-state defaults,
// the menu and DevTools are hardening.spec.ts's.
//
// Playwright's launch adds --inspect=0 and --remote-debugging-port=0, whose two loopback listeners are the only
// sockets expected here; the check of a launch without them belongs to verify-app.
import { execFileSync } from 'node:child_process'
import { expect, test } from '../fixtures/app.js'
import { rendered } from '../fixtures/ui.js'

const ASK = { title: 'Unlock Load Secrets', lines: [], canGrant: false, grantLabel: '', untilLock: false, maxMinutes: 720, attemptsLeft: 3, wrong: false }

test('no context menu, from the host or the page', async ({ harness }) => {
  const h = await harness()
  await rendered(h.page)
  const answer = h.app.evaluate((_e, a) => (globalThis as unknown as { __lsTest: { presenter: { askPassphrase(a: unknown): Promise<unknown> } } }).__lsTest.presenter.askPassphrase(a), ASK)
  const sheet = await h.sheet()
  await expect(sheet.getByTestId('sheet-passphrase')).toBeVisible()
  // The host's context-menu handler, for each WebContents: what Electron would call before showing one.
  const host = await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => {
    let prevented = false
    w.webContents.emit('context-menu', { preventDefault: () => { prevented = true } }, { x: 1, y: 1 })
    return prevented
  }))
  expect(host).toEqual([true, true])
  const page = await h.page.evaluate(() => {
    const e = new MouseEvent('contextmenu', { bubbles: true, cancelable: true })
    document.querySelector('[data-testid=project-name]')!.dispatchEvent(e)
    return e.defaultPrevented
  })
  expect(page).toBe(true)
  await sheet.getByTestId('sheet-cancel').click()
  expect(await answer).toBeNull()
})

test('no network socket beyond the two debugging listeners Playwright added', async ({ harness }) => {
  const h = await harness()
  await rendered(h.page)
  const main = h.app.process().pid!
  const children = execFileSync('/usr/bin/pgrep', ['-P', String(main)], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
  expect(children.length).toBeGreaterThanOrEqual(2)
  // lsof exits 1 when it finds nothing.
  let out = ''
  try {
    out = execFileSync('/usr/sbin/lsof', ['-nP', '-a', '-p', [main, ...children].join(','), '-i'], { encoding: 'utf8' })
  } catch (e) {
    out = (e as { stdout?: string }).stdout ?? ''
  }
  const sockets = out.trim().split('\n').slice(1).filter(Boolean).map(line => {
    const f = line.trim().split(/\s+/)
    return { pid: Number(f[1]), proto: f[7], name: f.slice(8).join(' ') }
  })
  const listening = sockets.filter(s => s.name.endsWith('(LISTEN)'))
  const ports = listening.map(s => /^127\.0\.0\.1:(\d+) \(LISTEN\)$/.exec(s.name)?.[1])
  expect(listening.map(s => s.pid)).toEqual([main, main])
  expect(ports.every(p => p !== undefined)).toBe(true)
  for (const s of sockets) {
    expect(s, 'TCP on loopback only').toMatchObject({ pid: main, proto: 'TCP' })
    // Accepted connections only (local port = a listener): nothing the app opened itself.
    if (!s.name.endsWith('(LISTEN)')) expect(ports, s.name).toContain(/^127\.0\.0\.1:(\d+)->127\.0\.0\.1:\d+ \(ESTABLISHED\)$/.exec(s.name)?.[1])
  }
})
