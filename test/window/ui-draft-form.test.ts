// @vitest-environment jsdom
/**
 * The window page (src/window/ui/App.tsx, rendered in jsdom against a stub bridge): a selection from the host that
 * arrives while a draft's Add-secret or new-environment form is open waits until the form closes. The form keeps what
 * the user typed, a save goes to the scope the user saw, and the new draft follows once the form is closed.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import type { BridgeCall, BridgeEvent, BridgeReply, ProjectSummary } from '../../src/protocol.js'
import type { ScopeRule, WindowSelection } from '../../src/types.js'
import { App } from '../../src/window/ui/App.js'
import type { Bridge } from '../../src/window/ui/bridge.js'

afterEach(cleanup)

const web: ScopeRule = { kind: 'repo', identity: 'dir:/Users/me/src/web' }
const payload: ScopeRule = { kind: 'repo', identity: 'dir:/Users/me/Downloads/payload' }

const status = { type: 'status', version: 1, vaultExists: true, vaultFormat: 2, unlocked: true, grants: [], tokens: [], pid: 1,
  settings: {}, protectors: ['passphrase'], helper: null, watch: 'off', startedFrom: 'cli', peerIdentity: 'kernel' }

const saved = (id: string, name: string, scope: ScopeRule): ProjectSummary => ({ id, name, scopes: [scope],
  environments: [{ name: 'prod' }], default_env: 'prod', created_at: '2026-01-01T00:00:00Z', matchesCaller: false, entries: [] })

/** A host that opens the window on a draft for `web`, with `projects` saved, and fails a save while `saves` says so. */
function stubHost(saves: { ok: boolean }, projects: ProjectSummary[] = []) {
  const listeners: ((event: BridgeEvent) => void)[] = []
  const calls: BridgeCall[] = []
  const bridge: Bridge = {
    subscribe(fn) {
      listeners.push(fn)
      return () => { listeners.splice(listeners.indexOf(fn), 1) }
    },
    async call(c): Promise<BridgeReply> {
      calls.push(c)
      if (c.call === 'ready') return { ok: true, selection: { kind: 'create', name: 'web', scope: web } }
      if (c.call === 'window_session') return { ok: true, session: { unlocked: true, available: true, expiresAt: null } }
      if (c.call === 'set_value') {
        if (!saves.ok) return { ok: false, error: { code: 'internal', message: 'stub: not saved', hints: [] } }
        if (!('create' in c.project)) throw new Error('expected a draft save')
        const project: ProjectSummary = { ...saved('p1', c.project.create.name, web), scopes: c.project.create.scopes,
          entries: [{ id: 'e1', env: c.env, name: c.name, kind: 'value', created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z' }] as never }
        projects.push(project)
        return { ok: true, response: { type: 'project', project } }
      }
      if (c.call === 'request' && c.body.type === 'status') return { ok: true, response: status as never }
      if (c.call === 'request' && c.body.type === 'list') return { ok: true, response: { type: 'list', projects: [...projects], resolved: { kind: 'none' } } as never }
      return { ok: true }
    },
  }
  const select = async (selection: WindowSelection): Promise<void> => {
    await act(async () => { for (const fn of [...listeners]) fn({ event: 'select', selection }) })
  }
  return { bridge, calls, select }
}

const byTestId = (id: string): HTMLElement => screen.getByTestId(id)
const value = (id: string): string => (byTestId(id) as HTMLInputElement).value
const scopeBadge = (): string | null => byTestId('project-scope').textContent

async function openAddSecret(): Promise<void> {
  await waitFor(() => expect(value('draft-name')).toBe('web'))
  fireEvent.click(byTestId('add-secret'))
  await waitFor(() => byTestId('add-form'))
  fireEvent.change(byTestId('add-name'), { target: { value: 'API_KEY' } })
  fireEvent.change(byTestId('add-value'), { target: { value: 's3cret' } })
}

describe('a selection while a draft form is open', () => {
  it('waits: the Add-secret form keeps what was typed and the scope it shows; Cancel lets the new draft in', async () => {
    const host = stubHost({ ok: false })
    render(createElement(App, { bridge: host.bridge, pollMs: 0 }))
    await openAddSecret()
    await host.select({ kind: 'create', name: 'payload', scope: payload })
    expect(value('add-name')).toBe('API_KEY')
    expect(value('add-value')).toBe('s3cret')
    expect(byTestId('draft-target').textContent).toBe('Creates the project web for /Users/me/src/web with this secret.')
    expect(scopeBadge()).toBe('/Users/me/src/web')
    // A save that fails keeps the form, with the error inside it; the selection still waits.
    fireEvent.click(byTestId('add-enter-value'))
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('stub: not saved'))
    expect(screen.getByRole('dialog').contains(byTestId('add-form'))).toBe(true)
    expect(host.calls.filter(c => c.call === 'set_value').map(c => c.call === 'set_value' && c.project))
      .toEqual([{ create: { name: 'web', scopes: [web] } }])
    expect(value('add-value')).toBe('s3cret')
    fireEvent.click(byTestId('add-cancel'))
    await waitFor(() => expect(scopeBadge()).toBe('/Users/me/Downloads/payload'))
    expect(screen.queryByTestId('add-form')).toBeNull()
    expect(value('draft-name')).toBe('payload')
  })

  it('waits for the new-environment form too', async () => {
    const host = stubHost({ ok: false })
    render(createElement(App, { bridge: host.bridge, pollMs: 0 }))
    await waitFor(() => expect(value('draft-name')).toBe('web'))
    fireEvent.click(byTestId('add-env'))
    await waitFor(() => byTestId('new-env-input'))
    fireEvent.change(byTestId('new-env-input'), { target: { value: 'staging' } })
    await host.select({ kind: 'create', name: 'payload', scope: payload })
    expect(value('new-env-input')).toBe('staging')
    expect(byTestId('draft-target').textContent).toBe('Creates the project web for /Users/me/src/web with this environment.')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(scopeBadge()).toBe('/Users/me/Downloads/payload'))
  })

  it('a save goes to the scope the user saw; the waiting draft follows', async () => {
    const host = stubHost({ ok: true })
    render(createElement(App, { bridge: host.bridge, pollMs: 0 }))
    await openAddSecret()
    await host.select({ kind: 'create', name: 'payload', scope: payload })
    fireEvent.click(byTestId('add-enter-value'))
    await waitFor(() => expect(scopeBadge()).toBe('/Users/me/Downloads/payload'))
    expect(host.calls.filter(c => c.call === 'set_value').map(c => c.call === 'set_value' && c.project))
      .toEqual([{ create: { name: 'web', scopes: [web] } }])
    expect(value('draft-name')).toBe('payload')
  })

  it('a saved project chosen by `locket` waits too, then opens', async () => {
    const host = stubHost({ ok: false }, [saved('p0', 'api', { kind: 'repo', identity: 'github.com/acme/api' })])
    render(createElement(App, { bridge: host.bridge, pollMs: 0 }))
    await openAddSecret()
    await host.select({ kind: 'project', projectId: 'p0' })
    expect(value('add-value')).toBe('s3cret')
    expect(value('draft-name')).toBe('web')
    fireEvent.click(byTestId('add-cancel'))
    await waitFor(() => expect(byTestId('project-name').textContent).toBe('api'))
  })

  it('with no form open, a suggestion for another scope replaces the draft at once', async () => {
    const host = stubHost({ ok: false })
    render(createElement(App, { bridge: host.bridge, pollMs: 0 }))
    await waitFor(() => expect(value('draft-name')).toBe('web'))
    await host.select({ kind: 'create', name: 'payload', scope: payload })
    await waitFor(() => expect(scopeBadge()).toBe('/Users/me/Downloads/payload'))
  })
})
