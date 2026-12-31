// @vitest-environment jsdom
/**
 * The run window's form (src/app/sheets/run.tsx, rendered to static markup): the parts Approve run waits for
 * (sheets/review.ts) are marked as regions in page order, each holding what it is named after. jsdom only provides the
 * page's globals and parses the markup: it lays nothing out (consent-layout.test.ts does).
 */
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { RunForm } from '../../src/app/sheets/run.js'
import type { RunPresentation } from '../../src/app/sheets/run-model.js'

const model: RunPresentation = {
  title: 'Allow npm to use 2 secrets?', project: 'api', env: 'prod', command: 'npm test', cwd: '~/me/api',
  chain: 'claude (4242) ← zsh (100)', unverified: 'The requester could not be verified.',
  agent: 'Requested by an AI agent (claude).', detail: 'A detail.', names: ['PSQL_URL', 'STRIPE_KEY'], missing: ['OTHER_KEY'],
}

function rendered(m: RunPresentation): HTMLFormElement {
  const host = { ask: () => Promise.resolve(m), submit: () => undefined, cancel: () => undefined }
  const holder = document.createElement('div')
  holder.innerHTML = renderToStaticMarkup(createElement(RunForm, { model: m, host }))
  const form = holder.querySelector('form')
  if (form === null) throw new Error('no form')
  return form
}

const regions = (form: HTMLFormElement): (string | undefined)[][] =>
  Array.from(form.querySelectorAll<HTMLElement>('[data-review]'), el => [el.dataset['review'], el.textContent ?? undefined])

describe('the run form', () => {
  it('marks every part Approve run waits for, in page order, each holding its text', () => {
    expect(regions(rendered(model))).toEqual([
      ['title', 'Allow npm to use 2 secrets?'],
      ['requesting processes', 'Requesting processes claude (4242) ← zsh (100)'],
      ['working directory', 'Working directory ~/me/api'],
      ['command', 'npm test'],
      ['project and environment', 'Requested secrets from api (prod)'],
      ['warning', 'The requester could not be verified.Requested by an AI agent (claude).'],
    ])
  })

  it('every region lies before the footer and outside it, so scrolling can bring all of it into view', () => {
    const form = rendered(model)
    const footer = form.querySelector('.consent-footer')
    expect(footer).not.toBeNull()
    for (const region of form.querySelectorAll('[data-review]')) {
      expect(footer?.contains(region)).toBe(false)
      expect(region.compareDocumentPosition(footer as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('marks only what the request has, and names the project or the environment alone when there is one', () => {
    const { title, names, missing } = model
    const marked = (m: Partial<RunPresentation>): (string | undefined)[] => regions(rendered({ title, names, missing, ...m })).map(r => r[0])
    expect(marked({})).toEqual(['title'])
    expect(marked({ project: 'api' })).toEqual(['title', 'project'])
    expect(marked({ env: 'prod' })).toEqual(['title', 'environment'])
    expect(marked({ unverified: 'Not verified.' })).toEqual(['title', 'warning'])
    expect(marked({ agent: 'An AI agent.' })).toEqual(['title', 'warning'])
  })

  it('Approve run starts disabled and unfocused, with no line asking to scroll: nothing has been measured yet', () => {
    const form = rendered(model)
    const approve = form.querySelector<HTMLButtonElement>('button[type="submit"]')
    expect(approve?.textContent).toBe('Approve run')
    expect(approve?.disabled).toBe(true)
    expect(approve?.hasAttribute('autofocus')).toBe(false)
    expect(form.querySelector<HTMLElement>('[data-cue="window"]')?.dataset['shown']).toBeUndefined()
  })
})
