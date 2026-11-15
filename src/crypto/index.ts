/**
 * Cryptographic primitives. Owner: core (crypto module).
 * All inputs/outputs holding secret material are Buffers. Callers zero() them when done.
 * Algorithms: AES-256-GCM (values, key wrapping), HKDF-SHA256 (subkeys), HMAC-SHA256 (metadata MAC),
 * scrypt (passphrase KDF, Node built-in), X25519 (identity, Node built-in), P-256 ECDH (the M2 `se` protector's ECIES;
 * the Secure Enclave side of the agreement runs in the native helper).
 *
 * Vault format 2 (ARCHITECTURE §3) binds each value to its entry with entryAad() and the identity with IDENTITY_AAD_V2
 * (encryptWithAad / decryptWithAad). The format-1 AAD helpers (aadFor, encryptValue, decryptValue, IDENTITY_AAD) stay
 * for the migration, which decrypts 0.3 values; nothing writes format-1 ciphertexts any more.
 */
import {
  ECDH, createCipheriv, createDecipheriv, createECDH, createHash, createHmac, generateKeyPairSync, hkdfSync, randomBytes,
  randomUUID, scrypt as scryptCallback, timingSafeEqual,
} from 'node:crypto'
import type {
  EncryptedValue, PassphraseProtector, ScryptParams, SecureEnclaveProtector, VaultFile, VaultFileV1,
} from '../types.js'
import { SecretsError } from '../types.js'

export const KEY_BYTES = 32
export const NONCE_BYTES = 12
export const SALT_BYTES = 16
/** The `v1` suffix of the format-1 value AAD (aadFor). Format 2 uses entryAad(). */
export const FORMAT_VERSION = 1
/** Format 2 entry AAD prefix: `load-secrets/entry/v2\0<project.id>\0<env>\0<entry.id>` (ARCHITECTURE §3). */
export const ENTRY_AAD_PREFIX = 'load-secrets/entry/v2'
/** Format 2 AAD of the identity's private key. */
export const IDENTITY_AAD_V2 = 'load-secrets/identity/v2'

/**
 * Default scrypt parameters: N=2^17, r=8, p=1 (~1 s on Apple Silicon, 128 MiB).
 * Node's default maxmem (32 MiB) rejects these: ALWAYS call scrypt with `maxmem: 128 * N * r * 2`.
 */
export const SCRYPT_DEFAULTS: ScryptParams = { N: 1 << 17, r: 8, p: 1 }
/** Cheap parameters for tests. */
export const SCRYPT_TEST: ScryptParams = { N: 1 << 10, r: 8, p: 1 }

export const PROTECTOR_PASSPHRASE_AAD = 'protector:passphrase'
/** M2 ECIES (docs/m2-design.md §2): AES-256-GCM AAD of the `se` protector's wrapped key. */
export const PROTECTOR_SE_AAD = 'protector:se'
/** M2 ECIES: HKDF-SHA256 salt of the `se` protector's key-encryption key. */
export const SE_HKDF_SALT = 'load-secrets/se/v1'
/** X9.63 uncompressed P-256 public key: 0x04 || X || Y. */
export const P256_PUBLIC_KEY_BYTES = 65
/** Raw P-256 private scalar and ECDH shared secret (the X coordinate). */
export const P256_SCALAR_BYTES = 32
/** Format 1 (the migration only): the AAD parts of the identity's private key in a 0.3 vault. */
export const IDENTITY_AAD = { secretId: '__identity__', env: '' } as const

export interface AadParts { secretId: string; env: string }

export interface Subkeys { enc: Buffer; mac: Buffer }

const TAG_BYTES = 16
const WRAPPED_KEY_BYTES = KEY_BYTES + TAG_BYTES
const SCRYPT_MIN_N = 1 << 10
const SCRYPT_MAX_N = 1 << 20
const SCRYPT_MAX_R = 16
const SCRYPT_MAX_P = 4
const HKDF_INFO_ENC = 'load-secrets/enc/v1'
const HKDF_INFO_MAC = 'load-secrets/mac/v1'

function tampered(what: string): SecretsError {
  return new SecretsError('tampered', `vault integrity check failed: ${what}`)
}

/**
 * Strict base64 decoding: returns null unless `s` is a string that Node would itself have produced with
 * `toString('base64')` (canonical alphabet, padding, no whitespace). Extra export for the vault module.
 */
export function decodeBase64(s: unknown): Buffer | null {
  if (typeof s !== 'string') return null
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null
  const buf = Buffer.from(s, 'base64')
  return buf.toString('base64') === s ? buf : null
}

/** Format 1 (the migration only): the AAD of one 0.3 value, `${secretId}\0${env}\0v${FORMAT_VERSION}` as UTF-8. Extra export. */
export function aadFor(parts: AadParts): Buffer {
  return Buffer.from(`${parts.secretId}\0${parts.env}\0v${FORMAT_VERSION}`, 'utf8')
}

/** True when the scrypt parameters are within the range unwrapWithPassphrase accepts. Extra export. */
export function isValidScryptParams(params: ScryptParams): boolean {
  const { N, r, p } = params
  if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false
  if (N < SCRYPT_MIN_N || N > SCRYPT_MAX_N) return false
  if ((N & (N - 1)) !== 0) return false
  if (r < 1 || r > SCRYPT_MAX_R) return false
  if (p < 1 || p > SCRYPT_MAX_P) return false
  return true
}

function scryptKey(passphrase: Buffer, salt: Buffer, params: ScryptParams): Promise<Buffer> {
  const { N, r, p } = params
  return new Promise((resolve, reject) => {
    scryptCallback(passphrase, salt, KEY_BYTES, { N, r, p, maxmem: 128 * N * r * 2 }, (err, key) => {
      if (err) reject(err)
      else resolve(key)
    })
  })
}

/** AES-256-GCM seal: returns ct || tag. */
function gcmSeal(key: Buffer, nonce: Buffer, plaintext: Buffer, aad: Buffer): Buffer {
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(aad)
  const head = cipher.update(plaintext)
  const tail = cipher.final()
  return Buffer.concat([head, tail, cipher.getAuthTag()])
}

/** AES-256-GCM open of ct || tag. Returns a fresh Buffer, or null on authentication failure. */
function gcmOpen(key: Buffer, nonce: Buffer, ctWithTag: Buffer, aad: Buffer): Buffer | null {
  const body = ctWithTag.subarray(0, ctWithTag.length - TAG_BYTES)
  const tag = ctWithTag.subarray(ctWithTag.length - TAG_BYTES)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAAD(aad)
  decipher.setAuthTag(tag)
  const head = decipher.update(body)
  let tail: Buffer
  try {
    tail = decipher.final()
  } catch {
    zero(head)
    return null
  }
  const out = Buffer.alloc(head.length + tail.length)
  head.copy(out, 0)
  tail.copy(out, head.length)
  zero(head)
  zero(tail)
  return out
}

export function generateVaultKey(): Buffer {
  return randomBytes(KEY_BYTES)
}

/** HKDF-SHA256(K, salt = vaultId, info = "load-secrets/enc/v1" | "load-secrets/mac/v1"), 32 bytes each. Does not retain K. */
export function deriveSubkeys(vaultKey: Buffer, vaultId: string): Subkeys {
  if (!Buffer.isBuffer(vaultKey) || vaultKey.length !== KEY_BYTES) {
    throw new SecretsError('internal', `vault key must be ${KEY_BYTES} bytes`)
  }
  const salt = Buffer.from(vaultId, 'utf8')
  const enc = Buffer.from(hkdfSync('sha256', vaultKey, salt, HKDF_INFO_ENC, KEY_BYTES))
  const mac = Buffer.from(hkdfSync('sha256', vaultKey, salt, HKDF_INFO_MAC, KEY_BYTES))
  return { enc, mac }
}

/** AAD = `${secretId}\0${env}\0v${FORMAT_VERSION}` (UTF-8). Fresh random 12-byte nonce. `updated_at` = new Date(now).toISOString(). */
export function encryptValue(enc: Buffer, plaintext: Buffer, aad: AadParts, now: number): EncryptedValue {
  const nonce = randomBytes(NONCE_BYTES)
  const ct = gcmSeal(enc, nonce, plaintext, aadFor(aad))
  return {
    nonce: nonce.toString('base64'),
    ct: ct.toString('base64'),
    updated_at: new Date(now).toISOString(),
  }
}

/** Throws SecretsError('tampered') on auth failure (wrong key, wrong aad, modified ct) or malformed fields (nonce != 12 bytes, ct < 16 bytes). */
export function decryptValue(enc: Buffer, value: EncryptedValue, aad: AadParts): Buffer {
  const nonce = decodeBase64(value.nonce)
  const ct = decodeBase64(value.ct)
  if (nonce === null || nonce.length !== NONCE_BYTES) throw tampered(`malformed nonce for ${aad.secretId}/${aad.env}`)
  if (ct === null || ct.length < TAG_BYTES) throw tampered(`malformed ciphertext for ${aad.secretId}/${aad.env}`)
  const out = gcmOpen(enc, nonce, ct, aadFor(aad))
  if (out === null) throw tampered(`value for ${aad.secretId}/${aad.env} failed to authenticate`)
  return out
}

/**
 * Format 2 entry AAD: UTF-8 `load-secrets/entry/v2` `\0` projectId `\0` env `\0` entryId. A ciphertext moved to another
 * entry, environment or project fails to decrypt.
 */
export function entryAad(p: { projectId: string; env: string; entryId: string }): Buffer {
  return Buffer.from(`${ENTRY_AAD_PREFIX}\0${p.projectId}\0${p.env}\0${p.entryId}`, 'utf8')
}

/** AES-256-GCM under `enc` with `aad`. Fresh random 12-byte nonce. `updated_at` = new Date(now).toISOString(). */
export function encryptWithAad(enc: Buffer, plaintext: Buffer, aad: Buffer, now: number): EncryptedValue {
  const nonce = randomBytes(NONCE_BYTES)
  const ct = gcmSeal(enc, nonce, plaintext, aad)
  return {
    nonce: nonce.toString('base64'),
    ct: ct.toString('base64'),
    updated_at: new Date(now).toISOString(),
  }
}

/**
 * Throws SecretsError('tampered') on auth failure (wrong key, wrong aad, modified ct) or malformed fields (nonce != 12
 * bytes, ct < 16 bytes). The message names nothing: callers that know the entry add its name. Fresh Buffer.
 */
export function decryptWithAad(enc: Buffer, value: EncryptedValue, aad: Buffer): Buffer {
  const nonce = decodeBase64(value?.nonce)
  const ct = decodeBase64(value?.ct)
  if (nonce === null || nonce.length !== NONCE_BYTES) throw tampered('a value has a malformed nonce')
  if (ct === null || ct.length < TAG_BYTES) throw tampered('a value has a malformed ciphertext')
  const out = gcmOpen(enc, nonce, ct, aad)
  if (out === null) throw tampered('a value failed to authenticate')
  return out
}

/**
 * The plaintext length of an encrypted value: decoded ct length − 16 (the GCM tag), without decrypting. Public to
 * anyone who can read the file; the only input to EntrySummary.masking. null when the nonce or ct is malformed.
 */
export function plaintextLength(value: EncryptedValue): number | null {
  if (value === null || typeof value !== 'object') return null
  const nonce = decodeBase64(value.nonce)
  const ct = decodeBase64(value.ct)
  if (nonce === null || nonce.length !== NONCE_BYTES || ct === null || ct.length < TAG_BYTES) return null
  return ct.length - TAG_BYTES
}

/** Hex SHA-256 (token hashes, the migration plan digest). Strings are hashed as UTF-8. */
export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(typeof data === 'string' ? Buffer.from(data, 'utf8') : data).digest('hex')
}

/**
 * Deterministic JSON. JSON.stringify semantics exactly, except object keys are sorted by UTF-16 code unit
 * order: keys with `undefined` values are omitted, `undefined` in arrays becomes null, non-finite numbers
 * become null, strings escaped like JSON.stringify. Throws on functions, symbols and bigint.
 * Property: canonicalJson(JSON.parse(JSON.stringify(x))) === canonicalJson(x).
 */
export function canonicalJson(value: unknown): string {
  const out = serialize(value, new Set())
  if (out === undefined) throw new TypeError('canonicalJson: value is not JSON-serializable')
  return out
}

function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Returns undefined for values JSON.stringify would omit (only `undefined` itself). */
function serialize(value: unknown, ancestors: Set<object>): string | undefined {
  // toJSON first, exactly like JSON.stringify (Date, boxed values with toJSON, ...).
  if (value !== null && (typeof value === 'object' || typeof value === 'bigint')) {
    const toJSON = (value as { toJSON?: unknown }).toJSON
    if (typeof toJSON === 'function') value = (toJSON as () => unknown).call(value)
  }
  switch (typeof value) {
    case 'undefined': return undefined
    case 'boolean': return value ? 'true' : 'false'
    case 'number': return Number.isFinite(value) ? String(value) : 'null'
    case 'string': return JSON.stringify(value)
    case 'bigint': throw new TypeError('canonicalJson: cannot serialize a bigint')
    case 'function': throw new TypeError('canonicalJson: cannot serialize a function')
    case 'symbol': throw new TypeError('canonicalJson: cannot serialize a symbol')
    case 'object': break
    default: throw new TypeError('canonicalJson: unsupported value')
  }
  if (value === null) return 'null'
  // Boxed primitives unbox like JSON.stringify.
  if (value instanceof Number) return serialize(Number(value), ancestors)
  if (value instanceof String) return serialize(String(value), ancestors)
  if (value instanceof Boolean) return serialize(Boolean(value.valueOf()), ancestors)
  const obj = value as object
  if (ancestors.has(obj)) throw new TypeError('canonicalJson: circular structure')
  ancestors.add(obj)
  try {
    if (Array.isArray(obj)) {
      const parts: string[] = new Array(obj.length)
      for (let i = 0; i < obj.length; i++) {
        parts[i] = serialize(obj[i], ancestors) ?? 'null'
      }
      return `[${parts.join(',')}]`
    }
    const keys = Object.keys(obj).sort(compareKeys)
    const parts: string[] = []
    for (const key of keys) {
      const s = serialize((obj as Record<string, unknown>)[key], ancestors)
      if (s !== undefined) parts.push(`${JSON.stringify(key)}:${s}`)
    }
    return `{${parts.join(',')}}`
  } finally {
    ancestors.delete(obj)
  }
}

/**
 * HMAC-SHA256(K_mac, canonicalJson(file without `mac`)) as base64. Format 2, and format 1 for the migration's check of
 * the 0.3 file (the same construction in both formats).
 */
export function computeMac(mac: Buffer, file: Omit<VaultFile, 'mac'> | Omit<VaultFileV1, 'mac'>): string {
  // The runtime object may still carry a `mac` key (a full VaultFile): never include it.
  const { mac: _ignored, ...body } = file as VaultFile
  return createHmac('sha256', mac).update(canonicalJson(body), 'utf8').digest('base64')
}

/** Constant-time comparison against file.mac. False (never throws) on a malformed mac field. */
export function verifyMac(mac: Buffer, file: VaultFile | VaultFileV1): boolean {
  try {
    const given = decodeBase64(file.mac)
    if (given === null) return false
    const expected = Buffer.from(computeMac(mac, file), 'base64')
    return constantTimeEqual(given, expected)
  } catch {
    return false
  }
}

/**
 * Wrap the vault key under scrypt(passphrase, salt, params) → 32-byte KEK → AES-256-GCM with AAD
 * PROTECTOR_PASSPHRASE_AAD. Fresh randomBytes(16) salt and randomBytes(12) nonce on every call.
 */
export async function createPassphraseProtector(vaultKey: Buffer, passphrase: Buffer, params: ScryptParams = SCRYPT_DEFAULTS): Promise<PassphraseProtector> {
  if (!Buffer.isBuffer(vaultKey) || vaultKey.length !== KEY_BYTES) {
    throw new SecretsError('internal', `vault key must be ${KEY_BYTES} bytes`)
  }
  if (!isValidScryptParams(params)) {
    throw new SecretsError('internal', 'scrypt parameters out of the accepted range')
  }
  const salt = randomBytes(SALT_BYTES)
  const kek = await scryptKey(passphrase, salt, params)
  try {
    const nonce = randomBytes(NONCE_BYTES)
    const ct = gcmSeal(kek, nonce, vaultKey, Buffer.from(PROTECTOR_PASSPHRASE_AAD, 'utf8'))
    return {
      type: 'passphrase',
      kdf: 'scrypt',
      N: params.N,
      r: params.r,
      p: params.p,
      salt: salt.toString('base64'),
      wrapped: { nonce: nonce.toString('base64'), ct: ct.toString('base64') },
    }
  } finally {
    zero(kek)
  }
}

/**
 * Validates the protector BEFORE any work (the file is untrusted): kdf === 'scrypt', N a power of two with
 * 2^10 <= N <= 2^20, 1 <= r <= 16, 1 <= p <= 4, salt decodes to 16 bytes, nonce to 12, ct to 48; otherwise
 * throws SecretsError('tampered'). Wrong passphrase (GCM failure) → null, never throws.
 * Returns a fresh Buffer the caller owns.
 */
export async function unwrapWithPassphrase(p: PassphraseProtector, passphrase: Buffer): Promise<Buffer | null> {
  if (p === null || typeof p !== 'object' || p.type !== 'passphrase' || p.kdf !== 'scrypt') {
    throw tampered('passphrase protector has an unexpected type')
  }
  if (!isValidScryptParams({ N: p.N, r: p.r, p: p.p })) {
    throw tampered('passphrase protector has invalid scrypt parameters')
  }
  const salt = decodeBase64(p.salt)
  if (salt === null || salt.length !== SALT_BYTES) throw tampered('passphrase protector has a malformed salt')
  const wrapped = p.wrapped
  if (wrapped === null || typeof wrapped !== 'object') throw tampered('passphrase protector has a malformed wrapped key')
  const nonce = decodeBase64(wrapped.nonce)
  if (nonce === null || nonce.length !== NONCE_BYTES) throw tampered('passphrase protector has a malformed nonce')
  const ct = decodeBase64(wrapped.ct)
  if (ct === null || ct.length !== WRAPPED_KEY_BYTES) throw tampered('passphrase protector has a malformed wrapped key')

  const kek = await scryptKey(passphrase, salt, { N: p.N, r: p.r, p: p.p })
  try {
    return gcmOpen(kek, nonce, ct, Buffer.from(PROTECTOR_PASSPHRASE_AAD, 'utf8'))
  } finally {
    zero(kek)
  }
}

// ---------------------------------------------------------------------------
// Secure Enclave protector: ECIES on P-256 (docs/m2-design.md §2). The helper performs the ECDH with the
// Secure Enclave key; everything symmetric happens here, byte for byte as the Swift side expects.

const P256_CURVE = 'prime256v1'

/** The `wrapped` field of a SecureEnclaveProtector (all base64). */
export type SeWrapped = SecureEnclaveProtector['wrapped']

/**
 * True when `key` is a 65-byte X9.63 uncompressed point (`0x04 || X || Y`) on P-256. Never throws.
 * Extra export (vault, native helper response validation).
 */
export function isP256PublicKey(key: unknown): key is Buffer {
  if (!Buffer.isBuffer(key) || key.length !== P256_PUBLIC_KEY_BYTES || key[0] !== 0x04) return false
  try {
    ECDH.convertKey(key, P256_CURVE)   // decodes the point: throws when it is not on the curve
    return true
  } catch {
    return false
  }
}

/**
 * A P-256 scalar as exactly 32 big-endian bytes: Node's `ecdh.getPrivateKey()` drops leading zero bytes
 * (31 bytes about once in 256 keys), the Swift helper insists on 32. Fresh Buffer; the input is not modified.
 * Throws SecretsError('internal') when `scalar` is empty or longer than 32 bytes. Extra export.
 */
export function padScalar(scalar: Buffer): Buffer {
  if (!Buffer.isBuffer(scalar) || scalar.length === 0 || scalar.length > P256_SCALAR_BYTES) {
    throw new SecretsError('internal', `a P-256 private scalar is 1-${P256_SCALAR_BYTES} bytes`)
  }
  const out = Buffer.alloc(P256_SCALAR_BYTES)
  scalar.copy(out, P256_SCALAR_BYTES - scalar.length)
  return out
}

/** Software P-256 key pair: 32-byte scalar (left-padded) and 65-byte X9.63 public key. For tests and the fake helper. Extra export. */
export function generateP256KeyPair(): { privateKey: Buffer; publicKey: Buffer } {
  const ecdh = createECDH(P256_CURVE)
  const publicKey = ecdh.generateKeys()
  const raw = ecdh.getPrivateKey()
  try {
    return { privateKey: padScalar(raw), publicKey }
  } finally {
    zero(raw)
  }
}

/** createECDH with a validated scalar, or SecretsError('internal'). The caller drops the object when done. */
function ecdhWith(privateScalar: Buffer): ECDH {
  const padded = padScalar(privateScalar)
  try {
    const ecdh = createECDH(P256_CURVE)
    try {
      ecdh.setPrivateKey(padded)
    } catch {
      throw new SecretsError('internal', 'not a valid P-256 private scalar')
    }
    return ecdh
  } finally {
    zero(padded)
  }
}

/**
 * Software ECDH on P-256: the 32-byte X coordinate of privateScalar · peerPublicKey, exactly what the Swift
 * helper returns as `shared_secret` (and what Node's `ecdh.computeSecret` gives). `privateScalar` may be shorter
 * than 32 bytes (Node's getPrivateKey()); it is left-padded. For tests and the fake helper: the agent never holds
 * the Secure Enclave private key. Throws SecretsError('internal') on an invalid scalar or public key.
 */
export function ecdhSharedSecret(privateScalar: Buffer, peerPublicKey: Buffer): Buffer {
  if (!isP256PublicKey(peerPublicKey)) throw new SecretsError('internal', 'not a P-256 X9.63 uncompressed public key')
  const ecdh = ecdhWith(privateScalar)
  const secret = ecdh.computeSecret(peerPublicKey)
  if (secret.length === P256_SCALAR_BYTES) return secret
  const out = padScalar(secret)
  zero(secret)
  return out
}

/** KEK = HKDF-SHA256(ikm = shared, salt = SE_HKDF_SALT, info = ephemeral_pub || recipient_pub, 32 bytes). */
function seKek(sharedSecret: Buffer, ephemeralPub: Buffer, recipientPub: Buffer): Buffer {
  const info = Buffer.concat([ephemeralPub, recipientPub])
  return Buffer.from(hkdfSync('sha256', sharedSecret, Buffer.from(SE_HKDF_SALT, 'utf8'), info, KEY_BYTES))
}

/**
 * Wrap the vault key to a Secure Enclave public key (docs/m2-design.md §2): fresh ephemeral P-256 key (or
 * `ephemeral.privateKey`, a 1-32 byte scalar, for known-answer tests), shared = ECDH X coordinate, KEK =
 * HKDF-SHA256(shared, salt "load-secrets/se/v1", info ephemeral_pub || recipient_pub), ct = AES-256-GCM(KEK,
 * random 12-byte nonce, AAD "protector:se") || tag (48 bytes). Every intermediate secret is zeroed.
 * Throws SecretsError('internal') on a vault key that is not 32 bytes, an invalid recipient key or scalar.
 */
export function seWrap(vaultKey: Buffer, recipientPublicKey: Buffer, ephemeral?: { privateKey: Buffer }): SeWrapped {
  if (!Buffer.isBuffer(vaultKey) || vaultKey.length !== KEY_BYTES) {
    throw new SecretsError('internal', `vault key must be ${KEY_BYTES} bytes`)
  }
  if (!isP256PublicKey(recipientPublicKey)) {
    throw new SecretsError('internal', 'the Secure Enclave public key is not a P-256 X9.63 uncompressed point')
  }
  let ecdh: ECDH
  let ephemeralPub: Buffer
  if (ephemeral !== undefined) {
    ecdh = ecdhWith(ephemeral.privateKey)
    ephemeralPub = ecdh.getPublicKey()
  } else {
    ecdh = createECDH(P256_CURVE)
    ephemeralPub = ecdh.generateKeys()
  }
  const shared = ecdh.computeSecret(recipientPublicKey)
  const kek = seKek(shared, ephemeralPub, recipientPublicKey)
  try {
    const nonce = randomBytes(NONCE_BYTES)
    const ct = gcmSeal(kek, nonce, vaultKey, Buffer.from(PROTECTOR_SE_AAD, 'utf8'))
    return { ephemeral_pub: ephemeralPub.toString('base64'), nonce: nonce.toString('base64'), ct: ct.toString('base64') }
  } finally {
    zero(shared)
    zero(kek)
  }
}

/**
 * Unwrap the vault key from an `se` protector given the ECDH shared secret the helper returned for
 * `wrapped.ephemeral_pub`. The file is untrusted: `wrapped` must be an object whose ephemeral_pub decodes to a
 * P-256 X9.63 point, nonce to 12 bytes and ct to exactly 48; `recipientPublicKey` (the protector's public_key) must
 * be a P-256 X9.63 point; otherwise SecretsError('tampered'). A `sharedSecret` that is not 32 bytes is a caller bug:
 * SecretsError('internal'). Wrong shared secret, wrong recipient key or modified ct (GCM failure) → null.
 * Returns a fresh Buffer the caller owns.
 */
export function seUnwrap(wrapped: SeWrapped, recipientPublicKey: Buffer, sharedSecret: Buffer): Buffer | null {
  if (!Buffer.isBuffer(sharedSecret) || sharedSecret.length !== P256_SCALAR_BYTES) {
    throw new SecretsError('internal', `the ECDH shared secret must be ${P256_SCALAR_BYTES} bytes`)
  }
  if (wrapped === null || typeof wrapped !== 'object') throw tampered('se protector has a malformed wrapped key')
  if (!isP256PublicKey(recipientPublicKey)) throw tampered('se protector has a malformed public key')
  const ephemeralPub = decodeBase64(wrapped.ephemeral_pub)
  if (ephemeralPub === null || !isP256PublicKey(ephemeralPub)) throw tampered('se protector has a malformed ephemeral key')
  const nonce = decodeBase64(wrapped.nonce)
  if (nonce === null || nonce.length !== NONCE_BYTES) throw tampered('se protector has a malformed nonce')
  const ct = decodeBase64(wrapped.ct)
  if (ct === null || ct.length !== WRAPPED_KEY_BYTES) throw tampered('se protector has a malformed wrapped key')
  const kek = seKek(sharedSecret, ephemeralPub, recipientPublicKey)
  try {
    return gcmOpen(kek, nonce, ct, Buffer.from(PROTECTOR_SE_AAD, 'utf8'))
  } finally {
    zero(kek)
  }
}

// DER prefixes Node emits for X25519 keys; the raw 32-byte key is the suffix in both encodings.
const X25519_SPKI_BYTES = 44
const X25519_PKCS8_BYTES = 48

/** X25519 keypair, raw 32-byte keys. */
export function generateIdentity(): { publicKey: Buffer; privateKey: Buffer } {
  const pair = generateKeyPairSync('x25519')
  const spki = pair.publicKey.export({ type: 'spki', format: 'der' })
  const pkcs8 = pair.privateKey.export({ type: 'pkcs8', format: 'der' })
  try {
    if (spki.length !== X25519_SPKI_BYTES || pkcs8.length !== X25519_PKCS8_BYTES) {
      throw new SecretsError('internal', 'unexpected X25519 key encoding')
    }
    const publicKey = Buffer.alloc(KEY_BYTES)
    const privateKey = Buffer.alloc(KEY_BYTES)
    spki.copy(publicKey, 0, spki.length - KEY_BYTES)
    pkcs8.copy(privateKey, 0, pkcs8.length - KEY_BYTES)
    return { publicKey, privateKey }
  } finally {
    zero(pkcs8)
  }
}

/** Overwrite with zeros. Safe on already-zeroed, empty, null or undefined buffers. */
export function zero(buf: Buffer | undefined | null): void {
  if (buf && buf.length > 0) buf.fill(0)
}

/** UUID v4. */
export function randomId(): string {
  return randomUUID()
}

/** Constant-time equality for equal-length buffers; false if lengths differ. */
export function constantTimeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) return false
  if (a.length === 0) return true
  return timingSafeEqual(a, b)
}
