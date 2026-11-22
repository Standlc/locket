/** The passphrase and setup sheets' rules (src/app/sheets/model.ts; 0.4 NativeViews.swift). */
import { describe, expect, it } from 'vitest'
import type { PassphraseAsk } from '../../src/app/contracts.js'
import { attemptsText, checkAnswer, customMinutes, durationItems, graphemes, maxLabel, passphraseAnswer, setupAnswer } from '../../src/app/sheets/model.js'

const ASK: PassphraseAsk = {
  title: 'Change X in api [prod]', lines: [], canGrant: true, grantLabel: 'Remember for api [prod] (writes):', untilLock: true,
  maxMinutes: 720, attemptsLeft: 3, wrong: false,
}
const input = (o: Partial<{ passphrase: string; item: string; amount: string; unit: 'minutes' | 'hours' }> = {}) =>
  ({ passphrase: 'pw', item: 'Once', amount: '30', unit: 'minutes' as const, ...o })

describe('the grant pop-up', () => {
  it("lists Swift's items, presets within maxMinutes, until-lock only when offered", () => {
    expect(durationItems(ASK)).toEqual(['Once', '15 minutes', '1 hour', '4 hours', 'Until the screen locks', 'Custom…'])
    expect(durationItems({ ...ASK, untilLock: false, maxMinutes: 60 })).toEqual(['Once', '15 minutes', '1 hour', 'Custom…'])
    expect(durationItems({ ...ASK, maxMinutes: 10 })).toEqual(['Once', 'Until the screen locks', 'Custom…'])
  })

  it('custom amounts: integers > 0, hours × 60, within maxMinutes', () => {
    expect(customMinutes('90', 'minutes', 720)).toBe(90)
    expect(customMinutes(' 2\t', 'hours', 720)).toBe(120)
    expect(customMinutes('+5', 'minutes', 720)).toBe(5)
    expect(customMinutes('13', 'hours', 720)).toBeNull()
    for (const bad of ['0', '-1', '1.5', '', ' ', '1e2', '0x10', '12 h', '\n5']) expect(customMinutes(bad, 'minutes', 720)).toBeNull()
  })

  it('labels and messages', () => {
    expect(maxLabel(720)).toBe('at most 12 hours')
    expect(maxLabel(60)).toBe('at most 1 hour')
    expect(maxLabel(30)).toBe('at most 30 minutes')
    expect(attemptsText(1)).toBe('Wrong passphrase. 1 attempt left.')
    expect(attemptsText(2)).toBe('Wrong passphrase. 2 attempts left.')
  })
})

describe('passphraseAnswer', () => {
  it('normalizes to NFC and maps the picked item', () => {
    expect(passphraseAnswer(ASK, input({ passphrase: 'é' }))).toEqual({ ok: true, value: { passphrase: 'é', grant: null } })
    expect(passphraseAnswer(ASK, input({ item: '4 hours' }))).toMatchObject({ value: { grant: { type: 'minutes', minutes: 240 } } })
    expect(passphraseAnswer(ASK, input({ item: 'Until the screen locks' }))).toMatchObject({ value: { grant: { type: 'until-lock' } } })
    expect(passphraseAnswer(ASK, input({ item: 'Custom…', amount: '3', unit: 'hours' }))).toMatchObject({ value: { grant: { type: 'minutes', minutes: 180 } } })
    expect(passphraseAnswer({ ...ASK, canGrant: false }, input({ item: '4 hours' }))).toMatchObject({ value: { grant: null } })
    expect(passphraseAnswer({ ...ASK, untilLock: false }, input({ item: 'Until the screen locks' }))).toMatchObject({ value: { grant: null } })
  })

  it('refuses an empty passphrase and a custom duration out of range', () => {
    expect(passphraseAnswer(ASK, input({ passphrase: '' }))).toEqual({ ok: false, problem: 'Enter the passphrase.' })
    expect(passphraseAnswer(ASK, input({ item: 'Custom…', amount: '0' }))).toEqual({ ok: false, problem: 'Enter 1 to 720 minutes (at most 12 hours).' })
  })
})

describe('setupAnswer', () => {
  it("SetupSheet's rules: 8 characters (graphemes), the same twice", () => {
    expect(setupAnswer('short', 'short')).toEqual({ ok: false, problem: 'The passphrase must be at least 8 characters.' })
    expect(setupAnswer('long enough', 'long enougH')).toEqual({ ok: false, problem: 'The two passphrases do not match.', clearSecond: true })
    expect(setupAnswer('long enough', 'long enough')).toEqual({ ok: true, value: 'long enough' })
    expect(setupAnswer('café café', 'café café')).toEqual({ ok: true, value: 'café café' })
    expect(graphemes('👍🏽👍🏽👍🏽👍🏽👍🏽👍🏽👍🏽')).toBe(7)
    expect(setupAnswer('👍🏽'.repeat(7), '👍🏽'.repeat(7)).ok).toBe(false)
  })
})

describe('checkAnswer (what the main process accepts from the sheet page)', () => {
  const pass = { kind: 'passphrase' as const, ask: ASK }

  it('rebuilds a valid answer field by field', () => {
    expect(checkAnswer(pass, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 15, extra: 1 }, more: 2 }))
      .toEqual({ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 15 } })
    expect(checkAnswer(pass, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'until-lock', minutes: null } }))
      .toEqual({ kind: 'passphrase', passphrase: 'pw', grant: { type: 'until-lock' } })
    expect(checkAnswer({ kind: 'setup' }, { kind: 'setup', passphrase: 'long enough' })).toEqual({ kind: 'setup', passphrase: 'long enough' })
    expect(checkAnswer(pass, { kind: 'cancel', passphrase: 'ignored' })).toEqual({ kind: 'cancel' })
  })

  it.each([
    [null],
    ['passphrase'],
    [{ kind: 'setup', passphrase: 'long enough' }],
    [{ kind: 'passphrase', passphrase: '' }],
    [{ kind: 'passphrase', passphrase: 7 }],
    [{ kind: 'passphrase', passphrase: 'a\u0000b' }],
    [{ kind: 'passphrase', passphrase: 'x'.repeat(4097) }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 721 } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 0 } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 1.5 } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: { type: 'forever' } }],
    [{ kind: 'passphrase', passphrase: 'pw', grant: 'until-lock' }],
  ])('refuses %j for a passphrase sheet', raw => {
    expect(checkAnswer(pass, raw)).toBeNull()
  })

  it('refuses a grant when none is offered, until-lock when not offered, and a short setup passphrase', () => {
    expect(checkAnswer({ kind: 'passphrase', ask: { ...ASK, canGrant: false } }, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'minutes', minutes: 15 } })).toBeNull()
    expect(checkAnswer({ kind: 'passphrase', ask: { ...ASK, untilLock: false } }, { kind: 'passphrase', passphrase: 'pw', grant: { type: 'until-lock' } })).toBeNull()
    expect(checkAnswer({ kind: 'setup' }, { kind: 'setup', passphrase: 'short' })).toBeNull()
    expect(checkAnswer({ kind: 'setup' }, { kind: 'passphrase', passphrase: 'long enough' })).toBeNull()
  })
})
