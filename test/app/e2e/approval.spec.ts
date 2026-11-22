// One approval-needing request at a time, with the page blocked while it waits (docs/electron-app.md §7.1 item 6,
// §7.4; SelfTest.swift approval.read-focus-guard-one-at-a-time, approval.no-yield-for-reads, SelfTest+Reveal
// reveal.lock-discards-pending-value). The fake agent's `held-read` mode keeps a `get` open until the check
// releases it. Clicks are raw mouse events at a control's position (no actionability wait), as a user's would be.
import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/app.js'
import { API, call, eventCount, FAKE_VALUE, logged, mainPage, NEW_VALUE, onProd, release, rendered, setMode } from '../fixtures/ui.js'

const reveal = { call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' }

/** Clicks where the Add secret button is, then lets the page render: true when the add form opened. */
async function clickAddSecret(page: Page): Promise<boolean> {
  const box = await page.getByTestId('add-secret').boundingBox()
  if (box === null) throw new Error('no add-secret button')
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  return (await page.getByTestId('add-form').count()) > 0
}

test('one approval at a time: the overlay takes the clicks, a second reveal and a save are refused', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  setMode(h, 'held-read')
  const yields = await eventCount(h, 'yield_activation')
  const gets = logged(h, 'get').length
  const pending = call(h, reveal)
  await expect(page.getByTestId('approval')).toBeAttached()
  await expect.poll(() => logged(h, 'get').length).toBe(gets + 1)

  const second = await call(h, reveal)
  expect(second).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
  expect(JSON.stringify(second)).toContain('waiting for approval')
  const sets = logged(h, 'set').length
  const save = await call(h, { call: 'set_value', project: { id: API }, env: 'prod', name: 'BUSY_WRITE', kind: 'value', replace: false, value: NEW_VALUE })
  expect(save).toMatchObject({ ok: false })
  expect(logged(h, 'set').length).toBe(sets)
  expect(await clickAddSecret(page)).toBe(false)

  release(h)
  expect(await pending).toEqual({ ok: true, revealedValue: FAKE_VALUE, hidesInSeconds: 5 })
  await expect(page.getByTestId('approval')).toHaveCount(0)
  expect(logged(h, 'get').length).toBe(gets + 1)
  expect(await eventCount(h, 'yield_activation')).toBe(yields + 1)
  await h.waitForEvent('approval', { state: 'done', request: 'get' })
  await h.waitForEvent('activate', { called: false, reason: 'approval' })
})

test('a page reloaded during an approval is blocked again until it ends', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  setMode(h, 'held-read')
  const gets = logged(h, 'get').length
  const pending = call(h, reveal).catch(() => null)
  await expect(page.getByTestId('approval')).toBeAttached()
  await expect.poll(() => logged(h, 'get').length).toBe(gets + 1)
  await page.reload()
  const fresh = await mainPage(h)
  await rendered(fresh)
  await expect(fresh.getByTestId('approval')).toBeAttached()
  expect(await clickAddSecret(fresh)).toBe(false)
  release(h)
  await pending
  await expect(fresh.getByTestId('approval')).toHaveCount(0)
  await h.waitForEvent('approval', { state: 'done', request: 'get' })
})

test('polls and other reads never yield activation or block the page', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  const before = { yields: await eventCount(h, 'yield_activation'), approvals: await eventCount(h, 'approval') }
  for (const body of [{ type: 'status' }, { type: 'list' }, { type: 'grants_list' }, { type: 'describe_dir', dir: h.home }]) {
    expect(await call(h, { call: 'request', body }), body.type).toMatchObject({ ok: true })
  }
  expect(await call(h, { call: 'window_session', action: 'status' })).toMatchObject({ ok: true, session: { unlocked: true } })
  // The page's own refresh and its next poll in the Sessions view (status, window_session_status, list, grants_list).
  const polled = { status: logged(h, 'status').length, grants: logged(h, 'grants_list').length, session: logged(h, 'window_session_status').length }
  await page.getByTestId('sessions-entry').click()
  await expect.poll(() => logged(h, 'grants_list').length, { timeout: 6_000 }).toBeGreaterThanOrEqual(polled.grants + 2)
  expect(logged(h, 'status').length).toBeGreaterThanOrEqual(polled.status + 2)
  expect(logged(h, 'window_session_status').length).toBeGreaterThanOrEqual(polled.session + 2)
  expect({ yields: await eventCount(h, 'yield_activation'), approvals: await eventCount(h, 'approval') }).toEqual(before)
  await expect(page.getByTestId('approval')).toHaveCount(0)
})

test('a lock while a reveal waits on the agent discards the value', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  setMode(h, 'held-read')
  const gets = logged(h, 'get').length
  const pending = call(h, reveal)
  await expect.poll(() => logged(h, 'get').length).toBe(gets + 1)
  expect(await call(h, { call: 'request', body: { type: 'lock' } })).toMatchObject({ ok: true })
  release(h)
  expect(await pending).toEqual({ ok: false, cancelled: true })
  await expect(page.getByTestId('window-locked')).toBeVisible()
})
