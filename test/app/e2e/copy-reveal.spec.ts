// Copy, reveal and their approvals end to end: page → host → fake agent → passphrase sheet → page (SelfTest.swift
// copy.agent-writes-the-pasteboard, copy_name.native-pasteboard-and-checkmark, SelfTest+Cancellation, SelfTest+Reveal
// and SelfTest+Edit's reveal checks; docs/electron-app.md §10.2 needs_unlock through the passphrase sheet).
//
// The general pasteboard is only ever read: the agent writes it for a value copy (the fake does not), and a test
// build answers copy_name into __lsTest.clipboard. The copy_name check refuses to click unless that hook exists.
import { expect, test } from '../fixtures/app.js'
import { API, approveSheet, call, cancelSheet, eventCount, FAKE_VALUE, leaks, logged, onProd, PASSPHRASE, pasteboardDigest, setMode } from '../fixtures/ui.js'

const ref = (call: string, name: string): Record<string, unknown> => ({ call, projectId: API, env: 'prod', name })

test('copying a value sends one get for the clipboard and shows no notice', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  const pasteboard = pasteboardDigest()
  const gets = logged(h, 'get').length
  await page.locator('[data-copy=STRIPE_KEY]').click()
  await expect.poll(() => logged(h, 'get').length).toBe(gets + 1)
  await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false')
  await expect(page.locator('[data-copy=STRIPE_KEY] .lucide-check')).toBeAttached()
  await expect(page.getByTestId('notice')).toHaveCount(0)
  expect(logged(h, 'get').at(-1)).toMatchObject({ project: { id: API }, env: 'prod', name: 'STRIPE_KEY', purpose: 'copy', deliver: 'clipboard' })
  expect(logged(h, 'get').at(-1)).not.toHaveProperty('auth')
  expect(pasteboardDigest()).toBe(pasteboard)
})

test('copying a name: the checkmark, the name alone, no agent get, the pasteboard untouched', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  // The protection first: without the test hook the click would reach Electron's clipboard.writeText.
  const hook = await h.app.evaluate(() => Array.isArray((globalThis as unknown as { __lsTest: { clipboard?: unknown } }).__lsTest.clipboard))
  expect(hook, 'a test build must answer copy_name into __lsTest.clipboard').toBe(true)
  const pasteboard = pasteboardDigest()
  const gets = logged(h, 'get').length
  const button = page.locator('[data-copy-name=PSQL_URL]')
  await button.focus()
  await expect(button.locator('.lucide-copy')).toBeAttached()
  await button.click()
  await expect(button.locator('.lucide-check')).toBeAttached()
  expect(await h.app.evaluate(() => (globalThis as unknown as { __lsTest: { clipboard: string[] } }).__lsTest.clipboard.slice())).toEqual(['PSQL_URL'])
  expect(logged(h, 'get').length).toBe(gets)
  expect(pasteboardDigest()).toBe(pasteboard)
})

test('a cancelled or timed-out copy: quiet for the cancel, a notice for the timeout', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  setMode(h, 'auth-cancelled')
  let gets = logged(h, 'get').length
  await page.locator('[data-copy=PSQL_URL]').click()
  await expect.poll(() => logged(h, 'get').length).toBe(gets + 1)
  await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByTestId('notice')).toHaveCount(0)

  setMode(h, 'auth-timeout')
  gets = logged(h, 'get').length
  await page.locator('[data-copy=PSQL_URL]').click()
  await expect(page.getByTestId('notice')).toContainText('no answer within 60 s')
  await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false')
  expect(logged(h, 'get').length).toBe(gets + 1)
})

test('a cancelled approval answers {cancelled} alone and frees the approval', async ({ harness }) => {
  const h = await harness()
  await onProd(h)
  const pasteboard = pasteboardDigest()
  setMode(h, 'auth-cancelled')
  for (const body of [{ call: 'window_session', action: 'unlock' }, ref('reveal', 'PSQL_URL'), ref('copy', 'PSQL_URL'), ref('reveal_edit_value', 'PSQL_URL')]) {
    expect(await call(h, body), String(body.call)).toEqual({ ok: false, cancelled: true })
  }
  expect(await eventCount(h, 'approval', { state: 'waiting' })).toBe(4)
  expect(await eventCount(h, 'approval', { state: 'done' })).toBe(4)
  expect(await eventCount(h, 'sheet')).toBe(0)
  await expect(h.page.getByTestId('approval')).toHaveCount(0)
  expect(pasteboardDigest()).toBe(pasteboard)

  // Cancelled after the passphrase was given: still the quiet cancel.
  setMode(h, 'auth-cancelled-retry')
  const retry = call(h, { call: 'window_session', action: 'unlock' })
  const asked = await approveSheet(h)
  expect(asked).toMatchObject({ title: 'Unlock Load Secrets', canGrant: false })
  expect(await retry).toEqual({ ok: false, cancelled: true })
  expect(logged(h, 'window_session').at(-1)).toMatchObject({ auth: { passphrase: PASSPHRASE } })

  // A failed authentication stays an error.
  setMode(h, 'auth-failed')
  const failed = await call(h, ref('reveal', 'PSQL_URL'))
  expect(failed).toMatchObject({ ok: false, error: { code: 'bad_passphrase' } })
  expect(failed).not.toHaveProperty('cancelled')

  setMode(h, 'normal')
  expect(await call(h, ref('reveal', 'PSQL_URL'))).toMatchObject({ ok: true, revealedValue: FAKE_VALUE })
})

test('a reveal that needs the passphrase goes through the sheet, retries a wrong one, and shows the value inline', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  const gets = logged(h, 'get').length
  await page.locator('[data-reveal=STRIPE_KEY]').click()
  const first = await approveSheet(h, 'wrong passphrase')
  expect(first).toMatchObject({ title: 'Reveal STRIPE_KEY from api [prod]', canGrant: false })
  expect(await approveSheet(h)).toMatchObject({ title: first.title, canGrant: false })
  const value = page.locator('[data-revealed-value=STRIPE_KEY]')
  await expect(value).toHaveText(FAKE_VALUE)
  expect(await eventCount(h, 'sheet', { kind: 'passphrase' })).toBe(2)
  const sent = logged(h, 'get').slice(gets)
  expect(sent.map(g => g['auth'] ?? null)).toEqual([null, { passphrase: 'wrong passphrase' }, { passphrase: PASSPHRASE }])
  for (const g of sent) {
    expect(g).toMatchObject({ project: { id: API }, env: 'prod', name: 'STRIPE_KEY', purpose: 'reveal' })
    expect(g).not.toHaveProperty('deliver')
    expect(g).not.toHaveProperty('grant')
  }
  // Plain text the user can select, in its row; not an input.
  expect(await value.evaluate(el => {
    const selection = window.getSelection()!
    selection.selectAllChildren(el)
    const selected = selection.toString() === el.textContent
    selection.removeAllRanges()
    return selected && !el.matches('input, textarea') && !(el as HTMLElement).isContentEditable && el.closest<HTMLElement>('[data-entry]')?.dataset['entry'] === 'STRIPE_KEY'
  })).toBe(true)
  await page.locator('[data-reveal=STRIPE_KEY]').click()
  await expect(value).toHaveCount(0)
  expect(leaks(await page.content())).toEqual([])
})

test('a copy that needs the passphrase asks once and returns no plaintext', async ({ harness }) => {
  const h = await harness()
  await onProd(h)
  const pasteboard = pasteboardDigest()
  setMode(h, 'copy-passphrase')
  const gets = logged(h, 'get').length
  const pending = call(h, ref('copy', 'PSQL_URL'))
  expect(await approveSheet(h)).toMatchObject({ title: 'Copy PSQL_URL from api [prod]', canGrant: false })
  const reply = await pending
  expect(reply).toMatchObject({ ok: true, clearsInSeconds: 30, response: { type: 'copied', name: 'PSQL_URL' } })
  expect(leaks(JSON.stringify(reply))).toEqual([])
  const sent = logged(h, 'get').slice(gets)
  expect(sent).toHaveLength(2)
  for (const g of sent) expect(g).toMatchObject({ name: 'PSQL_URL', purpose: 'copy', deliver: 'clipboard' })
  expect(sent[1]).toMatchObject({ auth: { passphrase: PASSPHRASE } })
  expect(await eventCount(h, 'sheet', { kind: 'passphrase' })).toBe(1)
  expect(pasteboardDigest()).toBe(pasteboard)
})

test('editing a value needs a fresh approval every time', async ({ harness }) => {
  const h = await harness()
  await onProd(h)
  const read = ref('reveal_edit_value', 'STRIPE_KEY')
  const cancelled = call(h, read)
  await cancelSheet(h)
  expect(await cancelled).toEqual({ ok: false, cancelled: true })
  for (let i = 0; i < 2; i++) {
    const pending = call(h, read)
    expect(await approveSheet(h)).toMatchObject({ title: 'Reveal STRIPE_KEY from api [prod]', canGrant: false })
    const reply = await pending
    expect(reply).toEqual({ ok: true, editValue: FAKE_VALUE })
  }
  expect(await eventCount(h, 'sheet', { kind: 'passphrase' })).toBe(3)
  expect(logged(h, 'get').filter(g => g['name'] === 'STRIPE_KEY' && g['auth'] !== undefined)).toHaveLength(2)
})
