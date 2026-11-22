/**
 * The page's only door to the native host (docs/electron-app.md §7.3; ARCHITECTURE §15.2). Two hosts provide it:
 * - Electron: `window.secretsHost`, exposed by the main page's preload (src/app/preload/bridge.ts). UI → host:
 *   `call()` resolves with a BridgeReply; host → UI: `subscribe()`, which delivers the events the preload queued.
 * - Swift (0.4, while it exists): the `secrets` script message handler with reply, and `window.__secretsBridge`,
 *   queued by the document-start user script until the UI subscribes.
 * The Electron host wins when both are present. Every call carries the host-issued documentId captured once, so an
 * old bridge cannot take a new document's identity (the Electron preload sets it again itself).
 *
 * Newly typed and explicitly selected import-file drafts cross to the host only when saved. The native picker can
 * return that chosen file's bounded text for preview. Dedicated row and edit reveals return stored values only
 * after fresh native approval. Clipboard operations, setup and all authentication material remain native.
 */
import type { BridgeCall, BridgeEvent, BridgeReply } from '../../protocol.js'
import type { SecretsHostApi } from '../../app/contracts.js'

export interface Bridge {
  call(call: BridgeCall): Promise<BridgeReply>
  /** Delivers queued events at once, then every new one. Returns the unsubscribe function. */
  subscribe(fn: (event: BridgeEvent) => void): () => void
}

interface NativeHandle {
  postMessage(call: unknown): Promise<unknown>
}

interface NativeEvents {
  /** Native-issued document identity, used only to reject stale messages after navigation. */
  documentId?: string
  subscribe(fn: (event: unknown) => void): () => void
}

declare global {
  interface Window {
    secretsHost?: SecretsHostApi
    webkit?: { messageHandlers?: { secrets?: NativeHandle } }
    __secretsBridge?: NativeEvents
  }
}

const NOT_NATIVE: BridgeReply = {
  ok: false,
  error: { code: 'internal', message: 'this page only runs inside Load Secrets', hints: [] },
}

function isReply(x: unknown): x is BridgeReply {
  return typeof x === 'object' && x !== null && typeof (x as { ok?: unknown }).ok === 'boolean'
}

function isEvent(x: unknown): x is BridgeEvent {
  return typeof x === 'object' && x !== null && typeof (x as { event?: unknown }).event === 'string'
}

interface Host {
  send(call: unknown): Promise<unknown>
  documentId: string | undefined
  events: Pick<NativeEvents, 'subscribe'> | undefined
}

/** Whichever host installed itself: Electron's preload first, then the Swift handler. */
function findHost(w: Window): Host | null {
  const electron = w.secretsHost
  if (electron !== undefined && electron !== null) {
    return {
      send: call => electron.call(call),
      documentId: typeof electron.documentId === 'string' ? electron.documentId : undefined,
      events: electron,
    }
  }
  const handler = w.webkit?.messageHandlers?.secrets
  if (handler === undefined) return null
  const events = w.__secretsBridge
  return { send: call => handler.postMessage(call), documentId: events?.documentId, events }
}

/** The bridge the host installed, or one that answers every call with an error (a plain browser). */
export function nativeBridge(w: Window = window): Bridge {
  const host = findHost(w)
  const documentId = host?.documentId
  return {
    async call(call) {
      if (host === null) return NOT_NATIVE
      try {
        const reply = await host.send(documentId === undefined ? call : { ...call, documentId })
        return isReply(reply) ? reply : { ok: false, error: { code: 'internal', message: 'unexpected reply from the host', hints: [] } }
      } catch {
        return { ok: false, error: { code: 'internal', message: 'the host refused the call', hints: [] } }
      }
    },
    subscribe(fn) {
      if (host?.events === undefined) return () => undefined
      return host.events.subscribe(e => { if (isEvent(e)) fn(e) })
    },
  }
}
