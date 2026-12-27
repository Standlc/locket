/**
 * The authorization world of ARCHITECTURE §18 "daemon", the per-row harness, and the leak check every agent test file
 * runs (no value, passphrase or token string in the agent log or the audit).
 *
 * World (one format-2 vault, built once per test file, copied into a fresh home for every row):
 *   api      repo:github.com/acme/api   environments prod, staging, dev   default staging
 *              staging  DB_URL  API_KEY  STRIPE_KEY            prod  DB_URL  API_KEY            dev  DB_URL
 *   other    repo:github.com/acme/other                       environments prod                    prod OTHER_TOKEN
 *   scratch  repo:dir:/work/scratch/.git                               environments prod, dev               dev  SCRATCH_KEY
 *   global   repo:github.com/acme/global                                              environments prod                    prod OPENAI_API_KEY
 *   a Secure Enclave protector made with a software key the fake helper accepts (key_blob "FAKE1:" + scalar), so the
 *   token panel and the approval panel work through test/fixtures/fake-helper.
 *
 * Callers (test/fixtures/fake-peer.ts identities, picked by caller.pid): a person in api (and in a second worktree,
 * and in a tmux pane), Claude Code native and from npm in api, a marker-only agent (Cursor) in api, unverified callers
 * (each UnverifiedReason), and the window host (`Locket ← launchd`, cwd `/`, project named by id).
 *
 * Nothing here computes an expectation with the agent's own rules: the matrix writes them by hand from §9.
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect } from 'vitest'
import { Vault } from '../../src/vault/index.js'
import { SCRYPT_TEST, generateP256KeyPair, zero } from '../../src/crypto/index.js'
import { pathsFor } from '../../src/paths.js'
import { createAgentCore } from '../../src/agent/server.js'
import type { AgentCore, AgentOptions } from '../../src/agent/server.js'
import type { Request, Response } from '../../src/protocol.js'
import { PROTOCOL_VERSION } from '../../src/protocol.js'
import type { AuditEntry, CallerContext, PeerIdentity, ScopeRule, UnverifiedReason } from '../../src/types.js'
import {
  CLAUDE_NATIVE, CLAUDE_NPM, FakeExitWatcher, FakePeerProvider, HUMAN_API, HUMAN_TMUX, HUMAN_WORKTREE, MARKER_ONLY,
  PIDS, WINDOW, unverified, worldIdentities,
} from '../fixtures/fake-peer.js'

export const FAKE_HELPER = fileURLToPath(new URL('../fixtures/fake-helper', import.meta.url))
export const PW = 'matrix: correct horse battery staple'
export const WRONG_PW = 'matrix: wrong horse'
export const T0 = Date.UTC(2026, 10, 8, 9, 0, 0)
export const V = PROTOCOL_VERSION

export const REPO_API = 'github.com/acme/api'
export const REPO_OTHER = 'github.com/acme/other'
export const REPO_NEW = 'github.com/acme/newrepo'
export const API_DIR = '/work/api'
export const API_WT = '/work/api-wt'
export const NEW_DIR = '/work/newrepo'
export const SCRATCH_DIR = '/work/scratch'

export const RULE_API: ScopeRule = { kind: 'repo', identity: REPO_API }
export const RULE_OTHER: ScopeRule = { kind: 'repo', identity: REPO_OTHER }
export const RULE_SCRATCH: ScopeRule = { kind: 'repo', identity: `dir:${SCRATCH_DIR}/.git` }
export const RULE_GLOBAL: ScopeRule = { kind: 'repo', identity: 'github.com/acme/global' }

/** Every plaintext of the world (each ≥ 8 bytes and distinctive, so a leak check can search for it). */
export const VALUES = {
  api: {
    staging: { DB_URL: 'postgres://staging-db.example/api', API_KEY: 'sk_staging_api_key_0001', STRIPE_KEY: 'sk_test_stripe_0000001' },
    prod: { DB_URL: 'postgres://prod-db.example/api', API_KEY: 'sk_prod_api_key_00000001' },
    dev: { DB_URL: 'postgres://localhost/api_dev_db' },
  },
  other: { prod: { OTHER_TOKEN: 'other-prod-token-0001' } },
  scratch: { dev: { SCRATCH_KEY: 'scratch-dev-key-0001' } },
  global: { prod: { OPENAI_API_KEY: 'sk-proj-global-openai-0001' } },
} as const

/** Values written by tests (set/import), registered for the leak check. */
export const WRITTEN = { NEW_VALUE: 'brand-new-secret-value-0001', EDIT_VALUE: 'edited-secret-value-0002', IMPORT_VALUE: 'imported-secret-value-0003' }

/** Strings that must never appear in the agent log or the audit (tokens are added as they are issued). */
export const SENSITIVE = new Set<string>([PW, WRONG_PW, ...Object.values(WRITTEN)])
for (const project of Object.values(VALUES) as Record<string, Record<string, string>>[]) {
  for (const env of Object.values(project)) for (const v of Object.values(env)) SENSITIVE.add(v)
}
export function sensitive(s: string): string {
  SENSITIVE.add(s)
  return s
}

export const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64')
export const unb64 = (s: string): string => Buffer.from(s, 'base64').toString('utf8')

export interface World {
  /** The template vault file. */
  file: string
  ids: { api: string; other: string; scratch: string; global: string }
  /** `${project}/${env}/${name}` → entry id. */
  entryIds: Record<string, string>
}

/** Build the world's vault into `dir`/vault.json (format 2, SCRYPT_TEST), with the fake helper's software se key. */
export async function buildWorld(dir: string, opts: { se?: boolean } = {}): Promise<World> {
  const now = () => T0
  const { vault, key } = await Vault.create(Buffer.from(PW), { scrypt: SCRYPT_TEST, now })
  try {
    const api = vault.addProject('api', [RULE_API])
    vault.addEnvironment(api.id, { name: 'staging' })
    vault.addEnvironment(api.id, { name: 'dev' })
    vault.setDefault(api.id, 'staging')
    const other = vault.addProject('other', [RULE_OTHER])
    const scratch = vault.addProject('scratch', [RULE_SCRATCH])
    vault.addEnvironment(scratch.id, { name: 'dev' })
    const global = vault.addProject('global', [RULE_GLOBAL])
    const ids = { api: api.id, other: other.id, scratch: scratch.id, global: global.id }
    const entryIds: Record<string, string> = {}
    for (const [projectName, envs] of Object.entries(VALUES as Record<string, Record<string, Record<string, string>>>)) {
      const projectId = ids[projectName as keyof typeof ids]
      for (const [env, entries] of Object.entries(envs)) {
        for (const [name, value] of Object.entries(entries)) {
          const { entry } = vault.setEntry(projectId, env, name, Buffer.from(value), { replace: false })
          entryIds[`${projectName}/${env}/${name}`] = entry.id
        }
      }
    }
    if (opts.se !== false) {
      const kp = generateP256KeyPair()
      const blob = Buffer.concat([Buffer.from('FAKE1:', 'utf8'), kp.privateKey]).toString('base64')
      vault.addSecureEnclaveProtector(key, blob, kp.publicKey)
      zero(kp.privateKey)
    }
    const file = path.join(dir, 'vault.json')
    await vault.save(file, path.join(dir, 'backups'))
    return { file, ids, entryIds }
  } finally {
    zero(key)
    vault.lock()
  }
}

// ---------------------------------------------------------------------------
// Callers

export type CallerKind =
  | 'human' | 'worktree' | 'tmux' | 'claude' | 'claudeNpm' | 'marker' | 'window'
  | 'no_helper' | 'helper_failed' | 'pid_reused' | 'link_broken' | 'too_deep'

export const UNVERIFIED_KINDS: readonly UnverifiedReason[] = ['no_helper', 'helper_failed', 'pid_reused', 'link_broken', 'too_deep']

export const CALLER_PID: Record<CallerKind, number> = {
  human: PIDS.humanApi, worktree: PIDS.humanWorktree, tmux: PIDS.humanTmux, claude: PIDS.claudeNative,
  claudeNpm: PIDS.claudeNpm, marker: PIDS.markerOnly, window: PIDS.window,
  no_helper: PIDS.unverified.no_helper, helper_failed: PIDS.unverified.helper_failed, pid_reused: PIDS.unverified.pid_reused,
  link_broken: PIDS.unverified.link_broken, too_deep: PIDS.unverified.too_deep,
}

export const IDENTITY: Record<CallerKind, PeerIdentity> = {
  human: HUMAN_API, worktree: HUMAN_WORKTREE, tmux: HUMAN_TMUX, claude: CLAUDE_NATIVE, claudeNpm: CLAUDE_NPM,
  marker: MARKER_ONLY, window: WINDOW, no_helper: unverified('no_helper'), helper_failed: unverified('helper_failed'),
  pid_reused: unverified('pid_reused'), link_broken: unverified('link_broken'), too_deep: unverified('too_deep'),
}

/** The caller context each kind reports (self-reported; the agent trusts only the identity). */
export function callerFor(kind: CallerKind, over: Partial<CallerContext> = {}): CallerContext {
  const pid = CALLER_PID[kind]
  if (kind === 'window') {
    return { pid, cwd: '/', repo: null, command: [], tty: false, gui: true, client: 'window', ...over }
  }
  const cwd = kind === 'worktree' ? API_WT : API_DIR
  return {
    pid, cwd, repo: { identity: REPO_API, commonDir: `${API_DIR}/.git`, root: cwd }, command: ['npm', 'test'],
    tty: true, gui: true, client: 'cli', ...over,
  }
}

/** A caller of `kind` standing in a repository that has no associated project (unrelated repositories do not match). */
export function inNewRepo(kind: CallerKind, over: Partial<CallerContext> = {}): CallerContext {
  return callerFor(kind, { cwd: NEW_DIR, repo: { identity: REPO_NEW, commonDir: `${NEW_DIR}/.git`, root: NEW_DIR }, ...over })
}

/**
 * Display facts the matrix expects per caller (written by hand from fake-peer.ts and §8.3). `eligible`: verified, no
 * agent in the chain. `canGrant`: eligible and a session root to bind a grant to, whose own parent is not launchd (the
 * window host started by LaunchServices has no root: its parent is launchd). `inHumanSession`: its chain contains the person's zsh (5100), the
 * session makeRunGrant / makeWriteGrant approve from, so their grants can cover it.
 */
export const FACTS: Record<CallerKind, { verified: boolean; eligible: boolean; canGrant: boolean; inHumanSession: boolean; agent: string | null; tokenRoot: string | null }> = {
  human: { verified: true, eligible: true, canGrant: true, inHumanSession: true, agent: null, tokenRoot: 'zsh (5100)' },
  worktree: { verified: true, eligible: true, canGrant: true, inHumanSession: false, agent: null, tokenRoot: 'zsh (5200)' },
  tmux: { verified: true, eligible: true, canGrant: true, inHumanSession: false, agent: null, tokenRoot: 'zsh (5300)' },
  claude: { verified: true, eligible: false, canGrant: false, inHumanSession: false, agent: 'claude (4242)', tokenRoot: 'claude (4242)' },
  claudeNpm: { verified: true, eligible: false, canGrant: false, inHumanSession: false, agent: 'claude (4343)', tokenRoot: 'claude (4343)' },
  marker: { verified: true, eligible: false, canGrant: false, inHumanSession: false, agent: 'an AI agent (CURSOR_AGENT=1)', tokenRoot: null },
  window: { verified: true, eligible: true, canGrant: false, inHumanSession: false, agent: null, tokenRoot: null },
  no_helper: { verified: false, eligible: false, canGrant: false, inHumanSession: false, agent: null, tokenRoot: null },
  helper_failed: { verified: false, eligible: false, canGrant: false, inHumanSession: false, agent: null, tokenRoot: null },
  pid_reused: { verified: false, eligible: false, canGrant: false, inHumanSession: false, agent: null, tokenRoot: null },
  link_broken: { verified: false, eligible: false, canGrant: false, inHumanSession: false, agent: null, tokenRoot: null },
  too_deep: { verified: false, eligible: false, canGrant: false, inHumanSession: false, agent: null, tokenRoot: null },
}

export const WHY_UNVERIFIED: Record<UnverifiedReason, string> = {
  no_helper: 'the native helper is not available, so the calling process cannot be verified',
  helper_failed: 'the native helper could not read the calling process',
  pid_reused: 'the calling process changed while it was being read',
  link_broken: 'the calling process changed while it was being read',
  too_deep: 'the calling process is nested too deeply to verify',
}

// ---------------------------------------------------------------------------
// Homes and cores

export interface Harness {
  home: string
  core: AgentCore
  peer: FakePeerProvider
  exits: FakeExitWatcher
  audits: AuditEntry[]
  clock: { now: number }
  modeFile: string
  helperLog: string
  copies: { value: string; seconds: number }[]
}

export interface HarnessOptions {
  /** Use the fake helper (panels, watch). Default false: no helper, so every fresh approval is the passphrase. */
  helper?: boolean
  /** FAKE_HELPER_MODE at start (written to the mode file). */
  mode?: string
  extraEnv?: Record<string, string>
  agent?: Partial<AgentOptions>
  /** Use the helper's own exit watch (helperExitWatcher) instead of the fake exit watcher. */
  helperExits?: boolean
  /** Kept across tests (closed and checked by cleanupPersistent(), not cleanup()). */
  persistent?: boolean
}

const homes: string[] = []
const persistentHomes: string[] = []

/** A fresh home holding a copy of the world's vault. */
export async function homeWith(world: World | null, persistent = false): Promise<string> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  ;(persistent ? persistentHomes : homes).push(home)
  if (world !== null) await fs.copyFile(world.file, pathsFor(home).vault)
  return home
}

const cores: AgentCore[] = []
const persistentCores: AgentCore[] = []

export async function harness(world: World | null, opts: HarnessOptions = {}): Promise<Harness> {
  const home = await homeWith(world, opts.persistent === true)
  const peer = new FakePeerProvider({ identities: worldIdentities() as Map<number, PeerIdentity | null> })
  const exits = new FakeExitWatcher()
  const audits: AuditEntry[] = []
  const clock = { now: T0 }
  const modeFile = path.join(home, 'fake-mode')
  const helperLog = path.join(home, 'fake-helper.jsonl')
  await fs.writeFile(modeFile, opts.mode ?? 'approve')
  const copies: { value: string; seconds: number }[] = []
  const core = await createAgentCore({
    home,
    now: () => clock.now,
    idleMs: 60 * 60 * 1000,
    scrypt: SCRYPT_TEST,
    onAudit: e => audits.push(e),
    helper: opts.helper === true ? FAKE_HELPER : null,
    helperOptions: { extraEnv: { FAKE_HELPER_MODE_FILE: modeFile, FAKE_HELPER_LOG: helperLog, ...(opts.extraEnv ?? {}) } },
    peerIdentity: peer as unknown as AgentOptions['peerIdentity'],
    ...(opts.helperExits === true ? {} : { exitWatcher: exits }),
    copyToClipboard: async (value: Buffer, seconds: number) => { copies.push({ value: value.toString('utf8'), seconds }) },
    ...(opts.agent ?? {}),
  })
  ;(opts.persistent === true ? persistentCores : cores).push(core)
  return { home, core, peer, exits, audits, clock, modeFile, helperLog, copies }
}

/** Close every core and remove every home made since the last call, after checking them for leaks. */
export async function cleanup(): Promise<void> {
  const cs = cores.splice(0)
  for (const c of cs) await c.close()
  const hs = homes.splice(0)
  for (const h of hs) {
    await assertNoLeaks(h)
    await fs.rm(h, { recursive: true, force: true })
  }
}

/** The same for the cores and homes made with `persistent` (call it in afterAll). */
export async function cleanupPersistent(): Promise<void> {
  const cs = persistentCores.splice(0)
  for (const c of cs) await c.close()
  const hs = persistentHomes.splice(0)
  for (const h of hs) {
    await assertNoLeaks(h)
    await fs.rm(h, { recursive: true, force: true })
  }
}

/** No value, passphrase or token string (nor its base64) in the agent log, the audit or the fake helper's log. */
export async function assertNoLeaks(home: string): Promise<void> {
  const files = [pathsFor(home).agentLog, pathsFor(home).audit, path.join(home, 'fake-helper.jsonl')]
  for (const f of files) {
    let text: string
    try {
      text = await fs.readFile(f, 'utf8')
    } catch {
      continue
    }
    for (const s of SENSITIVE) {
      expect(text.includes(s), `${path.basename(f)} contains a secret string`).toBe(false)
      expect(text.includes(b64(s)), `${path.basename(f)} contains a secret string in base64`).toBe(false)
    }
  }
}

// ---------------------------------------------------------------------------
// Requests

type Authed = Exclude<Request, { type: 'status' | 'shutdown' | 'setup' }>
export type Fields<T extends Authed['type']> = Omit<Extract<Authed, { type: T }>, 'type' | 'v' | 'caller'>

export function rq<T extends Authed['type']>(type: T, fields: Fields<T>, caller: CallerContext): Extract<Authed, { type: T }> {
  return { type, v: V, caller, ...fields } as Extract<Authed, { type: T }>
}

export function expectType<T extends Response['type']>(r: Response, type: T): Extract<Response, { type: T }> {
  expect(r.type, `expected ${type}, got ${JSON.stringify(r).slice(0, 400)}`).toBe(type)
  return r as Extract<Response, { type: T }>
}

export function expectError(r: Response, code: string, message?: string | RegExp): Extract<Response, { type: 'error' }> {
  const e = expectType(r, 'error')
  expect(e.code, e.message).toBe(code)
  if (typeof message === 'string') expect(e.message).toBe(message)
  else if (message instanceof RegExp) expect(e.message).toMatch(message)
  return e
}

export const human = (over: Partial<CallerContext> = {}) => callerFor('human', over)

/**
 * A run grant for api [staging] made by the person in api (passphrase + 60 minutes), bound to their zsh (5100); `only` →
 * a name-scoped one.
 */
export async function makeRunGrant(core: AgentCore, only?: string[]): Promise<void> {
  const r = await core.handle(rq('run', { auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 }, ...(only ? { only } : {}) }, human()))
  const run = expectType(r, 'run')
  expect(run.grant?.kind).toBe('run')
}

/** A write grant for api [staging] made by the person in api (update_entry, passphrase + 60 minutes), bound to zsh (5100). */
export async function makeWriteGrant(core: AgentCore): Promise<void> {
  const r = await core.handle(rq('update_entry', { name: 'DB_URL', env: 'staging', notes: 'grant setup', auth: { passphrase: PW }, grant: { type: 'minutes', minutes: 60 } }, human()))
  const out = expectType(r, 'project')
  expect(out.grant?.kind).toBe('write')
}

/** A token for api [staging] issued through the fake helper's token panel to `kind`'s session (mode `token`). */
export async function makeToken(h: Harness, kind: CallerKind, opts: { names?: string[]; minutes?: number | 'session'; env?: string } = {}): Promise<string> {
  await fs.writeFile(h.modeFile, 'token')
  const duration = opts.minutes === 'session' ? { type: 'session' as const } : { type: 'minutes' as const, minutes: opts.minutes ?? 60 }
  const r = await h.core.handle(rq('token_request', {
    env: opts.env ?? 'staging', names: opts.names ?? ['DB_URL', 'API_KEY'], duration,
    ...(kind === 'window' ? { project: { name: 'api' } } : {}),
  }, callerFor(kind, { command: [] })))
  const t = expectType(r, 'token')
  return sensitive(t.token)
}
