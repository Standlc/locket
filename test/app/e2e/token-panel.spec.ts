import { expect, test } from '../fixtures/app.js'
import type { Harness } from '../fixtures/app.js'
import type { TokenPresentation } from '../../../src/app/sheets/token-model.js'
import type { TestHooks } from '../../../src/app/main/test-hooks.js'

const model: TokenPresentation = {
  title: 'claude (42) asks for a token', chain: 'secrets ← claude (42)', bound: 'Bound to claude (42)',
  place: 'api [dev]', footer: 'Access for this session', names: ['TEST_ONE', 'TEST_TWO'],
  duration: 'minutes:15', amount: '15', unit: 'minutes',
}

async function open(h: Harness) {
  const opened = h.app.waitForEvent('window')
  const result = h.app.evaluate((_e, data) =>
    (globalThis as unknown as { __lsTest: TestHooks }).__lsTest.tokenPanel!(data), model)
  const panel = await opened
  await expect(panel.getByRole('heading')).toHaveText(model.title)
  return { panel, result }
}

test('a request offers its original scope, allows narrowing it, and validates a custom duration', async ({ harness }) => {
  const h = await harness()
  const { panel, result } = await open(h)
  expect(panel.url()).toBe('lsw://app/token.html')
  expect(await panel.evaluate(() => Object.keys(window.tokenPanel!).sort())).toEqual(['ask', 'cancel', 'submit'])
  await expect(panel.getByLabel('TEST_ONE')).toBeChecked()
  const duration = panel.getByLabel('Duration', { exact: true })
  await expect(duration).toHaveValue('minutes:15')
  // Playwright clicks are real input. Wait out the same accidental-input guard as the live window.
  await panel.waitForTimeout(400)
  await panel.getByLabel('TEST_ONE').uncheck()
  await panel.getByLabel('TEST_TWO').uncheck()
  const allow = panel.getByRole('button', { name: 'Allow' })
  await expect(allow).toBeDisabled()
  await panel.getByLabel('TEST_TWO').check()
  await duration.selectOption('custom')
  await panel.getByLabel('Duration unit').selectOption('days')
  await panel.getByLabel('Custom duration').fill('31')
  await expect(allow).toBeDisabled()
  await panel.getByLabel('Custom duration').fill('3')
  await allow.click()
  expect(await result).toEqual({ selected: [1], duration: 'custom', amount: '3', unit: 'days' })
})

test('closing the request window denies it', async ({ harness }) => {
  const h = await harness()
  const { result } = await open(h)
  await h.app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'lsw://app/token.html')!.close())
  expect(await result).toBeNull()
})
