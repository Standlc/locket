// @vitest-environment jsdom
/** The Agent skill section of the project settings (src/window/ui/ProjectSettings.tsx), in the whole page over a stub bridge. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createElement } from 'react'
import { afterEach, expect, it } from 'vitest'
import type { BridgeCall, BridgeReply, ProjectSummary } from '../../src/protocol.js'
import { App } from '../../src/window/ui/App.js'
import type { Bridge } from '../../src/window/ui/bridge.js'

afterEach(cleanup)

const project: ProjectSummary = { id: 'p1', name: 'api', scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }],
  environments: [{ name: 'prod' }], default_env: 'prod', created_at: '2026-01-01T00:00:00Z', matchesCaller: false, entries: [] }
const status = { type: 'status', version: 1, vaultExists: true, vaultFormat: 2, unlocked: true, grants: [], tokens: [], pid: 1,
  settings: {}, protectors: ['passphrase'], helper: null, watch: 'off', startedFrom: 'cli', peerIdentity: 'kernel' }

it('the Settings button installs the skill for this project and reports each outcome', async () => {
  const calls: BridgeCall[] = []
  let reply: BridgeReply = { ok: true }
  const bridge: Bridge = {
    subscribe: () => () => undefined,
    async call(c): Promise<BridgeReply> {
      if (c.call === 'ready') return { ok: true, selection: { kind: 'project', projectId: 'p1' } }
      if (c.call === 'window_session') return { ok: true, session: { unlocked: true, available: true, expiresAt: null } }
      if (c.call === 'request' && c.body.type === 'status') return { ok: true, response: status as never }
      if (c.call === 'request' && c.body.type === 'list') return { ok: true, response: { type: 'list', projects: [project], resolved: { kind: 'none' } } as never }
      if (c.call === 'install_agent_skill') { calls.push(c); return reply }
      return { ok: true }
    },
  }
  render(createElement(App, { bridge, pollMs: 0 }))
  await waitFor(() => screen.getByTestId('project-settings'))
  fireEvent.click(screen.getByTestId('project-settings'))
  const install = async (next: BridgeReply): Promise<void> => {
    const count = calls.length
    reply = next
    fireEvent.click(screen.getByRole('button', { name: 'Add agent skill…' }))
    await waitFor(() => expect(calls).toHaveLength(count + 1))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Add agent skill…' }) as HTMLButtonElement).disabled).toBe(false))
  }
  const installed = (created: number): BridgeReply => ({ ok: true, response: { type: 'skill_installed', directory: '/src/api', created } })
  const shown = (): string => screen.getByRole('dialog').textContent ?? ''

  await install(installed(6))
  expect(calls).toEqual([{ call: 'install_agent_skill', projectId: 'p1' }])
  expect(shown()).toContain('Agent skill added to /src/api. Commit the skill files to share them with your team.')
  await install(installed(0))
  expect(shown()).toContain('Already installed in /src/api.')
  expect(shown()).not.toContain('Commit the skill files')
  await install({ ok: false, cancelled: true })
  expect(shown()).not.toContain('/src/api')
  await install({ ok: false, error: { code: 'exists', message: 'stub: a different skill', hints: [] } })
  expect(document.body.textContent).toContain('stub: a different skill')
  expect(shown()).not.toContain('/src/api')
})
