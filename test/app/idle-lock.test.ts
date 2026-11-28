import { EventEmitter } from 'node:events'
import type { App, BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { watchWindowIdle } from '../../src/app/main/idle-lock.js'

function setup(initiallyFocused = true) {
  const app = Object.assign(new EventEmitter(), { isActive: vi.fn(() => initiallyFocused) })
  const win = Object.assign(new EventEmitter(), {
    isVisible: vi.fn(() => true), isMinimized: vi.fn(() => false), isFocused: vi.fn(() => initiallyFocused),
  })
  const yielding = vi.fn(() => false)
  const events: string[] = []
  const { checkFocus, stop } = watchWindowIdle(app as unknown as App, win as unknown as BrowserWindow, yielding,
    () => events.push('lock'), () => events.push('return'))
  function leave() {
    app.isActive.mockReturnValue(false)
    win.isFocused.mockReturnValue(false)
    app.emit('did-resign-active')
  }
  function resume() {
    app.isActive.mockReturnValue(true)
    win.isFocused.mockReturnValue(true)
    app.emit('did-become-active')
  }
  return { app, win, yielding, events, checkFocus, stop, leave, resume }
}

describe('main window idle lock', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it('counts one continuous absence and leaves the focused app unlocked however long it sits', () => {
    const { events, leave, resume } = setup()
    vi.advanceTimersByTime(180_000)
    leave()
    vi.advanceTimersByTime(59_999)
    resume()
    leave()
    vi.advanceTimersByTime(59_999)
    expect(events).toEqual(['return'])
    vi.advanceTimersByTime(1)
    expect(events).toEqual(['return', 'lock'])
    vi.advanceTimersByTime(180_000)
    resume()
    expect(events).toEqual(['return', 'lock', 'return'])
  })

  it('checks elapsed time before returning when the background timer has been delayed', () => {
    const { events, leave, resume } = setup()
    const now = vi.spyOn(performance, 'now').mockReturnValue(0)
    leave()
    now.mockReturnValue(70_000)
    resume()
    vi.advanceTimersByTime(180_000)
    expect(events).toEqual(['lock', 'return'])
  })

  it('counts an initial absence even if the window was already inactive when watching began', () => {
    const { events, resume } = setup(false)
    vi.advanceTimersByTime(60_000)
    expect(events).toEqual(['lock'])
    resume()
    expect(events).toEqual(['lock', 'return'])
  })

  it.each(['hide', 'minimize'])('counts %s as away even when the app remains active', (event) => {
    const { win, events } = setup()
    win.isVisible.mockReturnValue(event !== 'hide')
    win.isMinimized.mockReturnValue(event === 'minimize')
    win.emit(event)
    vi.advanceTimersByTime(32_000)
    win.emit(event)
    vi.advanceTimersByTime(28_000)
    expect(events).toEqual(['lock'])
    win.isVisible.mockReturnValue(true)
    win.isMinimized.mockReturnValue(false)
    win.emit(event === 'hide' ? 'show' : 'restore')
    expect(events).toEqual(['lock', 'return'])
  })

  it('waits for actual foreground focus if a CLI show orders the window front from another app', () => {
    const { win, leave, resume, events } = setup()
    leave()
    win.emit('show')
    vi.advanceTimersByTime(60_000)
    expect(events).toEqual(['lock'])
    resume()
    expect(events).toEqual(['lock', 'return'])
  })

  it('treats a sheet as active and defers foreground authentication until its parent is focused', () => {
    const { app, win, events, leave } = setup()
    win.isFocused.mockReturnValue(false)
    win.emit('blur')
    vi.advanceTimersByTime(90_000)
    expect(events).toEqual([])
    leave()
    vi.advanceTimersByTime(60_000)
    app.isActive.mockReturnValue(true)
    app.emit('did-become-active')
    vi.advanceTimersByTime(90_000)
    expect(events).toEqual(['lock'])
    win.isFocused.mockReturnValue(true)
    win.emit('focus')
    expect(events).toEqual(['lock', 'return'])
  })

  it('exempts the activation handoff for a long authentication prompt', () => {
    const { events, yielding, checkFocus, leave, resume } = setup()
    yielding.mockReturnValue(true)
    checkFocus()
    leave()
    vi.advanceTimersByTime(120_000)
    yielding.mockReturnValue(false)
    resume()
    checkFocus()
    expect(events).toEqual(['return'])
  })

  it('starts an absence when best-effort activation after authentication fails', () => {
    const { events, yielding, checkFocus, leave, resume } = setup()
    yielding.mockReturnValue(true)
    checkFocus()
    leave()
    vi.advanceTimersByTime(120_000)
    yielding.mockReturnValue(false)
    checkFocus()
    vi.advanceTimersByTime(59_999)
    expect(events).toEqual([])
    vi.advanceTimersByTime(1)
    expect(events).toEqual(['lock'])
    resume()
    expect(events).toEqual(['lock', 'return'])
  })

  it.each(['close', 'quit'])('disarms the timer and removes listeners on %s', (reason) => {
    const { win, events, leave, resume, stop } = setup()
    leave()
    if (reason === 'close') win.emit('closed')
    else stop()
    vi.advanceTimersByTime(60_000)
    resume()
    leave()
    vi.advanceTimersByTime(60_000)
    expect(events).toEqual([])
  })
})
