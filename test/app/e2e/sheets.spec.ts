// The passphrase and setup sheets (sheets.ts, preload/sheet.ts, src/app/sheets/) and the test-build dialogs, driven
// through the test hooks' presenter: each sheet is a hidden modal child window whose page Playwright fills in.
import { expect, SHEET_URL, test } from '../fixtures/app.js'
import type { Harness } from '../fixtures/app.js'

type Ask = {
  title: string; lines: string[]; canGrant: boolean; grantLabel: string; untilLock: boolean; maxMinutes: number
  attemptsLeft: number; wrong: boolean
}

const ASK: Ask = {
  title: 'Change PSQL_URL in api [prod]', lines: ['Requested by an AI agent: claude. This approval covers this request only.'],
  canGrant: true, grantLabel: 'Remember for api [prod] (writes):', untilLock: true, maxMinutes: 720, attemptsLeft: 3, wrong: false,
}

interface Hooks {
  presenter: { askPassphrase(a: Ask): Promise<unknown>; askNewPassphrase(): Promise<unknown>; chooseFolder(): Promise<unknown>; chooseImportFile(d: string | null): Promise<unknown> }
  folder: string | null
  importFile: string | null
  dialogs: unknown[]
}

/** Starts askPassphrase in the main process; resolves with its answer when the sheet closes. */
function askPassphrase(h: Harness, ask: Ask): Promise<unknown> {
  return h.app.evaluate((_e, a) => (globalThis as unknown as { __lsTest: Hooks }).__lsTest.presenter.askPassphrase(a), ask)
}

function askSetup(h: Harness): Promise<unknown> {
  return h.app.evaluate(() => (globalThis as unknown as { __lsTest: Hooks }).__lsTest.presenter.askNewPassphrase())
}

async function windowCount(h: Harness): Promise<number> {
  return h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)
}

test('the passphrase sheet: content, a preset grant, then it is gone', async ({ harness }) => {
  const h = await harness()
  const answer = askPassphrase(h, ASK)
  const sheet = await h.sheet()
  await expect(sheet.getByTestId('sheet-passphrase')).toBeVisible()
  expect(sheet.url()).toBe(SHEET_URL)
  const state = await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(w => ({ visible: w.isVisible(), modal: w.isModal(), parent: w.getParentWindow() !== null })))
  expect(state).toEqual(expect.arrayContaining([{ visible: false, modal: true, parent: true }]))
  await expect(sheet.getByText('Approve with your passphrase')).toBeVisible()
  await expect(sheet.getByTestId('sheet-subtitle')).toHaveText(ASK.title)
  await expect(sheet.getByTestId('sheet-line')).toHaveText(ASK.lines)
  expect(await sheet.getByTestId('sheet-grant').locator('option').allTextContents())
    .toEqual(['Once', '15 minutes', '1 hour', '4 hours', 'Until the screen locks', 'Custom…'])
  expect(await sheet.getByTestId('sheet-passphrase').getAttribute('type')).toBe('password')
  const globals = await sheet.evaluate(() => ({
    keys: Object.keys((window as unknown as { sheetHost: object }).sheetHost).sort(),
    require: typeof (window as unknown as { require?: unknown }).require,
    process: typeof (globalThis as unknown as { process?: unknown }).process,
    secretsHost: typeof (window as unknown as { secretsHost?: unknown }).secretsHost,
  }))
  expect(globals).toEqual({ keys: ['ask', 'cancel', 'submit'], require: 'undefined', process: 'undefined', secretsHost: 'undefined' })
  await sheet.getByTestId('sheet-passphrase').fill('correct horse battery staple (test)')
  await sheet.getByTestId('sheet-grant').selectOption('1 hour')
  await sheet.getByTestId('sheet-approve').click()
  expect(await answer).toEqual({ passphrase: 'correct horse battery staple (test)', grant: { type: 'minutes', minutes: 60 } })
  await expect.poll(() => windowCount(h)).toBe(1)
  await h.waitForEvent('sheet_done', { kind: 'passphrase', answered: true })
  const events = JSON.stringify(await h.events())
  expect(events).not.toContain('correct horse')
})

test('the passphrase sheet: empty input, Custom… bounds, Once, and the retry message', async ({ harness }) => {
  const h = await harness()
  const answer = askPassphrase(h, { ...ASK, wrong: true, attemptsLeft: 2, maxMinutes: 120, untilLock: false })
  const sheet = await h.sheet()
  await expect(sheet.getByTestId('sheet-problem')).toHaveText('Wrong passphrase. 2 attempts left.')
  expect(await sheet.getByTestId('sheet-grant').locator('option').allTextContents()).toEqual(['Once', '15 minutes', '1 hour', 'Custom…'])
  await sheet.getByTestId('sheet-approve').click()
  await expect(sheet.getByTestId('sheet-problem')).toHaveText('Enter the passphrase.')
  await sheet.getByTestId('sheet-passphrase').fill('pass phrase')
  await sheet.getByTestId('sheet-grant').selectOption('Custom…')
  await sheet.getByTestId('sheet-custom-amount').fill('3')
  await sheet.getByTestId('sheet-custom-unit').selectOption('hours')
  await sheet.getByTestId('sheet-approve').click()
  await expect(sheet.getByTestId('sheet-problem')).toHaveText('Enter 1 to 120 minutes (at most 2 hours).')
  await sheet.getByTestId('sheet-custom-amount').fill(' 90 ')
  await sheet.getByTestId('sheet-custom-unit').selectOption('minutes')
  // The sheet closes while Playwright still waits on the key press.
  await sheet.getByTestId('sheet-passphrase').press('Enter').catch(() => undefined)
  expect(await answer).toEqual({ passphrase: 'pass phrase', grant: { type: 'minutes', minutes: 90 } })

  const once = askPassphrase(h, { ...ASK, canGrant: false })
  const second = await h.sheet()
  await expect(second.getByTestId('sheet-grant')).toHaveCount(0)
  await second.getByTestId('sheet-passphrase').fill('é')
  await second.getByTestId('sheet-approve').click()
  expect(await once).toEqual({ passphrase: 'é', grant: null })
})

test('Escape, Cancel and a second ask while one is open are cancels', async ({ harness }) => {
  const h = await harness()
  const first = askPassphrase(h, ASK)
  const sheet = await h.sheet()
  await expect(sheet.getByTestId('sheet-passphrase')).toBeVisible()
  expect(await askPassphrase(h, ASK)).toBeNull()
  await h.waitForEvent('sheet_refused', { kind: 'passphrase', why: 'busy' })
  await sheet.getByTestId('sheet-passphrase').fill('typed then cancelled')
  await sheet.keyboard.press('Escape').catch(() => undefined)
  expect(await first).toBeNull()

  const setup = askSetup(h)
  const s2 = await h.sheet()
  await s2.getByTestId('sheet-cancel').click()
  expect(await setup).toBeNull()
  await expect.poll(() => windowCount(h)).toBe(1)
})

test('the setup sheet: length and confirmation rules', async ({ harness }) => {
  const h = await harness()
  const answer = askSetup(h)
  const sheet = await h.sheet()
  await expect(sheet.getByText('Create your vault')).toBeVisible()
  await sheet.getByTestId('sheet-new-passphrase').fill('short')
  await sheet.getByTestId('sheet-repeat-passphrase').fill('short')
  await sheet.getByTestId('sheet-approve').click()
  await expect(sheet.getByTestId('sheet-problem')).toHaveText('The passphrase must be at least 8 characters.')
  await sheet.getByTestId('sheet-new-passphrase').fill('long enough passphrase')
  await sheet.getByTestId('sheet-repeat-passphrase').fill('long enough passphrasf')
  await sheet.getByTestId('sheet-approve').click()
  await expect(sheet.getByTestId('sheet-problem')).toHaveText('The two passphrases do not match.')
  await expect(sheet.getByTestId('sheet-repeat-passphrase')).toHaveValue('')
  await sheet.getByTestId('sheet-repeat-passphrase').fill('long enough passphrase')
  await sheet.getByTestId('sheet-approve').click()
  expect(await answer).toBe('long enough passphrase')
})

test('a sheet that crashes or is closed is a cancel', async ({ harness }) => {
  const h = await harness()
  const crashed = askPassphrase(h, ASK)
  await expect((await h.sheet()).getByTestId('sheet-passphrase')).toBeVisible()
  await h.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'lsw://app/sheet.html')?.webContents.forcefullyCrashRenderer() })
  expect(await crashed).toBeNull()
  await expect.poll(() => windowCount(h)).toBe(1)
  const closed = askSetup(h)
  await expect((await h.sheet()).getByTestId('sheet-new-passphrase')).toBeVisible()
  await h.app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows().find(w => w.webContents.getURL() === 'lsw://app/sheet.html')?.close() })
  expect(await closed).toBeNull()
})

test('test builds answer the folder and file dialogs from the hooks, never a dialog', async ({ harness }) => {
  const h = await harness()
  const r = await h.app.evaluate(async () => {
    const t = (globalThis as unknown as { __lsTest: Hooks }).__lsTest
    const none = await t.presenter.chooseFolder()
    t.folder = '/tmp'
    const folder = await t.presenter.chooseFolder()
    t.importFile = 'relative/.env'
    const relative = await t.presenter.chooseImportFile('/tmp')
    t.importFile = '/tmp/x.env'
    const file = await t.presenter.chooseImportFile(null)
    return { none, folder, relative, file, dialogs: t.dialogs }
  })
  expect(r).toEqual({
    none: null, folder: '/tmp', relative: null, file: '/tmp/x.env',
    dialogs: [{ kind: 'folder', directory: null }, { kind: 'folder', directory: null }, { kind: 'import_file', directory: '/tmp' }, { kind: 'import_file', directory: null }],
  })
})
