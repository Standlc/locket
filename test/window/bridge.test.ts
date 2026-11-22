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

describe('the Electron host (window.secretsHost)', () => {
  function electronHost(reply: unknown = { ok: true }) {
    const call = vi.fn(async (_c: unknown) => reply)
    let sink: ((e: unknown) => void) | null = null
    const subscribe = vi.fn((fn: (e: unknown) => void) => { sink = fn; return () => { sink = null } })
    return { host: { documentId: 'electron-doc', call, subscribe }, call, emit: (e: unknown) => sink?.(e) }
  }

  it('is preferred over the webkit handler and carries its documentId', async () => {
    const e = electronHost()
    const postMessage = vi.fn(async () => ({ ok: true }))
    const w = { secretsHost: e.host, webkit: { messageHandlers: { secrets: { postMessage } } }, __secretsBridge: { documentId: 'swift-doc', subscribe: () => () => {} } } as unknown as Window
    expect(await nativeBridge(w).call({ call: 'ready' })).toEqual({ ok: true })
    expect(e.call.mock.calls).toEqual([[{ call: 'ready', documentId: 'electron-doc' }]])
    expect(postMessage).not.toHaveBeenCalled()
  })

  it('passes only events on, and turns rejections and odd replies into errors', async () => {
    const e = electronHost('odd')
    const b = nativeBridge({ secretsHost: e.host } as unknown as Window)
    expect(await b.call({ call: 'ready' })).toEqual({ ok: false, error: { code: 'internal', message: 'unexpected reply from the host', hints: [] } })
    e.call.mockRejectedValueOnce(new Error('no'))
    expect(await b.call({ call: 'ready' })).toEqual({ ok: false, error: { code: 'internal', message: 'the host refused the call', hints: [] } })
    const got: unknown[] = []
    const off = b.subscribe(ev => got.push(ev))
    e.emit({ event: 'agent', state: 'up' })
    e.emit({ nope: true })
    e.emit('x')
    expect(got).toEqual([{ event: 'agent', state: 'up' }])
    off()
    e.emit({ event: 'agent', state: 'down' })
    expect(got).toHaveLength(1)
  })

  it('without a documentId the call goes as is; without any host every call is an error', async () => {
    const e = electronHost()
    await nativeBridge({ secretsHost: { ...e.host, documentId: null } } as unknown as Window).call({ call: 'ready' })
    expect(e.call.mock.calls).toEqual([[{ call: 'ready' }]])
    const none = nativeBridge({} as Window)
    expect(await none.call({ call: 'ready' })).toEqual({ ok: false, error: { code: 'internal', message: 'this page only runs inside Load Secrets', hints: [] } })
    expect(none.subscribe(() => undefined)).toBeTypeOf('function')
  })
})
