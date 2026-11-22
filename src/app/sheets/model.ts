/**
 * The passphrase and setup sheets' rules (0.4 NativeViews.swift PassphraseSheet and SetupSheet), shared by the sheet
 * page (sheet.tsx, which shows the messages) and the main process (sheets.ts, which validates what the page sends
 * back as a backstop: an answer that breaks these rules is a cancel). Pure.
 *
 * - Passphrases are NFC-normalized (Swift's precomposedStringWithCanonicalMapping), non-empty, at most 4096 UTF-16
 *   units and without NUL. A new one has at least 8 characters, counted as grapheme clusters like Swift's count.
 * - The grant pop-up offers Once, the presets of at most maxMinutes, "Until the screen locks" when untilLock, and
 *   Custom… (an integer amount of minutes or hours, 1 to maxMinutes). No grant is accepted when canGrant is false.
 */
import type { GrantPick, PassphraseAsk, SheetAnswer, SheetAsk } from '../contracts.js'

export const MIN_NEW_PASSPHRASE = 8
export const MAX_PASSPHRASE = 4096
export const ONCE = 'Once'
export const UNTIL_LOCK = 'Until the screen locks'
export const CUSTOM = 'Custom…'
export const PRESETS: readonly (readonly [string, number])[] = [['15 minutes', 15], ['1 hour', 60], ['4 hours', 240]]
export type CustomUnit = 'minutes' | 'hours'

/** The pop-up's items, in Swift's order. */
export function durationItems(ask: PassphraseAsk): string[] {
  const items = [ONCE, ...PRESETS.filter(([, m]) => m <= ask.maxMinutes).map(([t]) => t)]
  if (ask.untilLock) items.push(UNTIL_LOCK)
  items.push(CUSTOM)
  return items
}

/** "at most N hours" (Swift's integer hours), or minutes below an hour. */
export function maxLabel(maxMinutes: number): string {
  const hours = Math.floor(maxMinutes / 60)
  return hours >= 1 ? `at most ${hours} hour${hours === 1 ? '' : 's'}` : `at most ${maxMinutes} minutes`
}

export function attemptsText(attemptsLeft: number): string {
  return `Wrong passphrase. ${attemptsLeft} attempt${attemptsLeft === 1 ? '' : 's'} left.`
}

/** Swift's Int(amount.trimmingCharacters(in: .whitespaces)) > 0, times 60 for hours, within maxMinutes; else null. */
export function customMinutes(amount: string, unit: CustomUnit, maxMinutes: number): number | null {
  const t = amount.replace(/^[ \t]+|[ \t]+$/g, '')
  if (!/^[+-]?[0-9]{1,9}$/.test(t)) return null
  const n = Number(t)
  if (n <= 0) return null
  const minutes = unit === 'hours' ? n * 60 : n
  return minutes <= maxMinutes ? minutes : null
}

export function graphemes(s: string): number {
  let n = 0
  for (const _ of new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(s)) n++
  return n
}

function cleanPassphrase(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const p = raw.normalize('NFC')
  return p.length > 0 && p.length <= MAX_PASSPHRASE && !p.includes('\0') ? p : null
}

export type Checked<T> = { ok: true; value: T } | { ok: false; problem: string }

/** The passphrase sheet's answer from what the user entered (PassphraseSheet.answer). */
export function passphraseAnswer(ask: PassphraseAsk, input: { passphrase: string; item: string; amount: string; unit: CustomUnit }): Checked<{ passphrase: string; grant: GrantPick | null }> {
  const passphrase = cleanPassphrase(input.passphrase)
  if (passphrase === null) return { ok: false, problem: 'Enter the passphrase.' }
  let grant: GrantPick | null = null
  if (ask.canGrant) {
    const preset = PRESETS.find(([t, m]) => t === input.item && m <= ask.maxMinutes)
    if (preset !== undefined) grant = { type: 'minutes', minutes: preset[1] }
    else if (input.item === UNTIL_LOCK && ask.untilLock) grant = { type: 'until-lock' }
    else if (input.item === CUSTOM) {
      const m = customMinutes(input.amount, input.unit, ask.maxMinutes)
      if (m === null) return { ok: false, problem: `Enter 1 to ${ask.maxMinutes} minutes (${maxLabel(ask.maxMinutes)}).` }
      grant = { type: 'minutes', minutes: m }
    }
  }
  return { ok: true, value: { passphrase, grant } }
}

/** The setup sheet's answer (SetupSheet.answer); `clearSecond` when the confirmation must be typed again. */
export function setupAnswer(first: string, second: string): Checked<string> & { clearSecond?: boolean } {
  const a = first.normalize('NFC')
  const b = second.normalize('NFC')
  if (graphemes(a) < MIN_NEW_PASSPHRASE) return { ok: false, problem: `The passphrase must be at least ${MIN_NEW_PASSPHRASE} characters.` }
  if (a !== b) return { ok: false, problem: 'The two passphrases do not match.', clearSecond: true }
  if (cleanPassphrase(a) === null) return { ok: false, problem: `The passphrase must be at most ${MAX_PASSPHRASE} characters.` }
  return { ok: true, value: a }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function own(o: Record<string, unknown>, k: string): unknown {
  return Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined
}

function checkGrant(ask: PassphraseAsk, raw: unknown): GrantPick | null | undefined {
  if (raw === null || raw === undefined) return null
  if (!ask.canGrant || !isObject(raw)) return undefined
  const type = own(raw, 'type')
  if (type === 'until-lock') return ask.untilLock ? { type: 'until-lock' } : undefined
  const minutes = own(raw, 'minutes')
  if (type === 'minutes' && typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes >= 1 && minutes <= ask.maxMinutes) {
    return { type: 'minutes', minutes }
  }
  return undefined
}

/**
 * What the main process accepts from the sheet page for `ask`, rebuilt field by field; null for anything that breaks
 * the rules (the caller treats it as a cancel).
 */
export function checkAnswer(ask: SheetAsk, raw: unknown): SheetAnswer | null {
  if (!isObject(raw)) return null
  const kind = own(raw, 'kind')
  if (kind === 'cancel') return { kind: 'cancel' }
  if (kind !== ask.kind) return null
  if (ask.kind === 'passphrase') {
    const passphrase = cleanPassphrase(own(raw, 'passphrase'))
    const grant = checkGrant(ask.ask, own(raw, 'grant'))
    if (passphrase === null || grant === undefined) return null
    return { kind: 'passphrase', passphrase, grant }
  }
  const p = own(raw, 'passphrase')
  if (typeof p !== 'string') return null
  const r = setupAnswer(p, p)
  return r.ok ? { kind: 'setup', passphrase: r.value } : null
}
