/**
 * The page ⇄ host bridge (docs/electron-app.md §7.1, §7.3 bridge.ts; 0.4 Bridge.swift). The exported signatures are
 * the contract with main.ts and host.ts.
 *
 * Page → host: IPC.hello (sendSync from the preload at document start: a fresh documentId for this page load) and
 * IPC.call (invoke: one BridgeCall, resolved with a BridgeReply). Host → page: IPC.event to the main frame's preload,
 * which queues events until the UI subscribes.
 *
 * Rules enforced here:
 * - A message is accepted only from `contents` (the one window), from its main frame (not a subframe, not a
 *   detached or destroyed frame), while that frame shows exactly `locket://app/index.html` with origin `locket://app` or,
 *   in dev and test builds with devOrigin set, exactly `<devOrigin>/dev.html` with that origin (then locket:// is not
 *   accepted). An opaque origin (a CSP sandbox) is refused even at the right URL. Anything else gets
 *   `invalid_request` "only the window's own page may call the host" (hello: null), logged by kind only.
 * - Every call carries the current documentId (stricter than 0.4, which checked it on the value-bearing calls only);
 *   the value-bearing calls also need the page to have said `ready`. A reload, a lock (sessionLockEpoch) or a
 *   latched session discards a pending reveal or import draft before it is answered.
 * - Every call is validated (validate.ts); `request` bodies are rebuilt from an allow-list, and the agent link adds
 *   `v` and the window's own caller. Every agent response passes the response filter; needs_unlock never reaches the
 *   page. Stored values reach the page only through reveal / reveal_edit_value after a fresh approval, and import
 *   drafts only from the file the user picked; never a passphrase or a token. Values and passphrases are never logged
 *   or put in an error, and nothing keeps them after the call.
 * - Edits use the agent's app edit session only (never an approval); a `denied` write or a lock latches the session
 *   until fresh authentication. One value write, import or picker at a time, and none while an approval waits.
 * - Events go out only while a trusted page that said `ready` is loaded, to its main frame only. A page that says
 *   `ready` while an approval waits gets `approval: waiting` again (the old document had the first one).
 * - The `ready` reply carries `vault`, the home's path, when it is not the account's default one (main.ts).
 */
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { defaultVaultHome } from '../../paths.js'
import type { IpcMain, IpcMainEvent, IpcMainInvokeEvent, WebContents, WebFrameMain } from 'electron'
import type {
  AgentFailure, AgentLink, AgentResult, ApprovalUi, BridgeApi, BuildKind, Logger, Presenter, StatePaths, WindowSelection,
  WindowStateStore, UpdateOffer,
} from '../contracts.js'
import { APP_HOST, APP_ORIGIN, APP_SCHEME, IPC, UpdateRestartError, parseDevUrl } from '../contracts.js'
import type { BridgeEvent, ImportFile } from '../../protocol.js'
import { APPROVAL_TIMEOUT_MS, Approval, type Outcome } from './approval.js'
import { POLL_TIMEOUT_MS } from './agent.js'
import { ImportFileError, readImportFile } from './import-file.js'
import {
  MAX_VALUE_BYTES, NEVER_APPROVAL, Refusal, SESSION_WRITES, classify, copyName, dialogPath, editEntry, entryRef,
  importValues, isObject, jsonInt, loggableType, own, parseSelection, projectDirectory, rememberedId, requestBody,
  sessionAction, sessionMetadata, setValue, validId,
  type EditEntryCall, type ImportValuesCall, type Json, type SetValueCall,
} from './validate.js'

export interface BridgeDeps {
  paths: StatePaths
  build: BuildKind
  /** `http://127.0.0.1:PORT` when the page comes from Vite (dev and test builds only), else null. */
  devOrigin: string | null
  /** The vault when it is not the account's default one (home.ts shownVault): `ready` tells the page, which shows it. */
  vault?: string | null
  presenter: Presenter
  approvalUi: ApprovalUi
  agent: AgentLink
  state: WindowStateStore
  log: Logger
  /** Electron's clipboard.writeText in main.ts (copy_name); a fake in tests. */
  writeText(text: string): void
  /** Before the Unlock approval: show the window so the system authentication has something to attach to (0.4). */
  onAuthenticate?(): void
  /** Recheck focus after asynchronous revocation, before starting an idle unlock. */
  isWindowFocused?(): boolean
}

/** How long an inline reveal stays visible (the page hides it). */
export const REVEAL_SECONDS = 5
/** Ending the edit session on quit must not hold the quit up for long. */
const SHUTDOWN_TIMEOUT_MS = 3_000

const ONLY_OWN_PAGE = "only the window's own page may call the host"
const STALE = 'the page is no longer current'
const LOCKED_EDIT = 'Unlock Locket to edit your vault.'
const LOCKED_IMPORT = 'Unlock Locket to import secrets.'
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

const KNOWN_CALLS: ReadonlySet<string> = new Set([
  'hello', 'ready', 'window_session', 'request', 'reveal', 'copy', 'copy_name', 'reveal_edit_value', 'edit_entry', 'set_value',
  'choose_folder', 'choose_import_file', 'install_agent_skill', 'import_values', 'setup', 'remember_selection', 'install_update',
])

/** These operations need the current document to have said `ready`. */
const NEED_READY: ReadonlySet<string> = new Set([
  'copy_name', 'reveal', 'reveal_edit_value', 'edit_entry', 'set_value', 'choose_import_file', 'install_agent_skill', 'import_values', 'install_update',
])

type Reply = Json
type IpcEvent = IpcMainEvent | IpcMainInvokeEvent
type SessionLock = 'locked' | 'idle'

const okReply = (extra: Reply = {}): Reply => ({ ...extra, ok: true })
const errorReply = (code: string, message: string, hints: string[] = []): Reply => ({ ok: false, error: { code, message, hints: [...hints] } })
const cancelledReply = (): Reply => ({ ok: false, cancelled: true })
const failureReply = (f: AgentFailure): Reply => errorReply(f.code, f.message, f.hints)

/** UTF-8 text as base64, the intermediate bytes zeroed. */
function toBase64(text: string): string {
  const b = Buffer.from(text, 'utf8')
  const s = b.toString('base64')
  b.fill(0)
  return s
}

function unlockedIn(reply: Reply): boolean {
  const session = reply['session']
  return reply['ok'] === true && isObject(session) && session['unlocked'] === true
}

/** The default vault home of this user (paths.ts homeDir without LOCKET_HOME), by $HOME and by the user database. */
function defaultHomes(): string[] {
  const homes = [os.homedir()]
  try {
    homes.push(os.userInfo().homedir)
  } catch {
    // no user database entry: $HOME alone
  }
  return [...new Set(homes.filter(h => path.isAbsolute(h)).map(defaultVaultHome))]
}

export class Bridge implements BridgeApi {
  readonly approval: Approval
  private contents: WebContents | null = null
  private ipc: IpcMain | null = null
  private documentId: string | null = null
  private pageReady = false
  private update: UpdateOffer | null = null
  private installingUpdate = false
  private closed = false
  private selection: WindowSelection = { kind: 'last' }
  private sessionAvailable = false
  private savingValue = false
  private choosingProjectPath = false
  private sessionLockEpoch = 0
  private editSession: 'unknown' | 'unlocked' | SessionLock = 'unknown'
  private endingSession: Promise<void> = Promise.resolve()
  private agentState: 'up' | 'down' | null = null
  private readonly devOrigin: string | null
  private readonly offAgent: () => void
  private readonly onHello = (event: IpcMainEvent): void => this.hello(event)
  private readonly onCall = (event: IpcMainInvokeEvent, payload: unknown): Promise<Reply> => this.call(event, payload)

  constructor(readonly deps: BridgeDeps) {
    const dev = deps.build !== 'release' ? deps.devOrigin : null
    this.devOrigin = dev !== null && parseDevUrl(`${dev}/dev.html`)?.origin === dev ? dev : null
    if (deps.devOrigin !== null && this.devOrigin === null) deps.log.event('bridge_dev_origin_refused')
    this.approval = new Approval({ agent: deps.agent, presenter: deps.presenter, ui: deps.approvalUi, log: deps.log, push: e => this.push(e) })
    this.offAgent = deps.agent.onState(state => {
      this.agentState = state
      if (state === 'down') this.sessionLocked()
      this.push({ event: 'agent', state })
    })
  }

  /** Registers IPC.hello and IPC.call, answering only `contents`' main frame at APP_ORIGIN (or devOrigin). */
  attach(ipc: IpcMain, contents: WebContents): void {
    if (this.contents !== null) throw new Error('the bridge is already attached')
    this.contents = contents
    this.ipc = ipc
    ipc.on(IPC.hello, this.onHello)
    ipc.handle(IPC.call, this.onCall)
  }

  offerUpdate(update: UpdateOffer | null): void {
    this.update = update
    this.push({ event: 'update', version: update?.version ?? null })
  }

  /** A WindowShow arrived: the page gets a `select` event now, or the selection with its `ready`. */
  select(selection: WindowSelection): void {
    const sel = parseSelection(selection)
    if (sel === null) {
      this.deps.log.event('select_refused')
      return
    }
    this.selection = sel
    this.push({ event: 'select', selection: this.resolvedSelection() })
  }

  /** An idle lock prompts on return only if this window had an open edit session. */
  endWindowSession(reason: SessionLock = 'locked'): void {
    if (this.closed || (reason === 'idle' && this.editSession !== 'unlocked')) return
    this.sessionLocked(reason)
    this.endingSession = this.endingSession
      .then(() => this.deps.agent.send({ type: 'window_session_end' }, POLL_TIMEOUT_MS, { start: false }))
      .then(() => undefined, () => undefined)
  }

  async unlockOnReturn(): Promise<void> {
    if (this.editSession === 'idle') await this.windowSession('unlock', true)
  }

  /** The window is closing: end the edit session, stop events and calls. Never throws. */
  async shutdown(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.pageReady = false
    this.sessionLockEpoch++
    this.editSession = 'locked'
    try {
      this.offAgent()
      if (this.ipc !== null) {
        this.ipc.removeListener(IPC.hello, this.onHello)
        this.ipc.removeHandler(IPC.call)
      }
      await this.endingSession
      // Only an agent this window reached can hold its session; never start one to end nothing.
      if (this.agentState === 'up') await this.deps.agent.send({ type: 'window_session_end' }, SHUTDOWN_TIMEOUT_MS, { start: false })
    } catch {
      // quitting regardless
    }
  }

  // ---------------------------------------------------------------------------------------------- senders

  /** The frame shows the trusted page: its exact URL, and the origin Chromium gives it (not an opaque sandbox one). */
  private trustedFrame(frame: WebFrameMain): boolean {
    let u: URL
    try {
      u = new URL(frame.url)
    } catch {
      return false
    }
    if (u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return false
    if (this.devOrigin !== null) return frame.origin === this.devOrigin && u.origin === this.devOrigin && u.pathname === '/dev.html'
    return frame.origin === APP_ORIGIN && u.protocol === `${APP_SCHEME}:` && u.host === APP_HOST && u.port === '' && u.pathname === '/index.html'
  }

  /** The message comes from `contents`' current main frame, showing the trusted page. */
  private trusted(event: IpcEvent): boolean {
    const contents = this.contents
    try {
      if (contents === null || contents.isDestroyed()) return false
      if (event.sender !== contents) return false
      const frame = event.senderFrame
      const main = contents.mainFrame
      if (frame === null || frame === undefined || main === null || main === undefined) return false
      if (frame.isDestroyed() || frame.detached || frame.parent !== null) return false
      if (frame !== main && (frame.processId !== main.processId || frame.routingId !== main.routingId)) return false
      if (event.processId !== main.processId || event.frameId !== main.routingId) return false
      return this.trustedFrame(frame)
    } catch {
      return false
    }
  }

  private refuse(kind: string, message: string, call?: unknown): Reply {
    this.deps.log.event('bridge_refused', { kind, call: typeof call === 'string' && KNOWN_CALLS.has(call) ? call : '?' })
    return errorReply('invalid_request', message)
  }

  private hello(event: IpcMainEvent): void {
    // A new document in our window (preloads run in the main frame only): the old one's pending calls and events are
    // void, whether or not the new one is trusted (0.4 pageReloading + bootstrap).
    if (event.sender === this.contents) {
      this.pageReady = false
      this.documentId = null
    }
    if (this.closed || !this.trusted(event)) {
      this.refuse('sender', ONLY_OWN_PAGE, 'hello')
      event.returnValue = null
      return
    }
    this.documentId = randomUUID()
    event.returnValue = this.documentId
    this.deps.log.event('page_hello')
  }

  private async call(event: IpcMainInvokeEvent, payload: unknown): Promise<Reply> {
    try {
      if (this.closed || !this.trusted(event)) return this.refuse('sender', ONLY_OWN_PAGE)
      const call = isObject(payload) ? own(payload, 'call') : undefined
      if (!isObject(payload) || typeof call !== 'string') return this.refuse('shape', 'a bridge call is {call, …}')
      if (this.documentId === null || own(payload, 'documentId') !== this.documentId) return this.refuse('stale', STALE, call)
      return await this.dispatch(call, payload)
    } catch (e) {
      if (e instanceof Refusal) return this.refuse('invalid', e.message, isObject(payload) ? own(payload, 'call') : undefined)
      this.deps.log.event('bridge_failed', { error: e instanceof Error ? e.name : 'unknown' })
      return errorReply('internal', 'the window could not handle the call')
    }
  }

  private dispatch(call: string, b: Json): Promise<Reply> | Reply {
    const document = this.documentId
    const epoch = this.sessionLockEpoch
    if (!this.pageReady && NEED_READY.has(call)) return this.refuse('stale', STALE, call)
    switch (call) {
      case 'ready':
        this.pageReady = true
        if (this.update !== null) this.push({ event: 'update', version: this.update.version })
        // A page loaded while an approval waits (a reload, a renderer crash) blocks again until it ends.
        if (this.approval.busy) this.push({ event: 'approval', state: 'waiting' })
        return okReply({ selection: this.resolvedSelection(), ...(this.deps.vault ? { vault: this.deps.vault } : {}) })
      case 'install_update':
        return this.installUpdate(own(b, 'version'))
      case 'window_session':
        return this.windowSession(sessionAction(b))
      case 'request':
        return this.request(requestBody(own(b, 'body')))
      case 'copy':
        return this.copy(entryRef(b, call))
      case 'copy_name': {
        const name = copyName(b)
        try {
          this.deps.writeText(name)
          return okReply()
        } catch {
          return errorReply('internal', 'The name could not be copied.')
        }
      }
      case 'reveal':
      case 'reveal_edit_value':
        return this.revealValue(entryRef(b, call), document, epoch, call === 'reveal_edit_value')
      case 'edit_entry':
        return this.editEntry(editEntry(b))
      case 'set_value':
        return this.setValue(setValue(b))
      case 'choose_import_file':
      case 'install_agent_skill': {
        const projectId = validId(own(b, 'projectId'))
        if (projectId === null) return this.refuse('invalid', `${call} needs a projectId`, call)
        return this.chooseProjectPath(call, projectId, document, epoch)
      }
      case 'import_values':
        return this.importValues(importValues(b))
      case 'choose_folder':
        return this.chooseFolder()
      case 'setup':
        return this.setup()
      case 'remember_selection':
        this.deps.state.rememberSelection(rememberedId(b))
        return okReply()
      default:
        return this.refuse('unknown', 'unknown bridge call')
    }
  }

  // ---------------------------------------------------------------------------------------------- replies

  /** Allowed responses, errors with their code, message and hints; anything else dropped and logged by type only. */
  private pageReply(r: AgentResult, extra: Reply = {}): Reply {
    if (!r.ok) return failureReply(r.failure)
    const o = classify(r.response)
    switch (o.kind) {
      case 'page':
        return okReply({ ...extra, response: o.response })
      case 'error':
        return errorReply(o.code, o.message, o.hints)
      case 'needs_unlock':
        this.deps.log.event('response_dropped', { responseType: 'needs_unlock' })
        return errorReply('internal', 'the agent asked for an approval the window cannot show')
      case 'dropped': {
        const type = loggableType(o.type)
        this.deps.log.event('response_dropped', { responseType: type })
        return errorReply('internal', `the window refused a response it must not show (${type})`)
      }
    }
  }

  private outcomeReply(o: Outcome): Reply {
    switch (o.kind) {
      case 'cancelled': return cancelledReply()
      case 'failure': return failureReply(o.failure)
      case 'response': return this.pageReply({ ok: true, response: o.response })
    }
  }

  private resolvedSelection(): WindowSelection {
    if (this.selection.kind === 'last') {
      const id = this.deps.state.read().lastProjectId
      if (id !== null) return { kind: 'project', projectId: id }
    }
    return this.selection
  }

  // ---------------------------------------------------------------------------------------------- the edit session

  private get sessionLatched(): boolean {
    return this.editSession === 'locked' || this.editSession === 'idle'
  }

  private async windowSession(action: 'status' | 'unlock', onReturn = false): Promise<Reply> {
    const epoch = this.sessionLockEpoch
    let outcome: Outcome
    if (action === 'unlock') {
      await this.endingSession
      if (this.closed || epoch !== this.sessionLockEpoch) return cancelledReply()
      if (onReturn && this.editSession !== 'idle') return cancelledReply()
      if (this.editSession === 'idle') {
        // A reload can also request an unlock. Keep the pending prompt until the window actually has focus.
        if (this.deps.isWindowFocused?.() === false) return cancelledReply()
        this.editSession = 'locked'
      }
      try {
        this.deps.onAuthenticate?.()
      } catch {
        // showing the window is best effort
      }
      outcome = await this.approval.run({ type: 'window_session' })
    } else {
      const r = await this.deps.agent.send({ type: 'window_session_status' }, POLL_TIMEOUT_MS)
      outcome = r.ok ? { kind: 'response', response: r.response } : { kind: 'failure', failure: r.failure }
    }
    const session = outcome.kind === 'response' ? sessionMetadata(outcome.response) : null
    if (session === null) return this.outcomeReply(outcome)
    this.sessionAvailable = session.available
    if (action === 'unlock' && epoch === this.sessionLockEpoch && session.unlocked) {
      this.sessionLockEpoch++ // A status poll started before this authentication can still be in flight.
      this.editSession = 'unlocked'
    } else if (this.sessionLatched || epoch !== this.sessionLockEpoch) {
      session.unlocked = false
      session.expiresAt = null
    } else {
      this.editSession = session.unlocked ? 'unlocked' : 'unknown'
    }
    // Status replies are consumed by their own poll; an event would invalidate that same poll in the UI.
    if (action === 'unlock') this.push({ event: 'window_session', session: { ...session } })
    return okReply({ session })
  }

  private sessionLocked(reason: SessionLock = 'locked'): void {
    this.sessionLockEpoch++
    this.editSession = reason
    this.push({ event: 'window_session', session: { unlocked: false, available: this.sessionAvailable, expiresAt: null } })
  }

  private async write(body: Json): Promise<Reply> {
    if (this.sessionLatched) return errorReply('denied', LOCKED_EDIT)
    const r = await this.deps.agent.send(body, APPROVAL_TIMEOUT_MS)
    if (r.ok && r.response['type'] === 'error' && r.response['code'] === 'denied') this.sessionLocked()
    return this.pageReply(r)
  }

  private busy(): boolean {
    return this.savingValue || this.choosingProjectPath || this.approval.busy
  }

  // ---------------------------------------------------------------------------------------------- calls

  private async installUpdate(version: unknown): Promise<Reply> {
    const update = this.update
    if (update === null || version !== update.version) return this.refuse('invalid', 'This update is no longer available.', 'install_update')
    if (this.installingUpdate) return cancelledReply()
    if (this.busy()) return errorReply('invalid_request', 'Finish the current request before restarting Locket.')
    this.installingUpdate = true
    try {
      await update.install()
      if (this.update?.version === version) this.offerUpdate(null)
      return okReply()
    } catch (error) {
      return errorReply('internal', error instanceof UpdateRestartError ? error.message : 'Locket could not install the update. Try again.')
    } finally {
      this.installingUpdate = false
    }
  }

  private async request(body: Json): Promise<Reply> {
    const type = body['type'] as string
    if (SESSION_WRITES.has(type)) return this.write(body)
    if (NEVER_APPROVAL.has(type)) {
      const r = await this.deps.agent.send(body, POLL_TIMEOUT_MS)
      if (type === 'lock') this.sessionLocked()
      return this.pageReply(r)
    }
    return this.outcomeReply(await this.approval.run(body))
  }

  private async copy(ref: { projectId: string; env: string; name: string }): Promise<Reply> {
    const o = await this.approval.run({ type: 'get', project: { id: ref.projectId }, env: ref.env, name: ref.name, purpose: 'copy', deliver: 'clipboard' })
    if (o.kind === 'response' && o.response['type'] === 'copied') {
      return this.pageReply({ ok: true, response: o.response }, { clearsInSeconds: jsonInt(o.response['clearsInSeconds']) ?? 0 })
    }
    return this.outcomeReply(o)
  }

  /** Dedicated, bounded stored-value replies after fresh authentication, scoped to the current page and session. */
  private async revealValue(ref: { projectId: string; env: string; name: string }, document: string | null, epoch: number, forEditing: boolean): Promise<Reply> {
    const current = (): boolean => !this.closed && this.pageReady && this.documentId === document && this.sessionLockEpoch === epoch && !this.sessionLatched
    if (!current()) return cancelledReply()
    const o = await this.approval.run({ type: 'get', project: { id: ref.projectId }, env: ref.env, name: ref.name, purpose: 'reveal' })
    if (!current()) return cancelledReply()
    if (o.kind !== 'response' || o.response['type'] !== 'value') return this.outcomeReply(o)
    const encoded = o.response['value']
    if (typeof encoded !== 'string' || encoded.length % 4 !== 0 || !BASE64.test(encoded)) return errorReply('internal', 'Unreadable value from the agent.')
    const data = Buffer.from(encoded, 'base64')
    try {
      if (data.length > MAX_VALUE_BYTES) return errorReply('invalid_request', 'The value is larger than 1 MiB.')
      let text: string | null
      try {
        text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data)
      } catch {
        text = null
      }
      if (!forEditing) return okReply({ revealedValue: text ?? `Binary value · ${data.length} bytes`, hidesInSeconds: REVEAL_SECONDS })
      if (text === null) return errorReply('invalid_request', 'This value cannot be edited as text.')
      return okReply({ editValue: text })
    } finally {
      data.fill(0)
    }
  }

  private async editEntry(c: EditEntryCall): Promise<Reply> {
    if (this.sessionLatched) return errorReply('denied', LOCKED_EDIT)
    if (this.busy()) return errorReply('invalid_request', 'Finish the current request before editing a secret.')
    this.savingValue = true
    try {
      const req: Json = { ...c.request }
      if (c.value !== undefined) req['value'] = toBase64(c.value)
      return await this.write(req)
    } finally {
      this.savingValue = false
    }
  }

  private async setValue(c: SetValueCall): Promise<Reply> {
    if (this.sessionLatched) return errorReply('denied', LOCKED_EDIT)
    if (this.busy()) return errorReply('invalid_request', 'Finish the current request before saving a value.')
    this.savingValue = true
    try {
      const req: Json = { type: 'set', env: c.env, name: c.name, kind: c.kind, replace: c.replace, value: toBase64(c.value) }
      if (c.projectId !== null) req['project'] = { id: c.projectId }
      const create: Json = {}
      if (c.create !== null) create['project'] = c.create
      if (c.createEnv) create['env'] = true
      if (Object.keys(create).length > 0) req['create'] = create
      if (c.notes !== null) req['notes'] = c.notes
      return await this.write(req)
    } finally {
      this.savingValue = false
    }
  }

  private async chooseFolder(): Promise<Reply> {
    const picked = await this.deps.presenter.chooseFolder()
    if (picked === null) return cancelledReply()
    const dir = dialogPath(picked)
    if (dir === null) return errorReply('internal', 'The chosen folder could not be used.')
    return this.pageReply(await this.deps.agent.send({ type: 'describe_dir', dir }, POLL_TIMEOUT_MS))
  }

  private async chooseProjectPath(call: 'choose_import_file' | 'install_agent_skill', projectId: string, document: string | null, epoch: number): Promise<Reply> {
    const current = (): boolean => !this.closed && this.pageReady && this.documentId === document && this.sessionLockEpoch === epoch && !this.sessionLatched
    if (!current()) return cancelledReply()
    if (this.busy()) return errorReply('invalid_request', 'Finish the current request before choosing another file or folder.')
    this.choosingProjectPath = true
    try {
      const session = await this.windowSession('status')
      if (!current() || !unlockedIn(session)) return errorReply('denied', call === 'install_agent_skill' ? 'Unlock Locket to install the agent skill.' : LOCKED_IMPORT)
      const result = await this.deps.agent.send({ type: 'project_directory', project: { id: projectId } }, POLL_TIMEOUT_MS)
      if (!current()) return cancelledReply()
      if (!result.ok) return failureReply(result.failure)
      if (result.response['type'] === 'error') return this.pageReply(result)
      const hint = projectDirectory(result.response)
      if (hint === null) {
        this.deps.log.event('response_dropped', { responseType: 'project_directory' })
        return errorReply('internal', 'The repository folder could not be determined.')
      }
      const picked = call === 'install_agent_skill'
        ? await this.deps.presenter.chooseFolder(hint)
        : await this.deps.presenter.chooseImportFile(hint.directory)
      if (picked === null || !current()) return cancelledReply()
      const finalSession = await this.windowSession('status')
      if (!current() || !unlockedIn(finalSession)) return cancelledReply()
      const file = dialogPath(picked)
      if (file === null) return errorReply('invalid_request', 'The selected path could not be used.')
      if (call === 'install_agent_skill') return await this.write({ type: call, project: { id: projectId }, dir: file })
      let draft: ImportFile
      try {
        draft = await readImportFile(file, [this.deps.paths.home, ...defaultHomes()])
      } catch (e) {
        return errorReply('invalid_request', e instanceof ImportFileError ? e.message : 'The selected file could not be read.')
      }
      if (!current()) return cancelledReply()
      return okReply({ importFile: draft })
    } finally {
      this.choosingProjectPath = false
    }
  }

  private async importValues(c: ImportValuesCall): Promise<Reply> {
    if (this.sessionLatched) return errorReply('denied', LOCKED_IMPORT)
    if (this.busy()) return errorReply('invalid_request', 'Finish the current request before importing secrets.')
    this.savingValue = true
    try {
      const entries = c.entries.map(e => ({ name: e.name, value: toBase64(e.value) }))
      return await this.write({ type: 'import', project: { id: c.projectId }, env: c.env, entries })
    } finally {
      this.savingValue = false
    }
  }

  private async setup(): Promise<Reply> {
    const raw = await this.deps.presenter.askNewPassphrase()
    const passphrase = typeof raw === 'string' ? raw.normalize('NFC') : ''
    if (passphrase === '') return cancelledReply()
    return this.outcomeReply(await this.approval.run({ type: 'setup', passphrase }))
  }

  // ---------------------------------------------------------------------------------------------- host → page

  /** One BridgeEvent to the page's main frame (dropped until the trusted page said `ready`). */
  private push(event: BridgeEvent): void {
    if (this.closed || !this.pageReady) return
    const contents = this.contents
    try {
      if (contents === null || contents.isDestroyed()) return
      const frame = contents.mainFrame
      if (frame === null || frame === undefined || frame.isDestroyed() || frame.detached || !this.trustedFrame(frame)) return
      frame.send(IPC.event, event)
    } catch {
      // the page is going away; the next one asks for its state with `ready`
    }
  }
}
