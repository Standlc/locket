/**
 * Output masking for `secrets run` (ARCHITECTURE "Masking"). Owner: cli. Pure: no I/O, no timers, no Date.now(); the
 * runner (run/spawn.ts) owns the pipes and calls idle()/release() from its timers.
 *
 * Patterns (maskPatterns), label `[NAME]`. For a `value` entry of at least MIN_MASK_BYTES bytes, from its bytes V:
 *   1. V itself.
 *   2. Percent-encoding: each byte outside the unreserved set → %XX, for the three unreserved sets
 *      (encodeURIComponent's `A-Za-z0-9-_.!~*'()`; RFC 3986's `A-Za-z0-9-._~`; RFC 3986's plus `/`, Python's
 *      `urllib.parse.quote` default) × hex case {upper, lower} × space {`%20`, `+`}.
 *   3. Base64, standard and URL-safe: the whole encoding with and without padding, and for each alignment a ∈ {0,1,2}
 *      the characters of base64(a zero bytes ++ V) with indices in [⌈4a/3⌉, ⌊4(a+n)/3⌋): exactly the characters that
 *      depend on V alone, so V is found inside a longer base64 string (`Authorization: Basic …`) at any offset.
 *   4. JSON string escaping, when V is valid UTF-8: JSON.stringify(V) without its quotes; the same with `/` written
 *      `\/`; the same with every non-ASCII UTF-16 code unit as `\uXXXX` (lowercase hex), with and without `\/`
 *      (Python's json.dumps escapes non-ASCII only, PHP's json_encode both).
 *   5. Lines, when V contains `\n`: each line (split on `\n`, one trailing `\r` and surrounding spaces and tabs
 *      removed) of at least MASK_LINE_MIN_BYTES bytes.
 *   Variants shorter than MIN_MASK_BYTES are dropped and duplicates removed (a variant equal to V is a duplicate of
 *   rule 1). A value under MIN_MASK_BYTES yields nothing ("too short to mask"). When two entries yield the same
 *   pattern, the label is the name that sorts first. Base64 wrapped into lines is not matched (SPEC "Threat model").
 *
 * Every encoder works on bytes: no value, nor any encoding of one, is ever turned into a JS string (strings cannot be
 * zeroed). The patterns are fresh copies; the caller zeroes `bytes` when the run ends.
 *
 * Semantics (maskAll, the reference): scan from the start; at each position take the longest pattern starting there,
 * emit its label and skip it; otherwise emit the byte. Leftmost-longest, non-overlapping, on bytes.
 *
 * Streaming (Masker): write(c1) ++ … ++ write(ck) ++ end() equals maskAll(c1 ++ … ++ ck) for any split, as long as
 * neither idle() nor release() is called. write() emits every decided byte and holds back only the suffix starting at
 * the first undecided position (some pattern could still start there and be longer than any complete match), at most
 * (longest pattern − 1) bytes. idle() and release() emit held bytes early; the bytes so emitted stay tracked, so an
 * occurrence that began in them is still recognised and its unemitted rest replaced by the label (`abc[NAME]`):
 *   - idle() (the runner calls it after MASK_IDLE_FLUSH_MS of silence) emits the held bytes only when the occurrence
 *     they may begin has at most MASK_IDLE_FLUSH_MAX_BYTES bytes in all, counting tracked bytes emitted earlier. So
 *     short pauses leak at most 3 bytes of any one occurrence, never 3 per pause.
 *   - release() (after MASK_IDLE_RELEASE_MS) emits every held byte. A complete occurrence among them is still replaced
 *     by its label (as end() does): only the trailing bytes that complete nothing yet go out as they are.
 */
import { isUtf8 } from 'node:buffer'
import type { EntryKind } from '../types.js'
import { MASK_LINE_MIN_BYTES, MASK_IDLE_FLUSH_MAX_BYTES, MIN_MASK_BYTES } from '../types.js'

export interface MaskSecret {
  name: string
  kind: EntryKind
  value: Buffer
}

export interface MaskPattern {
  /** What to find (a copy of the value or of one of its encodings). Zeroed by the caller when the run ends. */
  bytes: Buffer
  /** `[NAME]`, ASCII. */
  label: Buffer
}

const EMPTY = Buffer.alloc(0)

// ---------------------------------------------------------------------------
// Byte-level encoders

/** A growable byte buffer whose discarded storage is zeroed. take() returns an exact-size copy and wipes the rest. */
class ByteWriter {
  private buf: Buffer
  private len = 0

  constructor(capacity: number) {
    this.buf = Buffer.alloc(Math.max(16, capacity))
  }

  private reserve(n: number): void {
    if (this.len + n <= this.buf.length) return
    const next = Buffer.alloc(Math.max(this.buf.length * 2, this.len + n))
    this.buf.copy(next, 0, 0, this.len)
    this.buf.fill(0)
    this.buf = next
  }

  byte(b: number): void {
    this.reserve(1)
    this.buf[this.len++] = b
  }

  bytes(src: Buffer, start = 0, end = src.length): void {
    this.reserve(end - start)
    this.len += src.copy(this.buf, this.len, start, end)
  }

  ascii(s: string): void {
    for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i))
  }

  take(): Buffer {
    const out = Buffer.from(this.buf.subarray(0, this.len))
    this.buf.fill(0)
    this.len = 0
    return out
  }
}

const HEX_UPPER = Buffer.from('0123456789ABCDEF', 'ascii')
const HEX_LOWER = Buffer.from('0123456789abcdef', 'ascii')

/** 256 flags: 1 for A-Za-z0-9 and the extra ASCII characters. */
function unreservedSet(extra: string): Uint8Array {
  const set = new Uint8Array(256)
  for (let b = 0; b < 256; b++) {
    if ((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) set[b] = 1
  }
  for (let i = 0; i < extra.length; i++) set[extra.charCodeAt(i)] = 1
  return set
}

/** encodeURIComponent's; RFC 3986's; RFC 3986's plus `/` (Python's urllib.parse.quote default). */
const PERCENT_SETS: readonly Uint8Array[] = [unreservedSet("-_.!~*'()"), unreservedSet('-._~'), unreservedSet('-._~/')]

function percentEncode(v: Buffer, unreserved: Uint8Array, hex: Buffer, plusForSpace: boolean): Buffer {
  const w = new ByteWriter(v.length * 3)
  for (const b of v) {
    if (unreserved[b] === 1) w.byte(b)
    else if (b === 0x20 && plusForSpace) w.byte(0x2b)
    else { w.byte(0x25); w.byte(hex[b >> 4]!); w.byte(hex[b & 15]!) }
  }
  return w.take()
}

const B64_STANDARD = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/', 'ascii')
const B64_URL = Buffer.from('ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_', 'ascii')

/** RFC 4648 base64 of `v` with `alphabet`, padded with `=` when `pad`. */
function base64(v: Buffer, alphabet: Buffer, pad: boolean): Buffer {
  const out = Buffer.alloc(pad ? 4 * Math.ceil(v.length / 3) : Math.ceil((4 * v.length) / 3))
  let o = 0
  let i = 0
  for (; i + 3 <= v.length; i += 3) {
    const n = (v[i]! << 16) | (v[i + 1]! << 8) | v[i + 2]!
    out[o++] = alphabet[(n >> 18) & 63]!
    out[o++] = alphabet[(n >> 12) & 63]!
    out[o++] = alphabet[(n >> 6) & 63]!
    out[o++] = alphabet[n & 63]!
  }
  const rest = v.length - i
  if (rest === 1) {
    const n = v[i]! << 16
    out[o++] = alphabet[(n >> 18) & 63]!
    out[o++] = alphabet[(n >> 12) & 63]!
    if (pad) { out[o++] = 0x3d; out[o++] = 0x3d }
  } else if (rest === 2) {
    const n = (v[i]! << 16) | (v[i + 1]! << 8)
    out[o++] = alphabet[(n >> 18) & 63]!
    out[o++] = alphabet[(n >> 12) & 63]!
    out[o++] = alphabet[(n >> 6) & 63]!
    if (pad) out[o++] = 0x3d
  }
  return out
}

/** Rule 3 for one alphabet: whole with and without padding, then the three alignments. */
function base64Variants(v: Buffer, alphabet: Buffer): Buffer[] {
  const out = [base64(v, alphabet, true), base64(v, alphabet, false)]
  const n = v.length
  for (let a = 0; a <= 2; a++) {
    const shifted = Buffer.alloc(a + n)
    v.copy(shifted, a)
    const enc = base64(shifted, alphabet, false)
    out.push(Buffer.from(enc.subarray(Math.ceil((4 * a) / 3), Math.floor((4 * (a + n)) / 3))))
    enc.fill(0)
    shifted.fill(0)
  }
  return out
}

/** JSON.stringify(V) without its quotes, byte for byte; `slash`: `/` as `\/`; `ascii`: non-ASCII as `\uXXXX`. */
function jsonEscape(v: Buffer, slash: boolean, ascii: boolean): Buffer {
  const w = new ByteWriter(v.length + 16)
  const unit = (u: number): void => {
    w.ascii('\\u')
    w.byte(HEX_LOWER[(u >> 12) & 15]!); w.byte(HEX_LOWER[(u >> 8) & 15]!)
    w.byte(HEX_LOWER[(u >> 4) & 15]!); w.byte(HEX_LOWER[u & 15]!)
  }
  let i = 0
  while (i < v.length) {
    const b = v[i]!
    if (b < 0x80) {
      switch (b) {
        case 0x22: w.ascii('\\"'); break
        case 0x5c: w.ascii('\\\\'); break
        case 0x08: w.ascii('\\b'); break
        case 0x0c: w.ascii('\\f'); break
        case 0x0a: w.ascii('\\n'); break
        case 0x0d: w.ascii('\\r'); break
        case 0x09: w.ascii('\\t'); break
        case 0x2f: if (slash) w.ascii('\\/'); else w.byte(b); break
        default: if (b < 0x20) unit(b); else w.byte(b)
      }
      i++
      continue
    }
    // Valid UTF-8 (checked by the caller): a 2-, 3- or 4-byte sequence.
    const len = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2
    if (!ascii) {
      w.bytes(v, i, i + len)
    } else {
      let cp: number
      if (len === 2) cp = ((b & 0x1f) << 6) | (v[i + 1]! & 0x3f)
      else if (len === 3) cp = ((b & 0x0f) << 12) | ((v[i + 1]! & 0x3f) << 6) | (v[i + 2]! & 0x3f)
      else cp = ((b & 0x07) << 18) | ((v[i + 1]! & 0x3f) << 12) | ((v[i + 2]! & 0x3f) << 6) | (v[i + 3]! & 0x3f)
      if (cp >= 0x10000) {
        const c = cp - 0x10000
        unit(0xd800 + (c >> 10))
        unit(0xdc00 + (c & 0x3ff))
      } else {
        unit(cp)
      }
    }
    i += len
  }
  return w.take()
}

/** Rule 4: only for valid UTF-8 (JSON strings hold text). */
function jsonVariants(v: Buffer): Buffer[] {
  if (!isUtf8(v)) return []
  return [jsonEscape(v, false, false), jsonEscape(v, true, false), jsonEscape(v, false, true), jsonEscape(v, true, true)]
}

/** Rule 5: each line, one trailing `\r` and surrounding spaces and tabs removed, of at least MASK_LINE_MIN_BYTES. */
function lineVariants(v: Buffer): Buffer[] {
  const out: Buffer[] = []
  let start = 0
  while (start <= v.length) {
    let nl = v.indexOf(0x0a, start)
    if (nl < 0) nl = v.length
    let s = start
    let e = nl
    if (e > s && v[e - 1] === 0x0d) e--
    while (s < e && (v[s] === 0x20 || v[s] === 0x09)) s++
    while (e > s && (v[e - 1] === 0x20 || v[e - 1] === 0x09)) e--
    if (e - s >= MASK_LINE_MIN_BYTES) out.push(Buffer.from(v.subarray(s, e)))
    start = nl + 1
  }
  return out
}

/** Rules 1–4 of `v` (a copy of v first). */
function wholeVariants(v: Buffer): Buffer[] {
  const out: Buffer[] = [Buffer.from(v)]
  for (const set of PERCENT_SETS) {
    for (const hex of [HEX_UPPER, HEX_LOWER]) {
      out.push(percentEncode(v, set, hex, false), percentEncode(v, set, hex, true))
    }
  }
  out.push(...base64Variants(v, B64_STANDARD), ...base64Variants(v, B64_URL), ...jsonVariants(v))
  return out
}

/** Every candidate pattern of one entry, before the length filter and deduplication. */
function candidates(secret: MaskSecret): Buffer[] {
  const v = secret.value
  if (v.length < MIN_MASK_BYTES) return []
  const out = wholeVariants(v)
  if (v.includes(0x0a)) out.push(...lineVariants(v))
  return out
}

/**
 * The patterns for a run's injected entries (module header). Fresh copies, sorted by bytes; one pattern per distinct
 * byte string, labelled with the first name in sort order among the entries that yield it.
 */
export function maskPatterns(secrets: MaskSecret[]): MaskPattern[] {
  const all: { bytes: Buffer; name: string }[] = []
  for (const s of secrets) {
    for (const bytes of candidates(s)) {
      if (bytes.length >= MIN_MASK_BYTES) all.push({ bytes, name: s.name })
      else bytes.fill(0)
    }
  }
  all.sort((a, b) => Buffer.compare(a.bytes, b.bytes) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const out: MaskPattern[] = []
  let prev: Buffer | null = null
  for (const c of all) {
    if (prev !== null && prev.equals(c.bytes)) { c.bytes.fill(0); continue }
    out.push({ bytes: c.bytes, label: Buffer.from(`[${c.name}]`, 'utf8') })
    prev = c.bytes
  }
  return out
}

// ---------------------------------------------------------------------------
// Matching

type Decision = { kind: 'match'; pattern: MaskPattern } | { kind: 'none' } | { kind: 'wait' }
const NONE: Decision = { kind: 'none' }
const WAIT: Decision = { kind: 'wait' }

/** Patterns by their first two bytes (every pattern has at least MIN_MASK_BYTES), longest first. */
class PatternIndex {
  private readonly first = new Uint8Array(256)
  private readonly byPair = new Map<number, MaskPattern[]>()

  constructor(patterns: readonly MaskPattern[]) {
    for (const p of patterns) {
      if (p.bytes.length < 2) continue
      const key = (p.bytes[0]! << 8) | p.bytes[1]!
      const list = this.byPair.get(key)
      if (list) list.push(p)
      else this.byPair.set(key, [p])
      this.first[p.bytes[0]!] = 1
    }
    for (const list of this.byPair.values()) list.sort((a, b) => b.bytes.length - a.bytes.length)
  }

  /**
   * What happens at buf[i] given the bytes up to buf.length. `final`: no more bytes will come, so the longest
   * complete match wins. Otherwise `wait` while a pattern longer than the available bytes still starts with them
   * (the longest match is not known yet).
   */
  decide(buf: Buffer, i: number, final: boolean): Decision {
    const avail = buf.length - i
    if (this.first[buf[i]!] !== 1) return NONE
    if (avail === 1) return final ? NONE : WAIT
    const list = this.byPair.get((buf[i]! << 8) | buf[i + 1]!)
    if (list === undefined) return NONE
    for (const p of list) {
      const len = p.bytes.length
      if (len > avail) {
        if (!final && p.bytes.compare(buf, i, buf.length, 0, avail) === 0) return WAIT
      } else if (p.bytes.compare(buf, i, i + len) === 0) {
        return { kind: 'match', pattern: p }
      }
    }
    return NONE
  }
}

/** The reference semantics: leftmost-longest, non-overlapping, on bytes. */
export function maskAll(patterns: MaskPattern[], data: Buffer): Buffer {
  const index = new PatternIndex(patterns)
  const out: Buffer[] = []
  let run = 0
  let i = 0
  while (i < data.length) {
    const d = index.decide(data, i, true)
    if (d.kind === 'match') {
      if (i > run) out.push(data.subarray(run, i))
      out.push(d.pattern.label)
      i += d.pattern.bytes.length
      run = i
    } else {
      i++
    }
  }
  if (run < data.length) out.push(data.subarray(run))
  return Buffer.concat(out)
}

/**
 * Streaming masker for one output stream (module header). State: `tracked`, bytes already emitted early by idle() or
 * release() that may still begin an occurrence, then `pending`, bytes not emitted yet. Both are private copies,
 * zeroed when dropped.
 */
export class Masker {
  private readonly index: PatternIndex
  private tracked: Buffer = EMPTY
  private pending: Buffer = EMPTY

  constructor(patterns: MaskPattern[]) {
    this.index = new PatternIndex(patterns)
  }

  /** Bytes held back (not emitted yet). */
  get held(): number {
    return this.pending.length
  }

  write(chunk: Buffer): Buffer {
    if (chunk.length === 0) return EMPTY
    return this.scan(chunk, 'write')
  }

  /** End of the stream: decide everything and forget the state. */
  end(): Buffer {
    return this.scan(EMPTY, 'end')
  }

  /** After MASK_IDLE_FLUSH_MS of silence: the held bytes when the occurrence they may begin is that short, else nothing. */
  idle(): Buffer {
    const n = this.pending.length
    if (n === 0 || this.tracked.length + n > MASK_IDLE_FLUSH_MAX_BYTES) return EMPTY
    const out = Buffer.from(this.pending)
    const tracked = Buffer.concat([this.tracked, this.pending])
    this.drop()
    this.tracked = tracked
    return out
  }

  /** After MASK_IDLE_RELEASE_MS of silence: every held byte (complete occurrences still masked). */
  release(): Buffer {
    if (this.pending.length === 0) return EMPTY
    return this.scan(EMPTY, 'release')
  }

  private drop(): void {
    this.tracked.fill(0)
    this.pending.fill(0)
    this.tracked = EMPTY
    this.pending = EMPTY
  }

  /**
   * Scan tracked ++ pending ++ chunk. Bytes of `tracked` are already out: a match starting in them emits only its
   * label; a byte decided as unmatched there emits nothing. `write` stops at the first undecided position and holds
   * the rest. `end` and `release` decide every position (the longest complete match wins); `release` then keeps as
   * tracked the bytes from the first position after the last label where a pattern could still start.
   */
  private scan(chunk: Buffer, mode: 'write' | 'release' | 'end'): Buffer {
    const final = mode !== 'write'
    const outside = this.tracked.length
    const buf = Buffer.concat([this.tracked, this.pending, chunk])
    const out: Buffer[] = []
    let run = outside        // first byte neither emitted yet nor covered by a label
    let labelEnd = 0         // end of the last label emitted by this scan
    let i = 0
    while (i < buf.length) {
      const d = this.index.decide(buf, i, final)
      if (d.kind === 'wait') break
      if (d.kind === 'match') {
        const end = i + d.pattern.bytes.length
        if (end > outside) {
          if (i > run) out.push(buf.subarray(run, i))
          out.push(d.pattern.label)
          run = end
          labelEnd = end
        }
        i = end
      } else {
        i++
      }
    }
    const stop = i
    let tracked: Buffer = EMPTY
    let pending: Buffer = EMPTY
    if (final) {
      if (run < buf.length) out.push(buf.subarray(run))
      for (let j = labelEnd; mode === 'release' && j < buf.length; j++) {
        if (this.index.decide(buf, j, false).kind === 'wait') { tracked = Buffer.from(buf.subarray(j)); break }
      }
    } else {
      if (stop > run) out.push(buf.subarray(run, stop))
      if (stop < outside) {
        tracked = Buffer.from(buf.subarray(stop, outside))
        pending = Buffer.from(buf.subarray(outside))
      } else {
        pending = Buffer.from(buf.subarray(stop))
      }
    }
    const result = Buffer.concat(out)
    buf.fill(0)
    this.drop()
    this.tracked = tracked
    this.pending = pending
    return result
  }
}
