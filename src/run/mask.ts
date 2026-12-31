/**
 * Output masking for `locket run` (ARCHITECTURE "Masking"). Owner: cli. Pure: no I/O, no timers, no Date.now(); the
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
 *   4. JSON string escaping, when V is valid UTF-8: V as a JSON string body, without the quotes, in each style of
 *      JSON_STYLES. Every style writes `\\`, `\b \f \n \r \t`, `\u00XX` for the other control characters, and `"` as
 *      `\"` unless it says otherwise; `\uXXXX` escapes of non-ASCII are UTF-16 code units (two for U+10000 and above).
 *      Each style is exactly what the encoders named with it write, for every V:
 *        - The rest as is: JSON.stringify, and Python's json.dumps with ensure_ascii=False. The same with `/` as `\/`.
 *        - Every non-ASCII code unit as `\uXXXX` in lowercase hex: PHP's json_encode with JSON_UNESCAPED_SLASHES;
 *          with `/` as `\/` as well, PHP's json_encode default; with DEL as `\u007f` as well (and `/` as is),
 *          Python's json.dumps default (ensure_ascii).
 *        - `& < >` and U+2028/U+2029 as `\u0026 \u003c \u003e \u2028 \u2029`: Go's encoding/json (Go 1.22 and later)
 *          and Rails. The same with `/` as `\/`.
 *        - `& < > = '` and U+2028/U+2029 as `\u00XX` and `\u20XX`, lowercase: Gson's default (HTML-safe).
 *        - `& < > ' + "`, backtick, DEL and the other control characters as `\u00XX`, and every non-ASCII code unit as
 *          `\uXXXX`, all in uppercase hex (`\u002B`, `\u00E9`): .NET System.Text.Json's default encoder.
 *        - `& < > ' "` as `\u0026 \u003C \u003E \u0027 \u0022`; `/` as `\/` or as is; non-ASCII as `\uXXXX` in
 *          lowercase hex, or as is except U+2028/U+2029 (`\u2028 \u2029`): PHP's json_encode with JSON_HEX_TAG,
 *          JSON_HEX_AMP, JSON_HEX_APOS and JSON_HEX_QUOT (Symfony's JsonResponse, Laravel's @json), with and without
 *          JSON_UNESCAPED_SLASHES and JSON_UNESCAPED_UNICODE.
 *      A style differs from JSON.stringify's only when V holds a character it treats differently, so most values
 *      yield few distinct JSON patterns. Another encoder's output is matched only when it equals one of these styles.
 *      Known cases where it does not, so the value is not masked:
 *        - Encoders that write `\u2028 \u2029` but leave `& < >` as is (Go with SetEscapeHTML(false), Gson with
 *          disableHtmlEscaping, Ruby's JSON generator with script_safe, PHP's json_encode with JSON_UNESCAPED_UNICODE
 *          and no JSON_HEX_* flag): when V holds U+2028 or U+2029, one of `& < >`, and another non-ASCII character.
 *        - Json.NET (Newtonsoft), which writes U+0085 as `\u0085` too and leaves `& < >` as is: when V holds a
 *          non-ASCII character other than U+0085, U+2028 and U+2029, and also U+0085, or U+2028 or U+2029 with one
 *          of `& < >`.
 *        - Go's log/slog JSON handler and Go's encoding/json before 1.22, which write `\b \f` as `\u0008 \u000c`: when
 *          V holds a backspace or form feed. The slog handler is also in the first case.
 *        - Jackson, which writes control characters in uppercase hex (`\u001F`): when V holds U+000B, U+000E, U+000F
 *          or U+001A to U+001F, and also one of `& < > ' + "`, backtick, DEL or a non-ASCII character.
 *        - PHP's json_encode with only some of the four JSON_HEX_* flags: some values that hold `& < > ' "`.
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
 * (longest pattern − 1) bytes. All the held bytes are thus a proper prefix of some pattern: the start of one possible
 * occurrence. idle() and release() put something out for them early; those bytes stay tracked, so the occurrence is
 * still recognised if it completes. Neither ever lets more than MASK_IDLE_FLUSH_MAX_BYTES bytes of one possible
 * occurrence out as they are, however many pauses there are:
 *   - idle() (the runner calls it after MASK_IDLE_FLUSH_MS of silence) emits the held bytes only when the occurrence
 *     they may begin has at most MASK_IDLE_FLUSH_MAX_BYTES bytes in all, counting tracked bytes emitted earlier. If it
 *     completes later, the rest is replaced by its label (`abc[NAME]`).
 *   - release() (after MASK_IDLE_RELEASE_MS) does the same when it can; otherwise it emits a label in place of the
 *     held bytes not out yet, so a program waiting for input is not held up. The label is that of the longest pattern
 *     complete at the start of the held bytes, as end() would write; otherwise that of the longest pattern they
 *     begin, ties going to the name that sorts first. From then on the occurrence's bytes are swallowed: if it
 *     completes, no second label; while it may still complete, idle() and release() emit nothing more for it; if the
 *     stream ends inside it (nothing complete at its start), its last bytes are dropped too. If it diverges, the bytes
 *     after those the label replaced are masked as usual, and the label stood for ordinary text. That false positive
 *     is the price: output that pauses for over a second right after text sharing more than 3 bytes with the start
 *     of a value or encoding (a prompt ending in `https://` when a value starts with it) shows a label, and the text
 *     it replaced is never shown.
 */
import { isUtf8 } from 'node:buffer'
import type { InjectedValue } from '../types.js'
import { MASK_LINE_MIN_BYTES, MASK_IDLE_FLUSH_MAX_BYTES, MIN_MASK_BYTES } from '../types.js'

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

/**
 * One encoder's JSON string escaping (rule 4). Every encoder writes `\\`, the short escapes `\b \f \n \r \t`, and
 * `\u00XX` for the other control characters; encoders differ in the rest.
 */
interface JsonStyle {
  /** 128 flags: ASCII characters written `\u00XX` (digits `hexDigits`), not as themselves (`"`: not as `\"`). */
  hexChars: Uint8Array
  hexDigits: Buffer
  /** Digits of the other `\uXXXX` escapes (control characters, non-ASCII). */
  unitDigits: Buffer
  /** `/` as `\/`. */
  slash: boolean
  /** Every non-ASCII UTF-16 code unit as `\uXXXX`. */
  nonAscii: boolean
  /** U+2028 and U+2029 as `\u2028` and `\u2029` (when non-ASCII is otherwise written as is). */
  separators: boolean
}

function jsonStyle(
  hexChars: string, hexDigits: Buffer, unitDigits: Buffer, slash: boolean, nonAscii: boolean, separators: boolean,
): JsonStyle {
  const set = new Uint8Array(128)
  for (let i = 0; i < hexChars.length; i++) set[hexChars.charCodeAt(i)] = 1
  return { hexChars: set, hexDigits, unitDigits, slash, nonAscii, separators }
}

/**
 * Rule 4's styles (module header). A style changes the output only when V holds one of the characters it treats
 * differently, so for most values most styles yield a duplicate that maskPatterns drops.
 */
const JSON_STYLES: readonly JsonStyle[] = [
  // JSON.stringify; with `\/`; non-ASCII escaped (PHP's json_encode with JSON_UNESCAPED_SLASHES); both (PHP's
  // json_encode default).
  jsonStyle('', HEX_LOWER, HEX_LOWER, false, false, false),
  jsonStyle('', HEX_LOWER, HEX_LOWER, true, false, false),
  jsonStyle('', HEX_LOWER, HEX_LOWER, false, true, false),
  jsonStyle('', HEX_LOWER, HEX_LOWER, true, true, false),
  // Python's json.dumps (ensure_ascii, its default): non-ASCII and DEL, lowercase. A duplicate of the third style
  // unless V holds DEL.
  jsonStyle('\x7f', HEX_LOWER, HEX_LOWER, false, true, false),
  // Go's encoding/json and Rails (ActiveSupport): & < > and U+2028/U+2029, lowercase; the same with `\/`.
  jsonStyle('&<>', HEX_LOWER, HEX_LOWER, false, false, true),
  jsonStyle('&<>', HEX_LOWER, HEX_LOWER, true, false, true),
  // Gson's default (HTML-safe): & < > = ' and U+2028/U+2029, lowercase.
  jsonStyle("&<>='", HEX_LOWER, HEX_LOWER, false, false, true),
  // .NET System.Text.Json's default encoder: & < > ' + " ` DEL and every non-ASCII code unit, uppercase.
  jsonStyle('&<>\'+"`\x7f', HEX_UPPER, HEX_UPPER, false, true, false),
  // PHP's json_encode with JSON_HEX_TAG|JSON_HEX_AMP|JSON_HEX_APOS|JSON_HEX_QUOT (Symfony's JsonResponse, Laravel's
  // @json): `<` `>` uppercase, non-ASCII lowercase; with and without JSON_UNESCAPED_SLASHES and
  // JSON_UNESCAPED_UNICODE (which still escapes U+2028/U+2029).
  jsonStyle('&<>\'"', HEX_UPPER, HEX_LOWER, true, true, false),
  jsonStyle('&<>\'"', HEX_UPPER, HEX_LOWER, false, true, false),
  jsonStyle('&<>\'"', HEX_UPPER, HEX_LOWER, true, false, true),
  jsonStyle('&<>\'"', HEX_UPPER, HEX_LOWER, false, false, true),
]

/** V as a JSON string body in `style`, byte for byte (V is valid UTF-8). */
function jsonEscape(v: Buffer, style: JsonStyle): Buffer {
  const w = new ByteWriter(v.length + 16)
  const unit = (u: number, hex: Buffer): void => {
    w.ascii('\\u')
    w.byte(hex[(u >> 12) & 15]!); w.byte(hex[(u >> 8) & 15]!)
    w.byte(hex[(u >> 4) & 15]!); w.byte(hex[u & 15]!)
  }
  let i = 0
  while (i < v.length) {
    const b = v[i]!
    if (b < 0x80) {
      if (style.hexChars[b] === 1) {
        unit(b, style.hexDigits)
      } else {
        switch (b) {
          case 0x22: w.ascii('\\"'); break
          case 0x5c: w.ascii('\\\\'); break
          case 0x08: w.ascii('\\b'); break
          case 0x0c: w.ascii('\\f'); break
          case 0x0a: w.ascii('\\n'); break
          case 0x0d: w.ascii('\\r'); break
          case 0x09: w.ascii('\\t'); break
          case 0x2f: if (style.slash) w.ascii('\\/'); else w.byte(b); break
          default: if (b < 0x20) unit(b, style.unitDigits); else w.byte(b)
        }
      }
      i++
      continue
    }
    // Valid UTF-8 (checked by the caller): a 2-, 3- or 4-byte sequence.
    const len = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2
    // U+2028 and U+2029 are E2 80 A8 and E2 80 A9.
    const separator = len === 3 && b === 0xe2 && v[i + 1] === 0x80 && (v[i + 2] === 0xa8 || v[i + 2] === 0xa9)
    if (separator && style.separators && !style.nonAscii) {
      unit(v[i + 2] === 0xa8 ? 0x2028 : 0x2029, style.unitDigits)
    } else if (!style.nonAscii) {
      w.bytes(v, i, i + len)
    } else {
      let cp: number
      if (len === 2) cp = ((b & 0x1f) << 6) | (v[i + 1]! & 0x3f)
      else if (len === 3) cp = ((b & 0x0f) << 12) | ((v[i + 1]! & 0x3f) << 6) | (v[i + 2]! & 0x3f)
      else cp = ((b & 0x07) << 18) | ((v[i + 1]! & 0x3f) << 12) | ((v[i + 2]! & 0x3f) << 6) | (v[i + 3]! & 0x3f)
      if (cp >= 0x10000) {
        const c = cp - 0x10000
        unit(0xd800 + (c >> 10), style.unitDigits)
        unit(0xdc00 + (c & 0x3ff), style.unitDigits)
      } else {
        unit(cp, style.unitDigits)
      }
    }
    i += len
  }
  return w.take()
}

/** Rule 4: only for valid UTF-8 (JSON strings hold text). */
function jsonVariants(v: Buffer): Buffer[] {
  if (!isUtf8(v)) return []
  return JSON_STYLES.map(style => jsonEscape(v, style))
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
function candidates(v: Buffer): Buffer[] {
  if (v.length < MIN_MASK_BYTES) return []
  const out = wholeVariants(v)
  if (v.includes(0x0a)) out.push(...lineVariants(v))
  return out
}

/**
 * The patterns for a run's injected entries (module header). Fresh copies, sorted by bytes; one pattern per distinct
 * byte string, labelled with the first name in sort order among the entries that yield it.
 */
export function maskPatterns(secrets: InjectedValue[]): MaskPattern[] {
  const all: { bytes: Buffer; name: string }[] = []
  for (const s of secrets) {
    for (const bytes of candidates(s.value)) {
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

/** NAME of a `[NAME]` label (ASCII, so byte order is maskPatterns' name order). */
const labelName = (p: MaskPattern): Buffer => p.label.subarray(1, p.label.length - 1)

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

  /**
   * The pattern whose label release() writes for held bytes `buf` (at least two): the longest pattern complete in them
   * at their start, as end() would mask it; otherwise the longest pattern they begin, ties going to the name that
   * sorts first. Null when they begin none (they are then no possible occurrence).
   */
  earlyPattern(buf: Buffer): MaskPattern | null {
    const d = this.decide(buf, 0, true)
    if (d.kind === 'match') return d.pattern
    if (buf.length < 2) return null
    let best: MaskPattern | null = null
    for (const p of this.byPair.get((buf[0]! << 8) | buf[1]!) ?? []) {
      if (best !== null && p.bytes.length < best.bytes.length) break       // longest first
      if (p.bytes.length > buf.length && p.bytes.compare(buf, 0, buf.length, 0, buf.length) === 0
        && (best === null || Buffer.compare(labelName(p), labelName(best)) < 0)) best = p
    }
    return best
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
 * Streaming masker for one output stream (module header). State: `tracked`, bytes already out (emitted early by idle()
 * or release(), or replaced by release()'s label) that may still begin an occurrence, then `pending`, bytes not emitted
 * yet. Both are private copies, zeroed when dropped. tracked ++ pending always starts at an undecided position (write()
 * stops there; idle() and release() only move pending into tracked), so all of it is a proper prefix of some pattern.
 * `early`: release() wrote a label in place of the held bytes; it stands for the occurrence that begins in tracked.
 */
export class Masker {
  private readonly index: PatternIndex
  private tracked: Buffer = EMPTY
  private pending: Buffer = EMPTY
  private early = false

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

  /**
   * End of the stream: decide everything and forget the state. When the stream ends inside the occurrence release()
   * already labelled (no pattern complete at its start), its last bytes are dropped: the label stands for them.
   */
  end(): Buffer {
    if (this.early && this.pending.length > 0) {
      const buf = Buffer.concat([this.tracked, this.pending])
      const complete = this.index.decide(buf, 0, true).kind === 'match'
      buf.fill(0)
      if (!complete) { this.drop(); return EMPTY }
    }
    return this.scan(EMPTY, 'end')
  }

  /**
   * After MASK_IDLE_FLUSH_MS of silence: the held bytes when the occurrence they may begin has at most
   * MASK_IDLE_FLUSH_MAX_BYTES bytes in all, else nothing (always nothing once release() labelled it).
   */
  idle(): Buffer {
    const n = this.pending.length
    if (n === 0 || this.early || this.tracked.length + n > MASK_IDLE_FLUSH_MAX_BYTES) return EMPTY
    return this.flush(Buffer.from(this.pending))
  }

  /**
   * After MASK_IDLE_RELEASE_MS of silence: something in place of every held byte, so a waiting program is not held up.
   * The held bytes themselves when the occurrence they may begin has at most MASK_IDLE_FLUSH_MAX_BYTES bytes in all
   * (as idle()); otherwise a label (PatternIndex.earlyPattern) for the held bytes not out yet, and from then on
   * nothing more for that occurrence (nothing at all when release() already labelled it).
   */
  release(): Buffer {
    const n = this.pending.length
    if (n === 0) return EMPTY
    if (this.early) return this.flush(EMPTY)
    if (this.tracked.length + n <= MASK_IDLE_FLUSH_MAX_BYTES) return this.flush(Buffer.from(this.pending))
    const buf = Buffer.concat([this.tracked, this.pending])
    const p = this.index.earlyPattern(buf)
    buf.fill(0)
    if (p === null) return this.flush(Buffer.from(this.pending))  // unreachable: held bytes always begin a pattern
    this.early = true
    return this.flush(Buffer.from(p.label))
  }

  /** Move pending into tracked (it is out now, as `out`), and return `out`. */
  private flush(out: Buffer): Buffer {
    const tracked = Buffer.concat([this.tracked, this.pending])
    const early = this.early
    this.drop()
    this.tracked = tracked
    this.early = early
    return out
  }

  private drop(): void {
    this.tracked.fill(0)
    this.pending.fill(0)
    this.tracked = EMPTY
    this.pending = EMPTY
    this.early = false
  }

  /**
   * Scan tracked ++ pending ++ chunk. Bytes of `tracked` are already out: a match starting in them and ending after
   * them emits only its label, or nothing when `early` (release() wrote its label: the rest is swallowed); a match
   * inside them, or a byte decided as unmatched there, emits nothing. `write` stops at the first undecided position
   * and holds the rest. `end` decides every position (the longest complete match wins).
   */
  private scan(chunk: Buffer, mode: 'write' | 'end'): Buffer {
    const final = mode === 'end'
    const outside = this.tracked.length
    const buf = Buffer.concat([this.tracked, this.pending, chunk])
    const out: Buffer[] = []
    let early = this.early
    let run = outside        // first byte neither emitted yet nor covered by a label
    let i = 0
    while (i < buf.length) {
      const d = this.index.decide(buf, i, final)
      if (d.kind === 'wait') break
      if (d.kind === 'match') {
        const end = i + d.pattern.bytes.length
        if (end > outside) {
          if (early && i < outside) {
            early = false
          } else {
            if (i > run) out.push(buf.subarray(run, i))
            out.push(d.pattern.label)
          }
          run = end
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
    this.early = early && tracked.length > 0
    return result
  }
}
