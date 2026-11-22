// Light and dark snapshots of the main window's states and of both sheets (docs/electron-app.md §10.2; SelfTest.swift
// both()), for a person to look at in .tmp-dist/snapshots: never compared with goldens, since fonts and rendering
// differ between Macs. Transitions and animations are turned off first (a user stylesheet), as SelfTest did; the
// theme is switched with nativeTheme.themeSource, so the hidden window never changes how the Mac looks.
import { expect, SHEET_URL, START_URL, test } from '../fixtures/app.js'
import type { Harness } from '../fixtures/app.js'
import { call, inPage, onProd, rendered, setMode, snapshot, staticPage } from '../fixtures/ui.js'

async function sheetSnapshot(h: Harness, name: string, ready: string): Promise<void> {
  const sheet = await h.sheet()
  await expect(sheet.getByTestId(ready)).toBeVisible()
  await staticPage(h, SHEET_URL)
  await snapshot(h, sheet, name)
  await sheet.getByTestId('sheet-cancel').click()
  await expect.poll(() => sheet.isClosed()).toBe(true)
}

test('the vault: project, reveal, menus, forms, dialogs, sessions, a notice, compact, locked, the passphrase sheet', async ({ harness }) => {
  const h = await harness()
  const page = h.page
  await rendered(page)
  await staticPage(h, START_URL)
  await snapshot(h, page, 'window-project')

  await onProd(h)
  await page.locator('[data-reveal=PSQL_URL]').click()
  await expect(page.locator('[data-revealed-value=PSQL_URL]')).toBeVisible()
  await snapshot(h, page, 'window-inline-reveal')
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-revealed-value]')).toHaveCount(0)

  await page.locator('[data-more=PSQL_URL]').focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('[role=menu]')).toBeVisible()
  await snapshot(h, page, 'window-entry-menu')
  await page.keyboard.press('Escape')
  await expect(page.locator('[role=menu]')).toHaveCount(0)

  await page.getByTestId('add-secret').click()
  await page.getByTestId('add-name').fill('DATABASE_URL')
  await page.getByTestId('add-value').fill('typed draft value')
  await snapshot(h, page, 'window-add-secret')
  await page.locator('[role=dialog] [aria-label="Show value"]').click()
  await expect(page.getByTestId('add-value')).toHaveAttribute('type', 'text')
  await snapshot(h, page, 'window-add-secret-revealed')
  await page.getByTestId('add-cancel').click()
  await expect(page.locator('[role=dialog]')).toHaveCount(0)

  await page.getByTestId('project-settings').click()
  await expect(page.locator('[data-slot=dialog-content]')).toBeVisible()
  await snapshot(h, page, 'window-settings')
  await page.getByTestId('settings-default').focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('[role=listbox]')).toBeVisible()
  await snapshot(h, page, 'window-environment-select')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.locator('[role=dialog]')).toHaveCount(0)

  await page.getByTestId('add-env').click()
  await page.getByTestId('new-env-input').fill('review')
  await snapshot(h, page, 'window-add-environment')
  await page.keyboard.press('Escape')
  await expect(page.locator('[role=dialog]')).toHaveCount(0)

  await page.getByTestId('new-project').click()
  await expect(page.getByTestId('new-project-form')).toBeVisible()
  await snapshot(h, page, 'window-new-project')
  await page.keyboard.press('Escape')
  await expect(page.locator('[role=dialog]')).toHaveCount(0)

  await h.socket({ v: 1, type: 'show', selection: { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } }, agentCommand: ['/usr/bin/true'] })
  await expect(page.getByTestId('draft-entry')).toBeVisible()
  await snapshot(h, page, 'window-create-project')

  await page.getByTestId('sessions-entry').click()
  await expect(page.locator('[data-token]')).toHaveCount(1)
  await snapshot(h, page, 'window-sessions')

  await page.locator('.side [data-project=api]').click()
  await rendered(page)
  setMode(h, 'auth-timeout')
  await page.locator('[data-copy=PSQL_URL]').click()
  await expect(page.getByTestId('notice')).toBeVisible()
  await snapshot(h, page, 'window-notice')
  setMode(h, 'normal')

  await h.app.evaluate(({ BrowserWindow }) => { const w = BrowserWindow.getAllWindows()[0]!; const [mw, mh] = w.getMinimumSize() as [number, number]; w.setContentSize(mw, mh) })
  await page.waitForFunction(() => innerWidth === 760 && innerHeight === 460)
  await snapshot(h, page, 'window-project-compact')
  await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setContentSize(980, 640))
  await page.waitForFunction(() => innerWidth === 980)

  expect(await call(h, { call: 'request', body: { type: 'lock' } })).toMatchObject({ ok: true })
  await expect(page.getByTestId('window-locked')).toBeVisible()
  await snapshot(h, page, 'window-locked')
  await page.getByTestId('window-unlock').click()
  await sheetSnapshot(h, 'sheet-passphrase', 'sheet-passphrase')
  await expect(page.getByTestId('window-locked')).toBeVisible()
})

test('no vault: the setup screen and the setup sheet; an empty vault', async ({ harness }) => {
  const h = await harness({ fakeMode: 'novault' })
  await expect(h.page.getByTestId('setup')).toBeVisible()
  await staticPage(h, START_URL)
  await snapshot(h, h.page, 'window-setup')
  await h.page.getByTestId('setup-start').click()
  await sheetSnapshot(h, 'sheet-setup', 'sheet-new-passphrase')

  setMode(h, 'empty')
  await inPage(h, 'setTimeout(() => location.reload(), 0); return true')
  await expect(h.page.getByTestId('empty-vault')).toBeVisible()
  await staticPage(h, START_URL)
  await snapshot(h, h.page, 'window-empty')
})
