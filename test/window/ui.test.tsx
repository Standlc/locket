// @vitest-environment jsdom
/**
 * The window UI (src/window/ui) under jsdom with a fake bridge: selection, the draft project and draft tab flows,
 * + New project with choose_folder, tabs and entries, Sessions, setup, the migration notice, the agent being down,
 * error and cancelled replies, the approval overlay, and explicitly approved inline/edit reveals. Authentication
 * secrets never reach the DOM or replies. New user-entered drafts cross to native only on Save.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type {
  BridgeCall, BridgeEvent, BridgeReply, GrantView, ProjectSummary, StatusResponse, TokenView, WindowRequestBody,
} from '../../src/protocol.js'
import type { WindowSelection } from '../../src/types.js'
import { App } from '../../src/window/ui/App.js'
import type { Bridge } from '../../src/window/ui/bridge.js'

const NOW = Date.parse('2026-11-08T10:00:00.000Z')
const API = '11111111-1111-4111-8111-111111111111'
const BILLING = '22222222-2222-4222-8222-222222222222'
const GLOBAL = '44444444-4444-4444-8444-444444444444'
/** The fake stored value is returned only through an explicitly approved reveal. */
const FAKE_VALUE = 'postgres://app:FAKE-VALUE-7f3a9c@db.internal/api'
const DRAFT_VALUE = 'typed-new-secret-exactly'
const PASSPHRASE = 'correct horse battery staple (test)'
const TOKEN = 'lst_FAKETOKENfaketokenFAKETOKENfaketokenFAKE0'
const SECRETS = [FAKE_VALUE, Buffer.from(FAKE_VALUE).toString('base64'), PASSPHRASE, TOKEN]

let seq = 0
const entry = (env: string, name: string, masking: 'masked' | 'too_short' = 'masked', notes?: string) => ({
  id: `e${++seq}`, env, name, kind: 'value' as const, created_at: '', updated_at: '', masking,
  ...(notes !== undefined ? { notes } : {}),
})

function world(): ProjectSummary[] {
  return [
    { id: API, name: 'api', scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }], environments: [{ name: 'prod' }, { name: 'staging' }],
      default_env: 'staging', created_at: '', matchesCaller: false,
      entries: [entry('prod', 'PSQL_URL', 'masked', 'primary database'), entry('prod', 'TLS_CERT'), entry('staging', 'PSQL_URL'), entry('staging', 'PIN', 'too_short')] },
    { id: BILLING, name: 'billing', scopes: [{ kind: 'repo', identity: 'github.com/acme/billing' }], environments: [{ name: 'prod' }],
      default_env: null, created_at: '', matchesCaller: false, entries: [entry('prod', 'INVOICE_KEY')] },
    { id: GLOBAL, name: 'global', scopes: [{ kind: 'repo', identity: 'github.com/acme/global' }], environments: [{ name: 'prod' }], default_env: null, created_at: '', matchesCaller: true,
      entries: [entry('prod', 'OPENAI_API_KEY')] },
  ]
}

const GRANT: GrantView = { id: 'g-1', kind: 'run', project: { id: API, name: 'api' }, env: 'staging', names: ['PSQL_URL'], until: 'time',
  created_at: NOW, expires_at: NOW + 3_600_000, requester: 'secrets ← zsh ← iTerm2' }
const TOKEN_VIEW: TokenView = { id: 't-1', project: { id: API, name: 'api' }, env: 'staging', names: ['PSQL_URL'], requested: ['PSQL_URL', 'STRIPE_KEY'],
  label: 'claude: fix tests', root: { pid: 4242, name: 'claude', path: '/Users/me/.local/share/claude/versions/2.1.319' }, agent: 'claude (4242)',
  until: 'session', created_at: NOW, expires_at: null }

function status(over: Partial<StatusResponse> = {}): StatusResponse {
  return {
    type: 'status', version: 2, vaultExists: true, vaultFormat: 2, unlocked: false, grants: [GRANT], tokens: [TOKEN_VIEW], pid: 1,
    settings: { lock_on_sleep: true, agent_idle_minutes: 30, clipboard_clear_seconds: 30, agent_executables: [], agent_env_markers: [] },
    protectors: ['passphrase'], helper: null, watch: 'unavailable', startedFrom: 'gui', peerIdentity: 'none', ...over,
  }
}

type Handler = (c: BridgeCall) => BridgeReply | undefined | Promise<BridgeReply | undefined>

/**
 * A fake host. Authentication stays native; only explicit reveal calls can return the fake stored value.
 * Diagnostics redact revealed text, as the real host does.
 */
class FakeBridge implements Bridge {
  calls: BridgeCall[] = []
  replies: BridgeReply[] = []
  events: BridgeEvent[] = []
  projects = world()
  status = status()
  selection: WindowSelection = { kind: 'project', projectId: API }
  handlers: Handler[] = []
  importFile: { name: string; text: string } | null = { name: '.env.local', text: 'PSQL_URL="  imported database  "\nPIN=4321\nNEW_TOKEN=new-file-token\nSKIP_ME=omit-this-value' }
  nativeSaw: string[] = []
  private sink: ((e: BridgeEvent) => void) | null = null

  subscribe(fn: (e: BridgeEvent) => void): () => void {
    this.sink = fn
    return () => { this.sink = null }
  }

  emit(e: BridgeEvent): void {
    this.events.push(e)
    act(() => { this.sink?.(e) })
  }

  async call(c: BridgeCall): Promise<BridgeReply> {
    this.calls.push(structuredClone(c))
    const r = await this.answer(c)
    this.replies.push(structuredClone(r.ok ? { ...r,
      ...(r.editValue !== undefined ? { editValue: '[redacted]' } : {}),
      ...(r.revealedValue !== undefined ? { revealedValue: '[redacted]' } : {}),
    } : r))
    return r
  }

  requests(type: string): WindowRequestBody[] {
    return this.calls.filter((c): c is Extract<BridgeCall, { call: 'request' }> => c.call === 'request' && c.body.type === type).map(c => c.body)
  }

  of<K extends BridgeCall['call']>(k: K): Extract<BridgeCall, { call: K }>[] {
    return this.calls.filter(c => c.call === k) as Extract<BridgeCall, { call: K }>[]
  }

  private project(p: ProjectSummary): BridgeReply {
    return { ok: true, response: { type: 'project', project: p } }
  }

  private async answer(c: BridgeCall): Promise<BridgeReply> {
    for (const h of this.handlers) {
      const r = await h(c)
      if (r !== undefined) return r
    }
    switch (c.call) {
      case 'ready': return { ok: true, selection: this.selection }
      case 'window_session': return { ok: true, session: { unlocked: true, available: true, expiresAt: null } }
      case 'remember_selection': return { ok: true }
      case 'reveal': return { ok: true, revealedValue: FAKE_VALUE, hidesInSeconds: 5 }
      case 'copy':
        return { ok: true, response: { type: 'copied', project: { id: c.projectId, name: 'api' }, env: c.env, name: c.name, clearsInSeconds: 30 }, clearsInSeconds: 30 }
      case 'reveal_edit_value': return { ok: true, editValue: FAKE_VALUE }
      case 'copy_name':
        return { ok: true }
      case 'setup':
        this.nativeSaw.push(PASSPHRASE)
        this.status = status({ grants: [], tokens: [] })
        this.projects = []
        return { ok: true, response: { type: 'setup', touch_id: 'unavailable' } }
      case 'choose_folder':
        return { ok: true, response: { type: 'dir', dir: '/Users/me/src/newthing', repo: { identity: 'github.com/acme/newthing', commonDir: '/Users/me/src/newthing/.git', root: '/Users/me/src/newthing' },
          suggestion: { name: 'newthing', scope: { kind: 'repo', identity: 'github.com/acme/newthing' } }, resolved: { kind: 'none', create: null } } }
      case 'choose_import_file':
        return this.importFile === null ? { ok: false, cancelled: true } : { ok: true, importFile: { ...this.importFile } }
      case 'import_values': {
        const p = this.projects.find(project => project.id === c.projectId)
        if (p === undefined) return { ok: false, error: { code: 'not_found', message: 'no such project', hints: [] } }
        const created: string[] = []
        const updated: string[] = []
        for (const imported of c.entries) {
          const existing = p.entries.find(e => e.env === c.env && e.name === imported.name)
          if (existing) updated.push(imported.name)
          else { p.entries.push(entry(c.env, imported.name)); created.push(imported.name) }
          this.nativeSaw.push(imported.value)
        }
        return { ok: true, response: { type: 'project', project: p, imported: { created, updated } } }
      }
      case 'edit_entry': {
        const p = this.projects.find(p => p.id === c.projectId)!
        const e = p.entries.find(e => e.env === c.env && e.name === c.name)!
        if (c.toName !== undefined) e.name = c.toName
        if (c.toEnv !== undefined) e.env = c.toEnv
        if (c.value !== undefined) this.nativeSaw.push(c.value)
        return this.project(p)
      }
      case 'set_value': {
        this.nativeSaw.push(c.value)
        let p: ProjectSummary | undefined
        if ('id' in c.project) {
          const id = c.project.id
          p = this.projects.find(x => x.id === id)
        } else {
          p = { id: `new-${++seq}`, name: c.project.create.name, scopes: c.project.create.scopes, environments: [{ name: 'prod' }], default_env: null,
                created_at: '', matchesCaller: false, entries: [] }
          this.projects.push(p)
        }
        if (p === undefined) return { ok: false, error: { code: 'not_found', message: 'no such project', hints: [] } }
        if (c.createEnv && !p.environments.some(e => e.name === c.env)) p.environments.push({ name: c.env })
        p.entries.push(entry(c.env, c.name))
        return this.project(p)
      }
      case 'request': {
        const b = c.body
        switch (b.type) {
          case 'status': return { ok: true, response: this.status }
          case 'list': return { ok: true, response: { type: 'list', projects: this.projects, resolved: { kind: 'none', create: null } } }
          case 'grants_list': return { ok: true, response: { type: 'grants', grants: this.status.grants, tokens: this.status.tokens } }
          case 'grant_revoke':
            this.status = { ...this.status, grants: this.status.grants.filter(g => g.id !== b.id), tokens: this.status.tokens.filter(t => t.id !== b.id) }
            return { ok: true, response: { type: 'revoked', count: 1 } }
          case 'lock': {
            const n = this.status.grants.length + this.status.tokens.length
            this.status = { ...this.status, grants: [], tokens: [] }
            return { ok: true, response: { type: 'revoked', count: n } }
          }
          case 'project_add': {
            const p: ProjectSummary = { id: `new-${++seq}`, name: b.name, scopes: b.scopes ?? [], environments: [{ name: 'prod' }], default_env: null,
                                        created_at: '', matchesCaller: false, entries: [] }
            this.projects.push(p)
            return this.project(p)
          }
          case 'env_add': {
            const ref = b.project
            let p = this.projects.find(x => ref !== undefined && 'id' in ref && x.id === ref.id)
            const create = b.create?.project
            if (p === undefined && typeof create === 'object') {
              p = { id: `new-${++seq}`, name: create.name, scopes: create.scopes, environments: [{ name: 'prod' }], default_env: null,
                created_at: '', matchesCaller: false, entries: [] }
              this.projects.push(p)
            }
            if (p === undefined) return { ok: false, error: { code: 'not_found', message: 'no such project', hints: [] } }
            p.environments.push({ name: b.name })
            return this.project(p)
          }
          case 'env_default': {
            const ref = b.project
            const p = this.projects.find(x => ref !== undefined && 'id' in ref && x.id === ref.id)!
            p.default_env = b.env
            return this.project(p)
          }
          case 'env_remove': {
            const ref = b.project
            const p = this.projects.find(x => ref !== undefined && 'id' in ref && x.id === ref.id)!
            p.environments = p.environments.filter(e => e.name !== b.name)
            p.entries = p.entries.filter(e => e.env !== b.name)
            if (p.default_env === b.name) p.default_env = null
            return this.project(p)
          }
          case 'env_rename': {
            const ref = b.project
            const p = this.projects.find(x => ref !== undefined && 'id' in ref && x.id === ref.id)!
            const environment = p.environments.find(e => e.name === b.from)!
            environment.name = b.to
            for (const e of p.entries) if (e.env === b.from) e.env = b.to
            if (p.default_env === b.from) p.default_env = b.to
            return this.project(p)
          }
          case 'remove': {
            const ref = b.project
            const p = this.projects.find(x => ref !== undefined && 'id' in ref && x.id === ref.id)!
            p.entries = p.entries.filter(e => !(e.env === b.env && e.name === b.name))
            return this.project(p)
          }
          default: {
            const ref = 'project' in b ? b.project : undefined
            const p = this.projects.find(x => ref !== undefined && 'id' in ref && x.id === ref.id)
            return p ? this.project(p) : { ok: true, response: { type: 'ok' } }
          }
        }
      }
    }
  }
}

function setup(over: (b: FakeBridge) => void = () => undefined): FakeBridge {
  const b = new FakeBridge()
  over(b)
  render(<App bridge={b} pollMs={0} now={() => NOW} />)
  return b
}

async function submitAddedSecret(): Promise<void> {
  const input = screen.getByTestId('add-value') as HTMLInputElement
  if (!input.value) fireEvent.change(input, { target: { value: DRAFT_VALUE } })
  const save = screen.getByRole('button', { name: 'Save secret', exact: true }) as HTMLButtonElement
  await waitFor(() => expect(save.disabled).toBe(false))
  fireEvent.click(save)
}

async function chooseAddEnvironment(name: string): Promise<void> {
  const trigger = screen.getByRole('combobox', { name: 'Environment' })
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  const option = await screen.findByRole('option', { name, exact: true })
  act(() => option.focus())
  fireEvent.keyDown(option, { key: 'Enter' })
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  expect(trigger.textContent).toBe(name)
}

function noSecrets(b: FakeBridge): void {
  const dom = document.documentElement.outerHTML
  for (const s of SECRETS) {
    expect(dom).not.toContain(s)
    expect(JSON.stringify(b.replies)).not.toContain(s)
    expect(JSON.stringify(b.events)).not.toContain(s)
    expect(JSON.stringify(b.calls)).not.toContain(s)
  }
  // Only explicitly entered/imported drafts may be sent as values on their dedicated save calls.
  for (const call of b.calls) {
    const outbound = call.call === 'set_value' || call.call === 'edit_entry' ? { ...call, value: undefined }
      : call.call === 'import_values' ? { ...call, entries: call.entries.map(({ name }) => ({ name })) } : call
    expect(JSON.stringify(outbound)).not.toMatch(/"(value|values|passphrase|auth|grant|caller|token)":/)
  }
}

const header = (): string | null => screen.queryByTestId('project-name')?.textContent ?? null

// jsdom does not implement layout scrolling; Radix scrolls the focused menu/select item into view.
beforeAll(() => { HTMLElement.prototype.scrollIntoView ??= () => undefined })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('selection', () => {
  it('opens on the project the host selected, with its default environment', async () => {
    const b = setup(x => { x.selection = { kind: 'project', projectId: BILLING } })
    await waitFor(() => expect(header()).toBe('billing'))
    expect(b.of('ready')).toHaveLength(1)
    b.emit({ event: 'select', selection: { kind: 'project', projectId: API } })
    await waitFor(() => expect(header()).toBe('api'))
    expect(screen.getByRole('tab', { name: 'staging', selected: true })).toBeTruthy()
    expect(screen.queryByTestId('default-env')).toBeNull()
    expect(screen.getByRole('tab', { name: 'staging' }).querySelector('.tab-default')?.textContent).toBe('(default)')
  })

  it.each([null, 'prod'])('labels the sole environment as default without redundant settings (summary default: %s)', async defaultEnv => {
    setup(x => {
      x.selection = { kind: 'project', projectId: BILLING }
      x.projects.find(p => p.id === BILLING)!.default_env = defaultEnv
    })
    await waitFor(() => expect(header()).toBe('billing'))
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    expect(screen.queryByTestId('default-env')).toBeNull()
    expect(screen.getByRole('tab', { name: 'prod' }).querySelector('.tab-default')?.textContent).toBe('(default)')
    fireEvent.click(screen.getByTestId('project-settings'))
    const settings = screen.getByRole('dialog', { name: 'billing settings' })
    expect(within(settings).queryByRole('combobox', { name: 'Default environment' })).toBeNull()
    expect(within(settings).queryByText('Default environment')).toBeNull()
    expect(within(settings).queryByText('Default', { exact: true })).toBeNull()
    expect(within(settings).getByText('prod', { selector: '.settings-summary .mono' })).toBeTruthy()
  })

  it('shows default controls when a second environment is added and hides them when only one remains', async () => {
    const b = setup(x => { x.selection = { kind: 'project', projectId: BILLING } })
    await waitFor(() => expect(header()).toBe('billing'))
    expect(screen.queryByTestId('default-env')).toBeNull()
    fireEvent.click(screen.getByTestId('add-env'))
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'preview' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add', exact: true }))
    await waitFor(() => expect(screen.getByRole('tab', { name: 'preview', selected: true })).toBeTruthy())
    expect(screen.queryByTestId('default-env')).toBeNull()
    expect(document.querySelector('.tab-default')).toBeNull()
    fireEvent.click(screen.getByTestId('project-settings'))
    const settings = screen.getByRole('dialog', { name: 'billing settings' })
    expect(within(settings).getByRole('combobox', { name: 'Default environment' })).toBeTruthy()
    const summary = within(settings).getByText('preview', { selector: '.settings-summary .mono' }).closest('summary')!
    fireEvent.click(summary)
    fireEvent.click(within(summary.closest('details')!).getByRole('button', { name: 'Remove', exact: true }))
    fireEvent.click(within(screen.getByRole('alertdialog', { name: 'Remove preview?' })).getByRole('button', { name: 'Remove', exact: true }))
    await waitFor(() => expect(within(settings).queryByRole('combobox', { name: 'Default environment' })).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(within(settings).getByRole('button', { name: 'Done', exact: true })))
    expect(b.requests('env_remove')).toEqual([{ type: 'env_remove', project: { id: BILLING }, name: 'preview', deleteEntries: false }])
    fireEvent.click(within(settings).getByRole('button', { name: 'Done', exact: true }))
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    expect(screen.queryByTestId('default-env')).toBeNull()
    expect(screen.getByRole('tab', { name: 'prod' }).querySelector('.tab-default')?.textContent).toBe('(default)')
  })

  it('`last` without a remembered project shows the first one; a click remembers it', async () => {
    const b = setup(x => { x.selection = { kind: 'last' } })
    await waitFor(() => expect(header()).toBe('api'))
    const sidebar = screen.getByRole('complementary')
    expect(within(sidebar).queryByRole('searchbox')).toBeNull()
    expect(within(sidebar).queryByText('Load Secrets')).toBeNull()
    expect(within(sidebar).getByText('Projects', { exact: true })).toBeTruthy()
    expect(sidebar.querySelector('[data-project] svg')).toBeNull()
    fireEvent.click(screen.getByText('billing'))
    await waitFor(() => expect(header()).toBe('billing'))
    expect(b.of('remember_selection')).toEqual([{ call: 'remember_selection', projectId: BILLING }])
  })


})

describe('the draft project of a repo without one', () => {
  it('shows the draft name and unsaved state without repository text; nothing is sent before a save', async () => {
    const b = setup(x => { x.selection = { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } } })
    await waitFor(() => expect(within(screen.getByTestId('draft-entry')).getByText('web')).toBeTruthy())
    expect((screen.getByTestId('draft-name') as HTMLInputElement).value).toBe('web')
    expect(within(screen.getByTestId('project-pane')).queryByTitle('github.com/acme/web')).toBeNull()
    expect(screen.getByTestId('project-pane').querySelector('.meta')).toBeNull()
    expect(document.querySelector('.draft-notes')).toBeNull()
    expect(within(screen.getByTestId('draft-entry')).getByText('Draft')).toBeTruthy()
    const empty = within(screen.getByTestId('empty-tab'))
    expect(empty.getByText('This project hasn’t been saved yet. Add a secret to create it.')).toBeTruthy()
    expect(empty.getByRole('button', { name: 'Add secret' })).toBe(screen.getByTestId('add-secret'))
    expect(empty.getByRole('button', { name: 'Create project' })).toBeTruthy()
    expect(empty.getByRole('button', { name: 'Discard' })).toBeTruthy()
    expect(b.calls.filter(c => c.call !== 'ready' && !(c.call === 'window_session' && c.action === 'status') && !(c.call === 'request' && ['status', 'list'].includes(c.body.type)))).toEqual([])
  })

  it('adding an environment creates the suggested project and environment atomically before any secret is saved', async () => {
    const b = setup(x => { x.selection = { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } } })
    await waitFor(() => screen.getByTestId('draft-name'))
    fireEvent.change(screen.getByTestId('draft-name'), { target: { value: 'web-app' } })
    fireEvent.click(screen.getByTestId('add-env'))
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'staging' } })
    fireEvent.submit(screen.getByTestId('new-env-input').closest('form')!)
    await waitFor(() => expect(header()).toBe('web-app'))
    const created = b.projects.find(p => p.name === 'web-app')!
    expect(b.requests('env_add')).toEqual([{ type: 'env_add', name: 'staging', create: { project: {
      name: 'web-app', scopes: [{ kind: 'repo', identity: 'github.com/acme/web' }],
    } } }])
    expect(b.requests('project_add')).toEqual([])
    expect(b.of('set_value')).toEqual([])
    expect(created.environments).toEqual([{ name: 'prod' }, { name: 'staging' }])
    expect(created.entries).toEqual([])
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'staging', selected: true })))
    fireEvent.click(screen.getByTestId('add-secret'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'DATABASE_URL' } })
    await submitAddedSecret()
    await waitFor(() => expect(document.querySelector('[data-entry="DATABASE_URL"]')).toBeTruthy())
    expect(b.of('set_value')).toEqual([{
      call: 'set_value', project: { id: created.id },
      env: 'staging', name: 'DATABASE_URL', kind: 'value', replace: false, value: DRAFT_VALUE,
    }])
    expect(screen.queryByTestId('draft-entry')).toBeNull()
    expect(screen.getByRole('tab', { name: 'staging', selected: true })).toBeTruthy()
    expect(screen.queryByTestId('notice')).toBeNull()
    noSecrets(b)
  })

  it('Create project sends project_add with the scope; an invalid or taken name blocks it', async () => {
    const b = setup(x => { x.selection = { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } } })
    await waitFor(() => screen.getByTestId('draft-name'))
    fireEvent.change(screen.getByTestId('draft-name'), { target: { value: 'API' } })
    const error = screen.getByText('A project named API already exists')
    expect(screen.getByTestId('draft-name').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByTestId('draft-name').getAttribute('aria-describedby')).toBe(error.id)
    expect(error.id).not.toBe('')
    expect((screen.getByTestId('create-empty-project') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId('draft-name'), { target: { value: 'web' } })
    fireEvent.click(screen.getByTestId('create-empty-project'))
    await waitFor(() => expect(header()).toBe('web'))
    expect(b.requests('project_add')).toEqual([{ type: 'project_add', name: 'web', scopes: [{ kind: 'repo', identity: 'github.com/acme/web' }] }])
  })

  it('a CLI-suggested project still supports creating it together with its first secret', async () => {
    const b = setup(x => { x.selection = { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } } })
    await screen.findByTestId('draft-name')
    fireEvent.click(screen.getByTestId('add-secret'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'API_KEY' } })
    await submitAddedSecret()
    await waitFor(() => expect(header()).toBe('web'))
    expect(b.of('set_value')).toEqual([{ call: 'set_value', project: { create: {
      name: 'web', scopes: [{ kind: 'repo', identity: 'github.com/acme/web' }],
    } }, env: 'prod', name: 'API_KEY', kind: 'value', replace: false, value: DRAFT_VALUE }])
    expect(b.requests('project_add')).toEqual([])
    expect(screen.queryByTestId('draft-entry')).toBeNull()
    noSecrets(b)
  })
})

describe('environments and entries', () => {
  it('environment tabs use roving focus with Arrow keys, Home and End', async () => {
    setup(x => { x.projects.find(p => p.id === API)!.environments.push({ name: 'dev' }) })
    await waitFor(() => expect(header()).toBe('api'))
    const tab = (name: string): HTMLButtonElement => screen.getByRole('tab', { name }) as HTMLButtonElement
    const check = (name: string): void => {
      const selected = screen.getByRole('tab', { name, selected: true })
      expect(document.activeElement).toBe(selected)
      expect((selected as HTMLButtonElement).tabIndex).toBe(0)
      expect(screen.getAllByRole('tab').filter(t => t.tabIndex === 0)).toEqual([selected])
      const panel = screen.getByRole('tabpanel', { name })
      expect(selected.getAttribute('aria-controls')).toBe(panel.id)
      expect(panel.getAttribute('aria-labelledby')).toBe(selected.id)
    }
    tab('staging').focus()
    check('staging')
    fireEvent.keyDown(tab('staging'), { key: 'ArrowRight' })
    check('dev')
    fireEvent.keyDown(tab('dev'), { key: 'ArrowRight' })
    check('prod')
    fireEvent.keyDown(tab('prod'), { key: 'ArrowLeft' })
    check('dev')
    fireEvent.keyDown(tab('dev'), { key: 'Home' })
    check('prod')
    fireEvent.keyDown(tab('prod'), { key: 'End' })
    check('dev')
  })

  it('Add saves an environment immediately and later secrets use that existing environment', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('add-env'))
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'dev' } })
    fireEvent.submit(screen.getByTestId('new-env-input').closest('form')!)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'dev', selected: true })).toBeTruthy())
    expect(screen.queryByTestId('draft-tab')).toBeNull()
    expect(screen.queryByTestId('create-empty-env')).toBeNull()
    expect(b.requests('env_add')).toEqual([{ type: 'env_add', project: { id: API }, name: 'dev' }])
    fireEvent.click(screen.getByTestId('add-secret'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'SENTRY_DSN' } })
    await submitAddedSecret()
    await waitFor(() => expect(b.of('set_value')).toHaveLength(1))
    expect(b.of('set_value')[0]).toMatchObject({ project: { id: API }, env: 'dev', name: 'SENTRY_DSN', replace: false })
    expect(b.of('set_value')[0]).not.toHaveProperty('createEnv')

    fireEvent.click(screen.getByTestId('add-env'))
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'qa' } })
    fireEvent.submit(screen.getByTestId('new-env-input').closest('form')!)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'qa', selected: true })).toBeTruthy())
    expect(b.requests('env_add')).toEqual([
      { type: 'env_add', project: { id: API }, name: 'dev' },
      { type: 'env_add', project: { id: API }, name: 'qa' },
    ])
  })

  it('environment creation explains invalid names and restores focus on cancel or submit', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('add-env'))
    expect(screen.getByRole('dialog', { name: 'Add an environment' })).toBeTruthy()
    expect(document.activeElement).toBe(screen.getByTestId('new-env-input'))
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'All' } })
    const error = screen.getByText(/Lowercase letters/)
    expect(screen.getByTestId('new-env-input').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByTestId('new-env-input').getAttribute('aria-describedby')?.split(' ')).toContain(error.id)
    expect(error.id).not.toBe('')
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'all' } })
    expect(screen.getByText('“all” is reserved')).toBeTruthy()
    expect(b.requests('env_add')).toEqual([])
    fireEvent.keyDown(screen.getByTestId('new-env-input'), { key: 'Escape' })
    expect(screen.queryByTestId('new-env-input')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('add-env')))
    fireEvent.click(screen.getByTestId('add-env'))
    expect((screen.getByTestId('new-env-input') as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'dev' } })
    fireEvent.submit(screen.getByTestId('new-env-input').closest('form')!)
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'dev', selected: true })))
    expect(screen.queryByTestId('new-env-input')).toBeNull()
    expect(b.requests('env_add')).toEqual([{ type: 'env_add', project: { id: API }, name: 'dev' }])
  })

  it.each([false, true])('failed environment creation retains the modal and name for retry (CLI draft: %s)', async cliDraft => {
    const b = setup(x => {
      if (cliDraft) x.selection = { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } }
    })
    let fail = true
    b.handlers.push(c => c.call === 'request' && c.body.type === 'env_add' && fail
      ? { ok: false, error: { code: 'invalid_request', message: 'Environment could not be created.', hints: [] } } : undefined)
    await screen.findByTestId('project-pane')
    fireEvent.click(screen.getByTestId('add-env'))
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'qa' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add', exact: true }))
    const dialog = screen.getByRole('dialog', { name: 'Add an environment' })
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('Environment could not be created.'))
    expect((within(dialog).getByTestId('new-env-input') as HTMLInputElement).value).toBe('qa')
    expect(b.projects.every(p => p.environments.every(env => env.name !== 'qa'))).toBe(true)
    expect(b.projects.some(p => p.name === 'web')).toBe(false)
    fail = false
    fireEvent.click(within(dialog).getByRole('button', { name: 'Add', exact: true }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add an environment' })).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('tab', { name: 'qa', selected: true })))
    expect(header()).toBe(cliDraft ? 'web' : 'api')
    expect(b.requests('env_add')).toHaveLength(2)
    expect(b.requests('project_add')).toEqual([])
    expect(b.of('set_value')).toEqual([])
    noSecrets(b)
  })

  it('adding an environment elsewhere preserves an unrelated CLI project suggestion', async () => {
    const b = setup(x => { x.selection = { kind: 'create', name: 'web', scope: { kind: 'repo', identity: 'github.com/acme/web' } } })
    await screen.findByTestId('draft-entry')
    fireEvent.click(within(screen.getByRole('complementary')).getByText('api'))
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('add-env'))
    fireEvent.change(screen.getByTestId('new-env-input'), { target: { value: 'qa' } })
    fireEvent.click(screen.getByRole('button', { name: 'Add', exact: true }))
    await screen.findByRole('tab', { name: 'qa', selected: true })
    expect(within(screen.getByTestId('draft-entry')).getByText('web')).toBeTruthy()
    expect(b.projects.some(p => p.name === 'web')).toBe(false)
  })

  it.each(['Cancel', 'Escape'] as const)('Add environment %s discards its name and restores its trigger from any field', async dismissal => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    const trigger = screen.getByTestId('add-env')
    screen.getByTestId('sessions-entry').focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'Add an environment' })
    const form = within(dialog)
    fireEvent.change(form.getByTestId('new-env-input'), { target: { value: 'discarded' } })
    form.getByRole('button', { name: 'Add', exact: true }).focus()
    if (dismissal === 'Cancel') fireEvent.click(form.getByRole('button', { name: 'Cancel' }))
    else fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('tab', { name: 'discarded' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'staging', selected: true })).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    fireEvent.click(trigger)
    expect((screen.getByTestId('new-env-input') as HTMLInputElement).value).toBe('')
    expect(b.requests('env_add')).toEqual([])
  })

  it.each([
    { id: 'project-settings', title: 'api settings', close: 'Done' },
    { id: 'add-secret', title: 'Add a secret', close: 'Cancel' },
  ])('$title returns to its pointer trigger rather than a previously focused navigation button', async ({ id, title, close }) => {
    setup()
    await waitFor(() => expect(header()).toBe('api'))
    const trigger = screen.getByTestId(id)
    screen.getByTestId('sessions-entry').focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: title })
    fireEvent.click(within(dialog).getByRole('button', { name: close }))
    await waitFor(() => expect(document.activeElement).toBe(trigger))
  })

  it('reveals inline text and keeps masked copies authenticated with inline feedback', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByRole('tab', { name: 'prod' }))
    const secretRow = document.querySelector('[data-entry="TLS_CERT"]') as HTMLElement
    expect(within(secretRow).queryByText('File')).toBeNull()
    const copyButton = within(secretRow).getByRole('button', { name: 'Copy TLS_CERT', exact: true })
    const mask = copyButton.querySelector('.entry-copy-mask')!
    expect(mask.textContent).toBe('••••••••')
    expect(copyButton.querySelector('.lucide-copy')).not.toBeNull()
    expect(copyButton.querySelector('.entry-copy-label')).toBeNull()
    expect(mask.getAttribute('aria-hidden')).toBe('true')
    expect(within(secretRow).getAllByRole('button')).toHaveLength(4)
    expect(screen.queryByLabelText('hidden value')).toBeNull()
    expect(document.querySelector('.entry-icon, .entries-heading, .table-footer')).toBeNull()
    expect(screen.queryByText('Reveal and copy always ask for approval')).toBeNull()
    fireEvent.click(document.querySelector('[data-reveal="PSQL_URL"]')!)
    await waitFor(() => expect(b.of('reveal')).toHaveLength(1))
    expect(b.of('reveal')[0]).toEqual({ call: 'reveal', projectId: API, env: 'prod', name: 'PSQL_URL' })
    const revealed = await screen.findByText(FAKE_VALUE)
    expect(revealed.matches('input, textarea')).toBe(false)
    expect(revealed.textContent).toBe(FAKE_VALUE)
    expect(revealed.closest('[data-entry]')?.getAttribute('data-entry')).toBe('PSQL_URL')
    expect(revealed.closest('button')).toBe(screen.getByRole('button', { name: 'Copy PSQL_URL', exact: true }))
    expect(screen.getByRole('button', { name: 'Hide PSQL_URL' }).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Hide PSQL_URL' }))
    expect(screen.queryByText(FAKE_VALUE)).toBeNull()
    fireEvent.click(copyButton)
    await waitFor(() => expect(screen.getByTestId('app').getAttribute('aria-busy')).toBe('false'))
    expect(b.of('copy')).toEqual([{ call: 'copy', projectId: API, env: 'prod', name: 'TLS_CERT' }])
    await waitFor(() => expect(copyButton.querySelector('.lucide-check')).not.toBeNull())
    expect(mask.textContent).toBe('••••••••')
    expect(screen.queryByTestId('notice')).toBeNull()
    noSecrets(b)
  })

  it('copies only the displayed name through the host and shows a checkmark without entering a busy state', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    const button = screen.getByRole('button', { name: 'Copy name PSQL_URL' })
    act(() => button.focus())
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(button.querySelector('.lucide-copy')).not.toBeNull()
    fireEvent.click(button)
    expect(screen.getByTestId('app').getAttribute('aria-busy')).toBe('false')
    await waitFor(() => expect(button.querySelector('.lucide-check')).not.toBeNull())
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(b.of('copy_name')).toEqual([{ call: 'copy_name', name: 'PSQL_URL' }])
    expect(b.of('copy')).toEqual([])
    expect(b.of('reveal')).toEqual([])
    expect(screen.queryByTestId('notice')).toBeNull()
    noSecrets(b)
  })

  it('auto-hides inline values after 5 seconds and requires a fresh reveal each time', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reveal PSQL_URL' })) })
    expect(screen.getByText(FAKE_VALUE).textContent).toBe(FAKE_VALUE)
    act(() => { vi.advanceTimersByTime(4_999) })
    expect(screen.queryByText(FAKE_VALUE)).not.toBeNull()
    act(() => { vi.advanceTimersByTime(1) })
    expect(screen.queryByText(FAKE_VALUE)).toBeNull()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reveal PSQL_URL' })) })
    expect(b.of('reveal')).toHaveLength(2)
    fireEvent.click(screen.getByText(FAKE_VALUE))
    expect(screen.queryByText(FAKE_VALUE)).toBeNull()
    await act(async () => {})
    expect(b.of('copy')).toHaveLength(1)
    noSecrets(b)
  })

  it.each(['escape', 'blur', 'hidden', 'environment', 'project', 'lock', 'disconnect'] as const)(
    'clears inline values on %s', async reason => {
      const b = setup()
      await waitFor(() => expect(header()).toBe('api'))
      fireEvent.click(screen.getByRole('button', { name: 'Reveal PSQL_URL' }))
      await screen.findByText(FAKE_VALUE)
      if (reason === 'escape') fireEvent.keyDown(document, { key: 'Escape' })
      if (reason === 'blur') fireEvent.blur(window)
      if (reason === 'hidden') {
        vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        fireEvent(document, new Event('visibilitychange'))
      }
      if (reason === 'environment') fireEvent.click(screen.getByRole('tab', { name: 'prod' }))
      if (reason === 'project') b.emit({ event: 'select', selection: { kind: 'project', projectId: BILLING } })
      if (reason === 'lock') b.emit({ event: 'window_session', session: { unlocked: false, available: true, expiresAt: null } })
      if (reason === 'disconnect') b.emit({ event: 'agent', state: 'down' })
      expect(screen.queryByText(FAKE_VALUE)).toBeNull()
      noSecrets(b)
    },
  )

  it.each(['cancelled', 'denied'] as const)('keeps %s reveals masked', async reason => {
    const b = setup(b => b.handlers.push(c => c.call === 'reveal' ? reason === 'cancelled'
      ? { ok: false, cancelled: true }
      : { ok: false, error: { code: 'denied', message: 'Reveal was not authorized.', hints: [] } } : undefined))
    await waitFor(() => expect(header()).toBe('api'))
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Reveal PSQL_URL' })) })
    expect(screen.queryByText(FAKE_VALUE)).toBeNull()
    expect(b.of('reveal')).toHaveLength(1)
    if (reason === 'cancelled') expect(screen.queryByRole('alert')).toBeNull()
    else expect((await screen.findByRole('alert')).textContent).toContain('Reveal was not authorized.')
    noSecrets(b)
  })

  it.each(['environment', 'lock', 'hidden'] as const)('discards an approval reply after %s changes', async reason => {
    let finish!: (reply: BridgeReply) => void
    const pending = new Promise<BridgeReply>(resolve => { finish = resolve })
    const b = setup(b => b.handlers.push(c => c.call === 'reveal' ? pending : undefined))
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByRole('button', { name: 'Reveal PSQL_URL' }))
    if (reason === 'environment') fireEvent.click(screen.getByRole('tab', { name: 'prod' }))
    if (reason === 'lock') b.emit({ event: 'window_session', session: { unlocked: false, available: true, expiresAt: null } })
    if (reason === 'hidden') {
      vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
      fireEvent(document, new Event('visibilitychange'))
    }
    const reply: BridgeReply = { ok: true, revealedValue: FAKE_VALUE, hidesInSeconds: 5 }
    await act(async () => { finish(reply); await pending })
    expect(screen.queryByText(FAKE_VALUE)).toBeNull()
    expect(reply.revealedValue).toBe('')
    noSecrets(b)
  })

  it('preserves the full value behind the single-line text preview', async () => {
    const value = 'first line\n' + 'long-value'.repeat(1000) + '\nlast line'
    const b = setup(b => b.handlers.push(c => c.call === 'reveal' ? { ok: true, revealedValue: value, hidesInSeconds: 5 } : undefined))
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByRole('button', { name: 'Reveal PSQL_URL' }))
    const revealed = await screen.findByText(value, { normalizer: text => text })
    expect(revealed.matches('input, textarea')).toBe(false)
    expect(revealed.textContent).toBe(value)
    expect(b.of('edit_entry')).toEqual([])
  })

  it('hides saved notes, edits without overwriting notes, and confirms deletion', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByRole('tab', { name: 'prod' }))
    expect(screen.queryByText('primary database')).toBeNull()
    expect(document.querySelector('.entry-notes, [title="primary database"]')).toBeNull()
    fireEvent.keyDown(document.querySelector('[data-more="PSQL_URL"]')!, { key: 'ArrowDown' })
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual(['Edit', 'Delete'])
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    expect(screen.queryByLabelText(/Notes/)).toBeNull()
    const input = screen.getByLabelText('Value') as HTMLInputElement
    expect(input.type).toBe('password')
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(screen.getByLabelText('Name'))
    expect((screen.getByTestId('edit-save') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(input.closest('form')!)
    expect(b.of('edit_entry')).toEqual([])
    fireEvent.change(screen.getByTestId('edit-value'), { target: { value: DRAFT_VALUE } })
    fireEvent.click(screen.getByTestId('edit-save'))
    await waitFor(() => expect(b.of('edit_entry')).toHaveLength(1))
    expect(b.of('edit_entry')[0]).toEqual({ call: 'edit_entry', projectId: API, env: 'prod', name: 'PSQL_URL', value: DRAFT_VALUE })
    expect(b.requests('update_entry')).toEqual([])

    fireEvent.keyDown(document.querySelector('[data-more="TLS_CERT"]')!, { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    expect(b.requests('remove')).toEqual([])
    const confirmation = screen.getByRole('alertdialog')
    expect(document.activeElement).toBe(within(confirmation).getByRole('button', { name: 'Cancel' }))
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(b.requests('remove')).toEqual([{ type: 'remove', project: { id: API }, env: 'prod', name: 'TLS_CERT' }]))
    await waitFor(() => expect(document.querySelector('[data-entry="TLS_CERT"]')).toBeNull())
    noSecrets(b)
  })

  it('keeps a failed deletion open with an inline error and closes after a successful retry', async () => {
    const b = setup()
    let fail = true
    b.handlers.push(c => c.call === 'request' && c.body.type === 'remove' && fail
      ? { ok: false, error: { code: 'denied', message: 'Secret deletion was denied.', hints: [] } } : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.keyDown(document.querySelector('[data-more="PSQL_URL"]')!, { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }))
    const dialog = screen.getByRole('alertdialog', { name: 'Delete PSQL_URL?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    const error = await within(dialog).findByRole('alert')
    expect(error.textContent).toContain('Secret deletion was denied.')
    expect(error.dataset['slot']).toBe('alert')
    expect(document.querySelector('[data-sonner-toaster]')).toBeNull()
    expect(document.querySelector('[data-entry="PSQL_URL"]')).toBeTruthy()
    fail = false
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(document.querySelector('[data-entry="PSQL_URL"]')).toBeNull()
    expect(b.requests('remove')).toHaveLength(2)
    noSecrets(b)
  })

  it('an existing name is refused in the add form; an error reply shows its message and hints; a cancelled one shows nothing', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('add-secret'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'PSQL_URL' } })
    const error = screen.getByText('PSQL_URL already exists in staging; use Edit to change it')
    expect(screen.getByTestId('add-name').getAttribute('aria-invalid')).toBe('true')
    expect(screen.getByTestId('add-name').getAttribute('aria-describedby')).toBe(error.id)
    expect(error.id).not.toBe('')
    expect((screen.getByTestId('add-enter-value') as HTMLButtonElement).disabled).toBe(true)

    b.handlers.push(c => (c.call === 'set_value' ? { ok: false, cancelled: true } : undefined))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'NEW_ONE' } })
    await submitAddedSecret()
    await waitFor(() => expect(b.of('set_value')).toHaveLength(1))
    expect(screen.queryByTestId('notice')).toBeNull()
    expect(screen.getByTestId('add-form')).toBeTruthy()             // still open: nothing was saved

    b.handlers.unshift(c => (c.call === 'set_value'
      ? { ok: false, error: { code: 'denied', message: 'the approval was denied in the panel', hints: ['secrets add NEW_ONE --env staging  # try again'] } }
      : undefined))
    await submitAddedSecret()
    await waitFor(() => expect(screen.getByTestId('notice').textContent).toContain('the approval was denied in the panel'))
    const retained = screen.getByRole('dialog', { name: 'Add a secret' })
    expect(within(retained).getByRole('alert').textContent).toContain('the approval was denied in the panel')
    expect((within(retained).getByTestId('add-name') as HTMLInputElement).value).toBe('NEW_ONE')
    expect(screen.getByText('secrets add NEW_ONE --env staging')).toBeTruthy()
    expect(screen.getByTestId('notice').getAttribute('role')).toBe('alert')
    expect((screen.getByTestId('add-value') as HTMLInputElement).value).toBe(DRAFT_VALUE)
    expect(b.of('set_value').map(call => call.value)).toEqual([DRAFT_VALUE, DRAFT_VALUE])
    b.handlers.length = 0
    await submitAddedSecret()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    noSecrets(b)
  })

  it('checks duplicate names in the chosen environment, preserves the draft and saves there without changing the default', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('add-secret'))
    expect(screen.getByRole('combobox', { name: 'Environment' }).textContent).toBe('staging')
    expect(document.activeElement).toBe(screen.getByTestId('add-name'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'PIN' } })
    fireEvent.change(screen.getByTestId('add-value'), { target: { value: DRAFT_VALUE } })
    expect(screen.getByText('PIN already exists in staging; use Edit to change it')).toBeTruthy()
    const save = screen.getByRole('button', { name: 'Save secret' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    await chooseAddEnvironment('prod')
    expect(screen.queryByText(/already exists/)).toBeNull()
    expect(save.disabled).toBe(false)
    expect((screen.getByTestId('add-name') as HTMLInputElement).value).toBe('PIN')
    expect((screen.getByTestId('add-value') as HTMLInputElement).value).toBe(DRAFT_VALUE)
    await chooseAddEnvironment('staging')
    expect(save.disabled).toBe(true)
    await chooseAddEnvironment('prod')
    expect(b.of('set_value')).toEqual([])
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('set_value')).toEqual([{ call: 'set_value', project: { id: API }, env: 'prod', name: 'PIN', kind: 'value',
      replace: false, value: DRAFT_VALUE }])
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    expect(document.querySelector('[data-entry="PIN"]')).toBeTruthy()
    expect(b.requests('env_default')).toEqual([])
    expect(b.projects.find(p => p.id === API)?.default_env).toBe('staging')
    noSecrets(b)
  })

  it('starts on the viewed environment and cancellation leaves the tab unchanged and discards the draft', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByRole('tab', { name: 'prod' }))
    fireEvent.click(screen.getByTestId('add-secret'))
    expect(screen.getByRole('combobox', { name: 'Environment' }).textContent).toBe('prod')
    await chooseAddEnvironment('staging')
    fireEvent.change(screen.getByTestId('add-value'), { target: { value: DRAFT_VALUE } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    fireEvent.click(screen.getByTestId('add-secret'))
    expect(screen.getByRole('combobox', { name: 'Environment' }).textContent).toBe('prod')
    expect((screen.getByTestId('add-value') as HTMLInputElement).value).toBe('')
    expect(b.of('set_value')).toEqual([])
    noSecrets(b)
  })

  it('requires a new choice if the selected environment is removed while adding a secret', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('add-secret'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'NEW_TOKEN' } })
    fireEvent.change(screen.getByTestId('add-value'), { target: { value: DRAFT_VALUE } })
    b.projects = b.projects.map(p => p.id === API ? { ...p, environments: [{ name: 'prod' }], default_env: null,
      entries: p.entries.filter(e => e.env === 'prod') } : p)
    b.emit({ event: 'agent', state: 'up' })
    await screen.findByText('Choose an environment')
    const save = screen.getByRole('button', { name: 'Save secret' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('add-form'))
    expect(b.of('set_value')).toEqual([])
    expect((screen.getByTestId('add-value') as HTMLInputElement).value).toBe(DRAFT_VALUE)
    await chooseAddEnvironment('prod')
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('set_value')[0]).toMatchObject({ env: 'prod', name: 'NEW_TOKEN', value: DRAFT_VALUE })
    noSecrets(b)
  })

  it('adds a secret with a normal password input and sends its exact draft only on Save', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('add-secret'))
    const dialog = screen.getByRole('dialog', { name: 'Add a secret' })
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(within(dialog).queryByLabelText(/Notes/)).toBeNull()
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'INLINE_SECRET' } })
    const input = screen.getByLabelText('Value') as HTMLInputElement
    expect(input.type).toBe('password')
    expect((screen.getByRole('button', { name: 'Save secret' }) as HTMLButtonElement).disabled).toBe(true)
    const draft = '  typed:秘密 value  '
    fireEvent.change(input, { target: { value: draft } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Show value' }))
    expect(input.type).toBe('text')
    expect(input.value).toBe(draft)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hide value' }))
    expect(input.type).toBe('password')
    expect(b.of('set_value')).toEqual([])
    fireEvent.submit(screen.getByTestId('add-form'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('set_value')).toEqual([{ call: 'set_value', project: { id: API }, env: 'staging', name: 'INLINE_SECRET', kind: 'value',
      replace: false, value: draft }])
    expect(document.documentElement.outerHTML).not.toContain(draft)
    expect(JSON.stringify(b.replies)).not.toContain(draft)
    noSecrets(b)
  })

  it('keeps app events subscribed while editing and clears the draft on cancellation or lock', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    const trigger = screen.getByTestId('add-secret')
    fireEvent.click(trigger)
    fireEvent.change(screen.getByTestId('add-value'), { target: { value: DRAFT_VALUE } })
    b.emit({ event: 'approval', state: 'waiting' })
    expect(screen.getByTestId('approval')).toBeTruthy()
    b.emit({ event: 'approval', state: 'done' })
    expect(screen.queryByTestId('approval')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    fireEvent.click(trigger)
    expect((screen.getByTestId('add-value') as HTMLInputElement).value).toBe('')
    fireEvent.change(screen.getByTestId('add-value'), { target: { value: DRAFT_VALUE } })
    b.emit({ event: 'window_session', session: { available: true, unlocked: false, expiresAt: null } })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.documentElement.outerHTML).not.toContain(DRAFT_VALUE)
    expect(b.of('set_value')).toEqual([])
    noSecrets(b)
  })

  it.each([
    { input: 'edit-value', value: DRAFT_VALUE },
    { input: 'edit-name', value: 'RENAMED_URL' },
  ])('$input retains its draft after cancelled or denied approval and closes on successful retry', async ({ input, value }) => {
    const b = setup()
    let outcome: 'cancelled' | 'denied' | 'success' = 'cancelled'
    const attempts = () => b.of('edit_entry')
    b.handlers.push(c => c.call === 'edit_entry'
      ? outcome === 'cancelled' ? { ok: false, cancelled: true }
        : outcome === 'denied' ? { ok: false, error: { code: 'denied', message: 'Approval denied; your draft is still here.', hints: [] } } : undefined
      : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.keyDown(document.querySelector('[data-more="PSQL_URL"]')!, { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    fireEvent.change(screen.getByTestId(input), { target: { value } })
    const save = screen.getByRole('button', { name: 'Save', exact: true }) as HTMLButtonElement
    fireEvent.click(save)
    await waitFor(() => expect(save.disabled).toBe(false))
    expect(attempts()).toHaveLength(1)
    expect((screen.getByTestId(input) as HTMLInputElement).value).toBe(value)
    expect(screen.getByRole('dialog', { name: 'Edit secret' })).toBeTruthy()
    outcome = 'denied'
    fireEvent.click(save)
    const dialog = screen.getByRole('dialog', { name: 'Edit secret' })
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('Approval denied'))
    expect((within(dialog).getByTestId(input) as HTMLInputElement).value).toBe(value)
    outcome = 'success'
    fireEvent.click(save)
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit secret' })).toBeNull())
    expect(attempts()).toHaveLength(3)
    noSecrets(b)
  })

  it('clears an edit draft on cancellation and reopens with an empty password input', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.keyDown(document.querySelector('[data-more="PSQL_URL"]')!, { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    fireEvent.change(screen.getByTestId('edit-value'), { target: { value: DRAFT_VALUE } })
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    await screen.findByRole('button', { name: 'Hide value' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Edit secret' })).toBeNull())
    expect(document.documentElement.outerHTML).not.toContain(DRAFT_VALUE)
    fireEvent.keyDown(document.querySelector('[data-more="PSQL_URL"]')!, { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    const input = screen.getByLabelText('Value') as HTMLInputElement
    expect(input.type).toBe('password')
    expect(input.value).toBe('')
    expect(b.of('edit_entry')).toEqual([])
    noSecrets(b)
  })
})

describe('combined secret editing', () => {
  async function open(name = 'PSQL_URL'): Promise<HTMLElement> {
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.keyDown(screen.getByRole('button', { name: `More for ${name}` }), { key: 'ArrowDown' })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }))
    return screen.getByRole('dialog', { name: 'Edit secret' })
  }
  const save = () => screen.getByRole('button', { name: 'Save', exact: true }) as HTMLButtonElement

  it('enables Save only for valid changes, restores its disabled state on revert, and rejects destination collisions', async () => {
    const b = setup()
    await open()
    const name = screen.getByLabelText('Name')
    const value = screen.getByLabelText('Value')
    expect(save().disabled).toBe(true)
    expect(b.of('reveal_edit_value')).toEqual([])
    fireEvent.change(name, { target: { value: 'RENAMED' } })
    expect(save().disabled).toBe(false)
    fireEvent.change(name, { target: { value: 'PSQL_URL' } })
    expect(save().disabled).toBe(true)
    fireEvent.change(value, { target: { value: 'replacement' } })
    expect(save().disabled).toBe(false)
    fireEvent.change(value, { target: { value: '' } })
    expect(save().disabled).toBe(true)
    await chooseAddEnvironment('prod')
    expect(screen.getByText('PSQL_URL already exists in prod')).toBeTruthy()
    expect(save().disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('edit-form'))
    expect(b.of('edit_entry')).toEqual([])
    fireEvent.change(name, { target: { value: 'NEW_NAME' } })
    expect(save().disabled).toBe(false)
    fireEvent.change(name, { target: { value: 'bad-name' } })
    expect(save().disabled).toBe(true)
    fireEvent.change(name, { target: { value: 'PSQL_URL' } })
    await chooseAddEnvironment('staging')
    expect(save().disabled).toBe(true)
    noSecrets(b)
  })

  it.each(['name', 'environment', 'all'] as const)('saves %s changes in one call and follows the saved environment', async change => {
    const b = setup()
    const original = structuredClone(b.projects[0]!.entries.find(e => e.name === 'PIN')!)
    await open('PIN')
    if (change !== 'environment') fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'NEW_PIN' } })
    if (change !== 'name') await chooseAddEnvironment('prod')
    if (change === 'all') fireEvent.change(screen.getByLabelText('Value'), { target: { value: 'new-pin-value' } })
    fireEvent.click(save())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('edit_entry')).toEqual([{ call: 'edit_entry', projectId: API, env: 'staging', name: 'PIN',
      ...(change !== 'environment' ? { toName: 'NEW_PIN' } : {}),
      ...(change !== 'name' ? { toEnv: 'prod' } : {}),
      ...(change === 'all' ? { value: 'new-pin-value' } : {}),
    }])
    expect(b.projects[0]!.entries.filter(e => e.id === original.id)).toHaveLength(1)
    expect(screen.getByRole('tab', { name: change === 'name' ? 'staging' : 'prod', selected: true })).toBeTruthy()
    expect(b.of('reveal_edit_value')).toEqual([])
    noSecrets(b)
  })

  it('requires approval on every reveal, keeps cancelled or denied values hidden, and detects edits against the revealed original', async () => {
    const b = setup()
    let outcome: 'cancelled' | 'denied' | 'success' = 'cancelled'
    b.handlers.push(c => c.call === 'reveal_edit_value' ? outcome === 'cancelled' ? { ok: false, cancelled: true }
      : outcome === 'denied' ? { ok: false, error: { code: 'denied', message: 'Reveal denied', hints: [] } } : undefined : undefined)
    await open()
    const input = screen.getByLabelText('Value') as HTMLInputElement
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    await waitFor(() => expect((screen.getByRole('button', { name: 'Show value' }) as HTMLButtonElement).disabled).toBe(false))
    expect(input.type).toBe('password')
    expect(input.value).toBe('')
    outcome = 'denied'
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    await screen.findByText('Reveal denied')
    expect(input.value).toBe('')
    outcome = 'success'
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    await waitFor(() => expect(input.type).toBe('text'))
    expect(input.value).toBe(FAKE_VALUE)
    expect(save().disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'edited-value' } })
    expect(save().disabled).toBe(false)
    fireEvent.change(input, { target: { value: FAKE_VALUE } })
    expect(save().disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Hide value' }))
    expect(input.type).toBe('password')
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    await waitFor(() => expect(input.type).toBe('text'))
    expect(b.of('reveal_edit_value')).toHaveLength(4)
    expect(b.of('reveal_edit_value')[0]).toEqual({ call: 'reveal_edit_value', projectId: API, env: 'staging', name: 'PSQL_URL' })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    noSecrets(b)
  })

  it('edits revealed multiline values without losing line breaks and allows clearing the value', async () => {
    const b = setup(x => x.handlers.push(c => c.call === 'reveal_edit_value' ? { ok: true, editValue: 'line one\nline two' } : undefined))
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    await screen.findByRole('button', { name: 'Hide value' })
    const input = screen.getByLabelText('Value') as HTMLTextAreaElement
    expect(input.tagName).toBe('TEXTAREA')
    expect(input.value).toBe('line one\nline two')
    expect(save().disabled).toBe(true)
    fireEvent.change(input, { target: { value: '' } })
    expect(save().disabled).toBe(false)
    fireEvent.click(save())
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('edit_entry')[0]?.value).toBe('')
    noSecrets(b)
  })

  it('discards a pending reveal if the app locks before approval finishes', async () => {
    let finish!: (reply: BridgeReply) => void
    const pending = new Promise<BridgeReply>(resolve => { finish = resolve })
    let locked = false
    const b = setup(x => x.handlers.push(c => c.call === 'reveal_edit_value' ? pending
      : c.call === 'window_session' && locked ? { ok: true, session: { available: true, unlocked: false, expiresAt: null } } : undefined))
    await open()
    fireEvent.click(screen.getByRole('button', { name: 'Show value' }))
    await waitFor(() => expect(b.of('reveal_edit_value')).toHaveLength(1))
    locked = true
    b.emit({ event: 'window_session', session: { available: true, unlocked: false, expiresAt: null } })
    await act(async () => { finish({ ok: true, editValue: FAKE_VALUE }); await pending })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByTestId('window-locked')).toBeTruthy()
    noSecrets(b)
  })
})

describe('file import', () => {
  const rowFor = (name: string): HTMLElement => {
    const list = screen.getByRole('list', { name: 'Secrets to import' })
    const row = within(list).getAllByRole('listitem').find(element => (within(element).getByLabelText('Name') as HTMLInputElement).value === name)
    if (!row) throw new Error(`Missing import row ${name}`)
    return row
  }
  const openImport = async (): Promise<HTMLElement> => {
    fireEvent.click(screen.getByTestId('import-secrets'))
    return screen.findByRole('dialog', { name: 'Import secrets' })
  }

  it('opens the picker from the project toolbar, updates overwrite warnings by environment and submits edited rows atomically', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    const importButton = screen.getByRole('button', { name: 'Import', exact: true })
    const addButton = screen.getByRole('button', { name: 'Add secret', exact: true })
    expect(importButton.compareDocumentPosition(addButton) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0)
    const dialog = await openImport()
    expect(b.of('choose_import_file')).toEqual([{ call: 'choose_import_file', projectId: API }])
    expect(within(dialog).getByText('.env.local')).toBeTruthy()
    expect(within(dialog).getByRole('status').textContent).toBe('2 already exist')
    expect(within(dialog).getByRole('combobox', { name: 'Environment' }).textContent).toBe('staging')
    expect(within(rowFor('PSQL_URL')).getByText('This secret already exists in staging and will be overwritten.')).toBeTruthy()
    expect(within(rowFor('PIN')).getByText('This secret already exists in staging and will be overwritten.')).toBeTruthy()
    expect(within(rowFor('NEW_TOKEN')).queryByText(/will be overwritten/)).toBeNull()
    expect((within(rowFor('PSQL_URL')).getByLabelText('Value') as HTMLInputElement).type).toBe('password')
    expect(b.of('import_values')).toEqual([])
    expect(b.of('set_value')).toEqual([])

    await chooseAddEnvironment('prod')
    expect(within(dialog).getByRole('status').textContent).toBe('1 already exists')
    expect(within(rowFor('PIN')).queryByText(/will be overwritten/)).toBeNull()
    expect(within(rowFor('PSQL_URL')).getByText('This secret already exists in prod and will be overwritten.')).toBeTruthy()
    fireEvent.change(within(rowFor('NEW_TOKEN')).getByLabelText('Name'), { target: { value: 'EDITED_TOKEN' } })
    fireEvent.change(within(rowFor('EDITED_TOKEN')).getByLabelText('Value'), { target: { value: '  edited exactly  ' } })
    fireEvent.click(within(rowFor('SKIP_ME')).getByRole('button', { name: 'Remove SKIP_ME from import' }))
    expect(within(screen.getByRole('list', { name: 'Secrets to import' })).getAllByRole('listitem')).toHaveLength(3)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 3 secrets' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('import_values')).toEqual([{ call: 'import_values', projectId: API, env: 'prod', entries: [
      { name: 'PSQL_URL', value: '  imported database  ' }, { name: 'PIN', value: '4321' }, { name: 'EDITED_TOKEN', value: '  edited exactly  ' },
    ] }])
    expect(b.of('set_value')).toEqual([])
    expect(b.nativeSaw).not.toContain('omit-this-value')
    expect(b.projects.find(p => p.id === API)?.entries.find(e => e.env === 'prod' && e.name === 'PSQL_URL')?.notes).toBe('primary database')
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    expect(b.requests('env_default')).toEqual([])
    expect(document.documentElement.outerHTML).not.toContain('  edited exactly  ')
    noSecrets(b)
  })

  it('cancels the picker quietly and defaults each new preview to the currently viewed environment', async () => {
    const b = setup(x => { x.importFile = null })
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByRole('tab', { name: 'prod' }))
    fireEvent.click(screen.getByTestId('import-secrets'))
    await waitFor(() => expect((screen.getByTestId('import-secrets') as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByTestId('notice')).toBeNull()
    b.importFile = { name: '.env', text: 'NEW_ONE=cancelled-file-draft' }
    let dialog = await openImport()
    expect(within(dialog).getByRole('combobox', { name: 'Environment' }).textContent).toBe('prod')
    await chooseAddEnvironment('staging')
    fireEvent.change(within(rowFor('NEW_ONE')).getByLabelText('Value'), { target: { value: 'changed-draft' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    expect(document.documentElement.outerHTML).not.toContain('changed-draft')
    dialog = await openImport()
    expect(within(dialog).getByRole('combobox', { name: 'Environment' }).textContent).toBe('prod')
    expect((within(rowFor('NEW_ONE')).getByLabelText('Value') as HTMLInputElement).value).toBe('cancelled-file-draft')
    expect(b.of('import_values')).toEqual([])
    noSecrets(b)
  })

  it.each([
    ['# empty file', 'nothing to import'],
    ['NEW_ONE="PRIVATE_IMPORT_CONTENT', 'never closes'],
    ['PRIVATE_IMPORT_CONTENT\nNEW_ONE=value', 'expected NAME=value on line 1'],
  ])('shows a safe parse error without opening a preview or writing for %j', async (text, message) => {
    const b = setup(x => { x.importFile = { name: '.env', text } })
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('import-secrets'))
    await waitFor(() => expect(screen.getByTestId('notice').textContent).toContain(message))
    expect(screen.queryByRole('dialog', { name: 'Import secrets' })).toBeNull()
    expect(screen.getByTestId('notice').textContent).not.toContain('PRIVATE_IMPORT_CONTENT')
    expect(b.of('import_values')).toEqual([])
    expect(b.of('set_value')).toEqual([])
    noSecrets(b)
  })

  it('skips empty values while preserving whitespace, multiline drafts and last-value-wins parsing', async () => {
    const multiline = '  first line\nsecond line  '
    const b = setup(x => { x.importFile = { name: '.env', text: 'EMPTY=\nMULTILINE="  first line\nsecond line  "\nDUPLICATE=old\nDUPLICATE=" final "\nSPACES="   "' } })
    await waitFor(() => expect(header()).toBe('api'))
    const dialog = await openImport()
    expect(within(screen.getByRole('list', { name: 'Secrets to import' })).getAllByRole('listitem')).toHaveLength(4)
    expect((within(rowFor('EMPTY')).getByLabelText('Value') as HTMLInputElement).value).toBe('')
    expect(within(rowFor('EMPTY')).getByText('This secret is empty. Add a value to import it.')).toBeTruthy()
    const field = within(rowFor('MULTILINE')).getByLabelText('Value') as HTMLTextAreaElement
    expect(field.tagName).toBe('TEXTAREA')
    expect(field.value).toBe(multiline)
    fireEvent.click(within(rowFor('MULTILINE')).getByRole('button', { name: 'Show value' }))
    expect(field.value).toBe(multiline)
    fireEvent.click(within(rowFor('MULTILINE')).getByRole('button', { name: 'Hide value' }))
    expect(field.value).toBe(multiline)
    expect((within(rowFor('DUPLICATE')).getByLabelText('Value') as HTMLInputElement).value).toBe(' final ')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 3 secrets' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('import_values')).toEqual([{ call: 'import_values', projectId: API, env: 'staging', entries: [
      { name: 'MULTILINE', value: multiline }, { name: 'DUPLICATE', value: ' final ' }, { name: 'SPACES', value: '   ' },
    ] }])
    expect(document.documentElement.outerHTML).not.toContain('first line')
    noSecrets(b)
  })

  it('excludes empty existing secrets from the batch and does not claim they will be overwritten', async () => {
    const b = setup(x => { x.importFile = { name: '.env', text: 'PSQL_URL=\nNEW_ONE=ready-to-import' } })
    await waitFor(() => expect(header()).toBe('api'))
    const dialog = await openImport()
    const existing = structuredClone(b.projects.find(p => p.id === API)?.entries.find(e => e.env === 'staging' && e.name === 'PSQL_URL'))
    expect(within(rowFor('PSQL_URL')).getByText('This secret is empty. Add a value to import it.')).toBeTruthy()
    expect(within(rowFor('PSQL_URL')).queryByText(/will be overwritten/)).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 1 secret' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('import_values')).toEqual([{ call: 'import_values', projectId: API, env: 'staging', entries: [
      { name: 'NEW_ONE', value: 'ready-to-import' },
    ] }])
    expect(b.projects.find(p => p.id === API)?.entries.find(e => e.env === 'staging' && e.name === 'PSQL_URL')).toEqual(existing)
    noSecrets(b)
  })

  it('keeps empty rows editable and updates warnings, validation and the count as values change', async () => {
    const b = setup(x => { x.importFile = { name: '.env', text: 'PSQL_URL=\nNEW_ONE=' } })
    await waitFor(() => expect(header()).toBe('api'))
    const dialog = await openImport()
    const warning = 'This secret is empty. Add a value to import it.'
    const firstRow = rowFor('PSQL_URL')
    const secondRow = rowFor('NEW_ONE')
    const firstValue = within(firstRow).getByLabelText('Value')
    const secondValue = within(secondRow).getByLabelText('Value')
    expect(within(dialog).getAllByText(warning)).toHaveLength(2)
    expect(within(dialog).getByRole('status').textContent).toBe('2 empty')
    expect(document.getElementById(firstValue.getAttribute('aria-describedby')!)?.textContent).toBe(warning)
    expect((within(dialog).getByRole('button', { name: 'Import 0 secrets' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('import-form'))
    expect(b.of('import_values')).toEqual([])
    fireEvent.change(firstValue, { target: { value: 'filled-draft' } })
    expect(within(dialog).getByRole('status').textContent).toBe('1 already exists, 1 empty')
    expect(within(firstRow).queryByText(warning)).toBeNull()
    expect(within(firstRow).getByText('This secret already exists in staging and will be overwritten.')).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Import 1 secret' }) as HTMLButtonElement).disabled).toBe(false)
    // A skipped placeholder must not block the nonempty rows, even after editing its name.
    fireEvent.change(within(secondRow).getByLabelText('Name'), { target: { value: 'PSQL_URL' } })
    expect(within(dialog).queryByText('This name appears more than once in the import')).toBeNull()
    fireEvent.change(secondValue, { target: { value: 'second-draft' } })
    expect(within(dialog).getByRole('status').textContent).toBe('2 already exist')
    expect(within(dialog).getAllByText('This name appears more than once in the import')).toHaveLength(2)
    expect((within(dialog).getByRole('button', { name: 'Import 2 secrets' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(secondValue, { target: { value: '' } })
    expect(within(dialog).queryByText('This name appears more than once in the import')).toBeNull()
    fireEvent.change(firstValue, { target: { value: '' } })
    expect(within(dialog).queryByText(/will be overwritten/)).toBeNull()
    expect((within(dialog).getByRole('button', { name: 'Import 0 secrets' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(firstValue, { target: { value: 'final-draft' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 1 secret' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('import_values')).toEqual([{ call: 'import_values', projectId: API, env: 'staging', entries: [
      { name: 'PSQL_URL', value: 'final-draft' },
    ] }])
    noSecrets(b)
  })

  it.each(['\n', '\r\n', '\r'])('preserves exact multiline paste with %j and transfers focus and selection to the textarea', async newline => {
    const b = setup(x => { x.importFile = { name: '.env', text: 'NEW_ONE=before-replace-after' } })
    await waitFor(() => expect(header()).toBe('api'))
    const dialog = await openImport()
    const input = within(rowFor('NEW_ONE')).getByLabelText('Value') as HTMLInputElement
    expect(input.tagName).toBe('INPUT')
    act(() => input.focus())
    input.setSelectionRange(7, 14)
    const pasted = `  first${newline}second  `
    fireEvent.paste(input, { clipboardData: { getData: (type: string) => type === 'text/plain' ? pasted : '' } })
    const textarea = within(rowFor('NEW_ONE')).getByLabelText('Value') as HTMLTextAreaElement
    expect(textarea.tagName).toBe('TEXTAREA')
    const exactValue = `before-${pasted}-after`
    expect(textarea.value).toBe(exactValue.replace(/\r\n?/g, '\n'))
    await waitFor(() => expect(document.activeElement).toBe(textarea))
    const cursor = 7 + pasted.replace(/\r\n?/g, '\n').length
    expect(textarea.selectionStart).toBe(cursor)
    expect(textarea.selectionEnd).toBe(cursor)
    fireEvent.click(within(rowFor('NEW_ONE')).getByRole('button', { name: 'Show value' }))
    fireEvent.click(within(rowFor('NEW_ONE')).getByRole('button', { name: 'Hide value' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 1 secret' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('import_values')).toEqual([{ call: 'import_values', projectId: API, env: 'staging', entries: [
      { name: 'NEW_ONE', value: exactValue },
    ] }])
    noSecrets(b)
  })

  it.each(['initial', '"first\nsecond"'])('rejects an edited NUL value inline until corrected in %j', async initial => {
    const b = setup(x => { x.importFile = { name: '.env', text: `NEW_ONE=${initial}` } })
    await waitFor(() => expect(header()).toBe('api'))
    const dialog = await openImport()
    const field = within(rowFor('NEW_ONE')).getByLabelText('Value') as HTMLInputElement | HTMLTextAreaElement
    fireEvent.change(field, { target: { value: 'private\0draft' } })
    expect(field.getAttribute('aria-invalid')).toBe('true')
    const problem = document.getElementById(field.getAttribute('aria-describedby')!)
    expect(problem?.textContent).toBe('The value cannot contain a NUL character.')
    expect(problem?.textContent).not.toContain('private')
    expect((within(dialog).getByRole('button', { name: 'Import 1 secret' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('import-form'))
    expect(b.of('import_values')).toEqual([])
    fireEvent.change(field, { target: { value: '  corrected exactly  ' } })
    expect(field.getAttribute('aria-invalid')).toBe('false')
    expect(within(dialog).queryByText('The value cannot contain a NUL character.')).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 1 secret' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('import_values')).toEqual([{ call: 'import_values', projectId: API, env: 'staging', entries: [
      { name: 'NEW_ONE', value: '  corrected exactly  ' },
    ] }])
    noSecrets(b)
  })

  it('blocks duplicate edited names and an empty selection, and removes rows independently', async () => {
    const b = setup(x => { x.importFile = { name: '.env', text: 'FIRST=one\nSECOND=two' } })
    await waitFor(() => expect(header()).toBe('api'))
    const dialog = await openImport()
    fireEvent.change(within(rowFor('SECOND')).getByLabelText('Name'), { target: { value: 'FIRST' } })
    expect(within(dialog).getAllByText('This name appears more than once in the import')).toHaveLength(2)
    expect((within(dialog).getByRole('button', { name: 'Import 2 secrets' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('import-form'))
    expect(b.of('import_values')).toEqual([])
    fireEvent.click(within(dialog).getAllByRole('button', { name: 'Remove FIRST from import' })[1]!)
    expect(within(dialog).queryByText('This name appears more than once in the import')).toBeNull()
    expect((within(dialog).getByRole('button', { name: 'Import 1 secret' }) as HTMLButtonElement).disabled).toBe(false)
    expect((within(rowFor('FIRST')).getByLabelText('Value') as HTMLInputElement).value).toBe('one')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove FIRST from import' }))
    expect(within(dialog).getByText('No secrets selected')).toBeTruthy()
    expect((within(dialog).getByRole('button', { name: 'Import 0 secrets' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('import-form'))
    expect(b.of('import_values')).toEqual([])
    noSecrets(b)
  })

  it('keeps edited rows and environment after a failed save and succeeds on retry', async () => {
    const b = setup(x => { x.importFile = { name: '.env', text: 'NEW_ONE=old-draft' } })
    let fail = true
    b.handlers.push(c => c.call === 'import_values' && fail ? { ok: false, error: { code: 'io', message: 'The import could not be saved.', hints: [] } } : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    const dialog = await openImport()
    await chooseAddEnvironment('prod')
    fireEvent.change(within(rowFor('NEW_ONE')).getByLabelText('Value'), { target: { value: 'retained-import-draft' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 1 secret' }))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toContain('The import could not be saved.'))
    expect(within(dialog).getByRole('alert').dataset['slot']).toBe('alert')
    expect(document.querySelector('[data-sonner-toaster]')).toBeNull()
    expect(within(dialog).getByRole('combobox', { name: 'Environment' }).textContent).toBe('prod')
    expect((within(rowFor('NEW_ONE')).getByLabelText('Value') as HTMLInputElement).value).toBe('retained-import-draft')
    expect(b.projects.find(p => p.id === API)?.entries.some(e => e.name === 'NEW_ONE')).toBe(false)
    fail = false
    fireEvent.click(within(dialog).getByRole('button', { name: 'Import 1 secret' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(b.of('import_values')).toHaveLength(2)
    expect(b.of('import_values')[0]).toEqual(b.of('import_values')[1])
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    noSecrets(b)
  })

  it('clears the preview and its drafts when the app locks', async () => {
    const b = setup(x => { x.importFile = { name: '.env', text: 'NEW_ONE=locked-import-draft' } })
    await waitFor(() => expect(header()).toBe('api'))
    await openImport()
    fireEvent.click(within(rowFor('NEW_ONE')).getByRole('button', { name: 'Show value' }))
    b.emit({ event: 'window_session', session: { available: true, unlocked: false, expiresAt: null } })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.documentElement.outerHTML).not.toContain('locked-import-draft')
    expect(b.of('import_values')).toEqual([])
    noSecrets(b)
  })

  it('discards a pending picker reply after the app locks', async () => {
    let finish!: (reply: BridgeReply) => void
    const pending = new Promise<BridgeReply>(resolve => { finish = resolve })
    let locked = false
    const b = setup(x => x.handlers.push(c => c.call === 'choose_import_file' ? pending
      : c.call === 'window_session' && locked ? { ok: true, session: { available: true, unlocked: false, expiresAt: null } } : undefined))
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('import-secrets'))
    await waitFor(() => expect(b.of('choose_import_file')).toHaveLength(1))
    locked = true
    b.emit({ event: 'window_session', session: { available: true, unlocked: false, expiresAt: null } })
    await act(async () => { finish({ ok: true, importFile: { name: '.env', text: 'STALE=stale-picker-draft' } }); await pending })
    await waitFor(() => expect(screen.getByTestId('window-locked')).toBeTruthy())
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.documentElement.outerHTML).not.toContain('stale-picker-draft')
    expect(b.of('import_values')).toEqual([])
    noSecrets(b)
  })
})

describe('+ New project', () => {
  it.each(['Cancel', 'Escape'] as const)('%s closes the dialog without changing the current project and returns to its trigger', async dismissal => {
    const b = setup(x => { x.selection = { kind: 'project', projectId: BILLING } })
    await waitFor(() => expect(header()).toBe('billing'))
    const pane = screen.getByTestId('project-pane')
    const trigger = screen.getByTestId('new-project')
    screen.getByRole('tab', { name: 'prod' }).focus()
    // Safari pointer clicks do not automatically focus the clicked button.
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'New project' })
    expect(pane.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(dialog.getAttribute('aria-describedby')).toBeNull()
    expect(document.activeElement).toBe(within(dialog).getByTestId('choose-folder'))
    expect(screen.getByTestId('project-pane')).toBe(pane)
    expect(header()).toBe('billing')
    expect(b.of('remember_selection')).toEqual([])
    if (dismissal === 'Cancel') fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    else fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull()
    expect(screen.getByTestId('project-pane')).toBe(pane)
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(b.requests('project_add')).toEqual([])
    expect(b.of('set_value')).toEqual([])
    noSecrets(b)
  })

  it('keeps Sessions mounted behind the dialog and returns to it on cancel', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('sessions-entry'))
    const sessions = await screen.findByTestId('sessions')
    const trigger = screen.getByTestId('new-project')
    screen.getByTestId('lock').focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'New project' })
    expect(screen.getByTestId('sessions')).toBe(sessions)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull()
    expect(screen.getByTestId('sessions')).toBe(sessions)
    expect(screen.getByRole('heading', { name: 'Sessions' })).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(b.of('remember_selection')).toEqual([])
    expect(b.requests('project_add')).toEqual([])
    noSecrets(b)
  })

  it('opens from the empty-vault action and restores that trigger after closing', async () => {
    const b = setup(x => { x.projects = []; x.selection = { kind: 'last' } })
    const empty = await screen.findByTestId('empty-vault')
    const trigger = within(empty).getByRole('button', { name: 'New project' })
    screen.getByTestId('sessions-entry').focus()
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog', { name: 'New project' })
    expect(screen.getByTestId('empty-vault')).toBe(empty)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close dialog' }))
    expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull()
    expect(screen.getByTestId('empty-vault')).toBe(empty)
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(b.requests('project_add')).toEqual([])
  })

  it('discards a cancelled name and folder when reopened', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    const trigger = screen.getByTestId('new-project')
    fireEvent.click(trigger)
    fireEvent.click(screen.getByTestId('choose-folder'))
    await waitFor(() => expect((screen.getByTestId('new-name') as HTMLInputElement).value).toBe('newthing'))
    fireEvent.change(screen.getByTestId('new-name'), { target: { value: 'discarded-project' } })
    fireEvent.click(within(screen.getByRole('dialog', { name: 'New project' })).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    fireEvent.click(trigger)
    const reopened = screen.getByRole('dialog', { name: 'New project' })
    expect((within(reopened).getByTestId('new-name') as HTMLInputElement).value).toBe('')
    expect(within(reopened).getByTestId('chosen-dir').textContent).toBe('No folder chosen')
    expect(within(reopened).queryAllByRole('radio')).toEqual([])
    expect((within(reopened).getByRole('button', { name: 'Create project' }) as HTMLButtonElement).disabled).toBe(true)
    expect(b.of('choose_folder')).toHaveLength(1)
    expect(b.requests('project_add')).toEqual([])
    expect(b.of('set_value')).toEqual([])
    noSecrets(b)
  })

  it('chooses a folder, creates an empty project immediately, and selects its prod environment', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('new-project'))
    fireEvent.click(screen.getByTestId('choose-folder'))
    await waitFor(() => expect(screen.getByTestId('chosen-dir').textContent).toBe('/Users/me/src/newthing'))
    expect((screen.getByTestId('new-name') as HTMLInputElement).value).toBe('newthing')
    fireEvent.change(screen.getByTestId('new-name'), { target: { value: 'API' } })
    const nameError = screen.getByTestId('new-name').getAttribute('aria-describedby')!
    expect(screen.getByTestId('new-name').getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(nameError)?.textContent).toBe('A project named API already exists')
    expect((screen.getByTestId('new-continue') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByTestId('new-name'), { target: { value: 'newthing' } })
    expect(screen.queryAllByRole('radio')).toEqual([])
    expect(screen.queryByText('Where to use these secrets')).toBeNull()
    fireEvent.click(screen.getByTestId('new-continue'))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull())
    expect(screen.queryByTestId('new-project-form')).toBeNull()
    await waitFor(() => expect(header()).toBe('newthing'))
    const created = b.projects.find(p => p.name === 'newthing')!
    expect(created.environments).toEqual([{ name: 'prod' }])
    expect(created.entries).toEqual([])
    expect(screen.getByTestId('project-pane').dataset['draft']).toBeUndefined()
    expect(screen.queryByTestId('draft-entry')).toBeNull()
    expect(screen.getByRole('tab', { name: 'prod', selected: true })).toBeTruthy()
    expect(b.requests('project_add')).toEqual([{ type: 'project_add', name: 'newthing', scopes: [{ kind: 'repo', identity: 'github.com/acme/newthing' }] }])
    expect(b.of('remember_selection').at(-1)).toEqual({ call: 'remember_selection', projectId: created.id })
    expect(b.of('set_value')).toEqual([])
    fireEvent.click(screen.getByTestId('add-secret'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'KEY' } })
    await submitAddedSecret()
    await waitFor(() => expect(b.of('set_value')).toHaveLength(1))
    expect(b.of('set_value')[0]).toEqual({ call: 'set_value', project: { id: created.id },
      env: 'prod', name: 'KEY', kind: 'value', replace: false, value: DRAFT_VALUE })
    expect(b.of('choose_folder')).toHaveLength(1)
    noSecrets(b)
  })

  it('requires a chosen folder even when a project name is entered', async () => {
    const b = setup(x => { x.projects = []; x.selection = { kind: 'last' } })
    await screen.findByTestId('empty-vault')
    fireEvent.click(screen.getByTestId('new-project'))
    fireEvent.change(screen.getByTestId('new-name'), { target: { value: 'unattached' } })
    expect((screen.getByTestId('new-continue') as HTMLButtonElement).disabled).toBe(true)
    expect(screen.queryAllByRole('radio')).toEqual([])
    fireEvent.submit(screen.getByTestId('new-project-form'))
    expect(b.requests('project_add')).toEqual([])
  })

  it('creates a project before Git is initialized with a pending repository association', async () => {
    const b = setup()
    b.handlers.push(c => c.call === 'choose_folder' ? { ok: true, response: {
      type: 'dir', dir: '/Users/me/src/not-yet-git', repo: null,
      suggestion: { name: 'not-yet-git', scope: { kind: 'repo', identity: 'dir:/Users/me/src/not-yet-git/.git' } },
      resolved: { kind: 'none', create: null },
    } } : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('new-project'))
    fireEvent.click(screen.getByTestId('choose-folder'))
    await waitFor(() => expect(screen.getByTestId('chosen-dir').textContent).toBe('/Users/me/src/not-yet-git'))
    expect((screen.getByTestId('new-name') as HTMLInputElement).value).toBe('not-yet-git')
    expect(screen.queryAllByRole('radio')).toEqual([])
    fireEvent.click(screen.getByTestId('new-continue'))
    await waitFor(() => expect(header()).toBe('not-yet-git'))
    expect(b.requests('project_add')).toEqual([{ type: 'project_add', name: 'not-yet-git', scopes: [{ kind: 'repo', identity: 'dir:/Users/me/src/not-yet-git/.git' }] }])
    expect(screen.getByTestId('project-pane').querySelector('.meta')).toBeNull()
    expect(screen.getByTestId('project-pane').querySelector('.scope-label')).toBeNull()
  })

  it.each(['resolved', 'identity', 'common-dir'] as const)('blocks a repository already used by another project through %s', async match => {
    const b = setup(x => {
      if (match === 'common-dir') x.projects.find(p => p.id === API)!.scopes = [{ kind: 'repo', identity: 'dir:/Users/me/src/api/.git' }]
    })
    b.handlers.push(c => c.call === 'choose_folder' ? { ok: true, response: {
      type: 'dir', dir: '/Users/me/worktrees/api-feature',
      repo: { identity: match === 'identity' ? 'github.com/acme/api' : 'dir:/Users/me/src/api/.git', commonDir: '/Users/me/src/api/.git', root: '/Users/me/worktrees/api-feature' },
      suggestion: { name: 'api-feature', scope: { kind: 'repo', identity: 'dir:/Users/me/src/api/.git' } },
      resolved: match === 'resolved' ? { kind: 'project', projectId: API, rule: { kind: 'repo', identity: 'github.com/acme/api' }, create: null } : { kind: 'none', create: null },
    } } : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('new-project'))
    fireEvent.click(screen.getByTestId('choose-folder'))
    await screen.findByText('This repository already belongs to api.')
    expect((screen.getByTestId('new-continue') as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(screen.getByTestId('new-project-form'))
    expect(b.requests('project_add')).toEqual([])
  })

  it('a cancelled folder chooser changes nothing', async () => {
    const b = setup()
    b.handlers.push(c => (c.call === 'choose_folder' ? { ok: false, cancelled: true } : undefined))
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('new-project'))
    fireEvent.click(screen.getByTestId('choose-folder'))
    await waitFor(() => expect(b.of('choose_folder')).toHaveLength(1))
    expect(screen.getByTestId('chosen-dir').textContent).toBe('No folder chosen')
    expect(screen.queryByTestId('notice')).toBeNull()
  })

  it.each(['error', 'cancelled'] as const)('retains the new project form on %s and creates only after a successful retry', async failure => {
    const b = setup()
    let fail = true
    b.handlers.push(c => c.call === 'request' && c.body.type === 'project_add' && fail
      ? failure === 'cancelled' ? { ok: false, cancelled: true }
        : { ok: false, error: { code: 'invalid_request', message: 'Project creation failed.', hints: [] } }
      : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('new-project'))
    fireEvent.click(screen.getByTestId('choose-folder'))
    await waitFor(() => expect((screen.getByTestId('new-name') as HTMLInputElement).value).toBe('newthing'))
    fireEvent.change(screen.getByTestId('new-name'), { target: { value: 'my-new-project' } })
    const dialog = screen.getByRole('dialog', { name: 'New project' })
    const create = within(dialog).getByRole('button', { name: 'Create project' }) as HTMLButtonElement
    fireEvent.click(create)
    await waitFor(() => expect(create.disabled).toBe(false))
    expect(b.requests('project_add')).toHaveLength(1)
    expect(screen.getByRole('dialog', { name: 'New project' })).toBe(dialog)
    expect((within(dialog).getByTestId('new-name') as HTMLInputElement).value).toBe('my-new-project')
    expect(within(dialog).queryAllByRole('radio')).toEqual([])
    expect(within(dialog).getByTestId('chosen-dir').textContent).toBe('/Users/me/src/newthing')
    expect(header()).toBe('api')
    expect(b.projects.some(p => p.name === 'my-new-project')).toBe(false)
    if (failure === 'error') expect((await within(dialog).findByRole('alert')).textContent).toContain('Project creation failed.')
    fail = false
    fireEvent.click(create)
    await waitFor(() => expect(header()).toBe('my-new-project'))
    expect(screen.queryByRole('dialog', { name: 'New project' })).toBeNull()
    expect(b.projects.find(p => p.name === 'my-new-project')?.entries).toEqual([])
    expect(b.requests('project_add')).toHaveLength(2)
    expect(b.of('set_value')).toEqual([])
    noSecrets(b)
  })
})

describe('settings validation', () => {
  it('cancelling removal preserves the settings form, expanded environment, and initiating control', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('project-settings'))
    const settings = screen.getByRole('dialog', { name: 'api settings' })
    fireEvent.change(screen.getByTestId('settings-name'), { target: { value: 'unsaved-project-name' } })
    const summary = screen.getByText('prod', { selector: '.settings-summary .mono' }).closest('summary')!
    fireEvent.click(summary)
    const details = summary.closest('details')!
    const remove = within(details).getByRole('button', { name: 'Remove' })
    fireEvent.click(remove)
    const confirmation = screen.getByRole('alertdialog', { name: 'Remove prod?' })
    expect(settings.isConnected).toBe(true)
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(remove))
    expect(screen.getByRole('dialog', { name: 'api settings' })).toBe(settings)
    expect(details.open).toBe(true)
    expect((screen.getByTestId('settings-name') as HTMLInputElement).value).toBe('unsaved-project-name')
    expect(b.requests('env_remove')).toEqual([])
  })

  it.each([
    { trigger: 'Rename', input: 'New name', value: 'preview', request: 'env_rename', submit: 'Rename' },
    { trigger: 'Environment variable…', input: 'Variable for prod', value: 'APP_ENV', request: 'env_update', submit: 'Save' },
  ])('$trigger keeps a cancelled or denied draft and restores focus when explicitly cancelled', async ({ trigger, input, value, request, submit }) => {
    const b = setup()
    let denied = false
    b.handlers.push(c => c.call === 'request' && c.body.type === request
      ? denied ? { ok: false, error: { code: 'denied', message: 'Settings approval was denied.', hints: [] } } : { ok: false, cancelled: true }
      : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('project-settings'))
    const summary = screen.getByText('prod', { selector: '.settings-summary .mono' }).closest('summary')!
    fireEvent.click(summary)
    const environment = within(summary.closest('details')!)
    fireEvent.click(environment.getByRole('button', { name: trigger }))
    fireEvent.change(environment.getByRole('textbox', { name: input }), { target: { value } })
    const save = environment.getByRole('button', { name: submit }) as HTMLButtonElement
    fireEvent.click(save)
    await waitFor(() => expect(save.disabled).toBe(false))
    expect(b.requests(request)).toHaveLength(1)
    expect((environment.getByRole('textbox', { name: input }) as HTMLInputElement).value).toBe(value)
    denied = true
    fireEvent.click(save)
    await waitFor(() => expect(within(screen.getByRole('dialog', { name: 'api settings' })).getByRole('alert').textContent).toContain('Settings approval was denied'))
    expect((environment.getByRole('textbox', { name: input }) as HTMLInputElement).value).toBe(value)
    fireEvent.click(environment.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(document.activeElement).toBe(environment.getByRole('button', { name: trigger })))
    expect(environment.queryByRole('textbox')).toBeNull()
    noSecrets(b)
  })

  it('successful environment rename expands its new disclosure and restores the Rename action', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('project-settings'))
    const summary = screen.getByText('prod', { selector: '.settings-summary .mono' }).closest('summary')!
    fireEvent.click(summary)
    const environment = within(summary.closest('details')!)
    fireEvent.click(environment.getByRole('button', { name: 'Rename' }))
    fireEvent.change(environment.getByRole('textbox', { name: 'New name' }), { target: { value: 'production' } })
    fireEvent.click(environment.getByRole('button', { name: 'Rename' }))
    const renamed = await screen.findByText('production', { selector: '.settings-summary .mono' })
    const details = renamed.closest('details')!
    await waitFor(() => expect(document.activeElement).toBe(within(details).getByRole('button', { name: 'Rename' })))
    expect(details.open).toBe(true)
    expect(b.requests('env_rename')).toEqual([{ type: 'env_rename', project: { id: API }, from: 'prod', to: 'production' }])
  })

  it('keeps repository associations read-only, for every project', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('project-settings'))
    const settings = screen.getByRole('dialog', { name: 'api settings' })
    expect(within(settings).queryByText('Where this project loads')).toBeNull()
    expect(within(settings).queryByRole('button', { name: 'Add a folder…' })).toBeNull()
    expect(within(settings).queryAllByRole('radio')).toEqual([])
    expect(within(settings).getByRole('textbox', { name: 'Project name' })).toBeTruthy()
    expect(b.requests('scope_add')).toEqual([])
    expect(b.requests('scope_remove')).toEqual([])
    fireEvent.click(within(settings).getByRole('button', { name: 'Done' }))
    fireEvent.click(screen.getByText('global', { selector: '.project-name' }))
    await waitFor(() => expect(header()).toBe('global'))
    expect(screen.getByTestId('project-pane').querySelector('.meta')).toBeNull()
    expect(screen.getByTestId('project-pane').querySelector('.scope-label')).toBeNull()
    expect(document.querySelector('[data-entry="OPENAI_API_KEY"]')).toBeTruthy()
  })

  it('changes and clears the default environment through a keyboard-accessible select inside settings', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('project-settings'))
    const trigger = screen.getByRole('combobox', { name: 'Default environment' })
    expect(trigger.textContent).toBe('staging')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const prod = await screen.findByRole('option', { name: 'prod' })
    act(() => prod.focus())
    fireEvent.keyDown(prod, { key: 'Enter' })
    await waitFor(() => expect(b.requests('env_default')).toEqual([{ type: 'env_default', project: { id: API }, env: 'prod' }]))
    expect(trigger.textContent).toBe('prod')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const none = await screen.findByRole('option', { name: 'Always choose an environment' })
    act(() => none.focus())
    fireEvent.keyDown(none, { key: 'Enter' })
    await waitFor(() => expect(b.requests('env_default')[1]).toEqual({ type: 'env_default', project: { id: API }, env: null }))
    expect(trigger.textContent).toBe('Always choose an environment')
    fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    const option = await screen.findByRole('option', { name: 'prod' })
    fireEvent.keyDown(option, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
    expect(screen.getByRole('dialog', { name: 'api settings' })).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(trigger))
    expect(b.requests('env_default')).toHaveLength(2)
    noSecrets(b)
  })

  it('explains invalid project, environment and injected-variable names at their inputs', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('project-settings'))
    const describedError = (input: HTMLElement): string | null => {
      expect(input.getAttribute('aria-invalid')).toBe('true')
      const id = input.getAttribute('aria-describedby')
      expect(id).toBeTruthy()
      return document.getElementById(id!)?.textContent ?? null
    }
    const projectName = screen.getByTestId('settings-name')
    fireEvent.change(projectName, { target: { value: 'billing' } })
    expect(describedError(projectName)).toBe('A project named billing already exists')
    fireEvent.change(projectName, { target: { value: 'api' } })
    const summary = screen.getByText('prod', { selector: '.settings-summary .mono' }).closest('summary')!
    fireEvent.click(summary)
    const environment = within(summary.closest('details')!)
    fireEvent.click(environment.getByRole('button', { name: 'Rename' }))
    const envName = environment.getByRole('textbox', { name: 'New name' })
    fireEvent.change(envName, { target: { value: 'ALL' } })
    expect(describedError(envName)).toContain('Lowercase letters')
    expect((environment.getByRole('button', { name: 'Rename' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(environment.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(environment.getByRole('button', { name: 'Environment variable…' }))
    const variable = environment.getByRole('textbox', { name: 'Variable for prod' })
    fireEvent.change(variable, { target: { value: '1INVALID' } })
    expect(describedError(variable)).toContain('start with a letter or underscore')
    expect((environment.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    expect(b.requests('project_rename')).toEqual([])
    expect(b.requests('env_rename')).toEqual([])
    expect(b.requests('env_update')).toEqual([])
    noSecrets(b)
  })

  it('keeps variable editing separate from environment actions and discards a cancelled draft', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('project-settings'))
    const summary = screen.getByText('prod', { selector: '.settings-summary .mono' }).closest('summary')!
    fireEvent.click(summary)
    const environment = within(summary.closest('details')!)
    fireEvent.click(environment.getByRole('button', { name: 'Environment variable…' }))
    expect(environment.queryByRole('button', { name: 'Remove' })).toBeNull()
    expect(environment.queryByRole('button', { name: 'Rename' })).toBeNull()
    const variable = environment.getByRole('textbox', { name: 'Variable for prod' })
    expect(document.activeElement).toBe(variable)
    fireEvent.change(variable, { target: { value: 'DISCARD_ME' } })
    fireEvent.click(environment.getByRole('button', { name: 'Cancel' }))
    expect(b.requests('env_update')).toEqual([])
    fireEvent.click(environment.getByRole('button', { name: 'Environment variable…' }))
    const reopened = environment.getByRole('textbox', { name: 'Variable for prod' }) as HTMLInputElement
    expect(reopened.value).toBe('')
    fireEvent.change(reopened, { target: { value: 'APP_ENV' } })
    fireEvent.click(environment.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(b.requests('env_update')).toEqual([{ type: 'env_update', project: { id: API }, name: 'prod', inject_as: 'APP_ENV' }]))
    expect(environment.queryByRole('textbox')).toBeNull()
    expect(environment.getByRole('button', { name: 'Environment variable…' })).toBeTruthy()
    noSecrets(b)
  })
})

describe('Sessions', () => {
  it('lists grants and tokens from grants_list, revokes one, and locks after a confirmation', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    const sessionsEntry = within(screen.getByTestId('sessions-entry'))
    expect(sessionsEntry.getByText('Sessions')).toBeTruthy()
    expect(sessionsEntry.getByTitle('2 active sessions').textContent).toBe('2')
    fireEvent.click(screen.getByTestId('sessions-entry'))
    await waitFor(() => expect(b.requests('grants_list').length).toBeGreaterThan(0))
    const token = document.querySelector('[data-token="t-1"]')!
    expect(token.textContent).toContain('claude (4242)')
    expect(token.textContent).toContain('calls itself “claude: fix tests”')
    expect(token.textContent).toContain('until claude (4242) exits')
    expect(token.textContent).toContain('bound to claude (4242) /Users/me/.local/share/claude/versions/2.1.319')
    const t = new Date(NOW + 3_600_000)
    const hm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
    expect(document.querySelector('[data-grant="g-1"]')!.textContent).toContain(`until ${hm} · approved from secrets ← zsh ← iTerm2`)
    expect(screen.getByRole('button', { name: 'Revoke run approval for api [staging]' })).toBeTruthy()
    fireEvent.click(within(token as HTMLElement).getByRole('button', { name: 'Revoke token for claude (4242), api [staging]' }))
    await waitFor(() => expect(b.requests('grant_revoke')).toEqual([{ type: 'grant_revoke', id: 't-1' }]))
    await waitFor(() => expect(document.querySelector('[data-token]')).toBeNull())
    fireEvent.click(screen.getByTestId('lock'))
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Lock' }))
    await waitFor(() => expect(b.requests('lock')).toEqual([{ type: 'lock' }]))
    await waitFor(() => expect(document.querySelector('[data-grant], [data-token]')).toBeNull())
    expect(screen.queryByTestId('notice')).toBeNull()
  })
})

describe('lock confirmation errors', () => {
  it('keeps a failed lock open with an inline error and closes after a successful retry', async () => {
    const b = setup()
    let fail = true
    b.handlers.push(c => c.call === 'request' && c.body.type === 'lock' && fail
      ? { ok: false, error: { code: 'io', message: 'The vault could not be locked.', hints: [] } } : undefined)
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByTestId('sessions-entry'))
    fireEvent.click(screen.getByTestId('lock'))
    const dialog = screen.getByRole('alertdialog', { name: 'Lock now?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lock' }))
    const error = await within(dialog).findByRole('alert')
    expect(error.textContent).toContain('The vault could not be locked.')
    expect(error.dataset['slot']).toBe('alert')
    expect(document.querySelector('[data-sonner-toaster]')).toBeNull()
    expect(document.querySelector('[data-grant]')).toBeTruthy()
    fail = false
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lock' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await waitFor(() => expect(document.querySelector('[data-grant], [data-token]')).toBeNull())
    expect(b.requests('lock')).toHaveLength(2)
  })
})

describe('whole-window states', () => {
  it('no vault: the setup screen; Choose a passphrase… is native and the page only learns the outcome', async () => {
    const b = setup(x => { x.status = status({ vaultExists: false, vaultFormat: null, grants: [], tokens: [] }); x.projects = [] })
    await waitFor(() => screen.getByTestId('setup'))
    expect(screen.queryByRole('complementary')).toBeNull()
    fireEvent.click(screen.getByTestId('setup-start'))
    await waitFor(() => screen.getByTestId('empty-vault'))
    expect(b.of('setup')).toEqual([{ call: 'setup' }])
    expect(screen.queryByTestId('notice')).toBeNull()
    noSecrets(b)
  })

  it('the agent down with no saved command: "Start it once from a terminal: secrets window"', async () => {
    const b = setup(x => {
      x.handlers.push(c => (c.call === 'request' && c.body.type === 'status'
        ? { ok: false, error: { code: 'agent_unavailable', message: 'the agent is not running; start it once from a terminal: secrets window', hints: ['secrets window'] } }
        : undefined))
    })
    await waitFor(() => screen.getByTestId('agent-down'))
    expect(screen.getByTestId('agent-down').textContent).toContain('Start it once from a terminal: secrets window')
    b.handlers.length = 0
    b.emit({ event: 'agent', state: 'up' })
    await waitFor(() => expect(header()).toBe('api'))
  })

  it('the approval overlay blocks the page while the host waits for an approval', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    b.emit({ event: 'approval', state: 'waiting' })
    expect(screen.getByTestId('approval').textContent).toContain('Authenticating')
    b.emit({ event: 'approval', state: 'done' })
    expect(screen.queryByTestId('approval')).toBeNull()
  })
})

describe('saved values require explicit approval and authentication secrets stay native', () => {
  it('after reveal, copy, a draft save and a sessions round trip, stored values are cleared from the DOM and diagnostics', async () => {
    const b = setup()
    await waitFor(() => expect(header()).toBe('api'))
    fireEvent.click(screen.getByRole('tab', { name: 'prod' }))
    fireEvent.click(document.querySelector('[data-reveal="PSQL_URL"]')!)
    fireEvent.click(document.querySelector('[data-copy="PSQL_URL"]')!)
    await waitFor(() => expect(b.of('copy').length + b.of('reveal').length).toBeGreaterThan(0))
    fireEvent.click(screen.getByTestId('add-secret'))
    fireEvent.change(screen.getByTestId('add-name'), { target: { value: 'STRIPE_KEY' } })
    await submitAddedSecret()
    await waitFor(() => expect(b.of('set_value')).toHaveLength(1))
    fireEvent.click(screen.getByTestId('sessions-entry'))
    await waitFor(() => expect(b.requests('grants_list').length).toBeGreaterThan(0))
    expect(b.of('reveal')).toHaveLength(1)
    expect(b.nativeSaw).toContain(DRAFT_VALUE)
    noSecrets(b)
    // After the draft closes, only metadata fields remain.
    for (const el of Array.from(document.querySelectorAll('input, textarea'))) {
      expect(el.getAttribute('type')).not.toBe('password')
      expect(el.getAttribute('spellcheck')).toBe('false')
      expect(el.getAttribute('autocomplete')).toBe('off')
    }
  })
})
