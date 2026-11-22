/**
 * The main page's preload against fake contextBridge / ipcRenderer: one hello at start, only {documentId, call,
 * subscribe} exposed (frozen), the documentId added to every call, events queued until the first subscriber
 * (0.4's __secretsBridge semantics), non-events dropped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({
  exposed: new Map<string, unknown>(),
  helloAnswer: 'c0ffee00-0000-4000-8000-000000000001' as unknown,
  syncCalls: [] as unknown[][],
  invokes: [] as unknown[][],
  listeners: new Map<string, (event: unknown, ...args: unknown[]) => void>(),
  guards: [] as string[],
}))

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, api: unknown) => { fake.exposed.set(key, api) },
    executeInMainWorld: () => { fake.guards.push('main-world') },
  },
  ipcRenderer: {
    sendSync: (...args: unknown[]) => { fake.syncCalls.push(args); return fake.helloAnswer },
    invoke: (...args: unknown[]) => { fake.invokes.push(args); return Promise.resolve({ ok: true }) },
    on: (channel: string, fn: (event: unknown, ...args: unknown[]) => void) => { fake.listeners.set(channel, fn) },
  },
}))

interface Host {
  documentId: string | null
  call(c: unknown): Promise<unknown>
  subscribe(fn: unknown): () => void
}

// The guards (preload/guards.ts, tested on their own) register on window first.
vi.stubGlobal('window', { addEventListener: (type: string) => { fake.guards.push(type) } })

async function load(): Promise<Host> {
  vi.resetModules()
  fake.guards.length = 0
  fake.exposed.clear()
  fake.syncCalls.length = 0
  fake.invokes.length = 0
  fake.listeners.clear()
  await import('../../src/app/preload/bridge.js')
  return fake.exposed.get('secretsHost') as Host
}

const emit = (payload: unknown): void => fake.listeners.get('secrets:event')?.({}, payload)

beforeEach(() => {
  fake.helloAnswer = 'c0ffee00-0000-4000-8000-000000000001'
})

describe('the bridge preload', () => {
  it('says hello once and exposes only documentId, call and subscribe, frozen', async () => {
    const host = await load()
    expect(fake.guards).toEqual(['dragenter', 'dragover', 'drop', 'dragstart', 'main-world'])
    expect(fake.syncCalls).toEqual([['secrets:hello']])
    expect([...fake.exposed.keys()]).toEqual(['secretsHost'])
    expect(Object.keys(host).sort()).toEqual(['call', 'documentId', 'subscribe'])
    expect(Object.isFrozen(host)).toBe(true)
    expect(host.documentId).toBe('c0ffee00-0000-4000-8000-000000000001')
    expect([...fake.listeners.keys()]).toEqual(['secrets:event'])
  })

  it('adds the documentId to every call (the page cannot choose one) and refuses non-objects locally', async () => {
    const host = await load()
    await host.call({ call: 'ready', documentId: 'chosen-by-the-page' })
    expect(fake.invokes).toEqual([['secrets:call', { call: 'ready', documentId: 'c0ffee00-0000-4000-8000-000000000001' }]])
    for (const bad of [null, 'ready', 42, [{ call: 'ready' }], undefined]) await expect(host.call(bad)).rejects.toThrow('a bridge call is an object')
    expect(fake.invokes).toHaveLength(1)
  })

  it('a refused or malformed hello leaves documentId null', async () => {
    fake.helloAnswer = null
    expect((await load()).documentId).toBeNull()
    fake.helloAnswer = { id: 'x' }
    expect((await load()).documentId).toBeNull()
    fake.helloAnswer = 'not-an-id'
    expect((await load()).documentId).toBeNull()
  })

  it('queues events until the first subscriber, drops non-events, one subscriber at a time', async () => {
    const host = await load()
    emit({ event: 'agent', state: 'up' })
    emit('not an event')
    emit({ state: 'up' })
    emit([{ event: 'x' }])
    emit({ event: 'select', selection: { kind: 'last' } })
    const got: unknown[] = []
    const off = host.subscribe((e: unknown) => { got.push(e); if (got.length === 1) throw new Error('the page\'s own error') })
    expect(got).toEqual([{ event: 'agent', state: 'up' }, { event: 'select', selection: { kind: 'last' } }])
    emit({ event: 'approval', state: 'waiting' })
    expect(got).toHaveLength(3)
    const second: unknown[] = []
    host.subscribe((e: unknown) => second.push(e))
    emit({ event: 'approval', state: 'done' })
    expect(got).toHaveLength(3)
    expect(second).toEqual([{ event: 'approval', state: 'done' }])
    off()
    emit({ event: 'agent', state: 'down' })
    expect(second).toHaveLength(2)
    expect(host.subscribe('not a function')).toBeTypeOf('function')
  })

  it('bounds the queue at 256 events', async () => {
    const host = await load()
    for (let i = 0; i < 300; i++) emit({ event: 'agent', state: 'up', i })
    const got: unknown[] = []
    host.subscribe((e: unknown) => got.push(e))
    expect(got).toHaveLength(256)
  })
})
