/**
 * .env parsing/formatting compatible with dotenv: comments, `export ` prefix, single/double quotes, \n \r \t escapes
 * in double quotes, multi-line quoted values, `#` starting a comment in unquoted values after whitespace.
 * Owner: run module. parseDotenv does not validate names (the importer does) but skips lines without `=`.
 *
 * Details pinned here:
 * - Unquoted values are trimmed; `#` at the start of the value or after a space/tab starts a comment
 *   (`A=x#y` keeps `x#y`, `A=x #y` gives `x`). No `$VAR` expansion.
 * - Double quotes: `\n` `\r` `\t` `\"` `\\` are unescaped; any other `\x` is kept verbatim.
 * - Single quotes: fully literal (no escapes). Text after a closing quote on the same line is ignored
 *   (trailing comments).
 * - Duplicate names are all returned, in file order; the importer decides.
 * - A leading BOM and CRLF line endings are accepted.
 *
 * Stricter than dotenv, because a secret's text must never become a name (plaintext metadata) or appear in an error:
 * a quote that never closes, and an unquoted value that opens a PEM block (`-----BEGIN` without its `-----END` on
 * the same line), are refused with SecretsError('invalid_request') naming the line number only. dotenv would read the
 * following lines as entries of their own, so a base64 line ending in `=` padding would turn into a secret NAME.
 */
import { SecretsError } from './types.js'

export interface DotenvEntry { name: string; value: string }
/** An entry and the 1-based line its `NAME=` is on (the importer reports invalid names by line, never by text). */
export interface DotenvLine extends DotenvEntry { line: number }

const DOUBLE_ESCAPES: Record<string, string> = { n: '\n', r: '\r', t: '\t', '"': '"', '\\': '\\' }

function unescapeDouble(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!
    if (c === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1]!
      const mapped = DOUBLE_ESCAPES[next]
      if (mapped !== undefined) { out += mapped; i++; continue }
    }
    out += c
  }
  return out
}

/** Index of the closing quote in `body`, honouring `\"` inside double quotes; -1 when absent. */
function findClosingQuote(body: string, quote: string): number {
  for (let i = 0; i < body.length; i++) {
    const c = body[i]
    if (quote === '"' && c === '\\') { i++; continue }
    if (c === quote) return i
  }
  return -1
}

/** Unquoted value: strip an inline comment (`#` first or after whitespace), then trim. */
function unquotedValue(rest: string): string {
  let cut = rest.length
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== '#') continue
    const prev = i === 0 ? ' ' : rest[i - 1]
    if (prev === ' ' || prev === '\t') { cut = i; break }
  }
  return rest.slice(0, cut).trim()
}

export function parseDotenv(text: string): DotenvEntry[] {
  return parseDotenvLines(text).map(e => ({ name: e.name, value: e.value }))
}

/**
 * parseDotenv with line numbers. Throws on an unclosed quote or an unquoted PEM block (line number only).
 * Strict mode also refuses ignored non-assignment lines and trailing text after a quoted value, so a file preview
 * cannot silently import only part of a malformed file. The CLI and run paths keep the existing permissive mode.
 */
export function parseDotenvLines(text: string, options: { strict?: boolean } = {}): DotenvLine[] {
  const src = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  const lines = src.split(/\r?\n/)
  const out: DotenvLine[] = []
  let i = 0
  while (i < lines.length) {
    const lineNo = i + 1
    const line = lines[i++]!
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq < 0) {
      if (options.strict) throw new SecretsError('invalid_request', `expected NAME=value on line ${lineNo}; nothing was imported`)
      continue
    }
    const name = line.slice(0, eq).trim().replace(/^export\s+/, '')
    if (name === '' && !options.strict) continue

    const rest = line.slice(eq + 1).replace(/^[ \t]+/, '')
    const quote = rest[0]
    let value: string
    if (quote === '"' || quote === "'") {
      let body = rest.slice(1)
      let close = findClosingQuote(body, quote)
      let extra = 0
      while (close < 0 && i + extra < lines.length) {
        body += '\n' + lines[i + extra]!
        extra++
        close = findClosingQuote(body, quote)
      }
      if (close < 0) {
        throw new SecretsError(
          'invalid_request',
          `the quoted value that starts on line ${lineNo} never closes\nnothing was imported; add the closing ${quote === '"' ? 'double' : 'single'} quote`,
        )
      }
      i += extra
      const trailing = body.slice(close + 1).trim()
      if (options.strict && trailing !== '' && !trailing.startsWith('#')) {
        throw new SecretsError('invalid_request', `unexpected text after the quoted value on line ${lineNo}; nothing was imported`)
      }
      const raw = body.slice(0, close)
      value = quote === '"' ? unescapeDouble(raw) : raw
    } else {
      value = unquotedValue(rest)
      if (value.startsWith('-----BEGIN') && !value.includes('-----END')) {
        throw new SecretsError(
          'invalid_request',
          `the value on line ${lineNo} starts a multi-line block (-----BEGIN …) without quotes\n`
            + 'nothing was imported; quote it: NAME="-----BEGIN …" with the closing quote after the -----END line',
        )
      }
    }
    out.push({ name, value, line: lineNo })
  }
  return out
}

const NEEDS_QUOTES_RE = /[\s"'#$\\]/

/** Values are double-quoted with escapes when they contain whitespace, quotes, `#`, `$`, backslashes or newlines. */
export function formatDotenv(entries: DotenvEntry[]): string {
  let out = ''
  for (const e of entries) {
    out += `${e.name}=${formatValue(e.value)}\n`
  }
  return out
}

function formatValue(v: string): string {
  if (!NEEDS_QUOTES_RE.test(v)) return v
  const escaped = v
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t')
  return `"${escaped}"`
}
