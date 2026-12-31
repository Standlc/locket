/**
 * Plain-text table, time and count formatting for CLI output, and displaySafe for strings others chose. Owner: CLI.
 * Never receives values.
 */

export interface TableOptions {
  /** Column titles, printed as the first row. */
  header?: string[]
}

/**
 * Pad every column to its widest cell (header included), join cells with two spaces, strip trailing spaces,
 * and join lines with "\n" (no trailing newline). Cell widths are counted in code points, so ● · and other BMP
 * symbols line up; ANSI colour sequences do not count.
 */
export function table(rows: string[][], opts: TableOptions = {}): string {
  const all = opts.header ? [opts.header, ...rows] : rows
  if (all.length === 0) return ''
  const columns = Math.max(...all.map(r => r.length))
  const widths: number[] = []
  for (let c = 0; c < columns; c++) widths.push(Math.max(0, ...all.map(r => width(r[c] ?? ''))))
  return all
    .map(r => {
      const cells: string[] = []
      for (let c = 0; c < columns; c++) {
        const cell = r[c] ?? ''
        cells.push(c === columns - 1 ? cell : cell + ' '.repeat((widths[c] ?? 0) - width(cell)))
      }
      return cells.join('  ').trimEnd()
    })
    .join('\n')
}

/** Display width approximated as the number of code points (ANSI sequences excluded). */
export function width(s: string): number {
  // eslint-disable-next-line no-control-regex
  return Array.from(s.replace(/\x1b\[[0-9;]*m/g, '')).length
}

/** Pad `s` with spaces to `n` display columns. */
export function pad(s: string, n: number): string {
  return s + ' '.repeat(Math.max(0, n - width(s)))
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** "16:32" local time. */
export function clock(epochMs: number): string {
  const d = new Date(epochMs)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** "16:32" when `epochMs` is today (local time), else "Nov 9 16:32" (ARCHITECTURE "CLI surface": `MMM D HH:MM`). */
export function when(epochMs: number, now: number): string {
  const d = new Date(epochMs)
  if (sameDay(d, new Date(now))) return clock(epochMs)
  return `${MONTHS[d.getMonth()]} ${d.getDate()} ${clock(epochMs)}`
}

/** "1 secret" / "3 secrets". */
export function count(n: number, singular: string, plural = `${singular}s`): string {
  return `${n} ${n === 1 ? singular : plural}`
}

/**
 * What a terminal could act on, or what changes how a line reads: control characters (C0 with ESC and BEL, DEL, C1
 * with CSI), format characters (bidi embeddings, overrides, isolates and marks, zero-width characters, U+2060-U+2064,
 * U+FEFF, tag characters), U+2028 and U+2029, and lone surrogates.
 */
const UNSAFE_TERMINAL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu

/**
 * `text` safe to print on a terminal. The output listed in commands/README.md ("Output") passes every string that a
 * caller or another process chose through it: commands, process names and chains, agent labels, token labels,
 * requesters, paths, repository identities, notes, and every field of an audit entry. The run banner and commander's
 * parse errors, which quote the caller's own argv, do not. Each unsafe character becomes one visible character, as the
 * panels show them (native/helper DisplayText): `\n` and `\r` become `↵`, a tab a space, any other `�` (U+FFFD). So
 * an escape sequence cannot move the cursor, erase or recolour a line, and a bidi override cannot reorder one. Some
 * format characters only shape text, and become `�` too: the zero-width joiner inside emoji sequences and the tag
 * characters of some flags (such an emoji shows in pieces), the zero-width non-joiner inside Persian and Indic words,
 * and the soft hyphen. One code point in, one out: width() and truncate() count the same before and after. Apply it
 * before adding colour.
 */
export function displaySafe(text: string): string {
  return text.replace(UNSAFE_TERMINAL, c => (c === '\n' || c === '\r' ? '↵' : c === '\t' ? ' ' : '�'))
}

/** Truncate to `max` code points, the last one being "…". */
export function truncate(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  return chars.slice(0, Math.max(1, max) - 1).join('') + '…'
}
