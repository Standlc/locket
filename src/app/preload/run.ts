import { contextBridge, ipcRenderer } from 'electron'
import { IPC, RUN_PANEL_URL } from '../contracts.js'
import { runOnce, type RunPanelHost } from '../sheets/run-model.js'
import { installGuards } from './guards.js'

installGuards()
if (window.location.href === RUN_PANEL_URL && window.top === window) {
  const host: RunPanelHost = {
    ask: () => ipcRenderer.invoke(IPC.runAsk),
    submit: () => ipcRenderer.send(IPC.runDone, runOnce),
    cancel: () => ipcRenderer.send(IPC.runDone, null),
  }
  contextBridge.exposeInMainWorld('runPanel', host)
}
