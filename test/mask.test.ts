import { describe, it, expect, afterEach, vi } from 'vitest'
import { PassThrough } from 'node:stream'
import { Masker, maskAll, maskPatterns, type MaskPattern } from '../src/run/mask.js'
import { relayMasked } from '../src/run/spawn.js'
import {
  type InjectedValue, MASK_LINE_MIN_BYTES, MASK_IDLE_FLUSH_MAX_BYTES, MASK_IDLE_FLUSH_MS, MASK_IDLE_RELEASE_MS, MIN_MASK_BYTES,
} from '../src/types.js'

// ---------------------------------------------------------------------------
// Reference encoders, written independently of src/run/mask.ts (string based, from the platform's own encoders).

const rfc3986 = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())
const pyQuote = (s: string): string => rfc3986(s).replace(/%2F/g, '/')                       // urllib.parse.quote(s)
const lowerHex = (s: string): string => s.replace(/%[0-9A-F]{2}/g, m => m.toLowerCase())
const plusSpace = (s: string): string => s.replace(/%20/g, '+')
const jsonBody = (s: string): string => JSON.stringify(s).slice(1, -1)
const jsonAscii = (s: string): string => jsonBody(s).replace(/[\u0080-\uffff]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))   // PHP json_encode, JSON_UNESCAPED_SLASHES
const jsonSlash = (s: string): string => s.replace(/\//g, '\\/')
const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64')
const b64url = (s: string | Buffer): string => Buffer.from(s).toString('base64url')          // unpadded
const unpad = (s: string): string => s.replace(/=+$/, '')

// JSON as other languages' encoders write it, per UTF-16 code unit (from each library's escaping rules).
const LS = String.fromCharCode(0x2028)
const PS = String.fromCharCode(0x2029)
const esc = (c: string, upper: boolean): string => {
  const h = c.charCodeAt(0).toString(16).padStart(4, '0')
  return '\\u' + (upper ? h.toUpperCase() : h)
}
const escapeIn = (s: string, chars: string, upper: boolean): string =>
  s.split('').map(c => (chars.includes(c) ? esc(c, upper) : c)).join('')
const pyJson = (s: string): string => escapeIn(jsonAscii(s), '\x7f', false)                       // Python's json.dumps
const goJson = (s: string): string => escapeIn(jsonBody(s), '&<>' + LS + PS, false)                // Go's encoding/json, Rails
const gson = (s: string): string => escapeIn(jsonBody(s), "&<>='" + LS + PS, false)               // Gson's default
const SHORT_ESCAPES: Record<string, string> = { '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\\': '\\\\' }
/** .NET System.Text.Json's default encoder. */
const dotnet = (s: string): string => s.split('').map(c => {
  const u = c.charCodeAt(0)
  if (SHORT_ESCAPES[c] !== undefined) return SHORT_ESCAPES[c]
  return u < 0x20 || u >= 0x7f || '&<>\'+"`'.includes(c) ? esc(c, true) : c
}).join('')
/** PHP's json_encode with JSON_HEX_TAG|JSON_HEX_AMP|JSON_HEX_APOS|JSON_HEX_QUOT, `/` and non-ASCII escaped or not. */
const phpHex = (s: string, slash: boolean, unicode: boolean): string => s.split('').map(c => {
  const u = c.charCodeAt(0)
  if (SHORT_ESCAPES[c] !== undefined) return SHORT_ESCAPES[c]
  if ('&<>\'"'.includes(c)) return esc(c, true)
  if (c === '/') return slash ? '\\/' : '/'
  if (u < 0x20 || (u >= 0x80 && (unicode || c === LS || c === PS))) return esc(c, false)
  return c
}).join('')

/** Every encoding of one value the masker must catch (deduplicated). */
function encodingsOf(v: string): string[] {
  const out = new Set<string>([v])
  for (const set of [encodeURIComponent(v), rfc3986(v), pyQuote(v)]) {
    for (const c of [set, lowerHex(set)]) { out.add(c); out.add(plusSpace(c)) }
  }
  for (const e of [b64(v), unpad(b64(v)), b64url(v), b64url(v) + '='.repeat((4 - (b64url(v).length % 4)) % 4)]) out.add(e)
  for (const e of [jsonBody(v), jsonAscii(v), goJson(v)]) { out.add(e); out.add(jsonSlash(e)) }
  for (const e of [gson(v), dotnet(v), pyJson(v)]) out.add(e)
  for (const slash of [true, false]) for (const unicode of [true, false]) out.add(phpHex(v, slash, unicode))
  return [...out]
}

/**
 * Brute-force leftmost-longest over the pattern list, independent of the index in mask.ts: the semantics maskAll
 * must have.
 */
function naiveMask(patterns: MaskPattern[], data: Buffer): Buffer {
  const out: Buffer[] = []
  let i = 0
  while (i < data.length) {
    let best: MaskPattern | null = null
    for (const p of patterns) {
      if (i + p.bytes.length <= data.length && data.subarray(i, i + p.bytes.length).equals(p.bytes)) {
        if (best === null || p.bytes.length > best.bytes.length) best = p
      }
    }
    if (best !== null) { out.push(best.label); i += best.bytes.length } else { out.push(data.subarray(i, i + 1)); i++ }
  }
  return Buffer.concat(out)
}

/** Deterministic PRNG (mulberry32) so a failing split can be reproduced. */
function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function randomSplit(data: Buffer, rand: () => number, maxChunk: number): Buffer[] {
  const chunks: Buffer[] = []
  let i = 0
  while (i < data.length) {
    const n = 1 + Math.floor(rand() * maxChunk)
    chunks.push(data.subarray(i, i + n))
    i += n
  }
  return chunks
}

/** Stream `chunks` through a fresh Masker (no idle/release): the concatenated output, checking the held bound. */
function streamed(patterns: MaskPattern[], chunks: Buffer[]): Buffer {
  const m = new Masker(patterns)
  const max = Math.max(0, ...patterns.map(p => p.bytes.length))
  const out: Buffer[] = []
  for (const c of chunks) {
    out.push(m.write(c))
    expect(m.held).toBeLessThanOrEqual(Math.max(0, max - 1))
  }
  out.push(m.end())
  expect(m.held).toBe(0)
  return Buffer.concat(out)
}

const value = (name: string, v: string | Buffer): InjectedValue => ({ name, value: Buffer.from(v) })
const masked = (patterns: MaskPattern[], s: string | Buffer): string => maskAll(patterns, Buffer.from(s)).toString('utf8')

// ---------------------------------------------------------------------------
// Fixtures

const DB_URL = 'postgres://app user:p@ss/w0rd+x~(1)!*\'@db.example.com:5432/app?sslmode=require'
const API_KEY = 'sk_live_51HxYzAbCdEfGhIjKlMnOpQr'
const API_PREFIX = 'sk_live_51HxYz'                  // a prefix of API_KEY: leftmost-longest decides
const UNICODE = 'pässwörd-日本語-🎉-key/"quoted"\\tab\t'
const SHORT = 'abc1234'                              // 7 bytes: too short to mask
const HTML_PW = 'pw&a<b>c\'d"e+f=g`h/i\x7f' + LS + 'é🎉j'   // every character some JSON encoder escapes
const PEM = [
  '-----BEGIN EXAMPLE PRIVATE KEY-----',
  'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJTUt9Us8cKj',
  '  MzEfYyjiWA4R4/M2bS1GB4t7NXp98C3SC6dVMvDuictGeurT8jNbvJZHtCSuYEvu  ',
  'NMoSfm76oqFvAp8Gy0iz5sxjZmSnXyCdPEovGhLa0VzMaQ8s+CLOyS56YyCFGeJZ\r',
  'short line',
  '-----END EXAMPLE PRIVATE KEY-----',
].join('\n')
const SA_JSON = '{\n  "type": "service_account",\n  "private_key_id": "0123456789abcdef0123456789abcdef01234567",\n  "client_email": "ci@example-project.iam.gserviceaccount.com"\n}\n'
const BINARY = Buffer.from(Array.from({ length: 48 }, (_, i) => (i * 167 + 13) & 0xff))   // not UTF-8 (0x80+ bytes in bad places)

const SECRETS: InjectedValue[] = [
  value('DB_URL', DB_URL), value('API_KEY', API_KEY), value('API_PREFIX', API_PREFIX), value('UNICODE', UNICODE),
  value('SHORT', SHORT), value('PEM', PEM), value('SA_JSON', SA_JSON), value('BLOB', BINARY), value('HTML_PW', HTML_PW),
]

/** An output stream with every encoding of every value, partial prefixes, near misses and arbitrary bytes. */
function fixtureOutput(): Buffer {
  const parts: (string | Buffer)[] = ['starting server on https://localhost:3000\n']
  for (const v of [DB_URL, API_KEY, API_PREFIX, UNICODE, HTML_PW]) {
    for (const e of encodingsOf(v)) parts.push(`log: ${e} end\n`, e, '|')
    for (const prefix of ['', 'u', 'us', 'usr', 'user', 'user:']) parts.push(`Authorization: Basic ${b64(prefix + v)}\n`)
    parts.push(JSON.stringify({ k: v }), '\n')
  }
  parts.push(`almost: ${API_KEY.slice(0, -1)}X and ${API_PREFIX.slice(0, 9)} and https:// and sk_live_\n`)
  parts.push(PEM, '\n', PEM.split('\n')[2]!.trim(), '\n')
  parts.push(SA_JSON, `data:\n  sa.json: ${b64(SA_JSON)}\n`, JSON.stringify({ sa: SA_JSON }), '\n')
  parts.push(BINARY, b64(BINARY), '\n', Buffer.from([0xff, 0xfe, 0x00, 0x80]), SHORT, '\n')
  return Buffer.concat(parts.map(p => (typeof p === 'string' ? Buffer.from(p) : p)))
}

// ---------------------------------------------------------------------------

describe('maskPatterns', () => {
  it('a value: itself and every encoding, labelled [NAME]', () => {
    const v = 'p@ss w/rd+é~*\'()!x'
    const patterns = maskPatterns([value('PW', v)])
    const set = new Set(patterns.map(p => p.bytes.toString('utf8')))
    for (const e of encodingsOf(v)) expect(set.has(e), e).toBe(true)
    for (const p of patterns) expect(p.label.toString()).toBe('[PW]')
  })

  it('percent-encoding: the three unreserved sets, both hex cases, %20 and +', () => {
    const v = "a b/c!d'e(f)g*h~i-j_k.l"
    const patterns = maskPatterns([value('V', v)])
    const set = new Set(patterns.map(p => p.bytes.toString()))
    expect(encodeURIComponent(v)).toBe("a%20b%2Fc!d'e(f)g*h~i-j_k.l")
    expect(rfc3986(v)).toBe('a%20b%2Fc%21d%27e%28f%29g%2Ah~i-j_k.l')
    expect(pyQuote(v)).toBe('a%20b/c%21d%27e%28f%29g%2Ah~i-j_k.l')
    for (const base of [encodeURIComponent(v), rfc3986(v), pyQuote(v)]) {
      for (const e of [base, lowerHex(base), plusSpace(base), plusSpace(lowerHex(base))]) expect(set.has(e), e).toBe(true)
    }
    expect(masked(patterns, `?q=${plusSpace(lowerHex(pyQuote(v)))}&x=1`)).toBe('?q=[V]&x=1')
  })

  it('a literal + is %2B in every percent form, so only spaces become +', () => {
    const patterns = maskPatterns([value('V', 'a+b c+d e')])
    const set = new Set(patterns.map(p => p.bytes.toString()))
    expect(set.has('a%2Bb+c%2Bd+e')).toBe(true)
    expect(set.has('a+b+c+d+e')).toBe(false)
  })

  it('base64: standard and URL-safe, padded and unpadded', () => {
    const v = Buffer.from([0xfb, 0xff, 0xfe, 0x3e, 0x3f, 0x00, 0x41, 0x42, 0x43, 0x44])   // + and / in base64
    const patterns = maskPatterns([value('B', v)])
    const set = new Set(patterns.map(p => p.bytes.toString()))
    for (const e of [b64(v), unpad(b64(v)), b64url(v), b64url(v) + '==']) expect(set.has(e), e).toBe(true)
    expect(b64(v)).toContain('+')
    expect(b64url(v)).toContain('-')
  })

  it('base64 inside a longer base64 string, at every offset: only the characters that depend on V alone are replaced', () => {
    const v = 'correct-horse-battery'
    const n = Buffer.byteLength(v)
    const patterns = maskPatterns([value('PW', v)])
    for (const prefix of ['', 'a', 'ab', 'abc', 'user', 'user:', 'longer user name:']) {
      for (const suffix of ['', '!', '@host', ' trailing words']) {
        const enc = b64(prefix + v + suffix)
        const k = Buffer.byteLength(prefix)
        const base = 4 * Math.floor(k / 3)
        const a = k % 3
        const start = base + Math.ceil((4 * a) / 3)
        const end = base + Math.floor((4 * (a + n)) / 3)
        const out = masked(patterns, `Authorization: Basic ${enc}`)
        if (k === 0 && suffix === '') expect(out).toBe('Authorization: Basic [PW]')            // the whole encoding
        else expect(out, `${prefix}|${suffix}`).toBe(`Authorization: Basic ${enc.slice(0, start)}[PW]${enc.slice(end)}`)
        for (const sfx of ['', '-']) expect(masked(patterns, b64url(prefix + v + suffix) + sfx)).toContain('[PW]')
      }
    }
  })

  it('JSON escaping: plain, \\/, \\uXXXX (lowercase), and both; only for valid UTF-8', () => {
    const patterns = maskPatterns([value('U', UNICODE)])
    const set = new Set(patterns.map(p => p.bytes.toString()))
    for (const e of [jsonBody(UNICODE), jsonSlash(jsonBody(UNICODE)), jsonAscii(UNICODE), jsonSlash(jsonAscii(UNICODE))]) {
      expect(set.has(e), e).toBe(true)
    }
    expect(jsonAscii(UNICODE)).toContain('\\ud83c\\udf89')                 // 🎉 as two UTF-16 code units
    expect(masked(patterns, JSON.stringify({ password: UNICODE }))).toBe('{"password":"[U]"}')
    expect(masked(patterns, `{"password": "${jsonAscii(UNICODE)}"}`)).toBe('{"password": "[U]"}')
    // Control characters: \b \f \n \r \t and \u00XX, as JSON.stringify writes them.
    const ctl = 'line1\nline2\ttab\u0001\u001f\b\f\r"q"\\'
    const ctlPatterns = maskPatterns([value('C', ctl)])
    expect(new Set(ctlPatterns.map(p => p.bytes.toString())).has(jsonBody(ctl))).toBe(true)
    expect(masked(ctlPatterns, JSON.stringify([ctl]))).toBe('["[C]"]')
    // Not UTF-8: no JSON forms (a JSON string cannot hold those bytes), the other rules still apply.
    const bin = Buffer.from([0xc3, 0x28, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67])
    const binPatterns = maskPatterns([value('X', bin)])
    expect(binPatterns.some(p => p.bytes.equals(bin))).toBe(true)
    expect(binPatterns.some(p => p.bytes.toString() === b64(bin))).toBe(true)
  })

  it('JSON as Go, Rails, Gson, .NET and PHP write it (HTML-safe escapes): exact forms', () => {
    const v = 'k&<w>\'q"+=`/é🎉'
    const forms: [string, string, string][] = [
      ['Go, Rails', goJson(v), 'k\\u0026\\u003cw\\u003e\'q\\"+=`/é🎉'],
      ['Go, Rails, with \\/', jsonSlash(goJson(v)), 'k\\u0026\\u003cw\\u003e\'q\\"+=`\\/é🎉'],
      ['Gson', gson(v), 'k\\u0026\\u003cw\\u003e\\u0027q\\"+\\u003d`/é🎉'],
      ['.NET', dotnet(v), 'k\\u0026\\u003Cw\\u003E\\u0027q\\u0022\\u002B=\\u0060/\\u00E9\\uD83C\\uDF89'],
      ['PHP HEX_*', phpHex(v, true, true), 'k\\u0026\\u003Cw\\u003E\\u0027q\\u0022+=`\\/\\u00e9\\ud83c\\udf89'],
      ['PHP HEX_* UNESCAPED_SLASHES', phpHex(v, false, true), 'k\\u0026\\u003Cw\\u003E\\u0027q\\u0022+=`/\\u00e9\\ud83c\\udf89'],
      ['PHP HEX_* UNESCAPED_UNICODE', phpHex(v, true, false), 'k\\u0026\\u003Cw\\u003E\\u0027q\\u0022+=`\\/é🎉'],
      ['PHP HEX_* both', phpHex(v, false, false), 'k\\u0026\\u003Cw\\u003E\\u0027q\\u0022+=`/é🎉'],
    ]
    const patterns = maskPatterns([value('PW', v)])
    const set = new Set(patterns.map(p => p.bytes.toString()))
    for (const [encoder, reference, literal] of forms) {
      expect(reference, encoder).toBe(literal)
      expect(set.has(literal), encoder).toBe(true)
      expect(masked(patterns, `{"password":"${literal}","n":1}`), encoder).toBe('{"password":"[PW]","n":1}')
    }
    // Control characters (uppercase hex only for .NET) and U+2028 (escaped by Go, Rails, Gson and PHP).
    const ctl = 'ctl\x1f<tab>\t"x'
    const ctlSet = new Set(maskPatterns([value('C', ctl)]).map(p => p.bytes.toString()))
    const ctlForms = ['ctl\\u001F\\u003Ctab\\u003E\\t\\u0022x', 'ctl\\u001f\\u003Ctab\\u003E\\t\\u0022x', 'ctl\\u001f\\u003ctab\\u003e\\t\\"x']
    for (const e of ctlForms) expect(ctlSet.has(e), e).toBe(true)                // .NET, PHP, Go
    const sep = 'line' + LS + 'sep&x'
    const sepSet = new Set(maskPatterns([value('S', sep)]).map(p => p.bytes.toString()))
    for (const e of ['line\\u2028sep\\u0026x', 'line\\u2028sep&x', 'line' + LS + 'sep&x']) expect(sepSet.has(e), e).toBe(true)
  })

  it("JSON as Python's json.dumps writes it (non-ASCII and DEL escaped): one more pattern, only for a value with DEL", () => {
    const v = 'pw-é\x7f/x-value'
    const py = pyJson(v)
    expect(py).toBe(`pw-${esc('é', false)}${esc('\x7f', false)}/x-value`)
    expect(esc('\x7f', false)).toBe('\\' + 'u007f')
    const patterns = maskPatterns([value('PY', v)])
    expect(new Set(patterns.map(p => p.bytes.toString())).has(py)).toBe(true)
    expect(masked(patterns, `{"password": "${py}"}`)).toBe('{"password": "[PY]"}')
    // The JSON patterns with \uXXXX escapes: PHP's two forms and .NET's; with DEL, Python's as well.
    const escaped = (s: string): number => maskPatterns([value('V', s)]).filter(p => p.bytes.includes('\\u')).length
    expect(escaped('pw-é/x-value')).toBe(3)
    expect(escaped(v)).toBe(4)
  })

  it('JSON from Go, Gson and .NET: the whole value is masked (one escaped character no longer defeats it)', () => {
    const url = 'postgres://app:hunter2pw@db.internal/app?sslmode=require&connect_timeout=5'
    const p = maskPatterns([value('DB', url), value('G', 'abc=def&ghi'), value('D', 'abc+defghi')])
    const go = '{"url":"postgres://app:hunter2pw@db.internal/app?sslmode=require\\u0026connect_timeout=5"}'
    expect(masked(p, go)).toBe('{"url":"[DB]"}')
    expect(masked(p, '"abc\\u003ddef\\u0026ghi"')).toBe('"[G]"')
    expect(masked(p, '"abc\\u002Bdefghi"')).toBe('"[D]"')
  })

  it('a JSON style adds a pattern only when the value holds a character it treats differently: at most 36 per value', () => {
    const count = (v: string): number => maskPatterns([value('V', v)]).length
    expect(count(API_KEY)).toBe(6)                                             // as before: no JSON style differs
    expect(count('postgres://app:hunter2pw@db.internal/app?sslmode=require&connect_timeout=5')).toBe(15)   // 12 before
    // Worst case: 1 + 12 percent + 10 base64 + 13 JSON (27 before: 4 JSON). Without DEL, Python's form is PHP's
    // with JSON_UNESCAPED_SLASHES, so one fewer.
    expect(count('p w!/<&=+"é?~>>')).toBe(35)
    expect(count('p w!/<&=+"é?~>>\x7f')).toBe(36)
  })

  it('multi-line values: each trimmed line of at least MASK_LINE_MIN_BYTES is a pattern of its own', () => {
    const patterns = maskPatterns([value('PEM', PEM)])
    const lines = PEM.split('\n').map(l => l.replace(/\r$/, '').replace(/^[ \t]+|[ \t]+$/g, ''))
    const set = new Set(patterns.map(p => p.bytes.toString()))
    for (const l of lines) expect(set.has(l), l).toBe(Buffer.byteLength(l) >= MASK_LINE_MIN_BYTES)
    expect(set.has(PEM)).toBe(true)
    expect(masked(patterns, `key line: ${lines[2]}\n`)).toBe('key line: [PEM]\n')
    expect(masked(patterns, 'short line\n')).toBe('short line\n')
    // Without a newline the value is not split into lines: its trimmed form is no pattern of its own.
    const one = maskPatterns([value('ONE', ` ${'x'.repeat(40)} `)]).map(p => p.bytes.toString())
    expect(one).toContain(` ${'x'.repeat(40)} `)
    expect(one).not.toContain('x'.repeat(40))
  })

  it('values under MIN_MASK_BYTES are not masked; variants under it are dropped', () => {
    expect(maskPatterns([value('SHORT', 'x'.repeat(MIN_MASK_BYTES - 1))])).toEqual([])
    expect(maskPatterns([value('EMPTY', '')])).toEqual([])
    const p = maskPatterns([value('EIGHT', 'abcdefgh')])
    expect(p.map(x => x.bytes.toString())).toContain('abcdefgh')
    for (const x of p) expect(x.bytes.length).toBeGreaterThanOrEqual(MIN_MASK_BYTES)
    expect(masked(maskPatterns([value('SHORT', SHORT)]), `id ${SHORT}`)).toBe(`id ${SHORT}`)
  })

  it('a pattern two entries share is labelled with the name that sorts first; patterns are copies', () => {
    const v = Buffer.from('same-value-in-two-entries')
    const patterns = maskPatterns([value('ZETA', v), value('ALPHA', v)])
    expect(masked(patterns, 'x same-value-in-two-entries y')).toBe('x [ALPHA] y')
    expect(new Set(patterns.map(p => p.bytes.toString('hex'))).size).toBe(patterns.length)
    v.fill(0)                                                                 // the caller zeroes its value
    expect(masked(patterns, 'same-value-in-two-entries')).toBe('[ALPHA]')
  })
})

describe('maskAll', () => {
  it('leftmost-longest, non-overlapping, on bytes', () => {
    const patterns = maskPatterns([value('SHORT8', 'abcdefgh'), value('LONG', 'abcdefghij'), value('LATER', 'cdefghijkl')])
    expect(masked(patterns, 'abcdefghij')).toBe('[LONG]')
    expect(masked(patterns, 'abcdefghiX')).toBe('[SHORT8]iX')
    expect(masked(patterns, 'abcdefghijkl')).toBe('[LONG]kl')                 // LATER starts later: not taken
    expect(masked(patterns, 'xxcdefghijkl')).toBe('xx[LATER]')
    expect(masked(patterns, 'abcdefghabcdefgh')).toBe('[SHORT8][SHORT8]')
  })

  it('passes everything else through byte for byte, including invalid UTF-8 and NUL bytes', () => {
    const patterns = maskPatterns(SECRETS)
    const rand = rng(7)
    const noise = Buffer.from(Array.from({ length: 20000 }, () => Math.floor(rand() * 256)))
    expect(maskAll(patterns, noise).equals(noise)).toBe(true)
    expect(maskAll([], noise).equals(noise)).toBe(true)
    expect(maskAll(patterns, Buffer.alloc(0)).length).toBe(0)
  })

  it('matches a brute-force leftmost-longest reference on the fixture, and leaves no value or encoding in it', () => {
    const patterns = maskPatterns(SECRETS)
    const data = fixtureOutput()
    const out = maskAll(patterns, data)
    expect(out.equals(naiveMask(patterns, data))).toBe(true)
    const text = out.toString('latin1')
    for (const v of [DB_URL, API_KEY, UNICODE, PEM, SA_JSON, HTML_PW]) {
      for (const e of encodingsOf(v)) expect(text.includes(Buffer.from(e).toString('latin1')), e).toBe(false)
    }
    expect(out.includes(BINARY)).toBe(false)
    expect(out.includes(Buffer.from(b64(BINARY)))).toBe(false)
    expect(text).toContain(`almost: ${API_KEY.slice(0, -1)}X`.replace(API_PREFIX, '[API_PREFIX]'))
    expect(text).toContain(SHORT)
  })
})

describe('Masker: streaming equals maskAll', () => {
  const patterns = maskPatterns(SECRETS)
  const data = fixtureOutput()
  const expected = maskAll(patterns, data)

  it('one chunk, one-byte chunks, and chunks the size of the longest pattern', () => {
    expect(streamed(patterns, [data]).equals(expected)).toBe(true)
    const bytes: Buffer[] = []
    for (let i = 0; i < data.length; i++) bytes.push(data.subarray(i, i + 1))
    expect(streamed(patterns, bytes).equals(expected)).toBe(true)
    const max = Math.max(...patterns.map(p => p.bytes.length))
    const chunks: Buffer[] = []
    for (let i = 0; i < data.length; i += max) chunks.push(data.subarray(i, i + max))
    expect(streamed(patterns, chunks).equals(expected)).toBe(true)
  })

  it('random splits of the fixture (property)', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const rand = rng(seed)
      const chunks = randomSplit(data, rand, seed % 3 === 0 ? 4 : seed % 3 === 1 ? 40 : 400)
      const got = streamed(patterns, chunks)
      if (!got.equals(expected)) throw new Error(`seed ${seed}: streaming differs from maskAll`)
    }
  })

  it('random splits of each encoding on its own, with random text around it (property)', () => {
    for (const v of [DB_URL, API_KEY, UNICODE, HTML_PW]) {
      for (const e of encodingsOf(v)) {
        for (let seed = 1; seed <= 12; seed++) {
          const rand = rng(seed * 7919 + e.length)
          const around = (n: number): string => Array.from({ length: n }, () => 'ab:/ %s_k'[Math.floor(rand() * 10)]).join('')
          const input = Buffer.from(around(Math.floor(rand() * 12)) + e + around(Math.floor(rand() * 12)) + e)
          const want = maskAll(patterns, input)
          expect(want.toString()).toContain('[')
          const got = streamed(patterns, randomSplit(input, rand, 1 + Math.floor(rand() * 9)))
          if (!got.equals(want)) throw new Error(`${e} (seed ${seed}): streaming differs`)
        }
      }
    }
  })

  it('emits decided bytes at once and holds back only a possible start of a value', () => {
    const p = maskPatterns([value('URL', 'https://user:pw@host/db')])
    const m = new Masker(p)
    expect(m.write(Buffer.from('hello world\n')).toString()).toBe('hello world\n')
    expect(m.held).toBe(0)
    expect(m.write(Buffer.from('see https:/')).toString()).toBe('see ')
    expect(m.held).toBe(7)
    expect(m.write(Buffer.from('/elsewhere')).toString()).toBe('https://elsewhere')
    expect(m.held).toBe(0)
    expect(m.write(Buffer.from('https://user:pw@ho')).toString()).toBe('')
    expect(m.write(Buffer.from('st/db!')).toString()).toBe('[URL]!')
    expect(m.write(Buffer.from('https://us')).toString()).toBe('')
    expect(m.end().toString()).toBe('https://us')
  })

  it('end() completes the longest match available when a longer pattern was still possible', () => {
    const p = maskPatterns([value('API_PREFIX', API_PREFIX), value('API_KEY', API_KEY)])
    const m = new Masker(p)
    expect(m.write(Buffer.from(`key=${API_PREFIX}`)).toString()).toBe('key=')
    expect(m.end().toString()).toBe('[API_PREFIX]')
  })
})

describe('Masker: idle() and release()', () => {
  const URL = 'https://user:pw@host/db'
  const p = maskPatterns([value('DB_URL', URL), value('API_PREFIX', API_PREFIX), value('API_KEY', API_KEY)])

  it('idle() writes out at most MASK_IDLE_FLUSH_MAX_BYTES held bytes; the occurrence is still masked afterwards', () => {
    const m = new Masker(p)
    expect(m.write(Buffer.from('prompt> htt')).toString()).toBe('prompt> ')
    expect(m.idle().toString()).toBe('htt')
    expect(m.held).toBe(0)
    expect(m.write(Buffer.from('ps://user:pw@host/db done')).toString()).toBe('[DB_URL] done')
    expect(m.end().toString()).toBe('')
  })

  it('idle() writes nothing when more is held, or when the occurrence already leaked that many bytes', () => {
    const m = new Masker(p)
    expect(m.write(Buffer.from('https')).toString()).toBe('')
    expect(m.idle().toString()).toBe('')
    expect(m.held).toBe(5)
    const n = new Masker(p)
    n.write(Buffer.from('ht'))
    expect(n.idle().toString()).toBe('ht')
    n.write(Buffer.from('tp'))
    expect(n.idle().toString()).toBe('')                              // 2 out already + 2 held > 3
    expect(n.held).toBe(2)
    expect(n.write(Buffer.from('s://user:pw@host/db')).toString()).toBe('[DB_URL]')
  })

  it('release() writes a label in place of more than 3 held bytes; the rest is swallowed, no second label', () => {
    const m = new Masker(p)
    expect(m.write(Buffer.from('Enter URL [https://')).toString()).toBe('Enter URL [')
    expect(m.idle().toString()).toBe('')
    expect(m.release().toString()).toBe('[DB_URL]')
    expect(m.held).toBe(0)
    expect(m.write(Buffer.from('us')).toString()).toBe('')
    expect(m.idle().toString()).toBe('')                               // nothing more of a labelled occurrence
    expect(m.release().toString()).toBe('')
    expect(m.held).toBe(0)
    expect(m.write(Buffer.from('er:pw@host/db]\n')).toString()).toBe(']\n')
    expect(m.end().toString()).toBe('')
  })

  it('release() in the middle of a value prints the same as no pause: token=SUPERSECRE, a pause, TVALUE123 done', () => {
    const t = maskPatterns([value('TOKEN', 'SUPERSECRETVALUE123')])
    const run = (pause: boolean): string => {
      const m = new Masker(t)
      const out = [m.write(Buffer.from('token=SUPERSECRE'))]
      if (pause) out.push(m.idle(), m.release())
      out.push(m.write(Buffer.from('TVALUE123 done')), m.end())
      return Buffer.concat(out).toString()
    }
    expect(run(false)).toBe('token=[TOKEN] done')
    expect(run(true)).toBe('token=[TOKEN] done')
  })

  it('release() writes up to 3 bytes of an occurrence as they are, as idle() does, and a label for the rest', () => {
    const m = new Masker(p)
    m.write(Buffer.from('ht'))
    expect(m.release().toString()).toBe('ht')
    m.write(Buffer.from('t'))
    expect(m.release().toString()).toBe('t')
    m.write(Buffer.from('p'))
    expect(m.release().toString()).toBe('[DB_URL]')                    // 4 bytes in all
    expect(m.write(Buffer.from('s://user:pw@host/db!')).toString()).toBe('!')
    const n = new Masker(p)
    n.write(Buffer.from('htt'))
    expect(n.idle().toString()).toBe('htt')
    n.write(Buffer.from('ps://us'))
    expect(n.idle().toString()).toBe('')
    expect(n.release().toString()).toBe('[DB_URL]')
    expect(n.write(Buffer.from('er:pw@host/db')).toString()).toBe('')
    expect(n.end().toString()).toBe('')
  })

  it('release() labels with the longest pattern complete at the start, else the longest begun, ties to the name first', () => {
    // API_PREFIX complete, API_KEY still possible: [API_PREFIX], as end() would write.
    const m = new Masker(p)
    expect(m.write(Buffer.from(`token ${API_PREFIX}`)).toString()).toBe('token ')
    expect(m.release().toString()).toBe('[API_PREFIX]')
    expect(m.write(Buffer.from('AbCd and more')).toString()).toBe('AbCd and more')   // not API_KEY after all: as maskAll
    const k = new Masker(p)
    k.write(Buffer.from(`token ${API_PREFIX}`))
    expect(k.release().toString()).toBe('[API_PREFIX]')
    expect(k.write(Buffer.from(`${API_KEY.slice(API_PREFIX.length)} ok`)).toString()).toBe(' ok')   // API_KEY: swallowed
    // Nothing complete yet: the longest pattern the held bytes begin.
    const n = new Masker(p)
    n.write(Buffer.from('sk_live_5'))
    expect(n.release().toString()).toBe('[API_KEY]')
    // Equally long: the name that sorts first (A before AB, though `[A]` sorts after `[AB]`).
    const tie = maskPatterns([value('ZED', 'same-start-1111'), value('AB', 'same-start-2222'), value('A', 'same-start-3333')])
    const q = new Masker(tie)
    q.write(Buffer.from('same-start-'))
    expect(q.release().toString()).toBe('[A]')
    expect(q.write(Buffer.from('2222.')).toString()).toBe('.')        // completes as AB: no second label
  })

  it('a released prefix that turns out to be nothing keeps its label (false positive); what follows is masked', () => {
    const m = new Masker(p)
    m.write(Buffer.from('https://'))
    expect(m.release().toString()).toBe('[DB_URL]')
    expect(m.write(Buffer.from('example.com/\n')).toString()).toBe('example.com/\n')
    expect(m.held).toBe(0)
    expect(m.write(Buffer.from(`then ${URL}\n`)).toString()).toBe('then [DB_URL]\n')
    expect(m.end().toString()).toBe('')
    // A second start inside the labelled bytes is covered by the same label.
    const t = maskPatterns([value('TOKEN', 'SUPERSECRETVALUE123')])
    const n = new Masker(t)
    n.write(Buffer.from('id=SUPERSEC'))
    expect(n.release().toString()).toBe('[TOKEN]')
    expect(n.write(Buffer.from('SUPERSECRETVALUE123 done')).toString()).toBe('[TOKEN] done')
  })

  it('the stream ending inside a labelled occurrence ends there; after a complete match at its start, as maskAll', () => {
    const t = maskPatterns([value('TOKEN', 'SUPERSECRETVALUE123')])
    const m = new Masker(t)
    m.write(Buffer.from('token=SUPERSECRE'))
    expect(m.release().toString()).toBe('[TOKEN]')
    expect(m.write(Buffer.from('TVAL')).toString()).toBe('')
    expect(m.end().toString()).toBe('')
    const n = new Masker(p)
    n.write(Buffer.from(API_PREFIX))
    expect(n.release().toString()).toBe('[API_PREFIX]')
    expect(n.write(Buffer.from('AbCd')).toString()).toBe('')
    expect(n.end().toString()).toBe('AbCd')
    expect(masked(p, `${API_PREFIX}AbCd`)).toBe('[API_PREFIX]AbCd')
  })

  it('a value printed one byte per pause: idle() lets out 3 bytes in all, not 3 per pause', () => {
    const m = new Masker(p)
    let out = ''
    for (const ch of URL) {
      out += m.write(Buffer.from(ch)).toString()
      out += m.idle().toString()
    }
    out += m.end().toString()
    expect(out).toBe('htt[DB_URL]')
  })
})

describe('Masker: pauses never let more than MASK_IDLE_FLUSH_MAX_BYTES bytes of an occurrence out', () => {
  const V = 'Zq9 p&ss<w>rd/é=+ok"\'`x'
  const patterns = maskPatterns([value('V', V)])
  const encodings = encodingsOf(V).map(e => Buffer.from(e))
  const label = Buffer.from('[V]')
  const MAX = MASK_IDLE_FLUSH_MAX_BYTES

  /** Every window of MAX + 1 bytes of the encodings ('#' and '|' around them, and the label, are in none). */
  const windows = new Set<string>()
  for (const e of encodings) for (let i = 0; i + MAX < e.length; i++) windows.add(e.subarray(i, i + MAX + 1).toString('latin1'))
  const leaks = (out: Buffer): string[] => {
    const found: string[] = []
    for (let i = 0; i + MAX < out.length; i++) {
      const w = out.subarray(i, i + MAX + 1).toString('latin1')
      if (windows.has(w)) found.push(w)
    }
    return found
  }
  const labels = (out: Buffer): number => out.toString('latin1').split('[V]').length - 1

  it('idle() and release() at every split point of each encoding', () => {
    expect(encodings.length).toBeGreaterThan(20)
    for (const e of encodings) {
      const s = Buffer.concat([Buffer.from('#|'), e, Buffer.from('|#')])
      for (let k = 0; k <= s.length; k++) {
        const m = new Masker(patterns)
        const out = Buffer.concat([m.write(s.subarray(0, k)), m.idle(), m.release(), m.write(s.subarray(k)), m.end()])
        const j = k - 2                                                // bytes of e before the pause
        const shown = j >= 1 && j <= MAX ? e.subarray(0, j) : Buffer.alloc(0)
        const want = Buffer.concat([Buffer.from('#|'), shown, label, Buffer.from('|#')])
        if (!out.equals(want)) throw new Error(`${e.toString()} split at ${k}: ${out.toString()}`)
      }
    }
  })

  it('idle() and release() after every byte', () => {
    for (const e of encodings) {
      const m = new Masker(patterns)
      const out: Buffer[] = []
      for (const b of Buffer.concat([Buffer.from('#|'), e, Buffer.from('|#')])) {
        out.push(m.write(Buffer.from([b])), m.idle(), m.release())
      }
      out.push(m.end())
      const want = Buffer.concat([Buffer.from('#|'), e.subarray(0, MAX), label, Buffer.from('|#')])
      if (!Buffer.concat(out).equals(want)) throw new Error(`${e.toString()}: ${Buffer.concat(out).toString()}`)
    }
  })

  it('random splits with random pauses (property): no more than 3 contiguous bytes out, one label per occurrence', () => {
    const data = Buffer.concat(encodings.flatMap(e => [Buffer.from('#|'), e, Buffer.from('|#\n')]))
    expect(leaks(data).length).toBeGreaterThan(0)
    for (let seed = 1; seed <= 200; seed++) {
      const rand = rng(seed)
      const m = new Masker(patterns)
      const out: Buffer[] = []
      for (const c of randomSplit(data, rand, 1 + Math.floor(rand() * 12))) {
        out.push(m.write(c))
        const r = rand()
        if (r < 0.3) out.push(m.idle())
        else if (r < 0.5) out.push(m.release())
        else if (r < 0.6) out.push(m.idle(), m.release())
      }
      out.push(m.end())
      const all = Buffer.concat(out)
      const found = leaks(all)
      if (found.length > 0) throw new Error(`seed ${seed}: ${JSON.stringify(found)} in ${all.toString()}`)
      if (labels(all) !== encodings.length) throw new Error(`seed ${seed}: ${labels(all)} labels for ${encodings.length} values`)
    }
  })
})

describe('relayMasked timers (fake timers)', () => {
  afterEach(() => { vi.useRealTimers() })

  const ticks = async (): Promise<void> => { for (let i = 0; i < 5; i++) await new Promise(r => process.nextTick(r)) }

  function harness(patterns: MaskPattern[]) {
    const source = new PassThrough()
    const sink = new PassThrough()
    const out: Buffer[] = []
    sink.on('data', (c: Buffer) => { out.push(c) })
    const done = relayMasked(source, sink, new Masker(patterns))
    return { source, sink, done, text: () => Buffer.concat(out).toString() }
  }

  it('a prompt ending in https:// gets a label within 1 s; the rest of the value adds nothing', async () => {
    vi.useFakeTimers()
    const h = harness(maskPatterns([value('DB_URL', 'https://user:pw@host/db')]))
    h.source.write('Enter the database URL [https://')
    await ticks()
    expect(h.text()).toBe('Enter the database URL [')
    await vi.advanceTimersByTimeAsync(MASK_IDLE_FLUSH_MS)
    await ticks()
    expect(h.text()).toBe('Enter the database URL [')                 // 8 bytes held: more than idle() writes
    await vi.advanceTimersByTimeAsync(MASK_IDLE_RELEASE_MS - MASK_IDLE_FLUSH_MS - 1)
    await ticks()
    expect(h.text()).toBe('Enter the database URL [')
    await vi.advanceTimersByTimeAsync(1)
    await ticks()
    expect(h.text()).toBe('Enter the database URL [[DB_URL]')         // 8 bytes of a possible value: its label
    h.source.write('user:pw@host/db]: ')
    await ticks()
    expect(h.text()).toBe('Enter the database URL [[DB_URL]]: ')
    h.source.end()
    await h.done
  })

  it('a short held prefix is written after 100 ms; new output restarts both timers', async () => {
    vi.useFakeTimers()
    const h = harness(maskPatterns([value('API_KEY', API_KEY)]))
    h.source.write('waiting sk')
    await ticks()
    expect(h.text()).toBe('waiting ')
    await vi.advanceTimersByTimeAsync(MASK_IDLE_FLUSH_MS - 1)
    await ticks()
    expect(h.text()).toBe('waiting ')
    await vi.advanceTimersByTimeAsync(1)
    await ticks()
    expect(h.text()).toBe('waiting sk')
    h.source.write('_live_51')
    await ticks()
    await vi.advanceTimersByTimeAsync(MASK_IDLE_RELEASE_MS - 10)
    await ticks()
    h.source.write('HxY')                                              // output within the second: timers restart
    await ticks()
    await vi.advanceTimersByTimeAsync(MASK_IDLE_RELEASE_MS - 10)
    await ticks()
    expect(h.text()).toBe('waiting sk')
    await vi.advanceTimersByTimeAsync(10)
    await ticks()
    expect(h.text()).toBe('waiting sk[API_KEY]')                       // 2 bytes out, then the label for the rest
    h.source.end('zAbCdEfGhIjKlMnOpQr\n')
    await h.done
    expect(h.text()).toBe('waiting sk[API_KEY]\n')
  })

  it('a program that stops for over a second in the middle of a value shows its label, not the bytes it printed', async () => {
    vi.useFakeTimers()
    const h = harness(maskPatterns([value('TOKEN', 'SUPERSECRETVALUE123')]))
    h.source.write('token=SUPERSECRE')
    await ticks()
    await vi.advanceTimersByTimeAsync(MASK_IDLE_RELEASE_MS)
    await ticks()
    expect(h.text()).toBe('token=[TOKEN]')
    h.source.end('TVALUE123 done')
    await h.done
    expect(h.text()).toBe('token=[TOKEN] done')
  })

  it('end of the stream flushes what is held without waiting for the timers', async () => {
    vi.useFakeTimers()
    const h = harness(maskPatterns([value('API_KEY', API_KEY)]))
    h.source.end('tail sk_live')
    await h.done
    expect(h.text()).toBe('tail sk_live')
  })
})
