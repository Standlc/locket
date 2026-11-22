/**
 * The preloads' document-start guards (src/app/preload/guards.ts): drops refused before any main-world listener, so
 * neither page script nor Blink's own <input type=file> handling gets a dropped file; nothing dragged out; WebRTC's
 * globals deleted from the main world. The real behaviour is checked end to end in test/app/e2e/hardening.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({
  listeners: [] as { type: string; fn: (e: unknown) => void; capture: unknown }[],
  scripts: [] as { func: () => void }[],
  executeThrows: false,
}))

vi.mock('electron', () => ({
  contextBridge: {
    executeInMainWorld: (script: { func: () => void }) => {
      if (fake.executeThrows) throw new Error('not supported')
      fake.scripts.push(script)
    },
  },
}))

const mainWorld: Record<string, unknown> = {}

beforeEach(() => {
  fake.listeners.length = 0
  fake.scripts.length = 0
  fake.executeThrows = false
  for (const k of Object.keys(mainWorld)) delete mainWorld[k]
  Object.assign(mainWorld, {
    RTCPeerConnection: 1, webkitRTCPeerConnection: 2, RTCDataChannel: 3, RTCIceCandidate: 4, fetch: 5, CRTC: 6,
    addEventListener: (type: string, fn: (e: unknown) => void, capture: unknown) => { fake.listeners.push({ type, fn, capture }) },
  })
  vi.stubGlobal('window', mainWorld)
})

async function install(): Promise<void> {
  vi.resetModules()
  const { installGuards } = await import('../../src/app/preload/guards.js')
  installGuards()
}

function dragEvent(withTransfer = true) {
  return {
    dataTransfer: withTransfer ? { dropEffect: 'copy' } : null,
    prevented: false, stopped: false,
    preventDefault() { this.prevented = true },
    stopImmediatePropagation() { this.stopped = true },
  }
}

describe('installGuards', () => {
  it('captures dragenter, dragover, drop and dragstart on window', async () => {
    await install()
    expect(fake.listeners.map(l => [l.type, l.capture])).toEqual([['dragenter', true], ['dragover', true], ['drop', true], ['dragstart', true]])
  })

  it('refuses a drop: dropEffect none, cancelled (so Blink keeps a file input out), and no other listener runs', async () => {
    await install()
    for (const type of ['dragenter', 'dragover']) {
      const e = dragEvent()
      fake.listeners.find(l => l.type === type)!.fn(e)
      expect({ type, prevented: e.prevented, stopped: e.stopped, effect: e.dataTransfer?.dropEffect }).toEqual({ type, prevented: true, stopped: true, effect: 'none' })
    }
    const noTransfer = dragEvent(false)
    fake.listeners.find(l => l.type === 'dragover')!.fn(noTransfer)
    expect([noTransfer.prevented, noTransfer.stopped]).toEqual([true, true])
    for (const type of ['drop', 'dragstart']) {
      const e = dragEvent()
      fake.listeners.find(l => l.type === type)!.fn(e)
      expect({ type, prevented: e.prevented, stopped: e.stopped }).toEqual({ type, prevented: true, stopped: true })
    }
  })

  it("deletes every RTC and webkitRTC global from the main world, nothing else", async () => {
    await install()
    expect(fake.scripts).toHaveLength(1)
    fake.scripts[0]!.func()
    expect(Object.keys(mainWorld).sort()).toEqual(['CRTC', 'addEventListener', 'fetch'])
  })

  it('still guards drops when executeInMainWorld is unavailable', async () => {
    fake.executeThrows = true
    await install()
    expect(fake.listeners).toHaveLength(4)
  })
})
