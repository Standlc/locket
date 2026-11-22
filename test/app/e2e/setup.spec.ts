// A home without a vault, and an empty vault (SelfTest.swift setup.native-passphrase-sheet, empty.vault): the setup
// screen asks for the new passphrase in the setup sheet only, the agent receives it in `setup`, and the page goes on
// to the vault; a cancelled sheet sends nothing.
import { expect, test } from '../fixtures/app.js'
import { leaks, logged, PASSPHRASE } from '../fixtures/ui.js'

test('no vault: the setup sheet creates it and the page shows the vault', async ({ harness }) => {
  const h = await harness({ fakeMode: 'novault' })
  const page = h.page
  await expect(page.getByTestId('setup')).toBeVisible()
  await page.getByTestId('setup-start').click()
  const cancelled = await h.sheet()
  await expect(cancelled.getByTestId('sheet-new-passphrase')).toBeVisible()
  await cancelled.getByTestId('sheet-cancel').click()
  await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false')
  await expect(page.getByTestId('setup')).toBeVisible()
  await expect(page.getByTestId('notice')).toHaveCount(0)
  expect(logged(h, 'setup')).toEqual([])

  await page.getByTestId('setup-start').click()
  const sheet = await h.sheet()
  await expect(sheet.getByText('Create your vault')).toBeVisible()
  await sheet.getByTestId('sheet-new-passphrase').fill(PASSPHRASE)
  await sheet.getByTestId('sheet-repeat-passphrase').fill(PASSPHRASE)
  await sheet.getByTestId('sheet-approve').click()
  await expect(page.getByTestId('project-pane')).toBeVisible()
  await expect(page.getByTestId('setup')).toHaveCount(0)
  await expect(page.getByTestId('notice')).toHaveCount(0)
  await expect(page.getByTestId('app')).toHaveAttribute('aria-busy', 'false')
  expect(logged(h, 'setup').map(r => r['passphrase'])).toEqual([PASSPHRASE])
  expect(leaks(await page.content())).toEqual([])
  expect(leaks(JSON.stringify(await h.events()))).toEqual([])
})

test('an empty vault offers a new project', async ({ harness }) => {
  const h = await harness({ fakeMode: 'empty' })
  await expect(h.page.getByTestId('empty-vault')).toBeVisible()
  await expect(h.page.getByTestId('empty-vault').getByRole('button', { name: 'New project' })).toBeVisible()
})
