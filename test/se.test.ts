/**
 * The `se` protector's ECIES (docs/m2-design.md §2): known answers, round trips, tampering, wrong keys, short
 * scalars, and byte compatibility with the real helper's `test-agree` (skipped when the binary is not built).
 */
import { describe, it, expect } from 'vitest'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import {
  KEY_BYTES, NONCE_BYTES, P256_PUBLIC_KEY_BYTES, P256_SCALAR_BYTES, PROTECTOR_SE_AAD, SE_HKDF_SALT,
  ecdhSharedSecret, generateP256KeyPair, isP256PublicKey, padScalar, seUnwrap, seWrap,
} from '../src/crypto/index.js'
import type { SeWrapped } from '../src/crypto/index.js'
import { EXIT, SecretsError, exitCodeFor } from '../src/types.js'
import { callerContextSchema, requestSchema } from '../src/schemas.js'
import { PROTOCOL_VERSION } from '../src/protocol.js'
import { helperEnv } from '../src/run/spawn.js'

const REAL_HELPER = fileURLToPath(new URL('../native/helper/bin/load-secrets-helper', import.meta.url))
const HAS_REAL_HELPER = process.platform === 'darwin' && fs.existsSync(REAL_HELPER)

const hex = (s: string) => Buffer.from(s, 'hex')
const b64 = (b: Buffer) => b.toString('base64')

/**
 * Known answer, computed with plain node:crypto exactly as native/helper/README.md's manual test does, and the shared
 * secret cross-checked with the Swift helper's `test-agree` in both directions (CryptoKit).
 * R = sha256("load-secrets se KAT recipient"), E = sha256("load-secrets se KAT ephemeral"), K = 00..1f, nonce = a0..ab.
 */
const KAT = {
  recipient: hex('4fc26f4f054757dbcfe95df011d2dded1fb9e860763f3c717f888ae558753d27'),
  recipientPub: hex('0497c3e8212e74950ff9dfe262d0330f74ee39dba434bc12c592b4887a5388746430e03d1d57e82c45f75b2e02450027f5801aa58bec82244b5f2d88d5ed136c92'),
  ephemeral: hex('e405d491e3d1d290a8a037f867bf58ff5c83ca95c5d2497b23e7424dfed12991'),
  ephemeralPub: hex('0400e28e05596d696c5d59aaf85e942320b02e898884a3906470812946f3806e9303fbaa35b3f6948bbbcea8908ad9381e1f1fcdda188231193181060379346c8e'),
  shared: hex('2ff958a4d9f95ec0600d3cd50d2beb686002beb9b2dc81ffa68aefe1b7e4f410'),
  kek: hex('2cf3f82367f7a53623fbc7c7aa6d893c77544b5a7d1d37e730a0731e851ba85c'),
  vaultKey: Buffer.from(Array.from({ length: 32 }, (_, i) => i)),
  nonce: hex('a0a1a2a3a4a5a6a7a8a9aaab'),
  ct: hex('7a6a8638d84e1cbac3c4a9abef948585e7f9f3e2abdaac94cdfe4fb645a486fa7f781bbc8724d015ffe8fa6069ea3b22'),
}

const katWrapped = (): SeWrapped => ({ ephemeral_pub: b64(KAT.ephemeralPub), nonce: b64(KAT.nonce), ct: b64(KAT.ct) })

function expectCode(fn: () => unknown, code: string): void {
  let caught: unknown
  try {
    fn()
  } catch (e) {
    caught = e
  }
  expect(caught, `expected SecretsError(${code})`).toBeInstanceOf(SecretsError)
  expect((caught as SecretsError).code).toBe(code)
}

function flip(b64s: string, index: number): string {
  const buf = Buffer.from(b64s, 'base64')
  const i = index < 0 ? buf.length + index : index
  buf[i] = buf[i]! ^ 0x01
  return buf.toString('base64')
}

/** Independent §2 decryption with plain node:crypto (no code from src/). */
function referenceUnwrap(w: SeWrapped, recipientPub: Buffer, shared: Buffer): Buffer {
  const eph = Buffer.from(w.ephemeral_pub, 'base64')
  const kek = Buffer.from(hkdfSync('sha256', shared, Buffer.from('load-secrets/se/v1'), Buffer.concat([eph, recipientPub]), 32))
  const ct = Buffer.from(w.ct, 'base64')
  const d = createDecipheriv('aes-256-gcm', kek, Buffer.from(w.nonce, 'base64'))
  d.setAAD(Buffer.from('protector:se'))
  d.setAuthTag(ct.subarray(32))
  return Buffer.concat([d.update(ct.subarray(0, 32)), d.final()])
}

/** A random P-256 public key in compressed form (33 bytes), which nothing here accepts. */
function compressedP256(): Buffer {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  return ecdh.getPublicKey(null, 'compressed')
}

/** A Node ECDH key whose getPrivateKey() is 31 bytes (leading zero byte dropped): about 1 key in 256. */
function shortScalarKey(): { raw: Buffer; publicKey: Buffer } {
  for (let i = 0; i < 20_000; i++) {
    const ecdh = createECDH('prime256v1')
    const publicKey = ecdh.generateKeys()
    const raw = ecdh.getPrivateKey()
    if (raw.length < P256_SCALAR_BYTES) return { raw, publicKey }
  }
  throw new Error('no short scalar found')
}

/** A recipient + ephemeral pair whose shared secret starts with a zero byte (about 1 in 256). */
function leadingZeroSharedPair(): { a: { privateKey: Buffer; publicKey: Buffer }; b: { privateKey: Buffer; publicKey: Buffer }; shared: Buffer } {
  const a = generateP256KeyPair()
  for (let i = 0; i < 20_000; i++) {
    const b = generateP256KeyPair()
    const shared = ecdhSharedSecret(b.privateKey, a.publicKey)
    if (shared[0] === 0) return { a, b, shared }
  }
  throw new Error('no leading-zero shared secret found')
}

describe('ECIES constants (m2-design §2)', () => {
  it('match the design byte for byte', () => {
    expect(SE_HKDF_SALT).toBe('load-secrets/se/v1')
    expect(PROTECTOR_SE_AAD).toBe('protector:se')
    expect(P256_PUBLIC_KEY_BYTES).toBe(65)
    expect(P256_SCALAR_BYTES).toBe(32)
  })
})

describe('ECIES known answer', () => {
  it('the KAT keys are what their scalars say', () => {
    expect(ecdhSharedSecret(KAT.ephemeral, KAT.recipientPub).equals(KAT.shared)).toBe(true)
    expect(ecdhSharedSecret(KAT.recipient, KAT.ephemeralPub).equals(KAT.shared)).toBe(true)
  })

  it('seUnwrap opens the known ciphertext', () => {
    const k = seUnwrap(katWrapped(), KAT.recipientPub, KAT.shared)
    expect(k).not.toBeNull()
    expect(k!.equals(KAT.vaultKey)).toBe(true)
  })

  it('seWrap with a fixed ephemeral key derives the known ephemeral key and KEK', () => {
    const w = seWrap(KAT.vaultKey, KAT.recipientPub, { privateKey: KAT.ephemeral })
    expect(Buffer.from(w.ephemeral_pub, 'base64').equals(KAT.ephemeralPub)).toBe(true)
    expect(Buffer.from(w.nonce, 'base64')).toHaveLength(NONCE_BYTES)
    expect(Buffer.from(w.ct, 'base64')).toHaveLength(KEY_BYTES + 16)
    // Decrypt with the known KEK, independently of src/.
    const ct = Buffer.from(w.ct, 'base64')
    const d = createDecipheriv('aes-256-gcm', KAT.kek, Buffer.from(w.nonce, 'base64'))
    d.setAAD(Buffer.from('protector:se'))
    d.setAuthTag(ct.subarray(32))
    expect(Buffer.concat([d.update(ct.subarray(0, 32)), d.final()]).equals(KAT.vaultKey)).toBe(true)
    // With the known nonce the ciphertext would be the known one: the nonce is the only random input.
    const again = seWrap(KAT.vaultKey, KAT.recipientPub, { privateKey: KAT.ephemeral })
    expect(again.ephemeral_pub).toBe(w.ephemeral_pub)
    expect(again.nonce).not.toBe(w.nonce)
    expect(again.ct).not.toBe(w.ct)
  })

  it('every byte of the known wrap is authenticated', () => {
    const w = katWrapped()
    for (let i = 0; i < KAT.ct.length; i++) expect(seUnwrap({ ...w, ct: flip(w.ct, i) }, KAT.recipientPub, KAT.shared)).toBeNull()
    for (let i = 0; i < KAT.nonce.length; i++) expect(seUnwrap({ ...w, nonce: flip(w.nonce, i) }, KAT.recipientPub, KAT.shared)).toBeNull()
  })
})

describe('seWrap / seUnwrap round trip', () => {
  it('wraps a vault key that the recipient\'s ECDH secret unwraps (fresh ephemeral, fresh nonce every time)', () => {
    const recipient = generateP256KeyPair()
    const vaultKey = randomBytes(32)
    const seen = new Set<string>()
    for (let i = 0; i < 16; i++) {
      const w = seWrap(vaultKey, recipient.publicKey)
      seen.add(w.ephemeral_pub)
      seen.add(w.nonce)
      const eph = Buffer.from(w.ephemeral_pub, 'base64')
      expect(isP256PublicKey(eph)).toBe(true)
      const shared = ecdhSharedSecret(recipient.privateKey, eph)
      const k = seUnwrap(w, recipient.publicKey, shared)
      expect(k!.equals(vaultKey)).toBe(true)
      expect(referenceUnwrap(w, recipient.publicKey, shared).equals(vaultKey)).toBe(true)
    }
    expect(seen.size).toBe(32)
  })

  it('does not modify its inputs', () => {
    const recipient = generateP256KeyPair()
    const vaultKey = randomBytes(32)
    const copyKey = Buffer.from(vaultKey)
    const copyPub = Buffer.from(recipient.publicKey)
    const eph = Buffer.from(KAT.ephemeral)
    seWrap(vaultKey, recipient.publicKey, { privateKey: eph })
    expect(vaultKey.equals(copyKey)).toBe(true)
    expect(recipient.publicKey.equals(copyPub)).toBe(true)
    expect(eph.equals(KAT.ephemeral)).toBe(true)
  })

  it('returns a fresh buffer the caller may zero', () => {
    const a = seUnwrap(katWrapped(), KAT.recipientPub, KAT.shared)!
    a.fill(0)
    expect(seUnwrap(katWrapped(), KAT.recipientPub, KAT.shared)!.equals(KAT.vaultKey)).toBe(true)
  })
})

describe('seUnwrap: wrong key → null', () => {
  it('another recipient\'s secret, a random secret, or the wrong recipient public key', () => {
    const recipient = generateP256KeyPair()
    const other = generateP256KeyPair()
    const w = seWrap(randomBytes(32), recipient.publicKey)
    const eph = Buffer.from(w.ephemeral_pub, 'base64')
    expect(seUnwrap(w, recipient.publicKey, ecdhSharedSecret(other.privateKey, eph))).toBeNull()
    expect(seUnwrap(w, recipient.publicKey, randomBytes(32))).toBeNull()
    expect(seUnwrap(w, recipient.publicKey, Buffer.alloc(32))).toBeNull()
    // The recipient key is in the HKDF info: the right secret with another (valid) public key fails.
    expect(seUnwrap(w, other.publicKey, ecdhSharedSecret(recipient.privateKey, eph))).toBeNull()
  })

  it('a valid ephemeral key swapped for another one', () => {
    const w = katWrapped()
    const swapped = { ...w, ephemeral_pub: b64(generateP256KeyPair().publicKey) }
    expect(seUnwrap(swapped, KAT.recipientPub, KAT.shared)).toBeNull()
    // Recipient and ephemeral swapped: same ECDH secret, different HKDF info.
    expect(seUnwrap({ ...w, ephemeral_pub: b64(KAT.recipientPub) }, KAT.ephemeralPub, KAT.shared)).toBeNull()
  })
})

describe('seUnwrap: malformed fields → tampered', () => {
  const w = katWrapped()
  const cases: Array<[string, unknown, Buffer]> = [
    ['wrapped null', null, KAT.recipientPub],
    ['wrapped a string', 'x', KAT.recipientPub],
    ['nonce 11 bytes', { ...w, nonce: b64(randomBytes(11)) }, KAT.recipientPub],
    ['nonce 13 bytes', { ...w, nonce: b64(randomBytes(13)) }, KAT.recipientPub],
    ['nonce missing', { ephemeral_pub: w.ephemeral_pub, ct: w.ct }, KAT.recipientPub],
    ['nonce in the URL-safe alphabet', { ...w, nonce: w.nonce.slice(0, -1) + '-' }, KAT.recipientPub],
    ['ct with a trailing newline', { ...w, ct: `${w.ct}\n` }, KAT.recipientPub],
    ['ct 47 bytes', { ...w, ct: b64(KAT.ct.subarray(0, 47)) }, KAT.recipientPub],
    ['ct 49 bytes', { ...w, ct: b64(Buffer.concat([KAT.ct, Buffer.alloc(1)])) }, KAT.recipientPub],
    ['ct 16 bytes (tag only)', { ...w, ct: b64(KAT.ct.subarray(32)) }, KAT.recipientPub],
    ['ct empty', { ...w, ct: '' }, KAT.recipientPub],
    ['ct a number', { ...w, ct: 48 }, KAT.recipientPub],
    ['ct with whitespace', { ...w, ct: ` ${w.ct}` }, KAT.recipientPub],
    ['ephemeral key 64 bytes', { ...w, ephemeral_pub: b64(KAT.ephemeralPub.subarray(1)) }, KAT.recipientPub],
    ['ephemeral key compressed', { ...w, ephemeral_pub: b64(compressedP256()) }, KAT.recipientPub],
    ['ephemeral key off the curve', { ...w, ephemeral_pub: flip(w.ephemeral_pub, -1) }, KAT.recipientPub],
    ['ephemeral key with 0x05 prefix', { ...w, ephemeral_pub: b64(Buffer.concat([Buffer.from([5]), KAT.ephemeralPub.subarray(1)])) }, KAT.recipientPub],
    ['ephemeral key missing', { nonce: w.nonce, ct: w.ct }, KAT.recipientPub],
    ['recipient key 64 bytes', w, KAT.recipientPub.subarray(1)],
    ['recipient key off the curve', w, Buffer.from(Buffer.from(KAT.recipientPub).map((x, i) => (i === 64 ? x ^ 1 : x)))],
    ['recipient key empty', w, Buffer.alloc(0)],
  ]
  for (const [name, wrapped, recipient] of cases) {
    it(name, () => {
      expectCode(() => seUnwrap(wrapped as SeWrapped, recipient, KAT.shared), 'tampered')
    })
  }

  it('a shared secret that is not 32 bytes is a caller bug (internal)', () => {
    expectCode(() => seUnwrap(w, KAT.recipientPub, KAT.shared.subarray(1)), 'internal')
    expectCode(() => seUnwrap(w, KAT.recipientPub, Buffer.concat([KAT.shared, Buffer.alloc(1)])), 'internal')
    expectCode(() => seUnwrap(w, KAT.recipientPub, 'x' as unknown as Buffer), 'internal')
  })
})

describe('seWrap input validation', () => {
  it('refuses a vault key that is not 32 bytes, an invalid recipient key or ephemeral scalar (internal)', () => {
    const recipient = generateP256KeyPair()
    expectCode(() => seWrap(randomBytes(31), recipient.publicKey), 'internal')
    expectCode(() => seWrap(randomBytes(33), recipient.publicKey), 'internal')
    expectCode(() => seWrap(randomBytes(32), recipient.publicKey.subarray(1)), 'internal')
    expectCode(() => seWrap(randomBytes(32), Buffer.from(recipient.publicKey).fill(7, 40)), 'internal')
    expectCode(() => seWrap(randomBytes(32), recipient.publicKey, { privateKey: Buffer.alloc(32) }), 'internal')
    expectCode(() => seWrap(randomBytes(32), recipient.publicKey, { privateKey: Buffer.alloc(33, 1) }), 'internal')
    expectCode(() => seWrap(randomBytes(32), recipient.publicKey, { privateKey: Buffer.alloc(0) }), 'internal')
    // n (the group order) is not a valid scalar.
    const n = hex('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551')
    expectCode(() => seWrap(randomBytes(32), recipient.publicKey, { privateKey: n }), 'internal')
  })
})

describe('short scalars and leading-zero secrets', () => {
  it('padScalar left-pads to 32 bytes and refuses empty or oversized input', () => {
    expect(padScalar(Buffer.from([1, 2, 3])).equals(Buffer.concat([Buffer.alloc(29), Buffer.from([1, 2, 3])]))).toBe(true)
    const full = randomBytes(32)
    const padded = padScalar(full)
    expect(padded.equals(full)).toBe(true)
    expect(padded).not.toBe(full)
    expectCode(() => padScalar(Buffer.alloc(0)), 'internal')
    expectCode(() => padScalar(Buffer.alloc(33)), 'internal')
  })

  it('a 31-byte scalar from Node\'s getPrivateKey() is the same key as its padded form', () => {
    const { raw, publicKey } = shortScalarKey()
    expect(raw).toHaveLength(31)
    const padded = padScalar(raw)
    expect(padded[0]).toBe(0)
    expect(padded.subarray(1).equals(raw)).toBe(true)
    const peer = generateP256KeyPair()
    const a = ecdhSharedSecret(raw, peer.publicKey)
    expect(a.equals(ecdhSharedSecret(padded, peer.publicKey))).toBe(true)
    expect(a.equals(ecdhSharedSecret(peer.privateKey, publicKey))).toBe(true)
    // As an ephemeral key for seWrap.
    const w = seWrap(KAT.vaultKey, peer.publicKey, { privateKey: raw })
    expect(Buffer.from(w.ephemeral_pub, 'base64').equals(publicKey)).toBe(true)
    expect(seUnwrap(w, peer.publicKey, ecdhSharedSecret(peer.privateKey, publicKey))!.equals(KAT.vaultKey)).toBe(true)
  })

  it('generateP256KeyPair always returns a 32-byte scalar and a 65-byte point', () => {
    for (let i = 0; i < 600; i++) {
      const { privateKey, publicKey } = generateP256KeyPair()
      expect(privateKey).toHaveLength(32)
      expect(isP256PublicKey(publicKey)).toBe(true)
    }
  })

  it('a shared secret with a leading zero byte stays 32 bytes and unwraps', () => {
    const { a, b, shared } = leadingZeroSharedPair()
    expect(shared).toHaveLength(32)
    expect(shared[0]).toBe(0)
    const w = seWrap(KAT.vaultKey, a.publicKey, { privateKey: b.privateKey })
    expect(seUnwrap(w, a.publicKey, ecdhSharedSecret(a.privateKey, b.publicKey))!.equals(KAT.vaultKey)).toBe(true)
  })

  it('ecdhSharedSecret refuses invalid keys (internal)', () => {
    const p = generateP256KeyPair()
    expectCode(() => ecdhSharedSecret(p.privateKey, p.publicKey.subarray(1)), 'internal')
    expectCode(() => ecdhSharedSecret(p.privateKey, Buffer.from(p.publicKey).fill(9, 50)), 'internal')
    expectCode(() => ecdhSharedSecret(Buffer.alloc(32), p.publicKey), 'internal')
    expectCode(() => ecdhSharedSecret(Buffer.alloc(40, 1), p.publicKey), 'internal')
  })

  it('isP256PublicKey checks length, prefix and the curve', () => {
    const p = generateP256KeyPair()
    expect(isP256PublicKey(p.publicKey)).toBe(true)
    expect(isP256PublicKey(p.publicKey.subarray(1))).toBe(false)
    expect(isP256PublicKey(Buffer.concat([Buffer.from([2]), p.publicKey.subarray(1)]))).toBe(false)
    expect(isP256PublicKey(Buffer.alloc(65))).toBe(false)
    expect(isP256PublicKey(Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 0xff)]))).toBe(false)
    expect(isP256PublicKey('BAAA')).toBe(false)
    expect(isP256PublicKey(null)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// The real helper (CryptoKit) against node:crypto. test-agree is a software key: no UI, no Secure Enclave.

function testAgree(privateKey: Buffer, peer: Buffer): Record<string, unknown> {
  const out = execFileSync(REAL_HELPER, ['test-agree'], {
    input: JSON.stringify({ private_key: b64(privateKey), peer_public_key: b64(peer) }),
    env: helperEnv(),
    timeout: 10_000,
  })
  return JSON.parse(out.toString('utf8')) as Record<string, unknown>
}

function helperShared(privateKey: Buffer, peer: Buffer): Buffer {
  const r = testAgree(privateKey, peer)
  expect(r['type']).toBe('shared')
  expect(r['choice']).toBe('once')
  const secret = Buffer.from(r['shared_secret'] as string, 'base64')
  expect(secret.toString('base64')).toBe(r['shared_secret'])
  expect(secret).toHaveLength(32)
  return secret
}

describe.skipIf(!HAS_REAL_HELPER)('byte compatibility with the real helper (test-agree)', () => {
  it('the known answer', () => {
    expect(helperShared(KAT.ephemeral, KAT.recipientPub).equals(KAT.shared)).toBe(true)
    expect(helperShared(KAT.recipient, KAT.ephemeralPub).equals(KAT.shared)).toBe(true)
  })

  it('random keys, both directions', () => {
    for (let i = 0; i < 6; i++) {
      const a = generateP256KeyPair()
      const b = generateP256KeyPair()
      const node = ecdhSharedSecret(a.privateKey, b.publicKey)
      expect(helperShared(b.privateKey, a.publicKey).equals(node)).toBe(true)
      expect(helperShared(a.privateKey, b.publicKey).equals(node)).toBe(true)
    }
  })

  it('a vault key wrapped by seWrap unwraps with the helper\'s shared secret (the agent\'s exact path)', () => {
    const recipient = generateP256KeyPair()   // stands in for the Secure Enclave key
    const vaultKey = randomBytes(32)
    const w = seWrap(vaultKey, recipient.publicKey)
    const shared = helperShared(recipient.privateKey, Buffer.from(w.ephemeral_pub, 'base64'))
    expect(seUnwrap(w, recipient.publicKey, shared)!.equals(vaultKey)).toBe(true)
  })

  it('a 31-byte Node scalar must be padded: padded it agrees, unpadded it is bad_length', () => {
    const { raw, publicKey } = shortScalarKey()
    const peer = generateP256KeyPair()
    expect(helperShared(padScalar(raw), peer.publicKey).equals(ecdhSharedSecret(peer.privateKey, publicKey))).toBe(true)
    const r = testAgree(raw, peer.publicKey)
    expect(r['type']).toBe('error')
    expect(r['code']).toBe('bad_length')
  })

  it('a shared secret with a leading zero byte comes back as 32 bytes', () => {
    const { a, b, shared } = leadingZeroSharedPair()
    expect(helperShared(b.privateKey, a.publicKey).equals(shared)).toBe(true)
    expect(helperShared(a.privateKey, b.publicKey).equals(shared)).toBe(true)
  })

  it('rejects what seUnwrap rejects: an off-curve or compressed peer key', () => {
    const a = generateP256KeyPair()
    const off = Buffer.from(a.publicKey)
    off[64] = off[64]! ^ 1
    expect(testAgree(a.privateKey, off)['code']).toBe('bad_public_key')
    const r = execFileSync(REAL_HELPER, ['test-agree'], {
      input: JSON.stringify({ private_key: b64(a.privateKey), peer_public_key: b64(compressedP256()) }),
      env: helperEnv(),
    })
    expect(JSON.parse(r.toString())['code']).toBe('bad_length')
  })
})

// ---------------------------------------------------------------------------
// Contract: exit codes of the approval errors, and the v2 caller context (gui and client are always sent).

describe('contract: types and schemas', () => {
  it('ErrorCode denied exits like a wrong passphrase (EXIT.denied)', () => {
    expect(exitCodeFor('denied')).toBe(EXIT.denied)
    expect(exitCodeFor('denied')).toBe(4)
    expect(exitCodeFor('bad_passphrase')).toBe(EXIT.denied)
    expect(exitCodeFor('no_gui')).toBe(EXIT.no_auth_method)
  })

  it('CallerContext: gui (boolean) and client (cli | window) are required in protocol 2', () => {
    const caller = { pid: 1, cwd: '/tmp', repo: null, command: [], tty: false, gui: true, client: 'cli' }
    expect(callerContextSchema.safeParse(caller).success).toBe(true)
    expect(callerContextSchema.safeParse({ ...caller, gui: false, client: 'window' }).success).toBe(true)
    const { gui: _g, ...noGui } = caller
    const { client: _c, ...noClient } = caller
    expect(callerContextSchema.safeParse(noGui).success).toBe(false)
    expect(callerContextSchema.safeParse(noClient).success).toBe(false)
    expect(callerContextSchema.safeParse({ ...caller, gui: 'yes' }).success).toBe(false)
    expect(callerContextSchema.safeParse({ ...caller, client: 'tui' }).success).toBe(false)
    const run = { type: 'run', v: PROTOCOL_VERSION, caller }
    expect(requestSchema.safeParse(run).success).toBe(true)
    expect(requestSchema.safeParse({ ...run, caller: noGui }).success).toBe(false)
    expect(requestSchema.safeParse({ ...run, v: 1 }).success).toBe(false)
  })
})

describe('contract: request schemas of protocol 2', () => {
  const caller = { pid: 1, cwd: '/tmp', repo: null, command: [], tty: false, gui: true, client: 'cli' }
  const base = { v: PROTOCOL_VERSION, caller }
  const ok = (req: Record<string, unknown>) => expect(requestSchema.safeParse({ ...base, ...req }).success, JSON.stringify(req)).toBe(true)
  const bad = (req: Record<string, unknown>) => expect(requestSchema.safeParse({ ...base, ...req }).success, JSON.stringify(req)).toBe(false)

  it('status with whoami, describe_dir, and unsupported migration requests', () => {
    expect(requestSchema.safeParse({ type: 'status', v: PROTOCOL_VERSION }).success).toBe(true)
    expect(requestSchema.safeParse({ type: 'status', v: PROTOCOL_VERSION, whoami: true }).success).toBe(true)
    expect(requestSchema.safeParse({ type: 'status', v: PROTOCOL_VERSION, whoami: 'yes' }).success).toBe(false)
    ok({ type: 'describe_dir', dir: '/Users/me/src/api' })
    bad({ type: 'describe_dir' })
    bad({ type: 'migrate', dryRun: true })
    bad({ type: 'migrate', dryRun: false, planDigest: 'ab'.repeat(32), copyCatchAll: false })
    bad({ type: 'migrate' })
  })

  it('get: purpose reveal | copy, deliver client | clipboard; project by id or name', () => {
    ok({ type: 'get', name: 'A', purpose: 'reveal' })
    ok({ type: 'get', name: 'A', purpose: 'copy', deliver: 'clipboard', project: { id: 'p' }, env: 'prod' })
    ok({ type: 'get', name: 'A', purpose: 'copy', deliver: 'client', project: { name: 'api' } })
    bad({ type: 'get', name: 'A' })
    bad({ type: 'get', name: 'A', purpose: 'export' })
    bad({ type: 'get', name: 'A', purpose: 'copy', deliver: 'pasteboard' })
    bad({ type: 'get', name: 'A', purpose: 'copy', project: 'api' })
  })

  it('set / import / env_add: create.project true or the window draft {name, scopes}; create.env', () => {
    const value = Buffer.from('v').toString('base64')
    ok({ type: 'set', name: 'A', value, create: { project: true, env: true } })
    ok({ type: 'set', name: 'A', value, env: 'staging', create: { project: { name: 'api', scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }] } } })
    bad({ type: 'set', name: 'A', value, create: { project: false } })
    bad({ type: 'set', name: 'A', value, create: { project: { name: 'api', scopes: [{ kind: 'nope' }] } } })
    bad({ type: 'set', name: 'A', value: 'not base64!' })
    ok({ type: 'import', entries: [{ name: 'A', value }], create: { project: true } })
    ok({ type: 'env_add', name: 'staging', inject_as: 'APP_ENV', create: { project: true } })
    ok({ type: 'env_update', name: 'staging', inject_as: null })
    bad({ type: 'env_update', name: 'staging' })
  })

  it('run with token and only; token_request durations; grants without where', () => {
    ok({ type: 'run', token: 'lst_x', only: ['A', 'B'], strict: true })
    ok({ type: 'token_request', env: 'staging', names: ['A'], duration: { type: 'minutes', minutes: 60 }, label: 'claude: tests' })
    ok({ type: 'token_request', env: 'staging', names: ['A'], duration: { type: 'session' } })
    bad({ type: 'token_request', names: ['A'], duration: { type: 'session' } })
    bad({ type: 'token_request', env: 'staging', names: ['A'], duration: { type: 'once' } })
    ok({ type: 'run', grant: { type: 'minutes', minutes: 15 } })
    ok({ type: 'run', grant: { type: 'until-lock' } })
    ok({ type: 'run', grant: { type: 'once' } })
    bad({ type: 'run', grant: { type: 'minutes', minutes: 1.5 } })
  })

  it('projects, scopes, environments, settings; v1 request types are gone', () => {
    ok({ type: 'project_add', name: 'api' })
    bad({ type: 'project_add', name: 'api', scopes: [{ kind: 'any' }] })
    ok({ type: 'project_add', name: 'api', scopes: [{ kind: 'repo', identity: 'github.com/acme/api' }] })
    ok({ type: 'project_rename', project: { id: 'p' }, to: 'web' })
    bad({ type: 'project_rename', to: 'web' })
    ok({ type: 'project_remove', project: { name: 'api' }, deleteEntries: true })
    bad({ type: 'scope_add', rule: { kind: 'path', dir: '/x' } })
    ok({ type: 'copy_value', name: 'A', from: 'prod', to: 'staging', toProject: { name: 'web' }, replace: true })
    ok({ type: 'env_default', env: null })
    ok({ type: 'settings_update', settings: { agent_executables: ['claude', 'myagent:/opt/agent/'] } })
    bad({ type: 'settings_update', settings: { agent_executables: ['a/b'] } })
    bad({ type: 'settings_update', settings: { agent_env_markers: ['AI_AGENT', 'AI_AGENT'] } })
    for (const type of ['env_list', 'env_upsert', 'update_secret']) bad({ type })
  })
})
