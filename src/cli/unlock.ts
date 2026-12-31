/**
 * The client loop shared by every CLI command (ARCHITECTURE §13 "Client"). Owner: CLI.
 *
 * send(client, req, opts):
 * 1. Token. `req.type === 'run'` and LOCKET_TOKEN is set and non-empty → the request carries `token` and is sent
 *    once. A token is the only authorization path for that run: a `needs_unlock` answer is `internal` "the agent asked
 *    for approval of a token request" and nothing is prompted (no silent fallback to a prompt). Errors come back as
 *    `error token_invalid` / `token_mismatch` and exit 7 / 8 through expect(). LOCKET_TOKEN is read only by `run`;
 *    any other op that can need approval prints, once per client, `note: LOCKET_TOKEN is ignored here; tokens cover
 *    locket run only` when it is set.
 * 2. Otherwise: send; while pending, after 1.5 s, one dim stderr line `waiting for approval in the locket
 *    panel…` for a GUI caller without `auth` on an op that can show a panel. A run that still needs approval ends
 *    here: only the run window may ask. For other operations, `needs_unlock` → take the prompt lock
 *    (pathsFor(home).promptLock, 'wx', stale when its pid is dead or it is older than 5 min, refreshed every minute
 *    while held) and re-send with `caller.gui: false` (a covering grant may have appeared; the agent must not put its
 *    panel up a second time); still `needs_unlock` → without a TTY `no_auth_method` "cannot authenticate: no terminal
 *    for the passphrase prompt" (hint `run from an interactive shell`, exit 5).
 * 3. Terminal headers: `locket: reveal NAME from …` / `copy NAME from …` / `export N secrets from …` (reveal), `locket: change NAMES in
 *    PROJECT [ENV]` (write), `locket: OP PROJECT` (admin); then `detail` on its own line; then `requested by an AI
 *    agent: AGENT; this approval covers this request only` when an agent is in the chain, else `this approval covers
 *    this request only: WHY` when the requester is not verified.
 * 4. canGrant → askGrant (prompt/tty.ts: `Remember for PROJECT [ENV] (writes)? …`, `[l]` only when untilLock).
 *    Then `Passphrase:` (masked), three attempts with `! wrong passphrase (N attempts left)`, then `bad_passphrase`
 *    (exit 4).
 * 5. Re-send with `auth`, `grant` (only when canGrant and not once), `project: {id}` when needs_unlock.project.id is
 *    not null (for ops with a project ref; a pinned project drops `create.project`), and `env` = needs_unlock.env for
 *    ops whose `env` selects the environment (get, export, set, update_entry, remove, rename, import). Release
 *    the lock.
 * 6. A response with `grant` → `remembered until HH:MM for PROJECT [ENV] (KIND) from NAME (PID)  (locket grants ls)`
 *    (NAME (PID): the session the grant is bound to); a `project` response's `warnings` → one `note: …` line each.
 *    Both always printed, by send() itself unless `report: false` (the command then prints them with reportOutcome()
 *    where its own lines put them).
 *
 * Passphrase strings are NFC-normalized; the Buffer from the prompt is zeroed after use. A `token_request` never gets
 * `needs_unlock` (the token panel has no passphrase path); if one arrives it is `internal`, nothing prompted.
 */
import fs from 'node:fs/promises'
import type { GrantView, NeedsUnlock, Request, RequestType, Response } from '../protocol.js'
import type { AgentClient } from '../agent/client.js'
import type { GrantChoice } from '../types.js'
import { SecretsError, TOKEN_ENV } from '../types.js'
import { pathsFor } from '../paths.js'
import { ui } from '../ui.js'
import { shellJoin } from '../resolve.js'
import { zero } from '../crypto/index.js'
import { askGrant, askGrantFrom, hasTty, readSecret, readSecretFrom, type PromptIO } from '../prompt/tty.js'
import { count, displaySafe, when } from './format.js'

export type { NeedsUnlock }

/** How send() authenticates the user when the agent cannot. */
export interface Prompter {
  /**
   * Show the request (need), collect a passphrase and, when need.canGrant, a grant choice (asked once). attempt is
   * 1..3. null = cancelled.
   */
  ask(need: NeedsUnlock, attempt: number, req: Request): Promise<{ passphrase: Buffer; grant?: GrantChoice } | null>
  /** Called once when the agent is (probably) showing its panel. */
  waiting?(): void
  /** Called once when another prompt has held the prompt lock for half a second; `pid` is the holder's. */
  blocked?(pid: number | null): void
}

export interface SendOptions {
  /** Default: ttyPrompter() for this request (the /dev/tty prompts). */
  prompter?: Prompter
  /** false: send() does not print the remembered line and the warnings; the command calls reportOutcome(). */
  report?: boolean
  /** Extra (tests): terminal for the default prompter. Default: /dev/tty, one open per prompt. */
  io?: PromptIO
  /** Extra (tests): overrides hasTty() for the default prompter. */
  hasTty?: boolean
  /** false: never print the waiting line (setup without a usable helper: its scrypt alone may take longer). */
  waiting?: boolean
  /** Extra (tests): delay before the waiting line (default 1500 ms). */
  waitingAfterMs?: number
  /** Extra (tests): how often the held prompt lock's mtime is refreshed (default 60 s). */
  lockRefreshMs?: number
  /** Extra (tests): where LOCKET_TOKEN is read (default process.env). */
  env?: NodeJS.ProcessEnv
}

const MAX_PASSPHRASE_ATTEMPTS = 3
const LOCK_STALE_MS = 5 * 60 * 1000
const LOCK_POLL_MS = 100
const LOCK_REFRESH_MS = 60 * 1000
const LOCK_NOTICE_MS = 500
const WAITING_AFTER_MS = 1500
export const WAITING_LINE = 'waiting for approval in the Locket panel…'
export const TOKEN_IGNORED_NOTE = 'LOCKET_TOKEN is ignored here; tokens cover locket run only'
export const TOKEN_NEEDS_UNLOCK = 'the agent asked for approval of a token request'
export const NO_TERMINAL = 'cannot authenticate: no terminal for the passphrase prompt'

/** What a request waiting for another prompt says (Prompter.blocked). */
export function blockedLine(pid: number | null): string {
  return `waiting for another Locket prompt to finish${pid !== null ? ` (pid ${pid})` : ''}…`
}

/** Ops that never show the agent's panel: no waiting line for them. */
const NEVER_PANEL: ReadonlySet<RequestType> = new Set<RequestType>([
  'status', 'shutdown', 'list', 'describe_dir', 'grants_list', 'grant_revoke', 'lock', 'passphrase_change', 'protector_remove',
])

/** Ops that may need approval (they may answer needs_unlock, or the token panel): LOCKET_TOKEN means nothing to them. */
const APPROVAL_OPS: ReadonlySet<RequestType> = new Set<RequestType>([
  'run', 'get', 'export', 'set', 'update_entry', 'remove', 'rename', 'copy_value', 'import',
  'project_add', 'project_rename', 'project_remove',
  'env_add', 'env_update', 'env_remove', 'env_rename', 'env_default', 'settings_update', 'token_request',
])

/** Ops whose `project` field is a ProjectRef (pinned to needs_unlock.project.id on the retry). */
const PROJECT_REF_OPS: ReadonlySet<RequestType> = new Set<RequestType>([
  'run', 'get', 'export', 'set', 'update_entry', 'remove', 'rename', 'copy_value', 'import',
  'project_rename', 'project_remove',
  'env_add', 'env_update', 'env_remove', 'env_rename', 'env_default',
])

/** Ops whose `env` field selects the environment acted on (pinned to needs_unlock.env on the retry). */
const ENV_OPS: ReadonlySet<RequestType> = new Set<RequestType>([
  'run', 'get', 'export', 'set', 'update_entry', 'remove', 'rename', 'import',
])

function errnoCode(e: unknown): string {
  if (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string') return (e as { code: string }).code
  return 'unknown'
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return errnoCode(e) !== 'ESRCH'
  }
}

/** Stale when its pid is dead, or it is older than 5 min. An unreadable pid counts only by age. */
async function lockIsStale(lockPath: string): Promise<boolean> {
  let st
  try {
    st = await fs.stat(lockPath)
  } catch {
    return true   // vanished: the next 'wx' decides
  }
  if (Date.now() - st.mtimeMs > LOCK_STALE_MS) return true
  const text = await fs.readFile(lockPath, 'utf8').catch(() => null)
  if (text === null) return false
  const pid = Number.parseInt(text.trim(), 10)
  if (!Number.isInteger(pid) || pid <= 0) return false
  return !pidAlive(pid)
}

async function lockHolder(lockPath: string): Promise<number | null> {
  const text = await fs.readFile(lockPath, 'utf8').catch(() => '')
  const pid = Number.parseInt(text.trim(), 10)
  return Number.isInteger(pid) && pid > 0 ? pid : null
}

/**
 * Create the prompt lock with 'wx'; wait (polling) while another live CLI holds it, saying so once after half a
 * second. While held, its mtime is refreshed (a prompt may stay open longer than the 5-minute staleness).
 */
async function acquirePromptLock(lockPath: string, opts: { onWait?: (pid: number | null) => void; refreshMs?: number } = {}): Promise<() => Promise<void>> {
  const since = Date.now()
  let told = false
  for (;;) {
    try {
      const fh = await fs.open(lockPath, 'wx', 0o600)
      try {
        await fh.writeFile(`${process.pid}\n`)
      } finally {
        await fh.close()
      }
      const refresh = setInterval(() => {
        const t = new Date()
        void fs.utimes(lockPath, t, t).catch(() => undefined)
      }, opts.refreshMs ?? LOCK_REFRESH_MS)
      refresh.unref()
      return async () => {
        clearInterval(refresh)
        await fs.unlink(lockPath).catch(() => undefined)
      }
    } catch (e) {
      const code = errnoCode(e)
      if (code !== 'EEXIST') throw new SecretsError('io', `cannot create the prompt lock (${code})`)
      if (await lockIsStale(lockPath)) {
        await fs.unlink(lockPath).catch(() => undefined)
        continue
      }
      if (!told && Date.now() - since >= LOCK_NOTICE_MS) {
        told = true
        try {
          opts.onWait?.(await lockHolder(lockPath))
        } catch {
          // a broken notice must not break the request
        }
      }
      await sleep(LOCK_POLL_MS)
    }
  }
}

/** `PROJECT [ENV]` (the env cyan), `PROJECT`, or '' for a vault-wide op. */
function place(need: Pick<NeedsUnlock, 'project' | 'env'>): string {
  if (need.project === null) return need.env !== null ? `[${ui.envLabel(need.env)}]` : ''
  return need.env !== null ? `${need.project.name} [${ui.envLabel(need.env)}]` : need.project.name
}

function withPlace(text: string, prep: 'from' | 'in', need: NeedsUnlock): string {
  const p = place(need)
  return p === '' ? text : `${text} ${prep} ${p}`
}

/**
 * The header of a terminal approval (§13 step 3): the first line, then `detail`, then the agent or unverified line.
 * `req` is the request that got needs_unlock (its command and, for get, its purpose).
 */
export function unlockHeader(need: NeedsUnlock, req: Request): string[] {
  let first: string
  switch (need.reason) {
    case 'run': {
      const command = 'caller' in req ? displaySafe(shellJoin(req.caller.command)) : ''
      first = withPlace(`locket: ${command !== '' ? command : need.op} needs ${count(need.names.length, 'secret')}`, 'from', need)
      break
    }
    case 'reveal': {
      if (need.op === 'export') {
        first = withPlace(`locket: export ${count(need.names.length, 'secret')}`, 'from', need)
      } else {
        const verb = req.type === 'get' && req.purpose === 'copy' ? 'copy' : 'reveal'
        first = withPlace(`locket: ${verb} ${displaySafe(need.names.join(', ') || (req.type === 'get' ? req.name : 'a secret'))}`, 'from', need)
      }
      break
    }
    case 'write':
      first = withPlace(`locket: change ${need.names.length > 0 ? displaySafe(need.names.join(', ')) : 'secrets'}`, 'in', need)
      break
    case 'admin':
    default:
      first = `locket: ${need.op}${need.project !== null ? ` ${need.project.name}` : ''}`
      break
  }
  const lines = [first]
  if (need.detail !== undefined && need.detail.trim() !== '') lines.push(displaySafe(need.detail.trim()))
  if (need.agent !== null) {
    lines.push(`requested by an AI agent: ${displaySafe(need.agent)}; this approval covers this request only`)
  } else if (!need.verified) {
    const why = need.whyUnverified !== undefined && need.whyUnverified.trim() !== ''
      ? need.whyUnverified.trim()
      : 'the calling process could not be verified'
    lines.push(`this approval covers this request only: ${displaySafe(why)}`)
  }
  return lines
}

/**
 * `remembered until HH:MM for PROJECT [ENV] (runs|writes) from NAME (PID)  (locket grants ls)` (§13 step 6): NAME (PID)
 * is the session the grant is bound to (left out when an older agent does not say).
 */
export function rememberedLine(grant: GrantView, now: number = Date.now()): string {
  const kind = grant.kind === 'run' ? 'runs' : 'writes'
  const until = grant.until === 'lock'
    ? `the screen locks (at most until ${when(grant.expires_at, now)})`
    : when(grant.expires_at, now)
  const from = grant.root !== undefined ? ` from ${displaySafe(grant.root.name)} (${grant.root.pid})` : ''
  return `remembered until ${until} for ${grant.project.name} [${ui.envLabel(grant.env)}] (${kind})${from}  (locket grants ls)`
}

/** The `project` response's warnings (one `note:` line each), then the remembered line of a created grant. */
export function reportOutcome(res: Response, now: number = Date.now()): void {
  if (res.type === 'project') for (const w of res.warnings ?? []) ui.note(w)
  if ((res.type === 'project' || res.type === 'run') && res.grant !== undefined) ui.info(rememberedLine(res.grant, now))
}

export interface TtyPrompterOptions {
  /** Tests: the terminal. Default: /dev/tty, opened per prompt. */
  io?: PromptIO
  /** Tests: overrides hasTty(). */
  hasTty?: boolean
}

/**
 * The /dev/tty Prompter. Attempt 1: no TTY → no_auth_method; else the header (always, quiet or not), then the grant
 * question when canGrant (asked once), then `Passphrase: `. Later attempts: `! wrong passphrase (N attempts left)`,
 * then `Passphrase: ` again. Ctrl-C / Escape reject with SecretsError('cancelled') from the prompt itself.
 */
export function ttyPrompter(opts: TtyPrompterOptions = {}): Prompter {
  const io = opts.io
  let grant: GrantChoice | undefined
  return {
    async ask(need, attempt, req) {
      if (attempt <= 1) {
        if (!(opts.hasTty ?? hasTty())) throw new SecretsError('no_auth_method', NO_TERMINAL, ['run from an interactive shell'])
        for (const line of unlockHeader(need, req)) ui.info(line)
        if (need.canGrant) {
          const target = { project: need.project?.name ?? '', env: need.env, kind: need.grantKind ?? (need.reason === 'run' ? 'run' : 'write') } as const
          const g = { untilLock: need.untilLock !== false, ...(need.maxMinutes !== undefined ? { maxMinutes: need.maxMinutes } : {}) }
          grant = io ? await askGrantFrom(() => io, target, g) : await askGrant(target, g)
        }
      } else {
        const left = Math.max(0, MAX_PASSPHRASE_ATTEMPTS - attempt + 1)
        ui.warn(`wrong passphrase (${count(left, 'attempt')} left)`)
      }
      const passphrase = io ? await readSecretFrom(io, 'Passphrase') : await readSecret('Passphrase')
      return grant !== undefined ? { passphrase, grant } : { passphrase }
    },
    waiting() {
      ui.dim(WAITING_LINE)
    },
    blocked(pid) {
      ui.dim(blockedLine(pid))
    },
  }
}

/** The retry (§13 step 5): the original request with auth, grant and the pins. */
export function retryRequest(req: Request, need: NeedsUnlock, passphrase: string, grant: GrantChoice | undefined): Request {
  if (req.type === 'status' || req.type === 'shutdown' || req.type === 'setup') return req
  const out = { ...req, auth: { passphrase } } as Record<string, unknown>
  delete out['grant']
  if (need.canGrant && grant !== undefined && grant.type !== 'once') out['grant'] = grant
  if (need.project !== null && need.project.id !== null && PROJECT_REF_OPS.has(req.type)) {
    out['project'] = { id: need.project.id }
    const create = out['create'] as { project?: unknown; env?: boolean } | undefined
    if (create !== undefined && create.project !== undefined) {
      const rest: { env?: boolean } = {}
      if (create.env !== undefined) rest.env = create.env
      if (rest.env === undefined) delete out['create']
      else out['create'] = rest
    }
  }
  if (need.env !== null && ENV_OPS.has(req.type)) out['env'] = need.env
  return out as unknown as Request
}

/** True when the agent may answer this request with a panel (so a wait is worth announcing). */
function mayShowPanel(req: Request): boolean {
  if (NEVER_PANEL.has(req.type)) return false
  if (!('caller' in req) || req.caller.gui !== true) return false
  return !('auth' in req) || req.auth === undefined
}

/** `client.request(req)`, calling `waiting` once if no response arrived within `afterMs`. */
async function requestWithWaiting(client: AgentClient, req: Request, waiting: (() => void) | undefined, afterMs: number): Promise<Response> {
  if (waiting === undefined || !mayShowPanel(req)) return client.request(req)
  let answered = false
  const timer = setTimeout(() => {
    if (answered) return
    try {
      waiting()
    } catch {
      // a broken notice must not break the request
    }
  }, afterMs)
  try {
    return await client.request(req)
  } finally {
    answered = true
    clearTimeout(timer)
  }
}

/** The re-send under the prompt lock says `caller.gui: false`: the agent must not put its panel up a second time. */
function withoutPanel(req: Request): Request {
  if (!('caller' in req) || req.caller.gui !== true) return req
  return { ...req, caller: { ...req.caller, gui: false } } as Request
}

/** Clients that already printed the LOCKET_TOKEN note (once per client, i.e. per CLI process). */
const tokenNoted = new WeakSet<object>()

export async function send(client: AgentClient, req: Request, opts: SendOptions = {}): Promise<Response> {
  const env = opts.env ?? process.env
  const token = env[TOKEN_ENV]
  const hasToken = token !== undefined && token !== ''
  const finish = (res: Response): Response => {
    if (opts.report !== false) reportOutcome(res)
    return res
  }

  if (req.type === 'run' && hasToken) {
    const res = await client.request({ ...req, token })
    if (res.type === 'needs_unlock') throw new SecretsError('internal', TOKEN_NEEDS_UNLOCK)
    return finish(res)
  }
  if (hasToken && APPROVAL_OPS.has(req.type) && !tokenNoted.has(client)) {
    tokenNoted.add(client)
    ui.note(TOKEN_IGNORED_NOTE)
  }

  const prompter = opts.prompter ?? ttyPrompter({
    ...(opts.io !== undefined ? { io: opts.io } : {}),
    ...(opts.hasTty !== undefined ? { hasTty: opts.hasTty } : {}),
  })
  const waiting = opts.waiting === false ? undefined : prompter.waiting?.bind(prompter)
  const first = await requestWithWaiting(client, req, waiting, opts.waitingAfterMs ?? WAITING_AFTER_MS)
  if (first.type !== 'needs_unlock') return finish(first)
  if (req.type === 'token_request') throw new SecretsError('internal', TOKEN_NEEDS_UNLOCK)
  if (req.type === 'run') {
    if (!req.caller.gui) throw new SecretsError('no_gui', 'this run needs approval on the Mac’s screen')
    throw new SecretsError('no_auth_method', 'this run needs approval in the Locket window', [
      'locket doctor  # check approval window availability',
    ])
  }

  const release = await acquirePromptLock(pathsFor(client.home).promptLock, {
    onWait: pid => prompter.blocked?.(pid),
    ...(opts.lockRefreshMs !== undefined ? { refreshMs: opts.lockRefreshMs } : {}),
  })
  try {
    const second = await client.request(withoutPanel(req))
    if (second.type !== 'needs_unlock') return finish(second)
    const need = second
    for (let attempt = 1; ; attempt++) {
      const answer = await prompter.ask(need, attempt, req)
      if (answer === null) throw new SecretsError('cancelled', 'cancelled')
      let passphrase: string
      try {
        passphrase = answer.passphrase.toString('utf8').normalize('NFC')
      } finally {
        zero(answer.passphrase)
      }
      const res = await client.request(retryRequest(req, need, passphrase, answer.grant))
      if (res.type === 'error' && res.code === 'bad_passphrase') {
        if (attempt >= MAX_PASSPHRASE_ATTEMPTS) throw new SecretsError('bad_passphrase', res.message, res.hints ?? [])
        continue
      }
      if (res.type === 'needs_unlock') throw new SecretsError('internal', 'the agent asked again for approval after the passphrase was given')
      return finish(res)
    }
  } finally {
    await release()
  }
}

/**
 * Throw SecretsError for an `error` response; return the response otherwise (typed narrowing helper). An `error
 * denied` keeps the agent's message, `request denied` when it sent none (exit 4).
 */
export function expect<T extends Response['type']>(res: Response, type: T): Extract<Response, { type: T }> {
  if (res.type === 'error') {
    const message = res.code === 'denied' && res.message.trim() === '' ? 'request denied' : res.message
    throw new SecretsError(res.code, message, res.hints ?? [])
  }
  if (res.type !== type) throw new SecretsError('internal', `unexpected ${res.type} response from the agent (expected ${type})`)
  return res as Extract<Response, { type: T }>
}
