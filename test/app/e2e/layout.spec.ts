// Real-Chromium layout at the default and the minimum window size (SelfTest.swift react.compact-layout,
// react.consistent-controls, password-input.compact-layout, copy_name.full-name-on-one-line,
// window.drag-region-and-native-controls and its compact twin): nothing scrolls sideways, controls keep their 24 px
// height and 12 px text, names stay whole on one line, and the drag strip covers the top 24 px only.
//
// AppKit's hit testing of the strip and the traffic lights cannot run on a hidden window: the page side is checked
// here (Chromium's hit test, no page control under the strip), the native side is a manual step.
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Page } from '@playwright/test'
import { expect, test } from '../fixtures/app.js'
import type { Harness } from '../fixtures/app.js'
import { onProd } from '../fixtures/ui.js'

/** Resizes the main window to its minimum and waits for the page to follow. */
async function compact(h: Harness, page: Page): Promise<{ width: number; height: number }> {
  const [width, height] = await h.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    const [w, hh] = win.getMinimumSize() as [number, number]
    win.setContentSize(w, hh)
    return win.getContentSize() as [number, number]
  })
  await page.waitForFunction(([w, hh]) => innerWidth === w && innerHeight === hh, [width, height])
  return { width, height }
}

/** Waits for every running animation under `selector` (dialogs and menus zoom in). */
async function settled(page: Page, selector: string): Promise<void> {
  await page.locator(selector).first().evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)))
}

/** Chromium's hit test of the drag strip and the page below it, and no page control under the strip. */
function chrome(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const strip = [innerWidth / 2, 20, 40, 60, innerWidth - 20].map(x => document.elementFromPoint(x, 12))
    const below = document.elementFromPoint(innerWidth - 60, 36)
    const dragged = (el: Element | null): boolean => {
      for (let e = el; e !== null; e = e.parentElement) if (getComputedStyle(e).getPropertyValue('app-region') === 'drag') return true
      return false
    }
    const controls = [...document.querySelectorAll('button, input, select, textarea, a[href], [role=button], [role=combobox], [tabindex]')]
      .filter(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && r.top < 24 && getComputedStyle(el).getPropertyValue('app-region') !== 'no-drag' })
      .map(el => el.outerHTML.slice(0, 80))
    return {
      stripIsDragRegion: strip.every(el => el === document.documentElement),
      stripCss: getComputedStyle(document.documentElement, '::before').getPropertyValue('app-region'),
      stripHeight: getComputedStyle(document.documentElement, '::before').height,
      pageReceivesClicks: below !== null && below !== document.documentElement && document.getElementById('root')?.contains(below) === true && !dragged(below),
      controlsUnderStrip: controls,
    }
  })
}

const CHROME_OK = { stripIsDragRegion: true, stripCss: 'drag', stripHeight: '24px', pageReceivesClicks: true, controlsUnderStrip: [] }

test('the drag strip and the page below it, at the default and the minimum size', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  expect(await chrome(page)).toEqual(CHROME_OK)
  const native = await h.app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!
    return { closable: win.isClosable(), minimizable: win.isMinimizable(), maximizable: win.isMaximizable(), buttons: win.getWindowButtonPosition() }
  })
  expect(native).toEqual({ closable: true, minimizable: true, maximizable: true, buttons: null })
  expect(await compact(h, page)).toEqual({ width: 760, height: 460 })
  expect(await chrome(page)).toEqual(CHROME_OK)
})

test('at the minimum size nothing scrolls sideways, actions stay in the pane, names stay whole', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  await compact(h, page)
  const layout = await page.evaluate(() => {
    const main = document.querySelector('.main')!
    const left = main.getBoundingClientRect().left
    const actions = [...document.querySelectorAll('.entry-actions')].map(e => e.getBoundingClientRect())
    const names = [...document.querySelectorAll<HTMLElement>('.entry-name')].map(el => {
      const s = getComputedStyle(el)
      return { name: el.textContent, ellipsis: s.textOverflow === 'ellipsis', nowrap: s.whiteSpace === 'nowrap', whole: el.scrollWidth <= el.clientWidth }
    })
    return {
      noSideScroll: document.documentElement.scrollWidth <= innerWidth && main.scrollWidth <= main.clientWidth,
      actions: actions.length, actionsInside: actions.every(r => r.left >= left && r.right <= innerWidth),
      names,
    }
  })
  expect(layout).toMatchObject({ noSideScroll: true, actions: 3, actionsInside: true })
  expect(layout.names.map(n => n.name)).toEqual(['PSQL_URL', 'STRIPE_KEY', 'TLS_CERT'])
  for (const n of layout.names) expect(n).toEqual({ name: n.name, ellipsis: false, nowrap: true, whole: true })
})

test('the add form: 24 px controls with 12 px text, also in the minimum window', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  await page.getByTestId('add-secret').click()
  await expect(page.getByTestId('add-value')).toHaveAttribute('type', 'password')
  await settled(page, '[role=dialog]')
  const controls = await page.evaluate(() => [...document.querySelectorAll('[data-testid=add-form] input, [data-testid=add-form] button')].map(el => {
    const s = getComputedStyle(el)
    return { name: (el as HTMLElement).dataset['testid'] ?? el.getAttribute('aria-label'), height: Math.round(el.getBoundingClientRect().height * 2) / 2,
      font: s.fontSize, line: s.lineHeight, border: s.borderWidth, style: s.borderStyle, expected: el.matches('input, [role=combobox]') ? '0px' : '1px' }
  }))
  expect(controls.map(c => c.name)).toEqual(['add-environment', 'add-name', 'add-value', 'Show value', 'add-cancel', 'add-enter-value'])
  for (const c of controls) expect(c).toEqual({ ...c, height: 24, font: '12px', line: '16px', border: c.expected, style: 'solid' })

  await compact(h, page)
  await settled(page, '[role=dialog]')
  const fit = await page.evaluate(() => {
    const dialog = document.querySelector('[role=dialog]')!
    const box = dialog.getBoundingClientRect()
    const field = document.querySelector('[data-testid=add-value]')!.getBoundingClientRect()
    const viewport = { left: 0, top: 0, right: innerWidth, bottom: innerHeight }
    const inside = (a: { left: number; top: number; right: number; bottom: number }, b: typeof a): boolean =>
      a.left >= b.left - 1 && a.top >= b.top - 1 && a.right <= b.right + 1 && a.bottom <= b.bottom + 1
    const ids = ['add-environment', 'add-name', 'add-value', 'add-cancel', 'add-enter-value']
    return {
      fieldHeight: Math.round(field.height), radius: getComputedStyle(dialog).borderRadius,
      fits: document.documentElement.scrollWidth <= innerWidth && inside(field, box),
      hidden: ids.filter(id => { const r = document.querySelector(`[data-testid=${id}]`)!.getBoundingClientRect(); return !inside(r, box) || !inside(r, viewport) }),
    }
  })
  expect(fit).toEqual({ fieldHeight: 24, radius: '12px', fits: true, hidden: [] })
})

test('import warnings pad the inputs by 2 px and keep the trash button outside with a classic scrollbar', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  const file = path.join(h.root, 'warnings.env')
  const entries = Array.from({ length: 24 }, (_, i) => `EMPTY_${i}=`)
  await writeFile(file, [...entries, 'PSQL_URL="first\nsecond"'].join('\n'))
  await h.app.evaluate(async ({ BrowserWindow }, file) => {
    (globalThis as unknown as { __lsTest: { importFile: string } }).__lsTest.importFile = file
    await BrowserWindow.getAllWindows()[0]!.webContents.insertCSS(
      '.import-scroll { scrollbar-gutter: stable; } .import-scroll::-webkit-scrollbar { width: 15px; }',
    )
  }, file)
  await page.getByTestId('import-secrets').click()
  const warning = page.locator('.import-item-warning').last()
  await settled(page, '[role=dialog]')
  await warning.scrollIntoViewIfNeeded()
  const edges = await warning.evaluate(wrapper => {
    const row = wrapper.closest('[role=listitem]')!
    const scroll = row.closest<HTMLElement>('.import-scroll')!
    const field = document.querySelector('[data-testid=import-environment]')!.getBoundingClientRect()
    const box = wrapper.getBoundingClientRect()
    const message = wrapper.querySelector('.import-row-warning')!.getBoundingClientRect()
    const input = wrapper.querySelector('input[aria-label="Name"]')!.getBoundingClientRect()
    const value = wrapper.querySelector('textarea[aria-label="Value"]')!.getBoundingClientRect()
    const remove = row.querySelector('button[aria-label^="Remove "]')!.getBoundingClientRect()
    const y = remove.top + remove.height / 2
    return {
      scrolled: scroll.scrollTop > 0, scrollbar: scroll.offsetWidth - scroll.clientWidth,
      left: field.left - box.left, right: remove.right - field.right,
      padding: { top: message.top - box.top, right: box.right - value.right, bottom: box.bottom - value.bottom, left: input.left - box.left },
      buttonGap: remove.left - box.right, buttonOffset: remove.top - input.top,
      leftVisible: document.elementFromPoint(input.left - 0.5, y) === wrapper,
      rightVisible: document.elementFromPoint(value.right + 0.5, y) === wrapper,
    }
  })
  expect(edges).toEqual({
    scrolled: true, scrollbar: 15, left: 0, right: 0, padding: { top: 2, right: 2, bottom: 2, left: 2 },
    buttonGap: 8, buttonOffset: 0, leftVisible: true, rightVisible: true,
  })
})
