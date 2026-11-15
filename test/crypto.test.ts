import { describe, it, expect } from 'vitest'
import { createPrivateKey, createPublicKey, diffieHellman } from 'node:crypto'
import { createCipheriv, createHash } from 'node:crypto'
import {
  ENTRY_AAD_PREFIX, FORMAT_VERSION, IDENTITY_AAD, IDENTITY_AAD_V2, KEY_BYTES, NONCE_BYTES, PROTECTOR_PASSPHRASE_AAD,
  SALT_BYTES, SCRYPT_DEFAULTS, SCRYPT_TEST,
  aadFor, canonicalJson, computeMac, constantTimeEqual, createPassphraseProtector, decodeBase64, decryptValue,
  decryptWithAad, deriveSubkeys, encryptValue, encryptWithAad, entryAad, generateIdentity, generateVaultKey,
  isValidScryptParams, plaintextLength, randomId, sha256Hex, unwrapWithPassphrase, verifyMac, zero,
} from '../src/crypto/index.js'
import { DEFAULT_SETTINGS, SecretsError } from '../src/types.js'
import type { PassphraseProtector, SecureEnclaveProtector, VaultFile, VaultFileV1 } from '../src/types.js'

const NOW = Date.UTC(2026, 0, 2, 3, 4, 5, 678)

function expectSecretsError(fn: () => unknown, code: string): SecretsError {
  let caught: unknown
  try {
    fn()
  } catch (e) {
    caught = e
  }
  expect(caught).toBeInstanceOf(SecretsError)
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
  expect(caught).toBeInstanceOf(SecretsError)
  expect((caught as SecretsError).code).toBe(code)
  return caught as SecretsError
}

function flipByte(b64: string, index: number): string {
  const buf = Buffer.from(b64, 'base64')
  const i = index < 0 ? buf.length + index : index
  buf[i] = buf[i]! ^ 0x01
  return buf.toString('base64')
}

const ISO = new Date(NOW).toISOString()
const fakeValue = (fill: number, len = 20) => ({ nonce: Buffer.alloc(12, fill).toString('base64'), ct: Buffer.alloc(len, fill + 1).toString('base64'), updated_at: ISO })
const passphraseProtector: PassphraseProtector = {
  type: 'passphrase', kdf: 'scrypt', N: SCRYPT_TEST.N, r: SCRYPT_TEST.r, p: SCRYPT_TEST.p,
  salt: Buffer.alloc(16, 1).toString('base64'),
  wrapped: { nonce: Buffer.alloc(12, 2).toString('base64'), ct: Buffer.alloc(48, 3).toString('base64') },
}

/** A structurally valid format-2 vault body for MAC tests (the mac itself is filled in by the tests). */
function sampleBody(id = '7e0b5a1c-2c3d-4e5f-8a9b-0c1d2e3f4a5b'): Omit<VaultFile, 'mac'> {
  return {
    format: 2,
    id,
    created_at: ISO,
    revision: 3,
    protectors: [{ ...passphraseProtector }],
    identity: { public_key: Buffer.alloc(32, 4).toString('base64'), private_key: fakeValue(5, 48) },
    projects: [{
      id: '0b7e5a1c-2c3d-4e5f-8a9b-0c1d2e3f4a5b',
      name: 'api',
      scopes: [{ kind: 'repo', identity: 'github.com/acme/app' }, { kind: 'path', dir: '/tmp/x' }],
      environments: [{ name: 'prod' }, { name: 'staging', inject_as: 'APP_ENV' }],
      default_env: 'staging',
      entries: [{
        id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', env: 'staging', name: 'DATABASE_URL', kind: 'value',
        value: fakeValue(7), created_at: ISO,
      }],
      created_at: ISO,
    }],
    settings: { ...DEFAULT_SETTINGS, agent_executables: [...DEFAULT_SETTINGS.agent_executables], agent_env_markers: [...DEFAULT_SETTINGS.agent_env_markers] },
  }
}

/** A structurally valid format-1 (0.3) body: the migration verifies its MAC with the same functions. */
function sampleBodyV1(): Omit<VaultFileV1, 'mac'> {
  return {
    format: 1,
    id: '7e0b5a1c-2c3d-4e5f-8a9b-0c1d2e3f4a5b',
    created_at: ISO,
    revision: 3,
    protectors: [{ ...passphraseProtector }],
    identity: { public_key: Buffer.alloc(32, 4).toString('base64'), private_key: fakeValue(5, 48) },
    environments: [{ name: 'dev', protected: false }, { name: 'prod', protected: true }],
    secrets: [{
      id: '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d', name: 'DATABASE_URL', kind: 'value',
      scopes: [{ kind: 'repo', identity: 'github.com/acme/app' }], values: { dev: fakeValue(7) }, created_at: ISO,
    }],
    defaults: [{ scope: { kind: 'repo', identity: 'github.com/acme/app' }, env: 'dev' }],
    settings: { lock_on_sleep: true, agent_idle_minutes: 30, clipboard_clear_seconds: 30 },
  }
}

describe('keys and subkeys', () => {
  it('generateVaultKey returns 32 random bytes', () => {
    const a = generateVaultKey()
    const b = generateVaultKey()
    expect(a.length).toBe(KEY_BYTES)
    expect(b.length).toBe(KEY_BYTES)
    expect(a.equals(b)).toBe(false)
    expect(a.equals(Buffer.alloc(32))).toBe(false)
  })

  it('deriveSubkeys is deterministic, domain-separated, and bound to the vault id', () => {
    const k = generateVaultKey()
    const s1 = deriveSubkeys(k, 'vault-a')
    const s2 = deriveSubkeys(k, 'vault-a')
    const s3 = deriveSubkeys(k, 'vault-b')
    expect(s1.enc.length).toBe(32)
    expect(s1.mac.length).toBe(32)
    expect(s1.enc.equals(s2.enc)).toBe(true)
    expect(s1.mac.equals(s2.mac)).toBe(true)
    expect(s1.enc.equals(s1.mac)).toBe(false)
    expect(s1.enc.equals(s3.enc)).toBe(false)
    expect(s1.mac.equals(s3.mac)).toBe(false)
  })

  it('deriveSubkeys does not retain the key (zeroing K leaves the subkeys usable)', () => {
    const k = generateVaultKey()
    const before = deriveSubkeys(k, 'id')
    const copy = Buffer.from(before.enc)
    zero(k)
    expect(k.equals(Buffer.alloc(32))).toBe(true)
    expect(before.enc.equals(copy)).toBe(true)
    const pt = Buffer.from('hello')
    const ev = encryptValue(before.enc, pt, { secretId: 's', env: 'dev' }, NOW)
    expect(decryptValue(before.enc, ev, { secretId: 's', env: 'dev' }).toString()).toBe('hello')
  })

  it('deriveSubkeys rejects a key of the wrong length', () => {
    expectSecretsError(() => deriveSubkeys(Buffer.alloc(16), 'id'), 'internal')
  })
})

describe('encryptValue / decryptValue (format 1: the migration reads 0.3 values with them)', () => {
  const enc = deriveSubkeys(Buffer.alloc(32, 9), 'vault').enc
  const aad = { secretId: 'secret-1', env: 'dev' }

  it('round-trips text, binary and empty plaintexts and stamps updated_at from now', () => {
    for (const pt of [Buffer.from('postgres://u:p@h/db'), Buffer.from([0, 255, 1, 254, 0]), Buffer.alloc(0), Buffer.alloc(70000, 0xab)]) {
      const ev = encryptValue(enc, pt, aad, NOW)
      expect(ev.updated_at).toBe('2026-01-02T03:04:05.678Z')
      expect(Buffer.from(ev.nonce, 'base64').length).toBe(NONCE_BYTES)
      expect(Buffer.from(ev.ct, 'base64').length).toBe(pt.length + 16)
      const out = decryptValue(enc, ev, aad)
      expect(out.equals(pt)).toBe(true)
      expect(out).not.toBe(pt)
    }
  })

  it('uses a fresh nonce on every call', () => {
    const pt = Buffer.from('same')
    const a = encryptValue(enc, pt, aad, NOW)
    const b = encryptValue(enc, pt, aad, NOW)
    expect(a.nonce).not.toBe(b.nonce)
    expect(a.ct).not.toBe(b.ct)
  })

  it('aad binds secret id, environment and format version', () => {
    expect(aadFor({ secretId: 'abc', env: 'dev' }).toString('utf8')).toBe(`abc\0dev\0v${FORMAT_VERSION}`)
    expect(aadFor(IDENTITY_AAD).toString('utf8')).toBe('__identity__\0\0v1')
  })

  it('relabelling a ciphertext to another environment fails with tampered', () => {
    const ev = encryptValue(enc, Buffer.from('prod-value'), { secretId: 's', env: 'prod' }, NOW)
    expectSecretsError(() => decryptValue(enc, ev, { secretId: 's', env: 'staging' }), 'tampered')
    expectSecretsError(() => decryptValue(enc, ev, { secretId: 's', env: 'all' }), 'tampered')
    expect(decryptValue(enc, ev, { secretId: 's', env: 'prod' }).toString()).toBe('prod-value')
  })

  it('relabelling a ciphertext to another secret id fails with tampered', () => {
    const ev = encryptValue(enc, Buffer.from('v'), { secretId: 'id-1', env: 'dev' }, NOW)
    expectSecretsError(() => decryptValue(enc, ev, { secretId: 'id-2', env: 'dev' }), 'tampered')
  })

  it('a different key fails with tampered', () => {
    const ev = encryptValue(enc, Buffer.from('v'), aad, NOW)
    const other = deriveSubkeys(Buffer.alloc(32, 10), 'vault').enc
    expectSecretsError(() => decryptValue(other, ev, aad), 'tampered')
  })

  it('flipping any byte of the ciphertext, tag or nonce fails with tampered', () => {
    const ev = encryptValue(enc, Buffer.from('twelve bytes'), aad, NOW)
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: flipByte(ev.ct, 0) }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: flipByte(ev.ct, 5) }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: flipByte(ev.ct, -1) }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, nonce: flipByte(ev.nonce, 3) }, aad), 'tampered')
  })

  it('rejects malformed fields before touching the cipher', () => {
    const ev = encryptValue(enc, Buffer.from('x'), aad, NOW)
    expectSecretsError(() => decryptValue(enc, { ...ev, nonce: Buffer.alloc(11).toString('base64') }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, nonce: Buffer.alloc(13).toString('base64') }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: Buffer.alloc(15).toString('base64') }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: '' }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: 'not base64!!' }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, nonce: 'AAAA AAAAAAAAAAA=' }, aad), 'tampered')
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: 123 as unknown as string }, aad), 'tampered')
  })

  it('a 16-byte ciphertext (empty plaintext) is the smallest accepted and still authenticated', () => {
    const ev = encryptValue(enc, Buffer.alloc(0), aad, NOW)
    expect(Buffer.from(ev.ct, 'base64').length).toBe(16)
    expect(decryptValue(enc, ev, aad).length).toBe(0)
    expectSecretsError(() => decryptValue(enc, { ...ev, ct: flipByte(ev.ct, 2) }, aad), 'tampered')
  })
})

describe('format 2: entryAad, encryptWithAad / decryptWithAad, plaintextLength, sha256Hex', () => {
  const enc = deriveSubkeys(Buffer.alloc(32, 9), 'vault').enc
  const ids = { projectId: '0b7e5a1c-2c3d-4e5f-8a9b-0c1d2e3f4a5b', env: 'staging', entryId: '91d2b3c4-5e6f-4a7b-8c9d-0e1f2a3b4c5d' }

  it('the constants match ARCHITECTURE §3 byte for byte', () => {
    expect(ENTRY_AAD_PREFIX).toBe('load-secrets/entry/v2')
    expect(IDENTITY_AAD_V2).toBe('load-secrets/identity/v2')
  })

  it('entryAad is load-secrets/entry/v2 NUL project id NUL env NUL entry id, UTF-8', () => {
    const aad = entryAad(ids)
    expect(aad.toString('utf8')).toBe(`load-secrets/entry/v2\0${ids.projectId}\0staging\0${ids.entryId}`)
    expect(aad.equals(Buffer.concat([
      Buffer.from('load-secrets/entry/v2'), Buffer.from([0]), Buffer.from(ids.projectId), Buffer.from([0]),
      Buffer.from('staging'), Buffer.from([0]), Buffer.from(ids.entryId),
    ]))).toBe(true)
    // NUL separators: shifting text between fields changes the bytes.
    expect(entryAad({ projectId: 'a', env: 'bc', entryId: 'd' }).equals(entryAad({ projectId: 'ab', env: 'c', entryId: 'd' }))).toBe(false)
  })

  it('round-trips, stamps updated_at, uses a fresh nonce, and is plain AES-256-GCM with the AAD (independent check)', () => {
    const pt = Buffer.from('postgres://u:p@h/db')
    const a = encryptWithAad(enc, pt, entryAad(ids), NOW)
    const b = encryptWithAad(enc, pt, entryAad(ids), NOW)
    expect(a.updated_at).toBe('2026-01-02T03:04:05.678Z')
    expect(a.nonce).not.toBe(b.nonce)
    expect(decryptWithAad(enc, a, entryAad(ids)).equals(pt)).toBe(true)
    const c = createCipheriv('aes-256-gcm', enc, Buffer.from(a.nonce, 'base64'))
    c.setAAD(entryAad(ids))
    const expected = Buffer.concat([c.update(pt), c.final(), c.getAuthTag()])
    expect(Buffer.from(a.ct, 'base64').equals(expected)).toBe(true)
  })

  it('a ciphertext moved to another entry, environment or project fails with tampered (names nothing)', () => {
    const v = encryptWithAad(enc, Buffer.from('v'), entryAad(ids), NOW)
    for (const other of [{ ...ids, entryId: 'x' }, { ...ids, env: 'prod' }, { ...ids, projectId: 'y' }]) {
      const err = expectSecretsError(() => decryptWithAad(enc, v, entryAad(other)), 'tampered')
      expect(err.message).toBe('vault integrity check failed: a value failed to authenticate')
    }
    expectSecretsError(() => decryptWithAad(enc, v, Buffer.from(aadFor({ secretId: ids.entryId, env: 'staging' }))), 'tampered')
    expectSecretsError(() => decryptWithAad(deriveSubkeys(Buffer.alloc(32, 10), 'vault').enc, v, entryAad(ids)), 'tampered')
    expectSecretsError(() => decryptWithAad(enc, { ...v, ct: flipByte(v.ct, 0) }, entryAad(ids)), 'tampered')
    expectSecretsError(() => decryptWithAad(enc, { ...v, nonce: Buffer.alloc(11).toString('base64') }, entryAad(ids)), 'tampered')
    expectSecretsError(() => decryptWithAad(enc, { ...v, ct: Buffer.alloc(15).toString('base64') }, entryAad(ids)), 'tampered')
  })

  it('the identity key under IDENTITY_AAD_V2 does not open with the format-1 identity AAD', () => {
    const v = encryptWithAad(enc, Buffer.alloc(32, 1), Buffer.from(IDENTITY_AAD_V2), NOW)
    expect(decryptWithAad(enc, v, Buffer.from(IDENTITY_AAD_V2)).equals(Buffer.alloc(32, 1))).toBe(true)
    expectSecretsError(() => decryptValue(enc, v, IDENTITY_AAD), 'tampered')
  })

  it('plaintextLength is the decoded ct length minus the 16-byte tag, without the key; null when malformed', () => {
    for (const n of [0, 1, 7, 8, 100, 70000]) {
      expect(plaintextLength(encryptWithAad(enc, Buffer.alloc(n, 0x61), entryAad(ids), NOW))).toBe(n)
    }
    const v = encryptWithAad(enc, Buffer.from('12345678'), entryAad(ids), NOW)
    expect(plaintextLength({ ...v, ct: Buffer.alloc(15).toString('base64') })).toBeNull()
    expect(plaintextLength({ ...v, ct: 'not base64!' })).toBeNull()
    expect(plaintextLength({ ...v, nonce: Buffer.alloc(13).toString('base64') })).toBeNull()
    expect(plaintextLength(null as unknown as typeof v)).toBeNull()
  })

  it('sha256Hex hashes strings as UTF-8 and buffers as bytes', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('lst_é')).toBe(createHash('sha256').update(Buffer.from('lst_é', 'utf8')).digest('hex'))
    expect(sha256Hex(Buffer.from([0, 1, 2]))).toBe(createHash('sha256').update(Buffer.from([0, 1, 2])).digest('hex'))
  })
})

describe('canonicalJson', () => {
  it('sorts keys recursively by UTF-16 code unit order', () => {
    const s = canonicalJson({ b: 1, a: { z: [{ y: 1, x: 2 }], Z: true }, '_': 0, A: null })
    expect(s).toBe('{"A":null,"_":0,"a":{"Z":true,"z":[{"x":2,"y":1}]},"b":1}')
    // explicit: uppercase sorts before underscore sorts before lowercase
    expect(canonicalJson({ a: 1, _: 2, A: 3 })).toBe('{"A":3,"_":2,"a":1}')
    expect(canonicalJson({ b: { d: 1, c: 2 }, a: 0 })).toBe('{"a":0,"b":{"c":2,"d":1}}')
  })

  it('omits undefined keys, nulls undefined array items, nulls non-finite numbers', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}')
    expect(canonicalJson([1, undefined, 2])).toBe('[1,null,2]')
    expect(canonicalJson({ n: NaN, i: Infinity, m: -Infinity, z: -0, f: 1.5, big: 1e21 })).toBe('{"big":1e+21,"f":1.5,"i":null,"m":null,"n":null,"z":0}')
  })

  it('escapes strings exactly like JSON.stringify', () => {
    const s = 'quote " backslash \\ nl \n tab \t uni   emoji 😀 ctrl \u0001'
    expect(canonicalJson(s)).toBe(JSON.stringify(s))
    expect(canonicalJson({ [s]: s })).toBe(`{${JSON.stringify(s)}:${JSON.stringify(s)}}`)
  })

  it('honours toJSON like JSON.stringify (Date → ISO string)', () => {
    const d = new Date(NOW)
    expect(canonicalJson({ d })).toBe(`{"d":"${d.toISOString()}"}`)
    expect(canonicalJson(new Number(3))).toBe('3')
    expect(canonicalJson(new String('s'))).toBe('"s"')
  })

  it('matches JSON.stringify on already-sorted plain data', () => {
    const file = sampleBody()
    // JSON.stringify keeps insertion order; sort a copy to compare shape-for-shape.
    const sorted = JSON.parse(canonicalJson(file))
    expect(sorted).toEqual(file)
    // JSON.parse keeps the key order of the canonical text, so plain JSON.stringify reproduces it exactly.
    expect(JSON.stringify(sorted)).toBe(canonicalJson(file))
  })

  it('satisfies canonicalJson(JSON.parse(JSON.stringify(x))) === canonicalJson(x)', () => {
    const samples: unknown[] = [
      sampleBody(),
      { z: [undefined, { b: undefined, a: [NaN, -0, 1e-7, 12345678901234567890] }], y: 'é\u0000', x: null, w: new Date(NOW) },
      [1, 'two', [3, [4, { e: undefined }]], {}],
      { nested: { deeper: { deepest: { k: 'v', '': '' } } } },
      '', 0, false, null, [],
    ]
    for (const x of samples) {
      expect(canonicalJson(JSON.parse(JSON.stringify(x)))).toBe(canonicalJson(x))
    }
  })

  it('is independent of key insertion order', () => {
    const a = { x: 1, y: { p: 1, q: 2 }, z: [{ m: 1, n: 2 }] }
    const b = { z: [{ n: 2, m: 1 }], y: { q: 2, p: 1 }, x: 1 }
    expect(canonicalJson(a)).toBe(canonicalJson(b))
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b))
  })

  it('throws on functions, symbols, bigint, cycles and a top-level undefined', () => {
    expect(() => canonicalJson({ f: () => 1 })).toThrow(TypeError)
    expect(() => canonicalJson([Symbol('s')])).toThrow(TypeError)
    expect(() => canonicalJson({ n: 10n })).toThrow(TypeError)
    expect(() => canonicalJson(undefined)).toThrow(TypeError)
    expect(() => canonicalJson(() => 1)).toThrow(TypeError)
    const cyc: Record<string, unknown> = {}
    cyc['self'] = cyc
    expect(() => canonicalJson(cyc)).toThrow(TypeError)
  })
})

describe('computeMac / verifyMac', () => {
  const macKey = deriveSubkeys(Buffer.alloc(32, 11), 'vault').mac

  it('verifies a correct mac and rejects every metadata change (projects, scopes, environments, entries, settings)', () => {
    const body = sampleBody()
    const file: VaultFile = { ...body, mac: computeMac(macKey, body) }
    expect(verifyMac(macKey, file)).toBe(true)

    const p = file.projects[0]!
    const e = p.entries[0]!
    const withProject = (patch: Partial<typeof p>): VaultFile => ({ ...file, projects: [{ ...p, ...patch }] })
    const withEntry = (patch: Partial<typeof e>): VaultFile => withProject({ entries: [{ ...e, ...patch }] })
    const edited: VaultFile[] = [
      { ...file, revision: file.revision + 1 },
      withProject({ name: 'API' }),
      withProject({ scopes: [{ kind: 'any' }] }),
      withProject({ environments: [{ name: 'prod' }, { name: 'staging' }] }),
      withProject({ default_env: 'prod' }),
      withProject({ entries: [] }),
      withEntry({ name: 'OTHER' }),
      withEntry({ env: 'prod' }),
      withEntry({ kind: 'file' }),
      withEntry({ notes: 'added' }),
      withEntry({ value: { ...e.value, updated_at: '2026-01-02T03:04:05.679Z' } }),
      { ...file, projects: [] },
      { ...file, settings: { ...file.settings, lock_on_sleep: false } },
      { ...file, settings: { ...file.settings, agent_executables: ['claude'] } },
      { ...file, settings: { ...file.settings, agent_env_markers: [] } },
      { ...file, protectors: [{ ...(file.protectors[0] as PassphraseProtector), N: 1 << 11 }] },
    ]
    for (const x of edited) expect(verifyMac(macKey, x)).toBe(false)
  })

  it('works the same on a format-1 file (the migration checks the 0.3 MAC with it)', () => {
    const body = sampleBodyV1()
    const file: VaultFileV1 = { ...body, mac: computeMac(macKey, body) }
    expect(verifyMac(macKey, file)).toBe(true)
    expect(verifyMac(macKey, { ...file, environments: [{ name: 'dev', protected: false }, { name: 'prod', protected: false }] })).toBe(false)
    expect(verifyMac(macKey, { ...file, defaults: [] })).toBe(false)
  })

  it('does not depend on key order or on the mac field itself being present in the input', () => {
    const body = sampleBody()
    const mac = computeMac(macKey, body)
    const reordered = JSON.parse(JSON.stringify(Object.fromEntries(Object.entries(body).reverse()))) as Omit<VaultFile, 'mac'>
    expect(computeMac(macKey, reordered)).toBe(mac)
    // A full VaultFile passed where Omit<VaultFile,'mac'> is expected must give the same mac.
    expect(computeMac(macKey, { ...body, mac } as unknown as Omit<VaultFile, 'mac'>)).toBe(mac)
    expect(computeMac(macKey, { ...body, mac: 'garbage' } as unknown as Omit<VaultFile, 'mac'>)).toBe(mac)
  })

  it('is bound to the mac key', () => {
    const body = sampleBody()
    const file: VaultFile = { ...body, mac: computeMac(macKey, body) }
    const other = deriveSubkeys(Buffer.alloc(32, 12), 'vault').mac
    expect(verifyMac(other, file)).toBe(false)
  })

  it('returns false (never throws) on a malformed mac field', () => {
    const body = sampleBody()
    const good = computeMac(macKey, body)
    const bad: unknown[] = ['', 'AAAA', 'not base64 at all', good.slice(0, -4), good + 'AAAA', good.replace(/=+$/, ''), 42, null, undefined, {}, Buffer.from(good, 'base64').toString('hex')]
    for (const m of bad) {
      expect(verifyMac(macKey, { ...body, mac: m as string })).toBe(false)
    }
    // Same length, one bit different.
    expect(verifyMac(macKey, { ...body, mac: flipByte(good, 0) })).toBe(false)
    expect(verifyMac(macKey, { ...body, mac: flipByte(good, 31) })).toBe(false)
  })

  it('covers every field of an se protector (M2)', () => {
    const se: SecureEnclaveProtector = {
      type: 'se',
      key_blob: Buffer.alloc(40, 1).toString('base64'),
      public_key: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 2)]).toString('base64'),
      wrapped: {
        ephemeral_pub: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 3)]).toString('base64'),
        nonce: Buffer.alloc(12, 4).toString('base64'),
        ct: Buffer.alloc(48, 5).toString('base64'),
      },
      created_at: new Date(NOW).toISOString(),
    }
    const base = sampleBody()
    const body = { ...base, protectors: [...base.protectors, se] }
    const file: VaultFile = { ...body, mac: computeMac(macKey, body) }
    expect(verifyMac(macKey, file)).toBe(true)
    const withSe = (patch: Partial<SecureEnclaveProtector>): VaultFile => ({ ...file, protectors: [file.protectors[0]!, { ...se, ...patch }] })
    const edited: VaultFile[] = [
      withSe({ key_blob: flipByte(se.key_blob, 0) }),
      withSe({ public_key: flipByte(se.public_key, 10) }),
      withSe({ created_at: new Date(NOW + 1).toISOString() }),
      withSe({ wrapped: { ...se.wrapped, ephemeral_pub: flipByte(se.wrapped.ephemeral_pub, 5) } }),
      withSe({ wrapped: { ...se.wrapped, nonce: flipByte(se.wrapped.nonce, 0) } }),
      withSe({ wrapped: { ...se.wrapped, ct: flipByte(se.wrapped.ct, -1) } }),
      { ...file, protectors: [file.protectors[0]!] },
      { ...file, protectors: [se, file.protectors[0]!] },
    ]
    for (const e of edited) expect(verifyMac(macKey, e)).toBe(false)
  })

  it('returns false when the file cannot be canonicalised', () => {
    const body = sampleBody()
    const file = { ...body, mac: computeMac(macKey, body), settings: { ...body.settings, f: () => 1 } } as unknown as VaultFile
    expect(verifyMac(macKey, file)).toBe(false)
  })
})

describe('passphrase protector', () => {
  const key = Buffer.from('0123456789abcdef0123456789abcdef')

  it('wraps and unwraps the vault key with the test parameters', async () => {
    const p = await createPassphraseProtector(key, Buffer.from('correct horse'), SCRYPT_TEST)
    expect(p.type).toBe('passphrase')
    expect(p.kdf).toBe('scrypt')
    expect({ N: p.N, r: p.r, p: p.p }).toEqual(SCRYPT_TEST)
    expect(Buffer.from(p.salt, 'base64').length).toBe(SALT_BYTES)
    expect(Buffer.from(p.wrapped.nonce, 'base64').length).toBe(NONCE_BYTES)
    expect(Buffer.from(p.wrapped.ct, 'base64').length).toBe(KEY_BYTES + 16)
    const out = await unwrapWithPassphrase(p, Buffer.from('correct horse'))
    expect(out).not.toBeNull()
    expect(out!.equals(key)).toBe(true)
    expect(out).not.toBe(key)
  })

  it('uses a fresh salt and nonce on every call', async () => {
    const a = await createPassphraseProtector(key, Buffer.from('pw'), SCRYPT_TEST)
    const b = await createPassphraseProtector(key, Buffer.from('pw'), SCRYPT_TEST)
    expect(a.salt).not.toBe(b.salt)
    expect(a.wrapped.nonce).not.toBe(b.wrapped.nonce)
    expect(a.wrapped.ct).not.toBe(b.wrapped.ct)
  })

  it('returns null for a wrong passphrase (never throws)', async () => {
    const p = await createPassphraseProtector(key, Buffer.from('right'), SCRYPT_TEST)
    expect(await unwrapWithPassphrase(p, Buffer.from('wrong'))).toBeNull()
    expect(await unwrapWithPassphrase(p, Buffer.from('Right'))).toBeNull()
    expect(await unwrapWithPassphrase(p, Buffer.alloc(0))).toBeNull()
  })

  it('returns null when the wrapped key was modified', async () => {
    const p = await createPassphraseProtector(key, Buffer.from('pw'), SCRYPT_TEST)
    expect(await unwrapWithPassphrase({ ...p, wrapped: { ...p.wrapped, ct: flipByte(p.wrapped.ct, 10) } }, Buffer.from('pw'))).toBeNull()
    expect(await unwrapWithPassphrase({ ...p, wrapped: { ...p.wrapped, nonce: flipByte(p.wrapped.nonce, 0) } }, Buffer.from('pw'))).toBeNull()
    expect(await unwrapWithPassphrase({ ...p, salt: flipByte(p.salt, 0) }, Buffer.from('pw'))).toBeNull()
  })

  it('throws tampered on invalid parameters and field lengths, before doing any work', async () => {
    const p = await createPassphraseProtector(key, Buffer.from('pw'), SCRYPT_TEST)
    const pw = Buffer.from('pw')
    const cases: Partial<Record<string, unknown>>[] = [
      { kdf: 'argon2id' },
      { type: 'se' },
      { N: (1 << 10) - 1 },             // not a power of two
      { N: 1 << 9 },                    // too small
      { N: 1 << 21 },                   // too large
      { N: 3 * (1 << 10) },             // not a power of two
      { N: 1024.5 },
      { N: '1024' },
      { r: 0 }, { r: 17 }, { r: -8 },
      { p: 0 }, { p: 5 },
      { salt: Buffer.alloc(15).toString('base64') },
      { salt: Buffer.alloc(17).toString('base64') },
      { salt: 'not-base64!' },
      { salt: 42 },
      { wrapped: { ...p.wrapped, nonce: Buffer.alloc(11).toString('base64') } },
      { wrapped: { ...p.wrapped, ct: Buffer.alloc(47).toString('base64') } },
      { wrapped: { ...p.wrapped, ct: Buffer.alloc(49).toString('base64') } },
      { wrapped: { ...p.wrapped, ct: '' } },
      { wrapped: null },
    ]
    for (const c of cases) {
      await expectSecretsErrorAsync(unwrapWithPassphrase({ ...p, ...c } as PassphraseProtector, pw), 'tampered')
    }
  })

  it('rejects an absurd N immediately instead of attempting the derivation', async () => {
    const p = await createPassphraseProtector(key, Buffer.from('pw'), SCRYPT_TEST)
    const t0 = performance.now()
    await expectSecretsErrorAsync(unwrapWithPassphrase({ ...p, N: 1 << 30 }, Buffer.from('pw')), 'tampered')
    expect(performance.now() - t0).toBeLessThan(200)
  })

  it('refuses to create a protector with parameters it could never unwrap', async () => {
    await expectSecretsErrorAsync(createPassphraseProtector(key, Buffer.from('pw'), { N: 1 << 9, r: 8, p: 1 }), 'internal')
    await expectSecretsErrorAsync(createPassphraseProtector(key, Buffer.from('pw'), { N: 1000, r: 8, p: 1 }), 'internal')
    await expectSecretsErrorAsync(createPassphraseProtector(Buffer.alloc(16), Buffer.from('pw'), SCRYPT_TEST), 'internal')
  })

  it('isValidScryptParams accepts the defaults and the test params and the boundaries', () => {
    expect(isValidScryptParams(SCRYPT_DEFAULTS)).toBe(true)
    expect(isValidScryptParams(SCRYPT_TEST)).toBe(true)
    expect(isValidScryptParams({ N: 1 << 10, r: 1, p: 1 })).toBe(true)
    expect(isValidScryptParams({ N: 1 << 20, r: 16, p: 4 })).toBe(true)
    expect(isValidScryptParams({ N: 1 << 20, r: 17, p: 4 })).toBe(false)
    expect(isValidScryptParams({ N: 1 << 20, r: 16, p: 5 })).toBe(false)
  })

  it('works with SCRYPT_DEFAULTS (N=2^17 needs the raised maxmem)', async () => {
    const p = await createPassphraseProtector(key, Buffer.from('real parameters'))
    expect({ N: p.N, r: p.r, p: p.p }).toEqual(SCRYPT_DEFAULTS)
    const out = await unwrapWithPassphrase(p, Buffer.from('real parameters'))
    expect(out).not.toBeNull()
    expect(out!.equals(key)).toBe(true)
    zero(out)
  }, 20000)

  it('binds the wrap to PROTECTOR_PASSPHRASE_AAD', () => {
    expect(PROTECTOR_PASSPHRASE_AAD).toBe('protector:passphrase')
  })
})

describe('identity', () => {
  function pkcs8(raw: Buffer): Buffer {
    return Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), raw])
  }
  function spki(raw: Buffer): Buffer {
    return Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), raw])
  }

  it('returns raw 32-byte X25519 keys that agree with each other', () => {
    const a = generateIdentity()
    const b = generateIdentity()
    expect(a.publicKey.length).toBe(32)
    expect(a.privateKey.length).toBe(32)
    expect(a.publicKey.equals(b.publicKey)).toBe(false)
    expect(a.privateKey.equals(b.privateKey)).toBe(false)

    const aPriv = createPrivateKey({ key: pkcs8(a.privateKey), format: 'der', type: 'pkcs8' })
    const bPriv = createPrivateKey({ key: pkcs8(b.privateKey), format: 'der', type: 'pkcs8' })
    const aPub = createPublicKey({ key: spki(a.publicKey), format: 'der', type: 'spki' })
    const bPub = createPublicKey({ key: spki(b.publicKey), format: 'der', type: 'spki' })

    // The public key is the one derived from the private key.
    const derived = createPublicKey(aPriv).export({ type: 'spki', format: 'der' })
    expect(derived.subarray(derived.length - 32).equals(a.publicKey)).toBe(true)

    const s1 = diffieHellman({ privateKey: aPriv, publicKey: bPub })
    const s2 = diffieHellman({ privateKey: bPriv, publicKey: aPub })
    expect(s1.equals(s2)).toBe(true)
    expect(s1.length).toBe(32)
  })
})

describe('small helpers', () => {
  it('zero handles filled, empty, null and undefined buffers', () => {
    const b = Buffer.from('secret')
    zero(b)
    expect(b.equals(Buffer.alloc(6))).toBe(true)
    zero(b)
    expect(() => zero(Buffer.alloc(0))).not.toThrow()
    expect(() => zero(null)).not.toThrow()
    expect(() => zero(undefined)).not.toThrow()
  })

  it('zero also clears a Buffer view over an ArrayBuffer (hkdf output)', () => {
    const s = deriveSubkeys(Buffer.alloc(32, 1), 'x')
    const raw = new Uint8Array(s.enc.buffer, s.enc.byteOffset, s.enc.length)
    expect(raw.some(x => x !== 0)).toBe(true)
    zero(s.enc)
    expect(raw.every(x => x === 0)).toBe(true)
  })

  it('randomId returns unique UUID v4 strings', () => {
    const ids = new Set(Array.from({ length: 200 }, randomId))
    expect(ids.size).toBe(200)
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })

  it('constantTimeEqual compares equal-length buffers and rejects different lengths', () => {
    expect(constantTimeEqual(Buffer.from('abc'), Buffer.from('abc'))).toBe(true)
    expect(constantTimeEqual(Buffer.from('abc'), Buffer.from('abd'))).toBe(false)
    expect(constantTimeEqual(Buffer.from('abc'), Buffer.from('abcd'))).toBe(false)
    expect(constantTimeEqual(Buffer.alloc(0), Buffer.alloc(0))).toBe(true)
    expect(constantTimeEqual(Buffer.alloc(0), Buffer.alloc(1))).toBe(false)
  })

  it('decodeBase64 is strict', () => {
    expect(decodeBase64(Buffer.from('hi').toString('base64'))!.toString()).toBe('hi')
    expect(decodeBase64('')!.length).toBe(0)
    expect(decodeBase64('aGk')).toBeNull()        // missing padding
    expect(decodeBase64('aGk*')).toBeNull()
    expect(decodeBase64('aG k=')).toBeNull()
    expect(decodeBase64('aGl=')).toBeNull()       // non-canonical trailing bits
    expect(decodeBase64(12)).toBeNull()
    expect(decodeBase64(null)).toBeNull()
  })
})
