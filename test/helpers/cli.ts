/**
 * In-process CLI harness for test/cli-a.test.ts and test/cli-b.test.ts: `run(argv)` of src/cli/main.ts with every
 * outside effect replaced (CliDeps), the real cli/unlock.ts send() over a fake AgentClient that answers from a
 * script, stdout/stderr captured, and a small v2 world (projects api, global (any) and web) whose `list` responses
 * are computed with core's own resolvedView/projectSummary rules for the caller's directory.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CliDeps } from '../../src/cli/main.js'
import { run } from '../../src/cli/main.js'
import type { CliContext } from '../../src/cli/context.js'
import type { AgentClient, ClientOptions } from '../../src/agent/client.js'
import type { EntrySummary, ProjectSummary, Request, Response, StatusResponse } from '../../src/protocol.js'
import { PROTOCOL_VERSION } from '../../src/protocol.js'
import { resolvedView } from '../../src/projects.js'
import { effectiveDefaultEnvironment } from '../../src/resolve.js'
import { matchesScope } from '../../src/scopes.js'
import type { CallerContext, Environment, RepoIdentity, ScopeRule, WindowLaunch } from '../../src/types.js'
import { DEFAULT_SETTINGS, SecretsError } from '../../src/types.js'

// ---------------------------------------------------------------------------
// output capture

let outChunks: string[] = []
let errChunks: string[] = []
let origOut: typeof process.stdout.write | null = null
let origErr: typeof process.stderr.write | null = null

// eslint-disable-next-line no-control-regex
export const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '')

export function startCapture(): void {
  outChunks = []
  errChunks = []
  origOut = process.stdout.write
  origErr = process.stderr.write
  const grab = (into: string[]) => ((chunk: unknown, ...rest: unknown[]) => {
    into.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk instanceof Uint8Array ? Buffer.from(chunk).toString('utf8') : String(chunk))
    const cb = rest.find(x => typeof x === 'function') as (() => void) | undefined
    if (cb) cb()
    return true
  }) as typeof process.stdout.write
  process.stdout.write = grab(outChunks)
  process.stderr.write = grab(errChunks)
}

export function stopCapture(): void {
  if (origOut !== null) process.stdout.write = origOut
  if (origErr !== null) process.stderr.write = origErr
  origOut = null
  origErr = null
}

export const stdout = (): string => strip(outChunks.join(''))
export const stderr = (): string => strip(errChunks.join(''))
export function resetOutput(): void {
  outChunks.length = 0
  errChunks.length = 0
}

/** Exactly what ui.error prints without colours. */
export function errorText(message: string, hints: string[] = []): string {
  const [first, ...rest] = message.split('\n')
  let s = `error: ${first ?? ''}\n`
  for (const line of rest) s += `  ${line}\n`
  const parts = hints.map(h => {
    const i = h.indexOf('  # ')
    return i < 0 ? { cmd: h, note: null } : { cmd: h.slice(0, i), note: h.slice(i + 4) }
  })
  const width = Math.max(0, ...parts.map(p => p.cmd.length))
  for (const p of parts) s += '  ' + p.cmd + (p.note ? ' '.repeat(width - p.cmd.length + 3) + '# ' + p.note : '') + '\n'
  return s
}

// ---------------------------------------------------------------------------
// the world

export const HOME = os.homedir()
export const REPO_API: RepoIdentity = { identity: 'github.com/acme/api', commonDir: '/work/api/.git', root: '/work/api' }
export const REPO_WEB: RepoIdentity = { identity: 'github.com/acme/web', commonDir: '/work/web/.git', root: '/work/web' }
export const REPO_NEW: RepoIdentity = { identity: 'github.com/acme/new', commonDir: '/work/new/.git', root: '/work/new' }

export function callerAt(cwd: string, repo: RepoIdentity | null, over: Partial<CallerContext> = {}): CallerContext {
  return { pid: 4242, cwd, repo, command: [], tty: true, gui: true, client: 'cli', ...over }
}
export const IN_API = callerAt('/work/api', REPO_API)
export const IN_WEB = callerAt('/work/web', REPO_WEB)
export const IN_NEW = callerAt('/work/new', REPO_NEW)
export const OUTSIDE = callerAt('/work/scratch', null)

const T = '2026-11-08T09:00:00.000Z'

export function entry(env: string, name: string, over: Partial<EntrySummary> = {}): EntrySummary {
  return { id: `e-${env}-${name}`, env, name, kind: 'value', created_at: T, updated_at: T, masking: 'masked', ...over }
}

export interface ProjectSpec {
  id: string
  name: string
  scopes: ScopeRule[]
  environments: Environment[]
  default_env: string | null
  entries: EntrySummary[]
}

export const API: ProjectSpec = {
  id: 'p-api', name: 'api', scopes: [{ kind: 'repo', identity: REPO_API.identity }],
  environments: [{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }], default_env: 'staging',
  entries: [
    entry('prod', 'DB_URL'),
    entry('staging', 'DB_URL'),
    entry('staging', 'PIN', { masking: 'too_short' }),
    entry('staging', 'SA_KEY', { notes: 'the service account of the staging cluster, rotated monthly' }),
    entry('staging', 'STRIPE_KEY'),
  ],
}
export const GLOBAL: ProjectSpec = {
  id: 'p-global', name: 'global', scopes: [{ kind: 'repo', identity: 'github.com/acme/global' }],
  environments: [{ name: 'prod' }, { name: 'staging' }], default_env: null,
  entries: [entry('prod', 'OPENAI_API_KEY'), entry('staging', 'OPENAI_API_KEY')],
}
export const WEB: ProjectSpec = {
  id: 'p-web', name: 'web', scopes: [{ kind: 'repo', identity: REPO_WEB.identity }],
  environments: [{ name: 'prod' }], default_env: null, entries: [],
}

export function summary(p: ProjectSpec, caller: CallerContext): ProjectSummary {
  const ctx = { cwd: caller.cwd, repo: caller.repo }
  return {
    ...structuredClone(p),
    default_env: effectiveDefaultEnvironment(p),
    created_at: T,
    matchesCaller: p.scopes.some(r => matchesScope(r, ctx)),
  }
}

/** The `list` response for `caller` over `projects` (sorted by name, as the agent sends them). */
export function listFor(caller: CallerContext, projects: ProjectSpec[] = [API, GLOBAL, WEB]): Extract<Response, { type: 'list' }> {
  const sorted = [...projects].sort((a, b) => (a.name < b.name ? -1 : 1))
  return {
    type: 'list',
    projects: sorted.map(p => summary(p, caller)),
    resolved: resolvedView(sorted, { cwd: caller.cwd, repo: caller.repo }),
  }
}

/** A `project` response for a project spec. */
export function projectResponse(p: ProjectSpec, caller: CallerContext, over: Partial<Extract<Response, { type: 'project' }>> = {}): Extract<Response, { type: 'project' }> {
  return { type: 'project', project: summary(p, caller), ...over }
}

export const STATUS: StatusResponse = {
  type: 'status', version: PROTOCOL_VERSION, vaultExists: true, vaultFormat: 2, unlocked: false, grants: [], tokens: [], pid: 777,
  settings: structuredClone(DEFAULT_SETTINGS), protectors: ['passphrase'], helper: null, watch: 'unavailable',
  startedFrom: 'gui', peerIdentity: 'none', peerWhy: 'the native helper is disabled (LOCKET_HELPER=none)',
}

// ---------------------------------------------------------------------------
// the fake

export interface FakeOptions {
  caller?: CallerContext
  /** Answers every request but `list` (default: listFor(caller)); throw for unexpected ones. */
  respond?: (req: Request) => Response
  list?: Extract<Response, { type: 'list' }> | Response
  /** /dev/tty can be opened. Default true. */
  tty?: boolean
  stdinTty?: boolean
  stdoutTty?: boolean
  gui?: boolean
  stdin?: string
  secret?: string
  /** Answers to confirm(), in order (default: true for each). */
  confirms?: boolean[]
  childCode?: number
  status?: StatusResponse
  window?: ReturnType<CliDeps['windowAvailable']>
  launch?: (l: WindowLaunch) => Promise<'opened' | 'focused'>
  now?: number
  /** Agent status for agent status / doctor (null: not running). */
  running?: StatusResponse | null
  /** An agent this build cannot authenticate answers on the socket. */
  unauthenticated?: boolean
  vaultFile?: { format: 2; file: Awaited<ReturnType<CliDeps['readVaultFile']>> } | null
}

export interface Fake {
  deps: Partial<CliDeps>
  home: string
  requests: Request[]
  prompts: string[]
  confirmLabels: string[]
  spawned: { command: string[]; injected: { name: string; value: string }[]; opts: Record<string, unknown> }[]
  passed: { command: string[]; env: string; ignored: boolean }[]
  copied: { value: string; seconds: number }[]
  launched: WindowLaunch[]
  connects: ClientOptions[]
  /** Homes whose unauthenticated agent was asked to exit. */
  unauthenticatedStops: string[]
  run: (argv: string[], over?: Partial<CliDeps>) => Promise<number>
}

let homes: string[] = []

/** Remove the temporary homes created by fake(). */
export function cleanupHomes(): void {
  for (const h of homes) fs.rmSync(h, { recursive: true, force: true })
  homes = []
}

export function fake(o: FakeOptions = {}): Fake {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-cli-'))
  homes.push(home)
  const caller = o.caller ?? IN_API
  const requests: Request[] = []
  const prompts: string[] = []
  const confirmLabels: string[] = []
  const spawned: Fake['spawned'] = []
  const passed: Fake['passed'] = []
  const copied: Fake['copied'] = []
  const launched: WindowLaunch[] = []
  const connects: ClientOptions[] = []
  const unauthenticatedStops: string[] = []
  const answers = [...(o.confirms ?? [])]
  const respond = (req: Request): Response => {
    if (req.type === 'list') return o.list ?? listFor(caller)
    if (o.respond) return o.respond(req)
    throw new Error(`unexpected request ${req.type}`)
  }
  const client = {
    home,
    async request(req: Request): Promise<Response> {
      requests.push(structuredClone(req))
      return respond(req)
    },
  } as unknown as AgentClient
  const status = o.status ?? STATUS
  const ctx: CliContext = { home, caller, client, status: async () => status }
  const deps: Partial<CliDeps> = {
    cliContext: async command => ({ ...ctx, caller: { ...caller, command: command ?? [] } }),
    readSecret: async label => {
      prompts.push(strip(label))
      return Buffer.from(o.secret ?? 'hunter2hunter2')
    },
    confirm: async (label, dflt) => {
      confirmLabels.push(`${strip(label)} ${dflt === true ? '[Y/n]' : '[y/N]'}`)
      return answers.length > 0 ? answers.shift() as boolean : true
    },
    readStdin: async () => Buffer.from(o.stdin ?? 'from-stdin'),
    hasTty: () => o.tty ?? true,
    stdinIsTty: () => o.stdinTty ?? false,
    stdoutIsTty: () => o.stdoutTty ?? false,
    copyToClipboard: async (value, seconds) => { copied.push({ value: value.toString('utf8'), seconds }) },
    runWithSecrets: async (command, injected, opts) => {
      spawned.push({ command, injected: injected.map(i => ({ name: i.name, value: i.value.toString('utf8') })), opts: opts as unknown as Record<string, unknown> })
      return o.childCode ?? 0
    },
    passThrough: async (command, env, ignored) => { passed.push({ command, env, ignored }); return o.childCode ?? 0 },
    now: () => o.now ?? Date.now(),
    home: () => home,
    gui: () => o.gui ?? caller.gui,
    agentPresence: async () => o.unauthenticated === true ? 'unauthenticated' : o.running !== undefined && o.running !== null ? 'running' : 'none',
    stopUnauthenticated: async stopped => { unauthenticatedStops.push(stopped) },
    connect: async opts => {
      connects.push(opts)
      const running = o.running ?? status
      return {
        home,
        async request(req: Request): Promise<Response> {
          requests.push(structuredClone(req))
          if (req.type === 'status') return running
          if (req.type === 'shutdown') return { type: 'ok' }
          throw new Error(`unexpected request ${req.type}`)
        },
      } as unknown as AgentClient
    },
    locateHelper: () => ({ helper: null, disabled: true }),
    windowAvailable: () => o.window ?? { ok: false, why: 'the window is not built in this version' },
    launchWindow: async l => { launched.push(structuredClone(l)); return o.launch ? o.launch(l) : 'opened' },
    agentCommand: () => ['/usr/local/bin/node', '/opt/locket/dist/agent/main.js'],
    readVaultFile: async () => {
      if (o.vaultFile === undefined || o.vaultFile === null) throw new SecretsError('no_vault', 'no vault')
      return o.vaultFile.file
    },
  }
  return {
    deps, home, requests, prompts, confirmLabels, spawned, passed, copied, launched, connects, unauthenticatedStops,
    run: (argv, over = {}) => run(argv, { ...deps, ...over }),
  }
}
