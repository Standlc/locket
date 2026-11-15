#!/usr/bin/env node
/**
 * Regenerates the format-1 (0.3.0) vault fixtures of test/migrate.test.ts and test/vault.test.ts:
 *
 *   node test/fixtures/v1/make.mjs <BASELINE>
 *
 * <BASELINE> is a pristine load-secrets 0.3.0 tree with its built dist/ (docs/v2-plan.md, "v1 reference build"). The
 * vaults are written by 0.3.0's own code (BASELINE/dist/vault/index.js: Vault, setValue, setDefault, save), never by
 * this repo's src/ or dist/, so they are exactly what a 0.3 user has on disk. Two cases 0.3's API cannot produce (a
 * record without values, a default naming a removed environment) are made by editing the saved file and re-computing
 * its MAC with 0.3.0's computeMac, as a hand-edited or older file would look.
 *
 * Each fixture is one JSON file next to this script:
 *   { about, passphrase, records: {LABEL: recordId}, plaintexts: {recordId: {valueKey: text}},
 *     repoAt: {dir: repoIdentity | null}, seTestKey?: <base64 P-256 scalar>, vault: <the format-1 file> }
 * `repoAt` is what the agent would compute with detectRepo for migrationDirs(v1) on the machine described (the
 * directories are fictional). The tests read only the JSON; rerun this script only to regenerate them (record ids,
 * keys and ciphertexts change; the golden plans under plans/ must then be regenerated: UPDATE_GOLDEN=1).
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { register } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..', '..')

const baseline = process.argv[2]
if (!baseline) {
  console.error('usage: node test/fixtures/v1/make.mjs <BASELINE: a load-secrets 0.3.0 tree with dist/>')
  process.exit(2)
}
const pkg = JSON.parse(await fs.readFile(path.join(baseline, 'package.json'), 'utf8'))
if (pkg.name !== 'load-secrets' || pkg.version !== '0.3.0') {
  console.error(`${baseline} is ${pkg.name}@${pkg.version}, not load-secrets@0.3.0`)
  process.exit(2)
}

// BASELINE has no node_modules: resolve its bare imports (zod) from this repository's instead.
const hooks = `
let fallback
export async function initialize(data) { fallback = data.fallback }
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context)
  } catch (e) {
    if (e?.code !== 'ERR_MODULE_NOT_FOUND' || /^(?:[./]|node:|file:)/.test(specifier)) throw e
    return next(specifier, { ...context, parentURL: fallback })
  }
}
`
register(`data:text/javascript,${encodeURIComponent(hooks)}`, import.meta.url, {
  data: { fallback: pathToFileURL(path.join(repoRoot, 'package.json')).href },
})

const dist = path.join(path.resolve(baseline), 'dist')
const { Vault } = await import(pathToFileURL(path.join(dist, 'vault', 'index.js')).href)
const { SCRYPT_TEST, computeMac, deriveSubkeys, generateP256KeyPair, zero } = await import(pathToFileURL(path.join(dist, 'crypto', 'index.js')).href)

const T0 = Date.UTC(2026, 5, 1, 9, 0, 0)
const repo = identity => ({ kind: 'repo', identity })
const dir = d => ({ kind: 'path', dir: d })
const glob = pattern => ({ kind: 'glob', pattern })
const ANY = { kind: 'any' }

/**
 * Builds one fixture with 0.3.0's Vault. `build(w)` gets helpers: `w.add(label, name, scopes, {env: text, …},
 * {kind, notes})` creates one record (a temporary unique name first, so same-name records stay separate, then
 * renamed, as test/helpers/authz.ts did in 0.3.0), `w.vault`, `w.key` (the vault key), `w.at(ms)` sets the clock,
 * `w.extra` is merged into the fixture. `edit(file, mac)` may change the saved file; `mac(file)` re-computes its MAC.
 */
async function make({ name, about, passphrase, repoAt = {}, build, edit }) {
  let clock = T0
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-v1-fixture-'))
  const { vault, key } = await Vault.create(Buffer.from(passphrase), { scrypt: SCRYPT_TEST, now: () => clock })
  const records = {}
  const plaintexts = {}
  let serial = 0
  try {
    const extra = {}
    const w = {
      vault,
      key,
      extra,
      at(ms) { clock = ms },
      add(label, secretName, scopes, values, opts = {}) {
        const keys = Object.keys(values)
        if (keys.length === 0) throw new Error(`${label}: no value`)
        const tmpName = `TMP_FIXTURE_${serial++}`
        let rec
        for (const [i, envKey] of keys.entries()) {
          const text = values[envKey]
          rec = i === 0
            ? vault.setValue(tmpName, envKey, Buffer.from(text), { scopes, kind: opts.kind, notes: opts.notes, create: true })
            : vault.setValue(tmpName, envKey, Buffer.from(text), { targetId: rec.id })
        }
        vault.rename(rec.id, secretName)
        records[label] = rec.id
        plaintexts[rec.id] = { ...values }
        return rec
      },
    }
    await build(w)
    const p = path.join(tmp, 'vault.json')
    await vault.save(p, path.join(tmp, 'backups'))
    let file = JSON.parse(await fs.readFile(p, 'utf8'))
    if (edit) {
      const mac = f => {
        const sub = deriveSubkeys(key, f.id)
        try { return computeMac(sub.mac, f) } finally { zero(sub.enc); zero(sub.mac) }
      }
      file = edit(file, mac, { records, plaintexts }) ?? file
    }
    const out = { about, passphrase, records, plaintexts, repoAt, ...extra, vault: file }
    await fs.writeFile(path.join(here, `${name}.json`), JSON.stringify(out, null, 2) + '\n')
    console.log(`wrote ${name}.json (${file.secrets.length} records)`)
  } finally {
    zero(key)
    vault.lock()
    await fs.rm(tmp, { recursive: true, force: true })
  }
}

// (a) The 0.3.0 authorization-matrix world (BASELINE/test/helpers/authz.ts, buildWorld): two repositories, a scratch
// path, `any`, multi-rule records, same-name records, an `all` value, protected environments, defaults.
const REPO_A = 'github.com/acme/app'
const ROOT_A = '/work/app'
const SUB = '/work/app/packages/api'
const REPO_B = 'github.com/acme/other'
const SCRATCH = '/work/scratch'
await make({
  name: 'authz-world',
  about: 'the 0.3.0 authz-matrix world: repos acme/app and acme/other, path:/work/scratch, any, MULTI and PAIR on several rules, same-name DB_URL/SENTRY_DSN/LEGACY, an all value, prod and dr protected, defaults repo:A and repo:B → dev',
  passphrase: 'matrix: correct horse battery',
  repoAt: {
    '/work': null,
    [ROOT_A]: REPO_A,
    [SUB]: REPO_A,
    [`${SUB}/src`]: REPO_A,
    [SCRATCH]: null,
  },
  build(w) {
    w.vault.upsertEnvironment({ name: 'qa', protected: false })
    w.vault.upsertEnvironment({ name: 'dr', protected: true })
    const recs = {
      DB_A: ['DB_URL', [repo(REPO_A)], ['dev', 'prod']],
      DB_B: ['DB_URL', [repo(REPO_B)], ['dev']],
      SHARED: ['SHARED', [ANY], ['all']],
      SCRATCH: ['SCRATCH_TOKEN', [dir(SCRATCH)], ['dev']],
      API: ['API_TOKEN', [repo(REPO_A)], ['dev', 'staging']],
      STRIPE: ['STRIPE_KEY', [repo(REPO_A)], ['dev', 'prod']],
      BTOK: ['B_TOKEN', [repo(REPO_B)], ['dev']],
      SENTRY_A: ['SENTRY_DSN', [repo(REPO_A)], ['dev']],
      SENTRY_B: ['SENTRY_DSN', [repo(REPO_B)], ['dev']],
      MULTI: ['MULTI', [repo(REPO_A), dir(ROOT_A), dir(SUB), dir(`${SUB}/src`), glob(`${ROOT_A}/**`), dir('/work'), repo(REPO_B), dir(SCRATCH), ANY], ['dev']],
      PAIR: ['PAIR', [repo(REPO_A), dir(SCRATCH)], ['dev']],
      LEGACY_1: ['LEGACY', [repo(REPO_A)], ['dev']],
      LEGACY_2: ['LEGACY', [dir(ROOT_A)], ['dev', 'prod']],
    }
    for (const [k, [name, scopes, envs]] of Object.entries(recs)) {
      w.add(k, name, scopes, Object.fromEntries(envs.map(e => [e, `${k}:${e}`])))
    }
    w.vault.setDefault(repo(REPO_A), 'dev')
    w.vault.setDefault(repo(REPO_B), 'dev')
  },
})

// (b) The 0.3 SPEC walkthrough (BASELINE/SPEC.md §18): ~/me/cleavr/app with repo secrets, a file secret,
// `secrets add OPENAI_API_KEY --all --scope any`, an import into dev, and `secrets env default dev` for the repo.
const CLEAVR = 'github.com/cleavr/app'
await make({
  name: 'walkthrough',
  about: 'the 0.3 SPEC walkthrough: repo:github.com/cleavr/app secrets in dev and staging, a file secret, OPENAI_API_KEY --all --scope any, an import into dev, default dev for the repo',
  passphrase: 'walkthrough: correct horse battery',
  build(w) {
    let t = T0
    const tick = () => { t += 60_000; w.at(t) }
    tick(); w.add('DATABASE_URL', 'DATABASE_URL', [repo(CLEAVR)], { dev: 'postgres://dev:pw@localhost/app' })
    tick(); w.add('STRIPE_KEY', 'STRIPE_KEY', [repo(CLEAVR)], { staging: 'sk_test_walkthrough_0123456789' }, { notes: 'test-mode key, rotate in March' })
    tick(); w.add('GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_APPLICATION_CREDENTIALS', [repo(CLEAVR)],
      { dev: '{"type":"service_account","project_id":"cleavr-dev","private_key_id":"0123456789abcdef"}\n' }, { kind: 'file' })
    tick(); w.add('OPENAI_API_KEY', 'OPENAI_API_KEY', [ANY], { all: 'sk-proj-walkthrough-0123456789' })
    tick(); w.add('REDIS_URL', 'REDIS_URL', [repo(CLEAVR)], { dev: 'redis://localhost:6379/0' })
    tick(); w.add('SENTRY_DSN', 'SENTRY_DSN', [repo(CLEAVR)], { dev: 'https://abc123@o1.ingest.sentry.io/42' })
    tick(); w.add('NEXT_PUBLIC_API_URL', 'NEXT_PUBLIC_API_URL', [repo(CLEAVR)], { dev: 'http://localhost:3000/api' })
    tick(); w.vault.setDefault(repo(CLEAVR), 'dev')
  },
})

// (c) An empty vault: setup and nothing else.
await make({
  name: 'empty',
  about: 'an empty 0.3 vault: secrets setup and nothing else',
  passphrase: 'empty: correct horse battery',
  build() {},
})

// (d) Shadowed `all` values (one in a repo project, one in the catch-all), a partly used `all`, a default whose scope
// has no records, a glob: record, inject_as, and a v1 environment named v1-all (so the kept value goes to v1-all-2).
const HOME = '/Users/fixture'
const SHOP = 'github.com/fixture/shop'
await make({
  name: 'edge',
  about: 'shadowed all values (repo project and catch-all), a partly used all, a default whose scope has no records, a glob: record, inject_as on qa, a v1 environment named v1-all, non-default settings, an se protector (software key seTestKey)',
  passphrase: 'edge: correct horse battery',
  repoAt: { [`${HOME}/src`]: null },
  build(w) {
    w.vault.upsertEnvironment({ name: 'qa', protected: false, inject_as: 'APP_ENV' })
    w.vault.upsertEnvironment({ name: 'v1-all', protected: false })
    const every = label => ({ dev: `${label}:dev`, staging: `${label}:staging`, prod: `${label}:prod`, qa: `${label}:qa`, 'v1-all': `${label}:v1-all`, all: `${label}:all` })
    w.add('SHADOWED', 'SHADOWED', [repo(SHOP)], every('SHADOWED'))
    w.add('PARTIAL', 'PARTIAL', [repo(SHOP)], { dev: 'PARTIAL:dev', all: 'PARTIAL:all' })
    w.add('SHOP_ONLY', 'SHOP_ONLY', [repo(SHOP)], { staging: 'SHOP_ONLY:staging' })
    w.add('ANY_SHADOWED', 'ANY_SHADOWED', [ANY], every('ANY_SHADOWED'))
    w.add('GLOBBED', 'GLOBBED', [glob(`${HOME}/src/**/scratch`)], { dev: 'GLOBBED:dev' })
    w.vault.setDefault(dir(`${HOME}/nowhere`), 'staging')
    w.vault.setDefault(repo(SHOP), 'qa')
    w.vault.updateSettings({ lock_on_sleep: false, agent_idle_minutes: 45, clipboard_clear_seconds: 12 })
    // A software P-256 key stands in for the Secure Enclave key (as 0.3.0's own tests did): the migration must keep
    // the protector, so the same Touch ID key still opens the vault.
    const se = generateP256KeyPair()
    w.vault.addSecureEnclaveProtector(w.key, Buffer.concat([Buffer.from('FAKE1:'), se.privateKey]).toString('base64'), se.publicKey)
    w.extra.seTestKey = se.privateKey.toString('base64')
  },
})

// (e) A record added in 0.3 from a home-like directory with no repository there (hereRule → path:/Users/fixture), next
// to a repo record: in v2 that path project takes over every repository under it (path_shadows_repos).
await make({
  name: 'home',
  about: 'a record added from the home directory /Users/fixture (no repo there: path:/Users/fixture) next to a repo record',
  passphrase: 'home: correct horse battery',
  repoAt: { [HOME]: null },
  build(w) {
    w.add('HOME_TOKEN', 'HOME_TOKEN', [dir(HOME)], { dev: 'HOME_TOKEN:dev-0123456789' })
    w.add('API_KEY', 'API_KEY', [repo('github.com/fixture/api')], { dev: 'API_KEY:dev-0123456789' })
  },
})

// (f) The ambiguous cases of ARCHITECTURE §4.1: name collisions between groups (M2, with moves and a -2 suffix, and a
// path project named like the catch-all), same-name collisions inside one project with each tie-break of M5 (own
// before all, fewer rules, older created_at, record id) and a suffix that skips a taken name, a multi-scope record,
// a nested path project inside a repo that has its own project, a record without values and a default naming a
// removed environment (both by editing the saved file), and a catch-all name the repo project already has.
const API = 'github.com/acme/api'
const OTHER_API = 'gitlab.com/other/api'
await make({
  name: 'ambiguous',
  about: 'M2 name collisions, M5 same-name collisions with every tie-break, multi-scope, nested path project, no_values, a default naming a removed environment, a catch-all name the project already has',
  passphrase: 'ambiguous: correct horse battery',
  repoAt: { '/srv/acme/api': API, '/srv/api': null, '/srv/global': null },
  build(w) {
    w.vault.upsertEnvironment({ name: 'qa', protected: false })
    w.add('API_DB', 'DB_URL', [repo(API)], { dev: 'API_DB:dev', staging: 'API_DB:staging' })
    w.add('OTHER_DB', 'DB_URL', [repo(OTHER_API)], { dev: 'OTHER_DB:dev' })
    w.add('SRV_API', 'SRV_TOKEN', [dir('/srv/api')], { dev: 'SRV_API:dev' })
    w.add('NESTED', 'NESTED_TOKEN', [dir('/srv/acme/api')], { dev: 'NESTED:dev' })
    w.add('GLOBAL_DIR', 'GLOBAL_DIR_TOKEN', [dir('/srv/global')], { dev: 'GLOBAL_DIR:dev' })
    // M5, own before all: DUP own in dev (kept) and DUP all (→ DUP_3 in dev: DUP_2 is taken by its own record).
    w.add('DUP_OWN', 'DUP', [repo(API)], { dev: 'DUP_OWN:dev' })
    w.add('DUP_ALL', 'DUP', [repo(API)], { all: 'DUP_ALL:all' })
    w.add('DUP_2', 'DUP_2', [repo(API)], { dev: 'DUP_2:dev' })
    // M5, fewer rules: TIE on one rule keeps the name, TIE on two rules (also multi_scope) becomes TIE_2.
    w.add('TIE_MULTI', 'TIE', [repo(API), dir('/srv/api')], { dev: 'TIE_MULTI:dev' })
    w.add('TIE_ONE', 'TIE', [repo(API)], { dev: 'TIE_ONE:dev' })
    // M5, older created_at: OLD created first keeps the name.
    w.at(T0 + 60_000)
    w.add('OLD_NEWER', 'OLD', [repo(API)], { staging: 'OLD_NEWER:staging' })
    w.at(T0)
    w.add('OLD_OLDER', 'OLD', [repo(API)], { staging: 'OLD_OLDER:staging' })
    // M5, record id: same kind of value, rules and created_at.
    w.add('ID_X', 'ID_TIE', [repo(API)], { qa: 'ID_X:qa' })
    w.add('ID_Y', 'ID_TIE', [repo(API)], { qa: 'ID_Y:qa' })
    // The catch-all: DUP in dev is already in acme/api (not copied there), GLOBAL_KEY is copied everywhere.
    w.add('GLOBAL_DUP', 'DUP', [ANY], { dev: 'GLOBAL_DUP:dev' })
    w.add('GLOBAL_KEY', 'GLOBAL_KEY', [ANY], { prod: 'GLOBAL_KEY:prod' })
    // Placeholder record turned into a record without values by the edit below.
    w.add('NO_VALUES', 'NO_VALUES', [repo(API)], { dev: 'removed' })
    w.vault.setDefault(repo(API), 'staging')
    w.vault.setDefault(repo(OTHER_API), 'qa')
  },
  edit(file, mac, { records, plaintexts }) {
    const id = records.NO_VALUES
    file.secrets.find(s => s.id === id).values = {}
    plaintexts[id] = {}
    file.defaults.push({ scope: dir('/srv/api'), env: 'gone' })
    file.mac = mac(file)
    return file
  },
})
