/**
 * Migration from vault format 1 (ARCHITECTURE §4). The 0.3 vaults under test/fixtures/v1/ were written by 0.3.0's own
 * code (make.mjs); golden plans for each, with copyCatchAll true and false, live under test/fixtures/v1/plans/
 * (regenerate with UPDATE_GOLDEN=1 after regenerating the fixtures, and review the diff). Every rule of §4.1 (M1-M9)
 * and §4.2 has a test on a small synthetic file; the "no value lost" property runs on every fixture.
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs/promises'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyMigration, migrationDirs, planMigration } from '../src/vault/migrate.js'
import type { PlanOptions } from '../src/vault/migrate.js'
import {
  Vault, purgeBackups, readAnyVaultFile, readVaultFile, vaultFileProblem, writeFormat1Backup, writeVaultFile,
} from '../src/vault/index.js'
import {
  IDENTITY_AAD, IDENTITY_AAD_V2, canonicalJson, computeMac, decryptValue, decryptWithAad, deriveSubkeys,
  ecdhSharedSecret, entryAad, sha256Hex, unwrapWithPassphrase, verifyMac,
} from '../src/crypto/index.js'
import { pathsFor } from '../src/paths.js'
import { DEFAULT_SETTINGS, SecretsError } from '../src/types.js'
import type {
  EncryptedValue, MigrationPlan, PassphraseProtector, ScopeRule, SecretRecordV1, SecureEnclaveProtector, VaultFileV1,
} from '../src/types.js'

interface Fixture {
  about: string
  passphrase: string
  records: Record<string, string>
  plaintexts: Record<string, Record<string, string>>
  repoAt: Record<string, string | null>
  seTestKey?: string
  vault: VaultFileV1
}

const FIXTURES = ['authz-world', 'walkthrough', 'empty', 'edge', 'home', 'ambiguous'] as const
const fixtureDir = fileURLToPath(new URL('./fixtures/v1/', import.meta.url))
const load = (name: string): Fixture => JSON.parse(readFileSync(path.join(fixtureDir, `${name}.json`), 'utf8')) as Fixture
const repoAtOf = (f: Fixture): Map<string, string | null> => new Map(Object.entries(f.repoAt))
const NOW = Date.UTC(2026, 10, 8, 10, 0, 0)

const keys = new Map<string, Buffer>()
async function keyOf(name: string): Promise<Buffer> {
  const cached = keys.get(name)
  if (cached !== undefined) return Buffer.from(cached)
  const f = load(name)
  const p = f.vault.protectors.find((x): x is PassphraseProtector => x.type === 'passphrase')!
  const k = await unwrapWithPassphrase(p, Buffer.from(f.passphrase))
  if (k === null) throw new Error(`fixture ${name}: the passphrase does not open it`)
  keys.set(name, k)
  return Buffer.from(k)
}

function caught(fn: () => unknown): SecretsError {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(SecretsError)
    return e as SecretsError
  }
  throw new Error('expected a SecretsError')
}

// ---------------------------------------------------------------------------
// Synthetic format-1 files (metadata only: planMigration never decrypts).

const ISO = '2026-06-01T09:00:00.000Z'
const DUMMY: EncryptedValue = { nonce: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA==', updated_at: ISO }
const repo = (identity: string): ScopeRule => ({ kind: 'repo', identity })
const dir = (d: string): ScopeRule => ({ kind: 'path', dir: d })
const glob = (pattern: string): ScopeRule => ({ kind: 'glob', pattern })
const ANY: ScopeRule = { kind: 'any' }
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

interface Rec { id?: number; name: string; scopes: ScopeRule[]; values: string[]; created_at?: string; kind?: 'value' | 'file' }
let autoId = 1000
function v1(opts: { envs?: [string, boolean?, string?][]; records: Rec[]; defaults?: { scope: ScopeRule; env: string }[] }): VaultFileV1 {
  const envs = opts.envs ?? [['dev'], ['staging'], ['prod', true]]
  return {
    format: 1,
    id: uuid(1),
    created_at: ISO,
    revision: 4,
    protectors: [{
      type: 'passphrase', kdf: 'scrypt', N: 1024, r: 8, p: 1, salt: Buffer.alloc(16).toString('base64'),
      wrapped: { nonce: Buffer.alloc(12).toString('base64'), ct: Buffer.alloc(48).toString('base64') },
    }],
    identity: { public_key: Buffer.alloc(32).toString('base64'), private_key: DUMMY },
    environments: envs.map(([name, prot, injectAs]) => (injectAs === undefined ? { name, protected: prot === true } : { name, protected: prot === true, inject_as: injectAs })),
    secrets: opts.records.map((r): SecretRecordV1 => ({
      id: uuid(r.id ?? autoId++), name: r.name, kind: r.kind ?? 'value', scopes: r.scopes,
      values: Object.fromEntries(r.values.map(k => [k, DUMMY])), created_at: r.created_at ?? ISO,
    })),
    defaults: opts.defaults ?? [],
    settings: { lock_on_sleep: true, agent_idle_minutes: 30, clipboard_clear_seconds: 30 },
    mac: 'AAAA',
  }
}
const plan = (f: VaultFileV1, opts: Partial<PlanOptions> = {}): MigrationPlan =>
  planMigration(f, { copyCatchAll: opts.copyCatchAll ?? true, repoAt: opts.repoAt ?? new Map() })
const projectNamed = (p: MigrationPlan, name: string) => p.projects.find(x => x.name === name)!
const rows = (p: MigrationPlan, name: string) => projectNamed(p, name).entries.map(e => `${e.env} ${e.name} ${e.via}${e.renamedFrom ? ` <${e.renamedFrom}` : ''}`)

const A = 'github.com/acme/api'

// ---------------------------------------------------------------------------

describe('fixtures (generated by 0.3.0, read here as files)', () => {
  it('every fixture is a valid 0.3 vault whose MAC and values open with its passphrase', async () => {
    for (const name of FIXTURES) {
      const f = load(name)
      const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
      try {
        await fs.writeFile(pathsFor(home).vault, JSON.stringify(f.vault, null, 2) + '\n')
        const any = await readAnyVaultFile(pathsFor(home).vault)
        expect(any.format, name).toBe(1)
      } finally {
        await fs.rm(home, { recursive: true, force: true })
      }
      const sub = deriveSubkeys(await keyOf(name), f.vault.id)
      expect(verifyMac(sub.mac, f.vault), name).toBe(true)
      for (const r of f.vault.secrets) {
        for (const [envKey, v] of Object.entries(r.values)) {
          expect(decryptValue(sub.enc, v, { secretId: r.id, env: envKey }).toString(), `${name} ${r.name}/${envKey}`).toBe(f.plaintexts[r.id]![envKey])
        }
      }
    }
  })
})

describe('golden plans', () => {
  const update = process.env['UPDATE_GOLDEN'] === '1'
  for (const name of FIXTURES) {
    for (const copyCatchAll of [true, false]) {
      it(`${name}, copyCatchAll ${copyCatchAll}`, () => {
        const f = load(name)
        const p = planMigration(f.vault, { copyCatchAll, repoAt: repoAtOf(f) })
        const file = path.join(fixtureDir, 'plans', `${name}.${copyCatchAll ? 'copy' : 'keep'}.json`)
        if (update) {
          mkdirSync(path.dirname(file), { recursive: true })
          writeFileSync(file, JSON.stringify(p, null, 2) + '\n')
        }
        expect(p).toEqual(JSON.parse(readFileSync(file, 'utf8')))
        const { digest, ...body } = p
        expect(digest).toBe(sha256Hex(canonicalJson(body)))
        // The agent maps exactly these directories with detectRepo.
        expect(migrationDirs(f.vault)).toEqual(Object.keys(f.repoAt).sort())
      })
    }
  }

  it('the plan never contains a value or a ciphertext', () => {
    for (const name of FIXTURES) {
      const f = load(name)
      for (const copyCatchAll of [true, false]) {
        const text = JSON.stringify(planMigration(f.vault, { copyCatchAll, repoAt: repoAtOf(f) }))
        for (const r of f.vault.secrets) {
          for (const [k, v] of Object.entries(r.values)) {
            expect(text).not.toContain(v.ct)
            expect(text).not.toContain(f.plaintexts[r.id]![k])
          }
        }
      }
    }
  })

  it('the 0.3 walkthrough: the repo project, the catch-all `global`, the copies (pinned)', () => {
    const f = load('walkthrough')
    const p = planMigration(f.vault, { copyCatchAll: true, repoAt: repoAtOf(f) })
    expect(p.projects.map(x => [x.name, x.scopes, x.environments.map(e => e.name), x.default_env, x.catchAll])).toEqual([
      ['app', [repo('github.com/cleavr/app')], ['dev', 'staging', 'prod'], 'dev', false],
      ['global', [ANY], ['dev', 'staging', 'prod'], null, true],
    ])
    expect(rows(p, 'app')).toEqual([
      'dev DATABASE_URL own', 'dev GOOGLE_APPLICATION_CREDENTIALS own', 'dev NEXT_PUBLIC_API_URL own',
      'dev OPENAI_API_KEY catch_all_copy', 'dev REDIS_URL own', 'dev SENTRY_DSN own',
      'staging OPENAI_API_KEY catch_all_copy', 'staging STRIPE_KEY own', 'prod OPENAI_API_KEY catch_all_copy',
    ])
    expect(rows(p, 'global')).toEqual(['dev OPENAI_API_KEY all', 'staging OPENAI_API_KEY all', 'prod OPENAI_API_KEY all'])
    expect(p.notes).toEqual([{ kind: 'protected_dropped', envs: ['prod'] }])
    expect(p.counts).toEqual({ records: 7, values: 7, projects: 2, entries: 12 })
    const keep = planMigration(f.vault, { copyCatchAll: false, repoAt: repoAtOf(f) })
    expect(projectNamed(keep, 'app').environments.map(e => e.name)).toEqual(['dev', 'staging'])
    expect(keep.notes).toContainEqual({ kind: 'catch_all_not_merged', project: 'app', catchAll: 'global', names: ['OPENAI_API_KEY'] })
  })

  it('a 0.3 record added from home (path:/Users/fixture, no repo there) → path_shadows_repos', () => {
    const f = load('home')
    const p = planMigration(f.vault, { copyCatchAll: true, repoAt: repoAtOf(f) })
    expect(projectNamed(p, 'fixture').scopes).toEqual([dir('/Users/fixture')])
    expect(p.notes).toContainEqual({ kind: 'path_shadows_repos', project: 'fixture', dir: '/Users/fixture' })
  })
})

describe('no value is lost (applyMigration on every fixture)', () => {
  for (const name of FIXTURES) {
    for (const copyCatchAll of [true, false]) {
      it(`${name}, copyCatchAll ${copyCatchAll}: every v1 (record, value key) ends in an entry with the same plaintext`, async () => {
        const f = load(name)
        const opts = { copyCatchAll, repoAt: repoAtOf(f) }
        const p = planMigration(f.vault, opts)
        const k = await keyOf(name)
        const before = structuredClone(f.vault)
        const file = applyMigration(f.vault, k, { ...opts, digest: p.digest, now: NOW })
        expect(f.vault).toEqual(before)   // the input is not modified
        expect(vaultFileProblem(file)).toBeNull()
        const sub = deriveSubkeys(k, file.id)
        expect(verifyMac(sub.mac, file)).toBe(true)

        // Plan and file line up project by project, entry by entry.
        expect(file.projects.map(x => x.name)).toEqual(p.projects.map(x => x.name))
        const covered = new Set<string>()
        file.projects.forEach((project, i) => {
          const planned = p.projects[i]!
          expect(project.entries.map(e => [e.env, e.name])).toEqual(planned.entries.map(e => [e.env, e.name]))
          project.entries.forEach((entry, j) => {
            const src = planned.entries[j]!.source
            const text = decryptWithAad(sub.enc, entry.value, entryAad({ projectId: project.id, env: entry.env, entryId: entry.id })).toString()
            expect(text, `${project.name} [${entry.env}] ${entry.name}`).toBe(f.plaintexts[src.recordId]![src.envKey])
            covered.add(`${src.recordId}\0${src.envKey}`)
          })
        })
        for (const r of f.vault.secrets) {
          for (const envKey of Object.keys(r.values)) expect(covered.has(`${r.id}\0${envKey}`), `${r.name}/${envKey}`).toBe(true)
        }
        expect(p.counts.values).toBe(f.vault.secrets.reduce((n, r) => n + Object.keys(r.values).length, 0))
      })
    }
  }
})

describe('§4.1 M1 groups', () => {
  it('one group per distinct rule; a record on several rules is in each (multi_scope note, project names sorted)', () => {
    const p = plan(v1({ records: [
      { id: 1, name: 'MULTI', scopes: [repo(A), dir('/srv/x'), { ...repo(A) }], values: ['dev'] },
      { id: 2, name: 'ONE', scopes: [repo(A), repo(A)], values: ['dev'] },
    ] }))
    expect(p.projects.map(x => x.name)).toEqual(['api', 'x'])
    expect(rows(p, 'api')).toEqual(['dev MULTI own', 'dev ONE own'])
    expect(rows(p, 'x')).toEqual(['dev MULTI own'])
    expect(p.notes.filter(n => n.kind === 'multi_scope')).toEqual([{ kind: 'multi_scope', recordId: uuid(1), name: 'MULTI', projects: ['api', 'x'] }])
  })

  it('a record without values: no_values, in no group', () => {
    const f = v1({ records: [{ id: 3, name: 'EMPTY', scopes: [repo(A)], values: [] }, { name: 'X', scopes: [dir('/w')], values: ['dev'] }] })
    const p = plan(f)
    expect(p.projects.map(x => x.name)).toEqual(['w'])
    expect(p.notes).toContainEqual({ kind: 'no_values', recordId: uuid(3), name: 'EMPTY' })
    expect(p.counts).toEqual({ records: 2, values: 1, projects: 1, entries: 1 })
  })
})

describe('§4.1 M2 names', () => {
  it('groups sharing a name all move to their next candidate (the result does not favour either)', () => {
    const p = plan(v1({ records: [
      { name: 'A1', scopes: [repo('github.com/acme/api')], values: ['dev'] },
      { name: 'A2', scopes: [repo('gitlab.com/other/api')], values: ['dev'] },
      { name: 'W', scopes: [repo('github.com/acme/web')], values: ['dev'] },
    ] }))
    expect(p.projects.map(x => x.name)).toEqual(['acme/api', 'other/api', 'web'])
  })

  it('a group out of candidates takes its last candidate plus -2 (the lowest free one)', () => {
    const p = plan(v1({ records: [
      { name: 'A', scopes: [repo('github.com/acme/api')], values: ['dev'] },
      { name: 'B', scopes: [dir('/srv/acme/api')], values: ['dev'] },   // api, acme/api
      { name: 'C', scopes: [dir('/opt/acme/api')], values: ['dev'] },   // api, acme/api
    ] }))
    // Round 1: all three on api → move; round 2: all on acme/api → the repo moves on, both paths are out:
    // /opt… (key order first) gets acme/api-2, /srv… acme/api-3.
    expect(p.projects.map(x => `${x.name} ${JSON.stringify(x.scopes[0])}`)).toEqual([
      'acme/api-2 {"kind":"path","dir":"/opt/acme/api"}',
      'acme/api-3 {"kind":"path","dir":"/srv/acme/api"}',
      'github.com/acme/api {"kind":"repo","identity":"github.com/acme/api"}',
    ])
  })

  it('collisions are case-insensitive', () => {
    const p = plan(v1({ records: [
      { name: 'A', scopes: [repo('github.com/acme/API')], values: ['dev'] },
      { name: 'B', scopes: [repo('github.com/other/api')], values: ['dev'] },
    ] }))
    expect(p.projects.map(x => x.name)).toEqual(['acme/API', 'other/api'])
  })

  it('the any group is always global: a colliding group moves on or takes a suffix', () => {
    const p = plan(v1({ records: [
      { name: 'G', scopes: [ANY], values: ['dev'] },
      { name: 'P', scopes: [dir('/srv/global')], values: ['dev'] },
      { name: 'Q', scopes: [dir('/global')], values: ['dev'] },
    ] }))
    expect(p.projects.map(x => [x.name, x.catchAll])).toEqual([['global', true], ['global-2', false], ['srv/global', false]])
  })
})

describe('§4.1 M3 environments', () => {
  it('in v1 file order, only those with a value of the project, or every one when a record has `all`, or the default', () => {
    const f = v1({
      envs: [['dev'], ['staging'], ['prod', true], ['qa', false, 'APP_ENV']],
      records: [
        { name: 'P', scopes: [repo(A)], values: ['qa', 'dev'] },
        { name: 'W', scopes: [repo('github.com/acme/web')], values: ['all'] },
        { name: 'D', scopes: [dir('/srv/d')], values: ['dev'] },
      ],
      defaults: [{ scope: dir('/srv/d'), env: 'prod' }],
    })
    const p = plan(f, { copyCatchAll: false })
    expect(projectNamed(p, 'api').environments).toEqual([{ name: 'dev' }, { name: 'qa', inject_as: 'APP_ENV' }])
    expect(projectNamed(p, 'web').environments.map(e => e.name)).toEqual(['dev', 'staging', 'prod', 'qa'])
    expect(projectNamed(p, 'd').environments.map(e => e.name)).toEqual(['dev', 'prod'])
    expect(projectNamed(p, 'd').default_env).toBe('prod')
  })

  it('protected is dropped, with one note listing the v1 protected environments (none for an empty plan)', () => {
    const p = plan(v1({ envs: [['dev'], ['prod', true], ['dr', true]], records: [{ name: 'X', scopes: [repo(A)], values: ['dev'] }] }))
    expect(p.notes).toEqual([{ kind: 'protected_dropped', envs: ['prod', 'dr'] }])
    expect(JSON.stringify(p.projects)).not.toContain('protected')
    expect(plan(v1({ records: [] })).notes).toEqual([{ kind: 'empty_vault' }])
    expect(plan(v1({ envs: [['dev']], records: [{ name: 'X', scopes: [repo(A)], values: ['dev'] }] })).notes).toEqual([])
  })

  it('an inject_as v2 refuses (TOKEN_ENV) is dropped; a value key that names no environment becomes one; an unusable key throws', () => {
    const f = v1({ envs: [['dev', false, 'SECRETS_TOKEN']], records: [{ name: 'X', scopes: [repo(A)], values: ['dev'] }] })
    expect(projectNamed(plan(f), 'api').environments).toEqual([{ name: 'dev' }])
    const orphan = v1({ envs: [['dev']], records: [{ name: 'X', scopes: [repo(A)], values: ['dev', 'old'] }] })
    expect(rows(plan(orphan), 'api')).toEqual(['dev X own', 'old X own'])
    const bad = v1({ envs: [['dev']], records: [{ name: 'X', scopes: [repo(A)], values: ['dev', 'Not An Env'] }] })
    expect(caught(() => plan(bad)).code).toBe('io')
  })
})

describe('§4.1 M4 entries', () => {
  it('own value, else the all value; an all value no environment used is kept in v1-all (shadowed_all note)', () => {
    const p = plan(v1({ records: [
      { name: 'OWN_ALL', scopes: [repo(A)], values: ['dev', 'all'] },
      { name: 'EVERY', scopes: [repo(A)], values: ['dev', 'staging', 'prod', 'all'] },
    ] }))
    expect(rows(p, 'api')).toEqual([
      'dev EVERY own', 'dev OWN_ALL own', 'staging EVERY own', 'staging OWN_ALL all', 'prod EVERY own', 'prod OWN_ALL all',
      'v1-all EVERY shadowed_all',
    ])
    expect(projectNamed(p, 'api').environments.map(e => e.name)).toEqual(['dev', 'staging', 'prod', 'v1-all'])
    expect(p.notes).toContainEqual({ kind: 'shadowed_all', project: 'api', name: 'EVERY' })
    const e = projectNamed(p, 'api').entries.find(x => x.env === 'v1-all')!
    expect(e.source.envKey).toBe('all')
  })

  it('v1-all-2 when the project already has an environment v1-all; another record`s all never lands there', () => {
    const p = plan(v1({ envs: [['dev'], ['v1-all']], records: [
      { name: 'PARTIAL', scopes: [repo(A)], values: ['dev', 'all'] },
      { name: 'EVERY', scopes: [repo(A)], values: ['dev', 'v1-all', 'all'] },
    ] }))
    expect(projectNamed(p, 'api').environments.map(e => e.name)).toEqual(['dev', 'v1-all', 'v1-all-2'])
    expect(rows(p, 'api')).toEqual(['dev EVERY own', 'dev PARTIAL own', 'v1-all EVERY own', 'v1-all PARTIAL all', 'v1-all-2 EVERY shadowed_all'])
  })

  it('legacy file records are planned as ordinary values', () => {
    const p = plan(v1({ records: [{ name: 'F', scopes: [repo(A)], values: ['dev'], kind: 'file' }] }))
    expect(projectNamed(p, 'api').entries[0]!.kind).toBe('value')
  })
})

describe('§4.1 M5 collisions', () => {
  it('own before all', () => {
    const p = plan(v1({ envs: [['dev']], records: [
      { id: 1, name: 'X', scopes: [repo(A)], values: ['all'] },
      { id: 2, name: 'X', scopes: [repo(A)], values: ['dev'] },
    ] }))
    expect(rows(p, 'api')).toEqual(['dev X own', 'dev X_2 all <X'])
    expect(projectNamed(p, 'api').entries[1]!.source.recordId).toBe(uuid(1))
    expect(p.notes).toContainEqual({ kind: 'renamed', project: 'api', env: 'dev', from: 'X', to: 'X_2' })
  })

  it('then fewer scope rules on the record', () => {
    const p = plan(v1({ envs: [['dev']], records: [
      { id: 1, name: 'X', scopes: [repo(A), dir('/srv/x')], values: ['dev'] },
      { id: 2, name: 'X', scopes: [repo(A)], values: ['dev'] },
    ] }))
    expect(projectNamed(p, 'api').entries.map(e => [e.name, e.source.recordId])).toEqual([['X', uuid(2)], ['X_2', uuid(1)]])
  })

  it('then the older created_at', () => {
    const p = plan(v1({ envs: [['dev']], records: [
      { id: 1, name: 'X', scopes: [repo(A)], values: ['dev'], created_at: '2026-06-01T09:00:01.000Z' },
      { id: 2, name: 'X', scopes: [repo(A)], values: ['dev'], created_at: '2026-06-01T09:00:00.000Z' },
    ] }))
    expect(projectNamed(p, 'api').entries.map(e => [e.name, e.source.recordId])).toEqual([['X', uuid(2)], ['X_2', uuid(1)]])
  })

  it('then the record id', () => {
    const p = plan(v1({ envs: [['dev']], records: [
      { id: 9, name: 'X', scopes: [repo(A)], values: ['dev'] },
      { id: 3, name: 'X', scopes: [repo(A)], values: ['dev'] },
      { id: 5, name: 'X', scopes: [repo(A)], values: ['dev'] },
    ] }))
    expect(projectNamed(p, 'api').entries.map(e => [e.name, e.source.recordId])).toEqual([['X', uuid(3)], ['X_2', uuid(5)], ['X_3', uuid(9)]])
  })

  it('the suffix is the lowest free in (project, environment): a taken X_2 is skipped', () => {
    const p = plan(v1({ envs: [['dev'], ['staging']], records: [
      { id: 1, name: 'X', scopes: [repo(A)], values: ['dev', 'staging'] },
      { id: 2, name: 'X', scopes: [repo(A)], values: ['dev', 'staging'] },
      { id: 3, name: 'X_2', scopes: [repo(A)], values: ['dev'] },
    ] }))
    expect(rows(p, 'api')).toEqual(['dev X own', 'dev X_2 own', 'dev X_3 own <X', 'staging X own', 'staging X_2 own <X'])
  })

  it('same-name records in different projects or environments are not collisions', () => {
    const p = plan(v1({ records: [
      { name: 'X', scopes: [repo(A)], values: ['dev'] },
      { name: 'X', scopes: [repo('github.com/acme/web')], values: ['dev'] },
      { name: 'Y', scopes: [repo(A)], values: ['dev'] },
      { name: 'Y', scopes: [repo(A)], values: ['staging'] },
    ] }))
    expect(p.notes.filter(n => n.kind === 'renamed')).toEqual([])
    expect(rows(p, 'api')).toEqual(['dev X own', 'dev Y own', 'staging Y own'])
  })
})

describe('§4.1 M6 defaults', () => {
  it('a default whose scope is a group`s rule → default_env; others dropped (no records, env gone, a second one)', () => {
    const p = plan(v1({
      records: [{ name: 'X', scopes: [repo(A)], values: ['dev'] }],
      defaults: [
        { scope: repo(A), env: 'staging' },
        { scope: repo(A), env: 'dev' },
        { scope: dir('/nowhere'), env: 'dev' },
        { scope: repo('github.com/acme/web'), env: 'gone' },
      ],
    }))
    expect(projectNamed(p, 'api').default_env).toBe('staging')
    expect(projectNamed(p, 'api').environments.map(e => e.name)).toEqual(['dev', 'staging'])
    expect(p.notes.filter(n => n.kind === 'default_dropped')).toEqual([
      { kind: 'default_dropped', scope: dir('/nowhere'), env: 'dev' },
      { kind: 'default_dropped', scope: repo(A), env: 'dev' },
      { kind: 'default_dropped', scope: repo('github.com/acme/web'), env: 'gone' },
    ])
  })

  it('a default naming a removed environment is dropped even when its scope has records', () => {
    const p = plan(v1({ records: [{ name: 'X', scopes: [repo(A)], values: ['dev'] }], defaults: [{ scope: repo(A), env: 'gone' }] }))
    expect(projectNamed(p, 'api').default_env).toBeNull()
    expect(p.notes).toContainEqual({ kind: 'default_dropped', scope: repo(A), env: 'gone' })
  })
})

describe('§4.1 M7 catch-all', () => {
  const f = () => v1({ records: [
    { name: 'OPENAI', scopes: [ANY], values: ['all'] },
    { name: 'SHARED', scopes: [ANY], values: ['dev'] },
    { name: 'SHARED', scopes: [repo(A)], values: ['dev'] },
    { name: 'DB', scopes: [repo(A)], values: ['dev'] },
    { name: 'W', scopes: [dir('/srv/w')], values: ['staging'] },
  ] })

  it('copyCatchAll (default): the catch-all names a project lacks are copied (environments appended), no note', () => {
    const p = plan(f())
    expect(projectNamed(p, 'global').catchAll).toBe(true)
    expect(rows(p, 'api')).toEqual([
      'dev DB own', 'dev OPENAI catch_all_copy', 'dev SHARED own', 'staging OPENAI catch_all_copy', 'prod OPENAI catch_all_copy',
    ])
    expect(projectNamed(p, 'api').environments.map(e => e.name)).toEqual(['dev', 'staging', 'prod'])
    expect(rows(p, 'w')).toEqual([
      'staging OPENAI catch_all_copy', 'staging W own', 'dev OPENAI catch_all_copy', 'dev SHARED catch_all_copy', 'prod OPENAI catch_all_copy',
    ])
    expect(projectNamed(p, 'w').environments.map(e => e.name)).toEqual(['staging', 'dev', 'prod'])
    const copy = projectNamed(p, 'w').entries.find(e => e.name === 'OPENAI' && e.env === 'dev')!
    expect(copy.source).toEqual(projectNamed(p, 'global').entries.find(e => e.name === 'OPENAI' && e.env === 'dev')!.source)
    expect(p.notes.filter(n => n.kind === 'catch_all_not_merged')).toEqual([])
  })

  it('without it: catch_all_not_merged per project with the names its runs lose', () => {
    const p = plan(f(), { copyCatchAll: false })
    expect(rows(p, 'api')).toEqual(['dev DB own', 'dev SHARED own'])
    expect(p.notes.filter(n => n.kind === 'catch_all_not_merged')).toEqual([
      { kind: 'catch_all_not_merged', project: 'api', catchAll: 'global', names: ['OPENAI'] },
      { kind: 'catch_all_not_merged', project: 'w', catchAll: 'global', names: ['OPENAI', 'SHARED'] },
    ])
  })

  it('nothing to copy or note without a catch-all, or when every project has the names already', () => {
    expect(plan(v1({ records: [{ name: 'X', scopes: [repo(A)], values: ['dev'] }] }), { copyCatchAll: false }).notes).toEqual([{ kind: 'protected_dropped', envs: ['prod'] }])
    const p = plan(v1({ envs: [['dev']], records: [{ name: 'X', scopes: [ANY], values: ['dev'] }, { name: 'X', scopes: [repo(A)], values: ['dev'] }] }), { copyCatchAll: false })
    expect(p.notes).toEqual([])
  })
})

describe('§4.1 M8 nested projects', () => {
  const f = () => v1({ records: [
    { name: 'R', scopes: [repo(A)], values: ['dev'] },
    { name: 'IN', scopes: [dir('/src/api/tools')], values: ['dev'] },
    { name: 'G', scopes: [glob('/src/api/pkg/**')], values: ['dev'] },
    { name: 'TOP', scopes: [dir('/src')], values: ['dev'] },
    { name: 'OTHER', scopes: [dir('/src/web')], values: ['dev'] },
    { name: 'NOLIT', scopes: [glob('**/x')], values: ['dev'] },
  ] })

  it('migrationDirs: path dirs and absolute glob literal dirs, sorted', () => {
    expect(migrationDirs(f())).toEqual(['/src', '/src/api/pkg', '/src/api/tools', '/src/web'])
  })

  it('a dir inside a repo with its own project → nested_project; outside any repo → path_shadows_repos; unknown → nothing', () => {
    const repoAt = new Map<string, string | null>([
      ['/src/api/tools', A], ['/src/api/pkg', A], ['/src', null], ['/src/web', 'github.com/acme/web'],
    ])
    const p = plan(f(), { repoAt, copyCatchAll: false })
    expect(p.notes.filter(n => n.kind === 'nested_project' || n.kind === 'path_shadows_repos')).toEqual([
      { kind: 'nested_project', inner: 'pkg', outer: 'api' },
      { kind: 'nested_project', inner: 'tools', outer: 'api' },
      { kind: 'path_shadows_repos', project: 'src', dir: '/src' },
    ])
    // The rule is kept as it was (even a broad one): the migration only says so.
    expect(projectNamed(p, 'src').scopes).toEqual([dir('/src')])
    expect(plan(f(), { copyCatchAll: false }).notes.filter(n => n.kind === 'nested_project' || n.kind === 'path_shadows_repos')).toEqual([])
  })
})

describe('§4.1 M9 output', () => {
  it('projects by name, entries by environment (project order) then name, notes by kind then fields; counts; digest', () => {
    const p = plan(v1({ records: [
      { name: 'Z', scopes: [repo('github.com/acme/zeta')], values: ['prod', 'dev'] },
      { name: 'B', scopes: [repo('github.com/acme/Alpha')], values: ['staging'] },
      { name: 'A', scopes: [repo('github.com/acme/Alpha')], values: ['staging', 'dev'] },
      { name: 'E', scopes: [repo(A)], values: [] },
    ] }))
    expect(p.projects.map(x => x.name)).toEqual(['Alpha', 'zeta'])
    expect(rows(p, 'Alpha')).toEqual(['dev A own', 'staging A own', 'staging B own'])
    expect(p.notes.map(n => n.kind)).toEqual(['no_values', 'protected_dropped'])
    expect(p.counts).toEqual({ records: 4, values: 5, projects: 2, entries: 5 })
    const { digest, ...body } = p
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(digest).toBe(sha256Hex(canonicalJson(body)))
  })

  it('the plan does not depend on record order', () => {
    for (const name of FIXTURES) {
      const f = load(name)
      const opts = { copyCatchAll: true, repoAt: repoAtOf(f) }
      const reversed = { ...f.vault, secrets: [...f.vault.secrets].reverse() }
      const rotated = { ...f.vault, secrets: [...f.vault.secrets.slice(3), ...f.vault.secrets.slice(0, 3)] }
      const p = planMigration(f.vault, opts)
      expect(planMigration(reversed, opts), name).toEqual(p)
      expect(planMigration(rotated, opts), name).toEqual(p)
    }
  })

  it('an empty vault: no projects, the note empty_vault', () => {
    const p = plan(v1({ records: [] }))
    expect(p.projects).toEqual([])
    expect(p.notes).toEqual([{ kind: 'empty_vault' }])
    expect(p.counts).toEqual({ records: 0, values: 0, projects: 0, entries: 0 })
  })

  it('a different option or repoAt gives a different digest', () => {
    const f = load('authz-world')
    const a = planMigration(f.vault, { copyCatchAll: true, repoAt: repoAtOf(f) })
    expect(planMigration(f.vault, { copyCatchAll: false, repoAt: repoAtOf(f) }).digest).not.toBe(a.digest)
    expect(planMigration(f.vault, { copyCatchAll: true, repoAt: new Map() }).digest).not.toBe(a.digest)
  })
})

describe('§4.2 apply', () => {
  const opts = (f: Fixture, copyCatchAll = true) => ({ copyCatchAll, repoAt: repoAtOf(f) })

  it('1. the v1 MAC is verified first: a tampered file or a wrong key → tampered', async () => {
    const f = load('walkthrough')
    const p = planMigration(f.vault, opts(f))
    const k = await keyOf('walkthrough')
    const edited = structuredClone(f.vault)
    edited.secrets[0]!.name = 'OTHER'
    expect(caught(() => applyMigration(edited, k, { ...opts(f), digest: p.digest, now: NOW })).code).toBe('tampered')
    expect(caught(() => applyMigration(f.vault, Buffer.alloc(32, 9), { ...opts(f), digest: p.digest, now: NOW })).code).toBe('tampered')
  })

  it('1. the digest must match the plan recomputed now (another option, or a changed vault) → invalid_request', async () => {
    const f = load('walkthrough')
    const k = await keyOf('walkthrough')
    const p = planMigration(f.vault, opts(f))
    const e = caught(() => applyMigration(f.vault, k, { ...opts(f, false), digest: p.digest, now: NOW }))
    expect(e.code).toBe('invalid_request')
    expect(e.message).toBe('the vault changed since the plan was shown; run secrets migrate again')
    // A vault edited (and re-MAC'd, as 0.3 would) after the plan was shown.
    const changed = structuredClone(f.vault)
    changed.defaults = []
    const { mac: _m, ...body } = changed
    changed.mac = computeMac(deriveSubkeys(k, changed.id).mac, body)
    expect(caught(() => applyMigration(changed, k, { ...opts(f), digest: p.digest, now: NOW })).message)
      .toBe('the vault changed since the plan was shown; run secrets migrate again')
    expect(caught(() => applyMigration(f.vault, k, { ...opts(f), digest: 'x', now: NOW })).code).toBe('invalid_request')
  })

  it('2. new ids; entries retain timestamps and notes, and legacy file records become values', async () => {
    const f = load('walkthrough')
    const k = await keyOf('walkthrough')
    const p = planMigration(f.vault, opts(f))
    const file = applyMigration(f.vault, k, { ...opts(f), digest: p.digest, now: NOW })
    const ids = [...file.projects.map(x => x.id), ...file.projects.flatMap(x => x.entries.map(e => e.id))]
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(ids).not.toContain(f.vault.secrets[0]!.id)
    for (const project of file.projects) expect(project.created_at).toBe(new Date(NOW).toISOString())
    const app = file.projects.find(x => x.name === 'app')!
    expect(app.default_env).toBe('dev')
    const byId = new Map(f.vault.secrets.map(r => [r.name, r]))
    for (const entry of app.entries) {
      const r = byId.get(entry.name)!
      expect(entry.created_at).toBe(r.created_at)
      expect(entry.kind).toBe('value')
      expect(entry.notes).toBe(r.notes)
      const v1value = r.values[entry.env] ?? r.values['all']!
      expect(entry.value.updated_at).toBe(v1value.updated_at)
      expect(entry.value.ct).not.toBe(v1value.ct)
      expect(entry.value.nonce).not.toBe(v1value.nonce)
    }
    expect(app.entries.find(e => e.name === 'STRIPE_KEY')!.notes).toBe('test-mode key, rotate in March')
    expect(app.entries.find(e => e.name === 'GOOGLE_APPLICATION_CREDENTIALS')!.kind).toBe('value')
    expect(app.entries.find(e => e.name === 'DATABASE_URL')).not.toHaveProperty('notes')
  })

  it('2. a v1 ciphertext that does not authenticate → tampered, nothing returned (all or nothing)', async () => {
    const f = load('walkthrough')
    const k = await keyOf('walkthrough')
    const bad = structuredClone(f.vault)
    const v = bad.secrets[2]!.values['dev']!
    v.ct = Buffer.from(Buffer.from(v.ct, 'base64').map((x, i) => (i === 0 ? x ^ 1 : x))).toString('base64')
    const { mac: _m, ...body } = bad
    bad.mac = computeMac(deriveSubkeys(k, bad.id).mac, body)
    const p = planMigration(bad, opts(f))
    expect(caught(() => applyMigration(bad, k, { ...opts(f), digest: p.digest, now: NOW })).code).toBe('tampered')
  })

  it('3. the identity key is re-encrypted under IDENTITY_AAD_V2 (same key, same public key)', async () => {
    const f = load('walkthrough')
    const k = await keyOf('walkthrough')
    const p = planMigration(f.vault, opts(f))
    const file = applyMigration(f.vault, k, { ...opts(f), digest: p.digest, now: NOW })
    const sub = deriveSubkeys(k, f.vault.id)
    const before = decryptValue(sub.enc, f.vault.identity.private_key, IDENTITY_AAD)
    const after = decryptWithAad(sub.enc, file.identity.private_key, Buffer.from(IDENTITY_AAD_V2))
    expect(after.equals(before)).toBe(true)
    expect(file.identity.public_key).toBe(f.vault.identity.public_key)
    expect(file.identity.private_key.ct).not.toBe(f.vault.identity.private_key.ct)
    expect(caught(() => decryptValue(sub.enc, file.identity.private_key, IDENTITY_AAD)).code).toBe('tampered')
  })

  it('4. format 2, same id, created_at and protectors (Touch ID keeps working), revision + 1, v1 settings + the new fields, a MAC', async () => {
    const f = load('edge')
    const k = await keyOf('edge')
    const p = planMigration(f.vault, opts(f))
    const file = applyMigration(f.vault, k, { ...opts(f), digest: p.digest, now: NOW })
    expect(file.format).toBe(2)
    expect(file.id).toBe(f.vault.id)
    expect(file.created_at).toBe(f.vault.created_at)
    expect(file.protectors).toEqual(f.vault.protectors)
    expect(file.revision).toBe(f.vault.revision + 1)
    expect(file.settings).toEqual({
      lock_on_sleep: false, agent_idle_minutes: 45, clipboard_clear_seconds: 12,
      agent_executables: DEFAULT_SETTINGS.agent_executables, agent_env_markers: DEFAULT_SETTINGS.agent_env_markers,
    })
    expect(Object.keys(file).sort()).toEqual(['created_at', 'format', 'id', 'identity', 'mac', 'projects', 'protectors', 'revision', 'settings'])
    // The migrated file opens like any format-2 vault: passphrase, Touch ID (the software stand-in), MAC.
    const v = new Vault(file, { now: () => NOW })
    const byPassphrase = await v.tryPassphrase(Buffer.from(f.passphrase))
    expect(byPassphrase!.equals(k)).toBe(true)
    const se = v.seProtector() as SecureEnclaveProtector
    const shared = ecdhSharedSecret(Buffer.from(f.seTestKey!, 'base64'), Buffer.from(se.wrapped.ephemeral_pub, 'base64'))
    expect(v.tryShared(shared)!.equals(k)).toBe(true)
    v.unlock(k)
    const shop = file.projects.find(x => x.name === 'shop')!
    expect(v.decrypt(shop.id, shop.entries.find(e => e.env === 'v1-all-2' && e.name === 'SHADOWED')!).toString()).toBe('SHADOWED:all')
    expect(shop.environments.find(e => e.name === 'qa')).toEqual({ name: 'qa', inject_as: 'APP_ENV' })
  })

  it('end to end on disk: format-1 backup, the new file, then purgeBackups removes both kinds of backups', async () => {
    const f = load('authz-world')
    const k = await keyOf('authz-world')
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
    try {
      const { vault: vaultPath, backups } = pathsFor(home)
      const bytes = JSON.stringify(f.vault, null, 2) + '\n'
      await fs.writeFile(vaultPath, bytes, { mode: 0o600 })
      const p = planMigration(f.vault, opts(f))
      const file = applyMigration(f.vault, k, { ...opts(f), digest: p.digest, now: NOW })
      const backup = await writeFormat1Backup(vaultPath, backups, NOW)
      await writeVaultFile(vaultPath, file, backups, NOW)
      expect(await readVaultFile(vaultPath)).toEqual(file)
      // The undo: the format-1 backup is the 0.3 file, byte for byte, and still opens with the same key.
      expect(await fs.readFile(backup, 'utf8')).toBe(bytes)
      const old = await readAnyVaultFile(backup)
      expect(old.format).toBe(1)
      expect(verifyMac(deriveSubkeys(k, f.vault.id).mac, old.file as VaultFileV1)).toBe(true)
      const names = (await fs.readdir(backups)).sort()
      expect(names.some(n => n.startsWith('format1-vault-'))).toBe(true)
      expect(names.some(n => n.startsWith('vault-'))).toBe(true)
      await purgeBackups(backups)
      expect(await fs.readdir(backups)).toEqual([])
    } finally {
      await fs.rm(home, { recursive: true, force: true })
    }
  })
})

describe('pure: no clock in the core modules', () => {
  it('crypto/, vault/, projects.ts, resolve.ts and scopes.ts never call Date.now() or new Date()', async () => {
    const root = fileURLToPath(new URL('../src/', import.meta.url))
    for (const rel of ['crypto/index.ts', 'vault/index.ts', 'vault/migrate.ts', 'projects.ts', 'resolve.ts', 'scopes.ts']) {
      const code = (await fs.readFile(path.join(root, rel), 'utf8')).replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
      expect(code, rel).not.toMatch(/Date\.now\s*\(|new Date\(\s*\)/)
    }
  })
})
