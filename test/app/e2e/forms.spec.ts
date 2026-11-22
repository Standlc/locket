// The add form's password input in real Chromium (SelfTest.swift password-input.reload-clears-draft,
// password-input.utf8-limit-blocks-save): a page reload leaves no draft behind, and a value over 1 MiB of UTF-8
// (below any character cap: 349,526 × '界' is 1,048,578 bytes) blocks Save until it is shorter.
import { expect, test } from '../fixtures/app.js'
import { inPage, NEW_VALUE, onProd } from '../fixtures/ui.js'

/** Sets an input's value as typing would (React listens to `input`). */
function typeInto(selector: string, value: string): string {
  return `const el = document.querySelector(${JSON.stringify(selector)})
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${value})
    el.dispatchEvent(new Event('input', { bubbles: true }))`
}

test('a reload clears an open add form and its draft', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  await page.getByTestId('add-secret').click()
  await page.getByTestId('add-name').fill('DATABASE_URL')
  await page.getByTestId('add-value').fill(NEW_VALUE)
  await expect(page.getByTestId('add-enter-value')).toBeEnabled()
  await Promise.all([page.waitForEvent('load'), inPage(h, 'setTimeout(() => location.reload(), 0); return true')])
  await expect(page.getByTestId('project-pane')).toBeVisible()
  await expect(page.getByTestId('add-form')).toHaveCount(0)
  const left = await page.evaluate(v => document.documentElement.outerHTML.includes(v)
    || [...document.querySelectorAll('input, textarea')].some(i => (i as HTMLInputElement).value.includes(v)), NEW_VALUE)
  expect(left).toBe(false)
})

test('a value over 1 MiB of UTF-8 blocks Save', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  await page.getByTestId('add-secret').click()
  await page.getByTestId('add-name').fill('DATABASE_URL')
  const size = await inPage<{ chars: number; bytes: number }>(h, `${typeInto('[data-testid=add-value]', "'界'.repeat(349526)")}
    return { chars: el.value.length, bytes: new TextEncoder().encode(el.value).length }`)
  expect(size).toEqual({ chars: 349_526, bytes: 1_048_578 })
  await expect(page.locator('[role=dialog]')).toContainText('The value is larger than 1 MiB.')
  await expect(page.getByTestId('add-enter-value')).toBeDisabled()
  await inPage(h, `${typeInto('[data-testid=add-value]', JSON.stringify(NEW_VALUE))}; return true`)
  await expect(page.getByTestId('add-enter-value')).toBeEnabled()
  await expect(page.locator('[role=dialog]')).not.toContainText('larger than 1 MiB')
})
