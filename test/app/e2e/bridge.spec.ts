// What crosses the bridge (docs/electron-app.md §7.1 items 1 and 5, §10.2; SelfTest.swift bridge.response-filter,
// bridge.no-secret-in-page, SelfTest+Import import.directory-reply-exact-metadata): value-bearing agent responses
// are dropped, and after a full session in the real renderer the DOM, every reply, every pushed event and the app's
// log hold no stored value, token, passphrase or closed draft. The only replies that may carry a stored value are
// reveal and reveal_edit_value, in their own field.
import fs from 'node:fs'
import path from 'node:path'
import { expect, test } from '../fixtures/app.js'
import {
  API, approveSheet, BILLING, call, FAKE_VALUE, leaks, logged, mainPage, NEW_VALUE, onProd, recordBridge, recorded, rendered, setMode,
} from '../fixtures/ui.js'

test('value-bearing agent responses never reach the page', async ({ harness }) => {
  const h = await harness()
  await onProd(h)
  const replies: Record<string, unknown>[] = []
  for (const body of [
    { type: 'rename', project: { id: API }, env: 'prod', from: 'PSQL_URL', to: 'LEAK_VALUE' },
    { type: 'update_entry', project: { id: API }, env: 'prod', name: 'PSQL_URL', notes: 'LEAK_VALUE' },
    { type: 'env_update', project: { id: API }, name: 'leak', inject_as: null },
    { type: 'env_rename', project: { id: API }, from: 'leak-entries', to: 'x' },
  ]) replies.push(await call(h, { call: 'request', body }))
  setMode(h, 'leak')
  replies.push(await call(h, { call: 'request', body: { type: 'grants_list' } }))
  setMode(h, 'session-leak')
  const session = await call(h, { call: 'window_session', action: 'status' })
  const importFile = path.join(h.root, 'import.env')
  fs.writeFileSync(importFile, 'IMPORTED=1\n', { mode: 0o600 })
  fs.writeFileSync(path.join(h.home, 'fake-project-directory'), h.root, { mode: 0o600 })
  await h.app.evaluate((_e, f) => { (globalThis as unknown as { __lsTest: { importFile: string | null } }).__lsTest.importFile = f }, importFile)
  setMode(h, 'import-directory-leak')
  const picked = await call(h, { call: 'choose_import_file', projectId: BILLING })
  setMode(h, 'normal')

  for (const r of [...replies, session]) expect(r).toMatchObject({ ok: false, error: { code: 'internal' } })
  // The page's own polls may drop more window_session answers while that mode is set; then the import's
  // project_directory with a value (bridge.ts chooseImportFile logs its drop).
  const dropped = (await h.events()).filter(e => e.type === 'response_dropped').map(e => e['responseType'])
  expect(dropped.slice(0, 5)).toEqual(['value', 'project', 'run', 'project', 'grants'])
  expect(dropped.slice(5)).toContain('window_session')
  expect(dropped.slice(5).filter(t => t !== 'window_session')).toEqual(['project_directory'])
  expect(picked).toMatchObject({ ok: false, error: { code: 'internal' } })
  expect(picked).not.toHaveProperty('importFile')
  expect(leaks(JSON.stringify([replies, session, picked]))).toEqual([])
  expect(leaks(JSON.stringify(await h.events()))).toEqual([])
})

test('after a full session nothing secret is left in the page, its replies or its events', async ({ harness }) => {
  const h = await harness()
  await recordBridge(h)
  await h.page.reload()
  const page = await mainPage(h)
  await onProd({ ...h, page })

  // Reveal inline (no approval needed in the fake), then hide.
  await page.locator('[data-reveal=PSQL_URL]').click()
  await expect(page.locator('[data-revealed-value=PSQL_URL]')).toHaveText(FAKE_VALUE)
  await page.locator('[data-reveal=PSQL_URL]').click()
  await expect(page.locator('[data-revealed-value]')).toHaveCount(0)
  // Reveal through the passphrase sheet, then Escape hides it.
  await page.locator('[data-reveal=STRIPE_KEY]').click()
  await approveSheet(h)
  await expect(page.locator('[data-revealed-value=STRIPE_KEY]')).toHaveText(FAKE_VALUE)
  await page.keyboard.press('Escape')
  await expect(page.locator('[data-revealed-value]')).toHaveCount(0)
  // A value copy, a value read for editing, and a new secret typed into the page.
  await page.locator('[data-copy=TLS_CERT]').click()
  await expect.poll(() => logged(h, 'get').filter(g => g['deliver'] === 'clipboard').length).toBe(1)
  expect(await call(h, { call: 'reveal_edit_value', projectId: API, env: 'prod', name: 'PSQL_URL' })).toEqual({ ok: true, editValue: FAKE_VALUE })
  await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false')
  await page.getByTestId('add-secret').click()
  await page.getByTestId('add-name').fill('NEW_TOKEN')
  await page.getByTestId('add-value').fill(NEW_VALUE)
  await page.getByTestId('add-enter-value').click()
  await expect(page.locator('[data-entry=NEW_TOKEN]')).toBeVisible()
  await expect(page.getByTestId('add-form')).toHaveCount(0)
  expect(logged(h, 'set').at(-1)).toMatchObject({ name: 'NEW_TOKEN', value: Buffer.from(NEW_VALUE).toString('base64') })
  // A dropped response, the Sessions view and a revoke, then a lock and the Unlock through the sheet.
  expect(await call(h, { call: 'request', body: { type: 'rename', project: { id: API }, env: 'prod', from: 'PSQL_URL', to: 'LEAK_VALUE' } })).toMatchObject({ ok: false })
  await page.getByTestId('sessions-entry').click()
  await expect(page.locator('[data-token]')).toHaveCount(1)
  await page.locator('[data-token] button').click()
  await expect(page.locator('[data-token]')).toHaveCount(0)
  expect(await call(h, { call: 'request', body: { type: 'lock' } })).toMatchObject({ ok: true })
  await page.getByTestId('window-unlock').click()
  await approveSheet(h)
  await expect(page.getByTestId('sessions')).toBeVisible()
  await page.locator('.side [data-project=api]').click()
  await rendered(page)

  const dom = await page.evaluate(() => document.documentElement.outerHTML + [...document.querySelectorAll('input, textarea')].map(i => (i as HTMLInputElement).value).join('\n'))
  expect(leaks(dom)).toEqual([])
  const { replies, events } = await recorded(h)
  expect(replies.length).toBeGreaterThan(20)
  expect(events.length).toBeGreaterThan(0)
  const carried: string[] = []
  for (const { call: name, reply } of replies) {
    const rest: Record<string, unknown> = { ...reply }
    if (name === 'reveal' || name === 'reveal_edit_value') {
      for (const field of ['revealedValue', 'editValue']) {
        if (field in rest) carried.push(`${name}.${field}=${rest[field] === FAKE_VALUE ? 'value' : 'other'}`)
        delete rest[field]
      }
    }
    expect(leaks(JSON.stringify(rest)), name).toEqual([])
  }
  expect(carried.sort()).toEqual(['reveal.revealedValue=value', 'reveal.revealedValue=value', 'reveal_edit_value.editValue=value'])
  expect(leaks(JSON.stringify(events))).toEqual([])
  expect(leaks(JSON.stringify(await h.events()))).toEqual([])
})
