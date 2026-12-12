/** Plain-text table, time and count formatting for CLI output. Owner: CLI. Never receives values. */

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

/** Truncate to `max` code points, the last one being "…". */
export function truncate(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  return chars.slice(0, Math.max(1, max) - 1).join('') + '…'
}
