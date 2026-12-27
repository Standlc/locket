// @vitest-environment jsdom
/**
 * The token window's form (src/app/sheets/token.tsx, rendered to static markup): the parts Allow waits for
 * (sheets/review.ts) are marked as regions in page order, and the duration's region holds the custom row when it shows.
 * jsdom only provides the page's globals and parses the markup: it lays nothing out.
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { TokenForm } from '../../src/app/sheets/token.js'
import type { TokenPresentation } from '../../src/app/sheets/token-model.js'

const model: TokenPresentation = {
  title: 'claude (4242) asks for a token', chain: 'claude (4242) ← zsh (100)', bound: 'Bound to zsh', project: 'api',
  env: 'prod', footer: 'The token lets processes in this session run with these secrets.', names: ['PSQL_URL', 'STRIPE_KEY'],
  duration: 'custom', amount: '30', unit: 'days',
}

function rendered(m: TokenPresentation): HTMLFormElement {
  const host = { ask: () => Promise.resolve(m), submit: () => undefined, cancel: () => undefined }
  const holder = document.createElement('div')
  holder.innerHTML = renderToStaticMarkup(createElement(TokenForm, { model: m, host }))
  const form = holder.querySelector('form')
  if (form === null) throw new Error('no form')
  return form
}

const regions = (form: HTMLFormElement): string[] =>
  Array.from(form.querySelectorAll<HTMLElement>('[data-review]'), el => el.dataset['review'] ?? '')

describe('the token form', () => {
  it('marks the title, the count of secrets and the duration, in page order, all before the footer and outside it', () => {
    const form = rendered(model)
    expect(regions(form)).toEqual(['title', 'count of secrets', 'duration'])
    const footer = form.querySelector('.consent-footer')
    for (const region of form.querySelectorAll('[data-review]')) {
      expect(footer?.contains(region)).toBe(false)
      expect(region.compareDocumentPosition(footer as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('the title region holds the project and the environment', () => {
    const title = rendered({ ...model, noAgent: 'No AI agent was detected.' }).querySelector('[data-review="title"]')
    expect(title?.querySelector('h1')?.textContent).toBe('claude (4242) asks for a token')
    expect(title?.querySelector('strong')?.textContent).toBe('api')
    expect(title?.querySelector('[data-slot="badge"]')?.textContent).toBe('Environment prod')
    expect(title?.textContent).toContain('No AI agent was detected.')
  })

  it('the duration region holds the requested duration and, for a custom one, its amount and unit', () => {
    const duration = rendered(model).querySelector<HTMLElement>('[data-review="duration"]')
    expect(duration?.querySelector<HTMLSelectElement>('#panel-duration')?.value).toBe('custom')
    expect(duration?.querySelector<HTMLInputElement>('[aria-label="Custom duration"]')?.value).toBe('30')
    expect(duration?.querySelector<HTMLSelectElement>('[aria-label="Duration unit"]')?.value).toBe('days')
    expect(duration?.textContent).toContain('Up to 30 days')
    const preset = rendered({ ...model, duration: 'minutes:60', amount: '1', unit: 'hours' }).querySelector<HTMLElement>('[data-review="duration"]')
    expect(preset?.querySelector<HTMLSelectElement>('#panel-duration')?.value).toBe('minutes:60')
    expect(preset?.querySelector('[aria-label="Custom duration"]')).toBeNull()
  })

  it('Allow starts disabled and unfocused: nothing has been measured on screen yet', () => {
    const allow = rendered(model).querySelector<HTMLButtonElement>('button[type="submit"]')
    expect(allow?.textContent).toBe('Allow')
    expect(allow?.disabled).toBe(true)
    expect(allow?.hasAttribute('autofocus')).toBe(false)
  })
})
