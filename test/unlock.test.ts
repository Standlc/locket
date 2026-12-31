/**
 * cli/unlock.ts send() (ARCHITECTURE §13): the token path (no silent fallback), the LOCKET_TOKEN note, the waiting
 * line, the prompt lock and the gui:false re-send, the header (verified: false included), the grant question, three
 * passphrase attempts, the retry pins, the remembered line and the warnings. A fake agent client answers from a
 * script; a fake terminal answers each prompt as it appears.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  NO_TERMINAL, TOKEN_IGNORED_NOTE, TOKEN_NEEDS_UNLOCK, WAITING_LINE, expect as expectResponse, rememberedLine, reportOutcome,
  retryRequest, send, unlockHeader,
} from '../src/cli/unlock.js'
import type { AgentClient } from '../src/agent/client.js'
import type { PromptIO } from '../src/prompt/tty.js'
import { API, summary } from './helpers/cli.js'
import { grantPromptLabel } from '../src/prompt/tty.js'
import { clock, when } from '../src/cli/format.js'
import { pathsFor } from '../src/paths.js'
import { PROTOCOL_VERSION } from '../src/protocol.js'
import type { GrantView, NeedsUnlock, Request, Response } from '../src/protocol.js'
import { SecretsError, exitCodeFor } from '../src/types.js'
import type { CallerContext } from '../src/types.js'

const caller: CallerContext = {
  pid: 4242, cwd: '/work/api', repo: { identity: 'github.com/acme/api', commonDir: '/work/api/.git', root: '/work/api' },
  command: ['npm', 'test'], tty: true, gui: true, client: 'cli',
}
const runReq: Request = { type: 'run', v: PROTOCOL_VERSION, caller }
const TOKEN = 'locket_' + 'B'.repeat(43)

let home: string
let stderr: string[]
let spy: { mockRestore(): void }

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  stderr = []
  spy = vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: string | Uint8Array) => {
    stderr.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'))
    return true
  }) as typeof process.stderr.write)
})

afterEach(async () => {
  spy.mockRestore()
  vi.restoreAllMocks()
  await fs.rm(home, { recursive: true, force: true })
})

// eslint-disable-next-line no-control-regex
const plain = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '')
const err = (): string => plain(stderr.join(''))
const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))
const lockPath = (): string => pathsFor(home).promptLock

function need(over: Partial<NeedsUnlock> = {}): NeedsUnlock {
  return {
    type: 'needs_unlock', methods: ['passphrase'], reason: 'run', op: 'run', project: { id: 'p-api', name: 'api' }, env: 'staging',
    names: ['DB_URL', 'STRIPE_KEY'], missing: [], canGrant: false, agent: null, verified: false,
    whyUnverified: 'the native helper is not available, so the calling process cannot be verified', ...over,
  }
}
const runOk = (over: Partial<Extract<Response, { type: 'run' }>> = {}): Response => ({
  type: 'run', project: { id: 'p-api', name: 'api' }, env: 'staging', environment: { name: 'staging' }, values: [], missing: [],
  outcome: 'prompt', agent: null, ...over,
})
const BAD: Response = { type: 'error', code: 'bad_passphrase', message: 'wrong passphrase' }

type Scripted = Response | ((req: Request) => Response | Promise<Response>)

function fakeClient(script: Scripted[]) {
  const requests: Request[] = []
  const lockAt: (string | null)[] = []
  const client = {
    home,
    async request(req: Request): Promise<Response> {
      requests.push(structuredClone(req))
      lockAt.push(await fs.readFile(lockPath(), 'utf8').catch(() => null))
      const next = script.shift()
      if (next === undefined) throw new Error('fake client: no scripted response left')
      return typeof next === 'function' ? next(req) : next
    },
  }
  return { client: client as unknown as AgentClient, requests, lockAt }
}

/** A fake terminal answering each prompt (Passphrase, Remember for, Minutes) with the next answer as it appears. */
function fakeTerminal(answers: string[]) {
  const input = new PassThrough() as PassThrough & { setRawMode: (m: boolean) => void }
  input.setRawMode = () => undefined
  const shown: string[] = []
  const io: PromptIO = {
    input,
    write: text => {
      if (text === 'Passphrase: ' || text.startsWith('Remember for ') || text.startsWith('Minutes (')) {
        shown.push(text)
        const a = answers.shift()
        if (a !== undefined) setImmediate(() => input.write(a))
      }
    },
    close: () => undefined,
  }
  return { io, shown }
}

// ---------------------------------------------------------------------------

describe('send: plain responses', () => {
  it('returns a response that needs nothing; prints a project response\'s warnings and a created grant', async () => {
    // Keep the 15-minute grant on the same local date, even when this suite runs near midnight.
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 8, 12, 0).getTime())
    const grant: GrantView = {
      id: 'g1', kind: 'write', project: { id: 'p-api', name: 'api' }, env: 'staging', names: 'all', until: 'time',
      created_at: Date.now(), expires_at: Date.now() + 15 * 60_000, requester: 'locket ← zsh ← iTerm2',
    }
    const res: Response = { type: 'project', project: {} as never, warnings: ['a', 'b'], grant }
    const { client, requests } = fakeClient([res])
    expect(await send(client, { type: 'list', v: PROTOCOL_VERSION, caller })).toBe(res)
    expect(requests).toHaveLength(1)
    expect(err()).toBe(`note: a\nnote: b\nremembered until ${clock(grant.expires_at)} for api [staging] (writes)  (locket grants ls)\n`)
  })

  it('report: false leaves the warnings and the remembered line to the command', async () => {
    const { client } = fakeClient([{ type: 'project', project: {} as never, warnings: ['a'] }])
    await send(client, { type: 'list', v: PROTOCOL_VERSION, caller }, { report: false })
    expect(err()).toBe('')
  })
})

describe('send: LOCKET_TOKEN', () => {
  it('run carries the token; the answer is returned as it is (errors exit 7 / 8 through expect)', async () => {
    const tokenErr: Response = { type: 'error', code: 'token_invalid', message: 'LOCKET_TOKEN is not known to this agent (it was never issued here, or the agent restarted since)', hints: ['x'] }
    const { client, requests } = fakeClient([tokenErr])
    const res = await send(client, runReq, { env: { LOCKET_TOKEN: TOKEN } })
    expect((requests[0] as Extract<Request, { type: 'run' }>).token).toBe(TOKEN)
    expect(res).toBe(tokenErr)
    try {
      expectResponse(res, 'run')
      expect.unreachable()
    } catch (e) {
      expect(e).toBeInstanceOf(SecretsError)
      expect(exitCodeFor((e as SecretsError).code)).toBe(7)
    }
    expect(exitCodeFor('token_mismatch')).toBe(8)
  })

  it('needs_unlock to a token run is internal: nothing is prompted, no second request, no waiting line', async () => {
    const t = fakeTerminal(['hunter2\r'])
    const { client, requests } = fakeClient([need()])
    await expect(send(client, runReq, { env: { LOCKET_TOKEN: TOKEN }, io: t.io, hasTty: true, waitingAfterMs: 0 })).rejects.toMatchObject({ code: 'internal', message: TOKEN_NEEDS_UNLOCK })
    expect(requests).toHaveLength(1)
    expect(t.shown).toEqual([])
    expect(err()).toBe('')
    expect(await fs.readFile(lockPath()).catch(() => null)).toBeNull()
  })

  it('an empty LOCKET_TOKEN is no token', async () => {
    const { client, requests } = fakeClient([runOk()])
    await send(client, runReq, { env: { LOCKET_TOKEN: '' } })
    expect((requests[0] as Extract<Request, { type: 'run' }>).token).toBeUndefined()
  })

  it('other ops never send it; one that can need approval prints the note once per client; list does not', async () => {
    const setReq: Request = { type: 'set', v: PROTOCOL_VERSION, caller, name: 'A', value: 'eA==' }
    const { client, requests } = fakeClient([{ type: 'ok' }, { type: 'ok' }, { type: 'ok' }])
    await send(client, { type: 'list', v: PROTOCOL_VERSION, caller }, { env: { LOCKET_TOKEN: TOKEN } })
    expect(err()).toBe('')
    await send(client, setReq, { env: { LOCKET_TOKEN: TOKEN } })
    await send(client, setReq, { env: { LOCKET_TOKEN: TOKEN } })
    expect(err()).toBe(`note: ${TOKEN_IGNORED_NOTE}\n`)
    expect(TOKEN_IGNORED_NOTE).toBe('LOCKET_TOKEN is ignored here; tokens cover locket run only')
    expect(requests.every(r => !('token' in r))).toBe(true)
  })

  it('a token_request answered needs_unlock is internal (the token panel has no passphrase path)', async () => {
    const t = fakeTerminal(['x\r'])
    const req: Request = { type: 'token_request', v: PROTOCOL_VERSION, caller, env: 'staging', names: ['A'], duration: { type: 'minutes', minutes: 60 } }
    const { client, requests } = fakeClient([need({ op: 'token_request' })])
    await expect(send(client, req, { io: t.io, hasTty: true })).rejects.toMatchObject({ code: 'internal' })
    expect(requests).toHaveLength(1)
    expect(t.shown).toEqual([])
  })
})

describe('send: the waiting line', () => {
  it('a GUI caller without auth on a panel op: one dim line after the delay', async () => {
    const { client } = fakeClient([async () => { await sleep(80); return runOk() }])
    await send(client, runReq, { waitingAfterMs: 10 })
    expect(err()).toBe(`${WAITING_LINE}\n`)
    expect(WAITING_LINE).toBe('waiting for approval in the Locket panel…')
  })

  it('not before the delay, not for list, not over SSH, not with auth', async () => {
    const quick = fakeClient([runOk()])
    await send(quick.client, runReq, { waitingAfterMs: 50 })
    await sleep(70)
    const slow = (): Scripted => async () => { await sleep(60); return { type: 'ok' } }
    const c = fakeClient([slow(), slow(), slow(), slow()])
    await send(c.client, { type: 'list', v: PROTOCOL_VERSION, caller }, { waitingAfterMs: 5 })
    await send(c.client, { ...runReq, caller: { ...caller, gui: false } }, { waitingAfterMs: 5 })
    await send(c.client, { ...runReq, auth: { passphrase: 'p' } } as Request, { waitingAfterMs: 5 })
    expect(err()).toBe('')
  })

  it('waiting: false never prints it', async () => {
    const { client } = fakeClient([async () => { await sleep(40); return { type: 'setup', touch_id: 'unavailable' } }])
    await send(client, { type: 'setup', v: PROTOCOL_VERSION, caller, passphrase: 'x' }, { waitingAfterMs: 5, waiting: false })
    expect(err()).toBe('')
  })
})

describe('send: needs_unlock', () => {
  const setReq: Request = { type: 'set', v: PROTOCOL_VERSION, caller, name: 'A', value: 'eA==' }
  const projectOk = { type: 'project' as const, project: summary(API, caller) }
  const writeNeed = (over: Partial<NeedsUnlock> = {}) => need({ reason: 'write', op: 'set', names: ['A'], ...over })

  it.each([true, false])('a run never retries or opens a terminal prompt (gui=%s)', async gui => {
    const req = { ...runReq, caller: { ...caller, gui } }
    const { client, requests } = fakeClient([need({ canGrant: true, grantKind: 'run' })])
    const t = fakeTerminal([])
    await expect(send(client, req, { io: t.io, hasTty: true })).rejects.toMatchObject({ code: gui ? 'no_auth_method' : 'no_gui' })
    expect(requests).toEqual([req])
    expect(t.shown).toEqual([])
    expect(err()).toBe('')
    expect(await fs.stat(lockPath()).catch(() => null)).toBeNull()
  })

  it('re-sends under the prompt lock with caller.gui false; a covering answer returns without a prompt', async () => {
    const { client, requests, lockAt } = fakeClient([writeNeed(), projectOk])
    const t = fakeTerminal([])
    const res = await send(client, setReq, { io: t.io, hasTty: true })
    expect(res).toMatchObject({ type: 'project' })
    expect(requests).toHaveLength(2)
    expect((requests[1] as Extract<Request, { type: 'set' }>).caller.gui).toBe(false)
    expect(lockAt[0]).toBeNull()
    expect(lockAt[1]).toBe(`${process.pid}\n`)
    expect(t.shown).toEqual([])
    expect(await fs.readFile(lockPath()).catch(() => null)).toBeNull()
  })

  it('still needs_unlock and no terminal: no_auth_method (exit 5), the lock released', async () => {
    const { client } = fakeClient([writeNeed(), writeNeed()])
    await expect(send(client, setReq, { hasTty: false })).rejects.toMatchObject({ code: 'no_auth_method', message: NO_TERMINAL, hints: ['run from an interactive shell'] })
    expect(exitCodeFor('no_auth_method')).toBe(5)
    expect(await fs.readFile(lockPath()).catch(() => null)).toBeNull()
  })

  it('unverified requester: the header says the approval covers this request only, no grant question; the retry pins project and env', async () => {
    const { client, requests } = fakeClient([writeNeed(), writeNeed(), projectOk])
    const t = fakeTerminal(['correct horse\r'])
    await send(client, setReq, { io: t.io, hasTty: true })
    expect(t.shown).toEqual(['Passphrase: '])
    expect(err()).toBe([
      'locket: change A in api [staging]',
      'this approval covers this request only: the native helper is not available, so the calling process cannot be verified',
      '',
    ].join('\n'))
    const retry = requests[2] as Extract<Request, { type: 'set' }>
    expect(retry.auth).toEqual({ passphrase: 'correct horse' })
    expect(retry.project).toEqual({ id: 'p-api' })
    expect(retry.env).toBe('staging')
    expect(retry.grant).toBeUndefined()
    expect(retry.caller.gui).toBe(true)
  })

  it('canGrant: the grant question (no [l] when untilLock is false), the chosen grant on the retry, the remembered line', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(new Date(2026, 10, 8, 12, 0).getTime())
    const grant: GrantView = {
      id: 'g2', kind: 'write', project: { id: 'p-api', name: 'api' }, env: 'staging', names: 'all', until: 'time',
      created_at: Date.now(), expires_at: Date.now() + 15 * 60_000, requester: 'locket ← zsh ← iTerm2',
    }
    const n = writeNeed({ verified: true, whyUnverified: undefined, canGrant: true, grantKind: 'write', untilLock: false, maxMinutes: 720 })
    const { client, requests } = fakeClient([n, n, { ...projectOk, grant }])
    const t = fakeTerminal(['f', 'pw\r'])
    await send(client, setReq, { io: t.io, hasTty: true })
    const label = grantPromptLabel({ project: 'api', env: 'staging', kind: 'write' }, { untilLock: false })
    expect(label).toBe('Remember for api [staging] (writes)? [o]nce  [f] 15 min  [h] 1 hour  [4] 4 hours  [c] custom  (Enter = once)')
    expect(t.shown).toEqual([`${label} `, 'Passphrase: '])
    expect((requests[2] as Extract<Request, { type: 'set' }>).grant).toEqual({ type: 'minutes', minutes: 15 })
    expect(err()).toBe([
      'locket: change A in api [staging]',
      `remembered until ${clock(grant.expires_at)} for api [staging] (writes)  (locket grants ls)`,
      '',
    ].join('\n'))
  })

  it('once sends no grant; with untilLock the question offers [l]; a write grant says (writes)', async () => {
    const n = need({ reason: 'write', op: 'set', names: ['A'], verified: true, canGrant: true, grantKind: 'write', untilLock: true })
    const { client, requests } = fakeClient([n, n, { type: 'project', project: {} as never }])
    const t = fakeTerminal(['\r', 'pw\r'])
    await send(client, setReq, { io: t.io, hasTty: true })
    expect(t.shown[0]).toBe(`${grantPromptLabel({ project: 'api', env: 'staging', kind: 'write' }, { untilLock: true })} `)
    expect(t.shown[0]).toContain('[l] until lock (max 12h)')
    expect(t.shown[0]).toContain('(writes)')
    expect((requests[2] as Extract<Request, { type: 'set' }>).grant).toBeUndefined()
  })

  it('three wrong passphrases: bad_passphrase (exit 4), with the attempts left in between', async () => {
    const { client, requests } = fakeClient([writeNeed(), writeNeed(), BAD, BAD, BAD])
    const t = fakeTerminal(['a\r', 'b\r', 'c\r'])
    await expect(send(client, setReq, { io: t.io, hasTty: true })).rejects.toMatchObject({ code: 'bad_passphrase' })
    expect(exitCodeFor('bad_passphrase')).toBe(4)
    expect(requests).toHaveLength(5)
    expect(err()).toContain('! wrong passphrase (2 attempts left)\n! wrong passphrase (1 attempt left)\n')
    expect(await fs.readFile(lockPath()).catch(() => null)).toBeNull()
  })

  it('a wrong passphrase then the right one succeeds', async () => {
    const { client } = fakeClient([writeNeed(), writeNeed(), BAD, projectOk])
    const t = fakeTerminal(['a\r', 'b\r'])
    expect(await send(client, setReq, { io: t.io, hasTty: true })).toMatchObject({ type: 'project' })
  })

  it('a second needs_unlock after the passphrase is internal', async () => {
    const { client } = fakeClient([writeNeed(), writeNeed(), writeNeed()])
    const t = fakeTerminal(['a\r'])
    await expect(send(client, setReq, { io: t.io, hasTty: true })).rejects.toMatchObject({ code: 'internal' })
  })
})

describe('the header (§13 step 3)', () => {
  const get = (purpose: 'reveal' | 'copy'): Request => ({ type: 'get', v: PROTOCOL_VERSION, caller, name: 'DB_URL', purpose })

  it('run, reveal, copy, export, write, admin', () => {
    expect(unlockHeader(need({ verified: true, whyUnverified: undefined }), runReq).map(plain)).toEqual(['locket: npm test needs 2 secrets from api [staging]'])
    expect(unlockHeader(need({ verified: true, whyUnverified: undefined, names: ['A'] }), runReq).map(plain)).toEqual(['locket: npm test needs 1 secret from api [staging]'])
    const reveal = need({ reason: 'reveal', op: 'get', names: ['DB_URL'], verified: true, whyUnverified: undefined })
    expect(unlockHeader(reveal, get('reveal')).map(plain)).toEqual(['locket: reveal DB_URL from api [staging]'])
    expect(unlockHeader(reveal, get('copy')).map(plain)).toEqual(['locket: copy DB_URL from api [staging]'])
    const exp = need({ reason: 'reveal', op: 'export', names: ['A', 'B', 'C'], verified: true, whyUnverified: undefined })
    expect(unlockHeader(exp, { type: 'export', v: PROTOCOL_VERSION, caller }).map(plain)).toEqual(['locket: export 3 secrets from api [staging]'])
    const write = need({ reason: 'write', op: 'rename', names: ['A', 'B'], verified: true, whyUnverified: undefined })
    expect(unlockHeader(write, runReq).map(plain)).toEqual(['locket: change A, B in api [staging]'])
    const admin = need({ reason: 'admin', op: 'env_default', env: null, names: [], verified: true, whyUnverified: undefined, detail: 'sets the default of api to staging' })
    expect(unlockHeader(admin, runReq).map(plain)).toEqual(['locket: env_default api', 'sets the default of api to staging'])
    const vault = need({ reason: 'admin', op: 'settings_update', project: null, env: null, names: [], verified: true, whyUnverified: undefined })
    expect(unlockHeader(vault, runReq).map(plain)).toEqual(['locket: settings_update'])
  })

  it('a project being created (id null) is named; detail then the agent line', () => {
    const n = need({ reason: 'write', op: 'set', project: { id: null, name: 'new' }, names: ['PSQL_URL'], agent: 'claude (4242)', verified: true, whyUnverified: undefined, detail: 'creates project new (repo:github.com/acme/new)' })
    expect(unlockHeader(n, runReq).map(plain)).toEqual([
      'locket: change PSQL_URL in new [staging]',
      'creates project new (repo:github.com/acme/new)',
      'requested by an AI agent: claude (4242); this approval covers this request only',
    ])
  })

  it('what the caller chose (its command, the agent name, the reason) shows as text, never as terminal controls', () => {
    const rlo = String.fromCodePoint(0x202e)
    const hostile: Request = { type: 'run', v: PROTOCOL_VERSION, caller: { ...caller, command: ['npm', `test\x1b[1A\x1b[2K${rlo}`] } }
    const lines = unlockHeader(need({ agent: `claude\x1b[8m${rlo} (4242)`, verified: true, whyUnverified: undefined, detail: 'line one\nline\x07two' }), hostile)
    expect(lines.map(plain)).toEqual([
      `locket: npm 'test�[1A�[2K�' needs 2 secrets from api [staging]`,
      'line one↵line�two',
      'requested by an AI agent: claude�[8m� (4242); this approval covers this request only',
    ])
    expect(unlockHeader(need({ whyUnverified: `odd\x1b[2J${rlo}` }), runReq).map(plain)[1]).toBe('this approval covers this request only: odd�[2J�')
    for (const l of lines.map(plain)) expect(l).not.toMatch(/[\x00-\x1f\x7f-\x9f]/)
  })

  it('verified: false says why', () => {
    expect(unlockHeader(need({ whyUnverified: 'the native helper could not read the calling process' }), runReq).map(plain)[1])
      .toBe('this approval covers this request only: the native helper could not read the calling process')
    expect(unlockHeader(need({ whyUnverified: undefined }), runReq).map(plain)[1])
      .toBe('this approval covers this request only: the calling process could not be verified')
  })
})

describe('retryRequest (§13 step 5)', () => {
  it('pins the project id, drops create.project, keeps create.env; pins env for the env ops only', () => {
    const set: Request = { type: 'set', v: PROTOCOL_VERSION, caller, name: 'A', value: 'eA==', create: { project: true, env: true } }
    const r = retryRequest(set, need({ op: 'set', reason: 'write', env: 'staging' }), 'pw', undefined) as Extract<Request, { type: 'set' }>
    expect(r.project).toEqual({ id: 'p-api' })
    expect(r.create).toEqual({ env: true })
    expect(r.env).toBe('staging')
    expect(r.auth).toEqual({ passphrase: 'pw' })
    const creating = retryRequest(set, need({ op: 'set', reason: 'write', project: { id: null, name: 'new' } }), 'pw', undefined) as Extract<Request, { type: 'set' }>
    expect(creating.project).toBeUndefined()
    expect(creating.create).toEqual({ project: true, env: true })
    const only = retryRequest({ ...set, create: { project: true } } as Request, need({ op: 'set' }), 'pw', undefined) as Extract<Request, { type: 'set' }>
    expect(only.create).toBeUndefined()
    const def: Request = { type: 'env_default', v: PROTOCOL_VERSION, caller, env: 'prod' }
    const d = retryRequest(def, need({ op: 'env_default', reason: 'admin', env: 'staging' }), 'pw', undefined) as Extract<Request, { type: 'env_default' }>
    expect(d.env).toBe('prod')
    expect(d.project).toEqual({ id: 'p-api' })
    const pa: Request = { type: 'project_add', v: PROTOCOL_VERSION, caller, name: 'x' }
    expect('project' in retryRequest(pa, need({ op: 'project_add', reason: 'admin', project: { id: null, name: 'x' } }), 'pw', undefined)).toBe(false)
  })

  it('a grant only when canGrant and not once; a client grant is never kept', () => {
    const withGrant = { ...runReq, grant: { type: 'minutes', minutes: 5 } } as Request
    expect((retryRequest(withGrant, need({ canGrant: false }), 'pw', { type: 'minutes', minutes: 60 }) as Extract<Request, { type: 'run' }>).grant).toBeUndefined()
    expect((retryRequest(runReq, need({ canGrant: true }), 'pw', { type: 'once' }) as Extract<Request, { type: 'run' }>).grant).toBeUndefined()
    expect((retryRequest(runReq, need({ canGrant: true }), 'pw', { type: 'until-lock' }) as Extract<Request, { type: 'run' }>).grant).toEqual({ type: 'until-lock' })
  })
})

describe('rememberedLine, reportOutcome, expect', () => {
  it('time and until-lock grants; MMM D when not today', () => {
    const now = new Date(2026, 10, 8, 22, 0).getTime()
    const g: GrantView = { id: 'g', kind: 'run', project: { id: 'p', name: 'api' }, env: 'staging', names: 'all', until: 'time', created_at: now, expires_at: now + 60 * 60_000, requester: 'x' }
    expect(plain(rememberedLine(g, now))).toBe('remembered until 23:00 for api [staging] (runs)  (locket grants ls)')
    const lock = { ...g, kind: 'write' as const, until: 'lock' as const, expires_at: now + 12 * 3_600_000 }
    expect(plain(rememberedLine(lock, now))).toBe(`remembered until the screen locks (at most until ${when(lock.expires_at, now)}) for api [staging] (writes)  (locket grants ls)`)
    expect(when(lock.expires_at, now)).toBe('Nov 9 10:00')
  })

  it('names the session the grant is bound to (left out when an older agent sends no root)', () => {
    const now = new Date(2026, 10, 8, 22, 0).getTime()
    const g: GrantView = {
      id: 'g', kind: 'write', project: { id: 'p', name: 'api' }, env: 'staging', names: 'all', until: 'time', created_at: now,
      expires_at: now + 60 * 60_000, requester: 'locket ← zsh (4242) ← iTerm2', root: { pid: 4242, name: 'zsh', path: '/bin/zsh' },
    }
    expect(plain(rememberedLine(g, now))).toBe('remembered until 23:00 for api [staging] (writes) from zsh (4242)  (locket grants ls)')
  })

  it('reportOutcome prints a run response\'s grant too', () => {
    const g: GrantView = { id: 'g', kind: 'run', project: { id: 'p', name: 'api' }, env: 'staging', names: ['A'], until: 'time', created_at: 0, expires_at: Date.now() + 60_000, requester: 'x' }
    reportOutcome(runOk({ grant: g }))
    expect(err()).toMatch(/^remembered until \d\d:\d\d for api \[staging\] \(runs\) {2}\(locket grants ls\)\n$/)
  })

  it('expect: errors throw with their code and hints; an empty denial says request denied; a wrong type is internal', () => {
    expect(() => expectResponse({ type: 'error', code: 'denied', message: ' ' }, 'run')).toThrow('request denied')
    expect(() => expectResponse({ type: 'error', code: 'no_env', message: 'm', hints: ['h'] }, 'run')).toThrow(expect.objectContaining({ code: 'no_env', hints: ['h'] }))
    expect(() => expectResponse({ type: 'ok' }, 'run')).toThrow(expect.objectContaining({ code: 'internal' }))
  })
})
