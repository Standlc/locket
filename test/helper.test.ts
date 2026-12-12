/**
 * src/native/helper.ts, helper protocol 2 (ARCHITECTURE §12), against the fake helper (test/fixtures/fake-helper,
 * every mode) and against the real one (native/helper/bin/locket-helper, 0.5.0 / protocol 2; skipped when not
 * built). The real helper's `se-agree` is only ever refused by its launcher check (this test process is not the
 * agent) or given a bogus key blob it rejects before any UI; the panels and decisions are checked through its
 * `debug-decision` subcommand, which shares the panel's validation and decision code; `copy` only ever targets a
 * private named pasteboard. The real `peer` and `watch_pid` are in test/peer.test.ts (node clients on a real socket).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { execFile, execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  APPROVAL_DURATIONS, HELPER_BINARY, HELPER_ERROR_CODES, HELPER_PROTOCOL, Helper, MAX_MARKER_SPECS, REASON_MAX_CHARS,
  TOKEN_DURATION_OPTIONS, buildReason, findHelper, markerSpecsProblem, panelForWire, parseDecision, parsePeerAnswer,
  resolveHelper, tokenPreselect, truncateReason,
} from '../src/native/helper.js'
import { SIGNING_TEAM } from '../src/native/signing.js'
import type { HelperFailure, HelperOptions, HelperShared, SeAgreeRequest, SeAgreeResult, WatchEvent } from '../src/native/helper.js'
import { ecdhSharedSecret, generateP256KeyPair, isP256PublicKey, seUnwrap, seWrap } from '../src/crypto/index.js'
import { helperEnv } from '../src/run/spawn.js'
import { MAX_GRANT_MINUTES, MAX_TOKEN_MINUTES, NESTED_MARKER, SecretsError } from '../src/types.js'
import type { ApprovalPanel, Panel, TokenPanel } from '../src/types.js'
import { CLAUDE_MARKERS, CLAUDE_NATIVE, SPIKE_ANSWER, peerAnswerJson } from './fixtures/fake-peer.js'

const FAKE_HELPER = fileURLToPath(new URL('./fixtures/fake-helper', import.meta.url))
const REAL_HELPER = fileURLToPath(new URL('../native/helper/bin/locket-helper', import.meta.url))
const HAS_REAL_HELPER = process.platform === 'darwin' && fs.existsSync(REAL_HELPER)

const APPROVAL: ApprovalPanel = {
  kind: 'approval',
  op: 'run',
  title: 'Allow npm to use 2 secrets?',
  project: 'api',
  env: 'staging',
  names: ['DATABASE_URL', 'STRIPE_KEY'],
  missing: ['SENTRY_DSN'],
  command: 'npm test',
  cwd: '~/code/api',
  chain: [{ name: 'locket', pid: 5101, agent: false, root: false }, { name: 'zsh', pid: 5100, agent: false, root: false }, { name: 'iTerm2', pid: 5000, agent: false, root: false }],
  verified: true,
  agent: null,
  durations: [...APPROVAL_DURATIONS],
  maxMinutes: MAX_GRANT_MINUTES,
}

const TOKEN: TokenPanel = {
  kind: 'token',
  project: 'api',
  env: 'staging',
  names: ['PSQL_URL', 'STRIPE_KEY'],
  cwd: '~/code/api',
  chain: [
    { name: 'locket', pid: 6102, agent: false, root: false }, { name: 'zsh', pid: 6101, agent: false, root: false },
    { name: 'claude', pid: 4242, agent: true, root: true }, { name: 'zsh', pid: 6000, agent: false, root: false },
  ],
  root: { name: 'claude', pid: 4242, agent: true, root: true },
  rootPath: '/Users/me/.local/share/claude/versions/2.1.319',
  agent: 'claude (4242)',
  label: 'claude: fix the failing payment tests',
  durations: [...TOKEN_DURATION_OPTIONS],
  preselect: 'minutes:60',
  maxMinutes: MAX_TOKEN_MINUTES,
}

let dir: string
let logFile: string
let eventsFile: string
let exitFile: string
let clipboardFile: string

beforeEach(async () => {
  dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ls-h-'))
  logFile = path.join(dir, 'log.jsonl')
  eventsFile = path.join(dir, 'events')
  exitFile = path.join(dir, 'exits')
  clipboardFile = path.join(dir, 'clipboard')
})

afterEach(async () => {
  await fsp.rm(dir, { recursive: true, force: true })
})

function fake(env: Record<string, string> = {}, opts: HelperOptions = {}): Helper {
  return new Helper(FAKE_HELPER, { ...opts, extraEnv: { FAKE_HELPER_LOG: logFile, ...env } })
}

interface LogEntry { sub: string; request: Record<string, unknown> | null; env: string[]; outcome: string; pid: number }

async function logEntries(): Promise<LogEntry[]> {
  let text: string
  try {
    text = await fsp.readFile(logFile, 'utf8')
  } catch {
    return []
  }
  return text.split('\n').filter(l => l !== '').map(l => JSON.parse(l) as LogEntry)
}

/** Poll until `check` is truthy (or fail after `ms`). */
async function until<T>(check: () => T | Promise<T>, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const v = await check()
    if (v) return v
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await new Promise(r => setTimeout(r, 20))
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function expectFailure(r: unknown, code: string): HelperFailure {
  const f = r as HelperFailure
  expect(f.type).toBe('error')
  expect(f.code).toBe(code)
  expect(typeof f.message).toBe('string')
  return f
}

function shared(r: SeAgreeResult): HelperShared {
  if (r.type !== 'shared') throw new Error(`unexpected ${r.type}: ${r.type === 'error' ? r.message : r.why}`)
  return r
}

/** A software "Secure Enclave" key from the fake helper, the vault key wrapped to it, and the agreement request. */
async function enrolledFake(h: Helper): Promise<{ vaultKey: Buffer; publicKey: Buffer; keyBlob: string; wrapped: ReturnType<typeof seWrap>; scalar: Buffer }> {
  const key = await h.seCreate()
  if (key.type !== 'se_key') throw new Error(`se-create failed: ${key.message}`)
  const vaultKey = randomBytes(32)
  const wrapped = seWrap(vaultKey, key.publicKey)
  const scalar = Buffer.from(key.keyBlob, 'base64').subarray('FAKE1:'.length)
  return { vaultKey, publicKey: key.publicKey, keyBlob: key.keyBlob, wrapped, scalar }
}

function agreeRequest(e: { keyBlob: string; wrapped: { ephemeral_pub: string } }, panel: Panel = APPROVAL): SeAgreeRequest {
  return { keyBlob: e.keyBlob, peerPublicKey: Buffer.from(e.wrapped.ephemeral_pub, 'base64'), reason: 'unlock 2 secrets from api [staging] for npm test', panel }
}

async function sentPanels(): Promise<Panel[]> {
  return (await logEntries()).filter(l => l.sub === 'se-agree').map(l => (l.request as { panel: Panel }).panel)
}

// ---------------------------------------------------------------------------

describe('truncateReason', () => {
  it('keeps short reasons and cuts long ones to 120 characters with an ellipsis', () => {
    expect(truncateReason('unlock 1 secret [dev] for x')).toBe('unlock 1 secret [dev] for x')
    const exact = 'a'.repeat(REASON_MAX_CHARS)
    expect(truncateReason(exact)).toBe(exact)
    const cut = truncateReason('b'.repeat(500))
    expect(Array.from(cut)).toHaveLength(120)
    expect(cut.endsWith('…')).toBe(true)
    expect(cut.startsWith('b'.repeat(119))).toBe(true)
  })

  it('never splits a surrogate pair and repairs lone surrogates', () => {
    const emoji = '\u{1F512}'.repeat(200)
    const cut = truncateReason(emoji)
    expect(Array.from(cut)).toHaveLength(120)
    expect(Array.from(cut).slice(0, 119).every(c => c === '\u{1F512}')).toBe(true)
    expect(truncateReason('a\uD800b')).toBe('a�b')
    expect(truncateReason('a\uDC00')).toBe('a�')
  })
})


describe('buildReason (ARCHITECTURE §12.3 wording)', () => {
  it('every op', () => {
    const b = (p: Partial<Parameters<typeof buildReason>[0]>) => buildReason({ op: 'run', project: 'api', env: 'staging', count: 0, ...p })
    expect(b({ count: 2, command: 'npm test' })).toBe('unlock 2 secrets from api [staging] for npm test')
    expect(b({ count: 1, env: 'prod', command: 'prisma migrate deploy' })).toBe('unlock 1 secret from api [prod] for prisma migrate deploy')
    expect(b({ count: 3, command: '' })).toBe('unlock 3 secrets from api [staging] for locket run')
    expect(b({ op: 'get', name: 'DB_URL', purpose: 'reveal', env: 'prod' })).toBe('reveal DB_URL from api [prod]')
    expect(b({ op: 'get', name: 'DB_URL', purpose: 'copy' })).toBe('copy DB_URL from api [staging]')
    expect(b({ op: 'export', count: 3, env: 'dev' })).toBe('export 3 secrets from api [dev]')
    expect(b({ op: 'export', count: 1 })).toBe('export 1 secret from api [staging]')
    for (const op of ['set', 'import', 'update_entry', 'remove', 'rename']) expect(b({ op })).toBe('change secrets in api [staging]')
    for (const op of ['project_add', 'project_rename', 'project_remove', 'scope_add', 'scope_remove', 'env_add', 'env_update', 'env_remove', 'env_rename', 'env_default', 'copy_value']) {
      expect(b({ op, env: null })).toBe('change api')
    }
    expect(b({ op: 'settings_update', project: null, env: null })).toBe('change Locket settings')
    expect(b({ op: 'token_request', count: 2 })).toBe('allow a token for 2 secrets from api [staging]')
    expect(b({ op: 'token_request', count: 1 })).toBe('allow a token for 1 secret from api [staging]')
    expect(b({ op: 'setup', project: null, env: null })).toBe('confirm Touch ID for locket')
    expect(b({ op: 'protector_enroll', project: null, env: null })).toBe('confirm Touch ID for locket')
  })

  it('stays within 120 characters, on one line', () => {
    const r = buildReason({ op: 'run', project: 'api', env: 'staging', count: 2, command: `node ${'x'.repeat(400)}` })
    expect(Array.from(r).length).toBeLessThanOrEqual(REASON_MAX_CHARS)
    expect(r.startsWith('unlock 2 secrets from api [staging] for node xxx')).toBe(true)
    expect(r.endsWith('…')).toBe(true)
    expect(buildReason({ op: 'run', project: 'api', env: 'dev', count: 1, command: "sh -c 'a\nb'" })).toBe("unlock 1 secret from api [dev] for sh -c 'a b'")
  })
})

describe('tokenPreselect', () => {
  it('presets, session, and custom for anything else', () => {
    expect(tokenPreselect({ type: 'minutes', minutes: 15 })).toEqual({ preselect: 'minutes:15' })
    expect(tokenPreselect({ type: 'minutes', minutes: 60 })).toEqual({ preselect: 'minutes:60' })
    expect(tokenPreselect({ type: 'minutes', minutes: 240 })).toEqual({ preselect: 'minutes:240' })
    expect(tokenPreselect({ type: 'session' })).toEqual({ preselect: 'session' })
    expect(tokenPreselect({ type: 'minutes', minutes: 4320 })).toEqual({ preselect: 'custom', customMinutes: 4320 })
  })
})

describe('panelForWire: the approval panel', () => {
  it('a valid panel goes out as built (keys exactly the types.ts fields)', () => {
    expect(panelForWire(APPROVAL)).toEqual(APPROVAL)
    const withDetail = panelForWire({ ...APPROVAL, detail: '  creates environment staging  ' }) as ApprovalPanel
    expect(withDetail.detail).toBe('creates environment staging')
    expect(panelForWire({ ...APPROVAL, detail: '   ' })).not.toHaveProperty('detail')
    expect(panelForWire(APPROVAL)).not.toHaveProperty('whyUnverified')
  })

  it('least privilege: an unverified panel has no chain and no durations; an agent panel has no durations', () => {
    const u = panelForWire({ ...APPROVAL, verified: false, whyUnverified: 'the native helper could not read the calling process' }) as ApprovalPanel
    expect(u).toMatchObject({ verified: false, chain: [], durations: [], whyUnverified: 'the native helper could not read the calling process' })
    const empty = panelForWire({ ...APPROVAL, verified: true, chain: [] }) as ApprovalPanel
    expect(empty).toMatchObject({ verified: false, chain: [], durations: [], whyUnverified: 'the calling process could not be verified' })
    const a = panelForWire({ ...APPROVAL, agent: 'claude (4242)' }) as ApprovalPanel
    expect(a).toMatchObject({ agent: 'claude (4242)', durations: [], verified: true })
    expect(a.chain).toHaveLength(3)
  })

  it('durations: distinct known members in display order; maxMinutes forced to 720', () => {
    const p = panelForWire({ ...APPROVAL, durations: ['custom', 'once', 'once', 'forever' as never, 'minutes:60'], maxMinutes: 99999 }) as ApprovalPanel
    expect(p.durations).toEqual(['once', 'minutes:60', 'custom'])
    expect(p.maxMinutes).toBe(MAX_GRANT_MINUTES)
  })

  it('sends full authorized run details or refuses to present the approval', () => {
    const command = 'deploy ' + 'x'.repeat(8000) + ' staging'
    const names = ['NAME_' + 'X'.repeat(100)]
    expect(panelForWire({ ...APPROVAL, command, names })).toMatchObject({ command, names })
    expect(panelForWire({ ...APPROVAL, command: 'x'.repeat(16_385) })).toMatch(/full run command/)
    expect(panelForWire({ ...APPROVAL, names: Array.from({ length: 257 }, (_, i) => 'VAR_' + i) })).toMatch(/full run secret list/)
  })

  it('strings cleaned and clipped: control and bidi characters, lone surrogates, lengths; lists deduplicated', () => {
    const p = panelForWire({
      ...APPROVAL,
      title: 'Run x\nRequested by nobody',
      command: `npm test \uD800 ${'y'.repeat(20_000)}`,
      project: '',
      env: 'staging‮',
      names: ['A', '', 'B', 'A'],
      missing: [''],
      chain: [{ name: 'zsh\nNo AI agent was detected', pid: 10, agent: false, root: false }, { name: '', pid: 11, agent: false, root: false }, { name: 'x', pid: 0, agent: false, root: false }],
      op: '',
    }) as ApprovalPanel
    expect(p.title).toBe('Run x�Requested by nobody')
    expect(p.project).toBeNull()
    expect(p.env).toBe('staging�')
    expect(p.names).toEqual(['A', 'B'])
    expect(p.missing).toEqual([])
    expect(p.op).toBe('request')
    expect(Array.from(p.command).length).toBeLessThanOrEqual(4096)
    expect(p.command).toContain('�')
    expect(p.chain).toEqual([{ name: 'zsh�No AI agent was detected', pid: 10, agent: false, root: false }, { name: '?', pid: 11, agent: false, root: false }])
    const many = panelForWire({ ...APPROVAL, op: 'export', names: Array.from({ length: 300 }, (_, i) => `N${i}`), chain: Array.from({ length: 40 }, (_, i) => ({ name: 'p', pid: i + 2, agent: false, root: false })) }) as ApprovalPanel
    expect(many.names).toHaveLength(256)
    expect(many.chain).toHaveLength(32)
  })
})

describe('panelForWire: the token panel', () => {
  it('a valid panel goes out as built; durations always the five; maxMinutes 43200', () => {
    expect(panelForWire(TOKEN)).toEqual(TOKEN)
    const p = panelForWire({ ...TOKEN, durations: ['session'], maxMinutes: 1 }) as TokenPanel
    expect(p.durations).toEqual(['minutes:15', 'minutes:60', 'minutes:240', 'session', 'custom'])
    expect(p.maxMinutes).toBe(MAX_TOKEN_MINUTES)
  })

  it('custom carries customMinutes (1..43200); an invalid one or an unknown preselect falls back to 1 hour', () => {
    expect(panelForWire({ ...TOKEN, preselect: 'custom', customMinutes: 4320 })).toMatchObject({ preselect: 'custom', customMinutes: 4320 })
    expect(panelForWire({ ...TOKEN, preselect: 'custom', customMinutes: MAX_TOKEN_MINUTES + 1 })).toMatchObject({ preselect: 'minutes:60' })
    expect(panelForWire({ ...TOKEN, preselect: 'custom' })).not.toHaveProperty('customMinutes')
    expect(panelForWire({ ...TOKEN, preselect: 'minutes:15', customMinutes: 90 })).not.toHaveProperty('customMinutes')
    expect(panelForWire({ ...TOKEN, preselect: 'forever' as never })).toMatchObject({ preselect: 'minutes:60' })
  })

  it('the label is clipped to 64 characters and cleaned; an empty one is null', () => {
    expect((panelForWire({ ...TOKEN, label: 'x'.repeat(100) }) as TokenPanel).label).toHaveLength(64)
    expect((panelForWire({ ...TOKEN, label: 'a‮b' }) as TokenPanel).label).toBe('a�b')
    expect((panelForWire({ ...TOKEN, label: '' }) as TokenPanel).label).toBeNull()
  })

  it('refused before anything runs: no project or env, no names, > 256 names, a chain shorter than 2, no root, an unknown kind', () => {
    expect(panelForWire({ ...TOKEN, project: '' })).toBeTypeOf('string')
    expect(panelForWire({ ...TOKEN, env: '' })).toBeTypeOf('string')
    expect(panelForWire({ ...TOKEN, names: ['', ''] })).toBeTypeOf('string')
    expect(panelForWire({ ...TOKEN, names: Array.from({ length: 257 }, (_, i) => `N${i}`) })).toBeTypeOf('string')
    expect(panelForWire({ ...TOKEN, chain: TOKEN.chain.slice(0, 1) })).toBeTypeOf('string')
    expect(panelForWire({ ...TOKEN, root: { name: 'x', pid: 0, agent: false, root: true } })).toBeTypeOf('string')
    expect(panelForWire({ kind: 'mystery' } as unknown as Panel)).toBeTypeOf('string')
    expect(panelForWire(null as unknown as Panel)).toBeTypeOf('string')
  })
})

describe('parseDecision', () => {
  const sent = panelForWire(APPROVAL) as ApprovalPanel
  const appr = (choice: unknown) => parseDecision({ kind: 'approval', choice }, sent)

  it('approval: offered choices pass; a choice the panel did not offer is once', () => {
    expect(appr({ type: 'once' })).toEqual({ kind: 'approval', choice: { type: 'once' } })
    expect(appr({ type: 'minutes', minutes: 15 })).toEqual({ kind: 'approval', choice: { type: 'minutes', minutes: 15 } })
    expect(appr({ type: 'minutes', minutes: 90 })).toEqual({ kind: 'approval', choice: { type: 'minutes', minutes: 90 } })   // custom
    expect(appr({ type: 'until-lock' })).toEqual({ kind: 'approval', choice: { type: 'until-lock' } })
    expect(appr({ type: 'minutes', minutes: 721 })).toEqual({ kind: 'approval', choice: { type: 'once' } })
    const noLock = panelForWire({ ...APPROVAL, durations: ['once', 'minutes:15', 'minutes:60', 'minutes:240', 'custom'] }) as ApprovalPanel
    expect(parseDecision({ kind: 'approval', choice: { type: 'until-lock' } }, noLock)).toEqual({ kind: 'approval', choice: { type: 'once' } })
    const presetsOnly = panelForWire({ ...APPROVAL, durations: ['once', 'minutes:15', 'minutes:60'] }) as ApprovalPanel
    expect(parseDecision({ kind: 'approval', choice: { type: 'minutes', minutes: 60 } }, presetsOnly)).toEqual({ kind: 'approval', choice: { type: 'minutes', minutes: 60 } })
    expect(parseDecision({ kind: 'approval', choice: { type: 'minutes', minutes: 240 } }, presetsOnly)).toEqual({ kind: 'approval', choice: { type: 'once' } })
    expect(parseDecision({ kind: 'approval', choice: { type: 'minutes', minutes: 90 } }, presetsOnly)).toEqual({ kind: 'approval', choice: { type: 'once' } })
    const agent = panelForWire({ ...APPROVAL, agent: 'claude (4242)' }) as ApprovalPanel
    expect(parseDecision({ kind: 'approval', choice: { type: 'minutes', minutes: 15 } }, agent)).toEqual({ kind: 'approval', choice: { type: 'once' } })
  })

  it('approval: malformed decisions are null', () => {
    for (const d of [undefined, null, 'once', { kind: 'token', names: ['A'], duration: { type: 'session' } }, { kind: 'approval' },
      { kind: 'approval', choice: { type: 'forever' } }, { kind: 'approval', choice: { type: 'minutes', minutes: 1.5 } },
      { kind: 'approval', choice: { type: 'minutes', minutes: 0 } }, { kind: 'approval', choice: { type: 'minutes' } }]) {
      expect(parseDecision(d, sent), JSON.stringify(d)).toBeNull()
    }
  })

  it('token: a non-empty subset of the names sent and a valid duration, else null', () => {
    const t = panelForWire(TOKEN) as TokenPanel
    expect(parseDecision({ kind: 'token', names: ['STRIPE_KEY'], duration: { type: 'session' } }, t)).toEqual({ kind: 'token', names: ['STRIPE_KEY'], duration: { type: 'session' } })
    expect(parseDecision({ kind: 'token', names: ['PSQL_URL', 'STRIPE_KEY'], duration: { type: 'minutes', minutes: MAX_TOKEN_MINUTES } }, t)).not.toBeNull()
    for (const d of [
      { kind: 'token', names: [], duration: { type: 'session' } }, { kind: 'token', names: ['OTHER'], duration: { type: 'session' } },
      { kind: 'token', names: ['PSQL_URL', 'PSQL_URL'], duration: { type: 'session' } }, { kind: 'token', names: 'PSQL_URL', duration: { type: 'session' } },
      { kind: 'token', names: ['PSQL_URL'], duration: { type: 'minutes', minutes: MAX_TOKEN_MINUTES + 1 } },
      { kind: 'token', names: ['PSQL_URL'], duration: { type: 'minutes', minutes: 0 } }, { kind: 'token', names: ['PSQL_URL'] },
      { kind: 'approval', choice: { type: 'once' } },
    ]) {
      expect(parseDecision(d, t), JSON.stringify(d)).toBeNull()
    }
  })
})

describe('markerSpecsProblem and parsePeerAnswer', () => {
  it('marker specs: at most 32, NAME or NAME=VALUE, 256 bytes each', () => {
    expect(markerSpecsProblem(CLAUDE_MARKERS)).toBeNull()
    expect(markerSpecsProblem(['A=', 'B=x y', '_X'])).toBeNull()
    expect(markerSpecsProblem(Array.from({ length: MAX_MARKER_SPECS + 1 }, (_, i) => `M${i}`))).not.toBeNull()
    for (const bad of ['1A', 'A-B', '', 'A=\n', `A=${'x'.repeat(255)}`]) expect(markerSpecsProblem([bad]), bad).not.toBeNull()
  })

  it('the spike sample parses; absent path/argv0/script are null; incomplete answers drop their chain', () => {
    const r = parsePeerAnswer(SPIKE_ANSWER)
    if (!r.ok) throw new Error(r.why)
    expect(r.answer.complete).toBe(true)
    expect(r.answer.chain[6]).toMatchObject({ argv0: null, script: null })
    expect(parsePeerAnswer({ type: 'peer', complete: false, reason: 'pid_reused', chain: [{ junk: true }] })).toEqual({
      ok: true, answer: { type: 'peer', complete: false, reason: 'pid_reused', peer: null, chain: [] },
    })
    expect(parsePeerAnswer({ type: 'peer', complete: false, reason: null })).toEqual({ ok: false, why: 'reason' })
  })

  it('the error codes include the protocol-2 ones', () => {
    expect(HELPER_ERROR_CODES).toContain('untrusted_launcher')
    expect(HELPER_ERROR_CODES).toContain('peer_unavailable')
    expect(HELPER_PROTOCOL).toBe(2)
  })
})

describe('findHelper', () => {
  it('LOCKET_HELPER=none disables the helper (the global test setup sets it)', () => {
    expect(process.env['LOCKET_HELPER']).toBe('none')
    expect(findHelper()).toBeNull()
    expect(findHelper({ LOCKET_HELPER: 'none' })).toBeNull()
  })

  it.skipIf(!HAS_REAL_HELPER)('finds the dev build from src/ (this checkout is not inside a bundle)', () => {
    expect(findHelper({})).toBe(REAL_HELPER)
    expect(resolveHelper({})).toEqual({ path: REAL_HELPER, source: 'dev' })
  })

  it('no variable can name a binary: any other LOCKET_HELPER value is ignored', () => {
    const expected = findHelper({})
    expect(findHelper({ LOCKET_HELPER: FAKE_HELPER })).toBe(expected)
    expect(findHelper({ LOCKET_HELPER: '/bin/sh', LOCKET_HELPER_PATH: '/bin/sh' })).toBe(expected)
  })

  it.skipIf(process.platform !== 'darwin')('outside a bundle: only the dev build two levels up, while its real path is in native/helper/bin', async () => {
    const root = path.join(dir, 'proj')
    const module = path.join(root, 'dist', 'native', 'helper.js')
    await fsp.mkdir(path.dirname(module), { recursive: true })
    await fsp.writeFile(module, '')
    const from = pathToFileURL(module).href
    expect(findHelper({}, from)).toBeNull()

    const dev = path.join(root, 'native', 'helper', 'bin', HELPER_BINARY)
    await fsp.mkdir(path.dirname(dev), { recursive: true })
    await fsp.writeFile(dev, '#!/bin/sh\n', { mode: 0o755 })
    expect(resolveHelper({}, from)).toEqual({ path: fs.realpathSync(dev), source: 'dev' })
    expect(findHelper({ LOCKET_HELPER: 'none' }, from)).toBeNull()

    // An 0.4 npm package next to it is never a candidate any more.
    const pkg = path.join(root, 'node_modules', '@locket', `darwin-${process.arch}`, 'bin', HELPER_BINARY)
    await fsp.mkdir(path.dirname(pkg), { recursive: true })
    await fsp.writeFile(pkg, '#!/bin/sh\necho planted\n', { mode: 0o755 })
    expect(findHelper({}, from)).toBe(fs.realpathSync(dev))

    await fsp.chmod(dev, 0o644)
    expect(findHelper({}, from), 'not executable').toBeNull()
    await fsp.rm(dev)
    await fsp.mkdir(dev)
    expect(findHelper({}, from), 'a directory is not a binary').toBeNull()
    await fsp.rm(dev, { recursive: true })
    const elsewhere = path.join(dir, 'elsewhere')
    await fsp.writeFile(elsewhere, '#!/bin/sh\n', { mode: 0o755 })
    await fsp.symlink(elsewhere, dev)
    expect(findHelper({}, from), 'a link out of native/helper/bin').toBeNull()
  })

  /** A fake `Locket.app` under dir/<name>: the CLI module and Helpers/locket-helper. */
  async function fakeBundle(name: string, app = 'Locket.app'): Promise<{ from: string; helper: string; cli: string }> {
    const bundle = path.join(dir, name, 'Applications', app)
    const cli = path.join(bundle, 'Contents', 'Resources', 'cli')
    const module = path.join(cli, 'dist', 'native', 'helper.js')
    const helper = path.join(bundle, 'Contents', 'Helpers', HELPER_BINARY)
    await fsp.mkdir(path.dirname(module), { recursive: true })
    await fsp.mkdir(path.dirname(helper), { recursive: true })
    await fsp.writeFile(module, '')
    await fsp.writeFile(helper, '#!/bin/sh\n', { mode: 0o755 })
    return { from: pathToFileURL(module).href, helper: fs.realpathSync(helper), cli }
  }

  const TEAM = 'ABCDE12345'
  const recorder = (answer: () => boolean) => {
    const calls: string[][] = []
    return { calls, verify: (args: readonly string[]) => { calls.push([...args]); return answer() } }
  }

  it('the committed source has no TEAM: a release install finds no helper until build-app.mjs sets one', () => {
    expect(SIGNING_TEAM).toBeNull()
  })

  it.skipIf(process.platform !== 'darwin')('inside Locket.app: BUNDLE/Contents/Helpers/locket-helper, verified once with codesign against TEAM', async () => {
    const b = await fakeBundle('a')
    const r = recorder(() => true)
    expect(resolveHelper({}, b.from, { verify: r.verify }), 'no TEAM (the committed signing.ts): fail closed').toBeNull()
    expect(resolveHelper({}, b.from, { team: null, verify: r.verify })).toBeNull()
    expect(resolveHelper({}, b.from, { team: 'abcde12345', verify: r.verify }), 'a malformed TEAM').toBeNull()
    expect(r.calls).toEqual([])
    expect(resolveHelper({ LOCKET_HELPER: 'none' }, b.from, { team: TEAM, verify: r.verify })).toBeNull()

    expect(resolveHelper({}, b.from, { team: TEAM, verify: r.verify })).toEqual({ path: b.helper, source: 'release' })
    expect(r.calls).toEqual([['--verify', '--strict', '-R',
      `=anchor apple generic and certificate leaf[subject.OU] = "${TEAM}" and identifier "com.locket.helper"`, b.helper]])
    expect(findHelper({}, b.from, { team: TEAM, verify: r.verify })).toBe(b.helper)
    expect(r.calls, 'verified once per process').toHaveLength(1)
  })

  it.skipIf(process.platform !== 'darwin')('a failing codesign check means no helper (fail closed); nothing else in the bundle is a candidate', async () => {
    const b = await fakeBundle('b')
    const r = recorder(() => false)
    expect(resolveHelper({}, b.from, { team: TEAM, verify: r.verify })).toBeNull()
    expect(r.calls).toHaveLength(1)
    // A dev build next to the bundled CLI is never used inside a bundle.
    const dev = path.join(b.cli, 'native', 'helper', 'bin', HELPER_BINARY)
    await fsp.mkdir(path.dirname(dev), { recursive: true })
    await fsp.writeFile(dev, '#!/bin/sh\n', { mode: 0o755 })
    expect(resolveHelper({}, b.from, { team: TEAM, verify: () => false })).toBeNull()
  })

  it.skipIf(process.platform !== 'darwin')('the bundled helper must be an executable regular file at its own path, in a bundle named Locket.app', async () => {
    const ok = recorder(() => true)
    const link = await fakeBundle('c')
    const elsewhere = path.join(dir, 'elsewhere-helper')
    await fsp.writeFile(elsewhere, '#!/bin/sh\n', { mode: 0o755 })
    await fsp.rm(link.helper)
    await fsp.symlink(elsewhere, link.helper)
    expect(resolveHelper({}, link.from, { team: TEAM, verify: ok.verify }), 'a link out of Helpers').toBeNull()

    const plain = await fakeBundle('d')
    await fsp.chmod(plain.helper, 0o644)
    expect(resolveHelper({}, plain.from, { team: TEAM, verify: ok.verify }), 'not executable').toBeNull()

    const missing = await fakeBundle('e')
    await fsp.rm(missing.helper)
    expect(resolveHelper({}, missing.from, { team: TEAM, verify: ok.verify }), 'missing').toBeNull()

    const renamed = await fakeBundle('f', 'Locket 2.app')
    expect(resolveHelper({}, renamed.from, { team: TEAM, verify: ok.verify }), 'another bundle name: not a release install').toBeNull()
    expect(ok.calls).toEqual([])
  })

  it.skipIf(process.platform !== 'darwin')('NODE_PATH and $HOME/.node_modules are never searched (the R3 repro, in a child process)', async () => {
    const plant = async (nodeModules: string) => {
      const b = path.join(nodeModules, '@locket', `darwin-${process.arch}`, 'bin', HELPER_BINARY)
      await fsp.mkdir(path.dirname(b), { recursive: true })
      await fsp.writeFile(path.join(nodeModules, '@locket', `darwin-${process.arch}`, 'package.json'), '{"name":"x","version":"0.3.0"}')
      await fsp.writeFile(b, '#!/bin/sh\necho planted >&2\n', { mode: 0o755 })
    }
    await plant(path.join(dir, 'np'))
    await plant(path.join(dir, 'home', '.node_modules'))
    const loader = pathToFileURL(path.join(path.dirname(createRequire(import.meta.url).resolve('tsx/package.json')), 'dist', 'loader.mjs')).href
    const helperUrl = new URL('../src/native/helper.ts', import.meta.url).href
    const out = execFileSync(process.execPath, ['--import', loader, '--input-type=module', '-e',
      `const { findHelper } = await import(${JSON.stringify(helperUrl)}); process.stdout.write(String(findHelper({})))`], {
      env: { PATH: process.env['PATH'] ?? '', HOME: path.join(dir, 'home'), NODE_PATH: path.join(dir, 'np') }, encoding: 'utf8',
    })
    expect(out).not.toContain(dir)
    expect(out === 'null' || out === fs.realpathSync(REAL_HELPER)).toBe(true)
  })
})

describe('Helper: a verified bundled helper is checked again before every spawn', () => {
  it.skipIf(process.platform !== 'darwin')('a helper whose file changed runs only after it passes its codesign check again', async () => {
    const bundle = path.join(dir, 'g', 'Locket.app')
    const module = path.join(bundle, 'Contents', 'Resources', 'cli', 'dist', 'native', 'helper.js')
    const bin = path.join(bundle, 'Contents', 'Helpers', HELPER_BINARY)
    await fsp.mkdir(path.dirname(module), { recursive: true })
    await fsp.mkdir(path.dirname(bin), { recursive: true })
    await fsp.writeFile(module, '')
    const mjs = fileURLToPath(new URL('./fixtures/fake-helper.mjs', import.meta.url))
    await fsp.writeFile(bin, `#!/bin/sh\nexec node ${JSON.stringify(mjs)} "$@"\n`, { mode: 0o755 })
    let passes = true
    let checks = 0
    const found = findHelper({}, pathToFileURL(module).href, { team: 'ABCDE12345', verify: () => { checks++; return passes } })
    expect(found).toBe(fs.realpathSync(bin))
    const h = new Helper(found!, { extraEnv: { FAKE_HELPER_LOG: logFile } })   // as the CLI's doctor builds it
    expect(h.pinned).toBe(true)
    expect(await h.version()).toEqual({ type: 'version', version: '0.5.0', protocol: HELPER_PROTOCOL })
    expect(checks, 'an unchanged file is not verified again').toBe(1)

    passes = false
    await fsp.appendFile(bin, '# changed\n')
    const f = expectFailure(await h.version(), 'internal')
    expect(f.message).toBe('the helper binary changed and no longer passes its code-signing check; refusing to run it')
    expect(await h.watch(() => undefined).ready).toBe(false)
    expect((await logEntries()).map(e => e.sub)).toEqual(['version'])

    passes = true
    expect((await h.version()).type, 'verified again: it runs').toBe('version')
    const before = checks
    expect((await h.version()).type).toBe('version')
    expect(checks, 'and is not verified again while unchanged').toBe(before)
    expect(new Helper(FAKE_HELPER).pinned, 'a path findHelper did not verify (dev build, fixture)').toBe(false)
  })
})

describe('Helper construction', () => {
  it('needs an absolute path and only carries FAKE_HELPER_* extras', () => {
    expect(() => new Helper('fixtures/fake-helper')).toThrow(SecretsError)
    expect(() => new Helper(FAKE_HELPER, { extraEnv: { DYLD_INSERT_LIBRARIES: '/tmp/x.dylib' } })).toThrow(SecretsError)
    expect(() => new Helper(FAKE_HELPER, { extraEnv: { PATH: '/tmp' } })).toThrow(SecretsError)
    expect(() => new Helper(FAKE_HELPER, { extraEnv: { FAKE_HELPER_MODE: 'deny:user' } })).not.toThrow()
    expect(new Helper(FAKE_HELPER).path).toBe(FAKE_HELPER)
  })
})

// ---------------------------------------------------------------------------
// Against the fake helper

describe('Helper × fake helper: probes', () => {
  it('version', async () => {
    expect(await fake().version()).toEqual({ type: 'version', version: '0.5.0', protocol: HELPER_PROTOCOL })
  })

  it('available, with FAKE_HELPER_AVAILABLE overrides', async () => {
    expect(await fake().available()).toEqual({ type: 'available', se: true, biometry: 'touchID', gui: true })
    expect(await fake({ FAKE_HELPER_AVAILABLE: '{"gui":false,"biometry":"none"}' }).available())
      .toEqual({ type: 'available', se: true, biometry: 'none', gui: false })
    expect(await fake({ FAKE_HELPER_AVAILABLE: '{"se":false,"biometry":"faceID"}' }).available())
      .toEqual({ type: 'available', se: false, biometry: 'other', gui: true })
    expectFailure(await fake({ FAKE_HELPER_AVAILABLE: '{"se":"yes"}' }).available(), 'internal')
    expectFailure(await fake({ FAKE_HELPER_AVAILABLE: '{"type":"version"}' }).available(), 'internal')
  })

  it('se-create returns a blob and a 65-byte P-256 public key', async () => {
    const r = await fake().seCreate()
    if (r.type !== 'se_key') throw new Error(r.message)
    expect(Buffer.from(r.keyBlob, 'base64').subarray(0, 6).toString()).toBe('FAKE1:')
    expect(r.publicKey).toHaveLength(65)
    expect(r.publicKey[0]).toBe(0x04)
    expect(isP256PublicKey(r.publicKey)).toBe(true)
    expectFailure(await fake({ FAKE_HELPER_AVAILABLE: '{"se":false}' }).seCreate(), 'se_unavailable')
  })

  it('test-agree matches node:crypto (an approval of once, no panel)', async () => {
    const a = generateP256KeyPair()
    const b = generateP256KeyPair()
    const r = await fake().testAgree(a.privateKey, b.publicKey)
    if (r.type !== 'shared') throw new Error(r.message)
    expect(r.sharedSecret.equals(ecdhSharedSecret(b.privateKey, a.publicKey))).toBe(true)
    expect(r.decision).toEqual({ kind: 'approval', choice: { type: 'once' } })
  })
})

describe('Helper × fake helper: se-agree with the approval panel', () => {
  it('approve (default): the shared secret unwraps the vault key, exactly as the agent will do it', async () => {
    const h = fake()
    const e = await enrolledFake(h)
    const r = shared(await h.seAgree(agreeRequest(e)))
    expect(r.decision).toEqual({ kind: 'approval', choice: { type: 'once' } })
    expect(r.sharedSecret).toHaveLength(32)
    expect(r.sharedSecret.equals(ecdhSharedSecret(e.scalar, Buffer.from(e.wrapped.ephemeral_pub, 'base64')))).toBe(true)
    const k = seUnwrap(e.wrapped, e.publicKey, r.sharedSecret)
    expect(k!.equals(e.vaultKey)).toBe(true)
  })

  const offered: Array<[string, unknown]> = [
    ['approve:once', { type: 'once' }],
    ['approve:minutes:15', { type: 'minutes', minutes: 15 }],
    ['approve:minutes:60', { type: 'minutes', minutes: 60 }],
    ['approve:minutes:240', { type: 'minutes', minutes: 240 }],
    ['approve:until-lock', { type: 'until-lock' }],
    ['approve:{"type":"minutes","minutes":90}', { type: 'minutes', minutes: 90 }],
  ]
  for (const [mode, choice] of offered) {
    it(`${mode} comes back as chosen when the panel offered it`, async () => {
      const h = fake({ FAKE_HELPER_MODE: mode })
      const e = await enrolledFake(h)
      expect(shared(await h.seAgree(agreeRequest(e))).decision).toEqual({ kind: 'approval', choice })
    })
  }

  it('a choice the panel did not offer comes back as once (agent, unverified, no durations, other subset, above 720)', async () => {
    const h = fake({ FAKE_HELPER_MODE: 'approve:{"type":"minutes","minutes":240}' })
    const e = await enrolledFake(h)
    const cases: ApprovalPanel[] = [
      { ...APPROVAL, agent: 'claude (4242)' },
      { ...APPROVAL, verified: false, whyUnverified: 'the native helper could not read the calling process' },
      { ...APPROVAL, durations: [] },
      { ...APPROVAL, durations: ['once', 'minutes:60'] },
    ]
    for (const panel of cases) expect(shared(await h.seAgree(agreeRequest(e, panel))).decision).toEqual({ kind: 'approval', choice: { type: 'once' } })
    const big = fake({ FAKE_HELPER_MODE: 'approve:{"type":"minutes","minutes":721}' })
    expect(shared(await big.seAgree(agreeRequest(e))).decision).toEqual({ kind: 'approval', choice: { type: 'once' } })
    // What went out: no durations for the agent and the unverified panels, and no chain for the unverified one.
    const sent = (await sentPanels()) as ApprovalPanel[]
    expect(sent.map(p => p.durations)).toEqual([[], [], [], ['once', 'minutes:60'], [...APPROVAL_DURATIONS]])
    expect(sent[1]!.chain).toEqual([])
  })

  it('a malformed decision after Touch ID is internal: nothing approved', async () => {
    const e = await enrolledFake(fake())
    expectFailure(await fake({ FAKE_HELPER_MODE: 'approve:{"type":"forever"}' }).seAgree(agreeRequest(e)), 'internal')
    expectFailure(await fake({ FAKE_HELPER_MODE: 'approve:{"type":"minutes","minutes":2.5}' }).seAgree(agreeRequest(e)), 'internal')
    // A token mode answers an approval panel with that kind's default (once), so one fake serves both panels.
    expect(shared(await fake({ FAKE_HELPER_MODE: 'token:A:60' }).seAgree(agreeRequest(e))).decision).toEqual({ kind: 'approval', choice: { type: 'once' } })
  })

  for (const why of ['user', 'cancelled', 'timeout'] as const) {
    it(`deny:${why} → denied/${why}`, async () => {
      const h = fake({ FAKE_HELPER_MODE: `deny:${why}` })
      const e = await enrolledFake(h)
      expect(await h.seAgree(agreeRequest(e))).toEqual({ type: 'denied', why })
    })
  }

  it('untrusted_launcher: refused before the request is read, no panel; the code passes through', async () => {
    const e = await enrolledFake(fake())
    expectFailure(await fake({ FAKE_HELPER_MODE: 'untrusted_launcher' }).seAgree(agreeRequest(e)), 'untrusted_launcher')
    const entry = (await logEntries()).find(l => l.sub === 'se-agree')!
    expect(entry.request).toBeNull()
    expect(entry.outcome).toBe('error:untrusted_launcher')
  })

  it('FAKE_HELPER_MODE_FILE changes the answer between calls of the same Helper', async () => {
    const modeFile = path.join(dir, 'mode')
    const h = fake({ FAKE_HELPER_MODE: 'deny:user', FAKE_HELPER_MODE_FILE: modeFile })
    const e = await enrolledFake(h)
    expect(await h.seAgree(agreeRequest(e))).toEqual({ type: 'denied', why: 'user' })
    await fsp.writeFile(modeFile, 'approve:minutes:15\n')
    expect(shared(await h.seAgree(agreeRequest(e))).decision).toEqual({ kind: 'approval', choice: { type: 'minutes', minutes: 15 } })
  })

  it('error:<code> passes the helper\'s code through; bare error and unknown codes are internal', async () => {
    const e = await enrolledFake(fake())
    expectFailure(await fake({ FAKE_HELPER_MODE: 'error:auth_failed' }).seAgree(agreeRequest(e)), 'auth_failed')
    expectFailure(await fake({ FAKE_HELPER_MODE: 'error:agreement_failed' }).seAgree(agreeRequest(e)), 'agreement_failed')
    expectFailure(await fake({ FAKE_HELPER_MODE: 'error' }).seAgree(agreeRequest(e)), 'internal')
    const f = expectFailure(await fake({ FAKE_HELPER_MODE: 'error:melted' }).seAgree(agreeRequest(e)), 'internal')
    expect(f.message).toMatch(/unknown error/)
  })

  it('crash → internal, naming the exit status', async () => {
    const e = await enrolledFake(fake())
    const f = expectFailure(await fake({ FAKE_HELPER_MODE: 'crash' }).seAgree(agreeRequest(e)), 'internal')
    expect(f.message).toMatch(/exited \(status 1\) without answering/)
  })

  it('a helper that never answers is killed after timeoutS + the grace period', async () => {
    const e = await enrolledFake(fake())
    const h = fake({ FAKE_HELPER_MODE: 'hang' }, { killGraceMs: 300 })
    const started = Date.now()
    const f = expectFailure(await h.seAgree({ ...agreeRequest(e), timeoutS: 0.2 }), 'internal')
    const elapsed = Date.now() - started
    expect(f.message).toMatch(/did not answer/)
    expect(elapsed).toBeGreaterThanOrEqual(450)
    expect(elapsed).toBeLessThan(3000)
    const pid = (await logEntries()).find(l => l.sub === 'se-agree')!.pid
    await until(() => !alive(pid))
  })

  it('FAKE_HELPER_DELAY_MS delays the answer (and the deadline is timeoutS + grace, not the 10 s call timeout)', async () => {
    const e = await enrolledFake(fake())
    const h = fake({ FAKE_HELPER_DELAY_MS: '400', FAKE_HELPER_MODE: 'deny:timeout' }, { timeoutMs: 100 })
    const started = Date.now()
    expect(await h.seAgree({ ...agreeRequest(e), timeoutS: 5 })).toEqual({ type: 'denied', why: 'timeout' })
    expect(Date.now() - started).toBeGreaterThanOrEqual(350)
  })

  it('the helper\'s own validation errors pass through (bad key blob, no GUI, se unavailable, a panel it refuses)', async () => {
    const h = fake()
    const e = await enrolledFake(h)
    expectFailure(await h.seAgree({ ...agreeRequest(e), keyBlob: Buffer.from('another mac').toString('base64') }), 'bad_key_blob')
    expectFailure(await h.seAgree({ ...agreeRequest(e), keyBlob: 'not base64!' }), 'bad_base64')
    expectFailure(await h.seAgree({ ...agreeRequest(e), peerPublicKey: Buffer.alloc(65, 4) }), 'bad_public_key')
    expectFailure(await h.seAgree({ ...agreeRequest(e), timeoutS: 601 }), 'bad_request')
    expectFailure(await fake({ FAKE_HELPER_AVAILABLE: '{"gui":false}' }).seAgree(agreeRequest(e)), 'no_gui')
    expectFailure(await fake({ FAKE_HELPER_AVAILABLE: '{"se":false}' }).seAgree(agreeRequest(e)), 'se_unavailable')
    // A panel the TypeScript side cannot send never reaches the helper.
    const before = (await logEntries()).filter(l => l.sub === 'se-agree').length
    expectFailure(await h.seAgree(agreeRequest(e, { ...TOKEN, names: [] })), 'bad_request')
    expect((await logEntries()).filter(l => l.sub === 'se-agree').length).toBe(before)
  })

  it('reason and panel are made acceptable before sending (the fake enforces the helper\'s limits)', async () => {
    const h = fake()
    const e = await enrolledFake(h)
    const messy: ApprovalPanel = { ...APPROVAL, op: 'export', command: `npm test \uD800 ${'y'.repeat(20_000)}`, env: '', names: ['A', '', 'B'], missing: [''], title: 'x'.repeat(300) }
    shared(await h.seAgree({ ...agreeRequest(e, messy), reason: `unlock 2 secrets from api [staging] for ${'z'.repeat(300)}` }))
    const req = (await logEntries()).find(l => l.sub === 'se-agree')!.request!
    const reason = req['reason'] as string
    expect(Array.from(reason)).toHaveLength(120)
    expect(reason.endsWith('…')).toBe(true)
    const panel = req['panel'] as ApprovalPanel
    expect(panel.env).toBeNull()
    expect(panel.names).toEqual(['A', 'B'])
    expect(Array.from(panel.title)).toHaveLength(256)
    expect(req['timeout_s']).toBe(60)
  })

  it('FAKE_HELPER_LOG records panel and reason, never the key blob, the scalar or the shared secret', async () => {
    const h = fake()
    const e = await enrolledFake(h)
    const r = shared(await h.seAgree({ ...agreeRequest(e), timeoutS: 30 }))
    const text = await fsp.readFile(logFile, 'utf8')
    const entry = (await logEntries()).find(l => l.sub === 'se-agree')!
    expect(entry.request!['panel']).toEqual(APPROVAL)
    expect(entry.request!['timeout_s']).toBe(30)
    expect(entry.request!['key_id']).toMatch(/^[0-9a-f]{16}$/)
    expect(text).not.toContain(e.keyBlob)
    expect(text).not.toContain(e.scalar.toString('base64'))
    expect(text).not.toContain(r.sharedSecret.toString('base64'))
    expect(text).not.toContain(r.sharedSecret.toString('hex'))
  })
})

describe('Helper × fake helper: se-agree with the token panel', () => {
  it('token (default for a token panel): every name, the preselected duration', async () => {
    const h = fake()
    const e = await enrolledFake(h)
    expect(shared(await h.seAgree(agreeRequest(e, TOKEN))).decision).toEqual({ kind: 'token', names: ['PSQL_URL', 'STRIPE_KEY'], duration: { type: 'minutes', minutes: 60 } })
    expect(shared(await h.seAgree(agreeRequest(e, { ...TOKEN, preselect: 'session' }))).decision).toMatchObject({ duration: { type: 'session' } })
    expect(shared(await h.seAgree(agreeRequest(e, { ...TOKEN, preselect: 'custom', customMinutes: 4320 }))).decision).toMatchObject({ duration: { type: 'minutes', minutes: 4320 } })
    expect((await sentPanels())[0]).toEqual(TOKEN)
  })

  it('token:<names>:<minutes|session>: an unticked name, another duration', async () => {
    const h = fake({ FAKE_HELPER_MODE: 'token:STRIPE_KEY:session' })
    const e = await enrolledFake(h)
    expect(shared(await h.seAgree(agreeRequest(e, TOKEN))).decision).toEqual({ kind: 'token', names: ['STRIPE_KEY'], duration: { type: 'session' } })
    expect(shared(await fake({ FAKE_HELPER_MODE: 'token:PSQL_URL,STRIPE_KEY:43200' }).seAgree(agreeRequest(e, TOKEN))).decision)
      .toEqual({ kind: 'token', names: ['PSQL_URL', 'STRIPE_KEY'], duration: { type: 'minutes', minutes: 43200 } })
  })

  it('a token decision that is not a non-empty subset with a valid duration is internal', async () => {
    const e = await enrolledFake(fake())
    for (const mode of ['token::60', 'token:OTHER:60', 'token:PSQL_URL,PSQL_URL:60', 'token:PSQL_URL:43201', 'token:PSQL_URL:0']) {
      expectFailure(await fake({ FAKE_HELPER_MODE: mode }).seAgree(agreeRequest(e, TOKEN)), 'internal')
    }
  })

  it('the fake refuses a token panel the real helper would refuse (bad_request), e.g. sent around helper.ts', async () => {
    const e = await enrolledFake(fake())
    const raw = (panel: Record<string, unknown>) => new Promise<Record<string, unknown>>((resolve, reject) => {
      const child = execFile(FAKE_HELPER, ['se-agree'], { env: helperEnv({ FAKE_HELPER_LOG: logFile }) }, (err, stdout) => {
        if (err) reject(err)
        else resolve(JSON.parse(String(stdout)) as Record<string, unknown>)
      })
      child.stdin!.end(JSON.stringify({ key_blob: e.keyBlob, peer_public_key: e.wrapped.ephemeral_pub, reason: 'x', panel }))
    })
    const bad: Array<Record<string, unknown>> = [
      { ...TOKEN, durations: ['session'] }, { ...TOKEN, preselect: 'once' }, { ...TOKEN, maxMinutes: 720 },
      { ...TOKEN, preselect: 'custom' }, { ...TOKEN, chain: TOKEN.chain.slice(0, 1) }, { ...TOKEN, names: [] },
      { ...APPROVAL, chain: [], verified: true }, { ...APPROVAL, durations: ['once', 'once'] }, { ...APPROVAL, maxMinutes: 60 },
      { ...APPROVAL, title: '' }, { kind: 'other' },
    ]
    for (const p of bad) expect((await raw(p))['code'], JSON.stringify(p).slice(0, 80)).toBe('bad_request')
    expect((await raw({ ...TOKEN }))['type']).toBe('shared')
  })
})

describe('Helper × fake helper: se-agree for a client that went away', () => {
  it('aborting kills the helper with SIGTERM (it closes its panel) and answers denied/cancelled at once', async () => {
    const h = fake({ FAKE_HELPER_DELAY_MS: '5000' })
    const e = await enrolledFake(h)
    const ac = new AbortController()
    const t0 = Date.now()
    const p = h.seAgree({ ...agreeRequest(e), signal: ac.signal })
    await until(async () => (await logEntries()).some(x => x.sub === 'se-agree'))
    ac.abort()
    expect(await p).toEqual({ type: 'denied', why: 'cancelled' })
    expect(Date.now() - t0).toBeLessThan(3000)
    const agree = (await logEntries()).find(x => x.sub === 'se-agree')!
    await until(async () => (await logEntries()).some(x => x.sub === 'se-agree-terminated'))
    await until(() => !alive(agree.pid))
  })

  it('an already aborted signal spawns nothing', async () => {
    const h = fake()
    const e = await enrolledFake(h)
    const ac = new AbortController()
    ac.abort()
    expect(await h.seAgree({ ...agreeRequest(e), signal: ac.signal })).toEqual({ type: 'denied', why: 'cancelled' })
    expect((await logEntries()).map(x => x.sub)).toEqual(['se-create'])
  })
})

describe('Helper × fake helper: malformed answers are internal errors', () => {
  const e = { keyBlob: Buffer.concat([Buffer.from('FAKE1:'), generateP256KeyPair().privateKey]).toString('base64'), wrapped: { ephemeral_pub: generateP256KeyPair().publicKey.toString('base64') } }
  const raw = (line: string) => fake({ FAKE_HELPER_MODE: `raw:${line}` }).seAgree(agreeRequest(e))
  const once = { kind: 'approval', choice: { type: 'once' } }
  const cases: Array<[string, string]> = [
    ['not JSON', 'not json'],
    ['an array', '[]'],
    ['a string', '"shared"'],
    ['no type', '{"shared_secret":"AAAA"}'],
    ['unknown type', '{"type":"granted"}'],
    ['shared secret 31 bytes', JSON.stringify({ type: 'shared', shared_secret: randomBytes(31).toString('base64'), decision: once })],
    ['shared secret 33 bytes', JSON.stringify({ type: 'shared', shared_secret: randomBytes(33).toString('base64'), decision: once })],
    ['shared secret not canonical base64', JSON.stringify({ type: 'shared', shared_secret: randomBytes(32).toString('base64url'), decision: once })],
    ['shared without secret', JSON.stringify({ type: 'shared', decision: once })],
    ['protocol 1 shape (choice, no decision)', JSON.stringify({ type: 'shared', shared_secret: randomBytes(32).toString('base64'), choice: 'once' })],
    ['decision of the other kind', JSON.stringify({ type: 'shared', shared_secret: randomBytes(32).toString('base64'), decision: { kind: 'token', names: ['A'], duration: { type: 'session' } } })],
    ['unknown denial', '{"type":"denied","why":"bored"}'],
    ['denied without why', '{"type":"denied"}'],
    ['error without code', '{"type":"error","message":"x"}'],
  ]
  for (const [name, line] of cases) {
    it(name, async () => {
      expectFailure(await raw(line), 'internal')
    })
  }

  it('an oversized line', async () => {
    const big = JSON.stringify({ type: 'denied', why: 'user', pad: 'x'.repeat(70 * 1024) })
    const f = expectFailure(await fake({ FAKE_HELPER_OVERRIDES: JSON.stringify({ 'se-agree': `raw:${big}` }) }).seAgree(agreeRequest(e)), 'internal')
    expect(f.message).toMatch(/oversized/)
  })

  it('every subcommand: crash, hang, garbage and wrong shapes via FAKE_HELPER_OVERRIDES', async () => {
    const o = (spec: Record<string, unknown>, opts: HelperOptions = {}) => fake({ FAKE_HELPER_OVERRIDES: JSON.stringify(spec) }, opts)
    expectFailure(await o({ version: 'crash' }).version(), 'internal')
    expectFailure(await o({ version: 'raw:{"type":"version","version":"","protocol":2}' }).version(), 'internal')
    expectFailure(await o({ version: { type: 'version', version: '0.5.0', protocol: 1.5 } }).version(), 'internal')
    expect(await o({ version: { type: 'version', version: '0.9.0', protocol: 3 } }).version()).toEqual({ type: 'version', version: '0.9.0', protocol: 3 })
    expectFailure(await o({ available: 'hang' }, { timeoutMs: 300 }).available(), 'internal')
    expectFailure(await o({ 'se-create': 'error:se_create_failed' }).seCreate(), 'se_create_failed')
    expectFailure(await o({ 'se-create': { type: 'se_key', key_blob: '', public_key: generateP256KeyPair().publicKey.toString('base64') } }).seCreate(), 'internal')
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 0xff)]).toString('base64')
    expectFailure(await o({ 'se-create': { type: 'se_key', key_blob: 'AAAA', public_key: offCurve } }).seCreate(), 'internal')
    expectFailure(await o({ 'se-create': { type: 'se_key', key_blob: Buffer.alloc(9000).toString('base64'), public_key: generateP256KeyPair().publicKey.toString('base64') } }).seCreate(), 'internal')
    expectFailure(await o({ 'test-agree': { type: 'denied', why: 'user' } }).testAgree(generateP256KeyPair().privateKey, generateP256KeyPair().publicKey), 'internal')
    expectFailure(await o({ copy: 'crash' }).copy(Buffer.from('v'), 1), 'internal')
    expectFailure(await o({ copy: { type: 'shared' } }).copy(Buffer.from('v'), 1), 'internal')
  })

  it('a missing binary is an internal error, never a throw', async () => {
    const h = new Helper(path.join(dir, 'no-such-helper'))
    expectFailure(await h.version(), 'internal')
    expectFailure(await h.seAgree(agreeRequest(e)), 'internal')
    const w = h.watch(() => undefined)
    expect(await w.ready).toBe(false)
    await w.exited
    w.stop()
    expect(w.watchPid('x', 10, 1)).toBe(false)
  })
})

describe('Helper × fake helper: peer (the socket as fd 3)', () => {
  let server: net.Server
  let accepted: net.Socket[]
  let clients: net.Socket[]

  beforeEach(async () => {
    accepted = []
    clients = []
    server = net.createServer(s => { accepted.push(s) })
    await new Promise<void>(r => server.listen(path.join(dir, 'h.sock'), () => r()))
  })

  afterEach(async () => {
    for (const s of [...accepted, ...clients]) s.destroy()
    await new Promise<void>(r => server.close(() => r()))
  })

  async function conn(): Promise<net.Socket> {
    const c = net.connect(path.join(dir, 'h.sock'))
    clients.push(c)
    await new Promise<void>(r => c.once('connect', () => r()))
    return until(() => accepted[clients.length - 1])
  }

  it('sends {markers} with the socket as fd 3 and answers the parsed chain; the socket keeps flowing', async () => {
    const answer = peerAnswerJson(CLAUDE_NATIVE)
    const h = fake({ FAKE_HELPER_PEER: JSON.stringify(answer) })
    const s = await conn()
    const r = await h.peer(s, CLAUDE_MARKERS)
    if (r.type !== 'peer') throw new Error(r.message)
    expect(r).toEqual({ ...answer, peer: answer['peer'] })
    const entry = (await logEntries()).find(l => l.sub === 'peer')!
    expect(entry.request).toEqual({ markers: CLAUDE_MARKERS, fd3: 'socket' })
    const got = new Promise<string>(res => s.once('data', d => res(String(d))))
    clients[0]!.write('ping')
    expect(await got).toBe('ping')
  })

  it('peer_unavailable passes through (with its errno); malformed, crash and timeout are internal', async () => {
    const s = await conn()
    const f = expectFailure(await fake().peer(s, []), 'peer_unavailable')
    expect(f.message).toMatch(/FAKE_HELPER_PEER is not set/)
    const g = expectFailure(await fake({ FAKE_HELPER_OVERRIDES: '{"peer":{"type":"error","code":"peer_unavailable","errno":57,"message":"not connected"}}' }).peer(s, []), 'peer_unavailable')
    expect(g.message).toBe('not connected (errno 57)')
    expectFailure(await fake({ FAKE_HELPER_PEER: JSON.stringify({ ...SPIKE_ANSWER, chain: [] }) }).peer(s, []), 'internal')
    expectFailure(await fake({ FAKE_HELPER_OVERRIDES: '{"peer":"crash"}' }).peer(s, []), 'internal')
    const started = Date.now()
    const t = expectFailure(await fake({ FAKE_HELPER_OVERRIDES: '{"peer":"hang"}' }, { peerTimeoutMs: 300 }).peer(s, []), 'internal')
    expect(t.message).toMatch(/did not answer/)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('invalid marker specs are refused without spawning; a destroyed socket is peer_gone; an abort is internal', async () => {
    const s = await conn()
    expectFailure(await fake().peer(s, ['not a spec']), 'bad_request')
    expect((await logEntries()).filter(l => l.sub === 'peer')).toEqual([])
    const ac = new AbortController()
    const p = fake({ FAKE_HELPER_OVERRIDES: '{"peer":"hang"}' }).peer(s, [], { signal: ac.signal })
    await until(async () => (await logEntries()).some(l => l.sub === 'peer'))
    ac.abort()
    expectFailure(await p, 'internal')
    s.destroy()
    expect(await fake().peer(s, [])).toEqual({ type: 'peer', complete: false, reason: 'peer_gone', peer: null, chain: [] })
  })
})

describe('Helper × fake helper: environment', () => {
  const ALLOWED = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'PWD', 'SHLVL', 'OLDPWD', '_', '__CF_USER_TEXT_ENCODING'])

  it('children get helperEnv() plus the FAKE_HELPER_* extras, never the rest of process.env', async () => {
    const saved = { secret: process.env['SOME_INJECTED_SECRET'], nested: process.env[NESTED_MARKER] }
    process.env['SOME_INJECTED_SECRET'] = 'hunter2'
    process.env[NESTED_MARKER] = 'dev'
    try {
      await fake({ FAKE_HELPER_MODE: 'deny:user' }).version()
    } finally {
      if (saved.secret === undefined) delete process.env['SOME_INJECTED_SECRET']
      else process.env['SOME_INJECTED_SECRET'] = saved.secret
      if (saved.nested === undefined) delete process.env[NESTED_MARKER]
      else process.env[NESTED_MARKER] = saved.nested
    }
    const env = (await logEntries())[0]!.env
    expect(env).toContain('FAKE_HELPER_MODE')
    expect(env).toContain('FAKE_HELPER_LOG')
    expect(env).toContain('PATH')
    for (const name of ['SOME_INJECTED_SECRET', NESTED_MARKER, 'LOCKET_HOME', 'LOCKET_HELPER']) expect(env).not.toContain(name)
    for (const name of env) expect(ALLOWED.has(name) || /^LC_[A-Z_]+$/.test(name) || name.startsWith('FAKE_HELPER_'), name).toBe(true)
  })
})

describe('Helper × fake helper: watch', () => {
  it('ready, then known events in order; unknown ones ignored; stop() → exit 0', async () => {
    await fsp.writeFile(eventsFile, 'screen_locked\n')        // written before the watch started: not delivered
    const events: WatchEvent[] = []
    const w = fake({ FAKE_HELPER_EVENTS: eventsFile }).watch(e => events.push(e))
    expect(await w.ready).toBe(true)
    expect((await logEntries()).some(l => l.sub === 'watch')).toBe(true)
    await fsp.appendFile(eventsFile, 'will_sleep\nbogus_event\n{"type":"event","event":"did_wake"}\n{"type":"noise"}\nnot json at all {\n')
    await fsp.appendFile(eventsFile, 'session_resigned\n')
    await until(() => events.length >= 3)
    expect(events).toEqual(['will_sleep', 'did_wake', 'session_resigned'])
    w.stop()
    w.stop()
    expect(await w.exited).toEqual({ code: 0, signal: null })
  })

  it('a throwing handler does not end the watch', async () => {
    const seen: WatchEvent[] = []
    const w = fake({ FAKE_HELPER_EVENTS: eventsFile }).watch(e => { seen.push(e); throw new Error('handler bug') })
    expect(await w.ready).toBe(true)
    await fsp.appendFile(eventsFile, 'screen_locked\nscreen_unlocked\n')
    await until(() => seen.length === 2)
    w.stop()
    expect((await w.exited).code).toBe(0)
  })

  it('the helper dying is visible through exited', async () => {
    const w = fake({ FAKE_HELPER_EVENTS: eventsFile }).watch(() => undefined)
    expect(await w.ready).toBe(true)
    await fsp.appendFile(eventsFile, '!exit 3\n')
    expect(await w.exited).toEqual({ code: 3, signal: null })
  })

  it('an error instead of ready → ready false, process gone', async () => {
    const w = fake({ FAKE_HELPER_OVERRIDES: JSON.stringify({ watch: 'error:internal' }) }).watch(() => undefined)
    expect(await w.ready).toBe(false)
    expect((await w.exited).code).toBe(0)
  })

  it('a crash before ready → ready false', async () => {
    const w = fake({ FAKE_HELPER_OVERRIDES: JSON.stringify({ watch: 'crash' }) }).watch(() => undefined)
    expect(await w.ready).toBe(false)
    expect((await w.exited).code).toBe(1)
  })
})

describe('Helper × fake helper: copy', () => {
  it('resolves on ok while the helper lives on, then clears after clear_after_s; the log never holds the value', async () => {
    const value = Buffer.from('correct-horse-value')
    const h = fake({ FAKE_HELPER_CLIPBOARD: clipboardFile })
    const started = Date.now()
    expect(await h.copy(value, 1)).toEqual({ type: 'ok' })
    expect(Date.now() - started).toBeLessThan(900)
    expect((await fsp.readFile(clipboardFile)).equals(value)).toBe(true)
    const entry = (await logEntries()).find(l => l.sub === 'copy')!
    expect(entry.request).toEqual({ value_bytes: value.length, clear_after_s: 1, pasteboard: null })
    expect(alive(entry.pid)).toBe(true)
    expect(await fsp.readFile(logFile, 'utf8')).not.toContain('correct-horse')
    await until(async () => (await fsp.readFile(clipboardFile)).length === 0, 4000)
    await until(() => !alive(entry.pid))
  })

  it('does not clear what someone else copied meanwhile', async () => {
    const h = fake({ FAKE_HELPER_CLIPBOARD: clipboardFile })
    expect(await h.copy(Buffer.from('first'), 0.5)).toEqual({ type: 'ok' })
    await fsp.writeFile(clipboardFile, 'user copied this')
    const pid = (await logEntries()).find(l => l.sub === 'copy')!.pid
    await until(() => !alive(pid))
    expect(await fsp.readFile(clipboardFile, 'utf8')).toBe('user copied this')
  })

  it('passes the private pasteboard name and the helper\'s refusals through', async () => {
    const h = fake({ FAKE_HELPER_CLIPBOARD: clipboardFile })
    expect(await h.copy(Buffer.from('x'), 0.2, { pasteboard: 'locket-test' })).toEqual({ type: 'ok' })
    expect((await logEntries()).find(l => l.sub === 'copy')!.request!['pasteboard']).toBe('locket-test')
    expectFailure(await h.copy(Buffer.from([0xff, 0xfe]), 1), 'bad_utf8')
    expectFailure(await h.copy(Buffer.from('x'), 0), 'bad_request')
    expectFailure(await h.copy(Buffer.from('x'), 1, { pasteboard: 'Apple CFPasteboard general' }), 'bad_request')
  })
})


describe('Helper × fake helper: watch_pid / unwatch_pid / proc_exit (protocol 2)', () => {
  it('the lines on the wire, and proc_exit handling: only watched ids, only exit|gone, once each', async () => {
    await fsp.writeFile(eventsFile, '')
    await fsp.writeFile(exitFile, '')
    const w = fake({ FAKE_HELPER_EVENTS: eventsFile, FAKE_HELPER_EXIT_FILE: exitFile }).watch(() => undefined)
    const seen: string[] = []
    w.onProcExit = (id, why) => seen.push(`${id}:${why}`)
    expect(await w.ready).toBe(true)
    expect(w.watchPid('r1', 4242, 12610619)).toBe(true)
    expect(w.watchPid('r2', 5100, 5100007)).toBe(true)
    expect(w.unwatchPid('r2')).toBe(true)
    await until(async () => (await logEntries()).some(l => l.sub === 'unwatch_pid'))
    const lines = (await logEntries()).filter(l => l.sub === 'watch_pid' || l.sub === 'unwatch_pid').map(l => [l.sub, l.request])
    expect(lines).toEqual([['watch_pid', { id: 'r1', pid: 4242, uniqueid: 12610619 }], ['watch_pid', { id: 'r2', pid: 5100, uniqueid: 5100007 }], ['unwatch_pid', { id: 'r2' }]])
    // Forged or malformed proc_exit lines are ignored: an unwatched id, an unknown why, no id.
    await fsp.appendFile(eventsFile, [
      '{"type":"event","event":"proc_exit","id":"r2","why":"exit"}',
      '{"type":"event","event":"proc_exit","id":"r1","why":"bored"}',
      '{"type":"event","event":"proc_exit","why":"exit"}',
      '{"type":"event","event":"proc_exit","id":"r1","why":"gone"}',
      '{"type":"event","event":"proc_exit","id":"r1","why":"exit"}',
    ].join('\n') + '\n')
    await until(() => seen.length === 1)
    await new Promise(r => setTimeout(r, 100))
    expect(seen).toEqual(['r1:gone'])
    w.stop()
    expect((await w.exited).code).toBe(0)
  })
})
// ---------------------------------------------------------------------------
// Against the real helper: everything except se-agree (UI). copy only into a private named pasteboard.

function realDebug(request: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = execFile(REAL_HELPER, ['debug-read-pasteboard'], { env: helperEnv(), timeout: 10_000 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(JSON.parse(String(stdout)) as Record<string, unknown>)
    })
    child.stdin!.end(JSON.stringify(request))
  })
}

describe.skipIf(!HAS_REAL_HELPER)('Helper × real helper', () => {
  const real = () => new Helper(REAL_HELPER)
  const pasteboard = `locket-test-${process.pid}-${randomBytes(4).toString('hex')}`

  afterAll(async () => {
    await realDebug({ pasteboard, release: true }).catch(() => undefined)
  })

  it('version: 0.5.0, protocol 2 (HELPER_PROTOCOL)', async () => {
    const v = await real().version()
    if (v.type !== 'version') throw new Error(v.message)
    expect(v).toEqual({ type: 'version', version: '0.5.0', protocol: HELPER_PROTOCOL })
    expect(HELPER_PROTOCOL).toBe(2)
  })

  it('available', async () => {
    const r = await real().available()
    if (r.type !== 'available') throw new Error(r.message)
    expect(typeof r.se).toBe('boolean')
    expect(typeof r.gui).toBe('boolean')
    expect(['touchID', 'none', 'other']).toContain(r.biometry)
  })

  it('se-create: a key blob and a 65-byte public key starting 0x04 (no prompt)', async () => {
    const avail = await real().available()
    const r = await real().seCreate()
    if (avail.type === 'available' && !avail.se) {
      expectFailure(r, 'se_unavailable')
      return
    }
    if (avail.type === 'available' && !avail.gui && r.type === 'error') {
      // The key is created WhenUnlockedThisDeviceOnly: with the screen locked the Secure Enclave refuses, no prompt.
      expectFailure(r, 'se_create_failed')
      return
    }
    if (r.type !== 'se_key') throw new Error(r.message)
    expect(r.publicKey).toHaveLength(65)
    expect(r.publicKey[0]).toBe(0x04)
    expect(isP256PublicKey(r.publicKey)).toBe(true)
    expect(Buffer.from(r.keyBlob, 'base64').length).toBeGreaterThan(0)
    // The vault can wrap to it (the unwrap needs se-agree, which is manual).
    const w = seWrap(randomBytes(32), r.publicKey)
    expect(Buffer.from(w.ct, 'base64')).toHaveLength(48)
  })

  it('test-agree agrees with node:crypto, including a short scalar', async () => {
    const a = generateP256KeyPair()
    const b = generateP256KeyPair()
    const r = await real().testAgree(a.privateKey, b.publicKey)
    if (r.type !== 'shared') throw new Error(r.message)
    expect(r.sharedSecret.equals(ecdhSharedSecret(b.privateKey, a.publicKey))).toBe(true)
    // testAgree left-pads: a 31-byte scalar is accepted.
    const short = Buffer.concat([Buffer.alloc(1), randomBytes(31)])
    const s = await real().testAgree(short.subarray(1), b.publicKey)
    if (s.type !== 'shared') throw new Error(s.message)
    expect(s.sharedSecret.equals(ecdhSharedSecret(short, b.publicKey))).toBe(true)
    // And the helper's own validation comes through.
    const off = Buffer.from(b.publicKey)
    off[64] = off[64]! ^ 1
    expectFailure(await real().testAgree(a.privateKey, off), 'bad_public_key')
  })

  it('watch: ready, then stop → exit 0', async () => {
    const w = real().watch(() => undefined)
    expect(await w.ready).toBe(true)
    w.stop()
    expect(await w.exited).toEqual({ code: 0, signal: null })
  })

  it('copy into a private pasteboard: value with the concealed and transient types, cleared after clear_after_s', async () => {
    const value = Buffer.from(`locket test value ${randomBytes(6).toString('hex')}`)
    expect(await real().copy(value, 1, { pasteboard })).toEqual({ type: 'ok' })
    const read = await realDebug({ pasteboard })
    expect(read['type']).toBe('pasteboard')
    expect(Buffer.from(read['value'] as string, 'base64').equals(value)).toBe(true)
    for (const t of ['public.utf8-plain-text', 'org.nspasteboard.ConcealedType', 'org.nspasteboard.TransientType']) {
      expect(read['types']).toContain(t)
    }
    await until(async () => (await realDebug({ pasteboard }))['value'] === null, 5000)
  })

  it('copy refuses a non-UTF-8 value (private pasteboard)', async () => {
    expectFailure(await real().copy(Buffer.from([0xff, 0xfe, 0xfd]), 1, { pasteboard }), 'bad_utf8')
  })

  it('se-agree from this test process is refused by the launcher check, before the request is read (no UI)', async () => {
    const key = generateP256KeyPair()
    const f = expectFailure(await real().seAgree({
      keyBlob: randomBytes(300).toString('base64'), peerPublicKey: key.publicKey, reason: 'unlock 2 secrets from api [staging] for npm test', panel: APPROVAL,
    }), 'untrusted_launcher')
    expect(f.message).toMatch(/locket agent/)
  })

  it('launcher-check: refused from this process; accepted for `node <repo>/dist/agent/main.js` of a temporary dev layout, refused there with NODE_OPTIONS', async () => {
    expect(await realRun('launcher-check', {})).toMatchObject({ type: 'launcher', ok: false })
    const repo = path.join(dir, 'repo')
    await fsp.mkdir(path.join(repo, 'native', 'helper', 'bin'), { recursive: true })
    await fsp.mkdir(path.join(repo, 'dist', 'agent'), { recursive: true })
    await fsp.copyFile(REAL_HELPER, path.join(repo, 'native', 'helper', 'bin', HELPER_BINARY))
    await fsp.chmod(path.join(repo, 'native', 'helper', 'bin', HELPER_BINARY), 0o755)
    const entry = path.join(repo, 'dist', 'agent', 'main.js')
    await fsp.writeFile(entry, `const r = require('node:child_process').spawnSync(${JSON.stringify(path.join(repo, 'native', 'helper', 'bin', HELPER_BINARY))}, ['launcher-check'], { input: '{}' }); process.stdout.write(r.stdout)`)
    const asAgent = (env: Record<string, string>): Record<string, unknown> =>
      JSON.parse(execFileSync(process.execPath, [entry], { env: { PATH: process.env['PATH'] ?? '', ...env }, encoding: 'utf8' })) as Record<string, unknown>
    expect(asAgent({})).toEqual({ type: 'launcher', ok: true, why: null })
    expect(asAgent({ NODE_OPTIONS: '--no-warnings' })).toEqual({ type: 'launcher', ok: false, why: 'NODE_OPTIONS is set in the parent\'s environment' })
    expect(asAgent({ NODE_COMPILE_CACHE: path.join(dir, 'cc') })).toEqual({ type: 'launcher', ok: false, why: 'a NODE_ variable is set in the parent\'s environment' })
  })

  it('the release launcher check\'s environment rule accepts the agents the CLI (agentEnv) and the app (agentEnvironment) start, as the kernel holds their environment', async () => {
    const { agentEnv } = await import('../src/agent/client.js')
    const { agentEnvironment } = await import('../src/app/main/agent-start.js')
    // A release layout: the parent_env rule of debug-trust is the launcher check's for this installation.
    const bundle = path.join(fs.realpathSync(dir), 'Locket.app')
    const helper = path.join(bundle, 'Contents', 'Helpers', HELPER_BINARY)
    const entry = path.join(bundle, 'Contents', 'Resources', 'cli', 'dist', 'agent', 'main.js')
    await fsp.mkdir(path.dirname(helper), { recursive: true })
    await fsp.mkdir(path.dirname(entry), { recursive: true })
    await fsp.copyFile(REAL_HELPER, helper)
    await fsp.chmod(helper, 0o755)
    await fsp.writeFile(entry, `const r = require('node:child_process').spawnSync(${JSON.stringify(helper)}, ['debug-trust'], { input: '{"parent_env":true}' }); process.stdout.write(r.stdout)`)
    // Spawned as src/agent/client.ts and src/app/main/agent.ts do: the bundle's entry, an allow-listed environment.
    const why = (env: Record<string, string>): unknown =>
      (JSON.parse(execFileSync(process.execPath, [entry], { env, cwd: '/', encoding: 'utf8' })) as Record<string, unknown>)['parent_env_why']
    const injected = { NODE_COMPILE_CACHE: path.join(dir, 'cc'), NODE_OPTIONS: '--no-warnings', NODE_ICU_DATA: dir, DYLD_INSERT_LIBRARIES: '', OPENSSL_CONF: '/x', LANG: 'en_US.UTF-8', LC_CTYPE: 'UTF-8' }
    const saved = Object.fromEntries(Object.keys(injected).map(k => [k, process.env[k]]))
    Object.assign(process.env, injected)
    try {
      const home = path.join(dir, 'home')
      const cli = agentEnv(home, { LOCKET_HELPER: 'none' }, () => null)
      const app = agentEnvironment(home, { LOCKET_HELPER: 'none' })
      expect(Object.keys(cli).filter(k => !/^LC_/.test(k)).sort()).toEqual(expect.arrayContaining(['HOME', 'LANG', 'LOCKET_AGENT_ORIGIN', 'LOCKET_HELPER', 'LOCKET_HOME', 'PATH']))
      expect(why(cli)).toBe('')
      expect(why(app)).toBe('')
      expect(why({ ...cli, NODE_COMPILE_CACHE: path.join(dir, 'cc') })).toBe('a NODE_ variable is set in the parent\'s environment')
      expect(why({ ...app, OPENSSL_CONF: '/x' })).toBe('the parent\'s environment holds a variable the agent is never started with')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
    }
  })

  // Wire compatibility: what helper.ts sends is what the Swift panel accepts, and what the Swift panel decides is what
  // parseDecision accepts, unchanged. debug-decision runs the live panel's validation and decision code without UI.
  const sanitizedApprovals: Array<[string, ApprovalPanel]> = [
    ['the run panel', APPROVAL],
    ['an unverified requester', { ...APPROVAL, verified: false, chain: [], whyUnverified: 'the native helper could not read the calling process' }],
    ['an agent requester', { ...APPROVAL, agent: 'claude (4242)', chain: TOKEN.chain }],
    ['a write without until-lock', { ...APPROVAL, op: 'set', title: 'Add PSQL_URL', names: ['PSQL_URL'], missing: [], durations: ['once', 'minutes:15', 'minutes:60', 'minutes:240', 'custom'] }],
    ['setup (no project, no environment)', { ...APPROVAL, op: 'setup', title: 'Confirm Touch ID', project: null, env: null, names: [], missing: [], durations: [] }],
    ['export with strings the TypeScript side must clean and clip', {
      ...APPROVAL, op: 'export', title: `Export \u202estaging\u0007 ${'x'.repeat(400)}`, project: 'p\u0000'.repeat(200), names: ['A\uD800', 'B\u001b[31m', ...Array.from({ length: 300 }, (_, i) => `N${i}`)],
      command: 'c'.repeat(20000), cwd: '~/'.repeat(3000), detail: `  ${'d'.repeat(2000)}  `, maxMinutes: 9999,
      chain: Array.from({ length: 40 }, (_, i) => ({ name: i === 0 ? 'zsh \u2190 iTerm2' : `p${i}`, pid: 100 + i, agent: false, root: false })),
    }],
  ]
  for (const [name, panel] of sanitizedApprovals) {
    it(`approval panel accepted by the real helper: ${name}; its initial decision is Once`, async () => {
      const sent = panelForWire(panel)
      if (typeof sent === 'string') throw new Error(sent)
      const r = await realRun('debug-decision', { panel: sent })
      expect(r).toEqual({ type: 'decision', enabled: true, decision: { kind: 'approval', choice: { type: 'once' } } })
      expect(parseDecision(r['decision'], sent)).toEqual(r['decision'])
    })
  }

  it('every duration the approval panel offers comes back through parseDecision unchanged (Custom… in minutes and hours)', async () => {
    const sent = panelForWire({ ...APPROVAL, op: 'set' }) as ApprovalPanel
    const states: Array<[Record<string, unknown>, GrantChoiceLike]> = [
      [{ duration: 'minutes:15' }, { type: 'minutes', minutes: 15 }],
      [{ duration: 'minutes:60' }, { type: 'minutes', minutes: 60 }],
      [{ duration: 'minutes:240' }, { type: 'minutes', minutes: 240 }],
      [{ duration: 'until-lock' }, { type: 'until-lock' }],
      [{ duration: 'custom', custom_value: '90', custom_unit: 'minutes' }, { type: 'minutes', minutes: 90 }],
      [{ duration: 'custom', custom_value: '12', custom_unit: 'hours' }, { type: 'minutes', minutes: MAX_GRANT_MINUTES }],
    ]
    for (const [state, choice] of states) {
      const r = await realRun('debug-decision', { panel: sent, state })
      expect(r, JSON.stringify(state)).toEqual({ type: 'decision', enabled: true, decision: { kind: 'approval', choice } })
      expect(parseDecision(r['decision'], sent)).toEqual(r['decision'])
    }
    expect(await realRun('debug-decision', { panel: sent, state: { duration: 'custom', custom_value: '13', custom_unit: 'hours' } }))
      .toEqual({ type: 'decision', enabled: false, decision: null })
  })

  it('token panels helper.ts sends are accepted; unticked names, session and Custom… days come back through parseDecision unchanged', async () => {
    const names = ['PSQL_URL', 'STRIPE_KEY', 'SENTRY_DSN']
    const cases: Array<[TokenPanel, Record<string, unknown> | undefined, unknown]> = [
      [{ ...TOKEN, names }, undefined, { kind: 'token', names, duration: { type: 'minutes', minutes: 60 } }],
      [{ ...TOKEN, names }, { unticked: ['STRIPE_KEY'] }, { kind: 'token', names: ['PSQL_URL', 'SENTRY_DSN'], duration: { type: 'minutes', minutes: 60 } }],
      [{ ...TOKEN, names }, { duration: 'session' }, { kind: 'token', names, duration: { type: 'session' } }],
      [{ ...TOKEN, names }, { duration: 'custom', custom_value: '30', custom_unit: 'days' }, { kind: 'token', names, duration: { type: 'minutes', minutes: MAX_TOKEN_MINUTES } }],
      [{ ...TOKEN, names, ...tokenPreselect({ type: 'minutes', minutes: 4320 }) }, undefined, { kind: 'token', names, duration: { type: 'minutes', minutes: 4320 } }],
      [{ ...TOKEN, names, ...tokenPreselect({ type: 'session' }), agent: null, label: null, rootPath: null }, undefined, { kind: 'token', names, duration: { type: 'session' } }],
      [{ ...TOKEN, names: Array.from({ length: 256 }, (_, i) => `N${i}`), label: `my \u202eclaim\u0007 ${'l'.repeat(100)}` }, { duration: 'minutes:15' },
        { kind: 'token', names: Array.from({ length: 256 }, (_, i) => `N${i}`), duration: { type: 'minutes', minutes: 15 } }],
    ]
    for (const [panel, state, expected] of cases) {
      const sent = panelForWire(panel) as TokenPanel
      expect(typeof sent).toBe('object')
      const r = await realRun('debug-decision', state === undefined ? { panel: sent } : { panel: sent, state })
      expect(r, JSON.stringify(state)).toEqual({ type: 'decision', enabled: true, decision: expected })
      expect(parseDecision(r['decision'], sent)).toEqual(expected)
    }
    expect(await realRun('debug-decision', { panel: panelForWire({ ...TOKEN, names }), state: { unticked: names } }))
      .toEqual({ type: 'decision', enabled: false, decision: null })
  })

  it('what helper.ts refuses to send, the helper refuses too (bad_request before any UI)', async () => {
    const raw: Array<[string, unknown]> = [
      ['a token chain of one item', { ...TOKEN, chain: TOKEN.chain.slice(0, 1) }],
      ['a token panel without names', { ...TOKEN, names: [] }],
      ['an approval maxMinutes other than 720', { ...APPROVAL, maxMinutes: 1000 }],
      ['a token preselect outside the five', { ...TOKEN, preselect: 'once' }],
      ['an unknown kind', { ...APPROVAL, kind: 'grant' }],
    ]
    for (const [name, panel] of raw) {
      const r = await realRun('debug-decision', { panel })
      expect(r, name).toMatchObject({ type: 'error', code: 'bad_request' })
    }
  })
})

type GrantChoiceLike = { type: 'once' } | { type: 'minutes'; minutes: number } | { type: 'until-lock' }

function realRun(sub: string, request: unknown): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const child = execFile(REAL_HELPER, [sub], { env: helperEnv(), timeout: 10_000, maxBuffer: 4 << 20 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(JSON.parse(String(stdout)) as Record<string, unknown>)
    })
    child.stdin!.end(JSON.stringify(request))
  })
}
