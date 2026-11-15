// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import type { BridgeCall, BridgeEvent, BridgeReply, StatusResponse, WindowSessionState } from '../../src/protocol.js'
import { App } from '../../src/window/ui/App.js'
import type { Bridge } from '../../src/window/ui/bridge.js'

afterEach(cleanup)

const locked: WindowSessionState = { available: true, unlocked: false, expiresAt: null }
const unlocked: WindowSessionState = { ...locked, unlocked: true }
const status: StatusResponse = {
  type: 'status', version: 2, vaultExists: true, vaultFormat: 2, unlocked: false, grants: [], tokens: [], pid: 1,
  settings: { lock_on_sleep: true, agent_idle_minutes: 30, clipboard_clear_seconds: 30, agent_executables: [], agent_env_markers: [] },
  protectors: ['passphrase'], helper: null, watch: 'ready', startedFrom: 'gui', peerIdentity: 'kernel',
}

class SessionBridge implements Bridge {
  calls: BridgeCall[] = []
  state: WindowSessionState = locked
  cancel = false
  listener: (event: BridgeEvent) => void = () => {}
  subscribe(listener: (event: BridgeEvent) => void): () => void {
    this.listener = listener
    return () => { this.listener = () => {} }
  }
  async call(call: BridgeCall): Promise<BridgeReply> {
    this.calls.push(call)
    if (call.call === 'ready') return { ok: true, selection: { kind: 'last' } }
    if (call.call === 'window_session') {
      if (call.action === 'unlock') {
        if (this.cancel) return { ok: false, cancelled: true }
        this.state = unlocked
      }
      return { ok: true, session: this.state }
    }
    if (call.call === 'request' && call.body.type === 'status') return { ok: true, response: status }
    if (call.call === 'request' && call.body.type === 'list') return { ok: true, response: { type: 'list', projects: [] } }
    return { ok: true }
  }
  unlockCalls(): BridgeCall[] { return this.calls.filter(c => c.call === 'window_session' && c.action === 'unlock') }
  lock(): void {
    this.state = locked
    act(() => { this.listener({ event: 'window_session', session: locked }) })
  }
}

describe('native app authentication', () => {
  it('authenticates once on launch, then opens the vault without authenticating again for navigation', async () => {
    const bridge = new SessionBridge()
    render(<App bridge={bridge} pollMs={0} />)
    await screen.findByTestId('empty-vault')
    expect(bridge.unlockCalls()).toHaveLength(1)
    fireEvent.click(screen.getByTestId('new-project'))
    expect(screen.getByRole('dialog', { name: 'New project' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(bridge.unlockCalls()).toHaveLength(1)
  })

  it('does not prompt repeatedly after cancellation; Unlock explicitly retries', async () => {
    const bridge = new SessionBridge()
    bridge.cancel = true
    render(<App bridge={bridge} pollMs={0} />)
    await screen.findByTestId('window-locked')
    await waitFor(() => expect(bridge.unlockCalls()).toHaveLength(1))
    await waitFor(() => expect((screen.getByTestId('window-unlock') as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByTestId('empty-vault')).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    bridge.cancel = false
    fireEvent.click(screen.getByTestId('window-unlock'))
    await screen.findByTestId('empty-vault')
    expect(bridge.unlockCalls()).toHaveLength(2)
  })

  it('closes editors on lock and waits for a deliberate unlock instead of opening another prompt', async () => {
    const bridge = new SessionBridge()
    bridge.state = unlocked
    render(<App bridge={bridge} pollMs={0} />)
    await screen.findByTestId('empty-vault')
    fireEvent.click(screen.getByTestId('new-project'))
    bridge.lock()
    expect(screen.getByTestId('window-locked')).toBeTruthy()
    expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull()
    expect(bridge.unlockCalls()).toHaveLength(0)
    fireEvent.click(screen.getByTestId('window-unlock'))
    await screen.findByTestId('empty-vault')
    expect(bridge.unlockCalls()).toHaveLength(1)
  })

  it('shows an actionable verification failure without requesting authentication from an unavailable host', async () => {
    const bridge = new SessionBridge()
    bridge.state = { ...locked, available: false, reason: 'Restart the rebuilt app to verify it.' }
    render(<App bridge={bridge} pollMs={0} />)
    await screen.findByText('Restart the rebuilt app to verify it.')
    expect(bridge.unlockCalls()).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(bridge.calls.filter(c => c.call === 'window_session').length).toBe(2))
    expect(bridge.unlockCalls()).toHaveLength(0)
  })
})
