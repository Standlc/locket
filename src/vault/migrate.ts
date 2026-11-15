/**
 * Migration from vault format 1 (0.3) to format 2 (ARCHITECTURE §4). Owner: core. Pure apart from randomness: no
 * clock (`now` is a parameter) and no filesystem (the agent writes the format-1 backup and the new file).
 *
 * planMigration reads metadata only and never a value; the plan it returns is deterministic for a given file and
 * options (independent of record order), and its digest is what `migrate` (apply) must send back. applyMigration
 * verifies the 0.3 MAC, recomputes the plan, checks the digest, then re-encrypts every value for its new entry. The
 * property both keep: every v1 (record, value key) pair ends in at least one entry with the same plaintext.
 */
import type {
  Entry, Environment, EnvironmentV1, MigrationEntry, MigrationNote, MigrationPlan, MigrationProject, MigrationVia,
  Project, ScopeRule, SecretRecordV1, VaultFile, VaultFileV1,
} from '../types.js'
import { DEFAULT_SETTINGS, SecretsError, TOKEN_ENV, V1_ALL_ENV, NAME_RE, RESERVED_NAME_PREFIX } from '../types.js'
import {
  IDENTITY_AAD, IDENTITY_AAD_V2, canonicalJson, computeMac, decryptValue, deriveSubkeys, encryptWithAad, entryAad, randomId,
  sha256Hex, verifyMac, zero,
} from '../crypto/index.js'
import { formatScopeRule, scopeRuleEquals } from '../scopes.js'
import { compareProjectNames, firstFreeSuffix, globLiteralDir, nameCandidates } from '../projects.js'
import { isValidEnvName } from '../resolve.js'
import { vaultFileProblem } from './index.js'

export interface PlanOptions { copyCatchAll: boolean; repoAt: ReadonlyMap<string, string | null> }

/** The environment that keeps `all` values no environment used (§4.1 M4); `v1-all-2`, … when the name is taken. */
const SHADOW_ENV = 'v1-all'
/** The catch-all project's name: the `any` group's only candidate (nameCandidates({kind: 'any'})). */
const CATCH_ALL_NAME = 'global'

interface Group {
  key: string
  rule: ScopeRule
  /** v1 file order. */
  records: SecretRecordV1[]
}

interface Candidate {
  env: string
  name: string
  record: SecretRecordV1
  envKey: string
  via: MigrationVia
}

interface Draft {
  group: Group
  name: string
  environments: Environment[]
  default_env: string | null
  catchAll: boolean
  entries: MigrationEntry[]
}

function has(values: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(values, key)
}

function cmp(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

function distinctRules(rules: ScopeRule[]): ScopeRule[] {
  const out: ScopeRule[] = []
  for (const r of rules) if (!out.some(o => scopeRuleEquals(o, r))) out.push(r)
  return out
}

function copyRule(r: ScopeRule): ScopeRule {
  switch (r.kind) {
    case 'path': return { kind: 'path', dir: r.dir }
    case 'glob': return { kind: 'glob', pattern: r.pattern }
    case 'repo': return { kind: 'repo', identity: r.identity }
    case 'any': return { kind: 'any' }
  }
}

/** A v1 environment as a v2 one: `protected` dropped; an inject_as v2 refuses (TOKEN_ENV, the reserved prefix) dropped. */
function environmentOf(e: EnvironmentV1 | Environment): Environment {
  const out: Environment = { name: e.name }
  const injectAs = e.inject_as
  if (injectAs !== undefined && NAME_RE.test(injectAs) && !injectAs.startsWith(RESERVED_NAME_PREFIX) && injectAs !== TOKEN_ENV) {
    out.inject_as = injectAs
  }
  return out
}

/** The directory M8 maps to a repository: a `path:` rule's dir, an absolute glob's leading wildcard-free directory. */
function ruleDir(rule: ScopeRule): string | null {
  if (rule.kind === 'path') return rule.dir
  if (rule.kind === 'glob') {
    const dir = globLiteralDir(rule.pattern)
    return dir !== null && dir.startsWith('/') ? dir : null
  }
  return null
}

/** M1: records with values, grouped by each distinct rule of their scopes (keyed by formatScopeRule). */
function groupsOf(v1: VaultFileV1): Map<string, Group> {
  const groups = new Map<string, Group>()
  for (const record of v1.secrets) {
    if (Object.keys(record.values).length === 0) continue
    for (const rule of distinctRules(record.scopes)) {
      const key = formatScopeRule(rule)
      const g = groups.get(key)
      if (g === undefined) groups.set(key, { key, rule, records: [record] })
      else g.records.push(record)
    }
  }
  return groups
}

/**
 * The directories whose repository the plan needs (§4.1 M8): every `path:` rule's directory and every absolute
 * `glob:` rule's leading wildcard-free directory among the rules that become projects. Sorted, distinct. The agent
 * maps each with detectRepo into `repoAt`.
 */
export function migrationDirs(v1: VaultFileV1): string[] {
  const dirs = new Set<string>()
  for (const g of groupsOf(v1).values()) {
    const dir = ruleDir(g.rule)
    if (dir !== null) dirs.add(dir)
  }
  return [...dirs].sort(cmp)
}

/**
 * M2: every group starts at its first candidate; while two or more groups hold the same name (case-insensitive),
 * each of them moves to its next candidate; a group out of candidates takes its last candidate plus `-2`, `-3`, …
 * (the lowest free one, groups in key order). The `any` group is `global` from the start and never moves, so the
 * catch-all is always `global` (a group whose candidates collide with it moves on instead).
 */
function nameGroups(groups: Map<string, Group>): Map<string, string> {
  const keys = [...groups.keys()].sort(cmp)
  const candidates = new Map(keys.map(k => [k, nameCandidates(groups.get(k)!.rule)]))
  const index = new Map(keys.map(k => [k, 0]))
  const fixed = new Map<string, string>()
  for (const k of keys) if (groups.get(k)!.rule.kind === 'any') fixed.set(k, CATCH_ALL_NAME)
  const current = (k: string): string => fixed.get(k) ?? candidates.get(k)![index.get(k)!]!
  for (;;) {
    const holders = new Map<string, string[]>()
    for (const k of keys) {
      const lower = current(k).toLowerCase()
      holders.set(lower, [...(holders.get(lower) ?? []), k])
    }
    const colliding = keys.filter(k => !fixed.has(k) && holders.get(current(k).toLowerCase())!.length > 1)
    if (colliding.length === 0) break
    const exhausted: string[] = []
    for (const k of colliding) {
      const i = index.get(k)!
      if (i < candidates.get(k)!.length - 1) index.set(k, i + 1)
      else exhausted.push(k)
    }
    for (const k of exhausted) {
      const list = candidates.get(k)!
      fixed.set(k, firstFreeSuffix(list[list.length - 1]!, keys.filter(o => o !== k).map(current)))
    }
  }
  return new Map(keys.map(k => [k, current(k)]))
}

/** M5 order: own before all/shadowed_all, then fewer scope rules, then older created_at, then record id. */
function candidateOrder(a: Candidate, b: Candidate): number {
  const viaRank = (c: Candidate): number => (c.via === 'own' ? 0 : 1)
  return viaRank(a) - viaRank(b)
    || distinctRules(a.record.scopes).length - distinctRules(b.record.scopes).length
    || cmp(a.record.created_at, b.record.created_at)
    || cmp(a.record.id, b.record.id)
}

/** The fields of each note kind in their declared order (types.ts MigrationNote): M9 sorts by kind, then these. */
const NOTE_FIELDS: { [K in MigrationNote['kind']]: string[] } = {
  multi_scope: ['recordId', 'name', 'projects'],
  renamed: ['project', 'env', 'from', 'to'],
  shadowed_all: ['project', 'name'],
  default_dropped: ['scope', 'env'],
  protected_dropped: ['envs'],
  catch_all_not_merged: ['project', 'catchAll', 'names'],
  nested_project: ['inner', 'outer'],
  path_shadows_repos: ['project', 'dir'],
  no_values: ['recordId', 'name'],
  empty_vault: [],
}

function noteOrder(a: MigrationNote, b: MigrationNote): number {
  if (a.kind !== b.kind) return cmp(a.kind, b.kind)
  for (const field of NOTE_FIELDS[a.kind]) {
    const x = (a as unknown as Record<string, unknown>)[field]
    const y = (b as unknown as Record<string, unknown>)[field]
    const c = typeof x === 'string' && typeof y === 'string' ? cmp(x, y) : cmp(canonicalJson(x), canonicalJson(y))
    if (c !== 0) return c
  }
  return 0
}

/**
 * The plan (ARCHITECTURE §4.1, M1-M9), from metadata only. Deterministic: projects sorted by name, entries by
 * environment (project order) then name, notes by kind then fields; `digest` = hex SHA-256 of canonicalJson of the
 * plan without it. Throws `io` only for a value stored under a key that is neither `all` nor a usable environment name
 * (0.3 never writes one), rather than dropping it.
 */
export function planMigration(v1: VaultFileV1, opts: PlanOptions): MigrationPlan {
  const notes: MigrationNote[] = []
  const v1EnvNames = v1.environments.map(e => e.name)

  // M1: groups; records without values.
  for (const record of v1.secrets) {
    if (Object.keys(record.values).length === 0) notes.push({ kind: 'no_values', recordId: record.id, name: record.name })
  }
  const groups = groupsOf(v1)
  // M2: names.
  const names = nameGroups(groups)

  // M3, M4, M5, M6 per project.
  const drafts: Draft[] = []
  const usedDefaults = new Set<number>()
  for (const group of [...groups.values()].sort((a, b) => cmp(a.key, b.key))) {
    const name = names.get(group.key)!
    // M6: the first v1 default for this rule that names an existing v1 environment.
    const defaultIndex = v1.defaults.findIndex(d => scopeRuleEquals(d.scope, group.rule) && v1EnvNames.includes(d.env))
    const defaultEnv = defaultIndex >= 0 ? v1.defaults[defaultIndex]!.env : null
    if (defaultIndex >= 0) usedDefaults.add(defaultIndex)

    // M3: environments in v1 file order, plus value keys that name no v1 environment (0.3 never leaves one).
    let anyAll = false
    const keys = new Set<string>()
    for (const r of group.records) {
      for (const k of Object.keys(r.values)) {
        if (k === V1_ALL_ENV) anyAll = true
        else keys.add(k)
      }
    }
    const environments: Environment[] = v1.environments
      .filter(e => anyAll || keys.has(e.name) || e.name === defaultEnv)
      .map(environmentOf)
    for (const k of [...keys].filter(k => !v1EnvNames.includes(k)).sort(cmp)) {
      if (!isValidEnvName(k)) {
        throw new SecretsError('io', `the 0.3 vault has values under ${JSON.stringify(k)}, which is not an environment; it cannot be migrated`)
      }
      environments.push({ name: k })
    }

    // M4: candidates per (environment, name), over the M3 environments only: the environment that keeps unused `all`
    // values is filled by them alone (another record's `all` never lands there), so the plan does not depend on record
    // order.
    const candidates: Candidate[] = []
    const m3Environments = [...environments]
    let shadowEnv: string | null = null
    for (const record of group.records) {
      let allUsed = false
      for (const env of m3Environments) {
        if (has(record.values, env.name)) {
          candidates.push({ env: env.name, name: record.name, record, envKey: env.name, via: 'own' })
        } else if (has(record.values, V1_ALL_ENV)) {
          candidates.push({ env: env.name, name: record.name, record, envKey: V1_ALL_ENV, via: 'all' })
          allUsed = true
        }
      }
      if (has(record.values, V1_ALL_ENV) && !allUsed) {
        if (shadowEnv === null) {
          const taken = environments.map(e => e.name)
          shadowEnv = SHADOW_ENV
          for (let k = 2; taken.includes(shadowEnv); k++) shadowEnv = `${SHADOW_ENV}-${k}`
          environments.push({ name: shadowEnv })
        }
        candidates.push({ env: shadowEnv, name: record.name, record, envKey: V1_ALL_ENV, via: 'shadowed_all' })
        notes.push({ kind: 'shadowed_all', project: name, name: record.name })
      }
    }

    // M5: collisions on (environment, name).
    const entries: MigrationEntry[] = []
    for (const env of environments) {
      const inEnv = candidates.filter(c => c.env === env.name)
      const byName = new Map<string, Candidate[]>()
      for (const c of inEnv) byName.set(c.name, [...(byName.get(c.name) ?? []), c])
      const taken = new Set(byName.keys())
      for (const entryName of [...byName.keys()].sort(cmp)) {
        const [keep, ...others] = byName.get(entryName)!.sort(candidateOrder)
        entries.push(entryOf(keep!, keep!.name))
        for (const c of others) {
          let k = 2
          while (taken.has(`${entryName}_${k}`)) k++
          const to = `${entryName}_${k}`
          taken.add(to)
          entries.push({ ...entryOf(c, to), renamedFrom: entryName })
          notes.push({ kind: 'renamed', project: name, env: env.name, from: entryName, to })
        }
      }
    }

    drafts.push({ group, name, environments, default_env: defaultEnv, catchAll: group.rule.kind === 'any', entries })
  }

  // M6: defaults that became no project's default.
  v1.defaults.forEach((d, i) => {
    if (!usedDefaults.has(i)) notes.push({ kind: 'default_dropped', scope: copyRule(d.scope), env: d.env })
  })

  // M1: multi-scope records.
  for (const record of v1.secrets) {
    if (Object.keys(record.values).length === 0) continue
    const rules = distinctRules(record.scopes)
    if (rules.length < 2) continue
    const projects = rules.map(r => names.get(formatScopeRule(r))!).sort(compareProjectNames)
    notes.push({ kind: 'multi_scope', recordId: record.id, name: record.name, projects })
  }

  // M7: the catch-all.
  const global = drafts.find(d => d.catchAll)
  if (global !== undefined) {
    for (const q of drafts) {
      if (q === global) continue
      const missing: MigrationEntry[] = []
      for (const env of global.environments) {
        for (const g of global.entries.filter(e => e.env === env.name).sort((a, b) => cmp(a.name, b.name))) {
          if (!q.entries.some(e => e.env === g.env && e.name === g.name)) missing.push(g)
        }
      }
      if (missing.length === 0) continue
      if (opts.copyCatchAll) {
        for (const g of missing) {
          if (!q.environments.some(e => e.name === g.env)) {
            q.environments.push(environmentOf(global.environments.find(e => e.name === g.env)!))
          }
          const copy: MigrationEntry = { env: g.env, name: g.name, kind: g.kind, source: { ...g.source }, via: 'catch_all_copy' }
          if (g.renamedFrom !== undefined) copy.renamedFrom = g.renamedFrom
          q.entries.push(copy)
        }
      } else {
        notes.push({
          kind: 'catch_all_not_merged', project: q.name, catchAll: global.name,
          names: [...new Set(missing.map(m => m.name))].sort(cmp),
        })
      }
    }
  }

  // M8: nested projects and path rules over repositories.
  for (const d of drafts) {
    const dir = ruleDir(d.group.rule)
    if (dir === null || !opts.repoAt.has(dir)) continue
    const identity = opts.repoAt.get(dir)
    if (identity === null || identity === undefined) {
      notes.push({ kind: 'path_shadows_repos', project: d.name, dir })
      continue
    }
    const outer = drafts.find(o => o.group.rule.kind === 'repo' && o.group.rule.identity === identity)
    if (outer !== undefined) notes.push({ kind: 'nested_project', inner: d.name, outer: outer.name })
  }

  // M3: protected flags.
  const protectedEnvs = v1.environments.filter(e => e.protected).map(e => e.name)
  if (protectedEnvs.length > 0 && drafts.length > 0) notes.push({ kind: 'protected_dropped', envs: protectedEnvs })
  if (v1.secrets.length === 0) notes.push({ kind: 'empty_vault' })

  // M9: output.
  const projects: MigrationProject[] = drafts
    .map(d => {
      const order = new Map(d.environments.map((e, i) => [e.name, i]))
      const entries = [...d.entries].sort((a, b) => order.get(a.env)! - order.get(b.env)! || cmp(a.name, b.name))
      return {
        name: d.name,
        scopes: [copyRule(d.group.rule)],
        environments: d.environments,
        default_env: d.default_env,
        catchAll: d.catchAll,
        entries,
      }
    })
    .sort((a, b) => compareProjectNames(a.name, b.name))
  notes.sort(noteOrder)
  const counts = {
    records: v1.secrets.length,
    values: v1.secrets.reduce((n, r) => n + Object.keys(r.values).length, 0),
    projects: projects.length,
    entries: projects.reduce((n, p) => n + p.entries.length, 0),
  }
  const body = { projects, notes, counts }
  return { ...body, digest: sha256Hex(canonicalJson(body)) }
}

function entryOf(c: Candidate, name: string): MigrationEntry {
  return {
    env: c.env,
    name,
    kind: 'value',
    source: { recordId: c.record.id, recordName: c.record.name, envKey: c.envKey },
    via: c.via,
  }
}

/**
 * The format-2 file for `v1` (ARCHITECTURE §4.2), all or nothing, memory only. Verifies the v1 MAC with `vaultKey`
 * (else `tampered`), recomputes the plan and requires its digest to equal `opts.digest` (else `invalid_request` "the
 * vault changed since the plan was shown; run secrets migrate again"); then every planned project gets a random id and
 * `created_at` = now, every planned entry a random id, its v1 value decrypted (v1 AAD) and re-encrypted under its
 * entry AAD (fresh nonce, the v1 `updated_at` kept), `created_at` and notes from the record. Retired file secrets
 * become ordinary values without changing their bytes; the identity key is
 * re-encrypted under IDENTITY_AAD_V2. The file keeps the id, created_at and protectors, has revision + 1, the v1
 * settings plus the new fields of DEFAULT_SETTINGS, and a MAC. Every plaintext is zeroed.
 */
export function applyMigration(v1: VaultFileV1, vaultKey: Buffer, opts: PlanOptions & { digest: string; now: number }): VaultFile {
  const sub = deriveSubkeys(vaultKey, v1.id)
  try {
    if (!verifyMac(sub.mac, v1)) {
      throw new SecretsError('tampered', 'vault integrity check failed: the vault file was modified outside of secrets, or the key is wrong')
    }
    const plan = planMigration(v1, opts)
    if (plan.digest !== opts.digest) {
      throw new SecretsError('invalid_request', 'the vault changed since the plan was shown; run secrets migrate again')
    }
    const records = new Map(v1.secrets.map(r => [r.id, r]))
    const createdAt = new Date(opts.now).toISOString()
    const projects: Project[] = plan.projects.map(mp => {
      const projectId = randomId()
      const entries = mp.entries.map((me): Entry => {
        const record = records.get(me.source.recordId)
        const old = record !== undefined && has(record.values, me.source.envKey) ? record.values[me.source.envKey] : undefined
        if (record === undefined || old === undefined) {
          throw new SecretsError('internal', `the migration plan names a value the vault does not have (${me.source.recordName})`)
        }
        const entryId = randomId()
        const plaintext = decryptValue(sub.enc, old, { secretId: record.id, env: me.source.envKey })
        let value: Entry['value']
        try {
          value = { ...encryptWithAad(sub.enc, plaintext, entryAad({ projectId, env: me.env, entryId }), opts.now), updated_at: old.updated_at }
        } finally {
          zero(plaintext)
        }
        const entry: Entry = { id: entryId, env: me.env, name: me.name, kind: 'value', value, created_at: record.created_at }
        if (record.notes !== undefined) entry.notes = record.notes
        return entry
      })
      const project: Project = {
        id: projectId,
        name: mp.name,
        scopes: mp.scopes.map(copyRule),
        environments: mp.environments.map(e => ({ ...e })),
        entries,
        created_at: createdAt,
      }
      if (mp.default_env !== null) project.default_env = mp.default_env
      return project
    })

    const identityKey = decryptValue(sub.enc, v1.identity.private_key, IDENTITY_AAD)
    let privateKey: VaultFile['identity']['private_key']
    try {
      privateKey = {
        ...encryptWithAad(sub.enc, identityKey, Buffer.from(IDENTITY_AAD_V2, 'utf8'), opts.now),
        updated_at: v1.identity.private_key.updated_at,
      }
    } finally {
      zero(identityKey)
    }

    const body: Omit<VaultFile, 'mac'> = {
      format: 2,
      id: v1.id,
      created_at: v1.created_at,
      revision: v1.revision + 1,
      protectors: structuredClone(v1.protectors),
      identity: { public_key: v1.identity.public_key, private_key: privateKey },
      projects,
      settings: {
        ...DEFAULT_SETTINGS,
        lock_on_sleep: v1.settings.lock_on_sleep,
        agent_idle_minutes: v1.settings.agent_idle_minutes,
        clipboard_clear_seconds: v1.settings.clipboard_clear_seconds,
        agent_executables: [...DEFAULT_SETTINGS.agent_executables],
        agent_env_markers: [...DEFAULT_SETTINGS.agent_env_markers],
      },
    }
    const file: VaultFile = { ...body, mac: computeMac(sub.mac, body) }
    const problem = vaultFileProblem(file)
    if (problem !== null) throw new SecretsError('internal', `the migrated vault would be invalid (${problem}); nothing was changed`)
    return file
  } finally {
    zero(sub.enc)
    zero(sub.mac)
  }
}
