/**
 * Fakes for the bridge-core tests: an AgentLink answering from a handler, a Presenter with canned answers, an
 * ApprovalUi and a Logger that record, and Electron's ipcMain / webContents / WebFrameMain shapes (cast through
 * unknown). Fake secrets below must never appear in a log line or a refusal.
 */
import type { AgentLink, AgentResult, ApprovalUi, Logger, PassphraseAnswer, PassphraseAsk, Presenter, WindowStateFile, WindowStateStore } from '../../../src/app/contracts.js'

export const API = '11111111-1111-4111-8111-111111111111'
export const BILLING = '22222222-2222-4222-8222-222222222222'
export const FAKE_VALUE = 'postgres://app:FAKE-VALUE-7f3a9c@db.internal/api'
export const PASSPHRASE = 'correct horse battery staple (test)'
export const NEW_VALUE = 'sk_test_FAKE-NEW-VALUE-51c2'
export const SECRETS = [FAKE_VALUE, Buffer.from(FAKE_VALUE).toString('base64'), PASSPHRASE, NEW_VALUE, Buffer.from(NEW_VALUE).toString('base64'), 'typed-into-the-page']

export type Json = Record<string, unknown>

export class FakeAgent implements AgentLink {
  readonly sent: { request: Json; timeoutMs: number | undefined }[] = []
  private readonly listeners = new Set<(s: 'up' | 'down') => void>()
  /** Per request: a response object, a failure, or a promise of either. */
  handler: (request: Json) => AgentResult | Promise<AgentResult> = req => ok(defaultResponse(req))

  async send(request: Json, timeoutMs?: number): Promise<AgentResult> {
    this.sent.push({ request: structuredClone(request), timeoutMs })
    return this.handler(request)
  }

  onState(fn: (s: 'up' | 'down') => void): () => void {
    this.listeners.add(fn)
    return () => { this.listeners.delete(fn) }
  }

  emit(state: 'up' | 'down'): void {
    for (const fn of this.listeners) fn(state)
  }

  types(): string[] {
    return this.sent.map(s => s.request['type'] as string)
  }

  last(type: string): Json | undefined {
    return [...this.sent].reverse().find(s => s.request['type'] === type)?.request
  }
}

export const ok = (response: Json): AgentResult => ({ ok: true, response })
export const fail = (code: string, message: string): AgentResult => ({ ok: false, failure: { code, message, hints: [] } })

export const session = (unlocked: boolean): Json => ({ type: 'window_session', unlocked, available: true, expiresAt: null })

export function project(id = API): Json {
  return {
    id, name: 'api', scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }], environments: [{ name: 'prod' }], default_env: 'prod',
    entries: [{ id: 'e1', env: 'prod', name: 'PSQL_URL', kind: 'value', created_at: 'x', updated_at: 'x', masking: 'masked' }],
    created_at: 'x', matchesCaller: false,
  }
}

export function defaultResponse(req: Json): Json {
  switch (req['type']) {
    case 'status': return { type: 'status', version: 2, vaultExists: true, vaultFormat: 2, unlocked: true, grants: [], tokens: [] }
    case 'list': return { type: 'list', projects: [project()], resolved: { kind: 'none', create: null } }
    case 'window_session_status': return session(true)
    case 'window_session': return session(true)
    case 'window_session_end': return session(false)
    case 'grants_list': return { type: 'grants', grants: [], tokens: [] }
    case 'lock': return { type: 'revoked', count: 0 }
    case 'describe_dir': return { type: 'dir', dir: req['dir'], repo: null, suggestion: null, resolved: { kind: 'none', create: null } }
    case 'project_directory': return { type: 'project_directory', directory: null }
    case 'setup': return { type: 'setup', touch_id: 'unavailable' }
    case 'get':
      if (req['purpose'] === 'copy') return { type: 'copied', project: { id: API, name: 'api' }, env: 'prod', name: req['name'], clearsInSeconds: 30 }
      return { type: 'value', project: { id: API, name: 'api' }, env: 'prod', name: req['name'], kind: 'value', value: Buffer.from(FAKE_VALUE).toString('base64') }
    default: return { type: 'project', project: project() }
  }
}

export class FakePresenter implements Presenter {
  readonly calls: string[] = []
  readonly asks: PassphraseAsk[] = []
  readonly importDirectories: (string | null)[] = []
  /** Successive passphrase answers (the last one repeats); null cancels. */
  passphrases: (PassphraseAnswer | null)[] = [{ passphrase: PASSPHRASE, grant: null }]
  newPassphrase: string | null = PASSPHRASE
  folder: string | null = '/tmp'
  importFile: string | null = null
  beforeImportChoice: (() => void) | null = null
  /** Holds askPassphrase until released (to observe the approval while it waits). */
  gate: Promise<void> | null = null
  private index = 0

  async askPassphrase(ask: PassphraseAsk): Promise<PassphraseAnswer | null> {
    this.calls.push('passphrase')
    this.asks.push(ask)
    if (this.gate !== null) await this.gate
    const a = this.passphrases[Math.min(this.index, this.passphrases.length - 1)] ?? null
    this.index++
    return a
  }

  async askNewPassphrase(): Promise<string | null> {
    this.calls.push('setup')
    return this.newPassphrase
  }

  async chooseFolder(): Promise<string | null> {
    this.calls.push('folder')
    return this.folder
  }

  async chooseImportFile(directory: string | null): Promise<string | null> {
    this.calls.push('import_file')
    this.importDirectories.push(directory)
    this.beforeImportChoice?.()
    return this.importFile
  }
}

export class FakeUi implements ApprovalUi {
  constructor(readonly order: string[] = []) {}
  begin(): void { this.order.push('ui.begin') }
  end(): void { this.order.push('ui.end') }
}

export class FakeLog implements Logger {
  readonly lines: string[] = []
  event(type: string, fields: Record<string, unknown> = {}): void {
    this.lines.push(JSON.stringify({ ...fields, type }))
  }
  types(): string[] {
    return this.lines.map(l => (JSON.parse(l) as { type: string }).type)
  }
}

export class FakeState implements WindowStateStore {
  state: WindowStateFile = { lastProjectId: null }
  readonly remembered: (string | null)[] = []
  read(): WindowStateFile { return { ...this.state } }
  rememberSelection(id: string | null): void {
    this.remembered.push(id)
    this.state = { ...this.state, lastProjectId: id }
  }
  saveAgentCommand(): void {}
}

// ------------------------------------------------------------------------------------------------- Electron shapes

export interface FakeFrame {
  url: string
  /** As Chromium serializes it: `locket://app` for the standard scheme, the URL's origin for http, else "null". */
  readonly origin: string
  /** Replaces the derived origin (an opaque CSP-sandbox origin is "null"). */
  originOverride: string | null
  processId: number
  routingId: number
  parent: FakeFrame | null
  detached: boolean
  destroyed: boolean
  isDestroyed(): boolean
  sent: unknown[][]
  send(channel: string, ...args: unknown[]): void
}

export function fakeFrame(url: string, processId = 7, routingId = 1, parent: FakeFrame | null = null): FakeFrame {
  const f: FakeFrame = {
    url, processId, routingId, parent, detached: false, destroyed: false, sent: [], originOverride: null,
    get origin() {
      if (f.originOverride !== null) return f.originOverride
      if (/^locket:\/\/app\//.test(f.url)) return 'locket://app'
      try {
        return new URL(f.url).origin
      } catch {
        return 'null'
      }
    },
    isDestroyed() { return f.destroyed },
    send(channel, ...args) { f.sent.push([channel, ...structuredClone(args)]) },
  }
  return f
}

export interface FakeContents {
  id: number
  destroyed: boolean
  mainFrame: FakeFrame
  isDestroyed(): boolean
}

export function fakeContents(mainFrame: FakeFrame, id = 1): FakeContents {
  const c: FakeContents = { id, destroyed: false, mainFrame, isDestroyed() { return c.destroyed } }
  return c
}

export class FakeIpc {
  readonly listeners = new Map<string, (event: unknown, ...args: unknown[]) => void>()
  readonly handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>()
  on(channel: string, fn: (event: unknown, ...args: unknown[]) => void): this { this.listeners.set(channel, fn); return this }
  removeListener(channel: string): this { this.listeners.delete(channel); return this }
  handle(channel: string, fn: (event: unknown, ...args: unknown[]) => unknown): void {
    if (this.handlers.has(channel)) throw new Error(`Attempted to register a second handler for '${channel}'`)
    this.handlers.set(channel, fn)
  }
  removeHandler(channel: string): void { this.handlers.delete(channel) }
}

export interface Sender {
  sender: FakeContents | { id: number }
  senderFrame: FakeFrame | null
  processId: number
  frameId: number
}

export function from(contents: FakeContents, frame: FakeFrame | null = contents.mainFrame): Sender {
  return { sender: contents, senderFrame: frame, processId: frame?.processId ?? 0, frameId: frame?.routingId ?? 0 }
}

/** IPC.hello as the preload sends it; returns the event's returnValue. */
export function hello(ipc: FakeIpc, sender: Sender): unknown {
  const event: Sender & { returnValue?: unknown } = { ...sender }
  ipc.listeners.get('locket:hello')?.(event)
  return event.returnValue
}

/** IPC.call as the preload sends it. */
export async function invoke(ipc: FakeIpc, sender: Sender, payload: unknown): Promise<Json> {
  const h = ipc.handlers.get('locket:call')
  if (h === undefined) throw new Error('no handler')
  return structuredClone(await h({ ...sender }, payload)) as Json
}
