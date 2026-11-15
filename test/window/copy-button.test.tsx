// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CopyButton } from '../../src/window/ui/CopyButton.js'

afterEach(cleanup)

function setup(onCopy: (name: string) => Promise<boolean | null>) {
  render(<><CopyButton aria-label="Copy name API_KEY" onCopy={() => onCopy('API_KEY')}>API_KEY</CopyButton><button>Next</button></>)
  return screen.getByRole('button', { name: 'Copy name API_KEY' })
}

describe('copy control', () => {
  it('copies the name once and changes the icon only after a successful clipboard write, without a tooltip', async () => {
    let resolve!: (copied: boolean) => void
    const onCopy = vi.fn(() => new Promise<boolean>(done => { resolve = done }))
    const trigger = setup(onCopy)
    fireEvent.pointerMove(trigger, { pointerType: 'mouse' })
    expect(trigger.querySelector('.lucide-copy')).not.toBeNull()
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.click(trigger)
    fireEvent.click(trigger)
    expect(onCopy).toHaveBeenCalledExactlyOnceWith('API_KEY')
    expect(trigger.querySelector('.lucide-check')).toBeNull()
    await act(async () => resolve(true))
    expect(trigger.querySelector('.lucide-check')).not.toBeNull()
    expect(trigger.querySelector('.lucide-copy')).toBeNull()
    expect(within(trigger).getByText('Copied').getAttribute('aria-live')).toBe('polite')
    fireEvent.pointerLeave(trigger)
    expect(trigger.querySelector('.lucide-copy')).not.toBeNull()
    expect(within(trigger).queryByText('Copied')).toBeNull()
  })

  it('supports focused activation and resets the checkmark on blur', async () => {
    const onCopy = vi.fn(async () => true)
    const trigger = setup(onCopy)
    act(() => trigger.focus())
    // Native button keyboard activation dispatches a click with detail=0.
    fireEvent.click(trigger, { detail: 0 })
    await waitFor(() => expect(trigger.querySelector('.lucide-check')).not.toBeNull())
    expect(document.activeElement).toBe(trigger)
    act(() => screen.getByRole('button', { name: 'Next' }).focus())
    expect(trigger.querySelector('.lucide-copy')).not.toBeNull()
  })

  it.each([false, new Error('Clipboard unavailable')])('keeps errors out of the row and allows retry when copying fails (%s)', async failure => {
    const onCopy = vi.fn(async () => { if (failure instanceof Error) throw failure; return failure })
    const trigger = setup(onCopy)
    await act(async () => fireEvent.click(trigger))
    expect(trigger.textContent).toBe('API_KEY')
    expect(trigger.querySelector('.lucide-copy')).not.toBeNull()
    expect(trigger.querySelector('.lucide-check')).toBeNull()
    onCopy.mockResolvedValue(true)
    fireEvent.click(trigger)
    await waitFor(() => expect(trigger.querySelector('.lucide-check')).not.toBeNull())
    expect(onCopy).toHaveBeenCalledTimes(2)
    expect(within(trigger).queryByText('Couldn’t copy. Try again.')).toBeNull()
  })

  it('confirms a completed copy even if native authentication temporarily moves focus', async () => {
    let resolve!: (copied: boolean) => void
    const trigger = setup(() => new Promise<boolean>(done => { resolve = done }))
    act(() => trigger.focus())
    fireEvent.click(trigger)
    act(() => screen.getByRole('button', { name: 'Next' }).focus())
    await act(async () => resolve(true))
    expect(trigger.querySelector('.lucide-check')).not.toBeNull()
  })

  it('keeps cancellation quiet without a success checkmark', async () => {
    const trigger = setup(async () => null)
    await act(async () => fireEvent.click(trigger))
    expect(trigger.querySelector('.lucide-copy')).not.toBeNull()
    expect(trigger.querySelector('.lucide-check')).toBeNull()
    expect(within(trigger).queryByText('Couldn’t copy. Try again.')).toBeNull()
  })
})
