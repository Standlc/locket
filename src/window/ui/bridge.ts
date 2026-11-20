/**
 * The page's only door to the native host (ARCHITECTURE §15.2). UI → native: the `secrets` script message handler
 * with reply (a Promise of BridgeReply). native → UI: `window.__secretsBridge.receive(event)`, queued by the
 * document-start user script until the UI subscribes.
 *
 * Newly typed and explicitly selected import-file drafts cross to native only when saved. The native picker can
 * return that chosen file's bounded text for preview. Dedicated row and edit reveals return stored values only
 * after fresh native approval. Clipboard operations, setup and all authentication material remain native.
 */
import type { BridgeCall, BridgeEvent, BridgeReply } from '../../protocol.js'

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

/** The bridge the host installed, or one that answers every call with an error (a plain browser). */
export function nativeBridge(w: Window = window): Bridge {
  const handler = w.webkit?.messageHandlers?.secrets
  const events = w.__secretsBridge
  const documentId = events?.documentId
  return {
    async call(call) {
      if (handler === undefined) return NOT_NATIVE
      try {
        const reply = await handler.postMessage(documentId === undefined ? call : { ...call, documentId })
        return isReply(reply) ? reply : { ok: false, error: { code: 'internal', message: 'unexpected reply from the host', hints: [] } }
      } catch {
        return { ok: false, error: { code: 'internal', message: 'the host refused the call', hints: [] } }
      }
    },
    subscribe(fn) {
      if (events === undefined) return () => undefined
      return events.subscribe(e => { if (isEvent(e)) fn(e) })
    },
  }
}
