// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { TooltipProvider } from '../../src/window/ui/components/ui/tooltip.js'
import { ImportSecrets } from '../../src/window/ui/ImportSecrets.js'

afterEach(cleanup)

function openImport() {
  const importValues = vi.fn(async () => false)
  render(createElement(TooltipProvider, null, createElement(ImportSecrets, {
    project: {
      id: 'p1', key: 'p1', name: 'Sample', scopes: [], environments: [{ name: 'dev' }], default_env: 'dev',
      entries: [{ id: 'e1', env: 'dev', name: 'API_KEY', kind: 'value', masking: 'masked', created_at: '', updated_at: '' }],
    },
    file: { name: '.env', entries: [{ name: 'API_KEY', value: '' }, { name: 'REGION', value: 'local' }] },
    initialEnv: 'dev', busy: false, actions: { importValues }, onClose: () => {},
  })))
  return importValues
}

it('keeps overwrite and empty warnings on their respective inputs as the user edits them', () => {
  openImport()
  const row = within(screen.getAllByRole('listitem')[0]!)
  const name = row.getByLabelText('Name')
  const value = row.getByLabelText('Value')
  const conflict = 'Conflict. The secret will be overwritten'
  expect(name.getAttribute('aria-describedby')).toBe(row.getByText(conflict).id)
  expect(value.getAttribute('aria-describedby')).toBe(row.getByText('Empty secret').id)
  expect(screen.getByRole('status').textContent).toBe('1 already exists, 1 empty')

  fireEvent.change(value, { target: { value: 'example' } })
  expect(row.queryByText('Empty secret')).toBeNull()
  expect(value.hasAttribute('aria-describedby')).toBe(false)
  expect(name.getAttribute('aria-describedby')).toBe(row.getByText(conflict).id)

  fireEvent.change(name, { target: { value: 'OTHER' } })
  expect(screen.queryByRole('status')).toBeNull()
  fireEvent.change(value, { target: { value: '' } })
  expect(name.hasAttribute('aria-describedby')).toBe(false)
  expect(value.getAttribute('aria-describedby')).toBe(row.getByText('Empty secret').id)
  expect(screen.getByRole('status').textContent).toBe('1 empty')
})

it('keeps the import header and submit button outside the scrolling fields while submitting the form', () => {
  const importValues = openImport()
  const body = screen.getByRole('list', { name: 'Secrets to import' }).closest('[data-slot="dialog-body"]')!
  expect(body.contains(screen.getByRole('combobox', { name: 'Environment' }))).toBe(true)
  expect(body.contains(screen.getByRole('heading', { name: 'Import secrets' }))).toBe(false)
  const submit = screen.getByRole('button', { name: 'Import 2 secrets' })
  expect(body.contains(submit)).toBe(false)
  fireEvent.click(submit)
  expect(importValues).toHaveBeenCalledWith('p1', 'dev', [{ name: 'API_KEY', value: '' }, { name: 'REGION', value: 'local' }])
})
