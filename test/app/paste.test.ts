/**
 * Edit > Paste (src/app/main/paste.ts; docs/electron-app.md §7.2 Files): the decision on fake pasteboards. Nothing here
 * reads or writes the general pasteboard; the real paste of a file copied in Finder is in scripts/manual-test.sh.
 */
import { describe, expect, it } from 'vitest'
import { FILES_FORMAT, RAW_FILE_FORMATS, pasteboardHoldsFiles, pasteItem } from '../../src/app/main/paste.js'
import type { Pasteboard } from '../../src/app/main/paste.js'

/** A pasteboard holding exactly `formats` (Electron's names), recording what it was asked. */
function board(formats: string[], asked: string[] = []): Pasteboard {
  return { has: async f => { asked.push(f); return formats.includes(f) } }
}

const raw = (t: string): string => `electron application/osclipboard;format="${t}"`
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

describe('pasteboardHoldsFiles', () => {
  it('asks only for file types: Chromium text/uri-list and the raw macOS file URL and file name types', async () => {
    const asked: string[] = []
    expect(await pasteboardHoldsFiles(board(['text/plain', raw('NSStringPboardType')], asked))).toBe(false)
    expect(asked).toEqual(['text/uri-list', raw('public.file-url'), raw('NSFilenamesPboardType')])
    expect([FILES_FORMAT, ...RAW_FILE_FORMATS]).toEqual(asked)
  })

  it('is true for a file copied in Finder, whichever type shows it', async () => {
    for (const formats of [['text/plain', 'text/uri-list'], [raw('public.file-url')], [raw('NSFilenamesPboardType')], ['text/uri-list', 'image/png']]) {
      expect({ formats, files: await pasteboardHoldsFiles(board(formats)) }).toEqual({ formats, files: true })
    }
  })

  it('is false for text, HTML, an image or a web link; a question that fails counts as files', async () => {
    for (const formats of [[], ['text/plain'], ['text/plain', 'text/html'], ['image/png'], ['text/plain', raw('public.url')]]) {
      expect({ formats, files: await pasteboardHoldsFiles(board(formats)) }).toEqual({ formats, files: false })
    }
    const failing: Pasteboard = { has: async f => { if (f === FILES_FORMAT) throw new Error('unsupported'); return false } }
    expect(await pasteboardHoldsFiles(failing)).toBe(true)
  })
})

describe('pasteItem', () => {
  function item(formats: string[]): { click(): void; label: unknown; accelerator: unknown; role: unknown; pasted(): number; events: Record<string, unknown>[] } {
    let pasted = 0
    const events: Record<string, unknown>[] = []
    const i = pasteItem({ pasteboard: board(formats), paste: () => { pasted++ }, log: { event: (type, fields = {}) => { events.push({ type, ...fields }) } } })
    return { click: () => (i.click as () => void)(), label: i.label, accelerator: i.accelerator, role: i.role, pasted: () => pasted, events }
  }

  it('keeps the role label and ⌘V, without the role', () => {
    const i = item([])
    expect([i.label, i.accelerator, i.role]).toEqual(['Paste', 'CommandOrControl+V', undefined])
  })

  it('pastes text through the role action', async () => {
    const i = item(['text/plain'])
    i.click()
    await tick()
    expect([i.pasted(), i.events]).toEqual([1, []])
  })

  it('refuses and logs a paste while the pasteboard holds files', async () => {
    const i = item(['text/plain', 'text/uri-list', raw('public.file-url')])
    i.click()
    await tick()
    expect([i.pasted(), i.events]).toEqual([0, [{ type: 'paste_refused', reason: 'files' }]])
  })
})
