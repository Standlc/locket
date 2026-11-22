// The React UI in the real renderer under the real CSP (SelfTest.swift react.render, load.scheme,
// load.csp-enforced, load.navigation-restricted, react.secret-value-is-copy-action, react.shadcn-overlays): what the
// page renders from the fake agent, what the page itself can load, open and ask, and the shadcn overlays.
import fs from 'node:fs'
import path from 'node:path'
import { expect, ROOT, START_URL, test } from '../fixtures/app.js'
import { inPage, onProd, rendered } from '../fixtures/ui.js'

const REACT = (JSON.parse(fs.readFileSync(path.join(ROOT, 'node_modules', 'react-dom', 'package.json'), 'utf8')) as { version: string }).version

test('the page renders the vault from the agent', async ({ harness }) => {
  const h = await harness()
  await rendered(h.page)
  const page = await h.page.evaluate(() => ({
    react: document.body.dataset['react'] ?? null,
    projects: [...document.querySelectorAll<HTMLElement>('.side [data-project]')].map(b => b.dataset['project']),
    sessions: document.querySelector('[data-testid=sessions-entry] .project-name')?.textContent ?? null,
    sessionCount: document.querySelector('[data-testid=sessions-entry] .project-count')?.textContent ?? null,
    entries: [...document.querySelectorAll<HTMLElement>('[data-entry]')].map(e => e.dataset['entry']).sort(),
  }))
  expect(page).toEqual({ react: REACT, projects: ['api', 'billing', 'global', 'web-console'], sessions: 'Sessions', sessionCount: '2', entries: ['DEBUG_PIN', 'PSQL_URL'] })
  expect(await h.page.evaluate(() => ({ href: location.href, origin: location.origin, secure: window.isSecureContext })))
    .toEqual({ href: START_URL, origin: 'lsw://app', secure: true })
})

// Frames: any subframe ends the page before the CSP's frame-src is even consulted (hardening.spec.ts).
test('the CSP blocks remote images and scripts, and injected styles', async ({ harness }) => {
  const h = await harness()
  await rendered(h.page)
  const r = await inPage<Record<string, unknown>>(h, `
    const violations = []
    // Resolves once a violation of directive d was reported (bounded: the check then fails on the list).
    const seen = d => Promise.race([new Promise(resolve => {
      const check = () => { if (violations.includes(d)) resolve(true) }
      document.addEventListener('securitypolicyviolation', check)
      check()
    }), new Promise(resolve => setTimeout(resolve, 3000))])
    document.addEventListener('securitypolicyviolation', e => violations.push(e.effectiveDirective), true)
    const image = await new Promise(r => { const i = new Image(); i.onerror = () => r('error'); i.onload = () => r('load'); i.src = 'https://example.invalid/i.png' })
    const script = await new Promise(r => {
      const s = document.createElement('script'); s.src = 'https://example.invalid/x.js'
      s.onerror = () => r('error'); s.onload = () => r('load'); document.head.append(s)
    })
    const style = document.createElement('style'); style.textContent = 'body { --injected: 1 }'; document.head.append(style)
    await seen('style-src-elem')
    const styleApplied = getComputedStyle(document.body).getPropertyValue('--injected').trim() === '1'
    style.remove()
    return { image, script, styleApplied, violations }
  `)
  expect(r).toMatchObject({ image: 'error', script: 'error', styleApplied: false })
  expect(r['violations']).toEqual(expect.arrayContaining(['img-src', 'script-src-elem', 'style-src-elem']))
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('a target=_blank link opens nothing, and the page cannot show a dialog', async ({ harness }) => {
  const h = await harness()
  await rendered(h.page)
  const r = await inPage<Record<string, unknown>>(h, `
    const a = document.createElement('a'); a.href = 'https://example.invalid/link'; a.target = '_blank'
    document.body.append(a); a.click(); a.remove()
    const started = performance.now()
    const alerted = alert('x')
    const confirmed = confirm('y')
    let prompted
    try { prompted = 'returned ' + String(prompt('z')) } catch (e) { prompted = 'threw' }
    return { alerted: alerted === undefined, confirmed, prompted, ms: performance.now() - started, href: location.href }
  `)
  // Electron's prompt() throws where 0.4's WKWebView returned nil.
  expect(r).toMatchObject({ alerted: true, confirmed: false, prompted: 'threw', href: START_URL })
  expect(r['ms']).toBeLessThan(1_000)
  expect(await h.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
  expect(h.app.windows().filter(p => !p.isClosed())).toHaveLength(1)
})

test('a secret value is a masked copy button', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  const buttons = await page.evaluate(() => {
    const all = [...document.querySelectorAll<HTMLElement>('[data-entry] [data-copy]')]
    return {
      count: all.length,
      actionable: all.every(b => b.tagName === 'BUTTON' && b.getAttribute('aria-label') === `Copy ${b.dataset['copy']}`),
      resting: all.every(b => {
        const mask = b.querySelector('.entry-copy-mask')
        const icon = b.querySelector('.entry-copy-icon')
        return mask?.textContent === '••••••••' && !!icon?.querySelector('.lucide-copy') && !b.querySelector('.entry-copy-label')
          && mask.getAttribute('aria-hidden') === 'true' && Number(getComputedStyle(mask).opacity) > 0 && Number(getComputedStyle(icon).opacity) === 0
      }),
    }
  })
  expect(buttons).toEqual({ count: 3, actionable: true, resting: true })
})

test('the entry menu and the environment select open under the CSP and fit', async ({ harness }) => {
  const h = await harness()
  const page = await onProd(h)
  await inPage(h, `window.__overlayCsp = []; document.addEventListener('securitypolicyviolation', e => window.__overlayCsp.push(e.effectiveDirective)); return true`)
  await page.locator('[data-more=PSQL_URL]').focus()
  await page.keyboard.press('ArrowDown')
  const menu = page.locator('[role=menu]')
  await expect(menu).toBeVisible()
  await menu.evaluate(el => Promise.all(el.getAnimations({ subtree: true }).map(a => a.finished)))
  const layout = await menu.evaluate(el => {
    const r = el.getBoundingClientRect()
    return { width: r.width, height: r.height, inside: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      items: [...el.querySelectorAll('[role=menuitem]')].map(e => e.textContent) }
  })
  expect(layout.width).toBeLessThanOrEqual(220)
  expect(layout.height).toBeLessThanOrEqual(170)
  expect(layout.inside).toBe(true)
  expect(layout.items).toContain('Edit')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)

  await page.getByTestId('project-settings').click()
  await expect(page.locator('[data-slot=dialog-content]')).toBeVisible()
  await page.getByTestId('settings-default').focus()
  await page.keyboard.press('ArrowDown')
  await expect(page.locator('[role=listbox]')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('[role=listbox]')).toHaveCount(0)
  expect(await inPage(h, 'return window.__overlayCsp')).toEqual([])
})
