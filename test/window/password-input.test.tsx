// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { useState } from 'react'
import { PasswordInput, secretValueProblem } from '../../src/window/ui/PasswordInput.js'
import { TooltipProvider } from '../../src/window/ui/components/ui/tooltip.js'
import { MAX_VALUE_BYTES } from '../../src/types.js'

afterEach(cleanup)
function Field({ disabled = false }: { disabled?: boolean }) {
  const [value, setValue] = useState('')
  return <TooltipProvider><PasswordInput aria-label="Value" disabled={disabled} value={value} onChange={event => setValue(event.target.value)} /></TooltipProvider>
}

describe('password draft input', () => {
  it('uses the shared input and preserves whitespace and Unicode through reveal toggles', () => {
    render(<Field />)
    const input = screen.getByLabelText('Value') as HTMLInputElement
    expect(input.dataset.slot).toBe('input')
    expect(input.type).toBe('password')
    expect(input.autocomplete).toBe('new-password')
    fireEvent.change(input, { target: { value: '  秘密: text  ' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    expect(input.type).toBe('text')
    expect(input.value).toBe('  秘密: text  ')
    fireEvent.click(screen.getByRole('button', { name: 'Hide value' }))
    expect(input.type).toBe('password')
    expect(input.value).toBe('  秘密: text  ')
  })

  it('remasks on app blur without losing the typed value', () => {
    render(<Field />)
    const input = screen.getByLabelText('Value') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'unsubmitted-value' } })
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    act(() => window.dispatchEvent(new Event('blur')))
    expect(input.type).toBe('password')
    expect(input.value).toBe('unsubmitted-value')
  })

  it('disables both editing and the reveal toggle while saving', () => {
    render(<Field disabled />)
    expect((screen.getByLabelText('Value') as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: 'Show value' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('validates UTF-8 bytes rather than JS character count, preserving significant whitespace', () => {
    expect(secretValueProblem('')).toBe('Enter a value')
    expect(secretValueProblem(' ')).toBeNull()
    expect(secretValueProblem('é'.repeat(MAX_VALUE_BYTES / 2))).toBeNull()
    expect(secretValueProblem('é'.repeat(MAX_VALUE_BYTES / 2 + 1))).toBe('The value is larger than 1 MiB.')
  })
})
