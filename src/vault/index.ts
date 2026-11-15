/**
 * Vault file format 2 (ARCHITECTURE §3): schema and invariant validation, atomic persistence with backups, the
 * format-1 backup of the migration, and the in-memory `Vault` class that performs every read and write. Owner: core.
 * The Vault never logs or stringifies secret material. Every write requires unlock(), changes memory only (save()
 * persists), re-checks the §3 invariants and throws invalid_request / exists / not_found / invalid_name / unknown_env
 * / invalid_scope with plain messages; the pinned user-facing messages are the agent's, which validates first.
 * The on-disk file is untrusted: unlock() verifies the MAC and is cheap enough to call on every request.
 * No Date.now(): timestamps come from VaultDeps.now.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import type {
  Entry, EntryKind, Environment, PassphraseProtector, Project, ScopeRule, ScryptParams, SecureEnclaveProtector,
  Settings, VaultFile, VaultFileV1,
} from '../types.js'
import {
  DEFAULT_SETTINGS, MAX_VALUE_BYTES, NAME_RE, RESERVED_NAME_PREFIX, SEEDED_ENVIRONMENTS, SecretsError, TOKEN_ENV,
} from '../types.js'
import { settingsSchema, vaultFileSchema, vaultFileV1Schema } from '../schemas.js'
import type { Subkeys } from '../crypto/index.js'
import {
  IDENTITY_AAD_V2, SCRYPT_DEFAULTS, computeMac, constantTimeEqual, createPassphraseProtector, decodeBase64,
  decryptWithAad, deriveSubkeys, encryptWithAad, entryAad, generateIdentity, generateVaultKey, isP256PublicKey, randomId,
  seUnwrap, seWrap, unwrapWithPassphrase, verifyMac, zero,
} from '../crypto/index.js'
import { formatScopeRule, scopeRuleEquals } from '../scopes.js'
import { isValidProjectName, sameProjectName } from '../projects.js'
import { environmentList, isValidEnvName } from '../resolve.js'

export interface VaultDeps { now?: () => number }

const BACKUP_KEEP = 5
const BACKUP_RE = /^vault-.+\.json$/
/** The migration's backup of the 0.3 file: outside the rotation, deleted only by purgeBackups. */
const FORMAT1_BACKUP_RE = /^format1-vault-.+\.json$/

function isErrno(e: unknown, code: string): boolean {
  return typeof e === 'object' && e !== null && (e as { code?: unknown }).code === code
}

function errnoCode(e: unknown): string {
  if (typeof e === 'object' && e !== null && typeof (e as { code?: unknown }).code === 'string') {
    return (e as { code: string }).code
  }
  return 'unknown error'
}

function notAVault(): SecretsError {
  return new SecretsError('io', 'not a vault file')
}

/**
 * The answer to every request on a format-1 vault except status, shutdown, migrate, grants_list, grant_revoke and
 * lock (ARCHITECTURE §4). Extra export.
 */
export function needsMigrationError(): SecretsError {
  return new SecretsError(
    'needs_migration',
    'this vault is format 1 (load-secrets 0.3); secrets migrate converts it to projects and shows the plan before changing anything',
    ['secrets migrate'],
  )
}

// ---------------------------------------------------------------------------
// Validation (ARCHITECTURE §3)

/** An entry name or an inject_as variable: NAME_RE, not starting with RESERVED_NAME_PREFIX. */
function isValidVariableName(name: unknown): name is string {
  return typeof name === 'string' && NAME_RE.test(name) && !name.startsWith(RESERVED_NAME_PREFIX)
}

/** inject_as: a variable name that is neither NESTED_MARKER (it has the reserved prefix) nor TOKEN_ENV. */
function isValidInjectAs(name: unknown): name is string {
  return isValidVariableName(name) && name !== TOKEN_ENV
}

function isScopeRule(x: unknown): x is ScopeRule {
  if (typeof x !== 'object' || x === null) return false
  const r = x as Record<string, unknown>
  switch (r['kind']) {
    case 'path': return typeof r['dir'] === 'string' && r['dir'].length > 0 && Object.keys(r).length === 2
    case 'glob': return typeof r['pattern'] === 'string' && r['pattern'].length > 0 && Object.keys(r).length === 2
    case 'repo': return typeof r['identity'] === 'string' && r['identity'].length > 0 && Object.keys(r).length === 2
    case 'any': return Object.keys(r).length === 1
    default: return false
  }
}

/**
 * The first violated rule of a format-2 vault file, or null when it is valid: the schema (shapes and the settings
 * limits of invariant 8), then invariants 1-7 of ARCHITECTURE §3. readVaultFile, writeVaultFile, every Vault write and
 * the migration's output use it. The text names the offending item, never a value. Extra export.
 */
export function vaultFileProblem(raw: unknown): string | null {
  const parsed = vaultFileSchema.safeParse(raw)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    return `${issue?.path.join('.') || 'file'}: ${issue?.message ?? 'invalid'}`
  }
  const file = raw as VaultFile
  // 1. Protectors.
  if (file.protectors.filter(p => p.type === 'passphrase').length !== 1 || file.protectors.filter(p => p.type === 'se').length > 1) {
    return 'protectors: exactly one passphrase protector and at most one se protector'
  }
  const projectIds = new Set<string>()
  const entryIds = new Set<string>()
  const names: string[] = []
  const owners: { rule: ScopeRule; project: string }[] = []
  for (const p of file.projects) {
    // 2. Project ids.
    if (projectIds.has(p.id)) return `project id ${p.id} appears twice`
    projectIds.add(p.id)
    // 3. Project names.
    if (!isValidProjectName(p.name)) return `invalid project name ${JSON.stringify(p.name)}`
    if (names.some(n => sameProjectName(n, p.name))) return `project name ${p.name} appears twice`
    names.push(p.name)
    // 4. Scope rules.
    if (p.scopes.length === 0) return `project ${p.name} has no scope rule`
    for (const r of p.scopes) {
      const owner = owners.find(o => scopeRuleEquals(o.rule, r))
      if (owner !== undefined) {
        return owner.project === p.name
          ? `${formatScopeRule(r)} appears twice in project ${p.name}`
          : `${formatScopeRule(r)} belongs to projects ${owner.project} and ${p.name}`
      }
      owners.push({ rule: r, project: p.name })
    }
    // 5. Environments.
    const envs = new Set<string>()
    for (const e of p.environments) {
      if (!isValidEnvName(e.name)) return `invalid environment name ${JSON.stringify(e.name)} in project ${p.name}`
      if (envs.has(e.name)) return `environment ${e.name} appears twice in project ${p.name}`
      envs.add(e.name)
      if (e.inject_as !== undefined && !isValidInjectAs(e.inject_as)) {
        return `invalid inject_as ${JSON.stringify(e.inject_as)} for environment ${e.name} in project ${p.name}`
      }
    }
    // 6. Default environment.
    if (p.default_env !== undefined && !envs.has(p.default_env)) {
      return `the default environment ${JSON.stringify(p.default_env)} of project ${p.name} does not exist`
    }
    // 7. Entries.
    const pairs = new Set<string>()
    for (const x of p.entries) {
      if (entryIds.has(x.id)) return `entry id ${x.id} appears twice`
      entryIds.add(x.id)
      if (!envs.has(x.env)) return `entry ${x.name} of project ${p.name} is in an environment that does not exist (${JSON.stringify(x.env)})`
      if (!isValidVariableName(x.name)) return `invalid entry name ${JSON.stringify(x.name)} in project ${p.name}`
      const key = `${x.env}\0${x.name}`
      if (pairs.has(key)) return `entry ${x.name} appears twice in ${p.name} [${x.env}]`
      pairs.add(key)
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Files

async function readJson(p: string): Promise<unknown> {
  let raw: string
  try {
    raw = await fs.readFile(p, 'utf8')
  } catch (e) {
    if (isErrno(e, 'ENOENT')) throw new SecretsError('no_vault', 'no vault; run `secrets setup`', ['secrets setup'])
    throw new SecretsError('io', `cannot read vault file (${errnoCode(e)})`)
  }
  try {
    return JSON.parse(raw)
  } catch {
    throw notAVault()
  }
}

function formatOf(raw: unknown): unknown {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as { format?: unknown }).format : undefined
}

/**
 * Parse and validate a format-2 vault file: the schema (strict; unknown keys → `io` "not a vault file"), then the
 * invariants of ARCHITECTURE §3 (a violation is `io` "not a vault file" too; tampering is the MAC's job).
 * ENOENT → `no_vault` ("no vault; run `secrets setup`", hint `secrets setup`); a valid format-1 file →
 * `needs_migration` (needsMigrationError); other failures → `io`.
 * Returns the parsed object unchanged (no defaults/transforms) so canonicalJson(parsed minus mac) is what was MAC'd.
 */
export async function readVaultFile(p: string): Promise<VaultFile> {
  const raw = await readJson(p)
  if (formatOf(raw) === 1) {
    if (vaultFileV1Schema.safeParse(raw).success) throw needsMigrationError()
    throw notAVault()
  }
  if (vaultFileProblem(raw) !== null) throw notAVault()
  // The schema is structural and strict, so the validated input IS the data; return the parsed object itself
  // rather than zod's copy, which re-emits keys in schema order and would no longer reproduce the bytes on disk.
  return raw as VaultFile
}

/**
 * Either format, for the agent's format detection and the migration: a valid format-1 file (the 0.3.0 schema) or a
 * valid format-2 file. ENOENT → `no_vault`; anything else → `io` "not a vault file".
 */
export async function readAnyVaultFile(p: string): Promise<{ format: 1; file: VaultFileV1 } | { format: 2; file: VaultFile }> {
  const raw = await readJson(p)
  if (formatOf(raw) === 1) {
    if (!vaultFileV1Schema.safeParse(raw).success) throw notAVault()
    return { format: 1, file: raw as VaultFileV1 }
  }
  if (vaultFileProblem(raw) !== null) throw notAVault()
  return { format: 2, file: raw as VaultFile }
}

async function ensureDir(dir: string): Promise<void> {
  try {
    const created = await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    if (created !== undefined) await fs.chmod(dir, 0o700)
  } catch (e) {
    throw new SecretsError('io', `cannot create ${dir} (${errnoCode(e)})`)
  }
}

/** Newest-first list of rotating backup file names in `backupsDir` ([] when the directory is missing). */
async function listBackups(backupsDir: string, re: RegExp = BACKUP_RE): Promise<string[]> {
  let names: string[]
  try {
    names = await fs.readdir(backupsDir)
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return []
    throw new SecretsError('io', `cannot list backups (${errnoCode(e)})`)
  }
  return names.filter(n => re.test(n)).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))
}

function backupStamp(now: number): string {
  return new Date(now).toISOString().replace(/[:.]/g, '-')
}

async function backupExisting(p: string, backupsDir: string, now: number): Promise<void> {
  try {
    await fs.access(p)
  } catch (e) {
    if (isErrno(e, 'ENOENT')) return
    throw new SecretsError('io', `cannot stat vault file (${errnoCode(e)})`)
  }
  await ensureDir(backupsDir)
  const dest = path.join(backupsDir, `vault-${backupStamp(now)}-${process.pid}.json`)
  try {
    await fs.copyFile(p, dest)
    await fs.chmod(dest, 0o600)
  } catch (e) {
    throw new SecretsError('io', `cannot back up vault file (${errnoCode(e)})`)
  }
  const names = await listBackups(backupsDir)
  for (const stale of names.slice(BACKUP_KEEP)) {
    await fs.rm(path.join(backupsDir, stale), { force: true })
  }
}

/** Temp file in the same directory (0600, exclusive), write, fsync, rename; then fsync the directory (best effort). */
async function writeAtomically(p: string, body: string | Buffer, what: string): Promise<void> {
  const dir = path.dirname(p)
  const tmp = path.join(dir, `.${path.basename(p)}.${process.pid}.${randomId()}.tmp`)
  try {
    const handle = await fs.open(tmp, 'wx', 0o600)
    try {
      await handle.chmod(0o600)
      await handle.writeFile(body)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await fs.rename(tmp, p)
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw new SecretsError('io', `cannot write ${what} (${errnoCode(e)})`)
  }
  try {
    const dirHandle = await fs.open(dir, 'r')
    try { await dirHandle.sync() } finally { await dirHandle.close() }
  } catch {
    // Directory fsync is not supported everywhere; the file itself is already synced.
  }
}

/**
 * Write atomically: temp file in the same dir (0600), fsync, rename. Parent dir created 0700 if missing.
 * Before replacing an existing file, copy it to `<backupsDir>/vault-<ts>-<pid>.json` where ts =
 * new Date(now).toISOString().replace(/[:.]/g, '-'), then keep only the newest 5 such backups (by name).
 * Refuses (`internal`, nothing written) a file that vaultFileProblem rejects: v2 never writes a file it would not read.
 */
export async function writeVaultFile(p: string, file: VaultFile, backupsDir: string, now: number): Promise<void> {
  const problem = vaultFileProblem(file)
  if (problem !== null) throw new SecretsError('internal', `refusing to write an invalid vault file (${problem})`)
  await ensureDir(path.dirname(p))
  await backupExisting(p, backupsDir, now)
  await writeAtomically(p, JSON.stringify(file, null, 2) + '\n', 'vault file')
}

/**
 * The migration's backup (ARCHITECTURE §4.2): the format-1 file at `vaultPath`, byte for byte, into
 * `<backupsDir>/format1-vault-<ts>-<pid>.json` (0600, fsynced), outside the rotation of writeVaultFile, kept until
 * purgeBackups. Returns its path. Refuses (`io`, nothing written) when the file is not a valid format-1 vault.
 */
export async function writeFormat1Backup(vaultPath: string, backupsDir: string, now: number): Promise<string> {
  let bytes: Buffer
  try {
    bytes = await fs.readFile(vaultPath)
  } catch (e) {
    throw new SecretsError('io', `cannot read vault file (${errnoCode(e)})`)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(bytes.toString('utf8'))
  } catch {
    parsed = null
  }
  if (!vaultFileV1Schema.safeParse(parsed).success) {
    throw new SecretsError('io', 'the vault file is not a format-1 vault; no format-1 backup was written')
  }
  await ensureDir(backupsDir)
  const dest = path.join(backupsDir, `format1-vault-${backupStamp(now)}-${process.pid}.json`)
  try {
    const handle = await fs.open(dest, 'wx', 0o600)
    try {
      await handle.chmod(0o600)
      await handle.writeFile(bytes)
      await handle.sync()
    } finally {
      await handle.close()
    }
  } catch (e) {
    throw new SecretsError('io', `cannot write the format-1 backup (${errnoCode(e)})`)
  }
  try {
    const dirHandle = await fs.open(backupsDir, 'r')
    try { await dirHandle.sync() } finally { await dirHandle.close() }
  } catch {
    // Best effort, as for the vault file.
  }
  return dest
}

/**
 * Delete every backup: the rotating `vault-*.json` and the migration's `format1-vault-*.json`. Called after a
 * passphrase change and when Touch ID is removed or replaced (every backup wraps the same K under an old protector).
 */
export async function purgeBackups(backupsDir: string): Promise<void> {
  const names = [...await listBackups(backupsDir), ...await listBackups(backupsDir, FORMAT1_BACKUP_RE)]
  for (const name of names) {
    try {
      await fs.rm(path.join(backupsDir, name), { force: true })
    } catch (e) {
      throw new SecretsError('io', `cannot delete backup (${errnoCode(e)})`)
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers

function noClock(): never {
  throw new SecretsError('internal', 'Vault needs a clock: pass { now } in VaultDeps')
}

function describeName(name: unknown): string {
  return typeof name === 'string' ? JSON.stringify(name) : String(name)
}

function validateEntryName(name: unknown): asserts name is string {
  if (!isValidVariableName(name)) {
    throw new SecretsError(
      'invalid_name',
      `invalid secret name ${describeName(name)}\nnames match [A-Za-z_][A-Za-z0-9_]* and may not start with ${RESERVED_NAME_PREFIX}`,
    )
  }
}

function validateProjectName(name: unknown): asserts name is string {
  if (typeof name !== 'string' || !isValidProjectName(name)) {
    throw new SecretsError('invalid_name', `invalid project name ${describeName(name)}\nnames: letters, digits, _ . - and /`)
  }
}

function validateEnvName(name: unknown): asserts name is string {
  if (!isValidEnvName(name)) {
    throw new SecretsError(
      'invalid_request',
      `invalid environment name ${describeName(name)}\nenvironment names are lowercase [a-z0-9][a-z0-9_-]{0,31} and never all`,
    )
  }
}

function validateInjectAs(name: unknown, env: string): asserts name is string {
  if (!isValidInjectAs(name)) {
    throw new SecretsError(
      'invalid_request',
      `invalid inject_as variable ${describeName(name)} for environment ${env}\nvariables match [A-Za-z_][A-Za-z0-9_]*, may not start with ${RESERVED_NAME_PREFIX} and are not ${TOKEN_ENV}`,
    )
  }
}

function validateKind(kind: unknown): asserts kind is EntryKind {
  if (kind !== 'value') {
    throw new SecretsError('invalid_request', `invalid kind ${describeName(kind)}; expected value`)
  }
}

function validateRule(rule: unknown): asserts rule is ScopeRule {
  if (!isScopeRule(rule)) throw new SecretsError('invalid_scope', 'invalid scope rule')
}

function copyRule(r: ScopeRule): ScopeRule {
  switch (r.kind) {
    case 'path': return { kind: 'path', dir: r.dir }
    case 'glob': return { kind: 'glob', pattern: r.pattern }
    case 'repo': return { kind: 'repo', identity: r.identity }
    case 'any': return { kind: 'any' }
  }
}

function copySettings(s: Settings): Settings {
  return { ...s, agent_executables: [...s.agent_executables], agent_env_markers: [...s.agent_env_markers] }
}

function byName(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

// ---------------------------------------------------------------------------

export class Vault {
  private _file: VaultFile
  private subkeys: Subkeys | null = null
  private readonly now: () => number

  /**
   * Brand-new format-2 vault in memory: passphrase protector (opts.scrypt ?? SCRYPT_DEFAULTS), no projects,
   * DEFAULT_SETTINGS, fresh identity (private key under IDENTITY_AAD_V2), revision 0, mac computed. Returned already
   * unlocked; the caller must save() and then zero(key).
   */
  static async create(passphrase: Buffer, opts: { scrypt?: ScryptParams; now?: () => number } = {}): Promise<{ vault: Vault; key: Buffer }> {
    const now = opts.now ?? noClock
    const key = generateVaultKey()
    let subkeys: Subkeys | null = null
    try {
      const protector = await createPassphraseProtector(key, passphrase, opts.scrypt ?? SCRYPT_DEFAULTS)
      const id = randomId()
      subkeys = deriveSubkeys(key, id)
      const identity = generateIdentity()
      let privateKey: VaultFile['identity']['private_key']
      try {
        privateKey = encryptWithAad(subkeys.enc, identity.privateKey, Buffer.from(IDENTITY_AAD_V2, 'utf8'), now())
      } finally {
        zero(identity.privateKey)
      }
      const body: Omit<VaultFile, 'mac'> = {
        format: 2,
        id,
        created_at: new Date(now()).toISOString(),
        revision: 0,
        protectors: [protector],
        identity: { public_key: identity.publicKey.toString('base64'), private_key: privateKey },
        projects: [],
        settings: copySettings(DEFAULT_SETTINGS),
      }
      const file: VaultFile = { ...body, mac: computeMac(subkeys.mac, body) }
      const vault = new Vault(file, { now: opts.now })
      vault.unlock(key)
      return { vault, key }
    } catch (e) {
      zero(key)
      throw e
    } finally {
      if (subkeys) { zero(subkeys.enc); zero(subkeys.mac) }
    }
  }

  constructor(file: VaultFile, deps: VaultDeps = {}) {
    this._file = file
    this.now = deps.now ?? noClock
  }

  /** The current file contents (read-only view; do not mutate). */
  get file(): VaultFile {
    return this._file
  }

  // ---- unlock -------------------------------------------------------------

  /**
   * Derive subkeys and verify the MAC, then convert retired file tags to ordinary values in memory.
   * Throws SecretsError('tampered') and stays locked on mismatch.
   * Does NOT retain `vaultKey`; the caller may zero it immediately. May be called on every request.
   */
  unlock(vaultKey: Buffer): void {
    const next = deriveSubkeys(vaultKey, this._file.id)
    if (!verifyMac(next.mac, this._file)) {
      zero(next.enc)
      zero(next.mac)
      this.lock()
      throw new SecretsError('tampered', 'vault integrity check failed: the vault file was modified outside of secrets, or the key is wrong')
    }
    this.lock()
    this.subkeys = next
    // The retired file kind is metadata, not part of the entry AAD. Verify the original MAC before changing it;
    // keep every ciphertext and byte intact, and persist through the next normal save (with its usual backup).
    let converted = false
    for (const project of this._file.projects) {
      for (const entry of project.entries) {
        if (entry.kind === 'file') { entry.kind = 'value'; converted = true }
      }
    }
    // A second unlock must verify the current in-memory representation too. This never writes the disk file.
    if (converted) this._file.mac = computeMac(next.mac, this._file)
  }

  /** Zero and drop the subkeys. Idempotent. */
  lock(): void {
    if (this.subkeys) {
      zero(this.subkeys.enc)
      zero(this.subkeys.mac)
      this.subkeys = null
    }
  }

  get isUnlocked(): boolean {
    return this.subkeys !== null
  }

  /** Try the passphrase protector. Returns a fresh vault-key Buffer the caller owns, or null. Does not call unlock(). */
  async tryPassphrase(passphrase: Buffer): Promise<Buffer | null> {
    const protector = this.passphraseProtector()
    if (!protector) throw new SecretsError('tampered', 'vault integrity check failed: no passphrase protector in the vault file')
    return unwrapWithPassphrase(protector, passphrase)
  }

  private passphraseProtector(): PassphraseProtector | undefined {
    return this._file.protectors.find((p): p is PassphraseProtector => p.type === 'passphrase')
  }

  // ---- Secure Enclave protector (docs/m2-design.md §2; unchanged from v1) -----------------------
  // At most one; adding or removing it rewraps nothing else. Removing or replacing it is followed by purgeBackups() in
  // the agent (older backups carry the old protector, which still unwraps the same K). Like changePassphrase,
  // these mutate in memory only: the caller must save() (which needs unlock()) to persist.

  /** The `se` protector, or null when Touch ID is not enrolled in this vault. */
  seProtector(): SecureEnclaveProtector | null {
    return this._file.protectors.find((p): p is SecureEnclaveProtector => p.type === 'se') ?? null
  }

  /**
   * Wrap the vault key to a Secure Enclave public key (seWrap) and store the protector, replacing an existing `se`
   * protector. `keyBlob` is the helper's base64 `key_blob` (opaque), `publicKey` its 65-byte X9.63 key.
   * First verifies that `vaultKey` belongs to this file, as changePassphrase does (a foreign key would brick the
   * Touch ID path): the MAC of the file as it is now, or, when the vault is unlocked and has unsaved writes, the
   * subkeys held since unlock(). Mismatch → SecretsError('tampered'), nothing changes. A keyBlob that is not
   * canonical non-empty base64, or a public key that is not a P-256 point → SecretsError('internal').
   * created_at = new Date(deps.now()).toISOString().
   */
  addSecureEnclaveProtector(vaultKey: Buffer, keyBlob: string, publicKey: Buffer): void {
    this.verifyVaultKey(vaultKey)
    const blob = decodeBase64(keyBlob)
    if (blob === null || blob.length === 0) throw new SecretsError('internal', 'the Secure Enclave key blob is not base64')
    if (!isP256PublicKey(publicKey)) throw new SecretsError('internal', 'the Secure Enclave public key is not a P-256 point')
    const protector: SecureEnclaveProtector = {
      type: 'se',
      key_blob: keyBlob,
      public_key: publicKey.toString('base64'),
      wrapped: seWrap(vaultKey, publicKey),
      created_at: new Date(this.now()).toISOString(),
    }
    const index = this._file.protectors.findIndex(p => p.type === 'se')
    if (index >= 0) this._file.protectors[index] = protector
    else this._file.protectors.push(protector)
    // A hand-edited file may have carried several (the schema refuses that on read); keep exactly this one.
    this._file.protectors = this._file.protectors.filter(p => p.type !== 'se' || p === protector)
  }

  /** Drop the `se` protector. True when there was one. */
  removeSecureEnclaveProtector(): boolean {
    const before = this._file.protectors.length
    this._file.protectors = this._file.protectors.filter(p => p.type !== 'se')
    return this._file.protectors.length !== before
  }

  /**
   * Unwrap the vault key from the `se` protector with the ECDH shared secret the helper returned for its
   * `wrapped.ephemeral_pub` (seUnwrap). Returns a fresh vault-key Buffer the caller owns, or null when there is no
   * `se` protector or the secret does not open it. Malformed protector fields → SecretsError('tampered').
   * Does not call unlock(): the caller must, which verifies the MAC.
   */
  tryShared(sharedSecret: Buffer): Buffer | null {
    const protector = this.seProtector()
    if (protector === null) return null
    const publicKey = decodeBase64(protector.public_key)
    if (publicKey === null) throw new SecretsError('tampered', 'vault integrity check failed: se protector has a malformed public key')
    return seUnwrap(protector.wrapped, publicKey, sharedSecret)
  }

  /** SecretsError('tampered') unless `vaultKey` is this file's key (see addSecureEnclaveProtector). */
  private verifyVaultKey(vaultKey: Buffer): void {
    const check = deriveSubkeys(vaultKey, this._file.id)
    try {
      const held = this.subkeys
      const ok = verifyMac(check.mac, this._file)
        || (held !== null && constantTimeEqual(check.mac, held.mac) && constantTimeEqual(check.enc, held.enc))
      if (!ok) throw new SecretsError('tampered', 'vault integrity check failed: the key does not match the vault file')
    } finally {
      zero(check.enc)
      zero(check.mac)
    }
  }

  private requireUnlocked(): Subkeys {
    if (!this.subkeys) throw new SecretsError('internal', 'vault is locked')
    return this.subkeys
  }

  /**
   * Run a mutation whose inputs were validated already, then re-check the whole file (schema and §3 invariants). Any
   * failure restores the file as it was (in place, so `vault.file` keeps its identity) and throws.
   */
  private apply<T>(mutate: () => T): T {
    const snapshot = structuredClone(this._file)
    try {
      const out = mutate()
      const problem = vaultFileProblem(this._file)
      if (problem !== null) throw new SecretsError('internal', `vault invariant violated (${problem}); nothing was changed`)
      return out
    } catch (e) {
      Object.assign(this._file, snapshot)
      throw e
    }
  }

  // ---- reads that need no key ------------------------------------------------

  settings(): Settings {
    return copySettings(this._file.settings)
  }

  project(id: string): Project | undefined {
    return this._file.projects.find(p => p.id === id)
  }

  entry(projectId: string, env: string, name: string): Entry | undefined {
    return this.project(projectId)?.entries.find(e => e.env === env && e.name === name)
  }

  private requireProject(id: string): Project {
    const p = this.project(id)
    if (p === undefined) throw new SecretsError('not_found', `no project with id ${describeName(id)}`)
    return p
  }

  private requireEnv(project: Project, env: string): Environment {
    const e = project.environments.find(x => x.name === env)
    if (e === undefined) {
      throw new SecretsError(
        'unknown_env',
        `${describeName(env)} doesn't exist in ${project.name} yet\nenvironments: ${environmentList(project.environments)}`,
      )
    }
    return e
  }

  private requireEntry(project: Project, env: string, name: string): Entry {
    const e = project.entries.find(x => x.env === env && x.name === name)
    if (e === undefined) throw new SecretsError('not_found', `${name} has no ${env} entry in ${project.name}`)
    return e
  }

  // ---- reads that need the key (throw SecretsError('internal') when locked) ----

  /**
   * Decrypt one entry of a project (its AAD names the project, the environment and the entry). Throws 'tampered' when
   * the ciphertext does not authenticate (moved to another entry, environment or project, or modified). Fresh Buffer.
   */
  decrypt(projectId: string, entry: Entry): Buffer {
    const sub = this.requireUnlocked()
    try {
      return decryptWithAad(sub.enc, entry.value, entryAad({ projectId, env: entry.env, entryId: entry.id }))
    } catch (e) {
      if (e instanceof SecretsError && e.code === 'tampered') {
        const where = this.project(projectId)?.name ?? projectId
        throw new SecretsError('tampered', `vault integrity check failed: the ${entry.env} value of ${entry.name} in ${where} failed to authenticate`)
      }
      throw e
    }
  }

  // ---- projects ------------------------------------------------------------------

  /** Validates the rules: each a scope rule, owned by no other project (`exists`); duplicates collapsed. */
  private checkNewRules(scopes: unknown, owner: Project | null): ScopeRule[] {
    if (!Array.isArray(scopes) || scopes.length === 0) {
      throw new SecretsError('invalid_request', 'a project needs at least one scope rule')
    }
    const out: ScopeRule[] = []
    for (const r of scopes) {
      validateRule(r)
      if (out.some(o => scopeRuleEquals(o, r))) continue
      const other = this._file.projects.find(p => p !== owner && p.scopes.some(s => scopeRuleEquals(s, r)))
      if (other !== undefined) throw new SecretsError('exists', `${formatScopeRule(r)} already belongs to project ${other.name}`)
      out.push(copyRule(r))
    }
    return out
  }

  private checkFreeName(name: string, self: Project | null): void {
    const clash = this._file.projects.find(p => p !== self && sameProjectName(p.name, name))
    if (clash !== undefined) throw new SecretsError('exists', `project ${clash.name} already exists`)
  }

  /** A new project with SEEDED_ENVIRONMENTS, no default, no entries. invalid_name / exists / invalid_scope / invalid_request. */
  addProject(name: string, scopes: ScopeRule[]): Project {
    this.requireUnlocked()
    validateProjectName(name)
    this.checkFreeName(name, null)
    const rules = this.checkNewRules(scopes, null)
    const project: Project = {
      id: randomId(),
      name,
      scopes: rules,
      environments: SEEDED_ENVIRONMENTS.map(e => ({ ...e })),
      entries: [],
      created_at: new Date(this.now()).toISOString(),
    }
    return this.apply(() => {
      this._file.projects.push(project)
      return project
    })
  }

  /** Keeps the id and every ciphertext. A change of case only is allowed. */
  renameProject(id: string, to: string): void {
    this.requireUnlocked()
    const project = this.requireProject(id)
    validateProjectName(to)
    this.checkFreeName(to, project)
    this.apply(() => { project.name = to })
  }

  /** Refused while it has entries unless `deleteEntries` (invalid_request). */
  removeProject(id: string, opts: { deleteEntries: boolean }): void {
    this.requireUnlocked()
    const project = this.requireProject(id)
    if (project.entries.length > 0 && opts.deleteEntries !== true) {
      throw new SecretsError('invalid_request', `${project.name} still has ${project.entries.length} entries`)
    }
    this.apply(() => {
      this._file.projects = this._file.projects.filter(p => p !== project)
    })
  }

  /** `exists` when the rule is already this project's or another's; invalid_scope for a malformed rule. */
  addScope(id: string, rule: ScopeRule): void {
    this.requireUnlocked()
    const project = this.requireProject(id)
    validateRule(rule)
    if (project.scopes.some(s => scopeRuleEquals(s, rule))) {
      throw new SecretsError('exists', `${formatScopeRule(rule)} is already a scope of ${project.name}`)
    }
    const [copy] = this.checkNewRules([rule], project)
    this.apply(() => { project.scopes.push(copy!) })
  }

  /** `not_found` when the rule is not this project's; never the last rule (invalid_request). */
  removeScope(id: string, rule: ScopeRule): void {
    this.requireUnlocked()
    const project = this.requireProject(id)
    validateRule(rule)
    if (!project.scopes.some(s => scopeRuleEquals(s, rule))) {
      throw new SecretsError('not_found', `${formatScopeRule(rule)} is not a scope of ${project.name}`)
    }
    if (project.scopes.length === 1) {
      throw new SecretsError('invalid_request', `${formatScopeRule(rule)} is the last scope of ${project.name}; a project needs at least one`)
    }
    this.apply(() => { project.scopes = project.scopes.filter(s => !scopeRuleEquals(s, rule)) })
  }

  // ---- environments ----------------------------------------------------------------

  /** Appends an environment (name valid and free; inject_as valid when given; an empty inject_as means none). */
  addEnvironment(id: string, env: Environment): void {
    this.requireUnlocked()
    const project = this.requireProject(id)
    if (typeof env !== 'object' || env === null) throw new SecretsError('invalid_request', 'invalid environment')
    validateEnvName(env.name)
    if (project.environments.some(e => e.name === env.name)) {
      throw new SecretsError('exists', `environment ${env.name} already exists in ${project.name}`)
    }
    const next: Environment = { name: env.name }
    if (env.inject_as !== undefined && env.inject_as !== '') {
      validateInjectAs(env.inject_as, env.name)
      next.inject_as = env.inject_as
    }
    this.apply(() => { project.environments.push(next) })
  }

  /** Sets (or, with null, removes) an environment's inject_as. */
  updateEnvironment(id: string, name: string, injectAs: string | null): void {
    this.requireUnlocked()
    const project = this.requireProject(id)
    const env = this.requireEnv(project, name)
    if (injectAs !== null) validateInjectAs(injectAs, name)
    this.apply(() => {
      if (injectAs === null) delete env.inject_as
      else env.inject_as = injectAs
    })
  }

  /**
   * Removes an environment, refused while it has entries unless `deleteEntries` (then they go too); clears the default
   * when it was it. Returns the names of the entries removed, sorted.
   */
  removeEnvironment(id: string, name: string, opts: { deleteEntries: boolean }): string[] {
    this.requireUnlocked()
    const project = this.requireProject(id)
    this.requireEnv(project, name)
    const doomed = project.entries.filter(e => e.env === name)
    if (doomed.length > 0 && opts.deleteEntries !== true) {
      throw new SecretsError('invalid_request', `${name} still has ${doomed.length} entries in ${project.name}`)
    }
    return this.apply(() => {
      project.entries = project.entries.filter(e => e.env !== name)
      project.environments = project.environments.filter(e => e.name !== name)
      if (project.default_env === name) delete project.default_env
      return doomed.map(e => e.name).sort(byName)
    })
  }

  /**
   * Renames an environment. Every entry of `from` is decrypted and re-encrypted under the AAD of `to` (the
   * environment is inside each value's authenticated data), keeping its id and `updated_at`; the environment keeps its
   * position and inject_as; the default follows. All or nothing: every value is re-encrypted before anything changes,
   * so one that fails to authenticate ('tampered') leaves the vault as it was. Errors: `from` unknown → unknown_env;
   * `to` invalid, reserved or equal to `from` → invalid_request; `to` existing → exists. Returns the names re-encrypted.
   */
  renameEnvironment(id: string, from: string, to: string): string[] {
    const sub = this.requireUnlocked()
    const project = this.requireProject(id)
    const env = this.requireEnv(project, from)
    validateEnvName(to)
    if (to === from) throw new SecretsError('invalid_request', `environment ${from} is already called ${to}`)
    if (project.environments.some(e => e.name === to)) {
      throw new SecretsError('exists', `environment ${to} already exists in ${project.name}`)
    }
    const holders = project.entries.filter(e => e.env === from)
    const staged: { entry: Entry; value: Entry['value'] }[] = []
    for (const entry of holders) {
      const plaintext = this.decrypt(project.id, entry)
      try {
        const next = encryptWithAad(sub.enc, plaintext, entryAad({ projectId: project.id, env: to, entryId: entry.id }), this.now())
        staged.push({ entry, value: { ...next, updated_at: entry.value.updated_at } })
      } finally {
        zero(plaintext)
      }
    }
    return this.apply(() => {
      for (const { entry, value } of staged) {
        entry.env = to
        entry.value = value
      }
      env.name = to
      if (project.default_env === from) project.default_env = to
      return holders.map(h => h.name).sort(byName)
    })
  }

  /** `env` must be an environment of the project; null clears the default. */
  setDefault(id: string, env: string | null): void {
    this.requireUnlocked()
    const project = this.requireProject(id)
    if (env !== null) this.requireEnv(project, env)
    this.apply(() => {
      if (env === null) delete project.default_env
      else project.default_env = env
    })
  }

  // ---- entries ------------------------------------------------------------------

  /**
   * Add (`replace` false: the entry must not exist → `exists`) or edit (`replace` true: it must exist → `not_found`) one
   * entry of (project, env), encrypting `plaintext` under its entry AAD. Creating: a new id, kind ?? 'value', notes
   * when given, created_at now. Editing: the same id (grants and tokens naming it keep covering it), kind and notes
   * changed only when given. Errors: invalid_name, unknown_env, not_found (project), invalid_request (size, kind).
   */
  setEntry(
    projectId: string, env: string, name: string, plaintext: Buffer,
    opts: { replace: boolean; kind?: EntryKind; notes?: string },
  ): { entry: Entry; created: boolean } {
    const sub = this.requireUnlocked()
    validateEntryName(name)
    if (!Buffer.isBuffer(plaintext)) throw new SecretsError('invalid_request', `value for ${name} must be a Buffer`)
    if (plaintext.length > MAX_VALUE_BYTES) {
      throw new SecretsError('invalid_request', `value for ${name} is larger than ${MAX_VALUE_BYTES} bytes`)
    }
    if (opts.kind !== undefined) validateKind(opts.kind)
    if (opts.notes !== undefined && typeof opts.notes !== 'string') {
      throw new SecretsError('invalid_request', `notes for ${name} must be a string`)
    }
    const project = this.requireProject(projectId)
    this.requireEnv(project, env)
    const existing = project.entries.find(e => e.env === env && e.name === name)
    if (existing !== undefined && opts.replace !== true) {
      throw new SecretsError('exists', `${name} already has a ${env} entry in ${project.name}`)
    }
    if (existing === undefined && opts.replace === true) {
      throw new SecretsError('not_found', `${name} has no ${env} entry in ${project.name}`)
    }
    const entryId = existing?.id ?? randomId()
    const value = encryptWithAad(sub.enc, plaintext, entryAad({ projectId: project.id, env, entryId }), this.now())
    return this.apply(() => {
      if (existing !== undefined) {
        existing.value = value
        if (opts.kind !== undefined) existing.kind = opts.kind
        if (opts.notes !== undefined) existing.notes = opts.notes
        return { entry: existing, created: false }
      }
      const entry: Entry = { id: entryId, env, name, kind: opts.kind ?? 'value', value, created_at: new Date(this.now()).toISOString() }
      if (opts.notes !== undefined) entry.notes = opts.notes
      project.entries.push(entry)
      return { entry, created: true }
    })
  }

  /** Edit atomically, preserving identity and omitted fields. Environment moves rebind the ciphertext's AAD. */
  updateEntry(projectId: string, env: string, name: string, patch: {
    toName?: string; toEnv?: string; value?: Buffer; kind?: EntryKind; notes?: string | null
  }): Entry {
    const sub = this.requireUnlocked()
    const project = this.requireProject(projectId)
    this.requireEnv(project, env)
    const entry = this.requireEntry(project, env, name)
    const toName = patch.toName ?? name
    const toEnv = patch.toEnv ?? env
    validateEntryName(toName)
    this.requireEnv(project, toEnv)
    if (project.entries.some(e => e !== entry && e.env === toEnv && e.name === toName)) {
      throw new SecretsError('exists', `${toName} already has a ${toEnv} entry in ${project.name}`)
    }
    if (patch.value !== undefined && (!Buffer.isBuffer(patch.value) || patch.value.length > MAX_VALUE_BYTES)) {
      throw new SecretsError('invalid_request', `value for ${name} must be a Buffer of at most ${MAX_VALUE_BYTES} bytes`)
    }
    if (patch.kind !== undefined) validateKind(patch.kind)
    if (patch.notes !== undefined && patch.notes !== null && typeof patch.notes !== 'string') {
      throw new SecretsError('invalid_request', `notes for ${name} must be a string`)
    }
    let value = entry.value
    if (patch.value !== undefined || toEnv !== env) {
      const plaintext = patch.value ?? this.decrypt(project.id, entry)
      try {
        value = encryptWithAad(sub.enc, plaintext, entryAad({ projectId, env: toEnv, entryId: entry.id }), this.now())
      } finally {
        if (patch.value === undefined) zero(plaintext)
      }
    }
    return this.apply(() => {
      entry.name = toName
      entry.env = toEnv
      entry.value = value
      if (patch.kind !== undefined) entry.kind = patch.kind
      if (patch.notes === null) delete entry.notes
      else if (patch.notes !== undefined) entry.notes = patch.notes
      return entry
    })
  }

  removeEntry(projectId: string, env: string, name: string): void {
    this.requireUnlocked()
    const project = this.requireProject(projectId)
    this.requireEnv(project, env)
    const entry = this.requireEntry(project, env, name)
    this.apply(() => { project.entries = project.entries.filter(e => e !== entry) })
  }

  /** Within (project, env): `to` valid and free (`exists`). The entry keeps its id and ciphertext (the AAD has no name). */
  renameEntry(projectId: string, env: string, from: string, to: string): void {
    this.requireUnlocked()
    validateEntryName(to)
    const project = this.requireProject(projectId)
    this.requireEnv(project, env)
    const entry = this.requireEntry(project, env, from)
    if (project.entries.some(e => e.env === env && e.name === to)) {
      throw new SecretsError('exists', `${to} already has a ${env} entry in ${project.name}`)
    }
    this.apply(() => { entry.name = to })
  }

  /**
   * Copy one value from (project, env, name) to (to.projectId, to.env) under the same name, decrypting and
   * re-encrypting here under the target entry's AAD; the value never leaves the vault module. The target environment
   * must exist (unknown_env); the same project and environment → invalid_request; an existing target needs `replace`
   * (`exists`) and keeps its entry id, created_at and notes; a new target gets a new id and the source's notes. The
   * target takes the source's kind. Returns the target entry.
   */
  copyEntry(
    from: { projectId: string; env: string; name: string },
    to: { projectId: string; env: string },
    opts: { replace: boolean },
  ): Entry {
    const sub = this.requireUnlocked()
    const source = this.requireProject(from.projectId)
    this.requireEnv(source, from.env)
    const entry = this.requireEntry(source, from.env, from.name)
    const target = this.requireProject(to.projectId)
    this.requireEnv(target, to.env)
    if (source === target && from.env === to.env) {
      throw new SecretsError('invalid_request', `cannot copy ${from.name} from ${source.name} [${from.env}] to itself`)
    }
    const existing = target.entries.find(e => e.env === to.env && e.name === from.name)
    if (existing !== undefined && opts.replace !== true) {
      throw new SecretsError('exists', `${from.name} already has a ${to.env} entry in ${target.name}`)
    }
    const entryId = existing?.id ?? randomId()
    const plaintext = this.decrypt(source.id, entry)
    let value: Entry['value']
    try {
      value = encryptWithAad(sub.enc, plaintext, entryAad({ projectId: target.id, env: to.env, entryId }), this.now())
    } finally {
      zero(plaintext)
    }
    return this.apply(() => {
      if (existing !== undefined) {
        existing.value = value
        existing.kind = entry.kind
        return existing
      }
      const copy: Entry = { id: entryId, env: to.env, name: entry.name, kind: entry.kind, value, created_at: new Date(this.now()).toISOString() }
      if (entry.notes !== undefined) copy.notes = entry.notes
      target.entries.push(copy)
      return copy
    })
  }

  // ---- settings and protectors ------------------------------------------------------

  /** Merges the defined keys of `patch` and validates the result with settingsSchema (invalid_request with the issues). */
  updateSettings(patch: Partial<Settings>): void {
    this.requireUnlocked()
    if (typeof patch !== 'object' || patch === null) throw new SecretsError('invalid_request', 'invalid settings')
    const merged: Record<string, unknown> = { ...this._file.settings }
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = Array.isArray(value) ? [...value] : value
    }
    const result = settingsSchema.safeParse(merged)
    if (!result.success) {
      const issues = result.error.issues.map(i => `${i.path.join('.') || 'settings'}: ${i.message}`)
      throw new SecretsError('invalid_request', `invalid settings\n${issues.join('\n')}`)
    }
    this.apply(() => { this._file.settings = copySettings(merged as unknown as Settings) })
  }

  /**
   * Re-wrap the vault key under a new passphrase (replaces the single passphrase protector). Requires the
   * raw vault key (the agent re-derives it from `current` via tryPassphrase). Caller must save() then
   * purgeBackups(): older backups wrap the same K under the old passphrase.
   */
  async changePassphrase(vaultKey: Buffer, newPassphrase: Buffer, params?: ScryptParams): Promise<void> {
    // Never wrap a key that does not belong to this file: that would brick the vault.
    const check = deriveSubkeys(vaultKey, this._file.id)
    const ok = verifyMac(check.mac, this._file)
    zero(check.enc)
    zero(check.mac)
    if (!ok) throw new SecretsError('tampered', 'vault integrity check failed: the key does not match the vault file')
    const protector = await createPassphraseProtector(vaultKey, newPassphrase, params ?? SCRYPT_DEFAULTS)
    const index = this._file.protectors.findIndex(p => p.type === 'passphrase')
    if (index >= 0) this._file.protectors[index] = protector
    else this._file.protectors.push(protector)
  }

  /** Increment `revision`, recompute the MAC over the exact object written, persist via writeVaultFile(..., deps.now()). Requires unlocked. */
  async save(p: string, backupsDir: string): Promise<void> {
    const sub = this.requireUnlocked()
    const { mac: _previous, ...body } = this._file
    const next: Omit<VaultFile, 'mac'> = { ...body, revision: this._file.revision + 1 }
    const file: VaultFile = { ...next, mac: computeMac(sub.mac, next) }
    await writeVaultFile(p, file, backupsDir, this.now())
    this._file = file
  }
}
