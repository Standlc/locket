/**
 * The main page's preload (docs/electron-app.md §7.3 bridge.ts; 0.4's `__secretsBridge` bootstrap in Bridge.swift).
 * Sandboxed: imports only `electron` and constants of ../contracts.ts, never a Node builtin.
 *
 * Rules enforced here:
 * - First, guards.ts (drops refused, WebRTC globals removed from the main world).
 * - At document start, one IPC.hello (sendSync) gets this page load's documentId from the main process (null when
 *   the main process refused this frame); every call carries it, so the page cannot choose or keep one.
 * - The page sees only `window.secretsHost` {documentId, call, subscribe} (contracts.ts SecretsHostApi), frozen:
 *   never ipcRenderer, a generic send or another channel. A call that is not an object is rejected here.
 * - Events from IPC.event that are objects with a string `event` are queued (at most 256) until the UI subscribes,
 *   then delivered in order; one subscriber at a time; a subscriber's exception stays the page's own.
 */
import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../contracts.js'
import { installGuards } from './guards.js'

installGuards()

const MAX_QUEUE = 256

const hello: unknown = ipcRenderer.sendSync(IPC.hello)
const documentId = typeof hello === 'string' && /^[0-9a-f-]{36}$/.test(hello) ? hello : null

const queue: unknown[] = []
let sink: ((event: unknown) => void) | null = null

function deliver(fn: (event: unknown) => void, event: unknown): void {
  try {
    fn(event)
  } catch {
    // the page's own error
  }
}

function isEvent(x: unknown): boolean {
  return typeof x === 'object' && x !== null && !Array.isArray(x) && typeof (x as { event?: unknown }).event === 'string'
}

ipcRenderer.on(IPC.event, (_event, payload: unknown) => {
  if (!isEvent(payload)) return
  if (sink !== null) deliver(sink, payload)
  else if (queue.length < MAX_QUEUE) queue.push(payload)
})

contextBridge.exposeInMainWorld('secretsHost', Object.freeze({
  documentId,
  call(call: unknown): Promise<unknown> {
    if (typeof call !== 'object' || call === null || Array.isArray(call)) return Promise.reject(new Error('a bridge call is an object'))
    return ipcRenderer.invoke(IPC.call, { ...call, documentId })
  },
  subscribe(fn: unknown): () => void {
    if (typeof fn !== 'function') return () => undefined
    const mine = fn as (event: unknown) => void
    sink = mine
    while (queue.length > 0 && sink === mine) deliver(mine, queue.shift())
    return () => { if (sink === mine) sink = null }
  },
}))
