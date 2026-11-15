import { describe, expect, it, vi } from 'vitest'
import { nativeBridge } from '../../src/window/ui/bridge.js'

describe('native document binding', () => {
  it('captures the host document identity once so an old bridge cannot acquire a new document identity', async () => {
    const postMessage = vi.fn(async (_call: unknown) => ({ ok: true }))
    const events = { documentId: 'document-one', subscribe: vi.fn(() => () => {}) }
    const host = { webkit: { messageHandlers: { secrets: { postMessage } } }, __secretsBridge: events } as unknown as Window
    const original = nativeBridge(host)
    await original.call({ call: 'ready' })
    events.documentId = 'document-two'
    await original.call({ call: 'window_session', action: 'status' })
    await nativeBridge(host).call({ call: 'ready' })
    expect(postMessage.mock.calls.map(([call]) => call)).toEqual([
      { call: 'ready', documentId: 'document-one' },
      { call: 'window_session', action: 'status', documentId: 'document-one' },
      { call: 'ready', documentId: 'document-two' },
    ])
  })
})
