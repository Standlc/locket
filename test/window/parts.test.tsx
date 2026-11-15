// @vitest-environment jsdom
import { StrictMode, useState } from 'react'
import { act, cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { RemoveScrollBar, lockAttribute } from '../../src/window/ui/lib/scroll-lock.js'
import { AppNotice, ApprovalOverlay, Confirm, Dialog, Menu, Tip } from '../../src/window/ui/Parts.js'
import { TooltipProvider } from '../../src/window/ui/components/ui/tooltip.js'
import { FeedbackProvider, type Notice } from '../../src/window/ui/feedback.js'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

function clickButton(name: string): void {
  const button = screen.getByRole('button', { name })
  button.focus()
  fireEvent.click(button)
}

function openMenu(): void {
  const trigger = screen.getByRole('button', { name: 'More actions' })
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
}

function FormDialog(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  return <>
    <button onClick={() => setOpen(true)}>Edit project</button>
    <button>Outside</button>
    {open && <Dialog title="Project details" onClose={() => setOpen(false)}>
      <label>Name<input value={name} onChange={event => setName(event.target.value)} /></label>
      <label>Notes<textarea /></label>
      <button disabled>Unavailable</button>
      <button onClick={() => setOpen(false)}>Done</button>
    </Dialog>}
  </>
}

function NestedDialogs(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [confirm, setConfirm] = useState(false)
  return <>
    <button onClick={() => setOpen(true)}>Settings</button>
    {open && <Dialog title="Project settings" onClose={() => setOpen(false)}>
      <button onClick={() => setConfirm(true)}>Remove project</button>
      {confirm && <Confirm title="Remove project?" body={<p>This deletes all its secrets.</p>} action="Remove" danger
        onCancel={() => setConfirm(false)} onConfirm={() => setOpen(false)} />}
    </Dialog>}
  </>
}

function ActionMenu(): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const [edit, setEdit] = useState(false)
  return <>
    <button>Before</button>
    <Menu open={open} onOpenChange={setOpen} trigger={<button>More actions</button>} items={[
      { label: 'Edit', onSelect: () => setEdit(true) },
      { label: 'Rename', onSelect: () => {} },
      { label: 'Remove', danger: true, onSelect: () => {} },
    ]} />
    <button>After</button>
    {edit && <Dialog title="Edit secret" onClose={() => setEdit(false)}><label>Notes<textarea /></label></Dialog>}
  </>
}

describe('dialog keyboard access', () => {
  it('keeps fresh feedback accessible inside the top modal and restores page feedback after dismissal', async () => {
    function FeedbackDialogs(): React.JSX.Element {
      const [notice, setNotice] = useState<Notice | null>({ tone: 'info', text: 'Previous action completed', hints: [] })
      const [open, setOpen] = useState(false)
      const [confirm, setConfirm] = useState(false)
      return <FeedbackProvider notice={notice} onDismiss={() => setNotice(null)}>
        <button onClick={() => setOpen(true)}>Open settings</button>
        <AppNotice />
        {open && <Dialog title="Settings" onClose={() => setOpen(false)}>
          <button onClick={() => setConfirm(true)}>Remove project</button>
          {confirm && <Confirm title="Remove project?" action="Remove" body={<p>This removes the project.</p>} danger
            onCancel={() => setConfirm(false)}
            onConfirm={() => setNotice({ tone: 'error', text: 'Approval was denied\nYour project is unchanged.', hints: ['secrets unlock  # authenticate again'] })} />}
        </Dialog>}
      </FeedbackProvider>
    }
    render(<StrictMode><FeedbackDialogs /></StrictMode>)
    expect(screen.queryByTestId('notice')).toBeNull()
    expect(screen.queryByRole('status')).toBeNull()
    clickButton('Open settings')
    expect(screen.queryByTestId('notice')).toBeNull()
    clickButton('Remove project')
    clickButton('Remove')
    const confirm = screen.getByRole('alertdialog')
    await waitFor(() => expect(within(confirm).getByRole('alert').textContent).toContain('Approval was denied'))
    expect(within(confirm).getByRole('alert').dataset['slot']).toBe('alert')
    expect(within(confirm).getByText('Your project is unchanged.')).toBeTruthy()
    expect(within(confirm).getByText('secrets unlock').tagName).toBe('CODE')
    expect(within(confirm).getByText('authenticate again')).toBeTruthy()
    expect(document.querySelector('[data-sonner-toaster]')).toBeNull()
    expect(screen.getAllByTestId('notice')).toHaveLength(1)
    clickButton('Dismiss')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByRole('alertdialog')).toBe(confirm)
    clickButton('Remove')
    clickButton('Cancel')
    await waitFor(() => expect(within(screen.getByRole('dialog')).getByRole('alert').textContent).toContain('Approval was denied'))
    expect(within(screen.getByRole('dialog')).getByRole('alert').dataset['slot']).toBe('alert')
    expect(document.querySelector('[data-sonner-toaster]')).toBeNull()
    clickButton('Close dialog')
    await waitFor(() => expect(screen.getByRole('alert').closest('[role="dialog"]')).toBeNull())
    expect(screen.getAllByTestId('notice')).toHaveLength(1)
    clickButton('Dismiss')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('keeps focus in the modal, preserves the focused field across edits, and restores its trigger', async () => {
    render(<StrictMode><FormDialog /></StrictMode>)
    clickButton('Edit project')
    expect(document.activeElement).toBe(screen.getByLabelText('Name'))
    const notes = screen.getByLabelText('Notes')
    notes.focus()
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Updated' } })
    expect(document.activeElement).toBe(notes)
    const close = screen.getByRole('button', { name: 'Close dialog' })
    close.focus()
    fireEvent.keyDown(close, { key: 'Tab' })
    expect(document.activeElement).toBe(screen.getByLabelText('Name'))
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(close)
    screen.getByRole('button', { name: 'Outside', hidden: true }).focus()
    expect(document.activeElement).toBe(close)
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Edit project' })))
  })

  it('Escape dismisses only the top dialog and destructive confirmation starts on Cancel', async () => {
    render(<NestedDialogs />)
    clickButton('Settings')
    clickButton('Remove project')
    const confirm = screen.getByRole('alertdialog', { name: 'Remove project?' })
    expect(document.activeElement).toBe(within(confirm).getByRole('button', { name: 'Cancel' }))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('alertdialog', { name: 'Remove project?' })).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Project settings' })).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Remove project' })))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Settings' })))
  })

  it('approval blocks keyboard navigation to underlying controls and cannot dismiss an underlying dialog', async () => {
    const tree = (waiting: boolean) => <Dialog title="Settings" onClose={() => { throw new Error('underlying dialog closed') }}>
      <button>Save settings</button>{waiting && <ApprovalOverlay />}
    </Dialog>
    const { rerender } = render(tree(false))
    const save = screen.getByRole('button', { name: 'Save settings' })
    save.focus()
    rerender(tree(true))
    const overlay = screen.getByTestId('approval')
    expect(document.activeElement).toBe(overlay)
    fireEvent.keyDown(overlay, { key: 'Tab' })
    expect(document.activeElement).toBe(overlay)
    fireEvent.keyDown(overlay, { key: 'Escape' })
    expect(screen.getByText('Settings')).toBeTruthy()
    rerender(tree(false))
    await waitFor(() => expect(document.activeElement).toBe(save))
  })

  it('includes disclosure summaries in the tab loop while skipping their hidden controls', () => {
    render(<Dialog title="Advanced settings" onClose={() => {}}>
      <details><summary>Advanced options</summary><input aria-label="Hidden setting" /></details>
    </Dialog>)
    const close = screen.getByRole('button', { name: 'Close dialog' })
    const summary = screen.getByText('Advanced options')
    close.focus()
    fireEvent.keyDown(close, { key: 'Tab' })
    expect(document.activeElement).toBe(summary)
    fireEvent.keyDown(summary, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(close)
    summary.closest('details')!.open = true
    summary.focus()
    fireEvent.keyDown(summary, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(close)
    screen.getByLabelText('Hidden setting').focus()
    expect(document.activeElement).toBe(screen.getByLabelText('Hidden setting'))
  })
})

describe('action menu keyboard access', () => {
  it('supports arrow keys, Home/End, typeahead and Escape focus return', async () => {
    render(<ActionMenu />)
    openMenu()
    const menu = screen.getByRole('menu')
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Edit' })))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Remove' })))
    fireEvent.keyDown(document.activeElement!, { key: 'Home' })
    fireEvent.keyDown(document.activeElement!, { key: 'r' })
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Rename' })))
    fireEvent.keyDown(document.activeElement!, { key: 'r' })
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Remove' })))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Edit' })))
    fireEvent.keyDown(document.activeElement!, { key: 'End' })
    await waitFor(() => expect(document.activeElement).toBe(within(menu).getByRole('menuitem', { name: 'Remove' })))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions' })))
  })

  it('Tab leaves the menu and moves to the next control', async () => {
    render(<ActionMenu />)
    openMenu()
    await act(async () => fireEvent.keyDown(document.activeElement!, { key: 'Tab' }))
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'After' })))
  })

  it('a dialog opened from a menu returns focus to the original trigger', async () => {
    render(<ActionMenu />)
    openMenu()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(document.activeElement).toBe(screen.getByLabelText('Notes'))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'More actions' })))
  })

  it('clicking the trigger again closes the menu without reopening it', async () => {
    render(<ActionMenu />)
    const trigger = screen.getByRole('button', { name: 'More actions' })
    screen.getByRole('button', { name: 'Before' }).focus()
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    expect(screen.getByRole('menu')).toBeTruthy()
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    expect(screen.queryByRole('menu')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })
})

describe('CSP scroll-lock adapter', () => {
  it('tracks nested layers without inserting stylesheet elements and releases the final lock', () => {
    const styles = document.querySelectorAll('style').length
    const tree = (count: number) => <StrictMode>{Array.from({ length: count }, (_, i) => <RemoveScrollBar key={i} />)}</StrictMode>
    const { rerender, unmount } = render(tree(2))
    expect(document.body.getAttribute(lockAttribute)).toBe('2')
    expect(document.querySelectorAll('style').length).toBe(styles)
    rerender(tree(1))
    expect(document.body.getAttribute(lockAttribute)).toBe('1')
    unmount()
    expect(document.body.hasAttribute(lockAttribute)).toBe(false)
  })
})

describe('tooltip access', () => {
  it('describes a focused control without replacing its accessible name or injecting styles, then closes on activation', async () => {
    const styles = document.querySelectorAll('style').length
    const copy = vi.fn()
    render(<TooltipProvider delayDuration={0}>
      <Tip content="Copy value"><button aria-label="Copy API_KEY" onClick={copy}>Copy</button></Tip>
    </TooltipProvider>)
    const trigger = screen.getByRole('button', { name: 'Copy API_KEY' })
    act(() => trigger.focus())
    const tooltip = await screen.findByRole('tooltip')
    expect(tooltip.textContent).toBe('Copy value')
    expect(trigger.getAttribute('aria-describedby')).toBe(tooltip.id)
    expect(screen.getByRole('button', { name: 'Copy API_KEY' })).toBe(trigger)
    expect(document.querySelectorAll('style').length).toBe(styles)
    fireEvent.click(trigger)
    expect(copy).toHaveBeenCalledOnce()
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(trigger.hasAttribute('aria-describedby')).toBe(false)
  })

  it('Escape dismisses a tooltip inside a dialog without closing the dialog or moving focus', async () => {
    const close = vi.fn()
    render(<TooltipProvider delayDuration={0}>
      <Dialog title="Project details" onClose={close}>
        <label>Name<input /></label>
        <Tip content="Why this setting matters"><button>Help</button></Tip>
      </Dialog>
    </TooltipProvider>)
    const trigger = screen.getByRole('button', { name: 'Help' })
    act(() => trigger.focus())
    await screen.findByRole('tooltip')
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(screen.getByRole('dialog', { name: 'Project details' })).toBeTruthy()
    expect(close).not.toHaveBeenCalled()
    expect(document.activeElement).toBe(trigger)
  })

  it('a menu tooltip keeps keyboard opening and focus return intact', async () => {
    render(<TooltipProvider delayDuration={0}>
      <Menu tooltip="More actions" trigger={<button aria-label="More for API_KEY">…</button>}
        items={[{ label: 'Edit', onSelect: () => undefined }]} />
    </TooltipProvider>)
    const trigger = screen.getByRole('button', { name: 'More for API_KEY' })
    act(() => trigger.focus())
    await screen.findByRole('tooltip')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Edit' })))
    expect(screen.queryByRole('tooltip')).toBeNull()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(screen.queryByRole('menu')).toBeNull()
  })
})
