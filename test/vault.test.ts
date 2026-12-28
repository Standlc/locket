/**
 * Vault format 2 (ARCHITECTURE §3): round trips, every invariant of §3 rejected, the settings limits of invariant 8,
 * AAD binding (a ciphertext moved to another entry, environment or project → tampered), the MAC over projects and
 * settings, re-encryption on environment rename and copy, backups and protectors.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import fs from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto'
import {
  Vault, purgeBackups, readVaultFile, vaultFileProblem,
  writeVaultFile,
} from '../src/vault/index.js'
import {
  IDENTITY_AAD_V2, SCRYPT_TEST, computeMac, decryptWithAad, deriveSubkeys, ecdhSharedSecret,
  entryAad, generateP256KeyPair, seWrap, verifyMac,
} from '../src/crypto/index.js'
import { requestSchema, settingsSchema } from '../src/schemas.js'
import { PROTOCOL_VERSION } from '../src/protocol.js'
import { pathsFor } from '../src/paths.js'
import {
  DEFAULT_SETTINGS, MAX_AGENT_EXECUTABLES, MAX_AGENT_MARKERS, MAX_VALUE_BYTES, NESTED_MARKER, SEEDED_ENVIRONMENTS,
  SecretsError, TOKEN_ENV,
} from '../src/types.js'
import type { Entry, PassphraseProtector, Project, ScopeRule, SecureEnclaveProtector, VaultFile } from '../src/types.js'

const PW = Buffer.from('correct horse battery staple')
const REPO: ScopeRule = { kind: 'repo', identity: 'github.com/acme/app' }
const WEB: ScopeRule = { kind: 'repo', identity: 'github.com/acme/web' }
const DIR: ScopeRule = { kind: 'repo', identity: 'dir:/Users/me/scratch/.git' }

let home: string
let vaultPath: string
let backupsDir: string
let clock = Date.UTC(2026, 0, 1, 12, 0, 0, 0)
const now = () => clock
const tick = (ms = 1000) => { clock += ms }

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ls-'))
  const p = pathsFor(home)
  vaultPath = p.vault
  backupsDir = p.backups
})

afterEach(async () => {
  await fs.rm(home, { recursive: true, force: true })
})

function expectSecretsError(fn: () => unknown, code: string): SecretsError {
  let caught: unknown
  try {
    fn()
  } catch (e) {
    caught = e
  }
  expect(caught, `expected SecretsError(${code})`).toBeInstanceOf(SecretsError)
  expect((caught as SecretsError).code).toBe(code)
  return caught as SecretsError
}

async function expectSecretsErrorAsync(p: Promise<unknown>, code: string): Promise<SecretsError> {
  let caught: unknown
  try {
    await p
  } catch (e) {
    caught = e
  }
  expect(caught, `expected SecretsError(${code})`).toBeInstanceOf(SecretsError)
  expect((caught as SecretsError).code).toBe(code)
  return caught as SecretsError
}

async function fresh(): Promise<{ vault: Vault; key: Buffer }> {
  return Vault.create(PW, { scrypt: SCRYPT_TEST, now })
}

/** Create, save once, return the vault and its key. */
async function saved(): Promise<{ vault: Vault; key: Buffer }> {
  const v = await fresh()
  await v.vault.save(vaultPath, backupsDir)
  return v
}

async function editOnDisk(mutate: (f: VaultFile) => void): Promise<void> {
  const file = JSON.parse(await fs.readFile(vaultPath, 'utf8')) as VaultFile
  mutate(file)
  await fs.writeFile(vaultPath, JSON.stringify(file, null, 2) + '\n')
}

async function mode(p: string): Promise<number> {
  return (await fs.stat(p)).mode & 0o777
}

async function reopen(key: Buffer): Promise<Vault> {
  const v = new Vault(await readVaultFile(vaultPath), { now })
  v.unlock(key)
  return v
}

/** The project `api` (REPO), created on first use, with `staging` added next to the seeded `prod`. */
function api(vault: Vault): Project {
  const existing = vault.file.projects.find(p => p.name === 'api')
  if (existing !== undefined) return existing
  const p = vault.addProject('api', [REPO])
  vault.addEnvironment(p.id, { name: 'staging' })
  return vault.project(p.id)!
}

/** Add NAME = text to api [prod]. */
function put(vault: Vault, name: string, text: string, env = 'prod'): Entry {
  return vault.setEntry(api(vault).id, env, name, Buffer.from(text), { replace: false }).entry
}

/** The plaintext of api [env] NAME. */
function get(vault: Vault, name: string, env = 'prod'): string {
  const p = api(vault)
  return vault.decrypt(p.id, vault.entry(p.id, env, name)!).toString()
}

describe('Vault.create', () => {
  it('returns an unlocked format-2 vault: no projects, DEFAULT_SETTINGS, revision 0, a verifying mac', async () => {
    const { vault, key } = await fresh()
    const f = vault.file
    expect(vault.isUnlocked).toBe(true)
    expect(f.format).toBe(2)
    expect(f.revision).toBe(0)
    expect(f.projects).toEqual([])
    expect(f.settings).toEqual(DEFAULT_SETTINGS)
    expect(f.settings.agent_executables).not.toBe(DEFAULT_SETTINGS.agent_executables)
    expect(f.created_at).toBe(new Date(clock).toISOString())
    expect(f.protectors.map(p => p.type)).toEqual(['passphrase'])
    expect(Object.keys(f).sort()).toEqual(['created_at', 'format', 'id', 'identity', 'mac', 'projects', 'protectors', 'revision', 'settings'])
    expect(vaultFileProblem(f)).toBeNull()
    expect(verifyMac(deriveSubkeys(key, f.id).mac, f)).toBe(true)
  })

  it('creates an X25519 identity whose private key is under K_enc with IDENTITY_AAD_V2 (not the v1 AAD)', async () => {
    const { vault, key } = await fresh()
    const sub = deriveSubkeys(key, vault.file.id)
    const priv = decryptWithAad(sub.enc, vault.file.identity.private_key, Buffer.from(IDENTITY_AAD_V2))
    expect(priv).toHaveLength(32)
    expectSecretsError(() => decryptWithAad(sub.enc, vault.file.identity.private_key, Buffer.from('__identity__\0\0v1')), 'tampered')
    const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), priv])
    const spki = createPublicKey(createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' })).export({ type: 'spki', format: 'der' })
    expect(spki.subarray(-32).toString('base64')).toBe(vault.file.identity.public_key)
  })

  it('the passphrase protector unwraps to the returned key', async () => {
    const { vault, key } = await fresh()
    expect((await vault.tryPassphrase(PW))!.equals(key)).toBe(true)
  })

  it('needs a clock for timestamps (no Date.now in the vault module)', async () => {
    await expectSecretsErrorAsync(Vault.create(PW, { scrypt: SCRYPT_TEST }), 'internal')
  })
})

describe('readVaultFile', () => {
  it('ENOENT → no_vault with the pinned message and hint', async () => {
    const err = await expectSecretsErrorAsync(readVaultFile(vaultPath), 'no_vault')
    expect(err.message).toBe('no vault; run `locket setup`')
    expect(err.hints).toEqual(['locket setup'])
  })

  it('garbage, non-vault JSON, extra keys and bad field types → io "not a vault file"', async () => {
    for (const raw of ['{ not json', '"a string"', '{}', '[]', '{"format": 3}', '{"format": 1}']) {
      await fs.writeFile(vaultPath, raw)
      expect((await expectSecretsErrorAsync(readVaultFile(vaultPath), 'io')).message).toBe('not a vault file')
    }
    const edits: ((f: VaultFile) => void)[] = [
      f => { (f as unknown as Record<string, unknown>)['extra'] = 1 },
      f => { (f as unknown as Record<string, unknown>)['environments'] = [] },
      f => { f.revision = -1 },
      f => { (f.projects as unknown[]).push({ id: 'x' }) },
      f => { (f.settings as unknown as Record<string, unknown>)['agent_executables'] = 'claude' },
    ]
    for (const edit of edits) {
      await saved()
      await editOnDisk(edit)
      expect((await expectSecretsErrorAsync(readVaultFile(vaultPath), 'io')).message).toBe('not a vault file')
    }
  })

  it('a directory at the vault path → io', async () => {
    await fs.mkdir(vaultPath)
    await expectSecretsErrorAsync(readVaultFile(vaultPath), 'io')
  })

  it('returns the file unchanged: re-serialising it reproduces the bytes on disk and the mac verifies', async () => {
    const { vault, key } = await saved()
    put(vault, 'A', 'alpha')
    vault.updateEntry(api(vault).id, 'prod', 'A', { notes: 'n' })
    vault.setDefault(api(vault).id, 'staging')
    await vault.save(vaultPath, backupsDir)
    const raw = await fs.readFile(vaultPath, 'utf8')
    const parsed = await readVaultFile(vaultPath)
    expect(JSON.stringify(parsed, null, 2) + '\n').toBe(raw)
    expect(parsed).toEqual(vault.file)
    const reopened = new Vault(parsed, { now })
    expect(() => reopened.unlock(key)).not.toThrow()
  })
})

describe('§3 invariants: each one rejected on read', () => {
  const ID2 = '00000000-0000-4000-8000-0000000000b2'
  const ID3 = '00000000-0000-4000-8000-0000000000b3'

  /** A saved vault with two projects (api: prod, staging, default staging, two entries; web), and its bytes. */
  async function base(): Promise<string> {
    const { vault } = await saved()
    put(vault, 'A', 'alpha')
    put(vault, 'B', 'beta', 'staging')
    vault.setDefault(api(vault).id, 'staging')
    vault.addProject('web', [WEB])
    await vault.save(vaultPath, backupsDir)
    return fs.readFile(vaultPath, 'utf8')
  }

  const cases: [string, (f: VaultFile) => void][] = [
    ['1. two passphrase protectors', f => { f.protectors.push({ ...f.protectors[0]! }) }],
    ['2. project ids not unique', f => { f.projects[1]!.id = f.projects[0]!.id }],
    ['2. entry ids not unique across projects', f => {
      f.projects[1]!.entries.push({ ...f.projects[0]!.entries[0]! })
    }],
    ['2. entry ids not unique in a project', f => { f.projects[0]!.entries[1]!.id = f.projects[0]!.entries[0]!.id }],
    ['3. invalid project name', f => { f.projects[1]!.name = '.web' }],
    ['3. invalid project name (slash at the end)', f => { f.projects[1]!.name = 'web/' }],
    ['3. invalid project name (too long)', f => { f.projects[1]!.name = 'w'.repeat(101) }],
    ['3. project names equal case-insensitively', f => { f.projects[1]!.name = 'API' }],
    ['4. a project without a scope rule', f => { f.projects[1]!.scopes = [] }],
    ['4. a rule in two projects', f => { f.projects[1]!.scopes = [{ ...REPO }] }],
    ['4. a rule twice in one project', f => { f.projects[1]!.scopes.push({ ...WEB }) }],
    ['4. any in two projects', f => { f.projects[0]!.scopes.push({ kind: 'any' }); f.projects[1]!.scopes.push({ kind: 'any' }) }],
    ['5. environment name not ENV_NAME_RE', f => { f.projects[1]!.environments[0]!.name = 'Prod' }],
    ['5. environment name reserved', f => { f.projects[1]!.environments.push({ name: 'all' }) }],
    ['5. environment twice in a project', f => { f.projects[1]!.environments.push({ name: 'prod' }) }],
    ['5. inject_as not NAME_RE', f => { f.projects[1]!.environments[0]!.inject_as = '1APP' }],
    ['5. inject_as is NESTED_MARKER', f => { f.projects[1]!.environments[0]!.inject_as = NESTED_MARKER }],
    ['5. inject_as is the format-2 reserved token name', f => { f.projects[1]!.environments[0]!.inject_as = TOKEN_ENV }],
    ['6. default_env not an environment of the project', f => { f.projects[1]!.default_env = 'staging' }],
    ['7. entry in an environment the project lacks', f => { f.projects[0]!.entries[0]!.env = 'dev' }],
    ['7. (env, name) twice', f => { f.projects[0]!.entries[1]!.env = 'prod'; f.projects[0]!.entries[1]!.name = 'A' }],
    ['7. entry name not NAME_RE', f => { f.projects[0]!.entries[0]!.name = 'A-B' }],
    ['7. entry name with the reserved prefix', f => { f.projects[0]!.entries[0]!.name = '__LOCKET_X' }],
    ['schema: an entry with an unknown key', f => { (f.projects[0]!.entries[0] as unknown as Record<string, unknown>)['protected'] = true }],
    ['schema: an entry id that is not a uuid', f => { f.projects[0]!.entries[0]!.id = 'x' }],
    ['schema: an environment with protected (format 1 shape)', f => { (f.projects[0]!.environments[0] as unknown as Record<string, unknown>)['protected'] = false }],
    ['schema: a project id that is not a uuid', f => { f.projects[0]!.id = ID2.slice(1) }],
  ]

  for (const [name, edit] of cases) {
    it(name, async () => {
      const good = await base()
      const file = JSON.parse(good) as VaultFile
      expect(vaultFileProblem(file)).toBeNull()
      edit(file)
      expect(vaultFileProblem(file)).not.toBeNull()
      await fs.writeFile(vaultPath, JSON.stringify(file))
      expect((await expectSecretsErrorAsync(readVaultFile(vaultPath), 'io')).message).toBe('not a vault file')
      // v2 never writes a file it would not read.
      await expectSecretsErrorAsync(writeVaultFile(path.join(home, 'other.json'), file, backupsDir, clock), 'internal')
    })
  }

  it('what stays valid: same entry name in two environments, same name in two projects, distinct ids', async () => {
    const good = await base()
    const file = JSON.parse(good) as VaultFile
    file.projects[0]!.entries[1]!.name = 'A'      // A in prod and A in staging
    file.projects[1]!.entries.push({ ...file.projects[0]!.entries[0]!, id: ID3 })   // A in web [prod]
    file.projects[1]!.default_env = 'prod'
    file.projects[1]!.environments[0]!.inject_as = 'APP_ENV'
    expect(vaultFileProblem(file)).toBeNull()
  })

  it('names the offending item in vaultFileProblem, never a value', async () => {
    const file = JSON.parse(await base()) as VaultFile
    file.projects[1]!.name = 'API'
    expect(vaultFileProblem(file)).toBe('project name API appears twice')
    const f2 = JSON.parse(await fs.readFile(vaultPath, 'utf8')) as VaultFile
    f2.projects[1]!.scopes = [{ ...REPO }]
    expect(vaultFileProblem(f2)).toBe('repo:github.com/acme/app belongs to projects api and web')
  })
})

describe('§3 invariant 8: settings limits', () => {
  const S = (patch: Record<string, unknown>) => ({ ...DEFAULT_SETTINGS, ...patch })
  const ok = (patch: Record<string, unknown>) => expect(settingsSchema.safeParse(S(patch)).success, JSON.stringify(patch)).toBe(true)
  const bad = (patch: Record<string, unknown>) => expect(settingsSchema.safeParse(S(patch)).success, JSON.stringify(patch)).toBe(false)

  it('idle 1..100000 and clipboard 1..3600, integers', () => {
    ok({ agent_idle_minutes: 1 }); ok({ agent_idle_minutes: 100000 })
    bad({ agent_idle_minutes: 0 }); bad({ agent_idle_minutes: 100001 }); bad({ agent_idle_minutes: 1.5 })
    ok({ clipboard_clear_seconds: 1 }); ok({ clipboard_clear_seconds: 3600 })
    bad({ clipboard_clear_seconds: 0 }); bad({ clipboard_clear_seconds: 3601 })
  })

  it('agent_executables: NAME or NAME:/FRAGMENT, at most MAX_AGENT_EXECUTABLES, no duplicates', () => {
    ok({ agent_executables: [] })
    ok({ agent_executables: ['claude', 'claude:/.local/share/claude/versions/', 'x'.repeat(64), `n:/${'f'.repeat(199)}`, 'my agent'] })
    ok({ agent_executables: Array.from({ length: MAX_AGENT_EXECUTABLES }, (_, i) => `a${i}`) })
    bad({ agent_executables: Array.from({ length: MAX_AGENT_EXECUTABLES + 1 }, (_, i) => `a${i}`) })
    for (const entry of ['', 'a/b', 'x'.repeat(65), 'a:', 'a:x', 'a:/', `a:/${'f'.repeat(200)}`, ':/frag', 'tab\there', 'é', 'a:/x\n']) {
      bad({ agent_executables: [entry] })
    }
    bad({ agent_executables: ['claude', 'claude'] })
    bad({ agent_executables: 'claude' })
  })

  it('agent_env_markers: NAME or NAME=VALUE, at most MAX_AGENT_MARKERS (32), no duplicates', () => {
    expect(MAX_AGENT_MARKERS).toBe(32)
    ok({ agent_env_markers: [] })
    ok({ agent_env_markers: ['CLAUDECODE=1', 'AI_AGENT', 'A=', `B=${'v'.repeat(256)}`, 'C=a b=c'] })
    ok({ agent_env_markers: Array.from({ length: 32 }, (_, i) => `M${i}`) })
    bad({ agent_env_markers: Array.from({ length: 33 }, (_, i) => `M${i}`) })
    for (const entry of ['', '1A', 'A-B', '=x', `A=${'v'.repeat(257)}`, 'A=\u0001', 'A=é']) bad({ agent_env_markers: [entry] })
    bad({ agent_env_markers: ['AI_AGENT', 'AI_AGENT'] })
  })

  it('a file with settings out of range is not a vault file; DEFAULT_SETTINGS pass', async () => {
    expect(settingsSchema.safeParse(DEFAULT_SETTINGS).success).toBe(true)
    await saved()
    const good = await fs.readFile(vaultPath, 'utf8')
    const edits: ((f: VaultFile) => void)[] = [
      f => { f.settings.agent_idle_minutes = 0 },
      f => { f.settings.clipboard_clear_seconds = 3601 },
      f => { f.settings.agent_executables = ['a/b'] },
      f => { f.settings.agent_env_markers = ['AI_AGENT', 'AI_AGENT'] },
      f => { delete (f.settings as unknown as Record<string, unknown>)['agent_env_markers'] },
      f => { (f.settings as unknown as Record<string, unknown>)['extra'] = true },
    ]
    for (const edit of edits) {
      await fs.writeFile(vaultPath, good)
      await editOnDisk(edit)
      await expectSecretsErrorAsync(readVaultFile(vaultPath), 'io')
    }
  })

  it('updateSettings merges a valid patch and rejects bad values or unknown keys (invalid_request), changing nothing', async () => {
    const { vault } = await saved()
    vault.updateSettings({ agent_idle_minutes: 7, agent_executables: ['myagent'] })
    expect(vault.settings()).toEqual({ ...DEFAULT_SETTINGS, agent_idle_minutes: 7, agent_executables: ['myagent'] })
    const before = JSON.stringify(vault.file)
    expectSecretsError(() => vault.updateSettings({ agent_idle_minutes: 0 }), 'invalid_request')
    expectSecretsError(() => vault.updateSettings({ agent_env_markers: ['1A'] }), 'invalid_request')
    expectSecretsError(() => vault.updateSettings({ nope: 1 } as never), 'invalid_request')
    expect(JSON.stringify(vault.file)).toBe(before)
    // settings() is a copy.
    vault.settings().agent_executables.push('x')
    expect(vault.settings().agent_executables).toEqual(['myagent'])
  })
})

describe('writeVaultFile and backups', () => {
  it('creates the parent 0700 and the file 0600, leaves no temp files, and makes no backup on first write', async () => {
    const nested = path.join(home, 'deeper', 'still')
    const p = pathsFor(nested)
    const { vault } = await fresh()
    await writeVaultFile(p.vault, vault.file, p.backups, clock)
    expect(await mode(nested)).toBe(0o700)
    expect(await mode(p.vault)).toBe(0o600)
    expect(await fs.readdir(nested)).toEqual(['vault.json'])
    await expect(fs.stat(p.backups)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('backs up the previous file (0600, exact bytes) with the pinned name and caps backups at the newest 5', async () => {
    const { vault } = await saved()
    const seen: string[] = []
    for (let i = 0; i < 7; i++) {
      const before = await fs.readFile(vaultPath, 'utf8')
      tick(1000)
      const ts = new Date(clock).toISOString().replace(/[:.]/g, '-')
      const expectedName = `vault-${ts}-${process.pid}.json`
      await vault.save(vaultPath, backupsDir)
      seen.push(expectedName)
      expect(await fs.readFile(path.join(backupsDir, expectedName), 'utf8')).toBe(before)
      expect(await mode(path.join(backupsDir, expectedName))).toBe(0o600)
    }
    expect(await mode(backupsDir)).toBe(0o700)
    const names = (await fs.readdir(backupsDir)).sort()
    expect(names).toEqual(seen.slice(-5).sort())
  })

  it('purgeBackups deletes vault-*.json, nothing else, and tolerates a missing directory', async () => {
    await expect(purgeBackups(backupsDir)).resolves.toBeUndefined()
    await fs.mkdir(backupsDir, { recursive: true })
    await fs.writeFile(path.join(backupsDir, 'vault-extra.json'), '{}')
    const { vault } = await fresh()
    for (let i = 0; i < 3; i++) { tick(); await vault.save(vaultPath, backupsDir) }
    await fs.writeFile(path.join(backupsDir, 'README.txt'), 'not a backup')
    expect(await fs.readdir(backupsDir)).toHaveLength(4)
    await purgeBackups(backupsDir)
    expect(await fs.readdir(backupsDir)).toEqual(['README.txt'])
    expect(await fs.readFile(vaultPath, 'utf8')).toContain('"format": 2')
  })

  it('writing the same object twice produces identical bytes; an unwritable directory → io and no temp file', async () => {
    const { vault } = await fresh()
    const a = path.join(home, 'a.json')
    const b = path.join(home, 'b.json')
    await writeVaultFile(a, vault.file, backupsDir, clock)
    await writeVaultFile(b, vault.file, backupsDir, clock)
    expect((await fs.readFile(a)).equals(await fs.readFile(b))).toBe(true)
    const roDir = path.join(home, 'ro')
    await fs.mkdir(roDir, { mode: 0o500 })
    await fs.chmod(roDir, 0o500)
    try {
      await expectSecretsErrorAsync(writeVaultFile(path.join(roDir, 'vault.json'), vault.file, backupsDir, clock), 'io')
    } finally {
      await fs.chmod(roDir, 0o700)
    }
    expect(await fs.readdir(roDir)).toEqual([])
  })
})

describe('unlock / lock / tryPassphrase', () => {
  it('authenticates legacy file tags before converting them, preserves bytes, and persists only on normal save', async () => {
    const { vault, key } = await saved()
    const project = api(vault)
    const bytes = Buffer.from([0, 255, 0x61, 10, 0x62])
    const entry = vault.setEntry(project.id, 'prod', 'LEGACY', bytes, { replace: false }).entry
    entry.kind = 'file' // Simulate a vault written by a previous version, with its authentic MAC.
    await vault.save(vaultPath, backupsDir)
    const original = await fs.readFile(vaultPath, 'utf8')
    const originalFile = JSON.parse(original) as VaultFile
    const cipher = structuredClone(entry.value)
    const opened = new Vault(await readVaultFile(vaultPath), { now })
    expect(opened.entry(project.id, 'prod', 'LEGACY')!.kind).toBe('file')
    expectSecretsError(() => opened.unlock(Buffer.alloc(32, 7)), 'tampered')
    expect(opened.entry(project.id, 'prod', 'LEGACY')!.kind).toBe('file')
    opened.unlock(key)
    const converted = opened.entry(project.id, 'prod', 'LEGACY')!
    expect(converted.kind).toBe('value')
    expect(converted.value).toEqual(cipher)
    expect(opened.decrypt(project.id, converted)).toEqual(bytes)
    expect(opened.file.revision).toBe(originalFile.revision)
    expect(await fs.readFile(vaultPath, 'utf8')).toBe(original)
    opened.lock()
    expect(() => opened.unlock(key)).not.toThrow()
    tick()
    await opened.save(vaultPath, backupsDir)
    const persisted = await readVaultFile(vaultPath)
    expect(persisted.projects[0]!.entries[0]!.kind).toBe('value')
    expect(persisted.projects[0]!.entries[0]!.value).toEqual(cipher)
    expect(persisted.revision).toBe(originalFile.revision + 1)
    const backups = await fs.readdir(backupsDir)
    expect(await Promise.all(backups.map(name => fs.readFile(path.join(backupsDir, name), 'utf8')))).toContain(original)
    const reread = new Vault(persisted, { now })
    reread.unlock(key)
    expect(reread.decrypt(project.id, reread.entry(project.id, 'prod', 'LEGACY')!)).toEqual(bytes)
  })

  it('unlock verifies the mac, does not retain the key, and lock drops the subkeys', async () => {
    const { vault, key } = await saved()
    put(vault, 'A', 'alpha')
    await vault.save(vaultPath, backupsDir)
    const reopened = new Vault(await readVaultFile(vaultPath), { now })
    expect(reopened.isUnlocked).toBe(false)
    reopened.unlock(Buffer.from(key))
    expect(get(reopened, 'A')).toBe('alpha')
    reopened.lock()
    expect(reopened.isUnlocked).toBe(false)
    expectSecretsError(() => get(reopened, 'A'), 'internal')
    reopened.lock()
    expectSecretsError(() => reopened.unlock(Buffer.alloc(32, 7)), 'tampered')
    expect(reopened.isUnlocked).toBe(false)
  })

  it('the MAC covers projects, scopes, environments, entries and settings: any edit on disk → tampered', async () => {
    const { vault, key } = await saved()
    put(vault, 'DATABASE_URL', 'p')
    put(vault, 'DATABASE_URL', 's', 'staging')
    vault.addProject('web', [WEB])
    await vault.save(vaultPath, backupsDir)
    const good = await fs.readFile(vaultPath, 'utf8')
    const edits: ((f: VaultFile) => void)[] = [
      f => { f.projects[0]!.scopes[0] = { kind: 'repo', identity: 'github.com/acme/changed' } },
      f => { f.projects[0]!.name = 'api2' },
      f => { f.projects[0]!.default_env = 'prod' },
      f => { f.projects[0]!.environments[1]!.inject_as = 'APP_ENV' },
      f => { f.projects[0]!.environments.push({ name: 'qa' }) },
      f => { f.projects[0]!.entries[0]!.name = 'OTHER' },
      f => { f.projects[0]!.entries[0]!.kind = 'file' },
      f => { f.projects[0]!.entries[0]!.notes = 'added' },
      f => { f.projects[0]!.entries.pop() },
      f => { f.projects.pop() },
      f => { f.revision = f.revision + 1 },
      f => { f.settings.agent_idle_minutes = 99999 },
      f => { f.settings.agent_executables = [] },
      f => { f.settings.agent_env_markers = ['CLAUDECODE=1'] },
      f => { (f.protectors[0] as PassphraseProtector).N = 1 << 11 },
      f => { f.identity.public_key = Buffer.alloc(32, 1).toString('base64') },
      f => { f.mac = f.mac.slice(0, -4) + 'AAAA' },
    ]
    for (const edit of edits) {
      await fs.writeFile(vaultPath, good)
      await editOnDisk(edit)
      const reopened = new Vault(await readVaultFile(vaultPath), { now })
      expectSecretsError(() => reopened.unlock(key), 'tampered')
    }
    expect(() => new Vault(JSON.parse(good) as VaultFile, { now }).unlock(key)).not.toThrow()
  })

  it('tryPassphrase: right → key, wrong → null, bad protector params on disk → tampered', async () => {
    const { key } = await saved()
    const v = new Vault(await readVaultFile(vaultPath), { now })
    expect((await v.tryPassphrase(PW))!.equals(key)).toBe(true)
    expect(await v.tryPassphrase(Buffer.from('wrong'))).toBeNull()
    await editOnDisk(f => { (f.protectors[0] as PassphraseProtector).N = 1000 })
    await expectSecretsErrorAsync(new Vault(await readVaultFile(vaultPath), { now }).tryPassphrase(PW), 'tampered')
  })

  it('reads that need no key work while locked; every write throws internal while locked and changes nothing', async () => {
    const { vault } = await saved()
    const e = put(vault, 'A', 'a')
    const p = api(vault)
    vault.lock()
    expect(vault.project(p.id)?.name).toBe('api')
    expect(vault.entry(p.id, 'prod', 'A')).toBe(e)
    expect(vault.entry(p.id, 'staging', 'A')).toBeUndefined()
    expect(vault.settings()).toEqual(DEFAULT_SETTINGS)
    const before = JSON.stringify(vault.file)
    const writes: (() => unknown)[] = [
      () => vault.addProject('web', [WEB]),
      () => vault.renameProject(p.id, 'x'),
      () => vault.removeProject(p.id, { deleteEntries: true }),
      () => vault.addEnvironment(p.id, { name: 'qa' }),
      () => vault.updateEnvironment(p.id, 'prod', 'APP_ENV'),
      () => vault.removeEnvironment(p.id, 'staging', { deleteEntries: true }),
      () => vault.renameEnvironment(p.id, 'staging', 'stage'),
      () => vault.setDefault(p.id, 'prod'),
      () => vault.setEntry(p.id, 'prod', 'B', Buffer.from('b'), { replace: false }),
      () => vault.updateEntry(p.id, 'prod', 'A', { notes: 'n' }),
      () => vault.removeEntry(p.id, 'prod', 'A'),
      () => vault.renameEntry(p.id, 'prod', 'A', 'C'),
      () => vault.copyEntry({ projectId: p.id, env: 'prod', name: 'A' }, { projectId: p.id, env: 'staging' }, { replace: false }),
      () => vault.updateSettings({ lock_on_sleep: false }),
      () => vault.decrypt(p.id, e),
    ]
    for (const w of writes) expectSecretsError(w, 'internal')
    await expectSecretsErrorAsync(vault.save(vaultPath, backupsDir), 'internal')
    expect(JSON.stringify(vault.file)).toBe(before)
  })
})

describe('projects', () => {
  it('addProject seeds SEEDED_ENVIRONMENTS (prod), no default, no entries, a uuid and created_at', async () => {
    const { vault } = await saved()
    tick(5000)
    const p = vault.addProject('api', [REPO])
    expect(p.environments).toEqual(SEEDED_ENVIRONMENTS)
    expect(p.environments).not.toBe(SEEDED_ENVIRONMENTS)
    expect(p).not.toHaveProperty('default_env')
    expect(p.entries).toEqual([])
    expect(p.scopes).toEqual([REPO])
    expect(p.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(p.created_at).toBe(new Date(clock).toISOString())
    expect(vault.project(p.id)).toBe(p)
  })

  it('addProject refuses an invalid name, a taken name (case-insensitive), no rules, a malformed or owned rule', async () => {
    const { vault } = await saved()
    vault.addProject('api', [REPO])
    expect(expectSecretsError(() => vault.addProject('.x', [WEB]), 'invalid_name').message).toBe('invalid project name ".x"\nnames: letters, digits, _ . - and /')
    expect(expectSecretsError(() => vault.addProject('API', [WEB]), 'exists').message).toBe('project api already exists')
    expectSecretsError(() => vault.addProject('web', []), 'invalid_request')
    expectSecretsError(() => vault.addProject('web', [{ kind: 'path', dir: '' }]), 'invalid_scope')
    expectSecretsError(() => vault.addProject('web', [{ kind: 'nope' } as unknown as ScopeRule]), 'invalid_scope')
    expect(expectSecretsError(() => vault.addProject('web', [REPO]), 'exists').message).toBe('repo:github.com/acme/app already belongs to project api')
    expect(vault.file.projects.map(p => p.name)).toEqual(['api'])
  })

  it('renameProject keeps the id and every ciphertext; a case change is allowed; taken or invalid names are refused', async () => {
    const { vault } = await saved()
    const e = put(vault, 'A', 'alpha')
    const p = api(vault)
    const ct = e.value.ct
    vault.addProject('web', [WEB])
    vault.renameProject(p.id, 'API')
    expect(vault.project(p.id)!.name).toBe('API')
    vault.renameProject(p.id, 'acme/api')
    expect(vault.entry(p.id, 'prod', 'A')!.value.ct).toBe(ct)
    expect(vault.decrypt(p.id, vault.entry(p.id, 'prod', 'A')!).toString()).toBe('alpha')
    expectSecretsError(() => vault.renameProject(p.id, 'WEB'), 'exists')
    expectSecretsError(() => vault.renameProject(p.id, 'a b'), 'invalid_name')
    expectSecretsError(() => vault.renameProject('nope', 'x'), 'not_found')
  })

  it('removeProject: refused while it has entries unless deleteEntries', async () => {
    const { vault } = await saved()
    put(vault, 'A', 'a')
    const p = api(vault)
    expect(expectSecretsError(() => vault.removeProject(p.id, { deleteEntries: false }), 'invalid_request').message).toBe('api still has 1 entries')
    vault.removeProject(p.id, { deleteEntries: true })
    expect(vault.file.projects).toEqual([])
    const empty = vault.addProject('web', [WEB])
    vault.removeProject(empty.id, { deleteEntries: false })
    expect(vault.file.projects).toEqual([])
  })
})

describe('environments', () => {
  it('addEnvironment appends; validates the name and inject_as; an empty inject_as means none', async () => {
    const { vault } = await saved()
    const p = vault.addProject('api', [REPO])
    vault.addEnvironment(p.id, { name: 'staging', inject_as: 'APP_ENV' })
    vault.addEnvironment(p.id, { name: 'dev', inject_as: '' })
    expect(vault.project(p.id)!.environments).toEqual([{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }, { name: 'dev' }])
    expect(expectSecretsError(() => vault.addEnvironment(p.id, { name: 'staging' }), 'exists').message).toBe('environment staging already exists in api')
    for (const name of ['all', 'Prod', '-x', 'x'.repeat(33), '']) expectSecretsError(() => vault.addEnvironment(p.id, { name }), 'invalid_request')
    for (const injectAs of [NESTED_MARKER, TOKEN_ENV, '1X', '__LOCKET_Y']) {
      expectSecretsError(() => vault.addEnvironment(p.id, { name: 'qa', inject_as: injectAs }), 'invalid_request')
    }
    expectSecretsError(() => vault.addEnvironment('nope', { name: 'qa' }), 'not_found')
  })

  it('updateEnvironment sets or removes inject_as; unknown environment → unknown_env', async () => {
    const { vault } = await saved()
    const p = api(vault)
    vault.updateEnvironment(p.id, 'staging', 'APP_ENV')
    expect(vault.project(p.id)!.environments[1]).toEqual({ name: 'staging', inject_as: 'APP_ENV' })
    vault.updateEnvironment(p.id, 'staging', null)
    expect(vault.project(p.id)!.environments[1]).toEqual({ name: 'staging' })
    expectSecretsError(() => vault.updateEnvironment(p.id, 'qa', 'X'), 'unknown_env')
    expectSecretsError(() => vault.updateEnvironment(p.id, 'staging', TOKEN_ENV), 'invalid_request')
  })

  it('removeEnvironment: refused with entries unless deleteEntries (then removed, sorted names); clears the default', async () => {
    const { vault } = await saved()
    put(vault, 'B', 'b', 'staging')
    put(vault, 'A', 'a', 'staging')
    put(vault, 'A', 'p')
    const p = api(vault)
    vault.setDefault(p.id, 'staging')
    expect(expectSecretsError(() => vault.removeEnvironment(p.id, 'staging', { deleteEntries: false }), 'invalid_request').message)
      .toBe('staging still has 2 entries in api')
    expect(vault.removeEnvironment(p.id, 'staging', { deleteEntries: true })).toEqual(['A', 'B'])
    const after = vault.project(p.id)!
    expect(after.environments).toEqual([{ name: 'prod' }])
    expect(after.entries.map(e => `${e.env}/${e.name}`)).toEqual(['prod/A'])
    expect(after).not.toHaveProperty('default_env')
    expectSecretsError(() => vault.removeEnvironment(p.id, 'staging', { deleteEntries: true }), 'unknown_env')
    vault.addEnvironment(p.id, { name: 'qa' })
    expect(vault.removeEnvironment(p.id, 'qa', { deleteEntries: false })).toEqual([])
  })

  it('setDefault: an environment of the project, or null to clear', async () => {
    const { vault } = await saved()
    const p = api(vault)
    vault.setDefault(p.id, 'staging')
    expect(vault.project(p.id)!.default_env).toBe('staging')
    expectSecretsError(() => vault.setDefault(p.id, 'dev'), 'unknown_env')
    vault.setDefault(p.id, null)
    expect(vault.project(p.id)).not.toHaveProperty('default_env')
  })

  it('renameEnvironment re-encrypts every entry under the new AAD, keeps ids, updated_at, position, inject_as; the default follows', async () => {
    const { vault, key } = await saved()
    const p = api(vault)
    vault.updateEnvironment(p.id, 'staging', 'APP_ENV')
    vault.addEnvironment(p.id, { name: 'dev' })
    const a = put(vault, 'A', 'alpha', 'staging')
    const updatedAt = a.value.updated_at
    tick(60_000)
    const b = put(vault, 'B', 'beta', 'staging')
    put(vault, 'A', 'prod-alpha')
    vault.setDefault(p.id, 'staging')
    const oldA = { ...a.value }
    tick(60_000)
    expect(vault.renameEnvironment(p.id, 'staging', 'stage')).toEqual(['A', 'B'])
    const after = vault.project(p.id)!
    expect(after.environments).toEqual([{ name: 'prod' }, { name: 'stage', inject_as: 'APP_ENV' }, { name: 'dev' }])
    expect(after.default_env).toBe('stage')
    const a2 = vault.entry(p.id, 'stage', 'A')!
    expect(a2.id).toBe(a.id)
    expect(vault.entry(p.id, 'stage', 'B')!.id).toBe(b.id)
    expect(a2.value.ct).not.toBe(oldA.ct)
    expect(a2.value.nonce).not.toBe(oldA.nonce)
    expect(a2.value.updated_at).toBe(updatedAt)
    expect(vault.decrypt(p.id, a2).toString()).toBe('alpha')
    // The old ciphertext does not open under the new name, the new one not under the old name.
    const sub = deriveSubkeys(key, vault.file.id)
    expectSecretsError(() => decryptWithAad(sub.enc, oldA, entryAad({ projectId: p.id, env: 'stage', entryId: a.id })), 'tampered')
    expectSecretsError(() => decryptWithAad(sub.enc, a2.value, entryAad({ projectId: p.id, env: 'staging', entryId: a.id })), 'tampered')
    expect(get(vault, 'A')).toBe('prod-alpha')
    await vault.save(vaultPath, backupsDir)
    const v = await reopen(key)
    expect(v.decrypt(p.id, v.entry(p.id, 'stage', 'B')!).toString()).toBe('beta')
  })

  it('renameEnvironment refuses an unknown source, an invalid, reserved, equal or existing target', async () => {
    const { vault } = await saved()
    const p = api(vault)
    expectSecretsError(() => vault.renameEnvironment(p.id, 'dev', 'x'), 'unknown_env')
    expectSecretsError(() => vault.renameEnvironment(p.id, 'staging', 'all'), 'invalid_request')
    expectSecretsError(() => vault.renameEnvironment(p.id, 'staging', 'Bad'), 'invalid_request')
    expectSecretsError(() => vault.renameEnvironment(p.id, 'staging', 'staging'), 'invalid_request')
    expectSecretsError(() => vault.renameEnvironment(p.id, 'staging', 'prod'), 'exists')
  })

  it('renameEnvironment is all or nothing: a value that fails to authenticate → tampered, nothing changed', async () => {
    const { vault } = await saved()
    put(vault, 'A', 'alpha', 'staging')
    const b = put(vault, 'B', 'beta', 'staging')
    const p = api(vault)
    b.value = { ...b.value, ct: Buffer.from(Buffer.from(b.value.ct, 'base64').map((x, i) => (i === 0 ? x ^ 1 : x))).toString('base64') }
    const before = JSON.stringify(vault.file)
    const err = expectSecretsError(() => vault.renameEnvironment(p.id, 'staging', 'stage'), 'tampered')
    expect(err.message).toBe('vault integrity check failed: the staging value of B in api failed to authenticate')
    expect(JSON.stringify(vault.file)).toBe(before)
  })
})

describe('entries', () => {
  it('the protocol rejects retired file kinds for both creating and editing entries', () => {
    const base = { v: PROTOCOL_VERSION, caller: { pid: 1, cwd: '/tmp', repo: null, command: [], tty: true, gui: true, client: 'cli' }, name: 'KEY', env: 'prod' }
    for (const type of ['set', 'update_entry']) {
      const request = { ...base, type, value: Buffer.from('test').toString('base64') }
      expect(requestSchema.safeParse({ ...request, kind: 'value' }).success).toBe(true)
      expect(requestSchema.safeParse({ ...request, kind: 'file' }).success).toBe(false)
    }
  })

  it('setEntry creates: new id, kind value by default, notes when given, created_at now; edit keeps the id', async () => {
    const { vault } = await saved()
    const p = api(vault)
    tick(1000)
    const r = vault.setEntry(p.id, 'prod', 'A', Buffer.from('one'), { replace: false, notes: 'first' })
    expect(r.created).toBe(true)
    expect(r.entry).toMatchObject({ env: 'prod', name: 'A', kind: 'value', notes: 'first', created_at: new Date(clock).toISOString() })
    expect(r.entry.value.updated_at).toBe(new Date(clock).toISOString())
    const created = r.entry.created_at
    tick(1000)
    const e = vault.setEntry(p.id, 'prod', 'A', Buffer.from('two'), { replace: true, kind: 'value' })
    expect(e.created).toBe(false)
    expect(e.entry.id).toBe(r.entry.id)
    expect(e.entry.kind).toBe('value')
    expect(e.entry.notes).toBe('first')
    expect(e.entry.created_at).toBe(created)
    expect(e.entry.value.updated_at).toBe(new Date(clock).toISOString())
    expect(get(vault, 'A')).toBe('two')
    const f = vault.setEntry(p.id, 'staging', 'F', Buffer.from('value'), { replace: false, kind: 'value' })
    expect(f.entry.kind).toBe('value')
    expect(f.entry).not.toHaveProperty('notes')
  })

  it('setEntry errors: exists without replace, not_found with replace, invalid_name, unknown_env, size, kind, project', async () => {
    const { vault } = await saved()
    const p = api(vault)
    put(vault, 'A', 'a')
    expect(expectSecretsError(() => vault.setEntry(p.id, 'prod', 'A', Buffer.from('x'), { replace: false }), 'exists').message).toBe('A already has a prod entry in api')
    expect(expectSecretsError(() => vault.setEntry(p.id, 'staging', 'A', Buffer.from('x'), { replace: true }), 'not_found').message).toBe('A has no staging entry in api')
    for (const name of ['1A', 'A-B', '', '__LOCKET_X']) {
      expectSecretsError(() => vault.setEntry(p.id, 'prod', name, Buffer.from('x'), { replace: false }), 'invalid_name')
    }
    expect(expectSecretsError(() => vault.setEntry(p.id, 'dev', 'B', Buffer.from('x'), { replace: false }), 'unknown_env').message)
      .toBe('"dev" doesn\'t exist in api yet\nenvironments: prod, staging')
    expectSecretsError(() => vault.setEntry(p.id, 'prod', 'B', Buffer.alloc(MAX_VALUE_BYTES + 1), { replace: false }), 'invalid_request')
    expectSecretsError(() => vault.setEntry(p.id, 'prod', 'B', Buffer.from('x'), { replace: false, kind: 'blob' as never }), 'invalid_request')
    expectSecretsError(() => vault.setEntry(p.id, 'prod', 'B', Buffer.from('x'), { replace: false, kind: 'file' as never }), 'invalid_request')
    expectSecretsError(() => vault.setEntry('nope', 'prod', 'B', Buffer.from('x'), { replace: false }), 'not_found')
    vault.setEntry(p.id, 'prod', 'MAX', Buffer.alloc(MAX_VALUE_BYTES), { replace: false })
  })

  it('entries are per (project, environment, name): the same name lives separately in two environments and projects', async () => {
    const { vault } = await saved()
    const p = api(vault)
    const w = vault.addProject('web', [WEB])
    const a = put(vault, 'PSQL_URL', 'prod-url')
    const b = put(vault, 'PSQL_URL', 'staging-url', 'staging')
    const c = vault.setEntry(w.id, 'prod', 'PSQL_URL', Buffer.from('web-url'), { replace: false }).entry
    expect(new Set([a.id, b.id, c.id]).size).toBe(3)
    vault.removeEntry(p.id, 'staging', 'PSQL_URL')
    expect(get(vault, 'PSQL_URL')).toBe('prod-url')
    expect(vault.decrypt(w.id, vault.entry(w.id, 'prod', 'PSQL_URL')!).toString()).toBe('web-url')
    vault.renameEntry(p.id, 'prod', 'PSQL_URL', 'DB_URL')
    expect(vault.entry(w.id, 'prod', 'PSQL_URL')).toBeDefined()
  })

  it('updateEntry: kind, notes set, notes null removes the key; errors', async () => {
    const { vault } = await saved()
    const p = api(vault)
    put(vault, 'A', 'a')
    vault.updateEntry(p.id, 'prod', 'A', { notes: 'hello', kind: 'value' })
    expect(vault.entry(p.id, 'prod', 'A')).toMatchObject({ notes: 'hello', kind: 'value' })
    vault.updateEntry(p.id, 'prod', 'A', {})
    expect(vault.entry(p.id, 'prod', 'A')!.notes).toBe('hello')
    vault.updateEntry(p.id, 'prod', 'A', { notes: null })
    expect(vault.entry(p.id, 'prod', 'A')).not.toHaveProperty('notes')
    expectSecretsError(() => vault.updateEntry(p.id, 'staging', 'A', { notes: 'x' }), 'not_found')
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'A', { kind: 'x' as never }), 'invalid_request')
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'A', { kind: 'file' as never }), 'invalid_request')
  })

  it('removeEntry and renameEntry: errors; a rename keeps id and ciphertext', async () => {
    const { vault } = await saved()
    const p = api(vault)
    const a = put(vault, 'A', 'alpha')
    put(vault, 'B', 'beta')
    const ct = a.value.ct
    expect(expectSecretsError(() => vault.renameEntry(p.id, 'prod', 'A', 'B'), 'exists').message).toBe('B already has a prod entry in api')
    expectSecretsError(() => vault.renameEntry(p.id, 'prod', 'A', 'bad-name'), 'invalid_name')
    expectSecretsError(() => vault.renameEntry(p.id, 'prod', 'NOPE', 'C'), 'not_found')
    vault.renameEntry(p.id, 'prod', 'A', 'C')
    const c = vault.entry(p.id, 'prod', 'C')!
    expect(c.id).toBe(a.id)
    expect(c.value.ct).toBe(ct)
    expect(get(vault, 'C')).toBe('alpha')
    expectSecretsError(() => vault.removeEntry(p.id, 'prod', 'A'), 'not_found')
    vault.removeEntry(p.id, 'prod', 'C')
    expect(vault.entry(p.id, 'prod', 'C')).toBeUndefined()
  })

  it('edits name, environment and value atomically, preserving identity and notes across reload', async () => {
    const { vault, key } = await saved()
    const p = api(vault)
    const source = put(vault, 'ORIGINAL', 'old value')
    vault.updateEntry(p.id, 'prod', 'ORIGINAL', { notes: 'keep these notes' })
    const revision = vault.file.revision
    const updated = vault.updateEntry(p.id, 'prod', 'ORIGINAL', { toName: 'RENAMED', toEnv: 'staging', value: Buffer.from('new\nvalue') })
    expect(updated).toMatchObject({ id: source.id, created_at: source.created_at, notes: 'keep these notes', name: 'RENAMED', env: 'staging' })
    expect(vault.entry(p.id, 'prod', 'ORIGINAL')).toBeUndefined()
    expect(get(vault, 'RENAMED', 'staging')).toBe('new\nvalue')
    await vault.save(vaultPath, backupsDir)
    expect(vault.file.revision).toBe(revision + 1)
    const reopened = new Vault(await readVaultFile(vaultPath), { now })
    reopened.unlock(key)
    expect(get(reopened, 'RENAMED', 'staging')).toBe('new\nvalue')
  })

  it('moves an unchanged value with fresh environment encryption and preserves ciphertext on name-only changes', async () => {
    const { vault } = await saved()
    const p = api(vault)
    const source = put(vault, 'A', 'unchanged value')
    const ciphertext = source.value.ct
    vault.updateEntry(p.id, 'prod', 'A', { toName: 'B' })
    expect(vault.entry(p.id, 'prod', 'B')!.value.ct).toBe(ciphertext)
    vault.updateEntry(p.id, 'prod', 'B', { toEnv: 'staging' })
    expect(vault.entry(p.id, 'staging', 'B')!.value.ct).not.toBe(ciphertext)
    expect(get(vault, 'B', 'staging')).toBe('unchanged value')
    vault.updateEntry(p.id, 'staging', 'B', { value: Buffer.alloc(0) })
    expect(get(vault, 'B', 'staging')).toBe('')
  })

  it('rejects invalid combined edits without changing any fields or overwriting a destination', async () => {
    const { vault } = await saved()
    const p = api(vault)
    put(vault, 'A', 'source')
    put(vault, 'B', 'destination', 'staging')
    const before = JSON.stringify(vault.file)
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'A', { toName: 'B', toEnv: 'staging', value: Buffer.from('replacement') }), 'exists')
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'A', { toName: 'bad-name', value: Buffer.from('replacement') }), 'invalid_name')
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'A', { toName: 'C', toEnv: 'missing' }), 'unknown_env')
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'A', { toName: 'C', value: Buffer.alloc(MAX_VALUE_BYTES + 1) }), 'invalid_request')
    expect(JSON.stringify(vault.file)).toBe(before)
    expect(get(vault, 'A')).toBe('source')
    expect(get(vault, 'B', 'staging')).toBe('destination')
  })

  it('copyEntry re-encrypts under the target AAD: across environments and projects; replace keeps the target id', async () => {
    const { vault, key } = await saved()
    const p = api(vault)
    const w = vault.addProject('web', [WEB])
    const src = put(vault, 'TOKEN', 'secret-value')
    vault.updateEntry(p.id, 'prod', 'TOKEN', { notes: 'from api', kind: 'value' })
    tick()
    const copy = vault.copyEntry({ projectId: p.id, env: 'prod', name: 'TOKEN' }, { projectId: p.id, env: 'staging' }, { replace: false })
    expect(copy.id).not.toBe(src.id)
    expect(copy).toMatchObject({ env: 'staging', name: 'TOKEN', kind: 'value', notes: 'from api', created_at: new Date(clock).toISOString() })
    expect(copy.value.ct).not.toBe(src.value.ct)
    expect(vault.decrypt(p.id, copy).toString()).toBe('secret-value')
    const sub = deriveSubkeys(key, vault.file.id)
    expectSecretsError(() => decryptWithAad(sub.enc, src.value, entryAad({ projectId: p.id, env: 'staging', entryId: copy.id })), 'tampered')

    const other = vault.copyEntry({ projectId: p.id, env: 'prod', name: 'TOKEN' }, { projectId: w.id, env: 'prod' }, { replace: false })
    expect(vault.decrypt(w.id, other).toString()).toBe('secret-value')
    expect(expectSecretsError(() => vault.copyEntry({ projectId: p.id, env: 'prod', name: 'TOKEN' }, { projectId: w.id, env: 'prod' }, { replace: false }), 'exists').message)
      .toBe('TOKEN already has a prod entry in web')
    vault.setEntry(p.id, 'prod', 'TOKEN', Buffer.from('rotated'), { replace: true })
    vault.updateEntry(w.id, 'prod', 'TOKEN', { notes: 'web notes' })
    const replaced = vault.copyEntry({ projectId: p.id, env: 'prod', name: 'TOKEN' }, { projectId: w.id, env: 'prod' }, { replace: true })
    expect(replaced.id).toBe(other.id)
    expect(replaced.notes).toBe('web notes')
    expect(vault.decrypt(w.id, replaced).toString()).toBe('rotated')
  })

  it('copyEntry refuses a missing source, an unknown target environment or project, and a copy onto itself', async () => {
    const { vault } = await saved()
    const p = api(vault)
    put(vault, 'A', 'a')
    expectSecretsError(() => vault.copyEntry({ projectId: p.id, env: 'prod', name: 'NOPE' }, { projectId: p.id, env: 'staging' }, { replace: false }), 'not_found')
    expectSecretsError(() => vault.copyEntry({ projectId: p.id, env: 'prod', name: 'A' }, { projectId: p.id, env: 'dev' }, { replace: false }), 'unknown_env')
    expectSecretsError(() => vault.copyEntry({ projectId: p.id, env: 'prod', name: 'A' }, { projectId: 'nope', env: 'prod' }, { replace: false }), 'not_found')
    expectSecretsError(() => vault.copyEntry({ projectId: p.id, env: 'prod', name: 'A' }, { projectId: p.id, env: 'prod' }, { replace: true }), 'invalid_request')
  })
})

describe('AAD binding (format 2)', () => {
  it('a ciphertext moved to another entry, environment or project fails with tampered', async () => {
    const { vault, key } = await saved()
    const p = api(vault)
    const w = vault.addProject('web', [WEB])
    const a = put(vault, 'A', 'alpha')
    put(vault, 'B', 'beta')
    put(vault, 'A', 'staging-alpha', 'staging')
    vault.setEntry(w.id, 'prod', 'A', Buffer.from('web-alpha'), { replace: false })
    await vault.save(vaultPath, backupsDir)
    const good = await fs.readFile(vaultPath, 'utf8')
    const moves: [string, (f: VaultFile) => { project: number; env: string; name: string }][] = [
      ['to another entry', f => {
        const e = f.projects[0]!.entries
        e.find(x => x.name === 'B')!.value = e.find(x => x.name === 'A' && x.env === 'prod')!.value
        return { project: 0, env: 'prod', name: 'B' }
      }],
      ['to another environment', f => {
        const e = f.projects[0]!.entries
        e.find(x => x.name === 'A' && x.env === 'staging')!.value = e.find(x => x.name === 'A' && x.env === 'prod')!.value
        return { project: 0, env: 'staging', name: 'A' }
      }],
      ['to another project (same env and name)', f => {
        f.projects[1]!.entries[0]!.value = f.projects[0]!.entries.find(x => x.name === 'A' && x.env === 'prod')!.value
        return { project: 1, env: 'prod', name: 'A' }
      }],
      ['by changing the entry id', f => {
        f.projects[0]!.entries.find(x => x.name === 'A' && x.env === 'prod')!.id = '00000000-0000-4000-8000-00000000abcd'
        return { project: 0, env: 'prod', name: 'A' }
      }],
      ['by changing the entry env (the environment exists)', f => {
        const e = f.projects[0]!.entries
        e.splice(e.findIndex(x => x.name === 'A' && x.env === 'staging'), 1)
        e.find(x => x.name === 'A' && x.env === 'prod')!.env = 'staging'
        return { project: 0, env: 'staging', name: 'A' }
      }],
    ]
    for (const [label, move] of moves) {
      const f = JSON.parse(good) as VaultFile
      const target = move(f)
      // Re-MAC with the right key: only the AAD can catch this.
      const { mac: _m, ...body } = f
      f.mac = computeMac(deriveSubkeys(key, f.id).mac, body)
      const v = new Vault(f, { now })
      v.unlock(key)
      const proj = v.file.projects[target.project]!
      const entry = proj.entries.find(x => x.env === target.env && x.name === target.name)!
      expectSecretsError(() => v.decrypt(proj.id, entry), 'tampered')
      expect(label).toBeTruthy()
    }
    // And the untouched file decrypts every entry.
    const v = await reopen(key)
    expect(v.decrypt(p.id, v.entry(p.id, 'prod', 'A')!).toString()).toBe('alpha')
    expect(a.id).toBe(v.entry(p.id, 'prod', 'A')!.id)
  })
})

describe('denied variable names (§3): refused when a write creates them, never when a vault is read', () => {
  /** A vault written before the list existed: api [prod] holds PATH and NODE_ENV, api [staging] injects BASH_ENV. */
  async function legacy(): Promise<{ vault: Vault; key: Buffer; p: Project }> {
    const { vault, key } = await saved()
    const p0 = api(vault)
    put(vault, 'OLD', 'old-value')
    put(vault, 'NODE_ENV', 'production')
    await vault.save(vaultPath, backupsDir)
    await editOnDisk(f => {
      const proj = f.projects.find(x => x.name === 'api')!
      proj.entries.find(e => e.name === 'OLD')!.name = 'PATH'           // the entry AAD has no name: still authentic
      proj.environments.find(e => e.name === 'staging')!.inject_as = 'BASH_ENV'
      const { mac: _m, ...body } = f
      f.mac = computeMac(deriveSubkeys(key, f.id).mac, body)
    })
    const v = await reopen(key)
    expect(v.project(p0.id)).toBeDefined()
    return { vault: v, key, p: v.project(p0.id)! }
  }

  it('an older vault holding them opens (vaultFileProblem accepts it) and its entries still decrypt', async () => {
    const { vault, p } = await legacy()
    expect(vaultFileProblem(JSON.parse(JSON.stringify(vault.file)))).toBeNull()
    expect(vault.decrypt(p.id, vault.entry(p.id, 'prod', 'PATH')!).toString()).toBe('old-value')
    expect(p.environments.find(e => e.name === 'staging')!.inject_as).toBe('BASH_ENV')
    // Other writes keep working on that vault, and it saves.
    put(vault, 'FINE', 'fine-value')
    await vault.save(vaultPath, backupsDir)
    expect(vaultFileProblem(await readVaultFile(vaultPath))).toBeNull()
  })

  it('creating one is invalid_name: a new entry, a rename, a move, a copy to a new target; nothing changes', async () => {
    const { vault, p } = await legacy()
    const before = JSON.stringify(vault.file)
    const msg = 'NODE_OPTIONS cannot be a secret name: Node loads code from its --require and --import options\n'
      + 'locket does not set variables that change how programs start: the code they load, the programs they run, the certificates they trust\n'
      + "keep a setting outside locket: set it in your shell or on the command, for example: locket run -- env NODE_OPTIONS='VALUE' CMD\n"
      + 'other processes can see command lines: give a secret another name instead'
    expect(expectSecretsError(() => vault.setEntry(p.id, 'prod', 'NODE_OPTIONS', Buffer.from('--require /tmp/x.js'), { replace: false }), 'invalid_name').message).toBe(msg)
    expectSecretsError(() => vault.setEntry(p.id, 'prod', 'DYLD_INSERT_LIBRARIES', Buffer.from('x'), { replace: false }), 'invalid_name')
    expectSecretsError(() => vault.setEntry(p.id, 'staging', 'PATH', Buffer.from('x'), { replace: false }), 'invalid_name')
    expectSecretsError(() => vault.renameEntry(p.id, 'prod', 'NODE_ENV', 'LD_PRELOAD'), 'invalid_name')
    expectSecretsError(() => vault.renameEntry(p.id, 'prod', 'PATH', 'GIT_CONFIG_GLOBAL'), 'invalid_name')
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'NODE_ENV', { toName: 'GIT_SSH_COMMAND' }), 'invalid_name')
    expectSecretsError(() => vault.updateEntry(p.id, 'prod', 'PATH', { toEnv: 'staging' }), 'invalid_name')
    expectSecretsError(() => vault.copyEntry({ projectId: p.id, env: 'prod', name: 'PATH' }, { projectId: p.id, env: 'staging' }, { replace: false }), 'invalid_name')
    expect(JSON.stringify(vault.file)).toBe(before)
  })

  it('an entry that already has one can be edited in place, renamed away and removed; NODE_ENV is an ordinary name', async () => {
    const { vault, p } = await legacy()
    vault.setEntry(p.id, 'prod', 'PATH', Buffer.from('edited'), { replace: true })
    expect(vault.updateEntry(p.id, 'prod', 'PATH', { notes: 'rename me' }).name).toBe('PATH')
    expect(get(vault, 'PATH')).toBe('edited')
    const id = vault.entry(p.id, 'prod', 'PATH')!.id
    vault.renameEntry(p.id, 'prod', 'PATH', 'MY_PATH')
    expect(vault.entry(p.id, 'prod', 'MY_PATH')!.id).toBe(id)
    vault.renameEntry(p.id, 'prod', 'MY_PATH', 'PATH_BACKUP')
    vault.removeEntry(p.id, 'prod', 'PATH_BACKUP')
    expect(vault.entry(p.id, 'prod', 'PATH_BACKUP')).toBeUndefined()
    vault.setEntry(p.id, 'staging', 'NODE_ENV', Buffer.from('staging'), { replace: false })
    vault.copyEntry({ projectId: p.id, env: 'prod', name: 'NODE_ENV' }, { projectId: p.id, env: 'staging' }, { replace: true })
  })

  it('a copy onto an existing entry of that name replaces it (nothing new is created)', async () => {
    const { vault, key } = await legacy()
    const p = vault.file.projects.find(x => x.name === 'api')!
    // Give staging its own legacy PATH, then copy prod's over it.
    await vault.save(vaultPath, backupsDir)
    await editOnDisk(f => {
      const proj = f.projects.find(x => x.name === 'api')!
      const src = proj.entries.find(e => e.env === 'prod' && e.name === 'NODE_ENV')!
      proj.entries.push({ ...structuredClone(src), id: randomUUID(), name: 'PATH', env: 'staging' })
      const { mac: _m, ...body } = f
      f.mac = computeMac(deriveSubkeys(key, f.id).mac, body)
    })
    const v = await reopen(key)
    v.copyEntry({ projectId: p.id, env: 'prod', name: 'PATH' }, { projectId: p.id, env: 'staging' }, { replace: true })
    expect(v.decrypt(p.id, v.entry(p.id, 'staging', 'PATH')!).toString()).toBe('old-value')
  })

  it('setting a denied inject_as is invalid_request; removing one, or setting an allowed one, works', async () => {
    const { vault, p } = await legacy()
    expect(expectSecretsError(() => vault.updateEnvironment(p.id, 'prod', 'NODE_OPTIONS'), 'invalid_request').message)
      .toBe('NODE_OPTIONS cannot be an inject_as variable: Node loads code from its --require and --import options\n'
        + 'locket does not set variables that change how programs start: the code they load, the programs they run, the certificates they trust')
    expectSecretsError(() => vault.updateEnvironment(p.id, 'staging', 'BASH_ENV'), 'invalid_request')
    expectSecretsError(() => vault.addEnvironment(p.id, { name: 'qa', inject_as: 'PATH' }), 'invalid_request')
    expect(p.environments.some(e => e.name === 'qa')).toBe(false)
    vault.updateEnvironment(p.id, 'staging', null)
    vault.updateEnvironment(p.id, 'staging', 'NODE_ENV')
    vault.addEnvironment(p.id, { name: 'qa', inject_as: 'APP_ENV' })
    expect(p.environments.find(e => e.name === 'staging')!.inject_as).toBe('NODE_ENV')
  })
})

describe('defence in depth', () => {
  it('a write on a Vault built around an invalid file (bypassing readVaultFile) fails internal and changes nothing', async () => {
    const { vault, key } = await saved()
    vault.addProject('api', [REPO])
    vault.addProject('web', [WEB])
    const bad = structuredClone(vault.file)
    bad.projects[1]!.name = 'API'
    const { mac: _m, ...body } = bad
    bad.mac = computeMac(deriveSubkeys(key, bad.id).mac, body)
    const v = new Vault(bad, { now })
    v.unlock(Buffer.from(key))
    const before = JSON.stringify(v.file)
    const fileRef = v.file
    expect(expectSecretsError(() => v.setDefault(bad.projects[0]!.id, 'prod'), 'internal').message)
      .toBe('vault invariant violated (project name API appears twice); nothing was changed')
    expect(v.file).toBe(fileRef)
    expect(JSON.stringify(v.file)).toBe(before)
  })
})

describe('save', () => {
  it('increments revision on every save, mac covers exactly what is on disk, in-memory file matches disk', async () => {
    const { vault, key } = await fresh()
    await vault.save(vaultPath, backupsDir)
    expect(vault.file.revision).toBe(1)
    put(vault, 'A', 'a')
    await vault.save(vaultPath, backupsDir)
    await vault.save(vaultPath, backupsDir)
    const onDisk = await readVaultFile(vaultPath)
    expect(onDisk.revision).toBe(3)
    expect(onDisk).toEqual(vault.file)
    const sub = deriveSubkeys(key, onDisk.id)
    expect(verifyMac(sub.mac, onDisk)).toBe(true)
    expect(verifyMac(sub.mac, { ...onDisk, revision: 2 })).toBe(false)
  })

  it('a failed save keeps revision and the previous file', async () => {
    const { vault } = await saved()
    const before = await fs.readFile(vaultPath, 'utf8')
    await fs.chmod(home, 0o500)
    try {
      await expectSecretsErrorAsync(vault.save(vaultPath, backupsDir), 'io')
    } finally {
      await fs.chmod(home, 0o700)
    }
    expect(vault.file.revision).toBe(1)
    expect(await fs.readFile(vaultPath, 'utf8')).toBe(before)
  })

  it('round trip: projects, environments, entries, defaults and settings survive read → save → read', async () => {
    const { vault, key } = await saved()
    put(vault, 'A', 'alpha')
    put(vault, 'A', 'stage-alpha', 'staging')
    const p = api(vault)
    vault.updateEntry(p.id, 'prod', 'A', { notes: 'x' })
    vault.setEntry(p.id, 'prod', 'F', Buffer.from('multiline\nvalue'), { replace: false, kind: 'value' })
    vault.addEnvironment(p.id, { name: 'qa', inject_as: 'APP_ENV' })
    vault.setDefault(p.id, 'staging')
    vault.addProject('global', [{ kind: 'repo', identity: 'github.com/acme/global' }])
    vault.updateSettings({ agent_idle_minutes: 7, agent_env_markers: ['AI_AGENT'] })
    await vault.save(vaultPath, backupsDir)
    const v2 = await reopen(key)
    expect(v2.file).toEqual(vault.file)
    expect(get(v2, 'A')).toBe('alpha')
    expect(get(v2, 'A', 'staging')).toBe('stage-alpha')
    expect(get(v2, 'F')).toBe('multiline\nvalue')
    expect(v2.settings().agent_env_markers).toEqual(['AI_AGENT'])
    tick()
    await v2.save(vaultPath, backupsDir)
    const v3 = await reopen(key)
    expect(v3.file.revision).toBe(3)
    expect(get(v3, 'A', 'staging')).toBe('stage-alpha')
  })
})

describe('changePassphrase', () => {
  it('rewraps K under the new passphrase without re-encrypting values; the old passphrase stops working', async () => {
    const { vault, key } = await saved()
    const e = put(vault, 'A', 'alpha')
    await vault.save(vaultPath, backupsDir)
    const ctBefore = e.value.ct
    await vault.changePassphrase(key, Buffer.from('new passphrase'), SCRYPT_TEST)
    expect(vault.file.protectors).toHaveLength(1)
    expect(vault.entry(api(vault).id, 'prod', 'A')!.value.ct).toBe(ctBefore)
    tick()
    await vault.save(vaultPath, backupsDir)
    const v2 = new Vault(await readVaultFile(vaultPath), { now })
    expect(await v2.tryPassphrase(PW)).toBeNull()
    const k2 = await v2.tryPassphrase(Buffer.from('new passphrase'))
    expect(k2!.equals(key)).toBe(true)
    v2.unlock(k2!)
    expect(get(v2, 'A')).toBe('alpha')
  })

  it('refuses a key that does not belong to this vault', async () => {
    const { vault } = await saved()
    await expectSecretsErrorAsync(vault.changePassphrase(Buffer.alloc(32, 3), Buffer.from('x'), SCRYPT_TEST), 'tampered')
    expect(await vault.tryPassphrase(PW)).not.toBeNull()
  })
})

// ---------------------------------------------------------------------------
// The Secure Enclave protector (milestone 2, unchanged in v2). A software P-256 key stands in for the Secure Enclave key; the
// shared secret the helper would return is ecdhSharedSecret(recipient scalar, wrapped.ephemeral_pub).

/** What the helper's se-create would return, plus the scalar only a test can know. */
function softwareSeKey(): { keyBlob: string; publicKey: Buffer; privateKey: Buffer } {
  const { privateKey, publicKey } = generateP256KeyPair()
  return { keyBlob: Buffer.concat([Buffer.from('FAKE1:'), privateKey]).toString('base64'), publicKey, privateKey }
}

/** The ECDH secret se-agree would hand back for this protector. */
function sharedFor(p: SecureEnclaveProtector, privateKey: Buffer): Buffer {
  return ecdhSharedSecret(privateKey, Buffer.from(p.wrapped.ephemeral_pub, 'base64'))
}

describe('Secure Enclave protector', () => {
  it('a new vault has none; tryShared then returns null', async () => {
    const { vault } = await saved()
    expect(vault.seProtector()).toBeNull()
    expect(vault.tryShared(Buffer.alloc(32, 1))).toBeNull()
    expect(vault.removeSecureEnclaveProtector()).toBe(false)
  })

  it('add: stores blob, public key, wrapped key and created_at from the clock, next to the passphrase protector', async () => {
    const { vault, key } = await saved()
    const se = softwareSeKey()
    tick(5000)
    vault.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    const p = vault.seProtector()!
    expect(p.type).toBe('se')
    expect(p.key_blob).toBe(se.keyBlob)
    expect(p.public_key).toBe(se.publicKey.toString('base64'))
    expect(p.created_at).toBe(new Date(clock).toISOString())
    expect(Buffer.from(p.wrapped.ephemeral_pub, 'base64')).toHaveLength(65)
    expect(Buffer.from(p.wrapped.nonce, 'base64')).toHaveLength(12)
    expect(Buffer.from(p.wrapped.ct, 'base64')).toHaveLength(48)
    expect(Object.keys(p).sort()).toEqual(['created_at', 'key_blob', 'public_key', 'type', 'wrapped'])
    expect(vault.file.protectors.map(x => x.type)).toEqual(['passphrase', 'se'])
    // The passphrase protector is untouched.
    expect(await vault.tryPassphrase(PW)).not.toBeNull()
  })

  it('tryShared unwraps K with the right shared secret, without unlocking; wrong secret → null', async () => {
    const { vault, key } = await saved()
    const se = softwareSeKey()
    vault.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    await vault.save(vaultPath, backupsDir)

    const v = new Vault(await readVaultFile(vaultPath), { now })
    expect(v.isUnlocked).toBe(false)
    const shared = sharedFor(v.seProtector()!, se.privateKey)
    const k = v.tryShared(shared)
    expect(k).not.toBeNull()
    expect(k!.equals(key)).toBe(true)
    expect(v.isUnlocked).toBe(false)
    v.unlock(k!)
    expect(v.isUnlocked).toBe(true)

    expect(v.tryShared(Buffer.alloc(32, 7))).toBeNull()
    expect(v.tryShared(sharedFor(v.seProtector()!, softwareSeKey().privateKey))).toBeNull()
    expectSecretsError(() => v.tryShared(Buffer.alloc(31)), 'internal')
  })

  it('the protector is inside the MAC: save + reload verifies, an edited protector on disk does not', async () => {
    const { vault, key } = await saved()
    put(vault, 'A', 'alpha')
    await vault.save(vaultPath, backupsDir)
    const se = softwareSeKey()
    vault.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    tick()
    await vault.save(vaultPath, backupsDir)

    const v = await reopen(key)
    expect(v.file.revision).toBe(3)
    expect(v.seProtector()).toEqual(vault.seProtector())
    expect(get(v, 'A')).toBe('alpha')

    const edits: Array<(p: SecureEnclaveProtector) => void> = [
      p => { p.key_blob = Buffer.from('FAKE1:other').toString('base64') },
      p => { p.public_key = softwareSeKey().publicKey.toString('base64') },
      p => { p.created_at = new Date(clock + 1).toISOString() },
      p => { p.wrapped.nonce = Buffer.alloc(12, 9).toString('base64') },
    ]
    const good = await fs.readFile(vaultPath, 'utf8')
    for (const edit of edits) {
      await fs.writeFile(vaultPath, good)
      await editOnDisk(f => { edit(f.protectors.find((p): p is SecureEnclaveProtector => p.type === 'se')!) })
      const t = new Vault(await readVaultFile(vaultPath), { now })
      expectSecretsError(() => t.unlock(key), 'tampered')
    }
    // Dropping the se protector on disk is caught too.
    await fs.writeFile(vaultPath, good)
    await editOnDisk(f => { f.protectors = f.protectors.filter(p => p.type !== 'se') })
    const t = new Vault(await readVaultFile(vaultPath), { now })
    expectSecretsError(() => t.unlock(key), 'tampered')
  })

  it('a tampered public key or wrapped key: tryShared → null (GCM) or tampered (malformed), never K', async () => {
    const { vault, key } = await saved()
    const se = softwareSeKey()
    vault.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    await vault.save(vaultPath, backupsDir)
    const good = await fs.readFile(vaultPath, 'utf8')
    const load = async (edit: (p: SecureEnclaveProtector) => void) => {
      await fs.writeFile(vaultPath, good)
      await editOnDisk(f => { edit(f.protectors.find((p): p is SecureEnclaveProtector => p.type === 'se')!) })
      return new Vault(await readVaultFile(vaultPath), { now })
    }
    const shared = sharedFor(vault.seProtector()!, se.privateKey)

    let v = await load(p => { p.public_key = softwareSeKey().publicKey.toString('base64') })
    expect(v.tryShared(shared)).toBeNull()
    v = await load(p => { p.wrapped.ct = Buffer.from(Buffer.from(p.wrapped.ct, 'base64').map((x, i) => (i === 3 ? x ^ 1 : x))).toString('base64') })
    expect(v.tryShared(shared)).toBeNull()
    v = await load(p => { p.wrapped.ct = Buffer.alloc(47).toString('base64') })
    expectSecretsError(() => v.tryShared(shared), 'tampered')
    v = await load(p => { p.wrapped.nonce = Buffer.alloc(8).toString('base64') })
    expectSecretsError(() => v.tryShared(shared), 'tampered')
    v = await load(p => { p.wrapped.ephemeral_pub = Buffer.alloc(65, 4).toString('base64') })
    expectSecretsError(() => v.tryShared(shared), 'tampered')
    v = await load(p => { p.public_key = Buffer.alloc(33, 2).toString('base64') })
    expectSecretsError(() => v.tryShared(shared), 'tampered')
  })

  it('add again replaces the existing se protector (new key, new wrap)', async () => {
    const { vault, key } = await saved()
    const first = softwareSeKey()
    vault.addSecureEnclaveProtector(key, first.keyBlob, first.publicKey)
    const before = vault.seProtector()!
    tick(60_000)
    const second = softwareSeKey()
    vault.addSecureEnclaveProtector(key, second.keyBlob, second.publicKey)
    expect(vault.file.protectors.filter(p => p.type === 'se')).toHaveLength(1)
    const after = vault.seProtector()!
    expect(after.key_blob).toBe(second.keyBlob)
    expect(after.wrapped.ephemeral_pub).not.toBe(before.wrapped.ephemeral_pub)
    expect(after.created_at).toBe(new Date(clock).toISOString())
    await vault.save(vaultPath, backupsDir)
    const v = new Vault(await readVaultFile(vaultPath), { now })
    expect(v.tryShared(sharedFor(v.seProtector()!, second.privateKey))!.equals(key)).toBe(true)
    expect(v.tryShared(sharedFor(v.seProtector()!, first.privateKey))).toBeNull()
  })

  it('remove: true once, then false; the vault still opens with the passphrase after save + reload', async () => {
    const { vault, key } = await saved()
    const se = softwareSeKey()
    vault.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    await vault.save(vaultPath, backupsDir)
    expect(vault.removeSecureEnclaveProtector()).toBe(true)
    expect(vault.removeSecureEnclaveProtector()).toBe(false)
    expect(vault.seProtector()).toBeNull()
    expect(vault.file.protectors.map(p => p.type)).toEqual(['passphrase'])
    await vault.save(vaultPath, backupsDir)
    const v = new Vault(await readVaultFile(vaultPath), { now })
    expect(v.seProtector()).toBeNull()
    const k = await v.tryPassphrase(PW)
    expect(k!.equals(key)).toBe(true)
    expect(() => v.unlock(k!)).not.toThrow()
  })

  it('add verifies the key first: a foreign key → tampered and nothing changes', async () => {
    const { vault } = await saved()
    const se = softwareSeKey()
    const before = JSON.stringify(vault.file)
    expectSecretsError(() => vault.addSecureEnclaveProtector(Buffer.alloc(32, 3), se.keyBlob, se.publicKey), 'tampered')
    expect(JSON.stringify(vault.file)).toBe(before)
    expectSecretsError(() => vault.addSecureEnclaveProtector(Buffer.alloc(31, 3), se.keyBlob, se.publicKey), 'internal')
  })

  it('add works on a locked vault read from disk (MAC check) and on an unlocked one with unsaved writes (held subkeys)', async () => {
    const { key } = await saved()
    const locked = new Vault(await readVaultFile(vaultPath), { now })
    const se = softwareSeKey()
    locked.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    expect(locked.seProtector()).not.toBeNull()

    const open = await reopen(key)
    put(open, 'B', 'beta')   // the MAC no longer matches in memory
    open.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    await open.save(vaultPath, backupsDir)
    const v = await reopen(key)
    expect(v.tryShared(sharedFor(v.seProtector()!, se.privateKey))!.equals(key)).toBe(true)
    expect(get(v, 'B')).toBe('beta')
    // A foreign key still fails, with or without unsaved writes.
    expectSecretsError(() => open.addSecureEnclaveProtector(Buffer.alloc(32, 5), se.keyBlob, se.publicKey), 'tampered')
  })

  it('add refuses a key blob that is not base64 and a public key that is not a P-256 point (internal)', async () => {
    const { vault, key } = await saved()
    const se = softwareSeKey()
    expectSecretsError(() => vault.addSecureEnclaveProtector(key, '', se.publicKey), 'internal')
    expectSecretsError(() => vault.addSecureEnclaveProtector(key, 'not base64!', se.publicKey), 'internal')
    expectSecretsError(() => vault.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey.subarray(1)), 'internal')
    expectSecretsError(() => vault.addSecureEnclaveProtector(key, se.keyBlob, Buffer.alloc(65, 4)), 'internal')
    expect(vault.seProtector()).toBeNull()
  })

  it('needs a clock for created_at', async () => {
    const { key } = await saved()
    const clockless = new Vault(await readVaultFile(vaultPath))
    const se = softwareSeKey()
    expectSecretsError(() => clockless.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey), 'internal')
    expect(clockless.seProtector()).toBeNull()
  })

  it('the wrap is the §2 ECIES to the stored public key (seWrap compatible)', async () => {
    const { vault, key } = await saved()
    const se = softwareSeKey()
    vault.addSecureEnclaveProtector(key, se.keyBlob, se.publicKey)
    // A protector built by hand with seWrap opens the same way.
    const manual: SecureEnclaveProtector = { ...vault.seProtector()!, wrapped: seWrap(key, se.publicKey) }
    const shared = sharedFor(manual, se.privateKey)
    const v = new Vault({ ...vault.file, protectors: [vault.file.protectors[0]!, manual] }, { now })
    expect(v.tryShared(shared)!.equals(key)).toBe(true)
  })
})

describe('vault file schema: protectors', () => {
  const se = (): SecureEnclaveProtector => {
    const k = softwareSeKey()
    return {
      type: 'se', key_blob: k.keyBlob, public_key: k.publicKey.toString('base64'),
      wrapped: { ephemeral_pub: k.publicKey.toString('base64'), nonce: Buffer.alloc(12).toString('base64'), ct: Buffer.alloc(48).toString('base64') },
      created_at: new Date(clock).toISOString(),
    }
  }

  it('accepts one passphrase protector with or without one se protector, in either order', async () => {
    await saved()
    await editOnDisk(f => { f.protectors = [f.protectors[0]!, se()] })
    expect((await readVaultFile(vaultPath)).protectors).toHaveLength(2)
    await editOnDisk(f => { f.protectors = [f.protectors[1]!, f.protectors[0]!] })
    expect((await readVaultFile(vaultPath)).protectors.map(p => p.type)).toEqual(['se', 'passphrase'])
  })

  it('refuses two se protectors, two passphrase protectors, or none of the passphrase kind', async () => {
    await saved()
    const good = await fs.readFile(vaultPath, 'utf8')
    const variants: Array<(f: VaultFile) => void> = [
      f => { f.protectors = [f.protectors[0]!, se(), se()] },
      f => { f.protectors = [f.protectors[0]!, f.protectors[0]!] },
      f => { f.protectors = [se()] },
      f => { f.protectors = [] },
    ]
    for (const v of variants) {
      await fs.writeFile(vaultPath, good)
      await editOnDisk(v)
      await expectSecretsErrorAsync(readVaultFile(vaultPath), 'io')
    }
  })

  it('refuses an se protector without public_key or created_at, or with an unknown field', async () => {
    await saved()
    const good = await fs.readFile(vaultPath, 'utf8')
    const variants: Array<(p: Record<string, unknown>) => void> = [
      p => { delete p['public_key'] },
      p => { delete p['created_at'] },
      p => { p['extra'] = 1 },
      p => { p['public_key'] = 'not base64!' },
      p => { (p['wrapped'] as Record<string, unknown>)['tag'] = 'AAAA' },
    ]
    for (const v of variants) {
      await fs.writeFile(vaultPath, good)
      await editOnDisk(f => {
        const p = se() as unknown as Record<string, unknown>
        v(p)
        f.protectors = [f.protectors[0]!, p as unknown as SecureEnclaveProtector]
      })
      await expectSecretsErrorAsync(readVaultFile(vaultPath), 'io')
    }
  })
})
