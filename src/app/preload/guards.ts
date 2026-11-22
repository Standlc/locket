/**
 * Document-start guards shared by both preloads (docs/electron-app.md §7.1 items 1 and 2; 0.4 unregistered every
 * dragged type and refused open panels). Run first thing, before any page script; sandboxed, `electron` only.
 *
 * - Drops: capture listeners on window, the first listeners of every drag event, in the isolated world. They cover
 *   this frame only (preloads run in no subframe): any subframe ends the page in the main process (hardening.ts).
 *   dragenter and dragover refuse the drop (preventDefault with dropEffect 'none': cancelling is what keeps Blink's own
 *   handling out, which would otherwise hand a dropped file to any <input type=file> under the pointer); drop is
 *   cancelled. stopImmediatePropagation on all three, so no main-world listener ever sees a DataTransfer from outside.
 *   dragstart is cancelled too: nothing is dragged out of the page.
 * - WebRTC (defence in depth; the session's proxy, the WebRTC policy and no name resolution are the rule,
 *   hardening.ts): every `RTC*` and `webkitRTC*` global is deleted from the main world. A subframe would have them,
 *   but any subframe ends the page (hardening.ts).
 */
import { contextBridge } from 'electron'

function refuse(event: DragEvent): void {
  event.preventDefault()
  if (event.dataTransfer !== null) event.dataTransfer.dropEffect = 'none'
  event.stopImmediatePropagation()
}

function cancel(event: Event): void {
  event.preventDefault()
  event.stopImmediatePropagation()
}

export function installGuards(): void {
  window.addEventListener('dragenter', refuse, true)
  window.addEventListener('dragover', refuse, true)
  window.addEventListener('drop', cancel, true)
  window.addEventListener('dragstart', cancel, true)
  try {
    contextBridge.executeInMainWorld({
      func: () => {
        const w = window as unknown as Record<string, unknown>
        for (const name of Object.getOwnPropertyNames(window)) if (/^(webkit)?RTC/.test(name)) delete w[name]
      },
    })
  } catch {
    // an Electron without executeInMainWorld: the session's rules still hold
  }
}
