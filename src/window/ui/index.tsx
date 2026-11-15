/**
 * Entry of the window UI, bundled by scripts/build-window.mjs into Resources/web/app.js (one IIFE, no inline code,
 * loaded under `script-src 'self'`). Mounted into index.html's #root with the native bridge.
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { version } from 'react-dom'
import { App } from './App.js'
import { nativeBridge } from './bridge.js'

// No context menu, no drag and drop into or out of the page (the host also empties the native menu and registers no
// dragged types).
for (const t of ['contextmenu', 'dragstart', 'dragover', 'drop'] as const) {
  document.addEventListener(t, e => e.preventDefault(), true)
}

document.body.dataset['react'] = version
const root = document.getElementById('root')
if (root !== null) {
  createRoot(root).render(<StrictMode><App bridge={nativeBridge()} /></StrictMode>)
}
