/**
 * The approval loop (docs/electron-app.md §7.1 item 6, §7.3; 0.4 Approval.swift) for every request that can need
 * approval. The window never approves anything itself.
 *
 * Rules enforced here:
 * - One such request at a time: a second one is refused at once ("another request is waiting for approval").
 * - Around it: ApprovalUi.begin() (hand activation to the helper, block clicks) and the page's `approval: waiting`
 *   event; afterwards ApprovalUi.end() and `approval: done`, whatever the outcome (exceptions included).
 * - The CLI's 120 s deadline per send.
 * - On `needs_unlock` the passphrase sheet asks (title, lines and the grant pop-up from the needs_unlock fields), at
 *   most three attempts on `bad_passphrase`; the request is sent again with `auth`, `grant` only when canGrant and the
 *   user picked more than once (rebuilt and bounded here), and the pins of SPEC §13 (project id, env).
 * - A second needs_unlock is an error; a user cancellation (`denied` with `cancelled`) is the quiet `cancelled`.
 * - The passphrase lives only in the retry request built for one send; it is never logged or put in an error.
 */
import type { AgentFailure, AgentLink, ApprovalUi, GrantPick, Logger, PassphraseAsk, Presenter } from '../contracts.js'
import type { BridgeEvent } from '../../protocol.js'
import { isObject, jsonInt, own, type Json } from './validate.js'

/** The CLI's deadline for a request that can show a panel (longer than the helper's 60 s Touch ID timeout). */
export const APPROVAL_TIMEOUT_MS = 120_000
export const ATTEMPTS = 3
/** The grant pop-up's ceiling when the agent does not say (MAX_GRANT_MINUTES). */
const MAX_MINUTES = 720

export type Outcome =
  | { kind: 'response'; response: Json }
  | { kind: 'cancelled' }
  | { kind: 'failure'; failure: AgentFailure }

/** src/cli/unlock.ts PROJECT_REF_OPS / ENV_OPS: the fields pinned on the retry. */
export const PROJECT_REF_OPS: ReadonlySet<string> = new Set([
  'run', 'get', 'export', 'set', 'update_entry', 'remove', 'rename', 'copy_value', 'import',
  'project_rename', 'project_remove',
  'env_add', 'env_update', 'env_remove', 'env_rename', 'env_default',
])
export const ENV_OPS: ReadonlySet<string> = new Set(['run', 'get', 'export', 'set', 'update_entry', 'remove', 'rename', 'import'])

export interface ApprovalDeps {
  agent: AgentLink
  presenter: Presenter
  ui: ApprovalUi
  log: Logger
  /** One event to the page (the bridge drops it while no trusted page is ready). */
  push(event: BridgeEvent): void
}

const BUSY: AgentFailure = { code: 'invalid_request', message: 'another request is waiting for approval; finish it first', hints: [] }
const AGAIN: AgentFailure = { code: 'internal', message: 'the agent asked for approval again', hints: [] }

export class Approval {
  private running = false

  constructor(private readonly deps: ApprovalDeps) {}

  get busy(): boolean { return this.running }

  async run(request: Json): Promise<Outcome> {
    if (this.running) return { kind: 'failure', failure: BUSY }
    this.running = true
    const type = typeof request['type'] === 'string' ? request['type'] : '?'
    this.begin(type)
    try {
      return await this.loop(request)
    } finally {
      this.end(type)
      this.running = false
    }
  }

  private async loop(request: Json): Promise<Outcome> {
    const first = await this.deps.agent.send(request, APPROVAL_TIMEOUT_MS)
    if (!first.ok) return { kind: 'failure', failure: first.failure }
    const need = first.response
    if (need['type'] !== 'needs_unlock') return outcome(need)
    let wrong = false
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      const sheet = ask(need, request, ATTEMPTS - attempt + 1, wrong)
      const answer = await this.deps.presenter.askPassphrase(sheet)
      const passphrase = answer !== null && typeof answer.passphrase === 'string' ? answer.passphrase.normalize('NFC') : ''
      if (answer === null || passphrase.length === 0) return { kind: 'cancelled' }
      const r = await this.deps.agent.send(retry(request, need, passphrase, cleanGrant(answer.grant, sheet)), APPROVAL_TIMEOUT_MS)
      if (!r.ok) return { kind: 'failure', failure: r.failure }
      const res = r.response
      if (res['type'] === 'error' && res['code'] === 'bad_passphrase' && attempt < ATTEMPTS) {
        wrong = true
        continue
      }
      if (res['type'] === 'needs_unlock') return { kind: 'failure', failure: AGAIN }
      return outcome(res)
    }
    return { kind: 'cancelled' }
  }

  private begin(type: string): void {
    try {
      this.deps.ui.begin()
    } catch {
      this.deps.log.event('approval_ui_failed', { step: 'begin' })
    }
    this.deps.log.event('approval', { state: 'waiting', request: type })
    this.deps.push({ event: 'approval', state: 'waiting' })
  }

  private end(type: string): void {
    try {
      this.deps.ui.end()
    } catch {
      this.deps.log.event('approval_ui_failed', { step: 'end' })
    }
    this.deps.log.event('approval', { state: 'done', request: type })
    this.deps.push({ event: 'approval', state: 'done' })
  }
}

/** User cancellation is a quiet outcome; other denials and authentication failures remain errors. */
function outcome(response: Json): Outcome {
  if (response['type'] === 'error' && response['code'] === 'denied' && response['cancelled'] === true) return { kind: 'cancelled' }
  return { kind: 'response', response }
}

/**
 * The grant to send, rebuilt: minutes an integer 1..ask.maxMinutes, until-lock only when the sheet offered it, and
 * only when the sheet could grant at all. Anything else is "once" (null): never more than the user was offered.
 */
export function cleanGrant(grant: GrantPick | null | undefined, sheet: PassphraseAsk): Json | null {
  if (!sheet.canGrant || !isObject(grant)) return null
  if (own(grant, 'type') === 'until-lock') return sheet.untilLock ? { type: 'until-lock' } : null
  const minutes = jsonInt(own(grant, 'minutes'))
  if (own(grant, 'type') === 'minutes' && minutes !== null && minutes >= 1 && minutes <= sheet.maxMinutes) return { type: 'minutes', minutes }
  return null
}

/** SPEC §13 step 5: the original request with auth, grant (only when canGrant and not once) and the pins. */
export function retry(request: Json, need: Json, passphrase: string, grant: Json | null): Json {
  const out: Json = { ...request }
  const type = typeof request['type'] === 'string' ? request['type'] : ''
  out['auth'] = { passphrase }
  delete out['grant']
  if (need['canGrant'] === true && grant !== null) out['grant'] = grant
  const p = need['project']
  const id = isObject(p) ? p['id'] : undefined
  if (typeof id === 'string' && PROJECT_REF_OPS.has(type)) {
    out['project'] = { id }
    const create = out['create']
    if (isObject(create) && create['project'] !== undefined) {
      const rest: Json = { ...create }
      delete rest['project']
      if (Object.keys(rest).length === 0) delete out['create']
      else out['create'] = rest
    }
  }
  if (typeof need['env'] === 'string' && ENV_OPS.has(type)) out['env'] = need['env']
  return out
}

export const ADMIN_WORDS: Readonly<Record<string, string>> = {
  window_session: 'Unlock Load Secrets',
  project_add: 'Create project', project_rename: 'Rename project', project_remove: 'Remove project',
  env_add: 'Add an environment to',
  env_update: 'Change an environment of', env_rename: 'Rename an environment of',
  env_remove: 'Remove an environment from', env_default: 'Set the default environment of',
  copy_value: 'Copy a value in', settings_update: 'Change the settings', migrate: 'Migrate the vault',
}

const plural = (n: number): string => (n === 1 ? '' : 's')

/** The sheet's header, from the needs_unlock fields (as the terminal header of SPEC §13 step 3). */
export function ask(need: Json, request: Json, attemptsLeft: number, wrong: boolean): PassphraseAsk {
  const op = typeof need['op'] === 'string' ? need['op'] : typeof request['type'] === 'string' ? request['type'] : ''
  const reason = typeof need['reason'] === 'string' ? need['reason'] : 'admin'
  const projectObj = need['project']
  const project = isObject(projectObj) && typeof projectObj['name'] === 'string' ? projectObj['name'] : null
  const env = typeof need['env'] === 'string' ? need['env'] : null
  const names = Array.isArray(need['names']) ? need['names'].filter((n): n is string => typeof n === 'string') : []
  const place = project === null ? '' : env === null ? project : `${project} [${env}]`
  let title: string
  switch (reason) {
    case 'reveal':
      title = op === 'get'
        ? `${request['purpose'] === 'copy' ? 'Copy' : 'Reveal'} ${names[0] ?? 'a secret'} from ${place}`
        : `Export ${names.length} secret${plural(names.length)} from ${place}`
      break
    case 'write': {
      const shown = names.length > 4 ? `${names.slice(0, 4).join(', ')} and ${names.length - 4} more` : names.join(', ')
      title = `Change ${shown === '' ? 'secrets' : shown} in ${place}`
      break
    }
    case 'run':
      title = `Use ${names.length} secret${plural(names.length)} from ${place}`
      break
    default: {
      const words = Object.prototype.hasOwnProperty.call(ADMIN_WORDS, op) ? ADMIN_WORDS[op] as string : op.replaceAll('_', ' ')
      title = project === null ? words : `${words} ${project}`
    }
  }
  const lines: string[] = []
  if (typeof need['detail'] === 'string' && need['detail'] !== '') lines.push(need['detail'])
  if (typeof need['agent'] === 'string' && need['agent'] !== '') {
    lines.push(`Requested by an AI agent: ${need['agent']}. This approval covers this request only.`)
  } else if (need['verified'] === false) {
    const why = typeof need['whyUnverified'] === 'string' ? need['whyUnverified'] : 'the requesting process could not be verified'
    lines.push(`This approval covers this request only: ${why}.`)
  }
  const canGrant = need['canGrant'] === true
  const kind = need['grantKind'] === 'run' ? 'runs' : 'writes'
  const maxMinutes = Math.min(Math.max(jsonInt(need['maxMinutes']) ?? MAX_MINUTES, 1), MAX_MINUTES)
  return {
    title, lines, canGrant, grantLabel: `Remember for ${place} (${kind}):`,
    untilLock: canGrant && need['untilLock'] === true, maxMinutes, attemptsLeft, wrong,
  }
}
