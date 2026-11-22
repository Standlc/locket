import { contextBridge, ipcRenderer } from 'electron'
import { IPC, TOKEN_PANEL_URL } from '../contracts.js'
import type { TokenPanelHost } from '../sheets/token-model.js'
import { installGuards } from './guards.js'

installGuards()
if (window.location.href === TOKEN_PANEL_URL && window.top === window) {
  const host: TokenPanelHost = {
    ask: () => ipcRenderer.invoke(IPC.tokenAsk),
    submit: ({ selected, duration, amount, unit }) => ipcRenderer.send(IPC.tokenDone, { selected, duration, amount, unit }),
    cancel: () => ipcRenderer.send(IPC.tokenDone, null),
  }
  contextBridge.exposeInMainWorld('tokenPanel', host)
}
